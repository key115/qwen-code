/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Startup-time worktree setup for the `--worktree` CLI flag (Phase D-1).
 *
 * Runs after argv parsing and before `loadCliConfig()` / `Config` construction
 * so the resulting `process.cwd()` change feeds directly into the Config's
 * `targetDir`. Three entry forms are supported (see {@link setupStartupWorktree}):
 *
 * - Empty string (bare `--worktree`) → auto-generated `{adj}-{noun}-{6hex}` slug
 * - Plain slug (`--worktree my-feature`) → that exact slug
 * - PR reference (`--worktree=#123`, `--worktree https://github.com/o/r/pull/123`)
 *   → slug `pr-<N>`, fetched via `git fetch origin pull/<N>/head` and based
 *   off `FETCH_HEAD` (Phase D-3).
 *
 * Sidecar writing and `--resume` override accounting are NOT handled here —
 * those need a constructed `Config` and live in {@link persistStartupWorktreeSidecar}.
 *
 * 日本語
 * CLI の `--worktree` で起動時にワークツリーを用意する（フェーズ D-1）。
 * 引数解析の後、`loadCliConfig()` と `Config` の作成前に実行する。切り替えた `process.cwd()` を Config の `targetDir` に反映させるためである。入力には次の 3 形式がある（{@link setupStartupWorktree} を参照）。
 * - 空文字列（引数なしの `--worktree`）では `{adj}-{noun}-{6hex}` の識別名を生成する。
 * - 通常の識別名（`--worktree my-feature`）は指定どおりに使う。
 * - PR 参照（`--worktree=#123`、`--worktree https://github.com/o/r/pull/123`）では識別名を `pr-<N>` とし、`git fetch origin pull/<N>/head` で取得した `FETCH_HEAD` を基点にする（フェーズ D-3）。
 * サイドカーファイルの書き込みや `--resume` の紐付けを上書きした際の処理には、作成済みの `Config` が必要である。{@link persistStartupWorktreeSidecar} が担当する。
 */

