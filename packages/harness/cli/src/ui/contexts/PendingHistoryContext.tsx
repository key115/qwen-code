/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';
import type { ThoughtSummary } from '@qwen-code/core';
import type { HistoryItemWithoutId } from '../types.js';

// 【補足】このファイルの役割: モデル応答のストリーミング中に「まだ確定していない履歴項目」と
// 「モデルの思考（thought）」を配る Context。
// 値は ui/AppContainer.tsx が `<PendingHistoryContext.Provider value={pendingHistoryValue}>` で渡し、
// 応答表示部分（MainContent など）が usePendingHistory() で読む。
// 応答が完了すると項目は確定した履歴（UIState の history）に移る。

/**
 * Per-delta streaming state, deliberately kept out of `UIState`.
 *
 * Both arrays are rebuilt on every assistant delta and `thought` is re-parsed
 * on every thinking delta. While they lived in the giant `uiState` memo they
 * changed its identity on every delta, so all ~50 `useUIState()` consumers
 * re-rendered even though only a handful read them.
 */
// ストリーミングの差分ごとの状態は意図的に UIState の外に置く。
// アシスタントの差分が届くたびに両方の配列を作り直し、思考の差分が届くたびに thought を再解析する。
// 以前は大きな uiState のメモ化対象に含まれ、差分のたびにその参照が変わったため、実際に値を読む箇所はわずかでも useUIState() を使う約 50 箇所すべてが再描画されていた。
export interface PendingHistoryValue {
  pendingHistoryItems: HistoryItemWithoutId[];
  pendingGeminiHistoryItems: HistoryItemWithoutId[];
  /** Current model thought while streaming; null outside thinking phases. */
  // ストリーミング中のモデルの思考。
  // 思考段階以外では null。
  thought: ThoughtSummary | null;
}

// 【補足】Provider が無い場合の既定値（空）。createContext に既定値を渡しているので、
// usePendingHistory() は例外を投げず、テストなどでも空の状態として動く。
const EMPTY_PENDING: PendingHistoryValue = {
  pendingHistoryItems: [],
  pendingGeminiHistoryItems: [],
  thought: null,
};

export const PendingHistoryContext =
  createContext<PendingHistoryValue>(EMPTY_PENDING);

export const usePendingHistory = (): PendingHistoryValue =>
  useContext(PendingHistoryContext);
