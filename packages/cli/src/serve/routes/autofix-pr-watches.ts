/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen autofix-pr`（PR を監視して自動修正するコマンド）の「監視（watch）」一覧を
// Web Shell 向けに返す読み取り専用 HTTP ルートを提供する。
// - GET /autofix-pr/watches（主ワークスペース）と GET /workspaces/:workspace/autofix-pr/watches（登録済みワークスペース）。
// - 状態ファイルを読むだけで、ロックも GitHub 問い合わせも行わない。git は clone の worktree 一覧取得に 1 回だけ使う。
// - 共有ロジック: commands/autofix-pr/status.ts の runStatus()。cloneWorktreesOf() は server/pr-watch-deps.ts、
//   listAutofixPrWatches() は routes/session-pr-watches.ts からも使われる。
import type { Application, Response } from 'express';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  runStatus,
  type StatusOutcome,
  type WatchStatus,
} from '../../commands/autofix-pr/status.js';
import { parseWorktreePaths } from '../../commands/autofix-pr/state.js';
import { sanitizedGitEnv } from '../../commands/review/lib/worktree.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { applyReadHeaders } from './workspace-file-read.js';

const execFileAsync = promisify(execFile);

/** One `git worktree list`: a hang must not hold the page. （`git worktree list` 1 回分のタイムアウト: git がハングしてもページを止めてはならない。） */
const GIT_TIMEOUT_MS = 10_000;

/**
 * A watch as the Web Shell sees it: what `status` lists but `thisSession`
 * (the daemon is no session), the worktree's path and what git alone tells
 * (`gitTrusted`, `worktreeWork`), which the listing does not run git for.
 *
 * 日本語
 * Web Shell から見た監視（watch）: `status` が列挙するもののうち、`thisSession`（デーモンはセッションではない）、
 * worktree のパス、git だけが教えてくれるもの（`gitTrusted`、`worktreeWork`）を除いたもの。一覧表示では
 * これらのために git を実行しない。
 * 【補足】`Omit<T, K>` は型 T からプロパティ K を取り除いた新しい型を作るユーティリティ型。
 */
export type AutofixPrWatchView = Omit<
  WatchStatus,
  'thisSession' | 'worktreePath' | 'gitTrusted' | 'worktreeWork' | 'pushTarget'
>;

// 【補足】レスポンス全体の型。v はスキーマのバージョン番号。
export interface AutofixPrWatchesView {
  v: 1;
  /** False when no git repository is found for the workspace (or git
   * cannot be run there): it holds no watch. （ワークスペースに git リポジトリが見つからない（またはそこで git を実行できない）場合は false: 監視は無い。） */
  available: boolean;
  /** The clone's main worktree: two workspaces of one clone list the same
   * watches. （clone のメイン worktree: 同じ clone の 2 つのワークスペースは同じ監視を列挙する。） */
  root?: string;
  /** When the files were read, for comparing `lastCheck` with. （ファイルを読んだ時刻。`lastCheck` との比較用。） */
  now?: string;
  watches: AutofixPrWatchView[];
  /** State files that could not be read, with the reason. （読めなかった状態ファイルと、その理由。） */
  unreadable?: StatusOutcome['unreadable'];
}

/**
 * Every worktree of the clone of `cwd`, main first; empty when the directory
 * is in no git repository. A watch keeps its files (`.qwen/tmp`) under the
 * worktree it was prepared from — under the daemon, the session's own — so
 * the listing scans all of them to find every watch of the clone. One git
 * call answers, on the listing's own short timeout.
 *
 * 日本語
 * `cwd` の clone のすべての worktree（メインが先頭）。ディレクトリが git リポジトリ内に無ければ空。
 * 監視は、それを準備した worktree（デーモン配下ではそのセッション自身のもの）の下にファイル（`.qwen/tmp`）を
 * 置くので、clone のすべての監視を見つけるため一覧表示はそれらすべてを走査する。git 呼び出しは 1 回で、
 * 一覧表示用の短いタイムアウトで行う。
 */
export async function cloneWorktreesOf(cwd: string): Promise<string[]> {
  const opts = {
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
    // As the helpers run git: an exported `GIT_DIR` or `GIT_CONFIG_*` would
    // point it at another repository.
    //
    // 日本語
    // ヘルパーが git を実行するのと同様に: エクスポートされた `GIT_DIR` や `GIT_CONFIG_*` があると
    // git が別のリポジトリを指してしまうため、サニタイズした環境を使う。
    // 【補足】GIT_TERMINAL_PROMPT=0 は認証プロンプトで固まらないようにする設定。
    env: { ...sanitizedGitEnv(), GIT_TERMINAL_PROMPT: '0' },
  };
  try {
    // NUL-delimited so a worktree path holding a newline cannot fabricate an
    // extra root the listing would then read outside the clone.
    //
    // 日本語
    // NUL 区切りにすることで、改行を含む worktree パスが、一覧表示が clone の外を読んでしまうような
    // 余分なルートを捏造できないようにする。
    const { stdout } = await execFileAsync(
      'git',
      ['-C', cwd, 'worktree', 'list', '--porcelain', '-z'],
      opts,
    );
    return parseWorktreePaths(stdout);
  } catch {
    // git before 2.36 has no `-z`, and the line form cannot safely list a
    // path that holds a newline, so fall back to the main worktree alone
    // (always the first record) rather than risk a fabricated root.
    //
    // 日本語
    // 2.36 より前の git には `-z` が無く、行形式では改行を含むパスを安全に列挙できない。そのため、捏造された
    // ルートの危険を冒すより、メイン worktree（常に最初のレコード）だけにフォールバックする。
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-C', cwd, 'worktree', 'list', '--porcelain'],
        opts,
      );
      const first = stdout
        .split('\n')
        .find((line) => line.startsWith('worktree '));
      return first ? [first.slice('worktree '.length).replace(/\r$/, '')] : [];
    } catch {
      return [];
    }
  }
}

/**
 * What `qwen autofix-pr status` lists for the clone of `cwd`, read from the
 * files alone: no lock is taken, GitHub is not asked, and no git command
 * runs but the one that finds the clone (design Section 6.15). The files
 * are read without blocking, so one put in place of a watch's file cannot
 * hold the daemon.
 *
 * 日本語
 * `cwd` の clone について `qwen autofix-pr status` が列挙するものを、ファイルだけから読む: ロックは取らず、
 * GitHub にも問い合わせず、clone を見つけるための 1 回以外の git コマンドは実行しない（設計 6.15 節）。
 * ファイルはブロックせずに読むので、監視のファイルの代わりに置かれたもの（FIFO など【推測】）が
 * デーモンを止めることはない。
 */
export async function listAutofixPrWatches(
  cwd: string,
  /** Throws once the workspace's runtime generation closed: a workspace
   * removed or replaced while git was asked lists nothing. （ワークスペースのランタイム世代が閉じると例外を投げる: git への問い合わせ中に削除・置換されたワークスペースは何も列挙しない。） */
  assertGenerationOpen?: () => void,
): Promise<AutofixPrWatchesView> {
  assertGenerationOpen?.();
  const worktrees = await cloneWorktreesOf(cwd);
  assertGenerationOpen?.();
  if (worktrees.length === 0) return { v: 1, available: false, watches: [] };
  // The main worktree names the clone for display; the scan covers every
  // worktree, so a watch prepared from any of them is listed.
  //
  // 日本語
  // 表示上はメイン worktree が clone を表す。走査はすべての worktree を対象にするので、どの worktree から
  // 準備された監視も列挙される。
  const root = worktrees[0]!;
  const outcome = runStatus({ roots: worktrees, git: false, session: null });
  // The CLI prints `unreadable[].error` with the full state-file path; this
  // view crosses the workspace boundary, so a sibling checkout's absolute
  // path and state-file name are redacted (the remedy names only the PR).
  //
  // 日本語
  // CLI は `unreadable[].error` を状態ファイルのフルパス付きで表示する。このビューはワークスペースの境界を
  // 越えるので、兄弟チェックアウトの絶対パスと状態ファイル名は伏せ字にする（対処方法は PR 番号だけで示せる）。
  const redactError = (error: string): string => {
    let redacted = error;
    for (const worktree of worktrees) {
      redacted = redacted.split(worktree).join('<worktree>');
    }
    return redacted.replace(/autofix-pr-\d+-state\.json/g, '<state-file>');
  };
  return {
    v: 1,
    available: true,
    root,
    now: outcome.now,
    // 【補足】分割代入で Web Shell に見せないフィールドを取り除き、残り（...watch）だけを返す。
    // `_session` のような先頭アンダースコアの名前は「意図的に未使用」を示す慣習（lint 回避）。
    watches: outcome.watches.map(
      ({
        thisSession: _session,
        worktreePath: _path,
        gitTrusted: _trusted,
        worktreeWork: _work,
        pushTarget: _target,
        ...watch
      }) => watch,
    ),
    ...(outcome.unreadable
      ? {
          unreadable: outcome.unreadable.map(({ pr, error }) => ({
            pr,
            error: redactError(error),
          })),
        }
      : {}),
  };
}

// 【補足】両ルートで共通のレスポンス処理。キャッシュ制御などの読み取り用ヘッダーを付け、失敗時は
// ランタイム世代が閉じた場合の専用エラー、それ以外は詳細をログにだけ出して汎用の 500 を返す。
async function respond(
  res: Response,
  cwd: string,
  assertGenerationOpen?: () => void,
): Promise<void> {
  applyReadHeaders(res);
  try {
    res.status(200).json(await listAutofixPrWatches(cwd, assertGenerationOpen));
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    // The reason goes to the daemon's log; the answer names none of its
    // paths.
    //
    // 日本語
    // 理由はデーモンのログへ。応答にはパスを一切含めない。
    writeStderrLine(
      `autofix-pr watches of ${cwd}: ${err instanceof Error ? err.message : String(err)}`,
    );
    res.status(500).json({
      error: 'Could not read the autofix-pr watches of this workspace',
      code: 'autofix_pr_watches_failed',
    });
  }
}

/** `GET /autofix-pr/watches`: the primary workspace's. （`GET /autofix-pr/watches`: 主ワークスペースの監視一覧。） */
export function registerAutofixPrWatchesRoutes(
  app: Application,
  deps: {
    boundWorkspace: string;
    isWorkspaceTrusted?: () => boolean;
    /** The primary runtime's generation, captured as a request starts. （主ランタイムの世代。リクエスト開始時に捕捉する。） */
    captureGenerationAssertion?: () => (() => void) | undefined;
  },
): void {
  app.get('/autofix-pr/watches', async (_req, res) => {
    if (deps.isWorkspaceTrusted && !deps.isWorkspaceTrusted()) {
      sendUntrustedWorkspaceResponse(res);
      return;
    }
    await respond(
      res,
      deps.boundWorkspace,
      deps.captureGenerationAssertion?.(),
    );
  });
}

/** `GET /workspaces/:workspace/autofix-pr/watches`: a registered one's. （`GET /workspaces/:workspace/autofix-pr/watches`: 登録済みワークスペースの監視一覧。） */
// 【補足】ワークスペースをパラメーターから解決し、信頼チェック後に、そのランタイムの generationGuard で
// 世代を確認しながら一覧を返す。
export function registerWorkspaceQualifiedAutofixPrWatchesRoutes(
  app: Application,
  deps: { workspaceRegistry: WorkspaceRegistry },
): void {
  app.get('/workspaces/:workspace/autofix-pr/watches', async (req, res) => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    if (!runtime) return;
    if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
    await respond(res, runtime.workspaceCwd, () =>
      runtime.generationGuard?.assertOpen(),
    );
  });
}