import * as path from 'node:path';
import {
  createWorktreeSessionMarker,
  ensureWorktreeSessionMarkerExcluded,
  GitWorktreeService,
  readWorktreeSessionMarker,
  replaceWorktreeSessionMarker,
  worktreeBranchForSlug,
  WorktreeMarkerCommittedError,
  WorktreeSessionMarkerOwnerChangedError,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  clearWorktreeSessionDurable,
  getSessionRuntimeLiveness,
  readWorktreeSession,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { stripAnsiAndControl } from '@qwen-code/qwen-code-core/utils/textUtils.js';
import {
  DEFAULT_WORKTREE_ROOT,
  isPathInsideWorktreeRoot,
  parseWorktreeRoot,
} from '@qwen-code/qwen-code-core/utils/worktree-root.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { WorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';

const debugLogger = createDebugLogger('WORKTREE_STARTUP');

export class WorktreeOwnershipConflictError extends Error {
  constructor(
    readonly ownerSessionId: string,
    reason: 'active' | 'unverifiable' = 'active',
  ) {
    // ownerSessionId is raw `.qwen-session` marker content — the lenient
    // reader only trims — so it can carry terminal escapes/control chars
    // into a message that reaches stderr via handleCriticalError. Sanitize
    // the interpolation only; the field keeps the raw value for the
    // ownership comparisons and marker compare-and-swap.
    //
    // 日本語
    // ownerSessionId には `.qwen-session` マーカーの内容を未加工で格納する。
    // 読み取り側では空白を取り除くだけなので、制御文字が含まれることがある。
    // エラーは handleCriticalError を通って stderr に届くため、
    // メッセージに差し込む値だけを無害化する。フィールド自体には、
    // 所有者の比較やマーカーを比較して更新する処理のために元の値を残す。
    const safeOwner = stripAnsiAndControl(
      ownerSessionId.replace(/[\p{Cf}\s]+/gu, ' '),
    );
    super(
      reason === 'active'
        ? `Worktree is owned by active session ${safeOwner}`
        : `Worktree ownership cannot be verified for session ${safeOwner}`,
    );
    this.name = 'WorktreeOwnershipConflictError';
  }
}

/**
 * `git rev-parse --abbrev-ref HEAD` returns this literal when the
 * launch cwd has a detached HEAD checked out. Two related uses:
 *
 * 1. As an INPUT filter when normalizing `getCurrentBranch` output:
 *    we treat `'HEAD'` as "no real branch" and collapse to `undefined`
 *    so detached-state propagates uniformly through the slug/baseRef
 *    pipeline.
 * 2. As the FALLBACK metadata string written to the sidecar's
 *    `originalBranch` field when the launch state was detached
 *    (no branch name to record).
 *
 * 日本語
 * 起動時の cwd が detached HEAD の場合、`git rev-parse --abbrev-ref HEAD` はこの文字列を返す。用途は二つ。
 * 1. `getCurrentBranch` の出力を正規化する際、`'HEAD'` は実際のブランチ名ではないため `undefined` に変換する。識別名や基点の決定に detached の状態を一貫して伝えるためである。
 * 2. 起動時にブランチ名がなければ、サイドカーファイルの `originalBranch` にこの値を代わりに記録する。
 */
const DETACHED_HEAD = 'HEAD';

/**
 * Resolved metadata for a startup worktree. Returned to the caller so the
 * sidecar write (which needs `Config`) can happen after `loadCliConfig`.
 *
 * 日本語
 * 起動時のワークツリーに関する確定済みのメタデータ。
 * `loadCliConfig` の後で Config を使ってサイドカーファイルを書けるよう、呼び出し元に返す。
 */
export interface StartupWorktreeContext {
  /** Resolved absolute worktree path (where `process.cwd()` now points). （解決済みのワークツリーの絶対パス。`process.cwd()` はこのパスに変わっている。） */
  worktreePath: string;
  /** Slug, e.g. `my-feature` or `pr-123`. （ワークツリーの識別名。例は `my-feature` や `pr-123`。） */
  slug: string;
  /** Branch name, e.g. `worktree-my-feature` or `worktree-pr-123`. （ブランチ名。例は `worktree-my-feature` や `worktree-pr-123`。） */
  branch: string;
  /** Repo top level captured before chdir. （chdir の前に取得したリポジトリのルート。） */
  repoRoot: string;
  /** Branch that was checked out at worktree-creation time. （ワークツリーを作成した時点でチェックアウトしていたブランチ。） */
  originalBranch: string;
  /** HEAD SHA captured at worktree-creation time (for WorktreeExitDialog). （作成時点の HEAD の SHA。WorktreeExitDialog で使う。） */
  originalHeadCommit: string;
  /** True iff the input was a PR reference. （入力が PR 参照の場合に限り true。） */
  isPullRequest: boolean;
  /**
   * True when the worktree directory already existed at startup and we
   * re-attached to it. PR fetch is skipped
   * on re-attach since the ref was materialized previously, and
   * commit-count semantics in `WorktreeExitDialog` will track only this
   * session's new commits.
   *
   * 日本語
   * 起動時点でワークツリーが存在し、再接続した場合は true。
   * 参照は過去に取得済みなので、再接続では PR を取得し直さない。
   * `WorktreeExitDialog` は、今回のセッションで作ったコミットだけを数える。
   */
  wasReattached: boolean;
}

export type SetupStartupWorktreeResult =
  | { ok: true; context: StartupWorktreeContext }
  | { ok: false; error: string };

/**
 * Resolves slug, creates the worktree, switches `process.cwd()`, and returns
 * the metadata needed for the post-`loadCliConfig` sidecar write.
 *
 * Returns `null` when `rawInput === undefined` (no `--worktree` flag passed
 * at all). Returns `{ ok: false, error }` for validation / git failures so
 * the caller can print to stderr and exit with a controlled non-zero status.
 *
 * The caller is responsible for chdir-ing back if a later step fails — this
 * helper does not roll back the worktree directory on a downstream error,
 * matching `EnterWorktreeTool`'s "the worktree is yours now" semantics.
 *
 * 日本語
 * 識別名を決め、ワークツリーを作成して `process.cwd()` を切り替える。
 * `loadCliConfig` の後にサイドカーファイルを書くためのメタデータを返す。
 * `rawInput === undefined`、つまり `--worktree` 自体が指定されていない場合は `null` を返す。入力の検証や Git の操作に失敗した場合は `{ ok: false, error }` を返す。呼び出し元が stderr に理由を出し、ゼロ以外の終了コードで終われる。
 * 後続の手順が失敗した場合は、呼び出し元が chdir で元のディレクトリに戻す。`EnterWorktreeTool` と同様、作成後のワークツリーは利用者に引き渡すため、後続処理の失敗ではディレクトリを削除しない。
 */
export interface SetupStartupWorktreeOptions {
  /**
   * Mirrors `worktree.symlinkDirectories` (Phase D-2). Forwarded to
   * `createUserWorktree` so the new worktree gets the same opt-in
   * symlinks as `enter_worktree` and agent isolation worktrees do.
   *
   * 日本語
   * `worktree.symlinkDirectories` の値（フェーズ D-2）。
   * `createUserWorktree` に渡し、`enter_worktree` やエージェントの隔離用ワークツリーと同じく、明示設定されたシンボリックリンクを作る。
   */
  symlinkDirectories?: readonly string[];
  /**
   * Mirrors `worktree.root` (P7). Repository-relative directory where
   * managed worktrees are created (default: `.qwen/worktrees`).
   *
   * 日本語
   * `worktree.root` の値（P7）。
   * 管理対象のワークツリーを作成するリポジトリ相対のディレクトリ。既定は `.qwen/worktrees`。
   */
  worktreeRoot?: string;
}

export async function setupStartupWorktree(
  rawInput: string | undefined,
  options?: SetupStartupWorktreeOptions,
): Promise<SetupStartupWorktreeResult | null> {
  if (rawInput === undefined) return null;

  let worktreeRoot: string;
  try {
    worktreeRoot = parseWorktreeRoot(options?.worktreeRoot).normalized;
  } catch (error) {
    return {
      ok: false,
      error: `--worktree: invalid worktree.root setting (${error instanceof Error ? error.message : String(error)}).`,
    };
  }

  // yargs delivers bare `--worktree` as an empty string (mirrors --resume).
  // We accept it and fall through to auto-slug below.
  //
  // 日本語
  // yargs は値を伴わない `--worktree` を空文字列で渡す。--resume と同じ規則。
  // 空文字列を受け入れ、下の処理で識別名を自動生成する。
  const trimmed = rawInput.trim();

  // Probe service rooted at the launch cwd so we can locate the repo top
  // level before the chdir; the chdir target lives under that top level.
  //
  // 日本語
  // 起動時の cwd を基準に検査する。chdir の前にリポジトリのルートを
  // 取得するためである。切り替え先はそのルートの配下にある。
  const launchCwd = process.cwd();
  const probe = new GitWorktreeService(launchCwd, { worktreeRoot });

  const gitCheck = await probe.checkGitAvailable();
  if (!gitCheck.available) {
    return {
      ok: false,
      error: `--worktree: ${gitCheck.error ?? 'git is not available on PATH.'}`,
    };
  }

  if (isPathInsideWorktreeRoot(launchCwd, DEFAULT_WORKTREE_ROOT)) {
    return {
      ok: false,
      error: `--worktree: cannot start a new worktree from inside another worktree (cwd: ${launchCwd}). Run from the main checkout.`,
    };
  }

  // `getRepoTopLevel()` returns null when cwd is not inside a git repo,
  // so a single subprocess covers both the is-a-repo gate and the
  // top-level resolution we need for the worktree path.
  //
  // 日本語
  // cwd が Git リポジトリに含まれなければ `getRepoTopLevel()` は null を返す。
  // 一つの子プロセスで、リポジトリ内かを確かめると同時に、
  // ワークツリーのパスを組み立てる基点を特定できる。
  const rawRepoRoot = await probe.getRepoTopLevel();
  if (rawRepoRoot === null) {
    return {
      ok: false,
      error: `--worktree: ${launchCwd} is not a git repository. Run \`git init\` first or relaunch from inside one.`,
    };
  }
  // git always emits POSIX-style paths (forward slashes) via
  // `--show-toplevel`. Normalize to the platform-native separator
  // before storing or comparing so the sidecar's `originalCwd` and
  // downstream `startsWith` checks don't mix `/` and `\` on Windows.
  //
  // 日本語
  // Git の `--show-toplevel` は常に POSIX 形式のスラッシュ区切りで返す。
  // 保存や比較に使う前に、プラットフォーム固有の区切り文字にそろえる。
  // サイドカーファイルの `originalCwd` と後段の `startsWith` の比較で、
  // Windows 上の `/` と `\` が混ざらないようにする。
  const repoRoot = path.resolve(rawRepoRoot);
  if (
    (await probe.isLinkedWorktree?.()) ||
    isPathInsideWorktreeRoot(launchCwd, worktreeRoot, repoRoot)
  ) {
    return {
      ok: false,
      error: `--worktree: cannot start a new worktree from inside another worktree (cwd: ${launchCwd}). Run from the main checkout.`,
    };
  }
  const service =
    repoRoot === launchCwd
      ? probe
      : new GitWorktreeService(repoRoot, { worktreeRoot });

  // Resolve slug. Branch on PR reference first so `#123` / URLs don't fall
  // through to slug validation (which would reject `#`). For PR refs we
  // DEFER the fetch until we've checked whether the worktree already
  // exists on disk — re-attach skips the fetch since the ref was
  // materialized on the first run.
  //
  // 日本語
  // 識別名を決める。`#123` や URL は先に PR 参照として処理し、
  // `#` を拒否する通常の識別名検証に渡さない。
  // PR の取得は、ワークツリーがディスクにあるか調べてから行う。
  // 再接続なら取得を省く。
  // 最初の起動で参照を取得済みだからである。
  const prNumber = GitWorktreeService.parsePRReference(trimmed);
  const isPullRequest = prNumber !== null;
  let slug: string;
  if (prNumber !== null) {
    slug = `pr-${prNumber}`;
  } else if (trimmed.length === 0) {
    slug = GitWorktreeService.generateAutoSlug();
  } else {
    // The reserved `pr-<N>` shape is tolerated HERE so an existing
    // PR-backed worktree can be re-attached by its literal slug (`qwen
    // --worktree pr-42` after `--worktree=#42` created it); the re-attach
    // probe below re-applies the reservation when no such worktree exists,
    // so a literal `pr-<N>` never creates one.
    //
    // 日本語
    // この段階では予約済みの `pr-<N>` も候補として認める。
    // 既存の PR 用ワークツリーにそのままの名前で再接続できるようにするためである。
    // たとえば `--worktree=#42` で作成し、後から `qwen --worktree pr-42` で再接続する。
    // 下の再接続処理で該当ワークツリーがなければ、予約済み形式として再度判定する。
    // このため、`pr-<N>` を直接指定して新規作成することはできない。
    const validation = GitWorktreeService.validateUserWorktreeSlug(trimmed, {
      allowPrBackedShape: true,
    });
    if (validation) {
      return { ok: false, error: `--worktree: ${validation}` };
    }
    slug = trimmed;
  }

  // Capture the launch-time branch and HEAD. These feed the WorktreeSession
  // sidecar's `originalBranch` / `originalHeadCommit` fields when we go
  // through the CREATE path; on re-attach the HEAD baseline is re-captured
  // from inside the worktree itself (see the re-attach branch below) so
  // `WorktreeExitDialog`'s `rev-list <originalHeadCommit>..HEAD` counts
  // only this session's new commits — not every commit the kept worktree
  // accumulated across prior sessions.
  //
  // The two probes are independent — run in parallel to shave one
  // subprocess off the critical path. Each is individually try-wrapped
  // so a failure in one (unborn HEAD, partial init) doesn't poison
  // the other. Detached-HEAD normalization via DETACHED_HEAD const.
  //
  // 日本語
  // 起動時のブランチと HEAD を取得する。新規作成では、WorktreeSession の
  // サイドカーファイルに `originalBranch` と `originalHeadCommit` として書く。
  // 再接続では、HEAD の基点を改めて
  // ワークツリー内から取得する（下の再接続の分岐を参照）。
  // そうすれば `WorktreeExitDialog` の `rev-list <originalHeadCommit>..HEAD` は
  // 今回作ったコミットだけを数える。
  // 以前のセッションが、保持されたワークツリーで作ったコミットは数えない。
  //
  // 二つの検査は互いに独立しているため、並列で実行する。
  // 待ち時間を子プロセス 1 回分短縮できる。例外処理も別々にする。
  // まだコミットがない場合や初期化途中など、一方が失敗しても
  // もう一方に影響しないようにする。detached HEAD は DETACHED_HEAD で正規化する。
  const [originalBranchRaw, originalHeadCommit] = await Promise.all([
    service.getCurrentBranch().catch(() => undefined),
    service.getCurrentCommitHash().catch(() => ''),
  ]);
  const originalBranch =
    originalBranchRaw && originalBranchRaw !== DETACHED_HEAD
      ? originalBranchRaw
      : undefined;

  // Re-attach to an existing worktree instead of erroring out. Common
  // case: user did `qwen --worktree foo` previously, exited with Keep,
  // and now runs `qwen --resume <sid> --worktree foo` to continue. The
  // directory + branch are already on disk; we just chdir into them.
  //
  // `getRegisteredWorktreeBranch` returns the worktree's HEAD commit
  // alongside the branch (single rev-parse). Using THAT as
  // `originalHeadCommit` instead of the launch-cwd capture is critical:
  // `WorktreeExitDialog` later runs `rev-list <head>..HEAD` inside the
  // worktree, so the launch-cwd HEAD would make it count every commit
  // accumulated in the worktree across all prior sessions as "new work
  // this session".
  //
  // 日本語
  // 既存のワークツリーがあればエラーにせず、再接続する。
  // 典型例は `qwen --worktree foo` を実行して「残す」を選んで終了し、
  // 後から `qwen --resume <sid> --worktree foo` で再開する場合。
  // ディレクトリもブランチもすでにあるので、chdir で移るだけでよい。
  //
  // `getRegisteredWorktreeBranch` はワークツリーの HEAD のコミットと
  // ブランチを、一度の rev-parse で返す。
  // `originalHeadCommit` には、起動時の cwd で得た値ではなく、このコミットを使う。
  // 後から `WorktreeExitDialog` がワークツリー内で `rev-list <head>..HEAD` を実行するためである。
  // 起動時の cwd の HEAD を使うと、
  // 以前のセッションが作ったコミットまで
  // 今回のセッションでの新しい作業として数えてしまう。
  const expectedWorktreePath = service.getUserWorktreePath(slug);
  const expectedBranch = worktreeBranchForSlug(slug);
  let registered: { branch: string; headCommit: string } | null = null;
  try {
    registered =
      await service.getRegisteredWorktreeBranch(expectedWorktreePath);
  } catch {
    registered = null;
  }
  if (registered === null && !isPullRequest) {
    // Nothing to re-attach: a user-typed `pr-<N>` would CREATE a worktree
    // in the reserved shape (binding the session to PR N it never touched)
    // — the exact case the reservation exists for. Point at the PR form.
    //
    // 日本語
    // 再接続先がない場合、ユーザーが入力した `pr-<N>` を採用すると、予約形式で新規作成される。
    // そのとき、扱っていない PR N にセッションが紐付いてしまう。
    // 予約の目的がこのケースを防ぐことなので、PR 参照の形式を案内する。
    const reserved = GitWorktreeService.validateUserWorktreeSlug(slug);
    if (reserved) {
      return {
        ok: false,
        error: `--worktree: ${reserved} Use \`--worktree=#${slug.slice('pr-'.length)}\` to create the worktree for that PR.`,
      };
    }
  }
  if (registered !== null) {
    // Startup worktrees are always created on `worktree-<slug>`; Web Shell
    // session re-attach goes through session-restore, not this flag. Any
    // other occupant — including a detached checkout ('' branch) — is
    // foreign and must be refused, not adopted.
    //
    // 日本語
    // 起動時に作るワークツリーのブランチ名は常に `worktree-<slug>`。
    // Web Shell から既存セッションに接続する場合は、このフラグではなくセッション復元を使う。
    // detached HEAD（ブランチは空文字列）のチェックアウトも含め、
    // 他のチェックアウトが同じパスを使っていれば再利用せず拒否する。
    if (registered.branch !== expectedBranch) {
      // SOMETHING ELSE is occupying the path on a different branch —
      // refuse to clobber it.
      //
      // 日本語
      // 別のブランチのチェックアウトがこのパスを使っている。
      // 上書きせず要求を拒否する。
      return {
        ok: false,
        error:
          `--worktree: ${expectedWorktreePath} is already a git worktree, but its branch ` +
          `is ${registered.branch || 'detached HEAD'} (expected ${expectedBranch}). Refusing to re-attach. ` +
          `Resolve the conflict manually (e.g. \`git worktree remove ${expectedWorktreePath}\`).`,
      };
    }
    const worktreePath = path.resolve(expectedWorktreePath);
    try {
      process.chdir(worktreePath);
    } catch (error) {
      return {
        ok: false,
        error: `--worktree: failed to chdir into ${worktreePath} (${error instanceof Error ? error.message : String(error)}).`,
      };
    }
    debugLogger.debug(
      `setupStartupWorktree: re-attached to existing worktree at ${worktreePath} (branch=${registered.branch})`,
    );
    return {
      ok: true,
      context: {
        worktreePath,
        slug,
        branch: registered.branch,
        repoRoot,
        originalBranch: originalBranch ?? DETACHED_HEAD,
        originalHeadCommit: registered.headCommit,
        isPullRequest,
        wasReattached: true,
      },
    };
  }

  // Phase D-3: fetch the PR ref BEFORE creating the worktree, so the
  // base ref (FETCH_HEAD) is available to `git worktree add`. Skipped
  // on re-attach above. Fail-close: any fetch error stops startup before
  // we create disk state.
  //
  // Lock FETCH_HEAD to an immutable SHA *immediately* after the fetch:
  //   - closes a TOCTOU window in which a concurrent `git fetch` from
  //     any other process sharing this repo would overwrite FETCH_HEAD
  //     before `git worktree add` reads it, branching the new worktree
  //     off an unrelated commit;
  //   - lets us pass that same SHA back as `originalHeadCommit`, so
  //     `WorktreeExitDialog`'s `rev-list <head>..HEAD` later inside the
  //     worktree counts only the user's own new commits — not the
  //     entire fetched PR's history.
  //
  // 日本語
  // フェーズ D-3。ワークツリー作成前に PR 参照を取得し、
  // `git worktree add` が基点の FETCH_HEAD を使えるようにする。
  // 上の再接続では省略する。取得に失敗した場合は起動を中止し、
  // ディスクに新しい状態を作らない。
  //
  // 取得直後に FETCH_HEAD を変更不能な SHA として確定する。
  // - 同じリポジトリを使う別プロセスが同時に `git fetch` を行うと、
  // FETCH_HEAD は上書きされ得る。
  // `git worktree add` が読む前に SHA を確定し、
  // 無関係なコミットを基点にしてしまう TOCTOU を防ぐ。
  // - 同じ SHA を `originalHeadCommit` として返せる。
  // 後から `WorktreeExitDialog` がワークツリー内で `rev-list <head>..HEAD` を実行するとき、
  // 利用者が作成したコミットだけを数え、
  // 取得した PR の履歴全体を含めない。
  let pullRequestHeadSha: string | null = null;
  if (prNumber !== null) {
    const fetchRes = await service.fetchPullRequestRef(prNumber);
    if (!fetchRes.success) {
      return { ok: false, error: `--worktree: ${fetchRes.error}` };
    }
    pullRequestHeadSha = await service.resolveRef('FETCH_HEAD');
    if (pullRequestHeadSha === null) {
      return {
        ok: false,
        error: `--worktree: fetched PR #${prNumber} but FETCH_HEAD did not resolve to a commit SHA. Refusing to proceed (the worktree would otherwise branch off an unknown commit).`,
      };
    }
  }

  // For PR worktrees the base ref is the SHA we just locked in (NOT the
  // literal `FETCH_HEAD`, which is mutable); for regular slugs we anchor
  // at the parent session's currently checked-out branch.
  //
  // 日本語
  // PR のワークツリーでは、直前に確定した SHA を基点にする。
  // 更新され得る `FETCH_HEAD` 自体は基点にしない。
  // 通常の識別名では、親セッションでチェックアウトしているブランチを基点とする。
  const baseRef = isPullRequest ? pullRequestHeadSha! : originalBranch;
  const result = await service.createUserWorktree(slug, baseRef, {
    symlinkDirectories: options?.symlinkDirectories,
    prBacked: isPullRequest,
  });
  if (!result.success || !result.worktree) {
    return {
      ok: false,
      error: `--worktree: ${result.error ?? 'failed to create worktree.'}`,
    };
  }

  // Switch the process working directory so loadCliConfig() picks up the
  // worktree as targetDir, and subsequent shell / file operations land
  // inside it. Mirror the convention used elsewhere in the codebase by
  // working with the resolved absolute path.
  //
  // 日本語
  // プロセスの作業ディレクトリをワークツリーに切り替える。
  // loadCliConfig() がそこを targetDir として読み取り、
  // 以後のシェル操作とファイル操作の対象にもなる。
  // コードベースの他の箇所と同様に、解決済みの絶対パスを使う。
  const worktreePath = path.resolve(result.worktree.path);
  try {
    process.chdir(worktreePath);
  } catch (error) {
    return {
      ok: false,
      error: `--worktree: created worktree at ${worktreePath} but failed to chdir into it (${error instanceof Error ? error.message : String(error)}). Run \`cd ${worktreePath}\` manually.`,
    };
  }

  return {
    ok: true,
    context: {
      worktreePath,
      slug,
      branch: result.worktree.branch,
      repoRoot,
      originalBranch: originalBranch ?? DETACHED_HEAD,
      // For PR worktrees, the worktree's HEAD starts at the fetched PR
      // tip — not at the parent repo's HEAD. Use the SHA we locked in
      // post-fetch so the exit-dialog rev-list counts only the user's
      // new commits, not the entire PR history.
      //
      // 日本語
      // PR 用ワークツリーの HEAD は、取得した PR の先端から始まる。
      // 親リポジトリの HEAD ではなく、取得直後に確定した SHA を使う。
      // 終了ダイアログの rev-list で利用者が作ったコミットだけを数え、
      // PR の全履歴を含めないためである。
      originalHeadCommit: isPullRequest
        ? pullRequestHeadSha!
        : originalHeadCommit,
      isPullRequest,
      wasReattached: false,
    },
  };
}

/**
 * Result of the post-`loadCliConfig` sidecar persist step. Callers use the
 * boolean fields to decide whether to surface an INFO line in TUI / a
 * `<system-reminder>` in headless / a `pendingWorktreeNotice` in ACP.
 *
 * 日本語
 * `loadCliConfig` の後でサイドカーファイルへ保存した結果。
 * 呼び出し元は真偽値を使って通知を出すか決める。TUI では INFO、ヘッドレスでは `<system-reminder>`、ACP では `pendingWorktreeNotice` を使う。
 */
export interface PersistStartupWorktreeResult {
  /** True when a pre-existing sidecar was found and overridden. （既存のサイドカーファイルを見つけ、上書きした場合は true。） */
  overrodeResumedWorktree: boolean;
  /**
   * Slug of the worktree that was overridden, when {@link overrodeResumedWorktree}
   * is true. Used in the INFO message so users can re-attach to it if they
   * launched with `--worktree` by mistake.
   *
   * 日本語
   * {@link overrodeResumedWorktree} が true の場合に、上書きされたワークツリーの識別名を返す。
   * 誤って `--worktree` を付けて起動した利用者が、元のワークツリーに再接続できるよう、INFO メッセージに含める。
   */
  overriddenSlug?: string;
  /** Path to the sidecar file just written. （書き込んだばかりのサイドカーファイルのパス。） */
  sidecarPath: string;
}

/**
 * Writes the `WorktreeSession` sidecar that Phase C's `--resume` restore
 * machinery consumes, and tags the worktree directory with the current
 * session ID so cross-session `exit_worktree action="remove"` is refused.
 *
 * Handles the `--worktree` × `--resume` precedence: when a sidecar already
 * exists (the user resumed a session that previously had a different
 * worktree), the new context wins and the previous slug is reported back
 * so callers can show an INFO line.
 *
 * 日本語
 * フェーズ C の `--resume` で復元に使う `WorktreeSession` のサイドカーファイルを書き込む。
 * ワークツリーのディレクトリに現在のセッション ID を記録し、別セッションからの `exit_worktree action="remove"` を拒否できるようにする。
 * `--worktree` と `--resume` を併用するときの優先順位も決める。すでにサイドカーファイルがある場合（別のワークツリーを使っていたセッションを再開した場合）は、新しいワークツリーを優先する。以前の識別名も返し、呼び出し元が INFO を表示できるようにする。
 */
export async function persistStartupWorktreeSidecar(
  config: Config,
  context: StartupWorktreeContext,
): Promise<PersistStartupWorktreeResult> {
  const sessionId = config.getSessionId();
  const sidecarPath = config
    .getSessionService()
    .getWorktreeSessionPath(sessionId);

  // Read whatever sidecar exists before we clobber it, so we can detect
  // and report an override. A read failure (corrupt JSON, permission)
  // collapses to "no previous worktree" — the new sidecar still wins.
  // Log the failure with the sidecar path so an operator can recover the
  // previous slug from a backup if they care; silent loss would make
  // "where did my previous worktree binding go?" undebuggable.
  //
  // 日本語
  // 上書きする前に既存のサイドカーファイルを読み取る。
  // これにより、紐付けを上書きした場合に通知できる。JSON の破損や権限で読めなければ、
  // 以前のワークツリーは不明として扱い、新しいファイルを使う。
  // 読み取りに失敗したら、運用者がバックアップから前の識別名を
  // 確認できるように、対象のファイルパスと一緒にログに残す。
  // 記録がなければ、以前の紐付けがどこへ行ったのか調べられない。
  let overrodeResumedWorktree = false;
  let overriddenSlug: string | undefined;
  let previous: WorktreeSession | null = null;
  try {
    previous = await readWorktreeSession(sidecarPath);
  } catch (error) {
    debugLogger.warn(
      `persistStartupWorktreeSidecar: failed to read existing sidecar at ${sidecarPath} — treating as "no previous worktree" and proceeding: ${error}`,
    );
    previous = null;
  }
  if (previous && previous.slug !== context.slug) {
    overrodeResumedWorktree = true;
    overriddenSlug = previous.slug;
  }

  let observedOwner: string | null = null;
  try {
    if (!context.wasReattached) {
      await createWorktreeSessionMarker(context.worktreePath, sessionId);
    } else {
      observedOwner = await readWorktreeSessionMarker(context.worktreePath);
      if (observedOwner === null) {
        await createWorktreeSessionMarker(context.worktreePath, sessionId);
      } else if (observedOwner === sessionId) {
        await ensureWorktreeSessionMarkerExcluded(context.worktreePath);
      } else {
        const ownerLiveness = await getSessionRuntimeLiveness(observedOwner, [
          context.repoRoot,
          context.worktreePath,
        ]).catch((error) => {
          debugLogger.warn(
            `persistStartupWorktreeSidecar: failed to check owner runtime ${observedOwner}: ${error}`,
          );
          return 'unknown' as const;
        });
        if (ownerLiveness === 'active') {
          throw new WorktreeOwnershipConflictError(observedOwner);
        }
        if (ownerLiveness === 'unknown') {
          debugLogger.warn(
            `persistStartupWorktreeSidecar: cannot verify marker owner ${observedOwner} at ` +
              `${path.join(context.worktreePath, '.qwen-session')}; preserving ownership`,
          );
          // No new binding is written on this path, so a pre-existing
          // sidecar naming a DIFFERENT worktree would survive and direct a
          // later --resume at a worktree this session is not running in.
          //
          // 日本語
          // この経路では新しい紐付けを書き込まない。
          // 別のワークツリーを示す既存のサイドカーファイルが残っていると、
          // 後から --resume したとき、現在のセッションが動いていない場所へ接続してしまう。
          if (previous && previous.slug !== context.slug) {
            await clearWorktreeSessionDurable(sidecarPath).catch((error) =>
              debugLogger.warn(
                `persistStartupWorktreeSidecar: failed to clear the stale sidecar at ${sidecarPath}: ${error}`,
              ),
            );
          }
          return { overrodeResumedWorktree: false, sidecarPath };
        } else {
          await replaceWorktreeSessionMarker(
            context.worktreePath,
            observedOwner,
            sessionId,
          );
        }
      }
    }
  } catch (error) {
    if (error instanceof WorktreeOwnershipConflictError) throw error;
    if (error instanceof WorktreeSessionMarkerOwnerChangedError) {
      throw new WorktreeOwnershipConflictError(observedOwner ?? '(unknown)');
    }
    if (error instanceof WorktreeMarkerCommittedError) {
      if (
        error.committedOwner !== sessionId ||
        (await readWorktreeSessionMarker(context.worktreePath)) !== sessionId
      ) {
        throw error;
      }
    } else {
      let markerAlreadyOwned = false;
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        const currentOwner = await readWorktreeSessionMarker(
          context.worktreePath,
        );
        if (currentOwner !== null && currentOwner !== sessionId) {
          throw new WorktreeOwnershipConflictError(currentOwner);
        }
        markerAlreadyOwned = currentOwner === sessionId;
      }
      if (context.wasReattached && !markerAlreadyOwned) throw error;
      debugLogger.warn(
        `persistStartupWorktreeSidecar: marker update failed; persisting the sidecar without changing ownership: ${error}`,
      );
    }
  }

  await writeWorktreeSession(sidecarPath, {
    slug: context.slug,
    worktreePath: context.worktreePath,
    worktreeBranch: context.branch,
    originalCwd: context.repoRoot,
    originalBranch: context.originalBranch,
    originalHeadCommit: context.originalHeadCommit,
  });

  // The previous worktree directory (if any) is intentionally left on
  // disk — the user retains the ability to re-attach by launching again
  // with `--worktree <previous-slug>`. We only swap the sidecar's slug.
  //
  // 日本語
  // 以前のワークツリーがあれば、ディスク上に意図的に残す。
  // 利用者は `--worktree <previous-slug>` を付けて起動し直せば、
  // そこに再接続できる。ここで入れ替えるのはサイドカーファイルの識別名だけである。

  return { overrodeResumedWorktree, overriddenSlug, sidecarPath };
}

