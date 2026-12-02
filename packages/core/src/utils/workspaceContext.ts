/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { isNodeError } from '../utils/errors.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as process from 'node:process';
import { createDebugLogger } from './debugLogger.js';

// 【補足】このファイルの役割: セッションで操作を許可する「ワークスペースディレクトリ」群を管理し、
// 任意のパスがそのいずれかの配下にあるかを（シンボリックリンク解決込みで）判定する。
// ファイル系ツール（Read/Write/Edit/Glob/Grep/Ls、シェル等）が「ワークスペース外へのアクセス」を
// 拒否するためのセキュリティ境界の中核。
// 主な利用箇所:
//   - packages/core/src/config/config.ts（new WorkspaceContext(...) で生成、
//     relocateWorkingDirectory() で resolveRootDirectories → applyRootDirectories）
//   - packages/core/src/tools/glob.ts、packages/core/src/tools/ls.ts、packages/core/src/permissions/autoMode.ts 等（isPathWithinWorkspace）
//   - packages/core/src/tools/glob-search.ts（isPathWithinRoot）
//   - packages/core/src/tools/mcp-client.ts（onDirectoriesChanged で MCP の roots 通知を更新）

const debugLogger = createDebugLogger('WORKSPACE');

// 【補足】購読解除用の関数型。onDirectoriesChanged() の戻り値として使う（Java の Closeable に近い役割）。

export type Unsubscribe = () => void;

// 【補足】resolveRootDirectories() で事前に検証・realpath 済みにしたディレクトリ集合。
// 検証（失敗し得る処理）と適用（applyRootDirectories）を分離し、途中で失敗しても状態が壊れないようにする。
// initialDirectories は削除不可の主ディレクトリ（通常 cwd）。
export interface ResolvedWorkspaceDirectories {
  directories: Set<string>;
  initialDirectories: Set<string>;
}

/**
 * WorkspaceContext manages multiple workspace directories and validates paths
 * against them. This allows the CLI to operate on files from multiple directories
 * in a single session.
 *
 * 日本語
 * WorkspaceContext は複数のワークスペースディレクトリを管理し、パスをそれらに照らして検証する。
 * これにより CLI は 1 つのセッション内で複数ディレクトリのファイルを操作できる。
 *
 * 【補足】保持するディレクトリはすべて realpath（シンボリックリンク解決済みの実パス）で格納される。
 * 判定対象のパスも realpath してから比較するため、シンボリックリンク経由でワークスペース外を指す
 * パスはワークスペース外と判定される（シンボリックリンクによる脱出の防止）。
 * 追加ディレクトリは `/directory add`（packages/cli/src/ui/commands/directoryCommand.tsx）、
 * 権限ダイアログ、設定、CLI フラグ `--include-directories` などから追加される。
 */
export class WorkspaceContext {
  private directories = new Set<string>();
  private initialDirectories: Set<string>;
  // 【補足】ディレクトリ変更時に呼ぶリスナー集合（オブザーバーパターン）。Set なので同じ関数の二重登録は無視される。
  private onDirectoriesChangedListeners = new Set<() => void>();
  /**
   * Memoized realpath results. Every workspace-bounded tool call ultimately
   * routes through {@link fullyResolvedPath} → `fs.realpathSync`; without
   * this cache the same path gets re-resolved on every Read/Glob/Grep/Ls
   * invocation. Bounded so long sessions touching many files don't grow
   * without limit; FIFO eviction is good enough — the working set tends to
   * be the small set of paths the model is actively manipulating.
   *
   * 日本語
   * realpath 結果のメモ化（キャッシュ）。ワークスペース境界を持つすべてのツール呼び出しは最終的に
   * {@link fullyResolvedPath} → `fs.realpathSync` を経由する。このキャッシュが無いと、同じパスが
   * Read/Glob/Grep/Ls の呼び出しごとに毎回解決し直される。多数のファイルに触れる長いセッションでも
   * 無制限に増えないよう上限を設けている。追い出しは FIFO で十分 — 作業対象（ワーキングセット）は
   * たいていモデルが現在操作している少数のパスに限られるため。
   */
  private resolvedPathCache = new Map<string, string>();
  private static readonly RESOLVED_PATH_CACHE_MAX = 1024;

