/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 検索系ツールが 1 回の呼び出しで返す結果件数の既定上限を定義する。
// - DEFAULT_GREP_HEAD_LIMIT は ripGrep.ts（Grep ツール）が使う。
// - DEFAULT_GLOB_RESULT_LIMIT は glob.ts（Glob ツール）が使う。
// 上限がないと、巨大なリポジトリで数万行の結果がそのまま LLM に渡り、
// コンテキストウィンドウ（context window）を食い潰してしまう。
// 呼び出し側（モデル）が head_limit 等の引数で明示指定しなかったときの値。

// 【補足】Grep の出力行数の既定上限（`head -n 250` 相当）。
export const DEFAULT_GREP_HEAD_LIMIT = 250;
// 【補足】Glob が返すファイルパス数の既定上限。
export const DEFAULT_GLOB_RESULT_LIMIT = 100;
