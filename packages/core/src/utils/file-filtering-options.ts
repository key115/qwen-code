/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES } from './qwenIgnoreParser.js';

// 【補足】このファイルの役割: ファイル探索・読み込み時に、どの ignore ルール
// （.gitignore / .qwenignore / 追加のカスタム ignore ファイル）を適用するかの設定型と既定値を定義する。
// packages/core/src/config/config.ts（設定の既定値）や packages/core/src/tools/glob-search.ts などで
// フィルタリング設定として使われる。
// スプレッド構文 `[...X]` で配列をコピーしているのは、既定値の配列を共有して誤って変更しないため。
export interface FileFilteringOptions {
  respectGitIgnore: boolean;
  respectQwenIgnore: boolean;
  customIgnoreFiles?: string[];
}

// For memory files
// メモリファイル（QWEN.md などのコンテキストファイル）用
// 【補足】メモリファイルは .gitignore で除外されていても読み込みたいので respectGitIgnore を false にしている。
// .qwenignore とカスタム ignore ファイルは尊重する。packages/core/src/config/config.ts で使われる。
export const DEFAULT_MEMORY_FILE_FILTERING_OPTIONS: FileFilteringOptions = {
  respectGitIgnore: false,
  respectQwenIgnore: true,
  customIgnoreFiles: [...DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES],
};

// For all other files
// それ以外のすべてのファイル用（.gitignore も .qwenignore も尊重する）
export const DEFAULT_FILE_FILTERING_OPTIONS: FileFilteringOptions = {
  respectGitIgnore: true,
  respectQwenIgnore: true,
  customIgnoreFiles: [...DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES],
};
