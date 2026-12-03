/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: certificate-store.ts の resolveCertificateTrust() を、本物の証明書と
// 本物の TLS ハンドシェイクで検証する結合テスト（openssl が無い環境ではスキップ）。
// resolveCertificateTrust は「OS（システム）の証明書ストアのうち、どれを信頼済みルート CA として追加するか」を決める。
// 企業プロキシ等の独自ルート CA を OS に入れている環境でも HTTPS 通信（utils/fetch.ts 経由の LLM API 呼び出し等）が
// 通るようにするための仕組み。中間証明書やサーバー（leaf）証明書を誤ってルート扱いすると信頼の境界が崩れるため、
// モックではなく実証明書で確認している。
import { X509Certificate } from 'node:crypto';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTlsCertificates,
  opensslAvailable,
} from '../test-utils/tlsCertificates.js';
import { resolveCertificateTrust } from './certificate-store.js';

// 【補足】テスト用の証明書一式（root / intermediate / leaf / 無関係な otherRoot）。
// Awaited<ReturnType<typeof f>> は「非同期関数 f が最終的に返す値の型」を取り出す TypeScript の型演算。
let fixture: Awaited<ReturnType<typeof createTlsCertificates>>;

// 【補足】openssl が使えるときだけ一時ディレクトリに証明書を生成し、全テスト後に削除する。
beforeAll(async () => {
  if (opensslAvailable) fixture = await createTlsCertificates();
});

afterAll(async () => {
  await fixture?.cleanup();
});

// 【補足】証明書（PEM 文字列）を SHA-256 指紋に変換するヘルパー。PEM の改行差などに左右されず同一性を比較できる。
function fingerprints(certificates: readonly string[]): string[] {
  return certificates.map(
    (certificate) => new X509Certificate(certificate).fingerprint256,
  );
}

// 【補足】leaf 証明書＋中間証明書のチェーンを提示する TLS サーバーを 127.0.0.1 の空きポート（0 指定）で一時起動し、
// run の完了後に必ず閉じるヘルパー。クライアント側の検証エラーでサーバーが落ちないよう tlsClientError は無視する。
async function withTlsServer(run: (port: number) => Promise<void>) {
  const server = tls.createServer({
    key: fixture.leaf.key,
    cert: fixture.leaf.cert + fixture.intermediate.cert,
  });
  server.on('tlsClientError', () => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run((server.address() as AddressInfo).port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// 【補足】指定した CA 一覧だけを信頼して（rejectUnauthorized: true）TLS 接続し、
// ハンドシェイク成功で resolve、検証失敗などのエラーで reject する。
function handshake(
  port: number,
  ca: readonly string[],
  servername = 'localhost',
): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: '127.0.0.1',
      port,
      servername,
      rejectUnauthorized: true,
      ca: [...ca],
    });
    socket.once('secureConnect', () => {
      socket.end();
      resolve();
    });
    socket.once('error', reject);
  });
}

// Protect the trust boundary with real certificates and handshakes. Mocked CA
// names cannot distinguish roots from intermediate or leaf certificates.
// （日本語）本物の証明書とハンドシェイクで信頼の境界（trust boundary）を守る。CA 名をモックするだけでは、
// ルート証明書と中間・leaf 証明書を区別できないため。
describe.skipIf(!opensslAvailable)('system certificate root selection', () => {
  // 【補足】default（ランタイム同梱 CA）と extra（NODE_EXTRA_CA_CERTS 等の明示指定）はそのまま残し、
  // system 由来からは「検証済みの自己署名ルート」だけを追加することを確認する。
  // system の 4 候補（root と intermediate を連結した PEM を分割して 2 件、leaf、壊れた文字列）の内訳:
  // ルート 1 件・無視 2 件（intermediate と leaf）・解析失敗 1 件で、合計が一致すること。
  it('keeps default and extra entries but adds only verified system roots', () => {
    const configuration = resolveCertificateTrust({
      getCACertificates: (source) => {
        if (source === 'default') return [fixture.otherRoot.cert];
        if (source === 'system') {
          return [
            fixture.root.cert + fixture.intermediate.cert,
            fixture.leaf.cert,
            'invalid certificate',
          ];
        }
        if (source === 'extra') return ['explicit-extra'];
        return [];
      },
    });

    expect(configuration.authorities?.[0]).toBe(fixture.otherRoot.cert);
    expect(
      new X509Certificate(configuration.authorities?.[1] ?? '').fingerprint256,
    ).toBe(new X509Certificate(fixture.root.cert).fingerprint256);
    expect(configuration.authorities?.[2]).toBe('explicit-extra');
    expect(configuration.systemCertificateCount).toBe(4);
    expect(configuration.systemRootCertificateCount).toBe(1);
    expect(configuration.systemIgnoredCertificateCount).toBe(2);
    expect(configuration.systemCertificateParseFailureCount).toBe(1);
    expect(configuration.systemCertificateCount).toBe(
      configuration.systemRootCertificateCount +
        configuration.systemIgnoredCertificateCount +
        configuration.systemCertificateParseFailureCount,
    );
  });

  // 【補足】実際のハンドシェイクで確認する:
  // 1. 正しいシステムルートを信頼すれば中間証明書経由のチェーンで接続できる
  // 2. 無関係なルートしか信頼していなければ接続に失敗する
  // 3. ルートが正しくてもホスト名が証明書と違えば ERR_TLS_CERT_ALTNAME_INVALID で失敗する
  it('accepts a complete chain through a system root and rejects wrong trust or identity', async () => {
    const trusted = resolveCertificateTrust({
      getCACertificates: (source) =>
        source === 'system'
          ? [fixture.root.cert, fixture.intermediate.cert, fixture.leaf.cert]
          : [],
    });
    const wrong = resolveCertificateTrust({
      getCACertificates: (source) =>
        source === 'system' ? [fixture.otherRoot.cert] : [],
    });

    expect(fingerprints(trusted.authorities ?? [])).toEqual([
      new X509Certificate(fixture.root.cert).fingerprint256,
    ]);

    await withTlsServer(async (port) => {
      await expect(handshake(port, trusted.authorities ?? [])).resolves.toBeUndefined();
      await expect(handshake(port, wrong.authorities ?? [])).rejects.toBeDefined();
      await expect(
        handshake(port, trusted.authorities ?? [], 'wrong.example'),
      ).rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
    });
  });
});