  /**
   * Creates a new WorkspaceContext with the given initial directory and optional additional directories.
   * @param directory The initial working directory (usually cwd)
   * @param additionalDirectories Optional array of additional directories to include
   *
   * 日本語
   * 指定された初期ディレクトリと、任意の追加ディレクトリで新しい WorkspaceContext を作成する。
   * （directory: 初期作業ディレクトリ（通常は cwd）、additionalDirectories: 含める追加ディレクトリの配列（任意））
   * 【補足】存在しない／ディレクトリでないパスは addDirectory 内で警告ログを出してスキップされる（例外にはならない）。
   */
  constructor(directory: string, additionalDirectories: string[] = []) {
    this.addDirectory(directory);
    // Snapshot only the primary working directory as "initial" (non-removable).
    // Additional directories (from settings / CLI flags) are added after
    // the snapshot so they remain removable by the user.
    // 主作業ディレクトリだけを「初期（削除不可）」としてスナップショットする。
    // 追加ディレクトリ（設定 / CLI フラグ由来）はスナップショットの後に追加するので、ユーザーが削除できる。
    this.initialDirectories = new Set(this.directories);
    for (const additionalDirectory of additionalDirectories) {
      this.addDirectory(additionalDirectory);
    }
  }

  /**
   * Registers a listener that is called when the workspace directories change.
   * @param listener The listener to call.
   * @returns A function to unsubscribe the listener.
   *
   * 日本語
   * ワークスペースディレクトリが変化したときに呼ばれるリスナーを登録する。
   * （listener: 呼び出すリスナー、戻り値: リスナーの登録を解除する関数）
   */
  onDirectoriesChanged(listener: () => void): Unsubscribe {
    this.onDirectoriesChangedListeners.add(listener);
    return () => {
      this.onDirectoriesChangedListeners.delete(listener);
    };
  }

  private notifyDirectoriesChanged() {
    // Iterate over a copy of the set in case a listener unsubscribes itself or others.
    // リスナーが自分自身や他のリスナーを登録解除する場合に備え、Set のコピーを反復する。
    // 【補足】リスナーは同期的に呼ばれる。async 関数を渡しても完了は待たない（Promise は捨てられる）。
    for (const listener of [...this.onDirectoriesChangedListeners]) {
      try {
        listener();
      } catch (e) {
        // Don't let one listener break others.
        // 1 つのリスナーの例外で他のリスナーが動かなくならないようにする。
        debugLogger.error('Error in WorkspaceContext listener:', e);
      }
    }
  }

