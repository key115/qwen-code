/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルの応答が 1 件分完成したとき、その内容を UI の会話履歴に追加する。
// 応答は「思考テキスト（thinking、推論モデルの考え中の内容）」と「本文テキスト」に分かれて届くので、
// 思考は 'thinking' 項目、本文は MessageType.GEMINI（モデル応答を表す履歴種別。名前は元の Gemini CLI の名残）として追加する。
// 主な呼び出し元: ui/session/cliSessionBridge.ts。
// ストリーミング中の追加は assistantStreamProjection.ts が担当し、両者は ThinkingTextState
// （ui/state/thinkingTextState.ts）を共有して、同じ思考テキストを二重に履歴へ載せないようにしている。
import { parseThought } from '@qwen-code/core';
import { MessageType, type HistoryItemWithoutId } from '../types.js';
import type { ThinkingTextState } from '../state/thinkingTextState.js';

// 【補足】引数は 2 つのオブジェクトで、どちらも分割代入（destructuring）で中身を取り出している。
// 第 1 引数がデータ（思考テキストの配列と本文）、第 2 引数が依存（状態と履歴追加関数）。
// 関数を引数で受け取る形にしておくと、React の状態に直接依存せずテストしやすい。
export function appendAssistantMessageToHistory(
  { thinkingTexts, text }: { thinkingTexts: readonly string[]; text: string },
  {
    thinkingTextState,
    addHistoryItem,
  }: {
    thinkingTextState: ThinkingTextState;
    addHistoryItem: (item: HistoryItemWithoutId) => void;
  },
): void {
  for (const thinkingText of thinkingTexts) {
    if (!thinkingText.trim()) {
      continue;
    }
    // 【補足】markPersisted は初めて見るテキストなら記録して true、既にストリーミング側で履歴に載せた
    // テキストなら false を返す。false のときは重複になるので追加しない。
    if (!thinkingTextState.markPersisted(thinkingText)) {
      continue;
    }
    addHistoryItem({
      type: 'thinking',
      thought: parseThought(thinkingText),
    });
  }

  if (text.trim()) {
    addHistoryItem({ type: MessageType.GEMINI, text });
  }
}
