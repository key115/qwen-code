/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { isFeatureOpen } from '../../config/feature-flags.js';
import { runLogger } from '../../utils/runLogger.js';
import { getConfigValue, subscribeConfigValue } from '../index.js';

// 【補足】このファイルの役割: コンテキストウィンドウ（モデルが一度に扱えるトークン量）の段階選択 UI を
// 表示するかを決める機能ゲート 'context_window_selection'。
// 利用元: packages/harness/cli/src/ui/utils/contextWindow.ts、packages/harness/cli/src/ui/session/sessionConfig.ts、
// packages/harness/cli/src/config/config.ts など（isContextWindowSelectionEnabled()）。

export const CONTEXT_WINDOW_SELECTION_GATE = 'context_window_selection';

// Default ON: the selector only renders for models whose catalog entry
// has `context_config` (multi-tier models), so single-tier models are a
// no-op. A server-side gate value or the branded `FEATURE_CONTEXT_WINDOW_SELECTION`
// override still wins via parseEnabled below.
//
// 日本語
// 既定は ON。選択 UI はカタログエントリに `context_config` を持つモデル（複数段階のモデル）でしか
// 表示されないので、単一段階のモデルでは何も起きない。サーバー側のゲート値や、ブランド付きの
// `FEATURE_CONTEXT_WINDOW_SELECTION` 環境変数による上書きは、下の parseEnabled を通じて引き続き優先される。
// 【注意: 実装との差異】resolveEnabled() は `currentEnabled || isFeatureOpen(...)` なので、環境変数は「有効化」方向にしか
// 効かない（リモートが無効でも環境変数で ON にはできるが、環境変数で OFF にはできない）。
let currentEnabled = true;

// 【補足】gateParseUtils.parseEnabledGateValue() とほぼ同じだが、null/undefined を false とみなす点が異なる。
// そのため `{}`（enabled なし）や `{"enabled": null}` は「無効」と解釈される。
function parseEnabled(value: unknown): boolean | undefined {
  if (value == null) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === '' || normalized === 'false' || normalized === '0') {
      return false;
    }
    if (normalized === 'true' || normalized === '1') return true;
    try {
      return parseEnabled(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  if (typeof value !== 'object') return undefined;
  const enabled = (value as Record<string, unknown>)['enabled'];
  return parseEnabled(enabled);
}

// 【補足】最新値を読み、解釈できれば currentEnabled を更新（不正値なら前回値を維持）。
// 最後に config/feature-flags.ts の isFeatureOpen()（ブランド接頭辞付きの環境変数 <接頭辞>FEATURE_CONTEXT_WINDOW_SELECTION、
// 接頭辞は brand.ts の ENV_FEATURE_PREFIX）と OR を取る。
function resolveEnabled(): boolean {
  const freshValue = getConfigValue(CONTEXT_WINDOW_SELECTION_GATE);
  if (freshValue !== undefined) {
    const parsed = parseEnabled(freshValue);
    if (parsed !== undefined) {
      currentEnabled = parsed;
    }
  }
  return currentEnabled || isFeatureOpen(CONTEXT_WINDOW_SELECTION_GATE);
}

export function isContextWindowSelectionEnabled(): boolean {
  return resolveEnabled();
}

// 【補足】更新を購読する。undefined は無視、解釈不能な値は警告して前回値を維持、有効な値なら反映する。
export function registerContextWindowSelectionFeature(): void {
  subscribeConfigValue(CONTEXT_WINDOW_SELECTION_GATE, (value) => {
    if (value === undefined) {
      return;
    }

    const parsed = parseEnabled(value);
    if (parsed === undefined) {
      runLogger.warn(
        '[config-service] Ignoring invalid context_window_selection feature gate value',
        { value },
      );
      return;
    }
    currentEnabled = parsed;
    runLogger.log(
      '[config-service] context_window_selection feature gate value received',
      { enabled: parsed },
    );
  });
}