  /**
   * Adds a directory to the workspace.
   * @param directory The directory path to add (can be relative or absolute)
   * @param basePath Optional base path for resolving relative paths (defaults to cwd)
   *
   * 日本語
   * ワークスペースにディレクトリを追加する。
   * （directory: 追加するディレクトリパス（相対・絶対どちらも可）、basePath: 相対パス解決の基準（既定は cwd））
   * 【補足】検証失敗時は例外を投げず警告ログのみ。既に登録済みなら何もせず、変化した場合だけリスナーに通知する。
   */
  addDirectory(directory: string, basePath: string = process.cwd()): void {
    try {
      const resolved = WorkspaceContext.resolveAndValidateDir(
        directory,
        basePath,
      );
      if (this.directories.has(resolved)) {
        return;
      }
      this.directories.add(resolved);
      this.notifyDirectoriesChanged();
    } catch (err) {
      debugLogger.warn(
        `Skipping unreadable directory: ${directory} (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }

  // 【補足】パスを絶対化し、存在すること・ディレクトリであることを確認したうえで realpath を返す。
  // 条件を満たさなければ Error を投げる。登録・削除・判定のすべてでこの「正規形」に揃えて比較する。
  private static resolveAndValidateDir(
    directory: string,
    basePath: string = process.cwd(),
  ): string {
    const absolutePath = path.isAbsolute(directory)
      ? directory
      : path.resolve(basePath, directory);

    if (!fs.existsSync(absolutePath)) {
      throw new Error(`Directory does not exist: ${absolutePath}`);
    }
    const stats = fs.statSync(absolutePath);
    if (!stats.isDirectory()) {
      throw new Error(`Path is not a directory: ${absolutePath}`);
    }

    return fs.realpathSync(absolutePath);
  }

  // 【補足】作業ディレクトリの移動（config.ts の relocateWorkingDirectory()）用に、新しい主ディレクトリと
  // 追加ディレクトリを検証済みの集合として事前計算する。ここでは状態を変更しない。
  // addDirectory と違い、不正なディレクトリがあれば例外を投げる（移動自体を失敗させるため）。
  static resolveRootDirectories(
    directory: string,
    additionalDirectories: readonly string[] = [],
  ): ResolvedWorkspaceDirectories {
    const primaryDirectory = WorkspaceContext.resolveAndValidateDir(directory);
    const directories = new Set<string>([primaryDirectory]);
    for (const additionalDirectory of additionalDirectories) {
      directories.add(
        WorkspaceContext.resolveAndValidateDir(additionalDirectory),
      );
    }

    return {
      directories,
      initialDirectories: new Set([primaryDirectory]),
    };
  }

  /**
   * Gets a copy of all workspace directories.
   * @returns Array of absolute directory paths
   *
   * 日本語
   * すべてのワークスペースディレクトリのコピーを取得する。（戻り値: 絶対ディレクトリパスの配列）
   * 【補足】`readonly string[]` は読み取り専用配列型。内部 Set のコピーなので呼び出し側が変更しても影響しない。
   */
  getDirectories(): readonly string[] {
    return Array.from(this.directories);
  }

  // 【補足】削除不可の初期ディレクトリ（主作業ディレクトリ）のコピーを返す。
  getInitialDirectories(): readonly string[] {
    return Array.from(this.initialDirectories);
  }

  /**
   * Removes a directory from the workspace.
   * Cannot remove initial directories (those set at construction time).
   * @param directory The directory path to remove
   * @returns True if the directory was removed, false if not found or is an initial directory
   *
   * 日本語
   * ワークスペースからディレクトリを削除する。
   * 初期ディレクトリ（構築時に設定されたもの）は削除できない。
   * （directory: 削除するディレクトリパス、戻り値: 削除できたら true、見つからない／初期ディレクトリなら false）
   */
  removeDirectory(directory: string): boolean {
    // Resolve to match the stored form
    // 格納形式（realpath）と一致させるために解決する
    let resolved: string;
    try {
      resolved = WorkspaceContext.resolveAndValidateDir(directory);
    } catch {
      // If we can't resolve it, try matching by raw string (e.g. directory was deleted)
      // 解決できない場合（例: ディレクトリが既に削除された）は、生の文字列（絶対化のみ）で照合を試みる
      resolved = path.isAbsolute(directory)
        ? directory
        : path.resolve(process.cwd(), directory);
    }

    if (this.initialDirectories.has(resolved)) {
      debugLogger.warn(`Cannot remove initial directory: ${resolved}`);
      return false;
    }

    if (!this.directories.has(resolved)) {
      return false;
    }

    this.directories.delete(resolved);
    this.notifyDirectoriesChanged();
    return true;
  }

  /**
   * Checks whether a directory is an initial (non-removable) directory.
   *
   * 日本語
   * ディレクトリが初期（削除不可）ディレクトリかどうかを確認する。
   * 【補足】解決できない場合は removeDirectory と同様に絶対化した生パスで照合する。
   */
  isInitialDirectory(directory: string): boolean {
    try {
      const resolved = WorkspaceContext.resolveAndValidateDir(directory);
      return this.initialDirectories.has(resolved);
    } catch {
      const absolutePath = path.isAbsolute(directory)
        ? directory
        : path.resolve(process.cwd(), directory);
      return this.initialDirectories.has(absolutePath);
    }
  }

  // 【補足】ディレクトリ集合を丸ごと置き換える。1 つでも不正なら例外を投げ、状態は変更されない
  // （新しい Set を作り終えてから代入するため）。集合が実際に変わったときだけ通知する。
  // 【補足】注意: initialDirectories は更新されず、realpath キャッシュもクリアされない（applyRootDirectories とは異なる）。
  setDirectories(directories: readonly string[]): void {
    const newDirectories = new Set<string>();
    for (const dir of directories) {
      newDirectories.add(WorkspaceContext.resolveAndValidateDir(dir));
    }

    if (
      newDirectories.size !== this.directories.size ||
      ![...newDirectories].every((d) => this.directories.has(d))
    ) {
      this.directories = newDirectories;
      this.notifyDirectoriesChanged();
    }
  }

  // 【補足】resolveRootDirectories() の結果を適用する（作業ディレクトリ移動の確定処理）。
  // 手順:
  //   1. 新しい主ディレクトリ群と初期ディレクトリを採用
  //   2. 既存のうちユーザーが追加した（初期でない）ディレクトリは引き継ぐ
  //   3. realpath キャッシュをクリア（基準が変わるため）
  //   4. どちらかの集合が変化していればリスナーに通知
  applyRootDirectories(resolved: ResolvedWorkspaceDirectories): void {
    const newDirectories = new Set(resolved.directories);
    const newInitialDirectories = new Set(resolved.initialDirectories);
    for (const existing of this.directories) {
      if (!this.initialDirectories.has(existing)) {
        newDirectories.add(existing);
      }
    }
    const directoriesChanged =
      newDirectories.size !== this.directories.size ||
      ![...newDirectories].every((d) => this.directories.has(d));
    const initialDirectoriesChanged =
      newInitialDirectories.size !== this.initialDirectories.size ||
      ![...newInitialDirectories].every((d) => this.initialDirectories.has(d));

    this.directories = newDirectories;
    this.initialDirectories = newInitialDirectories;
    this.resolvedPathCache.clear();

    if (directoriesChanged || initialDirectoriesChanged) {
      this.notifyDirectoriesChanged();
    }
  }

  /**
   * Checks if a given path is within any of the workspace directories.
   * @param pathToCheck The path to validate
   * @returns True if the path is within the workspace, false otherwise
   *
   * 日本語
   * 与えられたパスがいずれかのワークスペースディレクトリ内にあるかを確認する。
   * （pathToCheck: 検証するパス、戻り値: ワークスペース内なら true、そうでなければ false）
   * 【補足】ファイル系ツールのアクセス可否判定の入口。パスはシンボリックリンクを解決してから比較する。
   * 解決中にエラー（権限不足など）が起きた場合は安全側に倒して false を返す。
   */
  isPathWithinWorkspace(pathToCheck: string): boolean {
    try {
      const fullyResolvedPath = this.fullyResolvedPath(pathToCheck);

      for (const dir of this.directories) {
        if (isPathWithinRoot(fullyResolvedPath, dir)) {
          return true;
        }
      }
      return false;
    } catch (_error) {
      return false;
    }
  }

  /**
   * Fully resolves a path, including symbolic links.
   * If the path does not exist, it returns the fully resolved path as it would be
   * if it did exist.
   *
   * Result is memoized in {@link resolvedPathCache}. Filesystem-state cache:
   * if a file is renamed / a symlink is retargeted mid-session the cache
   * goes stale, which is the same correctness profile as any single
   * `realpathSync` call (it captures a moment in time). The win is cutting
   * 8+ syscalls per tool-heavy prompt down to 1.
   *
   * 日本語
   * シンボリックリンクを含めてパスを完全に解決する。
   * パスが存在しない場合は、もし存在したら得られるであろう完全解決済みのパスを返す。
   *
   * 結果は {@link resolvedPathCache} にメモ化される。これはファイルシステム状態のキャッシュであり、
   * セッション途中でファイルがリネームされたりシンボリックリンクの参照先が変わったりするとキャッシュは
   * 古くなるが、これは単一の `realpathSync` 呼び出しと同じ正しさの特性（ある瞬間を切り取るだけ）である。
   * 利点は、ツールを多用するプロンプト 1 回あたり 8 回以上のシステムコールを 1 回に減らせること。
   */
  private fullyResolvedPath(pathToCheck: string): string {
    const cached = this.resolvedPathCache.get(pathToCheck);
    if (cached !== undefined) {
      return cached;
    }
    const resolved = resolveWorkspacePath(pathToCheck);
    if (
      this.resolvedPathCache.size >= WorkspaceContext.RESOLVED_PATH_CACHE_MAX
    ) {
      // FIFO eviction: drop the oldest insertion (Map preserves insert order).
      // FIFO 追い出し: 最も古く挿入された要素を削除する（Map は挿入順を保持する）。
      // 【補足】JS の Map は Java の LinkedHashMap のように挿入順で反復されるので、keys().next() が最古のキー。
      const oldest = this.resolvedPathCache.keys().next().value;
      if (oldest !== undefined) this.resolvedPathCache.delete(oldest);
    }
    this.resolvedPathCache.set(pathToCheck, resolved);
    return resolved;
  }
}

/**
 * Resolves a workspace path using the same missing-path and symlink semantics
 * used by WorkspaceContext containment checks.
 *
 * 日本語
 * WorkspaceContext の封じ込め（containment）判定と同じ「存在しないパス」と「シンボリックリンク」の
 * 扱いでワークスペースパスを解決する。
 * 【補足】これから作成するファイル（存在しない）でも、存在する最も近い祖先を realpath して判定できる。
 * ENOENT 以外のエラーはそのまま投げる。
 */
export function resolveWorkspacePath(pathToCheck: string): string {
  try {
    const resolved = fs.realpathSync(pathToCheck);
    // 【補足】テストのモック等で realpathSync が文字列以外を返す場合への防御【推測】。
    return typeof resolved === 'string' ? resolved : pathToCheck;
  } catch (error: unknown) {
    if (isResolvableMissingPathError(error)) {
      return resolveMissingPath(pathToCheck);
    }

    throw error;
  }
}

// 【補足】存在しないパスについて、親方向へたどって最初に realpath できた祖先に、
// 存在しなかった末尾セグメント（missingTail）を付け直して返す。
// 例: `/ws/link/new/a.txt`（`/ws/link` は `/outside` へのリンク、new 以下は未作成）→ `/outside/new/a.txt`。
// これにより「リンク先の外部に新規ファイルを作る」ケースもワークスペース外と判定できる。
// ルートまで到達しても解決できなければ元のパスを返す。
function resolveMissingPath(pathToCheck: string): string {
  const missingTail: string[] = [];
  let ancestor = pathToCheck;

  while (true) {
    try {
      const resolvedAncestor = fs.realpathSync(ancestor);
      return path.join(resolvedAncestor, ...missingTail);
    } catch (error: unknown) {
      if (!isResolvableMissingPathError(error)) {
        throw error;
      }

      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        return pathToCheck;
      }
      missingTail.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

// 【補足】「祖先をたどって解決すればよい ENOENT」かどうかを判定する。
// 参照先が存在しないシンボリックリンク（壊れたリンク）の場合は false にする。その場合 resolveWorkspacePath() は
// 例外を投げ直し、isPathWithinWorkspace() は false（ワークスペース外扱い）を返す。
// 【推測】壊れたリンクを「未作成パス」として親基準で解決すると、リンク先（ワークスペース外かもしれない）を
// 無視して内側と誤判定し得るため、安全側に倒している。
function isResolvableMissingPathError(error: unknown): boolean {
  return (
    isNodeError(error) &&
    error.code === 'ENOENT' &&
    !!error.path &&
    // realpathSync does not set error.path correctly for symlinks to
    // non-existent files.
    // realpathSync は、存在しないファイルを指すシンボリックリンクに対して error.path を正しく設定しない。
    !isFileSymlink(error.path)
  );
}

/**
 * Checks if a file path is a symbolic link that points to a file.
 *
 * 日本語
 * ファイルパスが「ファイルを指すシンボリックリンク」かどうかを確認する。
 * 【補足】リンク先文字列が `/` で終わらなければファイルへのリンクとみなす簡易判定。
 * シンボリックリンクでない場合（readlinkSync が失敗）は false。
 */
function isFileSymlink(filePath: string): boolean {
  try {
    return !fs.readlinkSync(filePath).endsWith('/');
  } catch (_error) {
    return false;
  }
}

/**
 * Checks if a path is within a given root directory.
 * @param pathToCheck The absolute path to check
 * @param rootDirectory The absolute root directory
 * @returns True if the path is within the root directory, false otherwise
 *
 * 日本語
 * パスが指定したルートディレクトリ内にあるかを確認する。
 * （pathToCheck: 確認する絶対パス、rootDirectory: 絶対パスのルートディレクトリ、
 *   戻り値: ルートディレクトリ内なら true、そうでなければ false）
 * 【補足】純粋な文字列計算でありシンボリックリンクは解決しない（呼び出し側で解決済みであることが前提）。
 * ルート自身（relative が空文字）も true。`..foo` のような名前のファイルは `..` + 区切りではないので内側と判定される。
 */
export function isPathWithinRoot(
  pathToCheck: string,
  rootDirectory: string,
): boolean {
  const relative = path.relative(rootDirectory, pathToCheck);
  return (
    !relative.startsWith(`..${path.sep}`) &&
    relative !== '..' &&
    !path.isAbsolute(relative)
  );
}
