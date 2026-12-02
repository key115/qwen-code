/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';
import type { ThoughtSummary } from '@qwen-code/core';
import type { HistoryItemWithoutId } from '../types.js';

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

const EMPTY_PENDING: PendingHistoryValue = {
  pendingHistoryItems: [],
  pendingGeminiHistoryItems: [],
  thought: null,
};

export const PendingHistoryContext =
  createContext<PendingHistoryValue>(EMPTY_PENDING);

export const usePendingHistory = (): PendingHistoryValue =>
  useContext(PendingHistoryContext);
