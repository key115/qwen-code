/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Watches file system paths referenced by FileChanged hooks and fires
 * FileChanged events when external changes are detected.
 *
 * Uses chokidar for cross-platform file watching. Matcher fields on
 * FileChanged hook entries are parsed as pipe-separated file names
 * (e.g. ".envrc|.env") and resolved relative to the current working
 * directory.
 *
 * 日本語
 * FileChanged フックが参照するファイルシステム上のパスを監視し、外部からの変更を検知したら
 * FileChanged イベントを発火する。
 *
 * クロスプラットフォームなファイル監視ライブラリ chokidar を使う。FileChanged フック定義の
 * matcher フィールドは、パイプ区切りのファイル名（例: ".envrc|.env"）として解釈され、
 * 現在の作業ディレクトリ（cwd）からの相対パスとして解決される。
 *
 * 【補足】このファイルの役割:
 * - hookSystem.ts の HookSystem が createFileChangedWatcher() でインスタンスを 1 つ持ち、
 *   初期化・cwd 変更・フック再登録・破棄のタイミングで各関数を呼ぶ。
 * - クラスではなく「クロージャで状態を閉じ込めた関数群を返すファクトリ」という書き方をしている
 *   （let 変数がインスタンスフィールド、返却オブジェクトのメソッドが public メソッドに相当）。
 * - revision（世代番号）で「古いウォッチャー／古いイベントの結果」を無視する仕組みが重要。
 */

import { watch, type FSWatcher } from 'chokidar';
import { isAbsolute, join } from 'node:path';
import { runLogger } from '../utils/runLogger.js';
import { getErrorMessage } from '../utils/errors.js';
import type { HookRegistry } from './hookRegistry.js';
import type { HookEventHandler } from './hookEventHandler.js';
import { HookEventName, type FileChangeEventType } from './types.js';

