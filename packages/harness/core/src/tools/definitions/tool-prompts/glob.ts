/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AGENT_TOOL_NAME } from '../base-declarations.js';

/**
 * Returns the description for `glob`.
 *
 * 日本語
 * `glob`（Glob ツール）の説明文を返す。
 * 【補足】このファイルの役割: ファイル名パターン検索ツールの LLM 向け説明文。
 * model-family-sets/core-tool-set.ts の CORE_TOOL_SET.Glob から使われる。
 * 何度も検索を繰り返す必要がある探索は Agent ツール（サブエージェント）に任せるよう誘導している。
 */
export function getGlobDescription(): string {
  return `- Fast file pattern matching tool that works with any codebase size
- Supports glob patterns like "**/*.js" or "src/**/*.ts"
- Returns matching file paths sorted by modification time
- Use this tool when you need to find files by name patterns
- When you are doing an open ended search that may require multiple rounds of globbing and grepping, use the ${AGENT_TOOL_NAME} tool instead`;
}
