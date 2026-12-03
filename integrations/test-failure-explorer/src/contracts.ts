/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';

// 【補足】このファイルの役割: Test Failure Explorer 全体で共有する「契約（contract）」の定義。
// - 上限値（ファイルサイズ、件数、ツール結果の文字数など）とレポート ID の形式
// - エラーコード付きの例外クラス ExplorerError
// - 正規化済みレポート（NormalizedReport）と保存スナップショット（ReportSnapshot）の zod スキーマ
// vitest-report.ts（Vitest JSON → NormalizedReport 変換）、report-store.ts（スナップショット保存/読込）、
// report-query.ts（MCP ツールの応答生成）、mcp.ts、app/ 以下の UI がここを参照する。
// 【補足】zod はスキーマを宣言し実行時に検証するライブラリ。`z.infer<typeof schema>` で
// スキーマから TypeScript 型を自動導出できる（Java で Bean Validation 付きクラスを書く代わりに、
// 検証ルールと型を 1 か所で定義するイメージ）。
//
// 【補足】各上限値の意味:
// - MAX_SOURCE_BYTES: 取り込む元の Vitest JSON の最大サイズ（10 MiB）
// - MAX_SNAPSHOT_BYTES: 正規化後に保存するスナップショットの最大サイズ（20 MiB）
// - MAX_FILES / MAX_ASSERTIONS: テストファイル数 / アサーション（個々のテストケース）数の上限
// - MAX_RESULT_CHARS: 1 回のツール結果テキストの最大文字数（LLM のコンテキストを溢れさせないため）
// - MAX_DETAIL_CHARS: diagnostics などの長いフィールドを分割して読むときの 1 チャンクの最大文字数
// - REPORT_ID_PATTERN: レポート ID は "r1_" + SHA-256 の 16 進 64 文字（r1 は ID 形式のバージョン）
export const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
export const MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024;
export const MAX_FILES = 2_000;
export const MAX_ASSERTIONS = 20_000;
export const MAX_RESULT_CHARS = 24_000;
export const MAX_DETAIL_CHARS = 8_000;
export const REPORT_ID_PATTERN = /^r1_[0-9a-f]{64}$/;
// 【補足】ADAPTER は「どの入力形式をどのバージョンの変換器で正規化したか」の識別子。レポート ID の
// ハッシュ材料にも含まれるため、変換ロジックを変えたら version を上げると別 ID になる。
// `as const` を付けるとプロパティが readonly かつリテラル型（'vitest-json-3.2' など）になる。
export const ADAPTER = { name: 'vitest-json-3.2', version: 1 } as const;
// 【補足】PROVENANCE（出所情報）: このツールは「レポートファイルだけ」を根拠にしており、
// テストプロセスの終了コード・実行が最後まで完了したか・未処理エラー・テスト対象コミットは
// 分からない、ということを常に明示するための固定値。LLM が「レポート上 success=true だから
// テストは成功した」と誤って断定しないよう、ツール結果に毎回含める。
export const PROVENANCE = {
  kind: 'report-only',
  processExitCode: 'unknown',
  runCompleteness: 'unknown',
  unhandledErrors: 'unavailable',
  testedCommit: 'unknown',
} as const;

// 【補足】ツールが返すエラーの種類。ユニオン型（'A' | 'B' | ...）は Java の enum に近いが、
// 実体は単なる文字列で、取り得る値をコンパイラがチェックする。
// mcp.ts の errorResult() で `CODE: メッセージ` 形式に整形されて MCP クライアントへ返る。
export type ExplorerErrorCode =
  | 'INVALID_REPORT'
  | 'REPORT_TOO_LARGE'
  | 'PATH_OUTSIDE_WORKSPACE'
  | 'REPORT_UNAVAILABLE'
  | 'INVALID_QUERY'
  | 'STORAGE_ERROR';

// 【補足】利用者に見せてよい（内部パスやスタックを含まない）メッセージだけを持つ例外。
// これ以外の例外は mcp.ts で 'STORAGE_ERROR' の定型メッセージに置き換えられる。
// `readonly code` のようにコンストラクタ引数に修飾子を付けると、そのままフィールドとして宣言・代入される
// （TypeScript の parameter property 構文）。
export class ExplorerError extends Error {
  constructor(
    readonly code: ExplorerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ExplorerError';
  }
}

// 【補足】Vitest がアサーション（テストケース）ごとに報告するステータス。
export const testStatusSchema = z.enum([
  'passed',
  'failed',
  'skipped',
  'pending',
  'todo',
  'disabled',
]);
export type TestStatus = z.infer<typeof testStatusSchema>;
// 【補足】count: 0 以上の安全な整数（Number.MAX_SAFE_INTEGER 以下）、time: 有限な 0 以上の数値（ミリ秒）。
// location はテストの定義位置（行・列）。報告されない場合は null。
const count = z.number().int().nonnegative().safe();
const time = z.number().finite().nonnegative();
const locationSchema = z
  .object({ line: count, column: count })
  .strict()
  .nullable();

