/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { READ_FILE_TOOL_NAME, EDIT_TOOL_NAME } from '../base-declarations.js';
import type { PromptBundle } from '../../../prompts/types.js';

/**
 * Returns the description for `Write`.
 *
 * 日本語
 * `Write`（ファイル新規作成・上書きツール）の説明文を返す。
 * 【補足】このファイルの役割:
 * bundle が 'lean' なら短縮版、それ以外（'full'）なら詳しい版を返す。
 * 既存ファイルを上書きすること、作業ディレクトリ外の既存ファイルは先に Read していないと失敗すること、
 * 部分的な変更には差分だけ送れる Edit ツールを優先することを LLM に伝えている。
 * 呼び出し元: model-family-sets/core-tool-set.ts の CORE_TOOL_SET.Write ほか、tools/write-file.ts。
 */
export function getWriteFileDescription(
  bundle: PromptBundle = 'full',
): string {
  if (bundle === 'lean') {
    return `Writes a file to the local filesystem, overwriting if one exists.

When to use: creating a new file, or fully replacing one you've already ${READ_FILE_TOOL_NAME}. Overwriting an existing file outside the working directory that you haven't ${READ_FILE_TOOL_NAME} will fail. For partial changes, use ${EDIT_TOOL_NAME} instead.`;
  }

  return `Writes a file to the local filesystem.

Usage:
- This tool will overwrite the existing file if there is one at the provided path.
- If this is an existing file outside the working directory, you MUST use the ${READ_FILE_TOOL_NAME} tool first to read the file's contents. This tool will fail if you did not.
- Prefer the ${EDIT_TOOL_NAME} tool for modifying existing files — it only sends the diff. Only use this tool to create new files or for complete rewrites.
- NEVER create documentation files (*.md) or README files unless explicitly requested by the User.
- Only use emojis if the user explicitly requests it. Avoid writing emojis to files unless asked.`;
}
