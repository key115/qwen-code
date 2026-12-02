/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 自動メモリ（auto-memory）機能が使うディレクトリ・ファイルパスを
// 一元的に決める。メモリには 3 つの層（layer）がある:
//   1. プロジェクト層: `<memoryBaseDir>/projects/<sanitizeしたcwd>/memory/`（既定は ~/.qwen 配下、
//      リポジトリ外の私的な領域）。QWEN_CODE_MEMORY_LOCAL=1 なら `<projectRoot>/.qwen/memory/`。
//   2. ユーザー層: `<memoryBaseDir>/memories/`（全プロジェクト共通のユーザー情報）。
//   3. チーム層: `<gitRoot>/.qwen/team-memory/`（リポジトリ内、git で共有される）。
// 各層の中には MEMORY.md（インデックス）とトピックファイル（*.md）だけを置き、
// meta.json / extract-cursor.json / consolidation.lock などの補助ファイルは 1 つ上の
// 「状態ディレクトリ（state dir）」に置く。
// 主な利用者: packages/core/src/memory/manager.ts、recall.ts、project-commit.ts、
// packages/core/src/tools/write-file.ts / edit.ts（書き込み許可判定）など。

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import {
  QWEN_DIR,
  isSubpath,
  realpathNearestExisting,
  resolvePath,
  sanitizeCwd,
} from '../utils/paths.js';
import {
  getImportedProjectMemoryRoot,
  clearMemoryImportIdentityCache,
} from './import-paths.js';
import type { AutoMemoryType } from './types.js';

export const AUTO_MEMORY_DIRNAME = 'memory';
export const AUTO_MEMORY_INDEX_FILENAME = 'MEMORY.md';
export const AUTO_MEMORY_PINNED_DIRNAME = 'pinned';
export const AUTO_MEMORY_METADATA_FILENAME = 'meta.json';
export const AUTO_MEMORY_EXTRACT_CURSOR_FILENAME = 'extract-cursor.json';
export const AUTO_MEMORY_CONSOLIDATION_LOCK_FILENAME = 'consolidation.lock';
export const USER_AUTO_MEMORY_METADATA_FILENAME = 'user-memory-meta.json';
export const USER_AUTO_MEMORY_CONSOLIDATION_LOCK_FILENAME =
  'user-memory-consolidation.lock';

/**
 * Top-level directory name (under getMemoryBaseDir()) for the user-level
 * auto-memory layer — cross-project facts about the user (preferences,
 * working style, background). Mirror layout of the per-project memory dir.
 *
 * 日本語
 * ユーザー層の自動メモリ用トップレベルディレクトリ名（getMemoryBaseDir() 配下）。
 * プロジェクトをまたぐユーザーに関する事実（好み、作業スタイル、経歴）を保存する。
 * 構成はプロジェクト単位のメモリディレクトリと同じ。
 */
export const USER_AUTO_MEMORY_DIRNAME = 'memories';

/**
 * Directory name (under the repo's `.qwen/`) for the team auto-memory layer —
 * project memory shared with every collaborator. Unlike the private layers it
 * lives INSIDE the repository and is tracked by git, which is the sync transport.
 *
 * 日本語
 * チーム層の自動メモリ用ディレクトリ名（リポジトリの `.qwen/` 配下）。全共同作業者で共有される
 * プロジェクトメモリ。私的な層と異なりリポジトリの「中」に置かれ git で追跡されるため、
 * git 自体が同期手段（sync transport）となる。
 */
export const TEAM_AUTO_MEMORY_DIRNAME = 'team-memory';

// Canonical definitions live in scopes.ts (a zero-import leaf module that can
// be subpath-imported without pulling the core barrel). Re-exported here so
// the barrel surface is unchanged.
//
// 日本語
// 正規の定義は scopes.ts にある（インポートを持たない末端モジュールなので、core のバレル
// （barrel: index.ts でまとめて再エクスポートするファイル）を巻き込まずにサブパスで
// インポートできる）。バレルの公開面を変えないため、ここで再エクスポートしている。
export { MEMORY_PROJECT_SCOPES, type MemoryProjectScope } from './scopes.js';

