/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger } from '../../utils/runLogger.js';
import { getConfigValue, subscribeConfigValue } from '../index.js';
import { parseEnabledGateValue } from './gateParseUtils.js';

// 【補足】このファイルの役割: 非同期ユーザー対話（async user interaction）機能の ON/OFF を決める機能ゲート。
// 値が無い・解釈できない場合は有効（true）とみなす。
// 利用元: packages/harness/cli/src/thread-manager/thread-session/handlers/initializeHandlers.ts
// （ensureConfigReadyForRequest() の後に読み、config.setAsyncUserInteractionEnabled() へ反映）。

export const ASYNC_USER_INTERACTION_FEATURE_GATE = 'async_user_interaction';

// 【補足】毎回 getConfigValue() で読み直すのでキャッシュは持たない。`?? true` は「undefined なら true」。
export function isAsyncUserInteractionFeatureGateEnabled(): boolean {
  return (
    parseEnabledGateValue(getConfigValue(ASYNC_USER_INTERACTION_FEATURE_GATE)) ??
    true
  );
}

// 【補足】購読は値の受信をログに残すだけ（状態は保持しない）。
export function registerAsyncUserInteractionFeature(): void {
  subscribeConfigValue(ASYNC_USER_INTERACTION_FEATURE_GATE, (value) => {
    runLogger.log(
      '[config-service] async_user_interaction feature gate value received',
      { enabled: parseEnabledGateValue(value) ?? true },
    );
  });
}
