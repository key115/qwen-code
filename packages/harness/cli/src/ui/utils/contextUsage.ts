/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  calculateTokenWarningState,
  calculateTokenWarningStateForContextWindow,
  getEffectiveContextWindowSize,
  getRawContextWindowSize,
  type Model,
} from '@qwen-code/core';

/**
 * Returns the fraction of the model's raw context window currently used.
 * Used purely for display ("X% used") — auto-compact / blocking decisions
 * use the buffer-aware threshold helpers from core instead.
 */
// モデルのコンテキストウィンドウ全体に占める現在の使用量の割合を返す。
// 「X% used」という表示専用の値。
// 自動圧縮や実行の抑止には、余裕分を考慮するコアのしきい値判定を使う。
export function getContextUsagePercentage(
  promptTokenCount: number,
  model: Model | undefined,
  resolvedContextWindow?: number,
): number {
  if (!model && resolvedContextWindow === undefined) {
    return 0;
  }
  const limit = getRawContextWindowSize(model, resolvedContextWindow);
  if (limit <= 0) {
    return 0;
  }
  return promptTokenCount / limit;
}

/**
 * True when usage has crossed the warning buffer above the auto-compact
 * threshold (the same ladder used for amber/red coloring).
 */
// 使用量が自動圧縮のしきい値より上の警告用の余裕分を超えると true。
// 黄と赤の表示色の切り替えにも同じ段階を使う。
export function isContextUsageHigh(
  promptTokenCount: number,
  model: Model | undefined,
  resolvedContextWindow?: number,
): boolean {
  if (!model && resolvedContextWindow === undefined) {
    return false;
  }
  return resolvedContextWindow === undefined
    ? calculateTokenWarningState(promptTokenCount, model)
        .isAboveWarningThreshold
    : calculateTokenWarningStateForContextWindow(
        promptTokenCount,
        getEffectiveContextWindowSize(model, resolvedContextWindow),
      ).isAboveWarningThreshold;
}

/**
 * True when usage has hit the absolute blocking limit. The Composer uses this
 * to warn; the agent loop auto-compacts first and only refuses the final
 * request if it is still over the same limit.
 */
// 使用量が処理を止める絶対上限に達すると true。
// Composer はこれを使って警告する。
// エージェントループは先に自動圧縮を試し、その後も同じ上限を超えている場合に限り最終的なリクエストを拒否する。
export function isAtBlockingLimit(
  promptTokenCount: number,
  model: Model | undefined,
  resolvedContextWindow?: number,
): boolean {
  if (!model && resolvedContextWindow === undefined) {
    return false;
  }
  return resolvedContextWindow === undefined
    ? calculateTokenWarningState(promptTokenCount, model).isAtBlockingLimit
    : calculateTokenWarningStateForContextWindow(
        promptTokenCount,
        getEffectiveContextWindowSize(model, resolvedContextWindow),
      ).isAtBlockingLimit;
}
