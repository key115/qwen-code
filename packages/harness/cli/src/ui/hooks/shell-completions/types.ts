/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Suggestion } from '../../components/SuggestionsDisplay.js';

export interface CompletionResult {
  suggestions: Suggestion[];
  // If true, this prevents the shell from appending generic file/path completions
  // to this list. Use this when the tool expects ONLY specific values (e.g. branches).
  // true ならシェルは汎用のファイル名やパスの候補をこの一覧に追加しない。
  // ブランチ名など、決まった種類の値だけを受け付けるツールで使う。
  exclusive?: boolean;
}

export interface ShellCompletionProvider {
  command: string; // The command trigger, e.g., 'git' or 'npm'（補完を呼び出すコマンド名。例は 'git' または 'npm'。）
  getCompletions(
    tokens: string[], // List of arguments parsed from the input（入力から解析した引数の一覧。）
    cursorIndex: number, // Which token index the cursor is currently on（カーソルが現在位置するトークンのインデックス。）
    cwd: string,
    signal?: AbortSignal,
  ): Promise<CompletionResult>;
}
