/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger } from '../../utils/runLogger.js';
import { getConfigValue, subscribeConfigValue } from '../index.js';

// 【補足】このファイルの役割: 自動メモリ（Auto Memory＝会話から記憶を自動生成・保存する機能）の
// 段階的展開（rollout）用機能ゲート 'auto_memory' を解釈する。プロジェクト単位とユーザー単位の 2 つの既定値を持つ。
// 利用元: packages/harness/core/src/config/config.ts（getAutoMemoryFeatureGateConfig() で既定値を得て、
// setAutoMemoryFeatureGateChangeHandler() で変更時のメモリコンテキスト/システムプロンプト再構築を登録する）。
// 実際に有効かどうかはユーザーのローカル設定とマージした Config.isAutoMemoryEnabled() が最終決定する。

export const AUTO_MEMORY_FEATURE_GATE = 'auto_memory';

/**
 * Parsed `auto_memory` QCS payload. `project_enabled` and `user_enabled`
 * independently own the two TUI defaults.
 *
 * 日本語
 * QCS から届く `auto_memory` ペイロードを解析した結果。`project_enabled` と `user_enabled` が
 * TUI の 2 つの既定値をそれぞれ独立に決める。
 */
export interface AutoMemoryGateConfig {
  /** Default for project-scoped memory when the user has no local setting. （ユーザーがローカル設定をしていないときの、プロジェクト単位メモリの既定値） */
  projectEnabled: boolean;
  /** Default for user-scoped memory when the user has no local setting. （ユーザーがローカル設定をしていないときの、ユーザー単位メモリの既定値） */
  userEnabled: boolean;
}

// 【補足】ゲート値が無い/不正なときの既定（どちらも無効）。EnvConfigService は既定で両方 true の JSON を返す点に注意。
const DEFAULT_AUTO_MEMORY_GATE_CONFIG: AutoMemoryGateConfig = {
  projectEnabled: false,
  userEnabled: false,
};

// 【補足】現在の解決済み設定と、変更時に呼ぶコールバック（Config が 1 つだけ登録する）。
let currentConfig = DEFAULT_AUTO_MEMORY_GATE_CONFIG;
let onConfigChange:
  | ((config: Readonly<AutoMemoryGateConfig>) => void)
  | undefined;

function parseOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

// 【補足】JSON 文字列/オブジェクトから 2 つのフラグを取り出す。snake_case（project_enabled）を優先し、
// 無ければ camelCase（projectEnabled）も受け付ける。boolean 以外のフィールドは既定値（false）にする。
function parseGateValue(value: unknown): AutoMemoryGateConfig {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return DEFAULT_AUTO_MEMORY_GATE_CONFIG;
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return DEFAULT_AUTO_MEMORY_GATE_CONFIG;
  }
  const record = value as Record<string, unknown>;
  const projectEnabled =
    parseOptionalBoolean(
      record['project_enabled'] ?? record['projectEnabled'],
    ) ??
    DEFAULT_AUTO_MEMORY_GATE_CONFIG.projectEnabled;
  const userEnabled =
    parseOptionalBoolean(record['user_enabled'] ?? record['userEnabled']) ??
    DEFAULT_AUTO_MEMORY_GATE_CONFIG.userEnabled;
  return {
    projectEnabled,
    userEnabled,
  };
}

function refreshRemoteConfig(): void {
  const freshValue = getConfigValue(AUTO_MEMORY_FEATURE_GATE);
  currentConfig = parseGateValue(freshValue);
}

// 【補足】呼ぶたびに最新値を読み直して currentConfig を更新し、それを返す。
// Readonly<T> は全プロパティを読み取り専用にする型（呼び出し側による書き換えを型で禁止）。
export function getAutoMemoryFeatureGateConfig(): Readonly<AutoMemoryGateConfig> {
  refreshRemoteConfig();
  return currentConfig;
}

/**
 * Returns the raw QCS rollout state without applying the environment override.
 * Used to distinguish gray rollout from a manual opt-in.
 *
 * 日本語
 * 環境変数による上書きを適用しない、QCS の生の展開状態を返す。
 * 段階的展開（グレーリリース）による有効化と、ユーザーの手動オプトインを区別するために使う。
 */
export function isAutoMemoryFeatureGateEnabled(): boolean {
  const config = getAutoMemoryFeatureGateConfig();
  return config.projectEnabled || config.userEnabled;
}

export function isAutoMemoryProjectFeatureGateEnabled(): boolean {
  return getAutoMemoryFeatureGateConfig().projectEnabled;
}

export function isAutoMemoryUserFeatureGateEnabled(): boolean {
  return getAutoMemoryFeatureGateConfig().userEnabled;
}

/**
 * Returns the QCS Auto Memory rollout signal. Runtime scope enablement is owned
 * by `Config.isAutoMemoryEnabled()` and the merged settings.
 *
 * 日本語
 * QCS の Auto Memory 展開シグナルを返す。実行時に各スコープが有効かどうかは
 * `Config.isAutoMemoryEnabled()` とマージ済み settings が決める。
 */
export function resolveAutoMemoryEnabled(): boolean {
  return isAutoMemoryFeatureGateEnabled();
}

/**
 * Installs the process-local runtime callback used to refresh memory context
 * and the cached system prompt when the remote rollout changes.
 *
 * 日本語
 * リモートの展開状態が変わったときに、メモリコンテキストとキャッシュ済みシステムプロンプトを
 * 更新するための、プロセス内ランタイムのコールバックを設定する（undefined で解除）。
 * 【補足】呼び出し元: packages/harness/core/src/config/config.ts。
 */
export function setAutoMemoryFeatureGateChangeHandler(
  handler:
    | ((config: Readonly<AutoMemoryGateConfig>) => void)
    | undefined,
): void {
  onConfigChange = handler;
}

// 【補足】更新を購読し、2 つのフラグのどちらかが変わったときだけ onConfigChange を呼ぶ
// （同値の再配信で無駄にシステムプロンプトを作り直さないため）。`?.(` は「関数が設定されていれば呼ぶ」。
export function registerAutoMemoryFeature(): void {
  subscribeConfigValue(AUTO_MEMORY_FEATURE_GATE, (value) => {
    if (value === undefined) {
      return;
    }
      const nextConfig = parseGateValue(value);
      const changed =
        nextConfig.projectEnabled !== currentConfig.projectEnabled ||
        nextConfig.userEnabled !== currentConfig.userEnabled;
      currentConfig = nextConfig;

      runLogger.log('[config-service] auto_memory feature gate value received', {
        enabled:
          currentConfig.projectEnabled || currentConfig.userEnabled,
        projectEnabled: currentConfig.projectEnabled,
        userEnabled: currentConfig.userEnabled,
      });

      if (changed) {
        onConfigChange?.(currentConfig);
      }
  });
}

/** @internal test-only （テスト専用） */
export function _resetAutoMemoryFeatureGateForTesting(): void {
  currentConfig = DEFAULT_AUTO_MEMORY_GATE_CONFIG;
  onConfigChange = undefined;
}