/** Each HookSystem owns its watcher state; no filesystem watcher starts without paths. （HookSystem ごとにウォッチャーの状態を持つ。監視パスが無ければファイル監視は開始しない） */
export function createFileChangedWatcher() {
  // 【補足】以下はこのファクトリが返す関数群だけが参照できる内部状態。
  // - watcher: 現在動いている chokidar の監視インスタンス（未起動なら null）
  // - dynamicWatchPaths: フック出力の watchPaths で動的に追加された監視パス（Sorted は比較用のソート済み版）
  // - revision: 監視を作り直すたびに増やす世代番号。古い世代のイベントやフック結果を破棄するのに使う。
  let watcher: FSWatcher | null = null;
  let currentCwd = '';
  let dynamicWatchPaths: string[] = [];
  let dynamicWatchPathsSorted: string[] = [];
  let initialized = false;
  let revision = 0;

  // References held for the lifetime of the watcher
  // ウォッチャーが生きている間保持する参照
  let registryRef: HookRegistry | null = null;
  let eventHandlerRef: HookEventHandler | null = null;

  /**
   * Initialize the file changed watcher.
   * Reads FileChanged hooks from the registry, resolves matcher paths
   * relative to the given cwd, and starts watching for changes.
   *
   * 日本語
   * ファイル変更ウォッチャーを初期化する。レジストリから FileChanged フックを読み、
   * matcher のパスを指定 cwd からの相対で解決して、変更の監視を開始する。
   * 【補足】2 回目以降の呼び出しは何もしない（initialized フラグによる冪等化）。
   * 監視パスが 0 件でも参照だけは保持するので、後から refreshFileChangedWatcher() で開始できる。
   */
  function initializeFileChangedWatcher(
    cwd: string,
    hookRegistry: HookRegistry,
    hookEventHandler: HookEventHandler,
  ): void {
    if (initialized) return;
    initialized = true;
    currentCwd = cwd;
    registryRef = hookRegistry;
    eventHandlerRef = hookEventHandler;

    const paths = resolveWatchPaths(hookRegistry);
    if (paths.length === 0) {
      runLogger.debug(
        '[FileChangedWatcher] No FileChanged hooks with matchers found, skipping watch.',
      );
      return;
    }

    startWatching(paths);
  }

  /**
   * Resolve watch paths from FileChanged hook matchers.
   * Matcher field is pipe-separated file names (e.g. ".envrc|.env").
   *
   * 日本語
   * FileChanged フックの matcher から監視パスを解決する。
   * matcher はパイプ区切りのファイル名（例: ".envrc|.env"）。
   * 【補足】例: cwd=/work, matcher=".envrc|/etc/hosts" → ["/work/.envrc", "/etc/hosts"]。
   */
  function resolveWatchPaths(hookRegistry: HookRegistry): string[] {
    const entries = hookRegistry.getHooksForEvent(HookEventName.FileChanged);
    const staticPaths: string[] = [];

    for (const entry of entries) {
      if (!entry.matcher) continue;
      for (const name of entry.matcher.split('|').map((s) => s.trim())) {
        if (!name) continue;
        staticPaths.push(isAbsolute(name) ? name : join(currentCwd, name));
      }
    }

    // Combine static matcher paths with dynamic paths from hook output
    // matcher 由来の静的パスと、フック出力由来の動的パスを結合する（Set で重複除去してから配列に戻す）
    return [...new Set([...staticPaths, ...dynamicWatchPaths])];
  }

  /**
   * Start chokidar watcher on the given paths.
   *
   * 日本語
   * 指定パスで chokidar の監視を開始する。
   * 【補足】オプションの意味:
   * - ignoreInitial: 起動時に既存ファイルを「add」として通知しない。
   * - awaitWriteFinish: ファイルサイズが 500ms 変化しなくなるまで待ってから通知する
   *   （書き込み途中で何度もイベントが飛ぶのを防ぐ）。
   * watchRevision に開始時点の世代を保存し、後で監視が作り直された（revision が進んだ）場合、
   * 古いウォッチャーから遅れて届いたイベントは無視する。
   */
  function startWatching(paths: string[]): void {
    runLogger.debug(
      `[FileChangedWatcher] Watching ${paths.length} paths: ${paths.join(', ')}`,
    );
    watcher = watch(paths, {
      persistent: true,
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 200 },
    });
    const watchRevision = revision;
    watcher.on('change', (p) => {
      if (watchRevision === revision) handleFileEvent(p, 'change');
    });
    watcher.on('add', (p) => {
      if (watchRevision === revision) handleFileEvent(p, 'add');
    });
    watcher.on('unlink', (p) => {
      if (watchRevision === revision) handleFileEvent(p, 'unlink');
    });
    watcher.on('error', (error) => {
      runLogger.error(
        `[FileChangedWatcher] Watcher error: ${getErrorMessage(error)}`,
      );
    });
  }

  /**
   * Handle a file system event by firing the FileChanged hook.
   *
   * 日本語
   * ファイルシステムのイベントを受けて FileChanged フックを発火する。
   * 【補足】フックの実行は非同期で、`void` を付けて結果を待たない（監視コールバックを止めないため）。
   * フック完了時点で破棄済み、または監視が作り直されていたら（eventRevision !== revision）結果を捨てる。
   * フック出力の hookSpecificOutput.watchPaths があれば、監視パスを動的に更新する。
   */
  function handleFileEvent(filePath: string, event: FileChangeEventType): void {
    runLogger.debug(`[FileChangedWatcher] ${event}: ${filePath}`);
    if (!eventHandlerRef) return;

    const eventRevision = revision;
    void eventHandlerRef
      .fireFileChangedEvent(filePath, event, undefined, currentCwd)
      .then((result) => {
        if (!initialized || eventRevision !== revision) return;
        // Consume watchPaths from hook output — update dynamic watch list
        // フック出力の watchPaths を取り込み、動的な監視リストを更新する
        if (result?.finalOutput) {
          const watchPaths =
            result.finalOutput.hookSpecificOutput?.['watchPaths'];
          if (Array.isArray(watchPaths)) {
            updateWatchPaths(watchPaths as string[]);
          }
        }
      })
      .catch((error) => {
        runLogger.debug(
          `[FileChangedWatcher] FileChanged hook failed for ${filePath}:`,
          error,
        );
      });
  }

  /**
   * Update dynamic watch paths (e.g. from hook output `watchPaths` field).
   * Restarts the watcher if the path set has changed.
   *
   * 日本語
   * 動的な監視パス（例: フック出力の `watchPaths` フィールド）を更新する。
   * パスの集合が変わった場合だけウォッチャーを再起動する。
   * 【補足】順序違いだけで再起動しないよう、ソートしてから要素ごとに比較している。
   */
  function updateWatchPaths(paths: string[]): void {
    if (!initialized) return;
    const sorted = paths.slice().sort();
    if (
      sorted.length === dynamicWatchPathsSorted.length &&
      sorted.every((p, i) => p === dynamicWatchPathsSorted[i])
    ) {
      return;
    }
    dynamicWatchPaths = paths;
    dynamicWatchPathsSorted = sorted;
    restartWatching();
  }

  /**
   * Update the current working directory and restart watching.
   * Called when CWD changes so matcher paths are resolved against the new CWD.
   *
   * 日本語
   * 現在の作業ディレクトリを更新して監視をやり直す。
   * CWD が変わったときに呼ばれ、matcher の相対パスが新しい CWD 基準で解決されるようにする
   * （hookSystem.ts の updateFileWatcherCwd() 経由）。
   */
  function updateFileWatcherCwd(newCwd: string): void {
    if (!initialized || newCwd === currentCwd) return;
    currentCwd = newCwd;
    restartWatching();
  }

  /**
   * Close the watcher and restart with re-resolved paths.
   *
   * 日本語
   * ウォッチャーを閉じ、パスを解決し直して再起動する。
   * 【補足】watcher.close() は Promise を返すが、`void` で完了を待たない。
   */
  function restartWatching(): void {
    // Invalidate pending events even when no paths remain to start a watcher.
    // 新しいウォッチャーを開始するパスが残っていなくても、処理中のイベントは無効化する（世代を進める）。
    revision++;
    if (watcher) {
      void watcher.close();
      watcher = null;
    }
    if (!registryRef) return;
    const paths = resolveWatchPaths(registryRef);
    if (paths.length > 0) {
      startWatching(paths);
    }
  }

  /**
   * Refresh the file changed watcher by re-resolving watch paths from the
   * registry and (re-)starting the watcher if new paths are found.
   *
   * This is needed when hooks are registered after initialization (e.g. SDK
   * runtime hooks registered via the `initialize` control request). At init
   * time no FileChanged hooks may exist yet, so the watcher skips starting.
   * Calling this after hook registration picks up the newly registered matchers.
   *
   * 日本語
   * レジストリから監視パスを解決し直し、新しいパスがあればウォッチャーを（再）起動する。
   *
   * 初期化後にフックが登録される場合（例: SDK の `initialize` 制御リクエストで登録される
   * ランタイムフック）に必要になる。初期化時点では FileChanged フックがまだ無く、
   * ウォッチャーが起動されていないことがある。フック登録後にこれを呼ぶことで、
   * 新たに登録された matcher が反映される（hookSystem.ts から呼ばれる）。
   */
  function refreshFileChangedWatcher(): void {
    if (!initialized || !registryRef) return;
    restartWatching();
  }

  /**
   * Dispose the file changed watcher: close chokidar and reset all state.
   *
   * 日本語
   * ファイル変更ウォッチャーを破棄する。chokidar を閉じ、すべての状態をリセットする。
   * 【補足】revision を進めるので、破棄前に発火済みのフックの結果が後から届いても無視される。
   */
  function disposeFileChangedWatcher(): void {
    revision++;
    if (watcher) {
      void watcher.close();
      watcher = null;
    }
    dynamicWatchPaths = [];
    dynamicWatchPathsSorted = [];
    initialized = false;
    registryRef = null;
    eventHandlerRef = null;
  }

  return {
    initializeFileChangedWatcher,
    updateFileWatcherCwd,
    updateWatchPaths,
    refreshFileChangedWatcher,
    disposeFileChangedWatcher,
  };
}
