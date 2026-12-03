/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  EDIT_PARAM_REPLACE_ALL,
  READ_FILE_TOOL_NAME,
} from '../base-declarations.js';
import type { PromptBundle } from '../../../prompts/types.js';

// 【補足】このファイルの役割:
// Edit ツール（文字列の完全一致置換でファイルを編集する）の LLM 向け説明文を返す。
// bundle（プロンプトの版）が 'lean' なら短縮版、それ以外（'full'）なら詳しい版を返す。
// 呼び出し元: model-family-sets/core-tool-set.ts（既定の full 版）、
// tools/edit.ts の getSchema()（モデルに応じて resolvePromptBundleForModel() で版を選ぶ）。
// 説明文の要点: 編集前に必ず Read でファイルを読むこと（読んでいないと edit.ts 側でエラーになる）、
// Read 出力の「行番号 + タブ」の接頭辞を old_string に含めないこと、old_string はファイル内で一意であること。

export function getReplaceDescription(
  bundle: PromptBundle = 'full',
): string {
  if (bundle === 'lean') {
    return `Performs exact string replacement in a file.

- You must ${READ_FILE_TOOL_NAME} the file in this conversation before editing, or the call will fail.
- \`old_string\` must match the file exactly, including indentation, and be unique — the edit fails otherwise. Strip the Read line prefix (line number + tab) before matching.
- \`${EDIT_PARAM_REPLACE_ALL}: true\` replaces every occurrence instead.`;
  }

  return `Performs exact string replacements in files.

Usage:
- You must use your \`${READ_FILE_TOOL_NAME}\` tool at least once in the conversation before editing. This tool will error if you attempt an edit without reading the file.
- When editing text from ${READ_FILE_TOOL_NAME} tool output, ensure you preserve the exact indentation (tabs/spaces) as it appears AFTER the line number prefix. The line number prefix format is: line number + tab. Everything after that is the actual file content to match. Never include any part of the line number prefix in the old_string or new_string.
- ALWAYS prefer editing existing files in the codebase. NEVER write new files unless explicitly required.
- Only use emojis if the user explicitly requests it. Avoid adding emojis to files unless asked.
- The edit will FAIL if \`old_string\` is not unique in the file. Either provide a larger string with more surrounding context to make it unique or use \`${EDIT_PARAM_REPLACE_ALL}\` to change every instance of \`old_string\`.
- Use \`${EDIT_PARAM_REPLACE_ALL}\` for replacing and renaming strings across the file. This parameter is useful if you want to rename a variable for instance.`;
}
