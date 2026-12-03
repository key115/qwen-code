/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * WorktreeService — comprehensive git worktree management for the CLI.
 *
 * Provides creation, cleanup, validation, fast-resume, domain-filtered copy,
 * post-creation setup, and stale-ephemeral cleanup.
 *
 * Worktrees are stored at `<projectRoot>/<CONFIG_DIR>/worktrees/<slug>/` with
 * branch `worktree-<slug>`. Nested slugs (`user/feature`) are flattened to
 * `user+feature` to avoid directory/file conflicts in git refs and the
 * filesystem.
 *
 * 日本語
 * WorktreeService — CLI 向けの包括的な git worktree 管理。
 *
 * 作成、後片付け、検証、高速再開（fast-resume）、対象を絞ったファイルコピー、作成後のセットアップ、
 * 古くなった一時 worktree の掃除を提供する。
 *
 * worktree は `<projectRoot>/<CONFIG_DIR>/worktrees/<slug>/` に置かれ、ブランチ名は `worktree-<slug>`。
 * 入れ子の slug（`user/feature`）は `user+feature` に平坦化し、Git の ref やファイルシステムで
 * ディレクトリとファイルが衝突するのを避ける。
 *
 * 【補足】このファイルの役割: git コマンド（`git worktree add/remove`、`git fetch` など）を子プロセスで実行して
 * worktree の実体を作ったり消したりする「低レベル層」。セッション単位の状態管理や所有権の判断は
 * worktreeSessionService.ts / worktree-owner-state.ts が担い、本ファイルの関数を呼び出す。
 * 主な利用元:
 * - services/worktreeSessionService.ts（EnterWorktree / ExitWorktree ツールの裏側）
 * - config/worktreeRuntime.ts（起動フラグ `--worktree` の処理）
 * - agents/run-agent.ts（サブエージェントを worktree で隔離して実行）
 * - tools/exitWorktree.ts、tools/enter-worktree.ts（ツール本体）
 * 大まかな構成: execFile ヘルパー → 定数・パス検証 → リポジトリ単位の直列化ロック → HEAD 読み取り →
 * .worktreeinclude コピー → 作成後セットアップ → 作成（getOrCreate）→ Hook 経由の作成/削除 →
 * 後片付け・変更数カウント → 古い一時 worktree の掃除 → 旧 API 互換の関数群。
 */

import { internalGitArgs } from '../utils/gitCommandPolicy.js';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import ignore from 'ignore';
import {
  BRAND_NAME,
  BRAND_TEMP_PATH_SLUG,
  BRAND_WORKTREE_BASE_FILE,
} from '../config/brand.js';
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  stat,
  symlink,
  utimes,
} from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { execFile as execFileCb } from 'node:child_process';
import { CONFIG_DIR } from '../utils/paths.js';
import { runLogger } from '../utils/runLogger.js';
import { FatalConfigError } from '../utils/errors.js';
import {
  createGitCommandEnv,
  readGitHead,
  resolveGitRepositoryLayout,
} from '../utils/gitUtils.js';
import { HookEventName } from '../hooks/types.js';
import type { AggregatedHookResult } from '../hooks/hookAggregator.js';
import { setCwd, setOriginalCwd } from '../utils/Shell.js';
import {
  isUnownedGitWorktree,
  isWorktreeOwnedBySession,
  readWorktreeOwnerState,
} from './worktree-owner-state.js';
import { withWorktreeReservation } from './worktree/creationReservation.js';
import type {
  WorktreeCallbacks,
  WorktreeChangeSummary,
  WorktreeCleanupRequest,
  WorktreeCleanupResult,
  WorktreeCreateOptions,
  WorktreeCreateResult,
  WorktreeInfo,
  WorktreeMaterialization,
  WorktreeRemoveHookResult,
  WorktreeRemoveHookStatus,
  WorktreeSettings,
} from './worktree/contracts.js';
import {
  getWorktreePath,
  parsePRReference,
  validateWorktreeSlug,
  worktreeBranchName,
  worktreePathFor,
  worktreesDir,
} from './worktree/naming.js';

// 【補足】`export type { ... } from` は型だけを再エクスポートする構文（実行時には消える）。
// 呼び出し側が contracts.ts や naming.ts を直接 import しなくても、このファイルから一通り取れるようにしている。
export type {
  WorktreeBaseRef,
  WorktreeCallbacks,
  WorktreeChangeSummary,
  WorktreeCleanupFailureReason,
  WorktreeCleanupRequest,
  WorktreeCleanupResult,
  WorktreeCreateOptions,
  WorktreeCreateResult,
  WorktreeCreationSettings,
  WorktreeInfo,
  WorktreeMaterialization,
  WorktreeRemoveHookResult,
  WorktreeRemoveHookStatus,
} from './worktree/contracts.js';
export {
  MAX_WORKTREE_SLUG_LENGTH,
  flattenSlug,
  getWorktreePath,
  parsePRReference,
  validateWorktreeSlug,
  worktreeBranchName,
  worktreesDir,
} from './worktree/naming.js';
export { normalizeWorktreeCreationSettings } from './worktree/settings.js';

// ---------------------------------------------------------------------------
// execFile helper
// execFile ヘルパー（子プロセスで git を実行する）
// ---------------------------------------------------------------------------

// 【補足】Node.js の child_process.execFile（コールバック形式）を Promise 化したラッパー。
// 失敗しても reject せず、終了コード（code）を含む結果オブジェクトで resolve する（呼び出し側が code で分岐する）。
// git コマンドの場合は次の 2 点を自動で付け加える:
// 1. internalGitArgs()（内部用の git 共通オプション）と `-C <cwd>`（作業ディレクトリ指定）を引数の先頭に付ける。
// 2. createGitCommandEnv() で git 用に調整した環境変数を使う。
// `const { cwd, ...options } = opts` は分割代入 + 残余プロパティで、cwd 以外を options にまとめる。
function execFile(
  cmd: string,
  args: string[],
  opts: {
    cwd: string;
    env?: Record<string, string | undefined>;
    maxBuffer?: number;
    timeout?: number;
    killSignal?: NodeJS.Signals;
  },
): Promise<{ stdout: string; stderr: string; code: number; killed?: boolean }> {
  return new Promise((resolve) => {
    const { cwd, ...options } = opts;
    const childArgs =
      cmd === 'git'
        ? [
            ...internalGitArgs(),
            ...(args[0] !== '-C' ? ['-C', cwd, ...args] : args),
          ]
        : args;
    const childOptions =
      cmd === 'git'
        ? {
            ...options,
            env: createGitCommandEnv(options.env ?? process.env),
          }
        : opts;
    execFileCb(cmd, childArgs, childOptions, (err, stdout, stderr) => {
      let code = 0;
      if (err) {
        // ExecException.code is the numeric exit code when the process ran.
        // ErrnoException.code is a string (e.g. 'ENOENT') when spawn fails.
        // Check type to handle both correctly.
        // 日本語
        // プロセスが実行された場合、ExecException.code は数値の終了コード。
        // 起動（spawn）自体に失敗した場合、ErrnoException.code は文字列（例: 'ENOENT' = コマンドが見つからない）。
        // 両方を正しく扱うため型を確認する（文字列の場合は終了コード 1 として扱う）。
        const rawCode = (err as { code?: string | number }).code;
        code = typeof rawCode === 'number' ? rawCode : 1;
      }
      resolve({
        stdout: stdout ?? '',
        stderr: stderr ?? '',
        code,
        ...(err?.killed ? { killed: true } : {}),
      });
    });
  });
}

/** Like execFile but never throws — returns exit code + output. */
// （訳）execFile と同様だが決して例外を投げない。終了コードと出力を返す。
// 【補足】execFile 自体もほぼ reject しないが、同期的な例外（引数不正など）まで含めて code: 1 に変換する安全網。
async function execFileNoThrow(
  cmd: string,
  args: string[],
  opts: {
    cwd: string;
    env?: Record<string, string | undefined>;
    stdin?: 'ignore';
    maxBuffer?: number;
    timeout?: number;
    killSignal?: NodeJS.Signals;
  },
): Promise<{ stdout: string; stderr: string; code: number; killed?: boolean }> {
  try {
    return await execFile(cmd, args, opts);
  } catch {
    return { stdout: '', stderr: '', code: 1 };
  }
}

// ---------------------------------------------------------------------------
// Constants
// 定数（このファイルで使う固定値）
// ---------------------------------------------------------------------------

/**
 * Ephemeral worktree slug patterns — agent, workflow, and bridge worktrees
 * that may leak on crash/kill. Only these are swept by stale cleanup.
 *
 * 日本語
 * 一時的（ephemeral）な worktree の slug パターン。エージェント・ワークフロー・ブリッジ用の worktree で、
 * クラッシュや kill で残骸として漏れる可能性があるもの。古い worktree の掃除（stale cleanup）の対象はこれらだけ。
 * 【補足】ユーザーが名前を付けて作った worktree を誤って消さないよう、自動生成名の形にだけマッチさせている。
 * 例: "agent-a1b2c3d" や "wf-12" はマッチ、"my-feature" はマッチしない。
 */
const EPHEMERAL_WORKTREE_PATTERNS = [
  /^agent-a[0-9a-f]{7}$/,
  /^agent-[a-zA-Z0-9._-]+-[0-9a-f]{7,16}$/,
  /^wf_[0-9a-f]{8}-[0-9a-f]{3}-\d+$/,
  /^wf-\d+$/,
  /^bridge-[A-Za-z0-9_]+(-[A-Za-z0-9_]+)*$/,
  /^job-[a-zA-Z0-9._-]{1,55}-[0-9a-f]{8}$/,
];

// Env vars to prevent git/SSH credential prompts (which hang the CLI).
// git/SSH の認証プロンプトを出させないための環境変数（プロンプトが出ると入力待ちで CLI が固まるため）。
const GIT_NO_PROMPT_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
};
// 【補足】タイムアウト等の定数:
// - BASE_FETCH: 起点ブランチを最新化する fetch の上限（5 秒。失敗してもローカルの ref で続行する）
// - REVIEW_FETCH: PR/MR の fetch の上限（2 分。PR 指定時は必須なので長め）
// - HEAD_FALLBACK: HEAD を git コマンドで読むフォールバックの上限
// - FETCH_FRESHNESS: 直近 24 時間以内に fetch 済みなら再 fetch を省略する基準
// - INCLUDE_MAX_BUFFER: .worktreeinclude 用の git ls-files 出力の最大サイズ（32 MiB）
const WORKTREE_BASE_FETCH_TIMEOUT_MS = 5000;
const WORKTREE_REVIEW_FETCH_TIMEOUT_MS = 120000;
const WORKTREE_HEAD_FALLBACK_TIMEOUT_MS = 2000;
const WORKTREE_FETCH_FRESHNESS_MS = 24 * 60 * 60 * 1000;
const WORKTREE_INCLUDE_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

/**
 * Reject anything that is not a plain repository-relative path.
 *
 * Absolute paths, empty segments, `.` and `..` are refused so a configured
 * value can never point outside the repository or the new worktree. A trailing
 * separator is accepted because writing a directory as `pkg-a/` is idiomatic in
 * both gitignore and sparse-checkout syntax.
 *
 * 日本語
 * 素直なリポジトリ相対パス以外はすべて拒否する。
 *
 * 絶対パス、空の区間、`.`、`..` は拒否するので、設定値がリポジトリや新しい worktree の外を指すことはない。
 * 末尾の区切り文字は許す。`pkg-a/` のようにディレクトリを書くのは gitignore でも sparse-checkout でも慣用的なため。
 * 【補足】戻り値が true のとき「危険（不正）」。
 */
function isUnsafeRelativePath(candidate: string): boolean {
  const withoutTrailingSeparator = stripTrailingSeparators(candidate);
  if (!withoutTrailingSeparator || path.isAbsolute(withoutTrailingSeparator)) {
    return true;
  }
  return withoutTrailingSeparator
    .split(/[\\/]+/)
    .some((segment) => segment === '' || segment === '.' || segment === '..');
}

// 【補足】末尾の "/" や "\"（Windows 区切り）を取り除く。
function stripTrailingSeparators(candidate: string): string {
  return candidate.replace(/[\\/]+$/, '');
}

/**
 * Validate configured sparse-checkout paths.
 *
 * Unlike `symlinkDirectories`, a bad entry here is fatal: silently checking out
 * the whole tree would quietly ignore the requested layout.
 *
 * 日本語
 * 設定された sparse-checkout のパスを検証する。
 *
 * `symlinkDirectories` と違い、ここでの不正な値は致命的エラー（例外）にする。黙ってツリー全体を
 * チェックアウトすると、要求されたレイアウトが知らぬ間に無視されてしまうため。
 */
function normalizeSparsePaths(sparsePaths: string[] | undefined): string[] {
  if (!sparsePaths || sparsePaths.length === 0) return [];

  const normalized: string[] = [];
  for (const candidate of sparsePaths) {
    const trimmed = stripTrailingSeparators(candidate.trim());
    if (isUnsafeRelativePath(trimmed)) {
      throw new Error(
        `Invalid worktree sparsePaths entry ${JSON.stringify(candidate)}: ` +
          'expected a repository-relative path without ".", "..", or empty segments.',
      );
    }
    // Normalize separators so Windows-style input still forms a valid pattern.
    // Windows 形式（\ 区切り）の入力でも有効なパターンになるよう、区切り文字を "/" に統一する。
    normalized.push(trimmed.split(/[\\/]+/).join('/'));
  }
  return normalized;
}

// ---------------------------------------------------------------------------
// Git worktree 操作会修改仓库级元数据。同一进程中，同一 commonDir 共用队列，
// 不同仓库保持并行。
// （訳）Git worktree 操作はリポジトリ単位のメタデータ（.git/worktrees や .git/config）を変更する。
// 同一プロセス内では、同じ commonDir（共有 .git ディレクトリ）を持つ操作が 1 つのキューを共有し、
// 異なるリポジトリ同士は並列に実行できる。
// ---------------------------------------------------------------------------

// 【補足】リポジトリごとの「最後尾の Promise」を保持するマップ。新しい操作はこの Promise の完了を待ってから
// 始まることで、Promise チェーンによる非同期の直列化キュー（ミューテックス）になる。
// プロセス内だけで有効で、別プロセスとの排他は creationReservation.ts のファイルロックが担う。
const repositoryWorktreeOperationTails = new Map<string, Promise<void>>();

