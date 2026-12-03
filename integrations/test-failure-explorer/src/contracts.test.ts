/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: contracts.ts の reportSnapshotSchema（ディスクに保存するスナップショットの zod スキーマ）の単体テスト。
// report-store.ts は取り込んだレポートを <workspace>/.qwen/test-failure-explorer/reports/ に JSON で保存し、
// 後で読み込むときにこのスキーマで検証する。ここでは
//   - 実データ（test-fixtures/mixed.json）を正規化したものが JSON 往復しても検証を通り、値が変わらないこと
//   - 改ざん・破損・未対応バージョンのキャッシュは拒否すること
// を確かめる。キャッシュの検証が甘いと、壊れたファイルから誤った（または空の）結果を表示してしまう。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { reportSnapshotSchema } from './contracts.js';
import { parseVitestReport } from './vitest-report.js';

// 【補足】保存されるスナップショットと同じ形の値を作るヘルパー。本物のパーサー parseVitestReport() の出力に、
// 保存時に付くメタ情報（スキーマバージョン・レポート ID・元ファイル情報・取り込み時刻・チェックサム）を足す。
function persistedSnapshot() {
  const raw: unknown = JSON.parse(
    readFileSync(
      new URL('../test-fixtures/mixed.json', import.meta.url),
      'utf8',
    ),
  );
  return {
    ...parseVitestReport(raw),
    schemaVersion: 1,
    reportId: `r1_${'a'.repeat(64)}`,
    source: {
      relativePath: '.qwen/test-reports/mixed.json',
      sha256: 'b'.repeat(64),
      bytes: 100,
    },
    importedAt: '2026-10-10T00:00:00.000Z',
    snapshotChecksum: 'c'.repeat(64),
  };
}

describe('persisted snapshot contract', () => {
  // 【補足】JSON.stringify → JSON.parse の往復（＝ディスクへ書いて読み戻すのと同じ）をしても、
  // スキーマ検証を通り元の値と完全に一致することを確認する。Date 型などの JSON 化で失われる値が無いことの確認でもある。
  it('validates a complete JSON roundtrip of normalized real report data', () => {
    const value = persistedSnapshot();
    const parsed = reportSnapshotSchema.parse(
      JSON.parse(JSON.stringify(value)),
    );
    expect(parsed).toEqual(value);
  });

  // 【補足】不正・未対応のキャッシュ状態を 1 項目ずつ差し替えて、すべて拒否されることを確認する:
  // 未知のスキーマバージョン、別のアダプター（jest）、パストラバーサル風の reportId、SHA-256 でないチェックサム、
  // 不正な provenance（出自情報）、日時でない importedAt、未知のフィールド。
  it.each([
    { schemaVersion: 2 },
    { adapter: { name: 'jest', version: 1 } },
    { reportId: '../outside.json' },
    { snapshotChecksum: 'not-a-sha256' },
    { provenance: { kind: 'report-only', processExitCode: 0 } },
    { importedAt: 'yesterday' },
    { unexpected: 'not a normalized product field' },
  ])('rejects unsupported or malformed cached state', (fields) => {
    expect(
      reportSnapshotSchema.safeParse({ ...persistedSnapshot(), ...fields })
        .success,
    ).toBe(false);
  });

  // 【補足】ネストした項目（テストケース）のステータスが未知の値（'broken'）なら、該当項目を黙って捨てて
  // 「失敗 0 件の正常なキャッシュ」として扱うのではなく、全体を拒否することを確認する。
  it('rejects unknown nested statuses instead of producing a successful empty cache', () => {
    const value = persistedSnapshot();
    const first = value.files[0].items[0];
    const malformed: unknown = {
      ...value,
      files: [{ ...value.files[0], items: [{ ...first, status: 'broken' }] }],
    };
    expect(reportSnapshotSchema.safeParse(malformed).success).toBe(false);
  });
});