// 【補足】startPath から親方向へ `.git`（ディレクトリまたは worktree 用のファイル）を探し、
// 見つかったディレクトリを返す。ファイルシステムのルートまで到達したら null。
function findGitRoot(startPath: string): string | null {
  let current = path.resolve(startPath);

  while (true) {
    const gitPath = path.join(current, '.git');
    if (fs.existsSync(gitPath)) {
      return current;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/**
 * Returns the base directory for all auto-memory storage.
 * Defaults to the runtime output dir (`runtimeOutputDir`, `QWEN_RUNTIME_DIR`,
 * or the global qwen dir);
 * overridable via QWEN_CODE_MEMORY_BASE_DIR for tests.
 *
 * 日本語
 * 自動メモリ全体の保存先となるベースディレクトリを返す。
 * 既定はランタイム出力ディレクトリ（`runtimeOutputDir`、`QWEN_RUNTIME_DIR`、または
 * グローバルな qwen ディレクトリ）。テスト用に QWEN_CODE_MEMORY_BASE_DIR で上書きできる。
 * 【補足】引数のデフォルト値（`runtimeBaseDir = Storage.getRuntimeBaseDir()`）は呼び出し時に
 * 毎回評価される（Java には無い構文。テストで差し替えやすくするための依存注入的な使い方）。
 */
export function getMemoryBaseDir(
  runtimeBaseDir = Storage.getRuntimeBaseDir(),
  env = process.env,
  cwd?: string,
): string {
  const override = env['QWEN_CODE_MEMORY_BASE_DIR'];
  return override ? resolvePath(cwd, override) : runtimeBaseDir;
}

// Memoized on projectRoot alone: the team root resolves via findGitRoot, which
// does sync fs I/O — and isTeamAutoMemPath runs on every file write.
// （projectRoot だけをキーにメモ化する: チームルートは findGitRoot で解決し、それは同期的な
// ファイル I/O を行う。しかも isTeamAutoMemPath はファイル書き込みのたびに実行される。）
const _teamAutoMemoryRootCache = new Map<string, string>();

// 【補足】インポート済みプロジェクトメモリが使えない旨の警告を 1 回だけ出すためのフラグ
// （getProjectAutoMemoryRoots 参照）。
let warnedImportedMemoryIdentityLost = false;

// 【補足】プロジェクトメモリの「持ち主」情報。デーモン等で複数ワークスペースを扱うとき、
// プロセスの cwd やグローバル設定ではなく、指定した cwd / memoryBaseDir を基準に
// メモリルートを解決するために渡す。省略時（undefined）は現在のプロセス既定値を使う。
export interface ProjectMemoryOwner {
  cwd: string;
  memoryBaseDir: string;
}

// 【補足】`<memoryBaseDir>/projects/<sanitizeCwd(projectRoot)>/memory` を返す。
// sanitizeCwd はパス区切り等をディレクトリ名に使える文字へ置き換え、プロジェクトごとに
// 一意なフォルダ名を作る。
export function getWorkspaceProjectMemoryRoot(
  projectRoot: string,
  memoryBaseDir: string,
): string {
  return path.join(
    memoryBaseDir,
    'projects',
    sanitizeCwd(path.resolve(projectRoot)),
    AUTO_MEMORY_DIRNAME,
  );
}

// 【補足】プロジェクト層メモリのルート（MEMORY.md とトピックファイルを置くディレクトリ）を返す。
// QWEN_CODE_MEMORY_LOCAL=1 ならリポジトリ内 `.qwen/memory`、それ以外はベースディレクトリ配下。
// `owner?.cwd ?? projectRoot` は「owner があればその cwd、無ければ projectRoot」の意味
// （`?.` はオプショナルチェーン、`??` は null/undefined のときだけ右辺を使う演算子）。
export function getAutoMemoryRoot(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): string {
  if (process.env['QWEN_CODE_MEMORY_LOCAL'] === '1') {
    return path.join(projectRoot, QWEN_DIR, AUTO_MEMORY_DIRNAME);
  }
  return getWorkspaceProjectMemoryRoot(
    owner?.cwd ?? projectRoot,
    owner?.memoryBaseDir ?? getMemoryBaseDir(),
  );
}

/** Clear the memoization caches (for tests that change environment or git layout). （メモ化キャッシュをクリアする。環境変数や git 構成を変えるテスト用。） */
export function clearAutoMemoryRootCache(): void {
  clearMemoryImportIdentityCache();
  _teamAutoMemoryRootCache.clear();
  warnedImportedMemoryIdentityLost = false;
}

/**
 * The trusted filesystem anchor for a project's managed-memory root: the prefix
 * of getAutoMemoryRoot() that is derived from the user's environment rather than
 * repo-tracked contents, and is therefore safe to canonicalize through symlinks.
 *
 * In local-memory mode (`QWEN_CODE_MEMORY_LOCAL=1`) the root is
 * `<projectRoot>/.qwen/memory`, so the anchor is the project root; otherwise the
 * root lives under the shared memory base dir, which is the anchor. The write
 * boundary (isAllowedMemoryPath) canonicalizes this anchor but appends the
 * managed suffix literally, so a symlink planted INSIDE the suffix (e.g. a
 * repo-tracked `.qwen -> /outside`) can't silently relocate the allowed root
 * out of the trusted anchor.
 *
 * 日本語
 * プロジェクトの管理メモリルートに対する「信頼できるファイルシステム上のアンカー（anchor）」。
 * getAutoMemoryRoot() のパスのうち、リポジトリで追跡される内容ではなくユーザーの環境から
 * 導かれる接頭部分であり、したがってシンボリックリンクを辿って正規化（canonicalize）しても安全な部分。
 *
 * ローカルメモリモード（`QWEN_CODE_MEMORY_LOCAL=1`）ではルートが `<projectRoot>/.qwen/memory` なので
 * アンカーはプロジェクトルート。それ以外ではルートは共有のメモリベースディレクトリ配下にあり、
 * そのベースディレクトリがアンカーになる。書き込み境界（isAllowedMemoryPath）はこのアンカーを
 * 正規化しつつ、管理用の接尾部分はそのまま（リテラルに）連結する。これにより、接尾部分の「内側」に
 * 仕込まれたシンボリックリンク（例: リポジトリで追跡される `.qwen -> /outside`）が、許可された
 * ルートを信頼アンカーの外へこっそり移動させることを防ぐ。
 * 【補足】セキュリティ上重要: 悪意あるリポジトリがシンボリックリンクでメモリ書き込みを
 * 任意の場所へ誘導する攻撃を防ぐための境界定義。
 */
export function getAutoMemoryTrustedAnchor(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): string {
  return process.env['QWEN_CODE_MEMORY_LOCAL'] === '1'
    ? projectRoot
    : (owner?.memoryBaseDir ?? getMemoryBaseDir());
}

// 【補足】リコール等で「読む」対象となるプロジェクトメモリのルート一覧を返す。
// - 設定上のルート（configuredRoot）と、リポジトリ内 `.qwen/memory`（localRoot）が同じ場所なら、
//   信頼済みプロジェクト（trustedProject）の場合のみそれを返し、未信頼なら空配列。
// - 異なる場所なら、信頼済みのときだけ localRoot も追加する（未信頼リポジトリの中身は読まない）。
// - さらに信頼済みで、インポート済みプロジェクトメモリ（imported-project-memory）が存在すれば追加。
// 三項演算子のネストは Java と同じ評価順（右結合）。
export function getProjectAutoMemoryRoots(
  projectRoot: string,
  trustedProject: boolean,
  owner?: ProjectMemoryOwner,
): string[] {
  const configuredRoot = getAutoMemoryRoot(projectRoot, owner);
  const localRoot = path.join(projectRoot, QWEN_DIR, AUTO_MEMORY_DIRNAME);
  const roots =
    path.resolve(configuredRoot) === path.resolve(localRoot)
      ? trustedProject
        ? [configuredRoot]
        : []
      : trustedProject
        ? [configuredRoot, localRoot]
        : [configuredRoot];
  if (
    trustedProject &&
    fs.existsSync(
      path.join(Storage.getRuntimeBaseDir(), 'imported-project-memory'),
    )
  ) {
    try {
      const imported = getImportedProjectMemoryRoot(projectRoot);
      if (fs.existsSync(imported)) roots.push(imported);
    } catch (error) {
      // Invalid Git metadata must not redirect recall into another
      // repository, but silently dropping every imported document is not
      // acceptable either: surface the cause once so the user can repair it.
      //
      // 日本語
      // 不正な Git メタデータによってリコールが別リポジトリへ誘導されてはならない。しかし
      // インポート済みドキュメントをすべて黙って捨てるのも許されない。そこで原因を 1 回だけ
      // 表示し、ユーザーが修復できるようにする。
      if (!warnedImportedMemoryIdentityLost) {
        warnedImportedMemoryIdentityLost = true;
        // eslint-disable-next-line no-console
        console.warn(
          `[qwen-code] Imported project memory is unavailable for this repository: ${
            error instanceof Error ? error.message : String(error)
          } If a linked worktree was moved, run \`git worktree repair\`.`,
        );
      }
    }
  }
  return roots;
}

// 【補足】任意のメモリルートに対する信頼アンカーを求める（getAutoMemoryTrustedAnchor の
// ルート起点版）。判定順:
//   1. ユーザー層ルート（<base>/memories）ならベースディレクトリ
//   2. owner の memoryBaseDir 配下なら owner.memoryBaseDir
//   3. 既定ベースディレクトリ配下ならそれ
//   4. それ以外（ローカルモードの `<projectRoot>/.qwen/memory` など）は 2 階層上（= projectRoot）
// 呼び出し元: project-write.ts の resolveWriteRoot()、project-commit.ts の trustedStateDirectory()。
export function getMemoryRootTrustedAnchor(
  root: string,
  owner?: ProjectMemoryOwner,
): string {
  const resolvedRoot = path.resolve(root);
  const baseDir = path.resolve(getMemoryBaseDir());
  if (resolvedRoot === path.join(baseDir, USER_AUTO_MEMORY_DIRNAME)) {
    return baseDir;
  }
  if (owner && isSubpath(owner.memoryBaseDir, resolvedRoot)) {
    return owner.memoryBaseDir;
  }
  if (isSubpath(baseDir, resolvedRoot)) return baseDir;
  return path.dirname(path.dirname(resolvedRoot));
}

/**
 * Returns the project-level state directory that holds auxiliary files
 * (meta.json, extract-cursor.json, consolidation.lock) for the given project.
 * This is the parent of getAutoMemoryRoot(), so memory/ stays clean:
 * only MEMORY.md and topic files live inside it.
 *
 * 日本語
 * 指定プロジェクトの補助ファイル（meta.json、extract-cursor.json、consolidation.lock）を置く
 * プロジェクト単位の状態ディレクトリを返す。これは getAutoMemoryRoot() の親ディレクトリであり、
 * memory/ の中には MEMORY.md とトピックファイルだけが置かれるよう清潔に保たれる。
 */
export function getAutoMemoryProjectStateDir(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): string {
  return path.dirname(getAutoMemoryRoot(projectRoot, owner));
}

/**
 * Returns true if the given absolute path is inside the auto-memory root for
 * the given project.
 *
 * Uses path.relative() instead of startsWith() to correctly handle
 * platform path-separator differences (e.g. Windows backslash vs forward
 * slash) and to be resilient against path-traversal edge cases.
 *
 * 日本語
 * 指定した絶対パスが、そのプロジェクトの自動メモリルートの中にあれば true を返す。
 *
 * startsWith() ではなく path.relative() を使うことで、プラットフォームごとのパス区切り文字の
 * 違い（例: Windows のバックスラッシュとスラッシュ）を正しく扱い、パストラバーサル
 * （`..` を使ったディレクトリ脱出）の境界ケースにも強くしている。
 * 【補足】startsWith だと `/a/memory-evil` が `/a/memory` で始まると誤判定される問題もある。
 */
export function isAutoMemPath(
  absolutePath: string,
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): boolean {
  const normalizedPath = path.normalize(absolutePath);
  const memRoot = path.normalize(getAutoMemoryRoot(projectRoot, owner));
  const rel = path.relative(memRoot, normalizedPath);
  // rel === '' means absolutePath IS memRoot itself.
  // !rel.startsWith('..') && !path.isAbsolute(rel) means it's strictly inside.
  // （rel === '' は absolutePath が memRoot そのものであることを意味する。
  // `..` で始まらず絶対パスでもない rel は、厳密に内側にあることを意味する。
  // Windows で別ドライブだと relative が絶対パスを返すため isAbsolute も確認している。）
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function getAutoMemoryIndexPath(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): string {
  return path.join(
    getAutoMemoryRoot(projectRoot, owner),
    AUTO_MEMORY_INDEX_FILENAME,
  );
}

// 【補足】以下の getAutoMemoryMetadataPath / getAutoMemoryExtractCursorPath / getAutoMemoryTopicPath /
// getAutoMemoryFilePath は owner を受け取らず、常にプロセス既定のベースディレクトリで解決する点に注意。
export function getAutoMemoryMetadataPath(projectRoot: string): string {
  return path.join(
    getAutoMemoryProjectStateDir(projectRoot),
    AUTO_MEMORY_METADATA_FILENAME,
  );
}

export function getAutoMemoryExtractCursorPath(projectRoot: string): string {
  return path.join(
    getAutoMemoryProjectStateDir(projectRoot),
    AUTO_MEMORY_EXTRACT_CURSOR_FILENAME,
  );
}

export function getAutoMemoryConsolidationLockPath(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): string {
  return path.join(
    getAutoMemoryProjectStateDir(projectRoot, owner),
    AUTO_MEMORY_CONSOLIDATION_LOCK_FILENAME,
  );
}

export function getAutoMemoryTopicFilename(type: AutoMemoryType): string {
  return `${type}.md`;
}

export function getAutoMemoryTopicPath(
  projectRoot: string,
  type: AutoMemoryType,
): string {
  return path.join(
    getAutoMemoryRoot(projectRoot),
    getAutoMemoryTopicFilename(type),
  );
}

export function getAutoMemoryFilePath(
  projectRoot: string,
  relativePath: string,
): string {
  return path.join(getAutoMemoryRoot(projectRoot), relativePath);
}

/**
 * Returns the user-level (cross-project) auto-memory root.
 * Lives at `${getMemoryBaseDir()}/memories/` — typically `~/.qwen/memories/`.
 * Unlike project memory, this is NOT scoped to a git root; it is shared
 * across every project the user works in.
 *
 * 日本語
 * ユーザー層（プロジェクト横断）の自動メモリルートを返す。
 * 場所は `${getMemoryBaseDir()}/memories/`（通常は `~/.qwen/memories/`）。
 * プロジェクトメモリと異なり git ルート単位ではなく、ユーザーが作業する全プロジェクトで共有される。
 */
export function getUserAutoMemoryRoot(): string {
  return path.join(getMemoryBaseDir(), USER_AUTO_MEMORY_DIRNAME);
}

export function getUserAutoMemoryIndexPath(): string {
  return path.join(getUserAutoMemoryRoot(), AUTO_MEMORY_INDEX_FILENAME);
}

export function getUserAutoMemoryMetadataPath(): string {
  return path.join(getMemoryBaseDir(), USER_AUTO_MEMORY_METADATA_FILENAME);
}

export function getUserAutoMemoryConsolidationLockPath(): string {
  return path.join(
    getMemoryBaseDir(),
    USER_AUTO_MEMORY_CONSOLIDATION_LOCK_FILENAME,
  );
}

export function getUserAutoMemoryTopicPath(type: AutoMemoryType): string {
  return path.join(getUserAutoMemoryRoot(), getAutoMemoryTopicFilename(type));
}

/**
 * Returns true if the given absolute path is inside the user-level
 * auto-memory root. Uses path.relative() (not startsWith) so platform
 * path-separator differences and path-traversal edge cases are handled.
 *
 * 日本語
 * 指定した絶対パスがユーザー層の自動メモリルートの中にあれば true を返す。startsWith ではなく
 * path.relative() を使い、パス区切りの違いやパストラバーサルの境界ケースを扱う。
 */
export function isUserAutoMemPath(absolutePath: string): boolean {
  const normalizedPath = path.normalize(absolutePath);
  const memRoot = path.normalize(getUserAutoMemoryRoot());
  const rel = path.relative(memRoot, normalizedPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Returns the team auto-memory root: `<gitRoot>/.qwen/team-memory/`.
 * Anchored at the current worktree root so tracked writes appear in the active
 * branch diff. Falls back to projectRoot when there is no git root.
 *
 * 日本語
 * チーム層の自動メモリルート `<gitRoot>/.qwen/team-memory/` を返す。
 * 現在の worktree のルートを基準にするので、追跡対象の書き込みが作業中ブランチの差分に現れる。
 * git ルートが無ければ projectRoot にフォールバックする。
 * 【補足】結果は _teamAutoMemoryRootCache にメモ化される（findGitRoot の同期 I/O を避けるため）。
 */
export function getTeamAutoMemoryRoot(projectRoot: string): string {
  const cached = _teamAutoMemoryRootCache.get(projectRoot);
  if (cached !== undefined) return cached;
  const root = findGitRoot(projectRoot) ?? path.resolve(projectRoot);
  const result = path.join(root, QWEN_DIR, TEAM_AUTO_MEMORY_DIRNAME);
  _teamAutoMemoryRootCache.set(projectRoot, result);
  return result;
}

export function getTeamAutoMemoryIndexPath(projectRoot: string): string {
  return path.join(
    getTeamAutoMemoryRoot(projectRoot),
    AUTO_MEMORY_INDEX_FILENAME,
  );
}

/**
 * True if the given absolute path is inside the team memory root for the
 * given project. Uses path.relative() (not startsWith) so platform
 * path-separator differences and path-traversal edge cases are handled.
 *
 * 日本語
 * 指定した絶対パスが、そのプロジェクトのチームメモリルートの中にあれば true。
 * startsWith ではなく path.relative() を使い、パス区切りの違いやパストラバーサルの境界ケースを扱う。
 * 【補足】他の is*AutoMemPath と違い、両側を realpathNearestExisting で実体パスに解決してから
 * 比較する（リポジトリ内なのでシンボリックリンク経由の偽装を考慮している）。
 */
export function isTeamAutoMemPath(
  absolutePath: string,
  projectRoot: string,
): boolean {
  const normalizedPath = path.normalize(realpathNearestExisting(absolutePath));
  const memRoot = path.normalize(
    realpathNearestExisting(getTeamAutoMemoryRoot(projectRoot)),
  );
  const rel = path.relative(memRoot, normalizedPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Returns true when the resolved file lives in any managed-memory layer.
 *
 * Unlike {@link isAnyAutoMemPath}, this helper includes team memory and is
 * intended only for read retention. It does not grant write permissions.
 * Resolving the nearest existing path prevents a symlink inside a memory root
 * from protecting content that actually lives outside that root.
 *
 * 日本語
 * 解決後のファイルが、いずれかの管理メモリ層に属していれば true を返す。
 *
 * {@link isAnyAutoMemPath} と異なりチームメモリも含み、読み取りの保持（read retention）
 * 目的に限って使う。書き込み権限は与えない。最も近い既存パスまで実体解決することで、
 * メモリルート内のシンボリックリンクが、実際にはルート外にある内容を「保護対象」として
 * 扱わせることを防ぐ。
 */
export function isManagedMemoryPath(
  filePath: string,
  projectRoot: string,
  baseDir: string = projectRoot,
  owner?: ProjectMemoryOwner,
): boolean {
  const absolutePath = path.resolve(baseDir, filePath);
  const resolvedPath = path.normalize(realpathNearestExisting(absolutePath));
  const roots = [
    getAutoMemoryRoot(projectRoot, owner),
    getUserAutoMemoryRoot(),
    getTeamAutoMemoryRoot(projectRoot),
  ];
  return roots.some((root) => {
    const resolvedRoot = path.normalize(realpathNearestExisting(root));
    const rel = path.relative(resolvedRoot, resolvedPath);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}

/**
 * True if the path lives in EITHER the project-level memory root for the
 * given project OR the user-level memory root. Used by the extraction
 * agent's sandbox to allow writes to both scopes.
 *
 * Security-load-bearing: team memory is deliberately EXCLUDED. It is committed
 * to the repo and shared with collaborators, so its writes must stay 'ask' and
 * never be auto-approved through this predicate. Do not add team paths here.
 *
 * 日本語
 * パスが、そのプロジェクトのプロジェクト層メモリルート「または」ユーザー層メモリルートの
 * いずれかにあれば true。抽出エージェント（extraction agent）のサンドボックスで、両スコープへの
 * 書き込みを許可するために使われる。
 *
 * セキュリティ上の要: チームメモリは意図的に「除外」している。チームメモリはリポジトリに
 * コミットされ共同作業者と共有されるため、その書き込みは常に 'ask'（ユーザー確認）のままにし、
 * この判定関数を通して自動承認されてはならない。ここにチームのパスを追加しないこと。
 */
export function isAnyAutoMemPath(
  absolutePath: string,
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): boolean {
  return (
    isAutoMemPath(absolutePath, projectRoot, owner) ||
    isUserAutoMemPath(absolutePath)
  );
}