/** 同一仓库的 Git worktree 元数据操作串行，不同仓库可以并行。 */
// （訳）同じリポジトリへの Git worktree メタデータ操作は直列化し、異なるリポジトリは並列で動かせる。
// 【補足】仕組み（Promise を使ったロック）:
// 1. 同じリポジトリの直前の操作の Promise（previous）を取り出す。
// 2. 自分用の未完了 Promise（current）を作り、「previous → current」をつないだ tail をマップに登録する。
//    後から来た操作はこの tail を待つことになる。
// 3. previous の完了を待つ（= 前の操作が終わるまでここで待機）。
// 4. 解放関数を返す。呼ぶと current が完了し、次の操作が動き出す。自分が最後尾ならマップから消す。
// 呼び出し側は try/finally で必ず解放関数を呼ぶ必要がある（呼ばないと後続が永遠に待つ）。
// `resolveCurrent!()` の `!` は非 null アサーション（Promise コンストラクタ内で代入済みだとコンパイラに伝える）。
async function acquireRepositoryWorktreeLock(
  repositoryRoot: string,
): Promise<() => void> {
  const layout = await resolveGitRepositoryLayout(repositoryRoot);
  const repositoryKey = path
    .resolve(layout?.commonDir ?? repositoryRoot)
    .normalize('NFC');
  const previous =
    repositoryWorktreeOperationTails.get(repositoryKey) ?? Promise.resolve();
  let resolveCurrent: () => void;
  const current = new Promise<void>((resolve) => {
    resolveCurrent = resolve;
  });
  const tail = previous.then(() => current);
  repositoryWorktreeOperationTails.set(repositoryKey, tail);
  await previous;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    resolveCurrent!();
    if (repositoryWorktreeOperationTails.get(repositoryKey) === tail) {
      repositoryWorktreeOperationTails.delete(repositoryKey);
    }
  };
}

// ---------------------------------------------------------------------------
// Fast-resume: read HEAD SHA from the .git pointer file
// 高速再開: .git ポインタファイルから HEAD の SHA を読む
// ---------------------------------------------------------------------------

/**
 * Read the HEAD commit SHA from a worktree's .git pointer file.
 * Returns null if the worktree doesn't exist or HEAD cannot be resolved.
 *
 * Linked worktree branch refs live in the repository's common Git directory,
 * not in the worktree-specific Git directory. Repository layout, loose refs
 * and packed refs are read directly. Repositories using another ref backend
 * fall back to a bounded `git -C` call; this path is part of an explicit
 * worktree operation and does not run during ordinary startup.
 *
 * 日本語
 * worktree の .git ポインタファイルから HEAD コミットの SHA を読む。
 * worktree が存在しない、または HEAD を解決できない場合は null を返す。
 *
 * リンクされた worktree のブランチ ref は、worktree 固有の Git ディレクトリではなく、リポジトリ共通の
 * Git ディレクトリにある。リポジトリのレイアウト、loose ref、packed ref は直接ファイルを読む。
 * 別の ref バックエンド（reftable など）を使うリポジトリは、時間制限付きの `git -C` 呼び出しにフォールバックする。
 * この経路は明示的な worktree 操作の一部であり、通常の起動時には実行されない。
 * 【補足】git コマンドを起動せずファイルを直接読むのは、起動コストを抑えて高速に再開するため。
 * 【補足】worktree の .git は「ディレクトリ」ではなく `gitdir: /repo/.git/worktrees/<name>` と書かれたファイル。
 */
export async function readWorktreeHeadSha(
  worktreePath: string,
): Promise<string | null> {
  return (await readWorktreeHeadState(worktreePath))?.commit ?? null;
}

/** 一次读取同时提供分支与 commit，已有 checkout 不能从目录名反推分支。 */
// （訳）1 回の読み取りでブランチとコミットの両方を返す。既存のチェックアウトでは、ディレクトリ名から
// ブランチ名を逆算できない（ユーザーが別ブランチに切り替えている可能性がある）ため。
// 【補足】手順: (1) .git の構造を解決し worktree でなければ null。(2) ファイルから直接 HEAD を読めればそれを返す。
// (3) 読めなければ `git rev-parse --verify HEAD` をタイムアウト付きで実行する。GIT_OPTIONAL_LOCKS=0 は
// 読み取り専用の git コマンドが index.lock 等を取らないようにする設定で、他の git 操作と競合しない。
async function readWorktreeHeadState(
  worktreePath: string,
): Promise<{ commit: string; branch?: string } | null> {
  const layout = await resolveGitRepositoryLayout(worktreePath);
  if (!layout?.isWorktree) return null;
  const head = await readGitHead(layout);
  if (head?.commit) return { commit: head.commit, branch: head.branch };

  const fallback = await execFileNoThrow(
    'git',
    ['rev-parse', '--verify', 'HEAD'],
    {
      cwd: worktreePath,
      env: {
        ...process.env,
        ...GIT_NO_PROMPT_ENV,
        GIT_OPTIONAL_LOCKS: '0',
      },
      timeout: WORKTREE_HEAD_FALLBACK_TIMEOUT_MS,
    },
  );
  if (fallback.code !== 0 || !fallback.stdout.trim()) return null;
  return {
    commit: fallback.stdout.trim(),
    branch: head ? head.branch : await readCurrentGitBranch(worktreePath),
  };
}

// ---------------------------------------------------------------------------
// .worktreeinclude file copying
// .worktreeinclude で指定したファイルのコピー
// ---------------------------------------------------------------------------

// 【補足】Node.js のファイル操作エラーの code（'ENOENT' = 存在しない、'ENOTDIR' = 途中がディレクトリでない 等）を判定する。
function isErrnoCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

// 【補足】candidate が root と同じか、その配下にあるかを判定する。path.relative の結果が ".." で始まる、
// または絶対パス（Windows で別ドライブ）なら外側。
function isInsidePath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

// 【補足】gitignore 形式のパターンが「任意のディレクトリの中」のファイルにマッチしうるかを判定する。
// true のときは、git が 1 行に畳んだ（collapse した）無視ディレクトリをすべて展開して中身を調べる必要がある。
// 例: "*.env"（"/" を含まず先頭固定でない）→ どの階層にもマッチしうる → true。
//     "**/secret.txt" や "*/config.json"（最初の "/" より前にワイルドカード）→ true。
//     "/config/local.json"（先頭固定で具体的なパス）→ false。否定パターン "!x" → false。
function patternMayMatchInsideAnyDirectory(pattern: string): boolean {
  if (pattern.startsWith('!')) return false;

  const withoutTrailingSlash = pattern.endsWith('/')
    ? pattern.slice(0, -1)
    : pattern;
  const anchored = withoutTrailingSlash.startsWith('/');
  const normalized = anchored
    ? withoutTrailingSlash.slice(1)
    : withoutTrailingSlash;
  const firstSlash = normalized.indexOf('/');
  if (firstSlash === -1) return !anchored;

  const firstGlob = normalized.search(/[*?[]/);
  return normalized.startsWith('**/') || (firstGlob >= 0 && firstGlob < firstSlash);
}

/**
 * Reject destinations whose nearest existing parent resolves outside the
 * worktree, or whose final path is itself a symlink.
 *
 * 日本語
 * コピー先パスのうち、存在する最も近い親ディレクトリを実体パスに解決すると worktree の外になるもの、
 * または最終パス自体がシンボリックリンクであるものを拒否する（true を返す）。
 * 【補足】セキュリティ対策。worktree 内にシンボリックリンクが仕込まれていると、ファイルコピーが
 * worktree 外（例: ~/.ssh）に書き込まれてしまう恐れがあるため。
 * 手順: 親ディレクトリを 1 つずつ遡って realpath → 存在する親が worktree 内か確認 → 最後に対象自体が
 * シンボリックリンクでないか lstat で確認。判断できないエラーは安全側（true = 危険）に倒す。
 */
async function destinationEscapesWorktree(
  destinationPath: string,
  canonicalWorktreeRoot: string,
): Promise<boolean> {
  let parentPath = path.dirname(destinationPath);

  for (;;) {
    try {
      const canonicalParent = await fs.realpath(parentPath);
      if (!isInsidePath(canonicalWorktreeRoot, canonicalParent)) return true;
      break;
    } catch (error) {
      // A non-directory ancestor cannot redirect the write outside the
      // worktree: the later mkdir/copy simply fails. Report it as safe so the
      // caller keeps its own diagnostic instead of blaming a symlink.
      // 日本語
      // ディレクトリでない祖先（ファイルなど）があっても、書き込みが worktree 外へ向かうことはない。
      // その後の mkdir/copy が単に失敗するだけ。ここでは「安全」と報告し、シンボリックリンクのせいにせず
      // 呼び出し側自身のエラー診断を残す。
      if (isErrnoCode(error, 'ENOTDIR')) return false;
      if (!isErrnoCode(error, 'ENOENT')) return true;

      try {
        // Existing paths which cannot be resolved are commonly broken or
        // cyclic symlinks. Treat them as unsafe.
        // 存在するのに解決できないパスは、壊れたシンボリックリンクや循環リンクであることが多い。危険として扱う。
        await fs.lstat(parentPath);
        return true;
      } catch (lstatError) {
        if (isErrnoCode(lstatError, 'ENOTDIR')) return false;
        if (!isErrnoCode(lstatError, 'ENOENT')) return true;
      }

      const nextParent = path.dirname(parentPath);
      if (nextParent === parentPath) return true;
      parentPath = nextParent;
    }
  }

  try {
    return (await fs.lstat(destinationPath)).isSymbolicLink();
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT') || isErrnoCode(error, 'ENOTDIR')) {
      return false;
    }
    return true;
  }
}

// 【補足】root から relativePath を 1 区間ずつたどり、途中にシンボリックリンクがあれば true を返す。
// 存在しない区間に達したら false（それ以上リンクはない）、判断不能なエラーは安全側に true。
async function pathContainsSymlink(
  root: string,
  relativePath: string,
): Promise<boolean> {
  let current = root;
  for (const segment of relativePath.split(/[\\/]+/).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      if ((await fs.lstat(current)).isSymbolicLink()) return true;
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return false;
      return true;
    }
  }
  return false;
}

/**
 * Copy gitignored files specified in `.worktreeinclude` from base repo to worktree.
 *
 * Only copies files that are BOTH matched by `.worktreeinclude` patterns
 * and gitignored. Uses `git ls-files --others --ignored --exclude-standard --directory`
 * to list gitignored entries efficiently.
 *
 * 日本語
 * `.worktreeinclude` で指定された gitignore 対象のファイルを、元リポジトリから worktree にコピーする。
 *
 * `.worktreeinclude` のパターンにマッチし、かつ gitignore されているファイルだけをコピーする。
 * gitignore 対象の一覧は `git ls-files --others --ignored --exclude-standard --directory` で効率的に取得する。
 * 【補足】なぜ必要か: git worktree add で作られるのはコミット済みのファイルだけなので、.env などの
 * gitignore 対象（ローカル設定・秘密情報）は新しい worktree に存在しない。それらを開発に必要なものに
 * 限って持ち込むための仕組み。
 * 処理の流れ:
 * 1. .worktreeinclude を読む（無ければ何もしない）。
 * 2. 無視ファイルを列挙。`--directory` により、丸ごと無視されたディレクトリは "dir/" の 1 行に畳まれる
 *    （node_modules の全ファイルを列挙しないため）。
 * 3. パターンが畳まれたディレクトリの中を指しうる場合だけ、そのディレクトリに絞って再列挙して展開する。
 * 4. 各ファイルをシンボリックリンク・脱出チェックをしてからコピーする（失敗は個別に無視）。
 * 戻り値はコピーしたファイルの相対パス一覧。performPostCreationSetup() から呼ばれる。
 */
