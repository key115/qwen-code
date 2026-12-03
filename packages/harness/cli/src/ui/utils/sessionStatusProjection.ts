/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MessageType,
  StreamingState,
  type HistoryItemWithoutId,
  type ModelQueueProps,
} from '../types.js';

// 【補足】このファイルの役割: セッションの生の状態（承認待ち数・応答テキスト・ワーカー状態など）を、
// UI が使う StreamingState や表示用のキュー情報に「射影（projection）」する純粋関数群。
// ui/session/cliSessionBridge.ts から呼ばれ、入力欄の有効/無効やスピナー表示に影響する。

// 【補足】優先順位: (1) ツール実行の承認待ちが 1 件でもあれば WaitingForConfirmation、
// (2) 応答テキストの受信中・ワーカー実行中・送信処理中なら Responding、(3) それ以外は Idle。
// 承認待ちを最優先にしないと、ユーザーが承認しなければ進まない状態なのに「応答中」と表示されてしまう。
export function getSessionStreamingState({
  pendingApprovalCount,
  pendingAssistantText,
  workerStatus,
  isSubmitting,
}: {
  pendingApprovalCount: number;
  pendingAssistantText: string;
  workerStatus: string;
  isSubmitting: boolean;
}): StreamingState {
  if (pendingApprovalCount > 0) return StreamingState.WaitingForConfirmation;
  if (pendingAssistantText || workerStatus === 'running' || isSubmitting) {
    return StreamingState.Responding;
  }
  return StreamingState.Idle;
}

// 【補足】確定前の履歴（pendingHistory）からモデルキュー待ちのアイテムを探し、その表示情報を返す。
// 最後の三項演算子で type を再確認しているのは、find() の戻り値の型を TypeScript に
// 絞り込ませる（型の narrowing）ため。これで queueItem.modelQueue に安全にアクセスできる。
export function getActiveModelQueue(
  pendingHistory: HistoryItemWithoutId[] | null,
): ModelQueueProps | null {
  const queueItem = pendingHistory?.find(
    (item) => item.type === MessageType.MODEL_QUEUE,
  );
  return queueItem?.type === MessageType.MODEL_QUEUE
    ? queueItem.modelQueue
    : null;
}
