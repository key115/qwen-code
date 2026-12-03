/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import {
  ADAPTER,
  ExplorerError,
  MAX_ASSERTIONS,
  MAX_FILES,
  PROVENANCE,
  reportedSchema,
  testStatusSchema,
  type NormalizedReport,
  type ReportItem,
} from './contracts.js';

// 【補足】このファイルの役割: Vitest 3.2 の JSON レポーター出力（`--reporter=json` で生成される JSON）を
// 検証し、このツール独自の正規化形式 NormalizedReport（contracts.ts）に変換する。
// report-store.ts の ReportStore.importReport() から parseVitestReport() が呼ばれる。
// 変換時に「レポートが申告する集計値」と「中身から数え直した値」を比較し、食い違いを警告として残す。
//
// 【補足】failFastArray: 配列要素を 1 つずつ検証し、最初の不正要素で即座に失敗する配列スキーマを作る。
// 通常の z.array() は全要素を検証してすべてのエラーを集めるため、数万件の不正データだと
// エラー収集だけで重くなる。ここでは最初のエラー 1 件だけ記録して打ち切る。
// `z.unknown().transform(...)` は「何でも受け取り、変換関数内で自前検証する」書き方で、
// ctx.addIssue() + z.NEVER を返すと検証失敗扱いになる。<T> はジェネリクス（Java と同様）。
function failFastArray<T>(element: z.ZodType<T>) {
  return z.unknown().transform((value, ctx): T[] => {
    if (!Array.isArray(value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Expected an array.',
      });
      return z.NEVER;
    }
    const entries: T[] = [];
    for (const entry of value) {
      const result = element.safeParse(entry);
      if (!result.success) {
        ctx.addIssue({ ...result.error.issues[0] });
        return z.NEVER;
      }
      entries.push(result.data);
    }
    return entries;
  });
}

// 【補足】Vitest JSON の 1 アサーション（テストケース）の形。ancestorTitles は親 describe 名の配列、
// failureMessages は失敗時のメッセージ（スタックトレース含む）の配列。nullish は null または undefined 可。
// sourceSchema はレポート全体の形: トップレベルの集計値（reportedSchema）+ testResults（ファイルごとの結果）。
// message はファイル単位のエラーメッセージ（import 失敗など）。
// `.strip()` は未知のプロパティを黙って捨てる指定（Vitest が追加フィールドを出しても受け付けるため。
// contracts.ts 側の `.strict()` とは逆の方針）。
const optionalTime = z.number().finite().nonnegative().nullish();
const assertionSchema = z.object({
  ancestorTitles: failFastArray(z.string()),
  fullName: z.string(),
  title: z.string(),
  status: testStatusSchema,
  failureMessages: failFastArray(z.string()).nullable(),
  duration: optionalTime,
  location: z
    .object({
      line: z.number().int().nonnegative().safe(),
      column: z.number().int().nonnegative().safe(),
    })
    .nullish(),
});
const sourceSchema = reportedSchema
  .extend({
    testResults: failFastArray(
      z.object({
        name: z.string(),
        status: z.enum(['passed', 'failed']),
        message: z.string(),
        startTime: z.number().finite().nonnegative(),
        endTime: z.number().finite().nonnegative(),
        assertionResults: failFastArray(assertionSchema),
      }),
    ),
  })
  .strip();

// 【補足】スキーマ検証の前に、ファイル数とアサーション総数だけを軽くチェックする。
// 巨大なレポートをフル検証する前に REPORT_TOO_LARGE で早期に拒否するため。
// 形が想定外のときは何もせず return し、判定は後続のスキーマ検証に任せる。
function checkCollectionLimits(value: unknown): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    !('testResults' in value) ||
    !Array.isArray(value.testResults)
  ) {
    return;
  }
  let assertions = 0;
  if (
    value.testResults.length > MAX_FILES ||
    value.testResults.some((file: unknown) => {
      if (
        file !== null &&
        typeof file === 'object' &&
        'assertionResults' in file &&
        Array.isArray(file.assertionResults)
      ) {
        assertions += file.assertionResults.length;
      }
      return assertions > MAX_ASSERTIONS;
    })
  ) {
    throw new ExplorerError(
      'REPORT_TOO_LARGE',
      `Reports support at most ${MAX_FILES} file entries and ${MAX_ASSERTIONS} assertions.`,
    );
  }
}

