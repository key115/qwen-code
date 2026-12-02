/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FileWatcherOptions, WatchRequest } from './types.js';

/** Runtime detection is shared by native selection and Chokidar defaults. */
// ネイティブ監視の選択と Chokidar の既定値の決定には、同じ実行環境の検出結果を使う。
export function isInsideBun(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
}

/** Select runtimes whose native recursive watcher is safe for startup. */
// 起動時にネイティブの再帰監視を安全に使える実行環境を選ぶ。
function supportsNativeRecursive(): boolean {
  // Windows: fs.watch(recursive: true) uses ReadDirectoryChangesW;
  // one handle covers the entire subtree, no per-directory handles.
  // Windows の fs.watch(recursive: true) は ReadDirectoryChangesW を使う。
  // 1 つのハンドルが配下全体をカバーし、ディレクトリごとのハンドルは不要。
  if (process.platform === 'win32') return true;
  if (process.platform !== 'darwin') return false;
  // Bun's fs.watch() can block synchronously while registering with FSEvents,
  // so use bounded polling instead of delaying resource startup.
  // Bun の fs.watch() は FSEvents への登録時に同期的に停止する場合がある。
  // リソースの起動を遅らせないよう、範囲を限定したポーリングを使う。
  return !isInsideBun();
}

/** Select native signals without creating watchers or inspecting the filesystem. */
// 監視を作成したりファイルシステムを調べたりせずに、ネイティブ通知を使うか決める。
export function shouldUseNativeSignals(
  request: WatchRequest,
  options: FileWatcherOptions,
  nativeSignalDisabled: boolean,
): boolean {
  const preferred = request.preferNativeRecursive && supportsNativeRecursive();
  return Boolean(
    request.signal &&
      request.logicalRoot &&
      request.recursive !== false &&
      (preferred || request.depth === undefined) &&
      !nativeSignalDisabled &&
      options.usePolling !== true &&
      (preferred || !isInsideBun()) &&
      (process.platform === 'darwin' || process.platform === 'win32'),
  );
}
