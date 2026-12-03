/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { GREP_TOOL_NAME } from '../base-declarations.js';

/**
 * Shared preamble used by both grep variants (legacy and ripgrep).
 *
 * 日本語
 * 2 種類の grep 実装（旧実装版と ripgrep 版）の説明文で共通に使う前置き文。
 * 【補足】このファイルの役割: Bash 経由で grep / rg を直接実行させず、専用の Grep ツールを使うよう
 * LLM に指示する文言を 1 か所で定義する。専用ツールは権限チェックやアクセス制御が正しく効くため。
 * grep-legacy.ts と grep-ripgrep.ts から使われる。
 */
export const GREP_TOOL_PREAMBLE = `ALWAYS use ${GREP_TOOL_NAME} for search tasks. NEVER invoke \`grep\` or \`rg\` through a shell tool. The ${GREP_TOOL_NAME} tool has been optimized for correct permissions and access.`;
