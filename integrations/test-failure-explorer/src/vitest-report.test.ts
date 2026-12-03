/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_ASSERTIONS,
  MAX_FILES,
  normalizedReportSchema,
} from './contracts.js';
import { parseVitestReport } from './vitest-report.js';

// 【補足】このファイルの役割: vitest-report.ts の parseVitestReport() のテスト。
// parseVitestReport() は Vitest の JSON レポーター出力（信頼できない外部入力）を検証し、
// contracts.ts の normalizedReportSchema 形式（ファイル→項目の正規化レポート）に変換する。
// report-store.ts がレポート取り込み時に呼ぶ。ここでは主に次を確認する:
//   1. 実際の Vitest 3.2.7 が出力したフィクスチャ（../test-fixtures/*.json）を正しく正規化できる
//   2. Vitest の集計値（reported）と、項目から数え直した値（computed）を混同しない
//   3. 「success: true」から終了コード等を推測しない（provenance は unknown のまま）
//   4. 不正データや上限超過は例外（INVALID_REPORT / REPORT_TOO_LARGE）で拒否し、空の成功をでっち上げない
//   5. 巨大入力を全要素走査する前に拒否する（DoS 対策）

// 【補足】以下 3 つはテスト入力を組み立てるヘルパー。assertion() は 1 テストケース、
// file() は 1 テストファイル分、report() は Vitest JSON レポート全体を表す最小の妥当データ。

function assertion(status = 'failed') {
  return {
    ancestorTitles: ['suite'],
    fullName: 'suite repeated title',
    title: 'repeated title',
    status,
    failureMessages: status === 'failed' ? ['Error: failure'] : [],
  };
}
function file(
  assertions: unknown[] = [assertion()],
  status = 'failed',
  message = '',
) {
  return {
    name: '/workspace/example.test.ts',
    status,
    message,
    startTime: 100,
    endTime: 101,
    assertionResults: assertions,
  };
}
function report(files = [file()]) {
  return {
    numTotalTestSuites: 3,
    numPassedTestSuites: 0,
    numFailedTestSuites: 3,
    numPendingTestSuites: 0,
    numTotalTests: 1,
    numPassedTests: 0,
    numFailedTests: 1,
    numPendingTests: 0,
    numTodoTests: 0,
    startTime: 100,
    success: false,
    testResults: files,
  };
}