export async function copyWorktreeIncludeFiles(
  repoRoot: string,
  worktreePath: string,
): Promise<string[]> {
  let includeContent: string;
  try {
    includeContent = await readFile(
      path.join(repoRoot, '.worktreeinclude'),
      'utf-8',
    );
  } catch {
    return [];
  }

  const patterns = includeContent
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  if (patterns.length === 0) {
    return [];
  }

  // 【補足】npm パッケージ `ignore` で gitignore 形式のマッチャーを作る。ここでは「無視するか」ではなく
  // 「.worktreeinclude に含まれるか」の判定に流用している（matcher.ignores(x) が true = コピー対象）。
  const matcher = ignore().add(includeContent);

  // List gitignored entries with --directory to collapse fully-ignored dirs
  // --directory 付きで gitignore 対象を列挙し、丸ごと無視されたディレクトリは 1 行に畳む。
  // 【補足】-z は区切りを NUL 文字にするオプション（ファイル名に改行や空白があっても安全に分割できる）。
  const gitignored = await execFileNoThrow(
    'git',
    [
      'ls-files',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
      '-z',
    ],
    { cwd: repoRoot, maxBuffer: WORKTREE_INCLUDE_MAX_BUFFER_BYTES },
  );
  if (gitignored.code !== 0) {
    runLogger.warn(
      `Skipping .worktreeinclude copy: failed to enumerate ignored files: ${gitignored.stderr.trim() || `git exited with ${gitignored.code}`}`,
    );
    return [];
  }
  if (gitignored.stdout.length === 0) {
    return [];
  }

  const entries = gitignored.stdout.split('\0').filter(Boolean);

  const collapsedDirs = entries.filter((e) => e.endsWith('/'));
  const files = new Set(
    entries.filter((entry) => !entry.endsWith('/') && matcher.ignores(entry)),
  );

  // Expand collapsed dirs where a pattern targets a path inside them
  // パターンが中のパスを指している、畳まれたディレクトリを展開する。
  // 【補足】展開対象とする条件: (a) どこにでもマッチしうるパターンがある、(b) パターンがそのディレクトリで始まる、
  // (c) ワイルドカード手前の固定部分とディレクトリが前方一致する、(d) ディレクトリ自体がパターンにマッチする。
  const expandAllCollapsedDirs = patterns.some(
    patternMayMatchInsideAnyDirectory,
  );
  const dirsToExpand = collapsedDirs.filter((dir) =>
    expandAllCollapsedDirs ||
    patterns.some((p) => {
      const normalized = p.startsWith('/') ? p.slice(1) : p;
      if (normalized.startsWith(dir)) return true;
      const globIdx = normalized.search(/[*?[]/);
      return globIdx > 0 && dir.startsWith(normalized.slice(0, globIdx));
    }) ||
    matcher.ignores(dir),
  );

  if (dirsToExpand.length > 0) {
    // Always scope the expansion to the collapsed directories. Everything else
    // was already listed by the first pass, so an unscoped enumeration would
    // walk the whole repository (e.g. every file under node_modules) for the
    // same result.
    // 日本語
    // 展開は必ず畳まれたディレクトリに範囲を絞る。それ以外は 1 回目の列挙で既に出ているので、
    // 範囲を絞らない列挙はリポジトリ全体（例: node_modules 配下の全ファイル）を走査して同じ結果を得るだけになる。
    const expanded = await execFileNoThrow(
      'git',
      [
        'ls-files',
        '--others',
        '--ignored',
        '--exclude-standard',
        '-z',
        '--',
        ...dirsToExpand,
      ],
      { cwd: repoRoot, maxBuffer: WORKTREE_INCLUDE_MAX_BUFFER_BYTES },
    );
    if (expanded.code !== 0) {
      runLogger.warn(
        `Could not expand ignored directories for .worktreeinclude, so files inside them were not copied: ${
          expanded.stderr.trim() || `git exited with ${expanded.code}`
        }`,
      );
    } else if (expanded.stdout.length > 0) {
      for (const file of expanded.stdout.split('\0').filter(Boolean)) {
        if (matcher.ignores(file)) {
          files.add(file);
        }
      }
    }
  }

  const copied: string[] = [];
  let canonicalWorktreeRoot: string;
  try {
    canonicalWorktreeRoot = await fs.realpath(worktreePath);
  } catch (error) {
    runLogger.warn(
      `Skipping .worktreeinclude copy: realpath(${worktreePath}) failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return copied;
  }

  for (const relativePath of files) {
    const srcPath = path.join(repoRoot, relativePath);
    const destPath = path.join(worktreePath, relativePath);
    try {
      if ((await fs.lstat(srcPath)).isSymbolicLink()) {
        runLogger.warn(`Skipping symlink in .worktreeinclude: ${relativePath}`);
        continue;
      }
      if (await destinationEscapesWorktree(destPath, canonicalWorktreeRoot)) {
        runLogger.warn(
          `Skipping .worktreeinclude entry: destination escapes worktree via symlink: ${relativePath}`,
        );
        continue;
      }
      await mkdir(path.dirname(destPath), { recursive: true });
      await copyFile(srcPath, destPath);
      copied.push(relativePath);
    } catch (e: unknown) {
      runLogger.debug(
        `Failed to copy ${relativePath} to worktree: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  if (copied.length > 0) {
    runLogger.debug(
      `Copied ${copied.length} files from .worktreeinclude: ${copied.join(', ')}`,
    );
  }

  return copied;
}

// ---------------------------------------------------------------------------
// Post-creation setup
// 作成後のセットアップ
// ---------------------------------------------------------------------------

/**
 * Post-creation setup for a newly created worktree.
 * - Copies .worktreeinclude files
 * - Symlinks directories (opt-in via settings)
 * - Configures git hooks path
 *
 * 日本語
 * 新規作成した worktree の作成後セットアップ。
 * - .worktreeinclude のファイルをコピーする
 * - ディレクトリをシンボリックリンクする（設定で有効化した場合のみ）
 * - git hooks のパスを設定する
 * 【補足】すべてベストエフォート（失敗してもログを出して続行し、worktree 作成自体は失敗させない）。
 * 新規作成時に、エージェント用 worktree 作成処理とセッション用 worktree 作成処理（本ファイル内）から呼ばれる。
 */
export async function performPostCreationSetup(
  repoRoot: string,
  worktreePath: string,
  options?: { symlinkDirectories?: string[] },
): Promise<void> {
  // 1. Copy .worktreeinclude files (best-effort)
  // 1. .worktreeinclude のファイルをコピーする（ベストエフォート）
  await copyWorktreeIncludeFiles(repoRoot, worktreePath);

  // 1b. Copy settings.local.json if present (project-scoped settings)
  // 1b. settings.local.json があればコピーする（プロジェクト単位の、通常は gitignore されるローカル設定）
  // 【補足】コピー元がシンボリックリンク、またはリポジトリ外に解決される場合、コピー先が worktree 外へ
  // 脱出する場合はスキップする。`Promise.all` で 3 つの realpath を並列に実行している。
  const settingsLocalPath = path.join(
    repoRoot,
    CONFIG_DIR,
    'settings.local.json',
  );
  try {
    const sourceStat = await fs.lstat(settingsLocalPath);
    if (sourceStat.isSymbolicLink()) {
      runLogger.warn(
        `Skipping symlinked ${CONFIG_DIR}/settings.local.json: ${settingsLocalPath}`,
      );
    } else if (sourceStat.isFile()) {
      const [canonicalRepoRoot, canonicalSettingsPath, canonicalWorktreeRoot] =
        await Promise.all([
          fs.realpath(repoRoot),
          fs.realpath(settingsLocalPath),
          fs.realpath(worktreePath),
        ]);
      if (!isInsidePath(canonicalRepoRoot, canonicalSettingsPath)) {
        runLogger.warn(
          `Skipping ${CONFIG_DIR}/settings.local.json copy: source resolves outside the repository`,
        );
      } else {
        const destinationPath = path.join(
          worktreePath,
          CONFIG_DIR,
          'settings.local.json',
        );
        if (
          await destinationEscapesWorktree(
            destinationPath,
            canonicalWorktreeRoot,
          )
        ) {
          runLogger.warn(
            `Skipping ${CONFIG_DIR}/settings.local.json copy: destination escapes worktree via symlink`,
          );
        } else {
          await mkdir(path.dirname(destinationPath), { recursive: true });
          await copyFile(settingsLocalPath, destinationPath);
          runLogger.debug(
            `Copied ${CONFIG_DIR}/settings.local.json to worktree`,
          );
        }
      }
    }
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
      runLogger.debug(
        `Failed to copy ${CONFIG_DIR}/settings.local.json to worktree: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  // 2. Symlink directories to avoid disk bloat (e.g., node_modules)
  // 2. ディスク容量の肥大化を避けるため、ディレクトリをシンボリックリンクする（例: node_modules）
  // 【補足】安全確認: (a) 相対パスとして妥当か、(b) コピー元が本物のディレクトリか（途中にリンクを含まないか）、
  // (c) 実体がリポジトリ内か、(d) リンクを作る場所が worktree 外へ脱出しないか。不正な値は警告してスキップする。
  // 既に存在する（EEXIST）・元が無い（ENOENT）場合は静かに無視する。
  const dirsToSymlink = options?.symlinkDirectories ?? [];
  for (const rawDir of dirsToSymlink) {
    const dir = stripTrailingSeparators(rawDir.trim());
    if (isUnsafeRelativePath(dir)) {
      runLogger.warn(`Skipping symlink for "${rawDir}": invalid relative path`);
      continue;
    }
    const sourcePath = path.join(repoRoot, dir);
    const destPath = path.join(worktreePath, dir);
    try {
      const [canonicalRepoRoot, canonicalWorktreeRoot, sourceStat] =
        await Promise.all([
          fs.realpath(repoRoot),
          fs.realpath(worktreePath),
          fs.lstat(sourcePath),
        ]);
      if (
        !sourceStat.isDirectory() ||
        sourceStat.isSymbolicLink() ||
        (await pathContainsSymlink(repoRoot, dir))
      ) {
        runLogger.warn(
          `Skipping symlink for "${dir}": source is not a real directory`,
        );
        continue;
      }
      const canonicalSource = await fs.realpath(sourcePath);
      if (!isInsidePath(canonicalRepoRoot, canonicalSource)) {
        runLogger.warn(
          `Skipping symlink for "${dir}": source resolves outside the repository`,
        );
        continue;
      }
      if (await destinationEscapesWorktree(destPath, canonicalWorktreeRoot)) {
        runLogger.warn(
          `Skipping symlink for "${dir}": destination escapes the worktree`,
        );
        continue;
      }
      // A nested entry such as `a/b` needs its parent to exist first. Under a
      // sparse checkout that parent is often outside the cone, so without this
      // the symlink fails with ENOENT and is swallowed below.
      // 日本語
      // `a/b` のような入れ子のエントリでは、先に親ディレクトリが存在している必要がある。sparse checkout では
      // その親が cone の外にあることが多く、これが無いとシンボリックリンク作成が ENOENT で失敗し、下の catch で握りつぶされてしまう。
      await mkdir(path.dirname(destPath), { recursive: true });
      await symlink(canonicalSource, destPath, 'dir');
      runLogger.debug(`Symlinked ${dir} from main repository to worktree`);
    } catch (e: unknown) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'EEXIST') {
        runLogger.debug(
          `Failed to symlink ${dir}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  }

  // 3. Configure git hooks path from the main repo (best-effort)
  // 3. メインリポジトリの git hooks のパスを設定する（ベストエフォート）
  // 【補足】.husky があればそれを、なければ .git/hooks を core.hooksPath に設定する（最初に見つかった方で終了）。
  // worktree でもメインと同じコミットフック（lint 等）が動くようにするため。
  for (const candidatePath of [
    path.join(repoRoot, '.husky'),
    path.join(repoRoot, '.git', 'hooks'),
  ]) {
    try {
      const s = await stat(candidatePath);
      if (s.isDirectory()) {
        const { code } = await execFileNoThrow(
          'git',
          ['config', 'core.hooksPath', candidatePath],
          { cwd: worktreePath },
        );
        if (code === 0) {
          runLogger.debug(
            `Configured worktree to use hooks from: ${candidatePath}`,
          );
        }
        break;
      }
    } catch {
      // Path doesn't exist
      // パスが存在しない
    }
  }
}

// ---------------------------------------------------------------------------
// Core worktree creation (getOrCreate pattern with fast-resume)
// worktree 作成の中核（既存なら高速再開、無ければ作成する getOrCreate パターン）
// ---------------------------------------------------------------------------

// 【補足】origin リモートのホスティング種別。PR/MR を fetch する ref 名がサービスごとに異なるため判定する。
type ReviewProvider = 'github' | 'gitlab' | 'other';

async function detectOriginReviewProvider(
  repoRoot: string,
): Promise<ReviewProvider> {
  const { code, stdout } = await execFileNoThrow(
    'git',
    ['remote', 'get-url', 'origin'],
    { cwd: repoRoot },
  );
  if (code !== 0) return 'other';

  const remoteUrl = stdout.trim().toLowerCase();
  if (remoteUrl.includes('gitlab')) return 'gitlab';
  if (remoteUrl.includes('github')) return 'github';
  return 'other';
}

// 【補足】PR/MR の先頭コミットを取得するためのリモート ref 名を返す。
// GitHub は `pull/<N>/head`、GitLab は `merge-requests/<N>/head`。判定できなければ両方を順に試す。
function reviewFetchRefs(prNumber: number, provider: ReviewProvider): string[] {
  const githubRef = `pull/${prNumber}/head`;
  const gitlabRef = `merge-requests/${prNumber}/head`;
  if (provider === 'github') return [githubRef];
  if (provider === 'gitlab') return [gitlabRef];
  return [githubRef, gitlabRef];
}

/** FETCH_HEAD 属于整个仓库；本次请求用独立引用固定结果，避免并发 fetch 串线。 */
// （訳）FETCH_HEAD はリポジトリ全体で 1 つしかない。このリクエスト専用の一時 ref に結果を固定し、
// 並行して走る fetch と結果が混線するのを避ける。
// 【補足】手順:
// 1. `refs/<ブランド>/worktree-fetch/<UUID>` という一意な一時 ref 名を作る。
// 2. `git fetch origin pull/N/head:<一時ref>` を候補の ref ごとに試し、成功したらコミット SHA を読み取って返す。
// 3. すべて失敗したら、最初の fetch のエラーメッセージを付けて例外を投げる。
// 4. finally で必ず一時 ref を削除する（削除失敗は警告のみ）。
async function fetchReviewHead(
  repoRoot: string,
  prNumber: number,
  fetchEnv: Record<string, string | undefined>,
): Promise<string> {
  const provider = await detectOriginReviewProvider(repoRoot);
  const temporaryRef = `refs/${BRAND_TEMP_PATH_SLUG}/worktree-fetch/${randomUUID()}`;
  try {
    let firstFetchError = '';
    for (const reviewRef of reviewFetchRefs(prNumber, provider)) {
      const result = await execFileNoThrow(
        'git',
        ['fetch', 'origin', `${reviewRef}:${temporaryRef}`],
        {
          cwd: repoRoot,
          stdin: 'ignore',
          env: fetchEnv,
          timeout: WORKTREE_REVIEW_FETCH_TIMEOUT_MS,
        },
      );
      if (!firstFetchError) firstFetchError = result.stderr;
      if (result.code !== 0) continue;

      const head = await execFileNoThrow(
        'git',
        ['rev-parse', '--verify', `${temporaryRef}^{commit}`],
        { cwd: repoRoot },
      );
      if (head.code !== 0 || !head.stdout.trim()) {
        throw new Error(
          `Failed to resolve the fetched commit for PR/MR #${prNumber}.`,
        );
      }
      return head.stdout.trim();
    }
    throw new Error(
      `Failed to fetch PR/MR #${prNumber}: ${firstFetchError.trim() || 'it may not exist, the fetch may have timed out, or the repository may not have a remote named "origin"'}`,
    );
  } finally {
    const cleanup = await execFileNoThrow(
      'git',
      ['update-ref', '-d', temporaryRef],
      {
        cwd: repoRoot,
      },
    );
    if (cleanup.code !== 0) {
      runLogger.warn(
        `Temporary worktree fetch ref retained at ${temporaryRef}: ${cleanup.stderr.trim()}`,
      );
    }
  }
}

// 【補足】FETCH_HEAD ファイルの更新時刻（ミリ秒）を返す。最後に fetch した時刻の目安で、
// WORKTREE_FETCH_FRESHNESS_MS（24 時間）以内なら再 fetch を省略する判断に使う。取得できなければ 0。
async function readFetchHeadMtime(repoRoot: string): Promise<number> {
  const gitPathResult = await execFileNoThrow(
    'git',
    ['rev-parse', '--git-path', 'FETCH_HEAD'],
    { cwd: repoRoot },
  );
  const gitPath = gitPathResult.stdout.trim();
  if (gitPathResult.code !== 0 || !gitPath) return 0;

  const fetchHeadPath = path.isAbsolute(gitPath)
    ? gitPath
    : path.resolve(repoRoot, gitPath);
  return stat(fetchHeadPath)
    .then((value) => value.mtimeMs)
    .catch(() => 0);
}

// 【補足】origin の既定ブランチ名を決める。
// 1. refs/remotes/origin/HEAD が指すブランチ（`git clone` 時に設定される）が実在すればそれ。
//    "-" で始まる名前はコマンドオプションと誤解されうるので除外する。
// 2. 無ければ origin/main → origin/master の順に存在確認する。
// 3. どれも無ければ "main" を返す。
async function resolveOriginDefaultBranch(repoRoot: string): Promise<string> {
  const symbolicHead = await execFileNoThrow(
    'git',
    ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
    { cwd: repoRoot },
  );
  const symbolicBranch = symbolicHead.stdout.trim().replace(/^origin\//, '');
  if (
    symbolicHead.code === 0 &&
    symbolicBranch &&
    !symbolicBranch.startsWith('-')
  ) {
    const symbolicRef = await execFileNoThrow(
      'git',
      [
        'show-ref',
        '--verify',
        '--quiet',
        `refs/remotes/origin/${symbolicBranch}`,
      ],
      { cwd: repoRoot },
    );
    if (symbolicRef.code === 0) return symbolicBranch;
  }

  for (const fallbackBranch of ['main', 'master']) {
    const fallbackRef = await execFileNoThrow(
      'git',
      [
        'show-ref',
        '--verify',
        '--quiet',
        `refs/remotes/origin/${fallbackBranch}`,
      ],
      { cwd: repoRoot },
    );
    if (fallbackRef.code === 0) return fallbackBranch;
  }

  return 'main';
}

const WORKTREE_BASE_FILE = BRAND_WORKTREE_BASE_FILE;

/** 创建起点属于 checkout；不能随会话关闭、keep 或 owner 交接重置。 */
// （訳）作成時の起点コミットはチェックアウトに属する情報。セッション終了、keep、owner の引き継ぎで
// リセットしてはならない。
// 【補足】worktree 固有の Git ディレクトリ（.git/worktrees/<name>/）に置いたブランド固有のファイル
// （BRAND_WORKTREE_BASE_FILE）から起点 SHA を読む。安全のため、通常ファイルで 65 バイト以下、かつ
// 40 桁（SHA-1）または 64 桁（SHA-256）の 16 進数でなければ undefined とする。
// 起点が分からないと「worktree で何が変わったか」を判定できないので、削除にはユーザーの明示的な破棄が必要になる。
export async function readWorktreeBaseCommit(
  worktreePath: string,
): Promise<string | undefined> {
  try {
    const layout = await resolveGitRepositoryLayout(worktreePath);
    if (!layout?.isWorktree) return undefined;
    const file = path.join(layout.gitDir, WORKTREE_BASE_FILE);
    const metadata = await fs.lstat(file);
    if (!metadata.isFile() || metadata.size > 65) return undefined;
    const base = (await fs.readFile(file, 'utf8')).trim();
    return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base) ? base : undefined;
  } catch (error) {
    if (!isErrnoCode(error, 'ENOENT'))
      runLogger.warn(
        'Cannot read worktree creation baseline; deletion requires explicit discard.',
        error,
      );
    return undefined;
  }
}

/**
 * Creates a new git worktree for the given slug, or resumes it if it already exists.
 * Named worktrees reuse the same path across invocations.
 *
 * 日本語
 * 指定 slug の git worktree を新規作成する。既に存在する場合は再開（resume）する。
 * 名前付き worktree は呼び出しをまたいで同じパスを再利用する。
 * 【補足】リポジトリ単位のプロセス内ロック（acquireRepositoryWorktreeLock）を取ってから本体
 * getOrCreateWorktreeUnlocked() を実行し、finally で必ず解放する。
 */
export async function getOrCreateWorktree(
  repoRoot: string,
  slug: string,
  options?: WorktreeCreateOptions,
): Promise<WorktreeCreateResult> {
  const releaseLock = await acquireRepositoryWorktreeLock(repoRoot);
  try {
    return await getOrCreateWorktreeUnlocked(repoRoot, slug, options);
  } finally {
    releaseLock();
  }
}

// 【補足】getOrCreateWorktree の本体（ロックは呼び出し側が保持している前提）。処理の流れ:
// 1. slug からパスとブランチ名を決め、sparsePaths を検証する（ネットワーク処理より前に失敗させる）。
// 2. 既に worktree があれば高速再開（必要なら sparse-checkout の未完了分を補完）して existed: true で返す。
// 3. 起点コミットを決める:
//    - baseRef が 'head'（PR 指定なし）→ fromCwd（無ければ repoRoot）の HEAD
//    - PR 番号指定 → fetchReviewHead() で PR の先頭コミットを取得
//    - それ以外（'fresh'）→ origin の既定ブランチ。ローカルにあれば使い、24 時間以上 fetch していなければ
//      5 秒制限で最新化を試みる。ローカルに無ければ fetch し、失敗したら HEAD で代用する。
// 4. 既存の同名ブランチが別コミットを指していたら、作業を消さないよう作成を拒否する。
// 5. `git worktree add -B <branch> <path> <baseSha>` で作成（sparse 指定時は --no-checkout）。
// 6. sparse 指定時は cone を設定してからチェックアウトする。
// 7. 起点 SHA を worktree 固有の Git ディレクトリに保存する（後で変更有無を判定する基準）。
async function getOrCreateWorktreeUnlocked(
  repoRoot: string,
  slug: string,
  options?: WorktreeCreateOptions,
): Promise<WorktreeCreateResult> {
  const worktreePath = worktreePathFor(repoRoot, slug);
  const worktreeBranch = worktreeBranchName(slug);

  // Validate configured paths before any network or Git work: a bad value
  // should not cost the user a PR fetch first.
  // ネットワークや Git の処理より前に設定パスを検証する。不正な値のせいで、先に PR の fetch を待たせてはいけない。
  const sparsePaths = normalizeSparsePaths(options?.sparsePaths);

  // Fast resume: if the worktree already exists, skip fetch and creation.
  // 高速再開: worktree が既にあれば fetch と作成を省略する。
  const existingHead = await readWorktreeHeadState(worktreePath);
  if (existingHead) {
    runLogger.debug(`Resuming existing worktree at: ${worktreePath}`);
    // A process may have stopped after `git worktree add --no-checkout` but
    // before sparse-checkout populated the directory. Reconcile the requested
    // sparse cone before reporting a successful resume. Unlike creation-time
    // cleanup, failures here preserve the pre-existing worktree.
    // 日本語
    // `git worktree add --no-checkout` の後、sparse-checkout でディレクトリが埋まる前にプロセスが止まった可能性がある。
    // 再開成功と報告する前に、要求された sparse の cone を整合させる。作成時の後片付けと違い、
    // ここで失敗しても既存の worktree は消さずに残す。
    if (
      sparsePaths.length > 0 &&
      !(await hasPopulatedSparseCheckout(worktreePath))
    ) {
      await populateSparseCheckout(worktreePath, sparsePaths);
    }
    return {
      worktreePath,
      worktreeBranch: existingHead.branch,
      // 旧 checkout 缺少可靠起点时保持未知，不能把当前 HEAD 当作无改动依据。
      // （訳）古いチェックアウトに信頼できる起点が無い場合は「不明（空文字）」のままにする。現在の HEAD を
      // 「変更なし」の根拠として使ってはならない（既にコミットが積まれている可能性があるため）。
      headCommit: (await readWorktreeBaseCommit(worktreePath)) ?? '',
      existed: true,
    };
  }

  // New worktree: resolve base branch and create
  // 新しい worktree: 起点ブランチを解決して作成する
  // 【補足】`{ ...process.env, ...GIT_NO_PROMPT_ENV }` はスプレッド構文によるオブジェクトのマージ（後ろが優先）。
  await mkdir(worktreesDir(repoRoot), { recursive: true });
  const fetchEnv = { ...process.env, ...GIT_NO_PROMPT_ENV } as Record<
    string,
    string | undefined
  >;

  let baseBranch: string;
  let baseSha: string | null = null;

  // 【補足】PR 番号が指定されていれば baseRef: 'head' より PR を優先する。
  const useHead = options?.baseRef === 'head' && options.prNumber === undefined;

  if (useHead) {
    const headCwd = options?.fromCwd ?? repoRoot;
    const { code: headCode, stdout: headOut } = await execFileNoThrow(
      'git',
      ['rev-parse', 'HEAD'],
      { cwd: headCwd, env: fetchEnv },
    );
    if (headCode !== 0 || !headOut.trim()) {
      throw new Error(
        `Failed to resolve HEAD in ${headCwd}: git rev-parse failed`,
      );
    }
    baseSha = headOut.trim();
    baseBranch = baseSha;
  } else if (options?.prNumber) {
    baseSha = await fetchReviewHead(repoRoot, options.prNumber, fetchEnv);
    baseBranch = 'FETCH_HEAD';
  } else {
    const defaultBranch = await resolveOriginDefaultBranch(repoRoot);
    const originRef = `origin/${defaultBranch}`;

    // Check if we already have the remote ref locally
    // リモートの ref をローカルに既に持っているか確認する
    const { code: revParseCode, stdout: revParseSha } = await execFileNoThrow(
      'git',
      ['rev-parse', '--verify', originRef],
      { cwd: repoRoot },
    );
    if (revParseCode === 0 && revParseSha.trim()) {
      baseBranch = originRef;
      baseSha = revParseSha.trim();

      const fetchHeadMtime = await readFetchHeadMtime(repoRoot);
      if (Date.now() - fetchHeadMtime > WORKTREE_FETCH_FRESHNESS_MS) {
        const { code: refreshCode } = await execFileNoThrow(
          'git',
          ['fetch', 'origin', defaultBranch],
          {
            cwd: repoRoot,
            stdin: 'ignore',
            env: fetchEnv,
            timeout: WORKTREE_BASE_FETCH_TIMEOUT_MS,
          },
        );
        if (refreshCode === 0) {
          const refreshed = await execFileNoThrow(
            'git',
            ['rev-parse', '--verify', originRef],
            { cwd: repoRoot },
          );
          if (refreshed.code === 0 && refreshed.stdout.trim()) {
            baseSha = refreshed.stdout.trim();
          }
        }
      }
    } else {
      const { code: fetchCode } = await execFileNoThrow(
        'git',
        ['fetch', 'origin', defaultBranch],
        {
          cwd: repoRoot,
          stdin: 'ignore',
          env: fetchEnv,
          timeout: WORKTREE_BASE_FETCH_TIMEOUT_MS,
        },
      );
      baseBranch = fetchCode === 0 ? originRef : 'HEAD';
    }
  }

  // Resolve base SHA if not already known
  // 起点の SHA がまだ分からなければ解決する
  if (!baseSha) {
    const { code: shaCode, stdout: shaOut } = await execFileNoThrow(
      'git',
      ['rev-parse', baseBranch],
      { cwd: repoRoot },
    );
    if (shaCode !== 0) {
      throw new Error(
        `Failed to resolve base branch "${baseBranch}": git rev-parse failed`,
      );
    }
    baseSha = shaOut.trim();
  }

  // Create worktree: -B (not -b) resets an orphan branch; --no-track avoids
  // Git config implicitly assigning an upstream.
  //
  // With sparsePaths the checkout is deferred: the cone must be configured
  // before any file lands on disk, otherwise the full tree is materialized
  // first and the setting only takes effect on the next checkout.
  //
  // 日本語
  // worktree を作成する: -b ではなく -B を使い、持ち主のいない（orphan）ブランチをリセットする。
  // --no-track は、Git の設定によって暗黙に upstream が割り当てられるのを防ぐ。
  //
  // sparsePaths 指定時はチェックアウトを後回しにする。cone はファイルがディスクに書かれる前に設定する必要があり、
  // そうしないとまずツリー全体が展開され、設定は次回のチェックアウトから効くことになってしまう。

  // Git validates the target path and worktree registration *before* `-B` takes
  // effect, so a failed add can leave a pre-existing branch untouched. Record
  // whether the branch was ours to delete before attempting anything.
  // 日本語
  // Git は `-B` が効く「前」に対象パスと worktree 登録を検証するので、add が失敗しても既存ブランチは
  // 手つかずのまま残りうる。何かを試す前に、そのブランチが（失敗時に）自分で削除してよいものかを記録しておく。
  const existingBranch = await execFileNoThrow(
    'git',
    ['rev-parse', '--verify', `refs/heads/${worktreeBranch}`],
    { cwd: repoRoot },
  );
  const existingBranchSha = existingBranch.stdout.trim();
  const branchExisted = existingBranch.code === 0 && Boolean(existingBranchSha);

  // `-B` resets an existing branch before creating the worktree. Reusing a
  // stale generated name is safe only when that branch still points at the
  // requested base; otherwise resetting it could discard the sole reference
  // to committed work from an earlier checkout.
  // 日本語
  // `-B` は worktree 作成前に既存ブランチをリセットする。古い自動生成名を再利用して安全なのは、
  // そのブランチがまだ要求された起点を指している場合だけ。そうでなければ、リセットによって以前の
  // チェックアウトでコミットした作業への唯一の参照を失いかねない。
  if (branchExisted && existingBranchSha !== baseSha) {
    throw new Error(
      `Refusing to reset existing worktree branch "${worktreeBranch}" from ${existingBranchSha} to ${baseSha}; remove or rename the branch after preserving its commits.`,
    );
  }

  const { code: createCode, stderr: createStderr } = await execFileNoThrow(
    'git',
    [
      'worktree',
      'add',
      '--no-track',
      ...(sparsePaths.length > 0 ? ['--no-checkout'] : []),
      '-B',
      worktreeBranch,
      worktreePath,
      // 已验证的基准 SHA 不能在检出时重新解析为可能被其他 fetch 改动的分支。
      // （訳）検証済みの起点 SHA を直接渡す。ブランチ名で渡すと、チェックアウト時に再解決され、
      // 並行する別の fetch で動いたブランチを指してしまう可能性があるため。
      baseSha,
    ],
    { cwd: repoRoot },
  );
  if (createCode !== 0) {
    // Only drop a branch this call created. Deleting a pre-existing one would
    // discard commits that `-B` never got the chance to reset.
    // 削除するのはこの呼び出しで作ったブランチだけ。既存のものを消すと、`-B` がリセットすらしていない
    // コミットを失ってしまう。
    if (!branchExisted) {
      await execFileNoThrow('git', ['branch', '-D', worktreeBranch], {
        cwd: repoRoot,
      });
    }
    throw new Error(`Failed to create worktree: ${createStderr}`);
  }

  if (sparsePaths.length > 0) {
    await applySparseCheckout(
      repoRoot,
      worktreePath,
      branchExisted ? undefined : worktreeBranch,
      sparsePaths,
    );
  }

  try {
    const layout = await resolveGitRepositoryLayout(worktreePath);
    if (!layout?.isWorktree)
      throw new Error('Cannot resolve private worktree Git metadata.');
    await fs.writeFile(
      path.join(layout.gitDir, WORKTREE_BASE_FILE),
      baseSha + '\n',
      {
        flag: 'wx',
        mode: 0o600,
      },
    );
  } catch (error) {
    // 无法保存起点时不发布可删除的创建结果，也不销毁已存在的 checkout。
    // （訳）起点を保存できない場合は「削除可能な作成結果」を返さない（例外にする）。かといって作成済みの
    // チェックアウトも壊さない（ユーザーのデータを守るため残す）。
    // 【補足】flag: 'wx' は「存在しなければ作成、存在すれば失敗」（排他的作成）。mode: 0o600 は本人のみ読み書き可。
    throw new Error(
      `Cannot persist worktree creation baseline; checkout retained at ${worktreePath}.`,
      { cause: error },
    );
  }

  return {
    worktreePath,
    worktreeBranch,
    headCommit: baseSha,
    baseBranch,
    existed: false,
  };
}

/**
 * Restrict a freshly added `--no-checkout` worktree to `sparsePaths`, then
 * populate it.
 *
 * Failures remove the half-created worktree instead of leaving an empty
 * checkout behind, which would otherwise look like a successful creation whose
 * files are all missing.
 *
 * `createdBranch` is only set when this call created the branch; a pre-existing
 * branch is left alone so cleanup cannot discard user commits.
 *
 * 日本語
 * `--no-checkout` で追加したばかりの worktree を `sparsePaths` に制限してから、中身を展開する。
 *
 * 失敗時は作りかけの worktree を削除する。空のチェックアウトを残すと、作成には成功したのにファイルが
 * 全部無いように見えてしまうため。
 *
 * `createdBranch` はこの呼び出しでブランチを作った場合だけ設定される。既存ブランチには手を付けないので、
 * 後片付けでユーザーのコミットを失うことはない。
 * 【補足】`Promise<never>` は「決して正常に返らない（必ず例外を投げる）」ことを表す戻り値型。
 */
async function applySparseCheckout(
  repoRoot: string,
  worktreePath: string,
  createdBranch: string | undefined,
  sparsePaths: string[],
): Promise<void> {
  const failAndCleanup = async (message: string): Promise<never> => {
    // Must run from the main checkout: Git refuses to remove a worktree while
    // the working directory is inside it.
    // メインのチェックアウトから実行する必要がある。作業ディレクトリが worktree 内にあると Git は削除を拒否するため。
    await execFileNoThrow(
      'git',
      ['worktree', 'remove', '--force', worktreePath],
      { cwd: repoRoot },
    );
    if (createdBranch) {
      await execFileNoThrow('git', ['branch', '-D', createdBranch], {
        cwd: repoRoot,
      });
    }
    throw new Error(message);
  };

  try {
    await populateSparseCheckout(worktreePath, sparsePaths);
  } catch (error) {
    return failAndCleanup(
      error instanceof Error
        ? error.message
        : `Failed to populate sparse worktree: ${String(error)}`,
    );
  }
}

// 【補足】`git sparse-checkout set --cone -- <paths>` で cone を設定し、`git checkout` でファイルを展開する。
// どちらかが失敗したら stderr を含むエラーを投げる。
async function populateSparseCheckout(
  worktreePath: string,
  sparsePaths: string[],
): Promise<void> {
  const setResult = await execFileNoThrow(
    'git',
    ['sparse-checkout', 'set', '--cone', '--', ...sparsePaths],
    { cwd: worktreePath },
  );
  if (setResult.code !== 0) {
    throw new Error(
      `Failed to apply worktree sparsePaths: ${
        setResult.stderr.trim() || `git exited with ${setResult.code}`
      }`,
    );
  }

  const checkoutResult = await execFileNoThrow('git', ['checkout'], {
    cwd: worktreePath,
  });
  if (checkoutResult.code !== 0) {
    throw new Error(
      `Failed to check out sparse worktree: ${
        checkoutResult.stderr.trim() || `git exited with ${checkoutResult.code}`
      }`,
    );
  }
}

// 【補足】sparse-checkout の設定とファイル展開（index 作成）まで完了しているかを判定する。
// 高速再開時に「設定だけ書かれて中断した」状態を検出するため。
async function hasPopulatedSparseCheckout(
  worktreePath: string,
): Promise<boolean> {
  const result = await execFileNoThrow(
    'git',
    ['config', '--bool', 'core.sparseCheckout'],
    { cwd: worktreePath },
  );
  if (result.code !== 0 || result.stdout.trim() !== 'true') return false;

  // sparse-checkout 先写配置再物化索引；配置存在不代表首次检出已完成。
  // （訳）sparse-checkout はまず設定を書き、その後で index を作る。設定があっても初回のチェックアウトが
  // 完了したとは限らないので、worktree 固有の index ファイルの存在も確認する。
  const layout = await resolveGitRepositoryLayout(worktreePath);
  if (!layout) return false;
  try {
    return (await stat(path.join(layout.gitDir, 'index'))).isFile();
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT') || isErrnoCode(error, 'ENOTDIR')) {
      return false;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Agent worktree creation (no global session state mutation)
// エージェント用 worktree の作成（セッション全体の状態は変更しない）
// ---------------------------------------------------------------------------

/**
 * Create a lightweight worktree for a subagent.
 * Reuses getOrCreateWorktree/performPostCreationSetup but does NOT touch
 * global session state (process.chdir, etc.).
 *
 * 路径预占锁防止与会话切换、清理交错；进程内 Git 锁避免并发修改 .git/config。
 * 已有 checkout 只有在没有会话 owner 证据时才允许复用。
 *
 * 日本語
 * サブエージェント用の軽量な worktree を作成する。getOrCreateWorktree / performPostCreationSetup を再利用するが、
 * セッション全体の状態（process.chdir など）には一切触れない。
 *
 * パス予約ロックにより、セッションの切り替えや後片付けと処理が交錯するのを防ぐ。プロセス内の Git ロックにより、
 * .git/config の同時変更を避ける。
 * 既存のチェックアウトは、セッションの owner であることを示す証拠が無い場合に限り再利用を許す。
 * 【補足】agents/run-agent.ts から呼ばれる。gitRoot は後で
 * removeAgentWorktree() に渡すために返している。
 */
export async function createAgentWorktree(
  slug: string,
  repoRoot: string,
  options?: WorktreeCreateOptions,
): Promise<{
  worktreePath: string;
  worktreeBranch?: string;
  headCommit: string;
  gitRoot: string;
}> {
  const result = await createEphemeralWorktree(slug, repoRoot, options);
  return {
    worktreePath: result.worktreePath,
    worktreeBranch: result.worktreeBranch,
    headCommit: result.headCommit,
    gitRoot: repoRoot,
  };
}

/** Agent 与 Bridge 共用临时 checkout 的创建、复用和并发保护。 */
// （訳）Agent と Bridge が共用する、一時チェックアウトの作成・再利用・並行実行保護。
// 【補足】手順:
// 1. slug を検証し、パス予約（ファイルロック）を取る。
// 2. 既存ディレクトリに中身があるなら、どのセッションにも所有されていない Git worktree であることを確認する
//    （ユーザーのセッションが使っている worktree をエージェントが乗っ取らないため）。
// 3. getOrCreateWorktree() で作成/再開する。前後で assertHeld() を呼びロックを失っていないか確認する。
// 4. 新規なら作成後セットアップ、再開ならディレクトリの更新時刻を現在にする（古い worktree の掃除対象から外す）。
async function createEphemeralWorktree(
  slug: string,
  repoRoot: string,
  options?: WorktreeCreateOptions,
): Promise<WorktreeCreateResult> {
  validateWorktreeSlug(slug);
  const worktreePath = worktreePathFor(repoRoot, slug);
  return withWorktreeReservation(worktreePath, async (reservation) => {
    // 允许新路径和预建空目录；已有 checkout 必须没有会话 owner 证据，
    // 在 getOrCreateWorktree 可能调整 sparse checkout 之前完成检查。
    // （訳）新しいパスや、事前に作られた空ディレクトリは許可する。既存のチェックアウトはセッション owner の
    // 証拠が無いことが必要で、この確認は getOrCreateWorktree が sparse checkout を調整しうる前に済ませる。
    const entries = await fs.readdir(worktreePath).catch((error: unknown) => {
      if (isErrnoCode(error, 'ENOENT')) return undefined;
      throw error;
    });
    if (entries?.length && !(await isUnownedGitWorktree(worktreePath, repoRoot))) {
      throw new Error(
        `Cannot resume agent worktree at ${worktreePath}: repository identity or ownership cannot be verified.`,
      );
    }

    reservation.assertHeld();
    const result = await getOrCreateWorktree(repoRoot, slug, options);

    const { worktreeBranch, existed } = result;
    reservation.assertHeld();
    if (!existed) {
      runLogger.debug(
        `Created agent worktree at: ${worktreePath} on branch: ${worktreeBranch}`,
      );
      await performPostCreationSetup(repoRoot, worktreePath, options);
    } else {
      // 完成复用前更新时间，过期清理在持锁删除前再次核验。
      // （訳）再利用を完了する前に更新時刻を更新する。期限切れ掃除の側も、ロックを持った状態で削除前に再確認する。
      const now = new Date();
      await utimes(worktreePath, now, now);
      runLogger.debug(`Resuming existing agent worktree at: ${worktreePath}`);
    }
    return result;
  });
}

/**
 * Remove a worktree created by createAgentWorktree.
 * Removes the worktree directory and deletes the temporary branch.
 *
 * 持路径预占锁检查 owner，并通过进程内 Git 锁串行清理。
 * 自动清理传入校验条件，在锁内复查改动，并保留 Git 的非强制删除保护。
 *
 * 日本語
 * createAgentWorktree で作った worktree を削除する。worktree ディレクトリを消し、一時ブランチも削除する。
 *
 * パス予約ロックを持った状態で owner を確認し、プロセス内 Git ロックで後片付けを直列化する。
 * 自動掃除は検証条件（options）を渡し、ロック内で変更有無を再確認し、Git の非強制削除による保護を残す。
 * 【補足】戻り値: 削除できたら true、保護のため残した・失敗したら false（例外は投げない）。
 * options の意味:
 * - 省略時: 明示的な削除とみなし `git worktree remove --force` を使う。
 * - baseSha: この起点から変更（コミットや未コミット変更）があれば削除しない。
 * - staleCutoff: この日時以降に更新されていれば削除しない。さらに未コミット変更や未 push コミットがあれば残す。
 * options を渡した場合は --force を付けないので、Git 自身も未コミット変更のある worktree の削除を拒否する（二重の保護）。
 */
export async function removeAgentWorktree(
  worktreePath: string,
  worktreeBranch: string | undefined,
  gitRoot: string,
  options?: { staleCutoff?: Date; baseSha?: string },
): Promise<boolean> {
  try {
    return await withWorktreeReservation(worktreePath, async (reservation) => {
      // 名称符合临时目录格式不代表没有会话认领；持锁校验，避免与 Enter/Restore 交错。
      // （訳）名前が一時ディレクトリの形式に合っていても、セッションに所有されていないとは限らない。
      // ロックを持った状態で確認し、Enter/Restore の処理と交錯しないようにする。
      if (!(await isUnownedGitWorktree(worktreePath, gitRoot))) {
        runLogger.debug(
          `Preserving agent worktree with ownership evidence or unverifiable state: ${worktreePath}`,
        );
        return false;
      }
      const releaseLock = await acquireRepositoryWorktreeLock(gitRoot);
      try {
        reservation.assertHeld();
        if (
          options?.baseSha !== undefined &&
          (await hasWorktreeChanges(worktreePath, options.baseSha))
        ) {
          return false;
        }
        const staleCutoff = options?.staleCutoff;
        if (staleCutoff) {
          // 扫描只选择候选；目录时间不能证明已有文件或 HEAD 没有变化。
          // 在路径锁和 Git 操作锁内重新验证，失败时保留 checkout。
          // （訳）掃除のスキャンは候補を選ぶだけ。ディレクトリの更新時刻では、既存ファイルや HEAD が変わっていないことを
          // 証明できない。パスロックと Git 操作ロックの内側で再検証し、失敗したらチェックアウトを残す。
          // 【補足】`git status --porcelain --untracked-files=all` が空 = 未コミット変更なし、
          // `git rev-list HEAD --not --remotes` が空 = どのリモートにも無いコミット（未 push）なし。
          // `--no-optional-locks` は status が index を書き換えないようにするオプション。
          if ((await fs.stat(worktreePath)).mtimeMs >= staleCutoff.getTime()) {
            return false;
          }
          const [status, unpushed] = await Promise.all([
            execFileNoThrow(
              'git',
              [
                '--no-optional-locks',
                'status',
                '--porcelain',
                '--untracked-files=all',
              ],
              { cwd: worktreePath },
            ),
            execFileNoThrow(
              'git',
              ['rev-list', '--max-count=1', 'HEAD', '--not', '--remotes'],
              { cwd: worktreePath },
            ),
          ]);
          if (
            status.code !== 0 ||
            status.stdout.trim() ||
            unpushed.code !== 0 ||
            unpushed.stdout.trim()
          ) {
            return false;
          }
        }
        reservation.assertHeld();
        // Bridge 的兼容入口可能仍位于即将删除的 checkout；拒绝清理时不能提前切 cwd。
        // （訳）Bridge の互換入口は、これから削除するチェックアウトの中にまだいる可能性がある。
        // 削除を拒否する場合に備え、cwd の切り替えは削除の直前（全チェックの後）まで遅らせる。
        // 【補足】自分のプロセスの cwd が削除対象の中だと削除後に存在しないディレクトリに居ることになるため、
        // gitRoot に移動し、Shell.ts が保持する cwd 情報（setCwd / setOriginalCwd）も合わせて更新する。
        if (isInsidePath(worktreePath, process.cwd())) {
          process.chdir(gitRoot);
          const resolved = process.cwd();
          setCwd(resolved);
          setOriginalCwd(resolved);
        }
        const { code: removeCode, stderr: removeError } = await execFileNoThrow(
          'git',
          [
            'worktree',
            'remove',
            ...(options ? [] : ['--force']),
            worktreePath,
          ],
          { cwd: gitRoot },
        );

        if (removeCode !== 0) {
          runLogger.debug(`Failed to remove agent worktree: ${removeError}`);
          return false;
        }
        runLogger.debug(`Removed agent worktree at: ${worktreePath}`);

        // 自动清理只处理生成的临时分支；用户改名后的分支不属于清理目标。
        // （訳）自動掃除が扱うのは自動生成された一時ブランチだけ。ユーザーが名前を変えたブランチは対象外。
        if (
          worktreeBranch !== worktreeBranchName(path.basename(worktreePath))
        ) {
          return true;
        }

        // 即使 checkout 已切换到别的 HEAD，旧临时分支也可能保留未合并提交。
        // （訳）チェックアウトが別の HEAD に切り替わっていても、古い一時ブランチに未マージのコミットが残っている
        // 可能性がある。そのため -D（強制）ではなく -d（マージ済みのみ削除）を使う。
        const { code: deleteBranchCode, stderr: deleteBranchError } =
          await execFileNoThrow('git', ['branch', '-d', worktreeBranch], {
            cwd: gitRoot,
          });

        if (deleteBranchCode !== 0) {
          runLogger.debug(
            `Could not delete agent worktree branch: ${deleteBranchError}`,
          );
        }
        return true;
      } finally {
        releaseLock();
      }
    });
  } catch (error) {
    runLogger.debug(
      `Preserving agent worktree after cleanup failed at ${worktreePath}: ${String(error)}`,
    );
    return false;
  }
}

// ---------------------------------------------------------------------------
// Stale ephemeral worktree cleanup
// 古くなった一時 worktree の掃除
// ---------------------------------------------------------------------------

/**
 * Remove stale agent/workflow worktrees older than cutoffDate.
 *
 * Safety:
 * - 仅选择临时名称格式，删除前持锁检查 owner；名称本身不能证明目录可删除
 * - Skips the provided current worktree path
 * - Fail-closed: skips if git status fails or shows any tracked/untracked changes
 * - Fail-closed: skips if any commits aren't reachable from a remote
 *
 * 日本語
 * cutoffDate より古いエージェント/ワークフロー用 worktree を削除する。
 *
 * 安全策:
 * - 一時的な名前の形式のものだけを選び、削除前にロックを持って owner を確認する。名前だけでは削除してよい根拠にならない
 * - 指定された現在の worktree パスはスキップする
 * - フェイルクローズ（fail-closed、判断できなければ消さない）: git status が失敗した、または追跡/未追跡の変更があればスキップ
 * - フェイルクローズ: リモートから到達できないコミットが 1 つでもあればスキップ
 * 【補足】戻り値は削除した件数。クラッシュ等で残った一時 worktree がディスクに溜まり続けるのを防ぐための定期掃除。
 */
export async function cleanupStaleAgentWorktrees(
  cutoffDate: Date,
  repoRoot: string,
  currentWorktreePath?: string,
): Promise<number> {
  const dir = worktreesDir(repoRoot);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 0;
  }

  // 【補足】手順: (1) worktrees ディレクトリを列挙 → (2) 一時名パターンに合うものだけ → (3) 現在使用中のものは除外 →
  // (4) 更新時刻が cutoff より古いものだけ → (5) removeAgentWorktree() にロック内での再確認を任せて削除。
  // 1 件でも消したら `git worktree prune` で Git 側に残った登録情報も掃除する。
  const cutoffMs = cutoffDate.getTime();
  let removed = 0;

  for (const slug of entries) {
    if (!EPHEMERAL_WORKTREE_PATTERNS.some((p) => p.test(slug))) {
      continue;
    }

    const wtPath = path.join(dir, slug);
    if (currentWorktreePath === wtPath) {
      continue;
    }

    let mtimeMs: number;
    try {
      mtimeMs = (await stat(wtPath)).mtimeMs;
    } catch {
      continue;
    }
    if (mtimeMs >= cutoffMs) {
      continue;
    }

    const branch = worktreeBranchName(slug);
    if (
      await removeAgentWorktree(
        wtPath,
        branch,
        repoRoot,
        {
          staleCutoff: cutoffDate,
        },
      )
    ) {
      removed++;
    }
  }

  if (removed > 0) {
    const releaseLock = await acquireRepositoryWorktreeLock(repoRoot);
    try {
      await execFileNoThrow('git', ['worktree', 'prune'], { cwd: repoRoot });
    } finally {
      releaseLock();
    }
    runLogger.debug(
      `cleanupStaleAgentWorktrees: removed ${removed} stale worktree(s)`,
    );
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Worktree session-level API
// worktree のセッション単位 API
// ---------------------------------------------------------------------------

// 【補足】cwd が属するリポジトリで現在チェックアウトされているブランチ名を、git コマンドを起動せず
// ファイルから直接読む。Git リポジトリ外や detached HEAD なら undefined。
export async function readCurrentGitBranch(
  cwd: string,
): Promise<string | undefined> {
  const layout = await resolveGitRepositoryLayout(cwd);
  return layout ? (await readGitHead(layout))?.branch : undefined;
}

/**
 * Returns whether the current CLI session may manage this worktree's
 * lifecycle. Missing or ambiguous provenance is treated as attached (fail
 * closed): older owner and inherited-child state cannot be distinguished
 * safely without an ownership token.
 *
 * 日本語
 * 現在の CLI セッションがこの worktree のライフサイクルを管理（削除など）してよいかを返す。
 * 出自が欠けている・曖昧な場合は attached（後から入っただけ）として扱う（フェイルクローズ）。
 * 所有権トークンが無いと、古い owner の状態と、親から引き継いだ子プロセスの状態を安全に区別できないため。
 * 【補足】`Pick<T, 'a' | 'b'>` は T から指定プロパティだけを取り出した型。呼び出し側は必要な 3 項目だけ渡せばよい。
 * 実装は lifecycle が明示的に 'owner' のときだけ true。
 */
export function ownsWorktreeLifecycle(
  settings: Pick<
    WorktreeSettings,
    'path' | 'originalCwd' | 'lifecycle'
  >,
): boolean {
  return settings.lifecycle === 'owner';
}

/** Raised when worktree creation is requested outside a Git repository. */
// （訳）Git リポジトリの外で worktree 作成が要求されたときに投げる例外。
// 【補足】FatalConfigError を継承しているので、起動時の設定エラーとして CLI を終了させる扱いになる【推測】。
export class WorktreeRepositoryNotFoundError extends FatalConfigError {
  constructor(cwd: string) {
    super(`Cannot create a worktree: "${cwd}" is not inside a Git repository.`);
    this.name = 'WorktreeRepositoryNotFoundError';
  }
}

// 【補足】`git worktree list --porcelain` から読み取った 1 件分の情報。
// locked = `git worktree lock` で保護中、prunable = 実体ディレクトリが消えていて prune 対象。
interface RegisteredWorktree {
  worktreePath: string;
  worktreeBranch?: string;
  locked?: boolean;
  prunable?: boolean;
}

// 【補足】candidate が parent と同じか配下にあるかを判定する（isInsidePath とほぼ同じ目的のローカル版）。
function isSameOrChildPath(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative === '' ||
    (!!relative && !relative.startsWith('..') && !path.isAbsolute(relative))
  );
}

// 【補足】`git worktree list --porcelain` の出力を解析して、Git に登録された worktree の一覧を返す。
// porcelain 形式は空行区切りのブロックで、各ブロックは "worktree <path>" 行から始まり、
// "branch refs/heads/xxx"、"locked"、"prunable" などの行が続く。
// 例:
//   worktree /repo
//   HEAD abc123...
//   branch refs/heads/main
//
//   worktree /repo/.qwen/worktrees/feat
//   branch refs/heads/worktree-feat
//   locked
async function listRegisteredWorktrees(
  repoRoot: string,
): Promise<RegisteredWorktree[]> {
  const result = await execFileNoThrow(
    'git',
    ['worktree', 'list', '--porcelain'],
    { cwd: repoRoot },
  );
  if (result.code !== 0) {
    throw new Error(
      `Cannot list registered worktrees for ${repoRoot}: ${result.stderr.trim() || `git exited with code ${result.code}`}`,
    );
  }

  const entries: RegisteredWorktree[] = [];
  let current: RegisteredWorktree | undefined;
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = { worktreePath: line.slice('worktree '.length).trim() };
    } else if (line.startsWith('branch ') && current) {
      current.worktreeBranch = line
        .slice('branch '.length)
        .trim()
        .replace(/^refs\/heads\//, '');
    } else if ((line === 'locked' || line.startsWith('locked ')) && current) {
      current.locked = true;
    } else if (
      (line === 'prunable' || line.startsWith('prunable ')) &&
      current
    ) {
      current.prunable = true;
    }
  }
  if (current) entries.push(current);
  return entries;
}

/**
 * Validate and describe a model-requested switch into an existing worktree.
 *
 * First entry may target any registered worktree in the current repository,
 * or in a repository nested under the launch root. Once the session is already
 * isolated, switching is deliberately narrower: the target must be another
 * managed worktree of the same repository.
 *
 * 日本語
 * モデル（LLM）が要求した「既存 worktree への切り替え」を検証し、その内容を記述した結果を返す。
 *
 * 最初の入室では、現在のリポジトリ、または起動ルート配下に入れ子になったリポジトリに登録された任意の worktree を
 * 対象にできる。セッションが既に隔離されている（worktree 内にいる）場合は、意図的に条件を狭める:
 * 対象は同じリポジトリの管理下 worktree でなければならない。
 * 【補足】EnterWorktree ツールの path 指定（attach）から、worktreeSessionService.ts 経由で呼ばれる。
 * LLM が任意のディレクトリへ移動して想定外の場所を操作するのを防ぐセキュリティ上の検証が中心。
 * チェック内容（すべて満たさなければ例外）:
 * 1. パスが存在するディレクトリで、現在の作業ディレクトリそのものではない。
 * 2. Git リポジトリ内にあり、メインの作業ツリーではなくリンクされた worktree である。
 * 3. 既に worktree 内なら: 同じリポジトリの `<CONFIG_DIR>/worktrees/` 配下であること。
 *    初回なら: 同じリポジトリか、起動ルート配下のリポジトリであること。
 * 4. `git worktree list` に登録されていて、prunable でも locked でもない。
 * 5. 永続化された owner 情報があれば、それが自分のセッションであること。
 */
export async function resolveExistingWorktreeForSession(
  sessionId: string,
  requestedPath: string,
  launchRoot: string,
  activeSettings?: WorktreeSettings,
  originalCwd: string = launchRoot,
): Promise<WorktreeMaterialization> {
  const currentCwd = await fs.realpath(
    activeSettings?.worktreeCwd ?? originalCwd,
  );
  let targetPath: string;
  try {
    targetPath = await fs.realpath(path.resolve(currentCwd, requestedPath));
  } catch (error) {
    throw new Error(
      `Cannot enter worktree: ${requestedPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const targetStat = await stat(targetPath).catch(() => undefined);
  if (!targetStat?.isDirectory()) {
    throw new Error(`Cannot enter worktree: ${requestedPath} is not a directory.`);
  }
  if (targetPath === currentCwd) {
    throw new Error(
      `Cannot enter worktree: ${requestedPath} is the current working directory.`,
    );
  }

  const ownerRepoRoot = await findProjectRootForWorktree(targetPath);
  if (!ownerRepoRoot) {
    throw new Error(
      `Cannot enter worktree: ${requestedPath} is not in a Git repository.`,
    );
  }
  const canonicalOwnerRoot = await fs.realpath(ownerRepoRoot);
  if (targetPath === canonicalOwnerRoot) {
    throw new Error(
      `Cannot enter worktree: ${requestedPath} is the main working tree, not a linked worktree.`,
    );
  }

  const currentRepoRoot = await findProjectRootForWorktree(currentCwd);
  const canonicalLaunchRoot = await fs.realpath(launchRoot).catch(() =>
    path.resolve(launchRoot),
  );
  if (activeSettings) {
    const canonicalCurrentRoot = currentRepoRoot
      ? await fs.realpath(currentRepoRoot)
      : undefined;
    const managedRoot = path.join(
      canonicalOwnerRoot,
      CONFIG_DIR,
      'worktrees',
    );
    if (
      canonicalCurrentRoot !== canonicalOwnerRoot ||
      !isSameOrChildPath(targetPath, managedRoot)
    ) {
      throw new Error(
        `Cannot enter worktree: ${requestedPath} is not a ${BRAND_NAME}-managed worktree of the current repository.`,
      );
    }
  } else {
    const canonicalCurrentRoot = currentRepoRoot
      ? await fs.realpath(currentRepoRoot)
      : undefined;
    const sameRepo = canonicalCurrentRoot === canonicalOwnerRoot;
    const nestedRepo = isSameOrChildPath(canonicalOwnerRoot, canonicalLaunchRoot);
    if (!sameRepo && !nestedRepo) {
      throw new Error(
        `Cannot enter worktree: ${requestedPath} belongs to a repository outside ${canonicalLaunchRoot}.`,
      );
    }
  }

  const registered = await listRegisteredWorktrees(canonicalOwnerRoot);
  let target: RegisteredWorktree | undefined;
  for (const candidate of registered) {
    const canonicalCandidate = await fs
      .realpath(candidate.worktreePath)
      .catch(() => path.resolve(candidate.worktreePath));
    if (canonicalCandidate === targetPath) {
      target = candidate;
      break;
    }
  }
  if (!target) {
    throw new Error(
      `Cannot enter worktree: ${requestedPath} is not registered by git. Run "git -C ${canonicalOwnerRoot} worktree list" to inspect registered worktrees.`,
    );
  }
  if (target.prunable) {
    throw new Error(
      `Cannot enter worktree: ${requestedPath} is marked prunable by git.`,
    );
  }
  if (target.locked) {
    throw new Error(
      `Cannot enter worktree: ${requestedPath} is locked by another worktree owner.`,
    );
  }
  const durableOwner = await readWorktreeOwnerState(targetPath, false);
  if (
    durableOwner?.ownerSessionId &&
    durableOwner.ownerSessionId !== sessionId
  ) {
    throw new Error(
      `Cannot enter worktree: ${requestedPath} is owned by another active ${BRAND_NAME} session.`,
    );
  }

  return {
    worktreePath: targetPath,
    worktreeName: path.basename(targetPath),
    worktreeBranch: target.worktreeBranch,
    originalBranch:
      activeSettings?.originalBranch ??
      (await readCurrentGitBranch(originalCwd)),
    enteredExisting: true,
    created: false,
  };
}

// ---------------------------------------------------------------------------
// Session-level worktree lifecycle
// セッション単位の worktree ライフサイクル
// ---------------------------------------------------------------------------

/**
 * Create a worktree for an interactive session.
 *
 * 仅创建并描述 Worktree；运行时状态由 WorktreeSessionService 安装。
 *
 * 日本語
 * 対話セッション用の worktree を作成する。
 *
 * ここでは worktree を作成して内容を記述するだけ。実行時状態への反映は WorktreeSessionService
 * （worktreeSessionService.ts）が行う。
 * 【補足】作成方法は 2 通り:
 * - WorktreeCreate Hook が設定されていれば Hook に作成を任せる（Git 以外の VCS にも対応できる）。
 * - そうでなければ getOrCreateWorktree() で git worktree を作り、新規なら作成後セットアップを行う。
 *   セットアップに失敗した場合は作った worktree を強制削除し、削除まで失敗したら両方のエラーを
 *   AggregateError（複数のエラーをまとめる標準の例外）にして投げる。
 */
export async function createWorktreeForSession(
  slug: string,
  projectRoot: string,
  hookSystem?: {
    hasWorktreeCreateHook: () => boolean;
    executeWorktreeCreateHook: (
      name: string,
    ) => Promise<{ worktreePath: string }>;
  },
  options?: WorktreeCreateOptions,
  originalCwd: string = projectRoot,
): Promise<WorktreeMaterialization> {
  validateWorktreeSlug(slug);

  let hookBased = false;
  let worktreePath: string;
  let worktreeBranch: string | undefined;
  let originalHeadCommit: string | undefined;
  let originalBranch: string | undefined;
  let created: boolean;

  // Try hook-based creation first (allows user-configured VCS)
  // まず Hook による作成を試す（ユーザーが設定した任意の VCS を使える）
  if (hookSystem?.hasWorktreeCreateHook()) {
    const hookResult = await hookSystem.executeWorktreeCreateHook(slug);
    worktreePath = hookResult.worktreePath;
    hookBased = true;
    created = true;
    runLogger.debug(`Created hook-based worktree at: ${worktreePath}`);
  } else {
    // Fall back to git worktree
    // git worktree にフォールバックする
    if (!projectRoot) {
      throw new Error(
        'Cannot create a worktree: not in a git repository and no WorktreeCreate hooks are configured. ' +
          'Configure WorktreeCreate/WorktreeRemove hooks in settings.json to use worktree isolation with other VCS systems.',
      );
    }

    // Original branch is optional session metadata, read without starting Git.
    // 元のブランチは任意のセッションメタデータなので、Git プロセスを起動せずに読む。
    originalBranch = await readCurrentGitBranch(originalCwd);

    const result = await getOrCreateWorktree(projectRoot, slug, options);
    created = !result.existed;

    if (!result.existed) {
      runLogger.debug(
        `Created worktree at: ${result.worktreePath} on branch: ${result.worktreeBranch}`,
      );
      try {
        await performPostCreationSetup(projectRoot, result.worktreePath, options);
      } catch (error) {
        // Worktree 已创建但后置配置失败时，不应留下无法进入的 checkout。
        // （訳）worktree は作成できたが後続の設定に失敗した場合、入れないチェックアウトを残してはならない。
        try {
          await cleanupWorktree(result.worktreePath, projectRoot, {
            force: true,
          });
        } catch (cleanupError) {
          runLogger.warn(
            `Failed to clean up worktree after post-creation setup failure: ${
              cleanupError instanceof Error
                ? cleanupError.message
              : String(cleanupError)
            }`,
          );
          throw new AggregateError(
            [error, cleanupError],
            'Worktree post-creation setup failed and cleanup also failed.',
          );
        }
        throw error;
      }
    } else {
      runLogger.debug(`Resuming existing worktree at: ${result.worktreePath}`);
    }

    worktreePath = result.worktreePath;
    worktreeBranch = result.worktreeBranch;
    originalHeadCommit = result.headCommit;
  }

  return {
    worktreePath,
    worktreeName: slug,
    worktreeBranch,
    originalBranch,
    originalHeadCommit,
    hookBased,
    created,
  };
}

/**
 * Remove a session-managed worktree after verifying durable ownership.
 *
 * Lifecycle strings are only an initial UI guard. Destructive cleanup also
 * requires the current session id to match both the settings and the owner
 * metadata stored in the linked worktree's private Git directory. Missing or
 * ambiguous ownership fails closed.
 *
 * 日本語
 * 永続化された所有権を検証した上で、セッション管理下の worktree を削除する。
 *
 * lifecycle の文字列は UI 向けの最初の防御にすぎない。破壊的な後片付けにはさらに、現在のセッション ID が
 * 設定（WorktreeSettings）と、リンクされた worktree 固有の Git ディレクトリに保存された owner メタデータの
 * 両方と一致することが必要。所有権が欠けている・曖昧な場合は削除しない（フェイルクローズ）。
 * 【補足】チェックの順序と失敗時の reason:
 * 1. lifecycle が 'owner' でない → 'not-owner'
 * 2. セッション ID が無い / 設定上の所有者と違う → 'owner-mismatch'
 * 3. worktree パスか originalCwd が無い → 'missing-context'
 * 4. worktree-owner-state.ts の永続 owner 情報と一致しない → 'owner-mismatch'
 * 5. Hook ベースなら WorktreeRemove Hook、そうでなければ cleanupWorktree() で削除。失敗 → 'cleanup-failed'
 * 例外は投げず、結果オブジェクトで返す。force はユーザーが明示的に破棄を選んだ場合だけ true。
 */
export async function cleanupWorktreeSession(
  request: WorktreeCleanupRequest,
  hookSystem?: {
    executeWorktreeRemoveHook: (
      worktreePath: string,
    ) => Promise<WorktreeRemoveHookResult | boolean>;
  },
): Promise<WorktreeCleanupResult> {
  const { worktreeSettings, currentSessionId } = request;
  if (!ownsWorktreeLifecycle(worktreeSettings)) {
    return { removed: false, reason: 'not-owner' };
  }

  if (
    !currentSessionId ||
    !worktreeSettings.sessionId ||
    worktreeSettings.sessionId !== currentSessionId
  ) {
    return { removed: false, reason: 'owner-mismatch' };
  }

  const worktreePath = worktreeSettings.path;
  const originalCwd = worktreeSettings.originalCwd;
  const hookBased = worktreeSettings.hookBased ?? false;

  if (!worktreePath || !originalCwd) {
    runLogger.debug(
      'cleanupWorktreeSession: missing worktree path or original cwd',
    );
    return { removed: false, reason: 'missing-context' };
  }

  if (
    !(await isWorktreeOwnedBySession(worktreePath, currentSessionId, hookBased))
  ) {
    return { removed: false, reason: 'owner-mismatch' };
  }

  // 运行目录由会话事务管理；清理命令显式使用 originalCwd，不能修改 ACP Host 的 cwd。
  // （訳）実行ディレクトリはセッションのトランザクション処理が管理する。後片付けのコマンドは明示的に
  // originalCwd で実行し、ACP ホスト（エディタ連携などで CLI を組み込んでいる側）の cwd を変更してはならない。
  try {
    if (hookBased) {
      const hookResult = normalizeWorktreeRemoveHookResult(
        await hookSystem?.executeWorktreeRemoveHook(worktreePath),
      );
      if (hookResult.status !== 'removed') {
        return {
          removed: false,
          reason: 'cleanup-failed',
          message:
            hookResult.status === 'unknown'
              ? 'WorktreeRemove hook did not confirm whether the worktree was removed.'
              : 'WorktreeRemove hook retained the worktree.',
        };
      }
      runLogger.debug(`Removed hook-based worktree at: ${worktreePath}`);
    } else {
      await cleanupWorktree(worktreePath, originalCwd, {
        force: request.force === true,
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    runLogger.warn(`Failed to remove worktree ${worktreePath}: ${message}`);
    return { removed: false, reason: 'cleanup-failed', message };
  }

  runLogger.debug('Worktree session cleaned up completely');
  return { removed: true };
}

// 【補足】WorktreeRemove Hook の戻り値を統一形式に変換する。旧形式の boolean（true=削除、false=保持）も受け付け、
// 値が無い（Hook 未設定など）場合は安全側の 'retained'（削除していない）とみなす。
function normalizeWorktreeRemoveHookResult(
  result: WorktreeRemoveHookResult | boolean | undefined,
): WorktreeRemoveHookResult {
  if (typeof result === 'boolean') {
    return { status: result ? 'removed' : 'retained' };
  }
  return result ?? { status: 'retained' };
}

/**
 * 补偿本次 prepare 新建、但尚未提交给会话状态的 Worktree。
 * 仅接收当前调用刚创建的资源，因此不复用会话所有权校验。
 *
 * 日本語
 * 今回の prepare で新規作成したが、まだセッション状態に確定（commit）していない worktree を補償的に削除する。
 * 受け取るのは現在の呼び出しが作ったばかりのリソースだけなので、セッション所有権の検証は再利用しない。
 * 【補足】2 段階処理（prepare → commit）の途中で失敗したときのロールバック用。worktreeSessionService.ts から呼ばれる。
 * Hook が 'removed' を返さなければ例外にする（中途半端な残骸を見逃さないため）。
 */
export async function cleanupCreatedWorktreeForSession(
  session: Pick<WorktreeMaterialization, 'worktreePath' | 'hookBased'>,
  originalCwd: string,
  hookSystem?: {
    executeWorktreeRemoveHook: (
      worktreePath: string,
    ) => Promise<WorktreeRemoveHookResult | boolean>;
  },
): Promise<void> {
  if (session.hookBased) {
    const hookResult = normalizeWorktreeRemoveHookResult(
      await hookSystem?.executeWorktreeRemoveHook(session.worktreePath),
    );
    if (hookResult.status !== 'removed') {
      throw new Error(
        `WorktreeRemove hook returned ${hookResult.status} while compensating ${session.worktreePath}.`,
      );
    }
    return;
  }

  await cleanupWorktree(session.worktreePath, originalCwd, { force: true });
}

// ---------------------------------------------------------------------------
// Change counting
// 変更量のカウント
// ---------------------------------------------------------------------------

/**
 * Count uncommitted files and new commits in a worktree relative to a base SHA.
 * Returns null if git commands fail (fail-closed).
 *
 * 日本語
 * 起点 SHA と比べて、worktree 内の未コミットのファイル数と新しいコミット数を数える。
 * git コマンドが失敗したら null を返す（フェイルクローズ）。
 * 【補足】`git status --porcelain` の行数 = 変更ファイル数（未追跡ファイル含む）、
 * `git rev-list --count <base>..HEAD` = 起点以降のコミット数。
 * 退出時に「変更があるので削除してよいか確認する」判断（ExitWorktree ツール等）に使われる。
 */
export async function countWorktreeChanges(
  worktreePath: string,
  baseSha?: string,
): Promise<WorktreeChangeSummary | null> {
  const status = await execFileNoThrow(
    'git',
    ['-C', worktreePath, 'status', '--porcelain'],
    { cwd: worktreePath },
  );
  if (status.code !== 0) return null;

  const changedFiles = status.stdout
    .split('\n')
    .filter((l) => l.trim() !== '').length;

  if (!baseSha) {
    // git status succeeded but no baseline commit → can't count commits.
    // Fail-closed rather than claim 0.
    // 日本語
    // git status は成功したが起点コミットが無い → コミット数を数えられない。
    // 0 と主張するのではなく null を返す（フェイルクローズ。誤って「変更なし」と判断して削除しないため）。
    return null;
  }

  const revList = await execFileNoThrow(
    'git',
    ['-C', worktreePath, 'rev-list', '--count', `${baseSha}..HEAD`],
    { cwd: worktreePath },
  );
  if (revList.code !== 0) return null;

  const rawCommitCount = revList.stdout.trim();
  if (!/^\d+$/.test(rawCommitCount)) return null;
  const commits = Number.parseInt(rawCommitCount, 10);
  return { changedFiles, commits };
}

// ---------------------------------------------------------------------------
// Hook helpers
// Hook 関連のヘルパー
// ---------------------------------------------------------------------------

/**
 * Check if a WorktreeCreate hook is registered in the given HookSystem.
 *
 * 日本語
 * 指定された HookSystem に WorktreeCreate Hook が登録されているかを確認する。
 * 【補足】引数の型を HookSystem クラスではなく必要なメソッドだけのオブジェクト型で書いているのは、
 * 構造的型付け（structural typing）により、テストでは簡単なモックを渡せるようにするため【推測】。
 */
export function hasWorktreeCreateHook(hookSystem?: {
  getRegistry: () => {
    getHooksForEvent: (eventName: HookEventName) => unknown[];
  };
}): boolean {
  if (!hookSystem) return false;
  const entries = hookSystem
    .getRegistry()
    .getHooksForEvent(HookEventName.WorktreeCreate);
  return entries.length > 0;
}

/**
 * Check if a WorktreeRemove hook is registered in the given HookSystem.
 *
 * 日本語
 * 指定された HookSystem に WorktreeRemove Hook が登録されているかを確認する。
 */
export function hasWorktreeRemoveHook(hookSystem?: {
  getRegistry: () => {
    getHooksForEvent: (eventName: HookEventName) => unknown[];
  };
}): boolean {
  if (!hookSystem) return false;
  const entries = hookSystem
    .getRegistry()
    .getHooksForEvent(HookEventName.WorktreeRemove);
  return entries.length > 0;
}

/**
 * Execute WorktreeCreate hooks via the HookSystem and extract the worktree path.
 * Returns the worktree path from the first successful hook output.
 * Throws if hooks fail or produce no usable output.
 *
 * 日本語
 * HookSystem 経由で WorktreeCreate Hook を実行し、worktree のパスを取り出す。
 * 最初に成功した Hook の出力から worktree パスを返す。
 * Hook が失敗した、または使える出力が無い場合は例外を投げる。
 * 【補足】Hook はユーザーが settings.json で設定する外部コマンド。パスの取り出し方は優先順に:
 * 1. Hook 出力の hookSpecificOutput.worktreePath（構造化された JSON 出力）
 * 2. それが無ければ標準出力（stdout）の内容そのもの
 * successfulHookCount が無い古い結果形式でも動くよう、success と出力数から推定している。
 */
export async function executeWorktreeCreateHook(
  hookSystem: {
    fireWorktreeCreateEvent: (
      name: string,
      signal?: AbortSignal,
    ) => Promise<AggregatedHookResult>;
  },
  name: string,
): Promise<{ worktreePath: string }> {
  const result = await hookSystem.fireWorktreeCreateEvent(name);

  const successfulHookCount =
    result.successfulHookCount ??
    (result.success && result.allOutputs.length > 0 ? 1 : 0);
  if (!result.success || successfulHookCount === 0) {
    const failedOutputs = result.errors.map((e) => e.message).join('; ');
    throw new Error(
      `WorktreeCreate hook failed: ${failedOutputs || 'no successful output'}`,
    );
  }

  // Try to extract worktreePath from hookSpecificOutput, then from stdout
  // まず hookSpecificOutput から、次に stdout から worktreePath の取り出しを試みる
  for (const output of result.allOutputs) {
    const specific = output.hookSpecificOutput as
      | { worktreePath?: string }
      | undefined;
    if (specific?.worktreePath) {
      return {
        worktreePath: await canonicalizeHookWorktreePath(
          specific.worktreePath,
        ),
      };
    }
  }

  // Fallback: use stdout content as worktreePath
  // フォールバック: stdout の内容を worktreePath として使う
  for (const output of result.allOutputs) {
    const stdout = (output as { stdoutContent?: string }).stdoutContent;
    if (stdout) {
      return { worktreePath: await canonicalizeHookWorktreePath(stdout) };
    }
  }

  throw new Error(
    'WorktreeCreate hook succeeded but returned no worktree path',
  );
}

// 【補足】Hook が返したパスを検証して実体パスに変換する。空・相対パス・存在しないパスはエラー。
async function canonicalizeHookWorktreePath(candidate: string): Promise<string> {
  const normalized = candidate.trim();
  if (!normalized) {
    throw new Error(
      'WorktreeCreate hook succeeded but returned no worktree path',
    );
  }
  // Hook 契约要求绝对路径；ACP 多会话的执行 cwd 不等于进程 cwd，不能隐式补全。
  // （訳）Hook の契約上、絶対パスが必須。ACP で複数セッションを扱う場合、セッションの実行 cwd は
  // プロセスの cwd と一致しないので、相対パスを暗黙に補完（process.cwd() 基準で解決）してはならない。
  if (!path.isAbsolute(normalized)) {
    throw new Error(
      `WorktreeCreate hook must return an absolute path; received "${candidate}".`,
    );
  }

  try {
    return await fs.realpath(normalized);
  } catch (error) {
    throw new Error(
      `WorktreeCreate hook returned an invalid worktree path "${candidate}": ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * 执行 WorktreeRemove Hook，并返回 Hook 对清理结果的确认状态。
 *
 * 已注册的 Hook 不代表它实际执行：当事件下的 Hook 都是异步或被 `if:`
 * 条件过滤时，Hook 系统会返回空的成功结果。此时不能视为已删除，以免留下
 * 没有 owner 的 Worktree。未声明 status 的历史 Hook 保持成功执行即删除的兼容语义。
 *
 * 日本語
 * WorktreeRemove Hook を実行し、後片付け結果について Hook が確認した状態を返す。
 *
 * Hook が登録されていても実際に実行されたとは限らない。そのイベントの Hook がすべて非同期だったり、
 * `if:` 条件で除外されたりすると、Hook システムは空の成功結果を返す。この場合を「削除済み」とみなしてはならない
 * （owner のいない worktree が残ってしまうため）。status を宣言しない旧来の Hook については、
 * 「正常に実行された = 削除した」という互換の意味を維持する。
 * 【補足】判定ルール:
 * 1. Hook 未登録 → 'retained'。実行時に例外 → 'unknown'。
 * 2. 出力の status が 1 種類ならそれ、複数種類が混在（矛盾）→ 'unknown'。
 * 3. status が無く、成功した Hook が 1 つ以上 → 'removed'（旧来互換）。
 * 4. それ以外: エラーがあれば 'unknown'、なければ 'retained'。
 * 呼び出し元: config/worktreeRuntime.ts、packages/harness/cli/src/ui/components/WorktreeExitDialog.tsx。
 */
export async function executeWorktreeRemoveHookWithStatus(
  hookSystem: {
    getRegistry: () => {
      getHooksForEvent: (eventName: HookEventName) => unknown[];
    };
    fireWorktreeRemoveEvent: (
      worktreePath: string,
      signal?: AbortSignal,
    ) => Promise<AggregatedHookResult>;
  },
  worktreePath: string,
): Promise<WorktreeRemoveHookResult> {
  const entries = hookSystem
    .getRegistry()
    .getHooksForEvent(HookEventName.WorktreeRemove);
  if (entries.length === 0) return { status: 'retained' };

  let result: AggregatedHookResult;
  try {
    result = await hookSystem.fireWorktreeRemoveEvent(worktreePath);
  } catch (error) {
    runLogger.debug(
      `WorktreeRemove hook execution failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return { status: 'unknown' };
  }

  for (const err of result.errors) {
    runLogger.debug(`WorktreeRemove hook failed: ${err.message}`);
  }

  const statuses = new Set<WorktreeRemoveHookStatus>();
  for (const output of result.allOutputs) {
    const status = (output.hookSpecificOutput as { status?: unknown } | undefined)
      ?.status;
    if (isWorktreeRemoveHookStatus(status)) {
      statuses.add(status);
    }
  }

  if (statuses.size > 1) {
    return { status: 'unknown' };
  }
  if (statuses.size === 1) {
    return { status: [...statuses][0] };
  }
  if ((result.successfulHookCount ?? 0) > 0) {
    // 未声明 status 的历史 Hook 保持原有“成功执行即删除”的兼容语义。
    // （訳）status を宣言しない旧来の Hook は、従来どおり「正常に実行された = 削除した」とみなす。
    return { status: 'removed' };
  }
  return { status: result.errors.length > 0 ? 'unknown' : 'retained' };
}

/** 保持历史布尔调用方兼容。 */
// （訳）boolean を期待する旧来の呼び出し側との互換用。status が 'removed' のときだけ true。
export async function executeWorktreeRemoveHook(
  hookSystem: {
    getRegistry: () => {
      getHooksForEvent: (eventName: HookEventName) => unknown[];
    };
    fireWorktreeRemoveEvent: (
      worktreePath: string,
      signal?: AbortSignal,
    ) => Promise<AggregatedHookResult>;
  },
  worktreePath: string,
): Promise<boolean> {
  return (
    (await executeWorktreeRemoveHookWithStatus(hookSystem, worktreePath))
      .status === 'removed'
  );
}

// 【補足】型ガード関数。`value is WorktreeRemoveHookStatus` を戻り値型に書くと、true を返した分岐で
// value がその型として扱われる（Java の instanceof + キャストを 1 つにしたようなもの）。
function isWorktreeRemoveHookStatus(
  value: unknown,
): value is WorktreeRemoveHookStatus {
  return value === 'removed' || value === 'retained' || value === 'unknown';
}

/**
 * Service for managing Git worktrees within the CLI.
 * Handles creation, cleanup, and environment setup for isolated sessions.
 *
 * 日本語
 * CLI 内で Git worktree を管理するサービス。
 * 隔離されたセッション用の作成、後片付け、環境セットアップを扱う。
 * 【補足】`constructor(private readonly projectRoot: string, ...)` は TypeScript の「パラメータプロパティ」で、
 * 引数宣言と同時に同名の private readonly フィールドを定義・代入する（Java でフィールド宣言 + this.x = x を書くのと同等）。
 * createWorktreeService() でインスタンス化される。
 */
export class WorktreeService {
  constructor(
    private readonly projectRoot: string,
    private readonly callbacks?: WorktreeCallbacks,
  ) {}

  /**
   * Creates a new worktree and prepares the environment.
   *
   * 日本語
   * 新しい worktree を作成し、環境を準備する。
   * 【補足】名前の決め方:
   * - 名前が PR 参照（URL や "#123"）なら、PR 番号を取り出し名前を "pr-123" にする。
   * - 名前が無ければ "2026-01-02-03-04-05-678-ab12" のような日時 + ランダム 4 文字にする。
   * 実際の作成は createEphemeralWorktree()（ロック・所有者確認付き）に任せ、作成後にコールバックを呼ぶ。
   */
  async setup(
    name?: string,
    options?: WorktreeCreateOptions,
  ): Promise<WorktreeInfo> {
    let worktreeName = name?.trim();
    let prNumber = options?.prNumber;

    if (worktreeName) {
      const parsedReview = parsePRReference(worktreeName);
      if (parsedReview !== null) {
        prNumber = parsedReview;
        worktreeName = `pr-${parsedReview}`;
      }
    }

    if (!worktreeName) {
      const now = new Date();
      const timestamp = now
        .toISOString()
        .replace(/[:.]/g, '-')
        .replace('T', '-')
        .replace('Z', '');
      const randomSuffix = Math.random().toString(36).substring(2, 6);
      worktreeName = `${timestamp}-${randomSuffix}`;
    }

    const result = await createEphemeralWorktree(
      worktreeName,
      this.projectRoot,
      {
        ...options,
        prNumber,
      },
    );

    // Fire WorktreeCreate callback (best-effort)
    // WorktreeCreate コールバックを呼ぶ（ベストエフォート）
    try {
      this.callbacks?.onWorktreeCreate?.(worktreeName);
    } catch {
      // Ignore errors in callbacks
      // コールバック内のエラーは無視する
    }

    return {
      name: worktreeName,
      path: result.worktreePath,
      baseSha: result.headCommit,
      created: !result.existed,
    };
  }

  /**
   * Checks if a worktree has changes and cleans it up if it's unmodified.
   *
   * 日本語
   * worktree に変更があるかを確認し、変更が無ければ後片付け（削除）する。
   * 【補足】baseSha を渡すので removeAgentWorktree() は非強制削除となり、変更があれば残す。削除したら true。
   */
  async maybeCleanup(info: WorktreeInfo): Promise<boolean> {
    const removed = await removeAgentWorktree(
      info.path,
      info.worktreeBranch ?? worktreeBranchName(info.name),
      this.projectRoot,
      { baseSha: info.baseSha },
    );
    if (removed) {
      runLogger.log(`Automatically cleaned up unmodified worktree: ${info.path}`);
      try {
        this.callbacks?.onWorktreeRemove?.(info.path);
      } catch {
        // 回调失败不能改变已完成的清理结果。
        // （訳）コールバックが失敗しても、既に完了した後片付けの結果を変えてはならない。
      }
    }
    return removed;
  }
}

// ---------------------------------------------------------------------------
// Low-level worktree utilities (preserved for backward compat)
// 低レベルの worktree ユーティリティ（後方互換のために残している）
// ---------------------------------------------------------------------------

// 【補足】cwd から Git リポジトリのルートを求めて WorktreeService を作るファクトリ関数。
// Git リポジトリ外なら WorktreeRepositoryNotFoundError を投げる。
export async function createWorktreeService(
  cwd: string,
  callbacks?: WorktreeCallbacks,
): Promise<WorktreeService> {
  const projectRoot = await findProjectRootForWorktree(cwd);
  if (!projectRoot) {
    throw new WorktreeRepositoryNotFoundError(cwd);
  }
  return new WorktreeService(projectRoot, callbacks);
}

/**
 * Resolve the canonical repository root used to store managed worktrees.
 * Returns undefined when cwd is not inside a Git repository.
 *
 * 日本語
 * 管理下の worktree を置くための、正規のリポジトリルートを求める。
 * cwd が Git リポジトリ内でなければ undefined を返す。
 * 【補足】commonDir（共有 .git ディレクトリ）の親を返すので、worktree の中から呼んでもメインリポジトリのルートになる。
 * 例: /repo/.qwen/worktrees/feat から呼んでも /repo を返す（worktree の中に worktree が入れ子にならない）。
 */
export async function findProjectRootForWorktree(
  cwd: string,
): Promise<string | undefined> {
  const layout = await resolveGitRepositoryLayout(cwd);
  return layout ? path.dirname(layout.commonDir) : undefined;
}

/**
 * Backward-compatible project-root lookup. Callers that require a Git
 * repository must use findProjectRootForWorktree() or createWorktreeService().
 *
 * 日本語
 * 後方互換のプロジェクトルート取得。Git リポジトリ外なら cwd をそのまま返す。
 * Git リポジトリを必須とする呼び出し側は findProjectRootForWorktree() か createWorktreeService() を使うこと。
 */
export async function getProjectRootForWorktree(cwd: string): Promise<string> {
  return (await findProjectRootForWorktree(cwd)) ?? cwd;
}

// 【補足】旧 API。名前どおりのパスとブランチ（worktree-<name>）で単純に git worktree を作る。
// getOrCreateWorktree() と違い、起点の解決・既存ブランチの保護・起点 SHA の保存などは行わない。
export async function createWorktree(
  projectRoot: string,
  name: string,
): Promise<string> {
  const worktreePath = getWorktreePath(projectRoot, name);
  const branchName = `worktree-${name}`;

  // Serialize to prevent .git/config.lock contention with concurrent agents
  // 並行するエージェントとの .git/config.lock の取り合いを防ぐため直列化する
  const releaseLock = await acquireRepositoryWorktreeLock(projectRoot);
  try {
    // Use -B to reset any orphan branch left by a previous failed creation
    // 以前の作成失敗で残った持ち主のいないブランチをリセットするため -B を使う
    const { code, stderr } = await execFile(
      'git',
      ['worktree', 'add', worktreePath, '-B', branchName],
      { cwd: projectRoot },
    );
    if (code !== 0) {
      // Tear down: clean up any partially-registered worktree before
      // propagating the error (prevents a broken fast-resume on next run).
      // 後始末: エラーを上に伝える前に、中途半端に登録された worktree を片付ける
      // （次回の実行で壊れた worktree を高速再開してしまうのを防ぐ）。
      await execFileNoThrow(
        'git',
        ['worktree', 'remove', '--force', worktreePath],
        { cwd: projectRoot },
      );
      throw new Error(
        `Failed to create worktree: ${stderr.trim() || 'git worktree add exited with code ' + code}`,
      );
    }
  } finally {
    releaseLock();
  }

  return worktreePath;
}

// 【補足】dirPath が projectRoot の管理下 worktree ディレクトリ（<CONFIG_DIR>/worktrees/ 配下）にあるかを同期的に判定する。
// 名前の "Gemini" は、このコードベースの元になった Gemini CLI 由来の旧名の名残【推測】。
export function isGeminiWorktree(
  dirPath: string,
  projectRoot: string,
): boolean {
  try {
    const realDirPath = realpathSync(dirPath);
    const realProjectRoot = realpathSync(projectRoot);
    const worktreesBaseDir = path.join(
      realProjectRoot,
      CONFIG_DIR,
      'worktrees',
    );
    const relative = path.relative(worktreesBaseDir, realDirPath);
    return !relative.startsWith('..') && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

// 【補足】worktree に「失うと困る変更」があるかを判定する。判断できないとき（エラー・起点不明）は
// 安全側に倒して true（変更あり = 消さない）を返す。removeAgentWorktree() から呼ばれる。
export async function hasWorktreeChanges(
  dirPath: string,
  baseSha?: string,
): Promise<boolean> {
  try {
    // 1. Check for uncommitted changes
    // 1. 未コミットの変更があるか確認する
    const statusResult = await execFileNoThrow(
      'git',
      ['status', '--porcelain'],
      { cwd: dirPath },
    );
    if (statusResult.code !== 0) {
      return true;
    }
    if (statusResult.stdout.trim() !== '') {
      return true;
    }

    // 2. Check if the current commit has moved from the base
    // 2. 現在のコミットが起点から進んでいるか確認する
    if (!baseSha) return true;

    const { code: revListCode, stdout: revListOutput } =
      await execFileNoThrow(
        'git',
        ['rev-list', '--count', `${baseSha}..HEAD`],
        { cwd: dirPath },
      );
    if (revListCode !== 0 || !/^\d+$/.test(revListOutput.trim())) {
      return true;
    }
    if (Number.parseInt(revListOutput.trim(), 10) > 0) {
      return true;
    }

    return false;
  } catch (e: unknown) {
    runLogger.debug(
      `Failed to check worktree changes at ${dirPath}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return true;
  }
}

// 【補足】git worktree を削除し、対応するブランチも削除する。
// 呼び出し元: cleanupWorktreeSession()、cleanupCreatedWorktreeForSession()、createWorktreeForSession() の失敗時。
// 手順: (0) 既に無ければ何もしない → (1) ブランチ名を取得 → (2) `git worktree remove`（force 指定時は --force）→
// (3) `git branch -D` でブランチ削除。失敗時は例外を投げる（呼び出し側が結果に反映する）。
export async function cleanupWorktree(
  dirPath: string,
  projectRoot: string,
  options: { force?: boolean } = {},
): Promise<void> {
  try {
    await fs.access(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return; // Worktree already gone （worktree は既に無い）
    }
    throw error;
  }

  const releaseLock = await acquireRepositoryWorktreeLock(projectRoot);
  try {
    // 1. Discover the branch name associated with this worktree path
    // 1. この worktree パスに対応するブランチ名を調べる
    const { stdout } = await execFileNoThrow(
      'git',
      ['-C', dirPath, 'branch', '--show-current'],
      { cwd: projectRoot },
    );
    const branchName = stdout.trim() || undefined;

    // 2. Remove the worktree — check exit code and throw on failure
    // 2. worktree を削除する — 終了コードを確認し、失敗なら例外を投げる
    const removeArgs = ['worktree', 'remove', dirPath];
    if (options.force === true) removeArgs.push('--force');
    const removeResult = await execFileNoThrow('git', removeArgs, {
      cwd: projectRoot,
    });
    if (removeResult.code !== 0) {
      const errMsg =
        removeResult.stderr.trim() || `exit code ${removeResult.code}`;
      throw new Error(`git worktree remove failed: ${errMsg}`);
    }

    // 3. Removal includes the branch. The caller has already checked changes
    // or explicitly authorized discarding them. A clean worktree may start
    // ahead of the original checkout, so -d can incorrectly retain its branch.
    // 日本語
    // 3. 削除にはブランチも含む。呼び出し側は既に変更の有無を確認済みか、変更の破棄を明示的に許可している。
    // 変更の無い worktree でも、元のチェックアウトより先のコミットから始まっていることがあり、
    // その場合 -d（マージ済みのみ削除）では誤ってブランチが残ってしまうため -D（強制）を使う。
    if (branchName) {
      const branchResult = await execFileNoThrow(
        'git',
        ['branch', '-D', branchName],
        { cwd: projectRoot },
      );
      if (branchResult.code !== 0) {
        const errMsg =
          branchResult.stderr.trim() || `exit code ${branchResult.code}`;
        throw new Error(
          `git branch delete failed for ${branchName}: ${errMsg}`,
        );
      }
    }
  } finally {
    releaseLock();
  }
}
