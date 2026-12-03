/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CoreToolCallStatus } from '../types.js';
import type {
  HistoryItemWithoutId,
  HistoryItemToolGroup,
  IndividualToolCallDisplay,
} from '../types.js';

// 【補足】このファイルの役割: 履歴アイテムの配列から、ツール呼び出し（tool_group）の状態を
// 調べるヘルパー群。主に ui/AppContainer.tsx が「ツール実行中か」「承認待ちか」を判定して
// 入力欄やスピナーの状態を決めるのに使う。

// 【補足】確定前の履歴に、実行中（Executing）のツールが 1 つでもあれば true。
export function isToolExecuting(
  pendingHistoryItems: HistoryItemWithoutId[],
): boolean {
  return pendingHistoryItems.some((item) => {
    if (item && item.type === 'tool_group') {
      return item.tools.some(
        (tool) => CoreToolCallStatus.Executing === tool.status,
      );
    }
    return false;
  });
}

// 【補足】ユーザーの承認待ち（AwaitingApproval）のツールが 1 つでもあれば true。
// filter の `(item): item is HistoryItemToolGroup` は型ガード（type guard）で、
// 以降の処理で item を tool_group 型として扱えるよう TypeScript に教えている。
export function isToolAwaitingConfirmation(
  pendingHistoryItems: HistoryItemWithoutId[],
): boolean {
  return pendingHistoryItems
    .filter((item): item is HistoryItemToolGroup => item.type === 'tool_group')
    .some((item) =>
      item.tools.some(
        (tool) => CoreToolCallStatus.AwaitingApproval === tool.status,
      ),
    );
}

// 【補足】全 tool_group の中のツール呼び出しを 1 本の配列に平坦化（flatMap）して返す。
// PendingToolConfirmationQueue.tsx が承認待ちの一覧を作るのに使う。
export function getAllToolCalls(
  historyItems: HistoryItemWithoutId[],
): IndividualToolCallDisplay[] {
  return historyItems
    .filter((item): item is HistoryItemToolGroup => item.type === 'tool_group')
    .flatMap((group) => group.tools);
}
