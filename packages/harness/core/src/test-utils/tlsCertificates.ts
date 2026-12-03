/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実際の TLS 検証を伴うテスト用に、openssl コマンドで一時的な証明書チェーンを生成する。
// 生成するのは「ルート CA → 中間 CA → サーバー（leaf, CN=localhost）」の 3 段チェーンと、
// それとは無関係な別のルート CA（otherRoot：信頼されない CA で検証が失敗することの確認用）。
// 主な利用元: packages/harness/core/src/utils/certificate-store.integration.test.ts
// （独自 CA 証明書の読み込みと TLS 接続の検証）。openssl がない環境では opensslAvailable でテストをスキップできる。
import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

// 【補足】promisify はコールバック形式の execFile を Promise を返す関数に変換する（await で待てるようにする）。
const exec = promisify(execFile);

// 【補足】モジュール読み込み時に一度だけ `openssl version` を同期実行し、openssl が使えるかを判定する。
// テスト側で describe.skipIf(!opensslAvailable) のように使う想定【推測】。
export const opensslAvailable =
  spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;

// 【補足】PEM 形式の証明書（cert）と秘密鍵（key）の組。Node.js の tls.createServer などにそのまま渡せる。
export interface TestCertificate {
  cert: string;
  key: string;
}

/** Generate a short-lived certificate chain for real TLS verification tests. （実際の TLS 検証テスト用に、短期間だけ有効な証明書チェーンを生成する。） */
export async function createTlsCertificates() {
  const directory = await mkdtemp(path.join(tmpdir(), 'qwen-tls-test-'));

  // 【補足】証明書を 1 枚発行する内部関数。手順:
  //   1. `openssl req` で RSA 2048bit の秘密鍵と証明書署名要求（CSR）を作る（-nodes で鍵を暗号化しない）
  //   2. 拡張設定（extensions）をファイルに書き出す。既定値は CA 用（basicConstraints CA:TRUE、証明書署名権限あり）
  //   3. `openssl x509` で有効期限 2 日の証明書に署名する。
  //      issuer 指定時はその CA の鍵で署名、未指定なら自己署名（ルート CA になる）
  //   4. 生成した PEM 証明書と秘密鍵を文字列として読み込んで返す
  async function issue(
    name: string,
    issuer?: string,
    extensions =
      'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign',
  ): Promise<TestCertificate> {
    await exec(
      'openssl',
      [
        'req',
        '-new',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        `${name}.key`,
        '-out',
        `${name}.csr`,
        '-subj',
        `/CN=${name}`,
      ],
      { cwd: directory },
    );
    await writeFile(path.join(directory, `${name}.ext`), extensions);
    await exec(
      'openssl',
      [
        'x509',
        '-req',
        '-in',
        `${name}.csr`,
        '-out',
        `${name}.pem`,
        '-days',
        '2',
        '-sha256',
        '-extfile',
        `${name}.ext`,
        ...(issuer
          ? [
              '-CA',
              `${issuer}.pem`,
              '-CAkey',
              `${issuer}.key`,
              '-CAcreateserial',
            ]
          : ['-signkey', `${name}.key`]),
      ],
      { cwd: directory },
    );
    return {
      cert: await readFile(path.join(directory, `${name}.pem`), 'utf8'),
      key: await readFile(path.join(directory, `${name}.key`), 'utf8'),
    };
  }

  // 【補足】チェーンを順に発行する。leaf は CA:FALSE・サーバー認証用途・SAN に localhost を持つ、
  // 実際の HTTPS サーバー証明書と同等の設定にしている（SAN がないと最近の TLS 実装はホスト名検証に失敗する）。
  // 戻り値の cleanup() で一時ディレクトリを削除する。途中で失敗した場合はここで削除してから例外を再送出する。
  try {
    const root = await issue('root');
    const intermediate = await issue('intermediate', 'root');
    const leaf = await issue(
      'leaf',
      'intermediate',
      'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost',
    );
    const otherRoot = await issue('otherRoot');
    return {
      root,
      intermediate,
      leaf,
      otherRoot,
      cleanup: () => rm(directory, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
