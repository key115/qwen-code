/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';

// 【補足】このファイルの役割: LLM に送る会話履歴（API history = Content[]）の各要素に、
// API へは送られない「隠しメタデータ」を付け外しするユーティリティ。
// - プロンプト ID: その Content がどのユーザープロンプト（ターン）に属するかを示す。
// - ディレクトリコンテキスト印: セッション開始時などに注入される作業ディレクトリ情報の Content であることを示す。
// キーに Symbol を使うことで、JSON.stringify や structuredClone の対象外となり、API リクエストや
// 永続化データには混入しない（Java でいう transient フィールドに近い効果）。
// 主な利用箇所: packages/core/src/core/client.ts（markApiHistoryDirectoryContext）、
// packages/core/src/core/llm-chat.ts（isApiHistoryDirectoryContext / cloneApiHistory）、
// packages/core/src/services/session-api-history.ts、packages/cli/src/acp-integration/session/Session.ts。
const API_HISTORY_PROMPT_ID = Symbol('apiHistoryPromptId');
const DIRECTORY_CONTEXT = Symbol('directoryContext');

// 【補足】Content に Symbol キーの任意プロパティを足した交差型（intersection type, `&`）。
// 型上だけの拡張で、実行時は同じオブジェクトに Symbol プロパティを直接書き込む。
type IdentifiedContent = Content & {
  [API_HISTORY_PROMPT_ID]?: string;
  [DIRECTORY_CONTEXT]?: boolean;
};

// 【補足】Content にディレクトリコンテキストの印を付け、同じオブジェクトを返す（破壊的変更）。
// client.ts で chat.addHistory(markApiHistoryDirectoryContext(context)) のように連鎖して使われる。
export function markApiHistoryDirectoryContext(content: Content): Content {
  (content as IdentifiedContent)[DIRECTORY_CONTEXT] = true;
  return content;
}

export function clearApiHistoryDirectoryContext(content: Content): void {
  delete (content as IdentifiedContent)[DIRECTORY_CONTEXT];
}

// 【補足】ディレクトリコンテキスト Content と判定する条件（すべて満たす必要あり）:
// 1. role が 'user'
// 2. 印（DIRECTORY_CONTEXT）が付いている
// 3. parts がすべてテキストのみ（画像や関数呼び出しを含まない）
// 4. プロンプト ID が付いていない（= 実際のユーザープロンプトではない）
// llm-chat.ts の appendCuratedContent() では、連続する user Content を 1 つに結合する際、
// ディレクトリコンテキストに実際のユーザー入力が結合されたら印を外す（clearApiHistoryDirectoryContext）
// 判定に使われる。
export function isApiHistoryDirectoryContext(content: Content): boolean {
  return (
    content.role === 'user' &&
    (content as IdentifiedContent)[DIRECTORY_CONTEXT] === true &&
    content.parts?.every((part) => typeof part.text === 'string') === true &&
    getApiHistoryPromptId(content) === undefined
  );
}

export function cloneApiHistory(history: Content[]): Content[] {
  // structuredClone drops the non-serialized prompt and context boundaries.
  // structuredClone はシリアライズされないプロンプト境界・コンテキスト境界（Symbol キーの印）を落としてしまう。
  // 【補足】そのため、まず `...content`（スプレッド構文は自身の Symbol キーもコピーする）で印を写し、
  // 続く `...structuredClone(content)` で parts などの通常プロパティを深いコピーで上書きする。
  // 結果として「中身はディープコピー、印は保持」した複製になる。
  return history.map((content) => ({
    ...content,
    ...structuredClone(content),
  }));
}

// 【補足】Content にプロンプト ID を付与する。promptId が空でない文字列のときだけ付け、
// それ以外（undefined・数値など）は何もしない。引数を unknown 型にして呼び出し側の型チェックを緩めている。
export function markApiHistoryPrompt(
  content: Content,
  promptId: unknown,
): void {
  if (typeof promptId === 'string' && promptId.length > 0) {
    (content as IdentifiedContent)[API_HISTORY_PROMPT_ID] = promptId;
  }
}

export function getApiHistoryPromptId(content: Content): string | undefined {
  return (content as IdentifiedContent)[API_HISTORY_PROMPT_ID];
}
