/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 擬似端末（PTY）で対話的コマンドを操作する Bash PTY ツール群
// （tools/bash-pty.ts）を有効にするかを環境変数で判定する。
// config/config.ts（ツール登録時）、tools/shell.ts、tools/definitions/dynamic-declaration-helpers.ts から参照される。

import { BRAND_FIXED_ENV_PREFIX } from '../config/brand.js';

/**
 * Feature gate for Bash PTY automation tools.
 *
 * Opt-in via an environment variable.
 * Default is disabled so the tools can ship without changing the default Bash
 * surface area:
 *   - Default (env var absent): disabled
 *   - Enabled: set the variable to 1
 *
 * 日本語
 * Bash PTY 自動操作ツール用のフィーチャーゲート（機能フラグ）。
 * 環境変数でオプトイン（明示的に有効化）する。既定の Bash ツールの提供範囲を変えずに
 * 出荷できるよう、既定値は無効:
 *   - 既定（環境変数なし）: 無効
 *   - 有効化: 変数に 1 を設定する
 * 【補足】変数名はブランド固有プレフィックス（config/brand.ts の BRAND_FIXED_ENV_PREFIX）+
 * ENABLE_BASH_PTY_TOOLS。`${...}` はテンプレートリテラル（Java の文字列連結に相当）。
 */
export const ENV_ENABLE_BASH_PTY_TOOLS = `${BRAND_FIXED_ENV_PREFIX}ENABLE_BASH_PTY_TOOLS`;

// 【補足】値がちょうど '1' のときだけ true（'true' などは無効扱い）。毎回 process.env を読むので実行中の変更も反映される。
export function isBashPtyToolsEnabled(): boolean {
  return process.env[ENV_ENABLE_BASH_PTY_TOOLS] === '1';
}
