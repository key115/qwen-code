/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  assertWorktreeRootContainmentSync,
  InvalidWorktreeRootError,
  parseWorktreeRoot,
  type ParsedWorktreeRoot,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import { readSettingsSnapshot } from '../../config/settings.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';

// 【補足】このファイルの役割: `qwen serve` デーモン側で、設定 `worktree.root`（管理対象 worktree を
// 置くディレクトリ。既定は `.qwen/worktrees`）を読み取り・検証し、パスがその管理ルート内に
// 収まっているか（包含 containment）を判定するヘルパー群。パースと包含チェックの本体は
// packages/core/src/utils/worktree-root.ts にあり、ここはデーモンのワークスペースランタイム
// （WorkspaceRuntime）の環境変数・信頼境界（trust）に合わせて呼び出すラッパーになっている。
// 主な呼び出し元: packages/cli/src/serve/routes/session.ts、
// packages/cli/src/serve/routes/workspace-git-worktrees.ts、packages/cli/src/serve/server/session-restore.ts、
// session-worktree-restore.ts。（worktree-orphan-cleanup.ts / worktree-retention.ts は core 側の同名モジュールを直接使う）

// 【補足】Windows と macOS は既定でファイルシステムが大文字小文字を区別しないので、比較時に小文字化する。

function foldsPathCase(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin';
}

function normalizeForComparison(value: string): string {
  return foldsPathCase() ? value.toLowerCase() : value;
}

