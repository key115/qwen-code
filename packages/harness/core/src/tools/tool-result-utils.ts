/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */


// 【補足】このファイルの役割: ToolResult を扱う小さなヘルパー群。
// - 主な呼び出し元: packages/harness/core/src/core/coreToolHookTriggers.ts（フック結果の反映）、
//   tools/streaming-tool-executor.ts、tool-executor/streaming/tool-call-runner.ts。
// - llmContent（モデルに返す内容）は「文字列」「単一 Part」「Part 配列」のいずれかを取りうる
//   ユニオン型（PartListUnion）なので、その全パターンを扱う処理をここにまとめている。
import type { PartListUnion } from '@google/genai';
import type { ToolResult } from './tools.js';

/** Hard errors and semantic errors both indicate a failed tool outcome. */
// （hard error（error フィールド）と semantic error（isError フラグ）のどちらも、ツール結果の失敗を意味する。）
export function isToolResultFailure(result: ToolResult): boolean {
  return result.error !== undefined || result.isError === true;
}

/**
 * Appends a text suffix to a ToolResult's llmContent, handling all
 * PartListUnion variants (string, single Part, Part[]).
 * If llmContent is falsy, returns the suffix as a plain string.
 *
 * 日本語
 * ToolResult の llmContent の末尾にテキストを追加する。PartListUnion のすべての形
 * （文字列、単一の Part、Part 配列）に対応する。
 * llmContent が偽値（falsy）なら、追加テキストを単なる文字列として返す。
 * 【注意】配列の場合は元の配列を push で直接書き換え（破壊的変更）、同じ配列を返す。
 */
export function appendToLlmContent(
  llmContent: PartListUnion,
  suffix: string,
): PartListUnion {
  if (typeof llmContent === 'string') {
    return llmContent + suffix;
  } else if (Array.isArray(llmContent)) {
    llmContent.push({ text: suffix });
    return llmContent;
  } else if (llmContent) {
    return [llmContent, { text: suffix }];
  }
  return suffix;
}

/** Tells the model about a hook effect and keeps the plain notice for programmatic consumers. */
// （フックの効果をモデルに伝え、プログラムから利用する側のために平文の通知も保持する。）
// 【補足】llmText はモデル向けの文（llmContent の末尾に追加）、notice は UI 等が読む hookNotices 配列に追加する。
// `??=` は「左辺が null/undefined のときだけ代入する」演算子（Null 合体代入）。
export function appendHookNotice(
  result: ToolResult,
  notice: string,
  llmText: string,
): void {
  result.llmContent = appendToLlmContent(result.llmContent, llmText);
  (result.hookNotices ??= []).push(notice);
}
