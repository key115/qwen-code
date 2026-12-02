/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pem-certificate-blocks.ts の証明書検査で、子プロセスのオラクル
// （NODE_EXTRA_CA_CERTS を実際に読ませて受け入れた証明書を答えさせる Node プロセス）が
// 「答えられなかった」場合に、空の判定（＝証明書なし）へ潰さず ExtraCaInspectionError で
// 失敗する（fail closed）ことを検証する。spawnSync をモックし、正常応答と各種の異常応答を注入する。
// 空の判定に潰すと、呼び出し元の channel-worker-supervisor.ts がワーカーの CA バンドルから
// 運用者の信頼ルートを取り除いてしまう不具合（R22-2）があったため、その回帰防止テストである。
import { rootCertificates } from 'node:tls';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.mock() のファクトリから参照するので vi.hoisted() で先に作る。本体は spawnSync を
// 名前付き import と default import のどちらで使っても良いよう、両方を差し替えている。
const { spawnSync } = vi.hoisted(() => ({
  spawnSync: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return {
    ...original,
    default: { ...original, spawnSync },
    spawnSync,
  };
});

import {
  ExtraCaInspectionError,
  extractCertificateBlocks,
  loadableCertificates,
} from './pem-certificate-blocks.js';

const ROOT_PEM = `${rootCertificates[0]!}\n`;
const FAILED_ERROR =
  'Inspecting NODE_EXTRA_CA_CERTS failed before its contents could be judged.';

// 【補足】spawnSync の戻り値のうち本体が参照するフィールドだけを持つ偽の型。
// status が null なのはシグナルで kill された場合（終了コードなし）を表す。
interface FakeOracleResult {
  error: Error | undefined;
  status: number | null;
  stdout: string;
  stderr: string;
}

// 【補足】正常終了（status 0）し、payload を JSON で stdout に出したオラクルの結果を作る。
const oracleOk = (payload: unknown): FakeOracleResult => ({
  error: undefined,
  status: 0,
  stdout: JSON.stringify(payload),
  stderr: '',
});

/**
 * R22-2: every shape below is "the oracle could not answer" — a spawn
 * failure, a dead or killed child, a truncated or absurd protocol answer.
 * Collapsing them into an empty verdict made consumers strip operator trust
 * roots from worker bundles and blame file contents that were never judged.
 *
 * 日本語
 * R22-2: 以下の形はすべて「オラクルが答えられなかった」ことを表す — 起動の失敗、死んだ／kill された
 * 子プロセス、途中で切れた、またはあり得ないプロトコル応答。これらを空の判定に潰してしまうと、
 * 利用側がワーカーのバンドルから運用者の信頼ルートを取り除いたり、判定すらされていないファイル内容の
 * せいにしたりしていた。
 * 【補足】`ReadonlyArray<readonly [string, FakeOracleResult]>` は「読み取り専用タプル（名前, 結果）の
 * 読み取り専用配列」。it.each にそのまま渡し、名前がテスト名の %s に入る。
 */
const failedOracleResults: ReadonlyArray<readonly [string, FakeOracleResult]> =
  [
    [
      'a spawn error',
      {
        error: new Error('spawn ENOMEM'),
        status: null,
        stdout: '',
        stderr: '',
      },
    ],
    [
      'a non-zero exit',
      { error: undefined, status: 3, stdout: '', stderr: '' },
    ],
    [
      'a killed child',
      { error: undefined, status: null, stdout: '', stderr: '' },
    ],
    [
      'a truncated stdout',
      {
        error: undefined,
        status: 0,
        stdout: '{"certificates": ["-----BEGIN',
        stderr: '',
      },
    ],
    [
      'a non-object answer',
      { error: undefined, status: 0, stdout: '42', stderr: '' },
    ],
    ['a malformed certificates list', oracleOk({ certificates: [42] })],
    ['an unknown protocol', oracleOk({ something: true })],
  ];

describe('certificate loader oracle failures', () => {
  beforeEach(() => {
    spawnSync.mockReset();
  });

  // 【補足】正常なオラクルが返した証明書ブロックを（末尾の改行を落として）そのまま返すこと。
  it('returns the blocks a healthy oracle reports', () => {
    spawnSync.mockReturnValue(oracleOk({ certificates: [ROOT_PEM] }));

    expect(extractCertificateBlocks(ROOT_PEM)).toEqual([ROOT_PEM.trim()]);
  });

  // 【補足】正常なオラクルが空配列を返した場合だけは「ローダーは何も受け入れない」（undefined）とすること。
  // 異常時の例外と区別できることがこのテストの意味。
  it('keeps "the loader takes nothing" for a healthy empty answer', () => {
    spawnSync.mockReturnValue(oracleOk({ certificates: [] }));

    expect(extractCertificateBlocks('not a certificate\n')).toBeUndefined();
  });

  // 【補足】異常応答のそれぞれで、FailedExtraCaInspectionError（基底クラス ExtraCaInspectionError）を
  // 投げること。メッセージと型の両方を確認する。
  it.each(failedOracleResults)(
    'fails closed instead of answering nothing on %s',
    (_name, result) => {
      spawnSync.mockReturnValue(result);

      expect(() => extractCertificateBlocks(ROOT_PEM)).toThrow(FAILED_ERROR);
      expect(() => extractCertificateBlocks(ROOT_PEM)).toThrow(
        ExtraCaInspectionError,
      );
    },
  );

  // 【補足】X509Certificate を返す別の入口 loadableCertificates() でも、同じ例外がそのまま伝わること。
  it('throws through the certificate wrapper too', () => {
    spawnSync.mockReturnValue(failedOracleResults[0]![1]);

    expect(() => loadableCertificates(ROOT_PEM)).toThrow(
      ExtraCaInspectionError,
    );
  });
});
