/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger } from '../../utils/runLogger.js';
import { getConfigValue, subscribeConfigValue } from '../index.js';

// 【補足】このファイルの役割: バックグラウンドの Dream（記憶の統合・整理処理）を段階的に展開（rollout）するための機能ゲート。
// 利用元: packages/harness/core/src/services/autoDream/config.ts（settings で enabled が明示されていないときだけ参照）。
// EnvConfigService では既定値 '{"enabled":true}' が返るため、通常は有効になる。

export const AUTO_DREAM_FEATURE_GATE = 'auto_dream';

// 【補足】最後に解決した値。現状は書き込まれるだけで判定には使われていない（is...() は毎回読み直す）。
let currentEnabled = false;

// 【補足】gateParseUtils.parseEnabledGateValue() と異なり、'true' 等の素の文字列は受け付けない。
// オブジェクト（または JSON 文字列）で enabled === true のときだけ true、それ以外はすべて false。
function parseGateValue(value: unknown): boolean {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return false;
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  return (value as Record<string, unknown>)['enabled'] === true;
}

/**
 * Returns the QCS rollout switch for background Dream consolidation.
 * Missing or malformed values are disabled by default.
 *
 * 日本語
 * バックグラウンドの Dream 統合処理に対する QCS の展開スイッチを返す。
 * 値が無い、または形式が不正な場合は既定で無効。
 */
export function isAutoDreamFeatureGateEnabled(): boolean {
  currentEnabled = parseGateValue(
    getConfigValue(AUTO_DREAM_FEATURE_GATE),
  );
  return currentEnabled;
}

// 【補足】値の更新を購読して currentEnabled を更新しログを出す。undefined（削除）は無視する。
export function registerAutoDreamFeature(): void {
  subscribeConfigValue(AUTO_DREAM_FEATURE_GATE, (value) => {
    if (value === undefined) {
      return;
    }

    currentEnabled = parseGateValue(value);
      runLogger.log('[config-service] auto_dream feature gate value received', {
        enabled: currentEnabled,
      });
  });
}

/** @internal test-only （テスト専用） */
export function _resetAutoDreamFeatureGateForTesting(): void {
  currentEnabled = false;
}
