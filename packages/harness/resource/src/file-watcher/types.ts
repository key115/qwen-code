/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Deletion is `unlink`; native signal mode coalesces all operations into `change`. */
// 削除は `unlink` として届く。ネイティブの変更通知モードでは、すべての操作を `change` にまとめる。
export type FileChangeOperation = 'add' | 'change' | 'unlink';

export interface FileChangeEvent {
  path: string;
  operation: FileChangeOperation;
}

export type FileChangeListener = (
  event: FileChangeEvent,
) => void | Promise<void>;

export interface WatchRequest {
  path: string;
  recursive?: boolean;
  /**
   * Maximum depth below this target, matching Chokidar. Omitted means
   * unlimited; invalid values fall back to 2; 0 observes direct children.
   * Limits traversal except with preferNativeRecursive, where it filters events.
   */
  // 対象の配下をたどる最大の深さ。Chokidar と同じく、
  // 省略時は無制限、無効な値は 2、0 では直下の子だけを監視する。
  // 走査範囲を制限する。preferNativeRecursive を使う場合は、走査範囲の代わりに受信イベントを絞り込む。
  depth?: number;
  /**
   * Prefer native recursive signals on supported runtimes. macOS uses native
   * signals under Node and bounded polling under Bun; Windows supports native
   * recursion. Requires signal mode and logicalRoot. Depth and ignored directory
   * names filter events instead of limiting the OS watch. Descendant symlinks
   * or native failures fall back to depth-bounded polling.
   */
  // 対応環境ではネイティブの再帰通知を優先する。macOS の Node ではネイティブ通知、
  // Bun では範囲を限定したポーリングを使う。Windows はネイティブの再帰監視に
  // 対応する。通知モードと logicalRoot が必要。深さと除外ディレクトリ名は
  // OS の監視範囲ではなくイベントの絞り込みに使う。配下にシンボリックリンクがある場合
  // やネイティブ監視が失敗した場合は深さを限定したポーリングを使う。
  preferNativeRecursive?: boolean;
  /**
   * Coarse invalidation mode. On supported runtimes native watchers
   * observe only the resolved target and the flat entry guards needed for
   * deletion/recreation. Consumers reload their snapshot instead of relying
   * on a precise filesystem operation.
   */
  // 変更をまとめて知らせるモード。対応環境では解決後の対象と、
  // その削除・再作成を検出するために必要な親の直下だけを
  // ネイティブ監視する。利用側はファイル操作を個々に判別せず、
  // スナップショットを再読み込みする。
  signal?: boolean;
  /**
   * Highest caller-visible ancestor whose child entries should stay
   * observable. Ancestors are watched flat; this never makes `logicalRoot`
   * a recursive watch.
   */
  // 子のエントリーを引き続き観測する必要がある、呼び出し元から見た最上位の祖先。
  // 各祖先の直下だけを監視し、`logicalRoot` は
  // 再帰的に監視しない。
  logicalRoot?: string;
  /**
   * Ignore these path segments below this target; the target and its
   * ancestors remain observable.
   */
  // 対象より下で、これらのパス要素を除外する。対象自体とその
  // 祖先は引き続き監視する。
  ignoredDirectoryNames?: readonly string[];
}

export interface FileWatcherOptions {
  /** Trailing debounce per path+operation. Default 300ms. */
  // パスと操作の組み合わせごとに、最後のイベントから通知まで待つ時間。既定は 300 ミリ秒。
  debounceMs?: number;
  /** Window for suppressing self-triggered events. Default 5000ms. */
  // 自分自身の書き込みによるイベントを抑制する時間。既定は 5000 ミリ秒。
  internalWriteWindowMs?: number;
  /** Wait for writes to stabilize. Pass false to disable (tests). */
  // 書き込みが落ち着くまで待つ。テストで無効にする場合は false を渡す。
  awaitWriteFinish?:
    | false
    | { stabilityThreshold: number; pollInterval: number };
  /**
   * True forces polling. Otherwise native opt-in is preferred when supported;
   * Chokidar defaults to polling under Bun. Native opt-in failures always
   * fall back to polling.
   */
  // true なら常にポーリングする。それ以外では、明示的に有効化したネイティブ監視を対応環境で優先する。
  // Bun では Chokidar の既定はポーリング。ネイティブ監視が失敗した場合も
  // 必ずポーリングに切り替える。
  usePolling?: boolean;
  /**
   * Polling interval for files and directories, including binary files.
   * Missing or invalid values default to 2000ms.
   */
  // バイナリファイルを含むファイルとディレクトリのポーリング間隔。
  // 省略時や無効な値の場合は 2000 ミリ秒。
  pollingIntervalMs?: number;
  onError?: (error: unknown) => void;
}

export interface FileWatcher {
  readonly isNoop: boolean;
  watch(request: WatchRequest, listener: FileChangeListener): () => void;
  start(): Promise<void>;
  stop(): Promise<void>;
}
