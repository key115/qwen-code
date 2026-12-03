/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { REPORT_ID_PATTERN } from '../contracts.js';

// 【補足】このファイルの役割: UI（app/App.tsx）で利用者が選んだ失敗項目について、
// 「この失敗を分析して」という LLM への依頼文を組み立てる。app/main.tsx の sendAnalysis 実装が
// MCP App の app.sendMessage()（ホストの会話にユーザーメッセージとして投稿）で送信し、
// App.tsx は利用者が手動でコピーできるよう、同じ文面をテキストエリアにも表示する。
//
// 【補足】SendAnalysis: 選択した failureId 一覧を送る関数の型。signal で送信の中断ができ、
// 結果の isError で失敗を判定する。実装は app/main.tsx で作られ、ReportApp（App.tsx）に props で渡される
// （テストではモックに差し替え可能）。
export type SendAnalysis = (
  failureIds: string[],
  signal: AbortSignal,
) => Promise<{ isError?: boolean }>;

// 【補足】依頼文を生成する。次のいずれかなら例外を投げる:
// reportId の形式不正 / 選択が 0 件または 21 件以上 / 重複あり / failureId の形式不正。
// 依頼文には「読み取り専用で分析し、ファイル変更やテスト再実行はしない」「観察事実と推測を区別する」
// と明記し、末尾に reportId と itemIds を JSON で付ける（LLM が test_report_query で証拠を読めるように）。
// 【補足】UI から送られる文は LLM にとって「ユーザーの依頼」になるため、自由文ではなく ID だけを
// 埋め込み、レポート内の信頼できない文字列が依頼文に混入しないようにしている。
export function analysisRequestText(
  reportId: string,
  failureIds: string[],
): string {
  if (
    !REPORT_ID_PATTERN.test(reportId) ||
    failureIds.length === 0 ||
    failureIds.length > 20 ||
    new Set(failureIds).size !== failureIds.length ||
    failureIds.some(
      (id) => !/^f(?:0|[1-9]\d{0,3}):(?:a(?:0|[1-9]\d{0,4})|error)$/.test(id),
    )
  ) {
    throw new Error('Select 1–20 unique failure IDs from this report.');
  }
  return `Read-only analysis of these test failures. Use test_report_query to inspect the original snapshot evidence first, and distinguish observed facts from possible causes. Analyze only; do not modify files or rerun tests.\n${JSON.stringify({ reportId, itemIds: failureIds }, null, 2)}`;
}