/**
 * Builds the one-shot context message that gets injected into the model on
 * the first user prompt (TUI: INFO history item + reminder prefix; headless:
 * `<system-reminder>` prefix + JSON event; ACP currently exits before
 * reaching this code path — see the `--worktree` × `--acp` mutex check
 * in `llm.tsx`).
 *
 * Mirrors `restoreWorktreeContext`'s contextMessage shape so resumed-with-
 * worktree and started-with-worktree sessions read identically to the model.
 *
 * Differentiates the verb based on whether the worktree was just created
 * or the CLI re-attached to a pre-existing one — same slug + branch but
 * meaningfully different user intent. The override addendum (when
 * `--worktree` clobbered a resumed session's prior worktree) is shown
 * regardless of created/reattached state.
 *
 * Parameter type is `Pick<StartupWorktreeContext, …>` rather than the full
 * context so test fixtures can construct minimal literals without
 * tracking every internal field. Adding fields to {@link
 * StartupWorktreeContext} should NOT force test-fixture churn here.
 *
 * 日本語
 * 最初のユーザープロンプトでモデルに一度だけ渡すコンテキストを組み立てる。
 * TUI では INFO の履歴項目とリマインダーの接頭辞、ヘッドレスでは `<system-reminder>` の接頭辞と JSON イベントを使う。ACP は現在この経路に入る前に終了する（`llm.tsx` で `--worktree` と `--acp` の併用を拒否する箇所を参照）。
 * `restoreWorktreeContext` の contextMessage と形式をそろえ、ワークツリー付きで起動した場合も再開した場合も、モデルには同じ構造で伝わるようにする。
 * 新しく作成した場合と、既存ワークツリーに再接続した場合で、文中の動詞を分ける。識別名とブランチが同じでも利用者の操作が異なるためである。`--worktree` が再開セッションの以前の作業先を上書きした旨は、どちらの場合も添える。
 * 引数型は完全なコンテキストではなく `Pick<StartupWorktreeContext, …>`。検証用の値に必要なフィールドだけを作れるため、{@link StartupWorktreeContext} にフィールドを足してもテスト用データの修正なしで済む。
 */
export function buildStartupWorktreeNotice(
  context: Pick<
    StartupWorktreeContext,
    'slug' | 'worktreePath' | 'branch' | 'wasReattached'
  >,
  override?: PersistStartupWorktreeResult,
): string {
  const verb = context.wasReattached
    ? 'Re-attached to worktree'
    : 'Active worktree';
  const base =
    `[Startup] ${verb}: "${context.slug}" at ${context.worktreePath} ` +
    `(branch: ${context.branch}). Continue using this path for all file operations.`;
  if (override?.overrodeResumedWorktree && override.overriddenSlug) {
    return (
      `${base}\n` +
      `Note: --worktree overrode the resumed session's previous worktree "${override.overriddenSlug}". ` +
      `That worktree directory was left intact; re-attach with \`qwen --worktree ${override.overriddenSlug}\` if needed.`
    );
  }
  return base;
}
