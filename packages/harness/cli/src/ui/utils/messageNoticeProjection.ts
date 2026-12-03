/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MessageType, type HistoryItemWithoutId } from '../types.js';

// 【補足】このファイルの役割: セッションからエラー通知や中断通知が届いたときに、
// 画面の状態（履歴・応答中テキスト・思考テキスト・承認待ちなど）をどう更新するかをまとめた関数群。
// ui/session/cliSessionBridge.ts から呼ばれる。状態の更新手段は target（コールバックの集まり）として
// 受け取るので、React の state 実装に依存せず単体テストしやすい。

// 【補足】リセット操作を受け取るための最小インターフェース。Java のインターフェースと違い、
// TypeScript は構造的型付け（structural typing）なので、同じ形のオブジェクトなら何でも渡せる。
interface MessageResetTarget {
  addHistoryItem: (item: HistoryItemWithoutId) => void;
  setIdle: () => void;
  clearAssistantText: () => void;
  clearThinkingText: () => void;
  clearThought: () => void;
}

// 【補足】エラーメッセージを履歴に 1 件追加するだけ（応答中の状態は触らない）。
export function appendMessageError(
  text: string,
  addHistoryItem: MessageResetTarget['addHistoryItem'],
): void {
  addHistoryItem({ type: MessageType.ERROR, text });
}

// 【補足】応答中の表示状態（Idle への遷移、組み立て中の応答テキスト・思考テキスト・思考サマリー）を全部消す。
function clearActiveMessage(target: MessageResetTarget): void {
  target.setIdle();
  target.clearAssistantText();
  target.clearThinkingText();
  target.clearThought();
}

// 【補足】エラーを履歴に残したうえで、応答中の状態をリセットする。これが無いと
// エラー後もスピナーや途中の応答テキストが表示されたままになる。
export function applyMessageError(
  text: string,
  target: MessageResetTarget,
): void {
  appendMessageError(text, target.addHistoryItem);
  clearActiveMessage(target);
}

// 【補足】処理の中断（ユーザーのキャンセルなど）を反映する。
// 1. 履歴が利用できない（サーバー側の履歴に中断が記録されない）場合だけ、通知文を INFO として画面履歴に足す。
// 2. permissionOnly（権限確認だけを取り消す中断）なら承認待ちだけを消し、応答は続行させる。
// 3. それ以外は応答中の状態と確定前の履歴（pendingHistory）を全部消して待機状態に戻す。
export function applyMessageInterruption(
  {
    message,
    historyAvailable,
    permissionOnly,
  }: {
    message: string;
    historyAvailable: boolean;
    permissionOnly: boolean;
  },
  target: MessageResetTarget & {
    clearApprovals: () => void;
    clearPendingHistory: () => void;
  },
): void {
  if (!historyAvailable && message) {
    target.addHistoryItem({ type: MessageType.INFO, text: message });
  }
  if (permissionOnly) {
    target.clearApprovals();
  } else {
    clearActiveMessage(target);
    target.clearPendingHistory();
  }
}
