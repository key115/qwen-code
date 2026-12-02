/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pem-certificate-blocks.ts の extractCertificateBlocks() が、
// 古い Node.js（tls.getCACertificates が無い 22.15.0 未満）で動くワーカー向けの検査に対して
// 「推測で判定せず、明示的に失敗する」ことを検証する。
// 本体は NODE_EXTRA_CA_CERTS の証明書ファイルを、ワーカーと同じ Node 実行ファイルで子プロセス
// （オラクル（oracle）＝正解を答える実行体）に読ませて、受け入れられた証明書を返してもらう。古い Node では
// オラクルが { legacy: true } しか返せないため、本体は LegacyExtraCaInspectionError を投げるべきである。
// ここでは spawnSync をモックし、常に legacy 応答を返させてその挙動を確かめる。
// 本体の呼び出し元: channel-worker-supervisor.ts（チャネルワーカーに渡す CA バンドルの検査）。
import { rootCertificates } from 'node:tls';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.mock() のファクトリから参照するので vi.hoisted() で先に作る。
const { spawnSync } = vi.hoisted(() => ({
  spawnSync: vi.fn(),
}));

// 【補足】古い Node で動くオラクルの応答（終了コード 0、stdout は { legacy: true }）を作る。
// stderr には任意の警告文を入れられる。
const legacyOracleResult = (stderr = '') => ({
  error: undefined,
  status: 0,
  stdout: JSON.stringify({ legacy: true }),
  stderr,
});

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return {
    ...original,
    default: { ...original, spawnSync },
    spawnSync,
  };
});

import { extractCertificateBlocks } from './pem-certificate-blocks.js';

// 【補足】Node 組み込みのルート証明書（本物の有効な PEM）を 1 つ借りてテストデータにする。
const ROOT_PEM = `${rootCertificates[0]!}\n`;
const UNSUPPORTED_ERROR =
  'Inspecting NODE_EXTRA_CA_CERTS requires Node.js 22.15.0 or newer.';

describe('legacy certificate loader oracle', () => {
  beforeEach(() => {
    spawnSync.mockReset();
    spawnSync.mockReturnValue(legacyOracleResult());
  });

  // 【補足】正規の PEM・末尾空白付きマーカー・旧来の "X509 CERTIFICATE" 別名・不正ブロックの後に続く
  // 正しいルート証明書のいずれでも、文字列解析で結果をモデル化（推測）せず、オラクルを 1 回だけ呼んだうえで
  // 「Node.js 22.15.0 以上が必要」という例外を投げること。
  it.each([
    ['a canonical certificate', ROOT_PEM],
    [
      'a marker with trailing whitespace',
      ROOT_PEM.replace('-----\n', '----- \n'),
    ],
    [
      'the legacy X509 certificate alias',
      ROOT_PEM.replaceAll('CERTIFICATE', 'X509 CERTIFICATE'),
    ],
    [
      'a rejected block before a valid root',
      `-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n${ROOT_PEM}`,
    ],
  ])('fails explicitly instead of modelling %s', (_name, contents) => {
    expect(() => extractCertificateBlocks(contents)).toThrow(UNSUPPORTED_ERROR);
    expect(spawnSync).toHaveBeenCalledOnce();
  });

  // 【補足】古い Node が stderr に出す「extra certs を無視した」という警告からも、読み込めるか否かを
  // 推測しないこと（警告の有無に関係なく同じ例外になる）。
  it('does not infer loadability from a legacy warning', () => {
    spawnSync.mockReturnValue(
      legacyOracleResult('Warning: Ignoring extra certs from malformed.pem'),
    );

    expect(() => extractCertificateBlocks(ROOT_PEM)).toThrow(UNSUPPORTED_ERROR);
    expect(spawnSync).toHaveBeenCalledOnce();
  });
});