// 【補足】reportedSchema: Vitest JSON のトップレベルにある「レポート自身が申告した」集計値。
// 後述の computed（実際の中身から数え直した値）と分けて保持し、両者の食い違いは
// consistencyWarnings として利用者に示す（レポートの申告値を鵜呑みにしないため）。
// `.strict()` は未知のプロパティがあれば検証エラーにする指定。
export const reportedSchema = z
  .object({
    numTotalTestSuites: count,
    numPassedTestSuites: count,
    numFailedTestSuites: count,
    numPendingTestSuites: count,
    numTotalTests: count,
    numPassedTests: count,
    numFailedTests: count,
    numPendingTests: count,
    numTodoTests: count,
    startTime: time,
    success: z.boolean(),
  })
  .strict();

// 【補足】reportItemSchema: 正規化後の 1 項目。kind が 'assertion' なら個々のテストケース、
// 'file-error' ならテストファイル自体の失敗（import エラーなどでケースが実行されなかったもの）。
// itemId は "f<ファイル番号>:a<アサーション番号>" または "f<ファイル番号>:error" の形式
// （例: "f3:a12", "f0:error"）。UI やクエリの failureIds 指定、ViewSpec の参照はこの ID を使う。
export const reportItemSchema = z
  .object({
    itemId: z.string().regex(/^f\d+:(?:a\d+|error)$/),
    kind: z.enum(['assertion', 'file-error']),
    fileIndex: count,
    assertionIndex: count.optional(),
    path: z.string(),
    title: z.string(),
    fullName: z.string(),
    status: testStatusSchema,
    diagnostics: z.string(),
    duration: time.nullable(),
    location: locationSchema,
  })
  .strict();
export type ReportItem = z.infer<typeof reportItemSchema>;

// 【補足】normalizedReportSchema: vitest-report.ts の parseVitestReport() が出力する正規化済みレポート。
// - adapter / provenance: 変換器と出所情報（固定値。上の ADAPTER / PROVENANCE と一致必須）
// - reported: レポートの申告値、computed: files/items から数え直した値
// - consistencyWarnings: reported と computed の不一致などの警告文
// - files: テストファイルごとの結果。items にそのファイルのアサーションとファイルエラーが入る
//   （1 ファイルあたり最大で全アサーション数 + ファイルエラー 1 件なので MAX_ASSERTIONS + 1）
export const normalizedReportSchema = z
  .object({
    adapter: z
      .object({ name: z.literal(ADAPTER.name), version: z.literal(1) })
      .strict(),
    provenance: z
      .object({
        kind: z.literal('report-only'),
        processExitCode: z.literal('unknown'),
        runCompleteness: z.literal('unknown'),
        unhandledErrors: z.literal('unavailable'),
        testedCommit: z.literal('unknown'),
      })
      .strict(),
    reported: reportedSchema,
    computed: z
      .object({
        fileEntries: count,
        passedFiles: count,
        failedFiles: count,
        assertions: count.max(MAX_ASSERTIONS),
        statuses: z
          .object({
            passed: count,
            failed: count,
            skipped: count,
            pending: count,
            todo: count,
            disabled: count,
          })
          .strict(),
        fileErrors: count,
        failures: count,
      })
      .strict(),
    consistencyWarnings: z.array(z.string()),
    files: z
      .array(
        z
          .object({
            fileIndex: count,
            path: z.string(),
            status: z.enum(['passed', 'failed']),
            startTime: time,
            endTime: time,
            items: z.array(reportItemSchema).max(MAX_ASSERTIONS + 1),
          })
          .strict(),
      )
      .max(MAX_FILES),
  })
  .strict();
export type NormalizedReport = z.infer<typeof normalizedReportSchema>;

// 【補足】reportSnapshotSchema: ReportStore（report-store.ts）が .qwen/test-failure-explorer/reports/
// に保存する不変（immutable）スナップショットの形式。正規化レポートに次を足したもの:
// - schemaVersion: スナップショット形式のバージョン
// - reportId: 取り込み元パス・元ファイルのハッシュ等から決定的に計算した ID
// - source: 取り込み元のワークスペース相対パス、SHA-256、バイト数
// - importedAt: 取り込み日時（ISO 8601）
// - snapshotChecksum: snapshotChecksum 自身を除く本体の SHA-256。読込時の改ざん・破損検知に使う
// `.extend()` は既存の object スキーマにフィールドを追加した新スキーマを作る（Java の継承に近い）。
export const reportSnapshotSchema = normalizedReportSchema
  .extend({
    schemaVersion: z.literal(1),
    reportId: z.string().regex(REPORT_ID_PATTERN),
    source: z
      .object({
        relativePath: z.string(),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        bytes: count.max(MAX_SOURCE_BYTES),
      })
      .strict(),
    importedAt: z.string().datetime(),
    snapshotChecksum: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type ReportSnapshot = z.infer<typeof reportSnapshotSchema>;