// 【補足】Vitest JSON を NormalizedReport に変換する。手順:
// 1. 件数上限チェック → スキーマ検証（不正なら INVALID_REPORT）
// 2. 分割代入で testResults とそれ以外（= 申告値 reported）に分ける
// 3. ファイルごとに、各アサーションを itemId "f<i>:a<j>" の項目に変換しつつステータス別件数を数える
//    （diagnostics は failureMessages を空行区切りで連結）
// 4. ファイルにメッセージがある、または失敗なのに失敗アサーションが無い場合は "f<i>:error" の
//    file-error 項目を追加する（例: import エラーでケースが 1 件も実行されなかったファイル）
// 5. ファイル単位・全体の矛盾（passed なのに失敗証拠あり、終了時刻 < 開始時刻、件数不一致、
//    success=true なのに失敗あり）を consistencyWarnings に追加する
// 申告値は修正せずそのまま残し、判断は利用者や LLM に委ねる。
export function parseVitestReport(value: unknown): NormalizedReport {
  checkCollectionLimits(value);
  const result = sourceSchema.safeParse(value);
  if (!result.success) {
    throw new ExplorerError(
      'INVALID_REPORT',
      'Expected a Vitest 3.2 JSON report with valid counters, files, and assertions.',
    );
  }
  const { testResults, ...reported } = result.data;
  const computed: NormalizedReport['computed'] = {
    fileEntries: testResults.length,
    passedFiles: 0,
    failedFiles: 0,
    assertions: 0,
    statuses: {
      passed: 0,
      failed: 0,
      skipped: 0,
      pending: 0,
      todo: 0,
      disabled: 0,
    },
    fileErrors: 0,
    failures: 0,
  };
  const consistencyWarnings: string[] = [];
  const files = testResults.map((file, fileIndex) => {
    if (file.status === 'passed') computed.passedFiles++;
    else computed.failedFiles++;
    const items: ReportItem[] = file.assertionResults.map(
      (assertion, assertionIndex) => {
        computed.assertions++;
        computed.statuses[assertion.status]++;
        if (assertion.status === 'failed') computed.failures++;
        return {
          itemId: `f${fileIndex}:a${assertionIndex}`,
          kind: 'assertion',
          fileIndex,
          assertionIndex,
          path: file.name,
          title: assertion.title,
          fullName: assertion.fullName,
          status: assertion.status,
          diagnostics: assertion.failureMessages?.join('\n\n') ?? '',
          duration: assertion.duration ?? null,
          location: assertion.location ?? null,
        };
      },
    );
    const failedAssertions = items.some((item) => item.status === 'failed');
    if (
      file.message !== '' ||
      (file.status === 'failed' && !failedAssertions)
    ) {
      items.push({
        itemId: `f${fileIndex}:error`,
        kind: 'file-error',
        fileIndex,
        path: file.name,
        title: 'File-level diagnostic',
        fullName: 'File-level diagnostic',
        status: file.status,
        diagnostics: file.message,
        duration: null,
        location: null,
      });
      computed.fileErrors++;
      if (file.status === 'failed') computed.failures++;
    }
    if (file.status === 'passed' && (file.message !== '' || failedAssertions)) {
      consistencyWarnings.push(
        `File entry ${fileIndex} is passed but contains failure evidence.`,
      );
    }
    if (file.endTime < file.startTime) {
      consistencyWarnings.push(
        `File entry ${fileIndex} ends before its reported start time.`,
      );
    }
    return {
      fileIndex,
      path: file.name,
      status: file.status,
      startTime: file.startTime,
      endTime: file.endTime,
      items,
    };
  });
  // 【補足】申告値と単純比較できる項目だけを並べ、1 つずつ比較する。
  // `Object.keys(...) as Array<keyof typeof comparable>` は、Object.keys の戻り値が string[] になってしまう
  // TypeScript の仕様を補うための型アサーション（キャスト）。
  const comparable = {
    numTotalTests: computed.assertions,
    numPassedTests: computed.statuses.passed,
    numFailedTests: computed.statuses.failed,
    numTodoTests: computed.statuses.todo,
  };
  for (const key of Object.keys(comparable) as Array<keyof typeof comparable>) {
    if (reported[key] !== comparable[key]) {
      consistencyWarnings.push(
        `${key} reports ${reported[key]} but entries contain ${comparable[key]}.`,
      );
    }
  }
  // Pending totals include skipped and unfinished tests, not only skipped tests.
  // （訳）Vitest の numPendingTests は skipped だけでなく未完了（pending）のテストも含む合計値。
  // 【補足】disabled が 1 件でもあると内訳の対応が確定できないため、その場合は比較しない【推測】。
  if (computed.statuses.disabled === 0) {
    const pending = computed.statuses.pending + computed.statuses.skipped;
    if (reported.numPendingTests !== pending) {
      consistencyWarnings.push(
        `numPendingTests reports ${reported.numPendingTests} but pending/skipped entries contain ${pending}.`,
      );
    }
  }
  if (reported.success && computed.failures > 0) {
    consistencyWarnings.push('Report success is true despite failure entries.');
  }
  return {
    adapter: ADAPTER,
    provenance: PROVENANCE,
    reported,
    computed,
    consistencyWarnings,
    files,
  };
}
