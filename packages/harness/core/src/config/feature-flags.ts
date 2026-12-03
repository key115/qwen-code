/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { ENV_FEATURE_PREFIX } from './brand.js';

// 【補足】このファイルの役割: 環境変数ベースの機能フラグ（feature flag）判定を提供する。
// 環境変数名は `ENV_FEATURE_PREFIX + 機能名`（既定ブランドでは `QWEN_FEATURE_<NAME>` 形式）。
// 主な呼び出し元: packages/harness/core/src/config/config.ts（tasks/worktree の有効化判定）、
// packages/harness/core/src/skills/bundled/index.ts、
// packages/harness/core/src/messaging/cross-session-feature.ts など。

// ---------------------------------------------------------------------------
// Worktree — always enabled
// ---------------------------------------------------------------------------
// Worktree（git worktree 機能）— 常に有効

/** Determine whether the worktree feature should be active. （worktree 機能を有効にすべきかを判定する。現状は常に true） */
export function resolveWorktreeEnabled(): boolean {
  return true;
}

// ---------------------------------------------------------------------------
// Generic feature gate — ENV_FEATURE_PREFIX + <NAME>
// ---------------------------------------------------------------------------
// 汎用の機能ゲート — 環境変数 ENV_FEATURE_PREFIX + <機能名> で切り替える

// 【補足】環境変数が未設定のときの既定値。ここに無い機能は既定で無効（false）。

const FEATURE_DEFAULTS: Record<string, boolean> = {
  TASKS: true,
};

export const TASKS_FEATURE_NAME = 'TASKS';
export const TASKS_FEATURE_ENV = `${ENV_FEATURE_PREFIX}${TASKS_FEATURE_NAME}`;

/**
 * Checks whether a named feature flag is enabled via environment variable.
 * Reads `<BRAND_PREFIX>FEATURE_<NAME>`. Falls back to FEATURE_DEFAULTS when unset.
 * Set to `0` or `false` to explicitly disable a default-on feature.
 *
 * 日本語
 * 名前付きの機能フラグが環境変数で有効化されているかを確認する。
 * `<BRAND_PREFIX>FEATURE_<NAME>` を読み、未設定なら FEATURE_DEFAULTS にフォールバックする。
 * 既定で有効な機能を明示的に無効にするには `0` または `false` を設定する。
 *
 * 【補足】名前は大文字化して照合する。値は `1` / `true` のみが有効扱いで、それ以外
 * （`yes` や `TRUE` など）はすべて無効扱いになる点に注意。
 */
export function isFeatureOpen(name: string): boolean {
  const key = name.toUpperCase();
  const value = process.env[`${ENV_FEATURE_PREFIX}${key}`];
  if (value === undefined || value === '') {
    return FEATURE_DEFAULTS[key] ?? false;
  }
  return value === '1' || value === 'true';
}

// 【補足】タスク機能（TASKS）の有効判定。既定は有効。config.ts から呼ばれる。
export function resolveTasksEnabled(): boolean {
  return isFeatureOpen(TASKS_FEATURE_NAME);
}
