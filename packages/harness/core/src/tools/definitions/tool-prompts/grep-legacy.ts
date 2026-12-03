/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AGENT_TOOL_NAME } from '../base-declarations.js';
import { GREP_TOOL_PREAMBLE } from './grep-common.js';

/**
 * Returns the description for `Grep` (legacy non-ripgrep variant).
 *
 * 日本語
 * `Grep` ツール（ripgrep を使わない旧実装版）の説明文を返す。
 * 【補足】このファイルの役割: CORE_TOOL_SET.Grep（model-family-sets/core-tool-set.ts）の説明文。
 * 最大 100 件までしかマッチを返さないことを LLM に伝えている。
 * 注意: 返す文字列はテンプレートリテラルなので、行頭の空白もそのまま説明文に含まれる。
 */
export function getGrepLegacyDescription(): string {
  return `Searches for a regular expression pattern within file contents. Max 100 matches.

  Usage:
  - ${GREP_TOOL_PREAMBLE}
  - Use ${AGENT_TOOL_NAME} tool for open-ended searches requiring multiple rounds`;
}
