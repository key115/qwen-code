/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Compatibility adapters; file discovery and parsing live in the resource package. （互換用のアダプター。ファイルの探索とパースは resource パッケージ側にある） */
// 【補足】このファイルの役割: @qwen-code/resource パッケージの出力スタイル読み込み関数を、
// 読み込みエラーをデバッグログへ流す onError 付きでラップする。
// 利用元: resolve.ts（プラグインのスタイル読み込み）、config/config.ts（プロジェクトのスタイル読み込み）。
// import の `as loadDirectory` は別名インポート（同名の関数をこのファイルでエクスポートするため）。
import {
  loadOutputStylesFromDir as loadDirectory,
  loadOutputStylesFromPath as loadPath,
} from '@qwen-code/resource';
import { runLogger } from '../../utils/runLogger.js';
import type { OutputStyleConfig, OutputStyleSource } from './types.js';

// 【補足】壊れたスタイルファイルがあっても全体を止めず、デバッグログに残すだけにする。
const onError = (error: { filePath: string; message: string }): void => {
  runLogger.debug(`[output-styles] ${error.filePath}: ${error.message}`);
};

// 【補足】ディレクトリ内の出力スタイル（Markdown ファイル）をまとめて読み込む。recursive でサブディレクトリも対象。
export function loadOutputStylesFromDir(
  dir: string,
  source: OutputStyleSource,
  pluginName?: string,
  options?: { recursive?: boolean },
): Promise<OutputStyleConfig[]> {
  return loadDirectory(dir, source, pluginName, { ...options, onError });
}

// 【補足】ファイル 1 つ、またはディレクトリのどちらのパスでも読み込める版（プラグインのマニフェストで指定されたパス用）。
export function loadOutputStylesFromPath(
  entryPath: string,
  source: OutputStyleSource,
  pluginName?: string,
): Promise<OutputStyleConfig[]> {
  return loadPath(entryPath, source, pluginName, { onError });
}
