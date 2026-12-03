/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger } from '../../utils/runLogger.js';
import { getConfigValue, subscribeConfigValue } from '../index.js';
import { parseEnabledGateValue } from './gateParseUtils.js';

// 【補足】このファイルの役割: Windows で PowerShell ツールを公開するかを QCS（リモート設定）側で決める機能ゲート
// 'powershell_tool' を解釈する。
// 利用元: packages/harness/core/src/tools/powerShellFeatureGate.ts（Windows かつ環境変数
// <接頭辞>USE_POWERSHELL_TOOL による上書きが無いときだけ isPowerShellToolQcsEnabled() を参照し、
// Bash / PowerShell どちらのシェルツールを公開するかを決める）。

export const POWERSHELL_TOOL_FEATURE_GATE = 'powershell_tool';

// 【補足】currentEnabled: 最後に有効だった値。hasResolvedValue: 一度でも有効な値を QCS から受け取ったか
// （「QCS 未配信で既定の false」と「QCS が明示的に false」を区別するため）。
let currentEnabled = false;
let hasResolvedValue = false;

// 【補足】null（値の明示的な削除等）は false とみなし、それ以外は共通パーサーで解釈する。
function parseEnabled(value: unknown): boolean | undefined {
  if (value == null) return false;
  return parseEnabledGateValue(value);
}

function resolveEnabled(): boolean {
  const freshValue = getConfigValue(POWERSHELL_TOOL_FEATURE_GATE);
  if (freshValue !== undefined) {
    const parsed = parseEnabled(freshValue);
    if (parsed !== undefined) {
      currentEnabled = parsed;
      hasResolvedValue = true;
    }
  }
  return currentEnabled;
}

export function isPowerShellToolQcsEnabled(): boolean {
  return resolveEnabled();
}

// 【補足】QCS から有効な値を受け取ったことがあるか（最新値を読み直してから判定する）。
// 【推測】現時点でリポジトリ内の本番コードからの呼び出しは見当たらない。
export function hasPowerShellToolQcsValue(): boolean {
  resolveEnabled();
  return hasResolvedValue;
}

// 【補足】更新を購読する。undefined は無視、不正値は警告して前回値を維持、有効な値なら反映する。
export function registerPowerShellToolFeature(): void {
  subscribeConfigValue(POWERSHELL_TOOL_FEATURE_GATE, (value) => {
    if (value === undefined) return;
    const parsed = parseEnabled(value);
    if (parsed === undefined) {
      runLogger.warn(
        '[config-service] Ignoring invalid powershell_tool feature gate value',
        { value },
      );
      return;
    }
    currentEnabled = parsed;
    hasResolvedValue = true;
    runLogger.log(
      '[config-service] powershell_tool feature gate value received',
      { enabled: parsed },
    );
  });
}

/** @internal test-only （テスト専用） */
export function _resetPowerShellToolFeatureGateForTesting(): void {
  currentEnabled = false;
  hasResolvedValue = false;
}