describe('Vitest 3.2 report normalization', () => {
  // 【補足】コミット済みの実 Vitest 出力を読み、ファイル数・アサーション数・失敗数・ファイルエラー数が
  // フィクスチャのソースから独立に分かっている値と一致するかを確認する（パーサー自身の出力を期待値にしない）。
  // 列の意味: [ファイル名, fileEntries, assertions, failures, fileErrors]。
  // 最後にスキーマで再 parse して形が契約どおりであることも確かめる。
  it.each([
    ['mixed.json', 2, 4, 1, 0],
    ['file-error.json', 1, 0, 1, 1],
    ['statuses.json', 1, 4, 0, 0],
    ['no-tests-fail.json', 0, 0, 0, 0],
    ['no-tests-pass.json', 0, 0, 0, 0],
    ['unhandled.json', 1, 1, 0, 0],
    ['duplicate-titles.json', 1, 2, 2, 0],
    ['hostile-text.json', 1, 1, 1, 0],
    ['duplicate-paths.derived.json', 2, 4, 4, 0],
  ])(
    'normalizes committed runner output %s against independently known source facts',
    (name, files, assertions, failures, fileErrors) => {
      const raw: unknown = JSON.parse(
        readFileSync(
          new URL(`../test-fixtures/${name}`, import.meta.url),
          'utf8',
        ),
      );
      const parsed = parseVitestReport(raw);
      expect(parsed.computed).toMatchObject({
        fileEntries: files,
        assertions,
        failures,
        fileErrors,
      });
      expect(parsed.consistencyWarnings).toEqual([]);
      expect(normalizedReportSchema.parse(parsed)).toEqual(parsed);
    },
  );

  // 【補足】未処理の Promise 拒否（unhandled rejection）があると、プロセスは失敗終了してもレポート上は
  // success: true になる。レポートだけでは分からないので、終了コードは 'unknown'、未処理エラーは
  // 'unavailable' として「分からない」ことを明示する設計を確認する。
  it('exposes the real unhandled-rejection fixture as report success with unknown execution', () => {
    const raw: unknown = JSON.parse(
      readFileSync(
        new URL('../test-fixtures/unhandled.json', import.meta.url),
        'utf8',
      ),
    );
    const parsed = parseVitestReport(raw);
    expect(parsed.reported.success).toBe(true);
    expect(parsed.provenance.processExitCode).toBe('unknown');
    expect(parsed.provenance.unhandledErrors).toBe('unavailable');
    expect(parsed.files[0].items[0].status).toBe('passed');
    expect(parsed.files[0].items[0].diagnostics).toBe('');
  });

  // 【補足】Vitest は skip したテストを集計値 numPendingTests に入れるが、個々の行の status は 'skipped'。
  // 行ごとの状態（computed）と集計値（reported）を別々に保持し、勝手に読み替えないことを確認する。
  it('preserves statuses observed by the real runner and the separate pending aggregate', () => {
    const raw: unknown = JSON.parse(
      readFileSync(
        new URL('../test-fixtures/statuses.json', import.meta.url),
        'utf8',
      ),
    );
    const parsed = parseVitestReport(raw);
    expect(parsed.computed.statuses).toEqual({
      passed: 1,
      failed: 0,
      skipped: 2,
      pending: 0,
      todo: 1,
      disabled: 0,
    });
    expect(parsed.reported.numPendingTests).toBe(2);
  });

  // 【補足】numTotalTestSuites（describe も含むスイート数）をファイル数と混同しないこと、
  // 各項目に 'f<ファイル番号>:a<アサーション番号>' の連番 ID を振ること、
  // 未知のトップレベルキー（coverageMap）は出力に持ち込まないことを確認する。
  it('keeps suite counters separate from files and assigns ordinal identities', () => {
    const parsed = parseVitestReport({
      ...report([file([assertion(), assertion()]), file()]),
      numTotalTests: 3,
      numFailedTests: 3,
      coverageMap: { ignored: true },
    });
    expect(parsed.reported.numTotalTestSuites).toBe(3);
    expect(parsed.computed.fileEntries).toBe(2);
    expect(parsed.consistencyWarnings).toEqual([]);
    expect(
      parsed.files.flatMap((entry) => entry.items.map((item) => item.itemId)),
    ).toEqual(['f0:a0', 'f0:a1', 'f1:a0']);
    expect(normalizedReportSchema.parse(parsed)).toEqual(parsed);
    expect(parsed).not.toHaveProperty('coverageMap');
  });

  // 【補足】6 種類のステータスがそれぞれ別に数えられ、集計値 numPendingTests は元の値のまま保持されることを確認する。
  // `.map(assertion)` は各ステータス文字列を assertion(status) に渡している。
  it('separates skipped, pending, todo and disabled without renaming pending totals', () => {
    const parsed = parseVitestReport({
      ...report([
        file(
          ['passed', 'failed', 'skipped', 'pending', 'todo', 'disabled'].map(
            assertion,
          ),
        ),
      ]),
      numTotalTests: 6,
      numPassedTests: 1,
      numTodoTests: 1,
      numPendingTests: 2,
    });
    expect(parsed.computed.statuses).toEqual({
      passed: 1,
      failed: 1,
      skipped: 1,
      pending: 1,
      todo: 1,
      disabled: 1,
    });
    expect(parsed.reported.numPendingTests).toBe(2);
    expect(parsed.consistencyWarnings).toEqual([]);
  });

  // 【補足】ファイル単位のエラー（収集エラー等）の扱い:
  //   - 失敗ファイルでアサーションが 0 件なら 'file-error' 項目を合成する（メッセージ無しなら diagnostics は空）
  //   - アサーションがあり、メッセージも無い失敗ファイル（files[0]）には余計な file-error 項目を足さない
  //   - status 'passed' なのにメッセージがあるファイルは矛盾として consistencyWarnings に出す
  it('retains file-level errors while avoiding redundant empty file diagnostics', () => {
    const parsed = parseVitestReport(
      report([
        file(),
        file([], 'failed', 'Collection failed'),
        file([], 'failed'),
        file([assertion()], 'failed', 'File-specific problem'),
        file([], 'passed', 'Inconsistent passed file'),
      ]),
    );
    expect(parsed.computed.fileErrors).toBe(4);
    expect(parsed.computed.failures).toBe(5);
    expect(parsed.files[0].items).toHaveLength(1);
    expect(parsed.files[2].items[0]).toMatchObject({
      kind: 'file-error',
      diagnostics: '',
    });
    expect(parsed.files[4].items[0].status).toBe('passed');
    expect(
      parsed.consistencyWarnings.some((warning) =>
        warning.includes('File entry 4'),
      ),
    ).toBe(true);
  });

  // 【補足】任意項目（duration / location）が欠落していても null でも null に正規化され、
  // failureMessages: null は空文字の diagnostics になることを確認する。
  it('handles absent optional duration/location and null diagnostics', () => {
    const parsed = parseVitestReport(
      report([file([{ ...assertion(), failureMessages: null }])]),
    );
    expect(parsed.files[0].items[0]).toMatchObject({
      diagnostics: '',
      duration: null,
      location: null,
    });
    const nulls = parseVitestReport(
      report([file([{ ...assertion(), duration: null, location: null }])]),
    );
    expect(nulls.files[0].items[0]).toMatchObject({
      duration: null,
      location: null,
    });
  });

  // 【補足】全テスト成功のレポートでも、プロセス終了コード・実行の完全性・未処理エラー・テスト対象コミットは
  // レポートからは分からないので、すべて 'unknown' / 'unavailable' のまま（kind: 'report-only'）であることを確認する。
  it('never infers process exit, unhandled errors or tested commit from success', () => {
    const parsed = parseVitestReport({
      ...report([file([assertion('passed')], 'passed')]),
      numFailedTestSuites: 0,
      numPassedTestSuites: 3,
      numPassedTests: 1,
      numFailedTests: 0,
      success: true,
    });
    expect(parsed.provenance).toEqual({
      kind: 'report-only',
      processExitCode: 'unknown',
      runCompleteness: 'unknown',
      unhandledErrors: 'unavailable',
      testedCommit: 'unknown',
    });
    expect(parsed.consistencyWarnings).toEqual([]);
  });

  // 【補足】テスト 0 件のレポートは警告なしで受け入れる。一方、集計値と実際の項目数が食い違う場合
  // （numFailedTests が 0 なのに失敗項目がある、success: true なのに失敗がある）は警告文を出すことを確認する。
  it('keeps no-test reports report-only and warns about inconsistent comparable counts', () => {
    const parsed = parseVitestReport({
      ...report([]),
      numTotalTests: 0,
      numFailedTests: 0,
    });
    expect(parsed.computed.assertions).toBe(0);
    expect(parsed.reported.success).toBe(false);
    expect(parsed.consistencyWarnings).toEqual([]);
    const mismatch = parseVitestReport({
      ...report(),
      numFailedTests: 0,
      success: true,
    });
    expect(mismatch.consistencyWarnings).toEqual([
      'numFailedTests reports 0 but entries contain 1.',
      'Report success is true despite failure entries.',
    ]);
  });

  // 【補足】負数・小数・文字列の真偽値・欠落した testResults・未知ステータス・文字列でない失敗メッセージ・
  // 無限大の duration など、必須データが不正な場合は INVALID_REPORT で例外にする。
  // 不正部分を黙って捨てて「空の成功レポート」にしてしまうと、失敗を見逃す危険があるため。
  it.each([
    { ...report(), numTotalTests: -1 },
    { ...report(), numTotalTests: 1.5 },
    { ...report(), success: 'true' },
    { ...report(), testResults: undefined },
    report([file([{ ...assertion(), status: 'broken' }])]),
    report([file([{ ...assertion(), failureMessages: [3] }])]),
    report([file([{ ...assertion(), duration: Infinity }])]),
  ])(
    'rejects invalid essential data instead of inventing an empty success',
    (value) => {
      expect(() => parseVitestReport(value)).toThrow(
        expect.objectContaining({ code: 'INVALID_REPORT' }),
      );
    },
  );

  // 【補足】ファイル数・アサーション数が上限（MAX_FILES / MAX_ASSERTIONS）を 1 つでも超えたら、
  // 一部を切り捨てるのではなく REPORT_TOO_LARGE で全体を拒否することを確認する。
  it('rejects oversized collections without dropping records', () => {
    expect(() =>
      parseVitestReport(
        report(Array.from({ length: MAX_FILES + 1 }, () => file([]))),
      ),
    ).toThrow(expect.objectContaining({ code: 'REPORT_TOO_LARGE' }));
    expect(() =>
      parseVitestReport(
        report([
          file(Array.from({ length: MAX_ASSERTIONS + 1 }, () => assertion())),
        ]),
      ),
    ).toThrow(expect.objectContaining({ code: 'REPORT_TOO_LARGE' }));
  });

  it.each([
    [
      'files',
      MAX_FILES,
      (entries: unknown[]) => ({ ...report(), testResults: entries }),
    ],
    [
      'assertions',
      MAX_ASSERTIONS,
      (entries: unknown[]) => report([file(entries)]),
    ],
    [
      'assertions across files',
      MAX_ASSERTIONS / 2,
      (entries: unknown[]) => report([file(entries), file(entries)]),
    ],
  ])('checks the raw %s limit before reading elements', (_, limit, wrap) => {
    // 【補足】配列の 0 番目を getter（vi.fn）に差し替え、読まれたら例外を投げるようにする。
    // 上限超過の判定が配列の length だけで行われ、要素を 1 つも読まずに拒否されること
    // （巨大入力の検証で時間を浪費しないこと）を read が呼ばれていないことで確かめる。
    // 'assertions across files' は複数ファイルの合計で上限を数えることの確認。
    const entries: unknown[] = Array(limit + 1).fill(null);
    const read = vi.fn(() => {
      throw new Error('Oversized collection was traversed');
    });
    Object.defineProperty(entries, 0, { get: read });
    expect(() => parseVitestReport(wrap(entries))).toThrow(
      expect.objectContaining({ code: 'REPORT_TOO_LARGE' }),
    );
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['files', (entries: unknown[]) => ({ ...report(), testResults: entries })],
    ['assertions', (entries: unknown[]) => report([file(entries)])],
    [
      'ancestor titles',
      (entries: unknown[]) =>
        report([file([{ ...assertion(), ancestorTitles: entries }])]),
    ],
    [
      'failure messages',
      (entries: unknown[]) =>
        report([file([{ ...assertion(), failureMessages: entries }])]),
    ],
  ])(
    'stops recursively validating %s at the first invalid element',
    (name, wrap) => {
      // 【補足】entries[0] は null（不正）なので、そこで検証が止まるはず。2 番目の要素
      // （files の場合はそのファイルの name プロパティ）を getter にして、読まれていないことで
      // 「最初の不正要素で再帰検証を打ち切る」ことを確認する。
      const entries: unknown[] = [null, null];
      const read = vi.fn(() => null);
      if (name === 'files') {
        const next = file([]);
        Object.defineProperty(next, 'name', { get: read });
        entries[1] = next;
      } else {
        Object.defineProperty(entries, 1, { get: read });
      }
      expect(() => parseVitestReport(wrap(entries))).toThrow(
        expect.objectContaining({ code: 'INVALID_REPORT' }),
      );
      expect(read).not.toHaveBeenCalled();
    },
  );

  // 【補足】境界値の正常系: ファイル数もアサーション総数もちょうど上限なら受け入れる。
  it('accepts reports at both collection limits', () => {
    const parsed = parseVitestReport(
      report(
        Array.from({ length: MAX_FILES }, () =>
          file(
            Array.from({ length: MAX_ASSERTIONS / MAX_FILES }, () =>
              assertion(),
            ),
          ),
        ),
      ),
    );
    expect(parsed.computed).toMatchObject({
      fileEntries: MAX_FILES,
      assertions: MAX_ASSERTIONS,
    });
  });
});