// 【補足】candidate が root の「真に内側」（root 自身は含まない）にあるかを判定する。
// path.relative の結果が空（同一）、'..' や '../' 始まり（外側）、絶対パス（Windows で別ドライブ）なら外側とみなす。
function isStrictlyWithinDir(candidate: string, root: string): boolean {
  const rel = path.relative(
    normalizeForComparison(root),
    normalizeForComparison(candidate),
  );
  return (
    rel.length > 0 &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

/**
 * Reads and validates `worktree.root` for a workspace without mutating disk or
 * `process.env`. Fails closed with {@link InvalidWorktreeRootError} on
 * unreadable/malformed settings or an invalid `worktree.root` value.
 *
 * 日本語
 * ディスクや `process.env` を変更せずに、ワークスペースの `worktree.root` を読み取って検証する。
 * 設定が読めない/壊れている、または `worktree.root` の値が不正な場合は
 * {@link InvalidWorktreeRootError} を投げてフェイルクローズ（fail-closed: 安全側に倒して失敗）する。
 */
export function readWorkspaceWorktreeRoot(
  workspaceCwd: string,
  options: {
    environment: Readonly<NodeJS.ProcessEnv>;
    workspaceTrusted: boolean;
  },
): ParsedWorktreeRoot {
  let settings: ReturnType<typeof readSettingsSnapshot>;
  try {
    settings = readSettingsSnapshot(workspaceCwd, options);
  } catch (error) {
    throw new InvalidWorktreeRootError(
      `Cannot read worktree.root settings: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  // 【補足】設定は複数レイヤー（システム既定 → ユーザー → ワークスペース → システム → マージ結果）
  // から成る。信頼されていないワークスペースの設定は読み込まない（悪意あるリポジトリが
  // worktree の置き場所を変えるのを防ぐ）。各レイヤーで `worktree` セクションがオブジェクト以外
  // （null や配列、文字列など）なら、マージで黙って無視されるのを避けるため明示的にエラーにする。
  const activeLayers: unknown[] = [
    settings.systemDefaults.settings,
    settings.user.settings,
    ...(options.workspaceTrusted ? [settings.workspace.settings] : []),
    settings.system.settings,
    settings.merged,
  ];
  for (const layer of activeLayers) {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) continue;
    const section: unknown = (layer as Record<string, unknown>)['worktree'];
    if (
      section !== undefined &&
      (section === null ||
        typeof section !== 'object' ||
        Array.isArray(section))
    ) {
      throw new InvalidWorktreeRootError('worktree settings must be an object');
    }
  }
  return parseWorktreeRoot(settings.merged.worktree?.root);
}

/**
 * Reads and validates `worktree.root` from a live {@link WorkspaceRuntime}'s
 * own environment and trust boundary (never falls back to another runtime).
 *
 * 日本語
 * 稼働中の {@link WorkspaceRuntime} 自身の環境変数と信頼境界から `worktree.root` を読み取って検証する
 * （他のランタイムへは決してフォールバックしない）。
 */
// 【補足】`Pick<T, K>` は型 T から K のプロパティだけを抜き出した型。`&` は交差型（intersection）で、
// ここでは env を省略可能（`?`）として追加している。Java のインターフェースより柔軟に
// 「必要な部分だけ」を引数型として要求でき、テストで最小限のオブジェクトを渡せる。
export function readRuntimeWorktreeRoot(
  runtime: Pick<WorkspaceRuntime, 'workspaceCwd' | 'trusted'> & {
    env?: WorkspaceRuntime['env'];
  },
): ParsedWorktreeRoot {
  const environment = runtime.env?.effectiveEnv;
  if (!environment) {
    throw new InvalidWorktreeRootError(
      'workspace runtime environment is unavailable',
    );
  }
  return readWorkspaceWorktreeRoot(runtime.workspaceCwd, {
    environment,
    workspaceTrusted: runtime.trusted,
  });
}

/**
 * Best-effort variant for non-worktree paths (such as plain session listing or
 * `SessionService` construction) that must not crash when `worktree.root` has
 * a typo in settings. Returns `undefined` on failure.
 *
 * 日本語
 * worktree 以外の経路（通常のセッション一覧や `SessionService` の構築など）向けのベストエフォート版。
 * 設定の `worktree.root` にタイプミスがあってもクラッシュしてはならない場面で使う。
 * 失敗時は `undefined` を返す。
 */
export function tryReadRuntimeWorktreeRoot(
  runtime: Pick<WorkspaceRuntime, 'workspaceCwd' | 'env' | 'trusted'>,
): ParsedWorktreeRoot | undefined {
  try {
    return readRuntimeWorktreeRoot(runtime);
  } catch {
    return undefined;
  }
}

/**
 * Route-facing reader: when the runtime carries no `effectiveEnv` (embedder
 * default or test fixture), treat it as an unconfigured default-root workspace
 * instead of failing the whole route. A genuinely corrupt `worktree.root`
 * setting still throws {@link InvalidWorktreeRootError} so routes map it to
 * HTTP 400 `invalid_worktree_root`.
 *
 * 日本語
 * ルート（HTTP ハンドラー）向けの読み取り関数: ランタイムが `effectiveEnv` を持たない場合
 * （埋め込み利用時の既定やテストのフィクスチャ）は、ルート全体を失敗させず、未設定 = 既定ルートの
 * ワークスペースとして扱う。本当に壊れた `worktree.root` 設定は従来どおり
 * {@link InvalidWorktreeRootError} を投げるので、ルートはそれを HTTP 400 `invalid_worktree_root` に変換する。
 */
export function readRuntimeWorktreeRootForRoute(
  runtime: Pick<WorkspaceRuntime, 'workspaceCwd' | 'trusted'> & {
    env?: WorkspaceRuntime['env'];
  },
): ParsedWorktreeRoot {
  if (!runtime.env?.effectiveEnv) {
    return parseWorktreeRoot(undefined);
  }
  return readRuntimeWorktreeRoot(runtime);
}

/**
 * Sentinel returned by {@link resolveRuntimeWorktreeRootSetting} and
 * {@link resolveWorkspaceWorktreeRootSetting} when `worktree.root` settings
 * are invalid or unreadable. Passing this into `preclassifyWorktreeCleanup` or
 * `GitWorktreeService` forces fail-closed rejection (never silently falls back
 * to `.qwen/worktrees`), while `SessionServiceOptions.worktreeRoot` (consumed
 * by `sessionBelongsToCurrentProject`) ignores invalid values without breaking
 * ordinary non-worktree listing.
 *
 * 日本語
 * `worktree.root` 設定が不正または読めないときに {@link resolveRuntimeWorktreeRootSetting} と
 * {@link resolveWorkspaceWorktreeRootSetting} が返す番兵値（sentinel）。これを
 * `preclassifyWorktreeCleanup` や `GitWorktreeService` に渡すとフェイルクローズで拒否される
 * （黙って `.qwen/worktrees` にフォールバックすることはない）。一方、`SessionServiceOptions.worktreeRoot`
 * （`sessionBelongsToCurrentProject` が使う）は不正値を無視するので、worktree 以外の通常の一覧表示は壊れない。
 */
// 【補足】先頭の NUL 文字（'\0'）は実在のパスに含まれ得ないため、正規のパス値と衝突しない番兵になる。
// 戻り値を string のまま保つことで、呼び出し側の型（string）を変えずに「不正」を伝えられる。
export const INVALID_WORKTREE_ROOT_SENTINEL = '\0invalid-worktree-root';

// 【補足】ランタイム版: 正規化済みの worktree.root 文字列を返し、失敗時は番兵値を返す（例外を投げない）。
export function resolveRuntimeWorktreeRootSetting(
  runtime: Pick<WorkspaceRuntime, 'workspaceCwd' | 'env' | 'trusted'>,
): string {
  try {
    return readRuntimeWorktreeRoot(runtime).normalized;
  } catch {
    return INVALID_WORKTREE_ROOT_SENTINEL;
  }
}

// 【補足】ワークスペース（cwd + 環境変数 + 信頼フラグ）版。ランタイムがまだ無い段階で使う。
export function resolveWorkspaceWorktreeRootSetting(
  workspaceCwd: string,
  options: {
    environment: Readonly<NodeJS.ProcessEnv>;
    workspaceTrusted: boolean;
  },
): string {
  try {
    return readWorkspaceWorktreeRoot(workspaceCwd, options).normalized;
  } catch {
    return INVALID_WORKTREE_ROOT_SENTINEL;
  }
}

/**
 * Resolves the managed worktrees directory under `baseDir` and verifies
 * containment against `baseDir` and its `.git` directory.
 *
 * 日本語
 * `baseDir` 配下の管理対象 worktree ディレクトリを解決し、それが `baseDir` とその `.git` ディレクトリに
 * 対して包含関係を満たすか検証する。
 */
// 【補足】包含チェックに失敗すると assertWorktreeRootContainmentSync が InvalidWorktreeRootError を投げる
// （シンボリックリンク経由でリポジトリ外や .git 内を指す設定を拒否するため）。
export function resolveContainedWorktreeRoot(
  baseDir: string,
  parsedRoot: ParsedWorktreeRoot,
  gitDir?: string,
): string {
  const worktreesDir = path.join(baseDir, ...parsedRoot.segments);
  assertWorktreeRootContainmentSync(
    baseDir,
    worktreesDir,
    parsedRoot,
    gitDir ?? path.join(baseDir, '.git'),
  );
  return worktreesDir;
}

/**
 * Checks whether an existing canonical `realTarget` path lies strictly inside
 * `<baseDir>/<parsedRoot>` for at least one allowed `baseDir`, while enforcing
 * symlink/junction containment on the managed root itself.
 *
 * 日本語
 * 既存の正規化済みパス `realTarget` が、許可された `baseDir` のうち少なくとも 1 つについて
 * `<baseDir>/<parsedRoot>` の真に内側にあるかを確認する。その際、管理ルート自体についても
 * シンボリックリンク/ジャンクション（Windows のディレクトリリンク）による包含違反がないことを強制する。
 */
// 【補足】realTarget は呼び出し側で fs.realpathSync 済みであることが前提。ルート側も realpath して比較する
// （worktree-ownership-op.ts の「同じ規則でパスを正規化する」という約束に合わせている）。
export function isWorktreePathInManagedRoots(
  realTarget: string,
  baseDirs: readonly string[],
  parsedRoot: ParsedWorktreeRoot,
): boolean {
  for (const baseDir of baseDirs) {
    const candidateRoot = path.join(baseDir, ...parsedRoot.segments);
    try {
      assertWorktreeRootContainmentSync(
        baseDir,
        candidateRoot,
        parsedRoot,
        path.join(baseDir, '.git'),
      );
      const realRoot = fs.realpathSync(candidateRoot);
      if (isStrictlyWithinDir(realTarget, realRoot)) {
        return true;
      }
    } catch {
      // Missing root or unsafe symlink/junction containment — do not admit.
      // ルートが存在しない、またはシンボリックリンク/ジャンクションの包含が安全でない — 受け入れない。
    }
  }
  return false;
}

/**
 * Verifies that at least one base directory's managed root passes containment.
 * Throws {@link InvalidWorktreeRootError} when every base directory fails
 * containment with an {@link InvalidWorktreeRootError} (e.g. symlinked custom
 * root), so routes like `worktree-reset` report 400 `invalid_worktree_root`
 * instead of misblaming the sidecar with 409.
 *
 * 日本語
 * 少なくとも 1 つのベースディレクトリの管理ルートが包含チェックに合格することを検証する。
 * すべてのベースディレクトリが {@link InvalidWorktreeRootError} で包含チェックに失敗した場合
 * （例: シンボリックリンクにされたカスタムルート）は {@link InvalidWorktreeRootError} を投げる。
 * これにより `worktree-reset` のようなルートは、サイドカーのせいだと誤って 409 を返すのではなく、
 * 400 `invalid_worktree_root` を報告できる。
 */
// 【補足】1 つでも安全なら何もしない。InvalidWorktreeRootError 以外の例外は握りつぶし、最初の
// InvalidWorktreeRootError だけを代表として再送出する。
export function assertAnyManagedRootContained(
  baseDirs: readonly string[],
  parsedRoot: ParsedWorktreeRoot,
): void {
  let firstError: InvalidWorktreeRootError | undefined;
  let anySafe = false;
  for (const baseDir of baseDirs) {
    const candidateRoot = path.join(baseDir, ...parsedRoot.segments);
    try {
      assertWorktreeRootContainmentSync(
        baseDir,
        candidateRoot,
        parsedRoot,
        path.join(baseDir, '.git'),
      );
      anySafe = true;
    } catch (error) {
      if (error instanceof InvalidWorktreeRootError && !firstError) {
        firstError = error;
      }
    }
  }
  if (!anySafe && firstError) {
    throw firstError;
  }
}
