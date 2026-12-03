/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル応答のストリーミング差分（delta）を 1 つずつ UI の状態に反映する。
// 差分は 2 種類:
//   - text_delta: 本文の断片。届いたら、それまでに溜めた思考テキストを履歴に確定させてから本文に追記する。
//   - thinking_delta: 思考の断片。溜めておき、parseThought で要約（件名など）を取り出して「考え中」表示を更新する。
// 主な呼び出し元: ui/session/cliSessionBridge.ts。完成時の処理は assistantMessageProjection.ts。
import { parseThought, type ThoughtSummary } from '@qwen-code/core';
import type { AssistantStreamDelta } from '../../session/sessionPort.js';
import type { HistoryItemWithoutId } from '../types.js';
import type { ThinkingTextState } from '../state/thinkingTextState.js';

export function applyAssistantStreamDelta(
  delta: AssistantStreamDelta,
  {
    thinkingTextState,
    appendAssistantText,
    setThought,
    addHistoryItem,
  }: {
    thinkingTextState: ThinkingTextState;
    appendAssistantText: (text: string) => void;
    setThought: (thought: ThoughtSummary | null) => void;
    addHistoryItem: (item: HistoryItemWithoutId) => void;
  },
): void {
  // 【補足】本文が始まった＝思考が終わった、とみなして思考を履歴に移し、考え中の表示（thought）を消す。
  if (delta.type === 'text_delta') {
    flushAccumulatedThinkingToHistory(addHistoryItem, thinkingTextState);
    appendAssistantText(delta.text);
    setThought(null);
    return;
  }

  if (delta.type === 'thinking_delta') {
    const thinkingText = thinkingTextState.append(delta.text);
    const parsed = parseThought(thinkingText);
    if (parsed) {
      setThought(parsed);
    }
  }
}

// 【補足】溜まっている思考テキストを取り出し（内部は空になる）、空白だけのものや
// 既に履歴に載せたものを除いて 'thinking' 項目として追加する。
function flushAccumulatedThinkingToHistory(
  addHistoryItem: (item: HistoryItemWithoutId) => void,
  thinkingTextState: ThinkingTextState,
): void {
  const thinkingText = thinkingTextState.takePending();
  if (!thinkingText.trim()) {
    return;
  }
  if (!thinkingTextState.markPersisted(thinkingText)) {
    return;
  }
  addHistoryItem({
    type: 'thinking',
    thought: parseThought(thinkingText),
  });
}
