/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Application, RequestHandler, Response } from 'express';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { getGitWorkingTreeStatus } from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import {
  commitIsReachable,
  dryRunGitWorktreePrune,
  listGitWorktrees,
  lockGitWorktree,
  pruneGitWorktrees,
  realpathOnDiskOrSelf,
  realpathOrSelf,
  removeGitWorktree,
  unlockGitWorktree,
  worktreeAdminHoldsModules,
  worktreeHoldsSubmodules,
  type NestedRepositoryAnswer,
  type GitWorktreeEntry,
} from '@qwen-code/qwen-code-core/utils/git-worktrees.js';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  readWorktreeSessionStrict,
  type StrictWorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { isValidSessionId } from '../../config/session-id.js';
import type { SendBridgeError } from '../server/error-response.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { safeBody } from '../server/request-helpers.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  resolveTrustedRuntime,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import {
  resolveContainedWorktreeRoot,
  tryReadRuntimeWorktreeRoot,
} from '../server/worktree-root.js';
import { applyReadHeaders } from './workspace-file-read.js';
import {
  gitErrorText,
  redactGitMessage,
  sendGitError,
} from './workspace-git-branches.js';

// 【補足】このファイルの役割: `qwen serve` デーモンの Git worktree（作業ツリー）管理ルートを登録する。
// - `GET  /workspaces/:workspace/git/worktrees`         worktree 一覧（`git worktree list` 相当）
// - `GET  /workspaces/:workspace/git/worktrees/status`  指定 worktree の作業ツリー状態
// - `POST /workspaces/:workspace/git/worktrees/remove`  worktree の削除（破壊的操作）
// 削除ルートが中心で、「2 回目のクリック（force=true）で何が失われるか」をすべて集めてから
// 409 で拒否する安全設計になっている（未コミット変更、ブランチに無いコミット、進行中の rebase 等、
// 実行中セッション、ロック、ネストしたリポジトリ（サブモジュール））。
// git が削除を拒否する「prunable」な登録に対しては、他の stale な登録を一時ロック（シールド）してから
// `git worktree prune` を実行するフォールバックを持つ。
// git 操作本体は packages/core/src/utils/git-worktrees.ts、エラー整形は ./workspace-git-branches.ts。
// 呼び出し元: packages/cli/src/serve/server.ts の registerWorkspaceQualifiedGitWorktreeRoutes(...)。
// クライアント側の呼び出しは packages/sdk-typescript/src/daemon/DaemonClient.ts にある。
// 主な利用画面は Web Shell の worktree タブ（コメント中の "tab"）【推測】。

/**
 * The reason written on the locks that shield other stale registrations for
 * the duration of a prune. Recognisable, because a crash between the lock and
 * the unlock leaves it on screen.
 *
 * 日本語
 * prune の間、他の stale な登録を守るロックに書き込む理由文字列。ロックとアンロックの間でクラッシュすると
 * 画面に残るので、それと見分けられる文言にしてある。
 */
export const PRUNE_GUARD_REASON =
  'qwen-code: held while pruning another worktree';

/**
 * A shield lock this route left behind, which is not a user's lock.
 *
 * It only exists when a removal died between taking the lock and releasing
 * it, and git will neither prune nor force past it, so the entry it sits on
 * would be stuck. Recognising it is what makes that recoverable.
 *
 * 日本語
 * このルートが残していったシールド用のロックで、ユーザーのロックではないもの。
 *
 * 削除処理がロック取得と解放の間で異常終了した場合にのみ存在する。git はそれを prune もしないし
 * force で押し切りもしないので、そのエントリは動かせなくなる。これを見分けられることが
 * 回復を可能にしている。
 */
function isOwnGuardLock(entry: GitWorktreeEntry): boolean {
  return entry.locked === PRUNE_GUARD_REASON;
}

/**
 * One prune fallback at a time per repository.
 *
 * The shield is a lock with a fixed reason, so a second overlapping removal
 * would read a live shield as litter left by a dead one and release it — and
 * the dry run that proves the shield is a separate process from the prune it
 * authorises. Serialising within the daemon removes both windows for the case
 * that can actually happen here; two daemons on one repository still race.
 *
 * 日本語
 * prune のフォールバックはリポジトリごとに同時に 1 つだけ。
 *
 * シールドは固定の理由文字列を持つロックなので、重なった 2 つ目の削除は、生きているシールドを
 * 異常終了した削除の残骸と読み違えて解放してしまう — また、シールドを検証する dry run は、それが
 * 許可する prune とは別のプロセスである。デーモン内で直列化すれば、ここで実際に起こりうるケースについて
 * 両方の隙間を塞げる。ただし 1 つのリポジトリに 2 つのデーモンがある場合は依然として競合する。
 * 【補足】キーはリポジトリキー（repositoryKey）、値はそのリポジトリの直前の処理の完了 Promise。
 * Promise をつなげていくことで、ロック無しで簡易的なミューテックス（キュー）を実現している。
 */
const pruneTurns = new Map<string, Promise<unknown>>();

/** How many repositories have a prune turn outstanding. For tests. （prune の順番待ちを抱えているリポジトリ数。テスト用） */
export function pruneTurnsHeld(): number {
  return pruneTurns.size;
}

// 【補足】repo ごとの順番で work を実行する。ジェネリクス `<T>` は Java と同様、work の戻り値の型を
// そのまま呼び出し元に返すためのもの。
function takePruneTurn<T>(repo: string, work: () => Promise<T>): Promise<T> {
  // Chained onto `settled`, never onto `queued`: a turn that threw — a prune
  // the dry run refused to authorise is the ordinary way one does — must not
  // take the removals waiting behind it with it.
  // `queued` ではなく常に `settled` につなげる: 例外を投げた順番（dry run が許可を拒否した prune は
  // その典型）が、後ろで待っている削除を道連れにしてはならないため。
  const queued = (pruneTurns.get(repo) ?? Promise.resolve()).then(work);
  const settled = queued.catch(() => {});
  pruneTurns.set(repo, settled);
  // Dropped once nothing is waiting behind it: a daemon that outlives many
  // repositories should not keep a row per repository it ever touched.
  // 後ろに何も待っていなければ削除する: 多数のリポジトリより長生きするデーモンが、
  // 触れたことのあるすべてのリポジトリの行を保持し続けるべきではない。
  void settled.then(() => {
    if (pruneTurns.get(repo) === settled) pruneTurns.delete(repo);
  });
  return queued;
}

/** Whether two spellings name the same directory, as the filesystem has it. （2 つの綴りが、ファイルシステム上で同じディレクトリを指すか） */
function samePlace(a: string, b: string): boolean {
  return realpathOnDiskOrSelf(a) === realpathOnDiskOrSelf(b);
}

/**
 * Whether two paths agree as git recorded them.
 *
 * For comparing one git-recorded path against another, where git's own
 * spelling is what has to match on both sides. Deciding whether a path the
 * daemon holds is the same place as one git listed is {@link samePlace}:
 * those two can be different spellings of one directory, and every gate
 * that exists to stop a removal has to see through that.
 *
 * 日本語
 * git が記録したとおりの形で 2 つのパスが一致するか。
 *
 * git が記録したパス同士を比較するためのもので、両側で git 自身の綴りが一致する必要がある。
 * デーモンが持つパスが git の一覧にあるものと同じ場所かを判定するのは {@link samePlace} の役目:
 * その 2 つは同じディレクトリの異なる綴りでありうるし、削除を止めるために存在するすべての関門は
 * それを見抜かなければならない。
 */
function samePath(a: string, b: string): boolean {
  return realpathOrSelf(a) === realpathOrSelf(b);
}

/**
 * Whether git would find anything at this path to validate.
 *
 * `lstat` rather than `existsSync`, which follows symlinks and so calls a
 * dangling one gone while git, finding the link itself, fails validating
 * `<path>/.git` against it. Any other `lstat` failure counts as nothing
 * found, because this answers what git's removal will do and the daemon not
 * being able to look does not stop git.
 *
 * 日本語
 * このパスに git が検証すべき何かを見つけるかどうか（無ければ true）。
 *
 * `existsSync` ではなく `lstat` を使う。existsSync はシンボリックリンクを辿るので、リンク先が無い
 * （dangling）リンクを「無い」と判定してしまうが、git はリンク自体を見つけ、それに対して `<path>/.git` の
 * 検証に失敗する。それ以外の `lstat` の失敗はすべて「何も見つからない」と扱う。これは git の削除が
 * どう動くかに答えるものであり、デーモンが覗けないことは git を止めないからである。
 */
function pathIsAbsent(target: string): boolean {
  try {
    fs.lstatSync(target);
    return false;
  } catch {
    return true;
  }
}

/**
 * Whether anything is still at this path — the question the user is answered
 * with, so it errs the other way from {@link pathIsAbsent}.
 *
 * Only `ENOENT` and `ENOTDIR` say the path is really gone. Every other
 * failure means the daemon could not look, and reporting "the directory went"
 * on the strength of not being able to see it is how a whole checkout
 * survives a removal in silence.
 *
 * 日本語
 * このパスにまだ何か残っているか — ユーザーに伝える答えなので、{@link pathIsAbsent} とは逆方向に倒す。
 *
 * パスが本当に消えたと言えるのは `ENOENT` と `ENOTDIR` だけ。それ以外の失敗はすべてデーモンが覗けなかった
 * ことを意味し、見えないことを根拠に「ディレクトリは消えた」と報告すると、チェックアウト全体が削除を
 * 黙って生き延びてしまう。
 */
function somethingRemainsAt(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

/**
 * Whether this worktree still has a checkout of its own to read.
 *
 * Asking about one that does not is worse than not asking:
 * `getGitWorkingTreeStatus` resolves the repository by walking *up* from the
 * path it is given, so a broken entry under `<repo>/.qwen/worktrees/` gets
 * answered with the **main** worktree's branch and counters, attributed to the
 * worktree the caller asked about.
 *
 * git reaches a linked worktree through a `<path>/.git` *gitfile*, so that is
 * the test: a missing one means the checkout is gone (which git's own
 * `prunable` mark does not always say — a *locked* worktree never gets it),
 * and a `.git` directory there is a repository someone created in its place,
 * whose branch would misattribute just as badly. Only the main worktree
 * legitimately has a directory.
 *
 * It screens the shape, not the pairing: a gitfile belonging to a *different*
 * repository passes, and that repository's branch and counters are then
 * reported under this entry — and reused for the dirty refusal, so the user
 * can be told this worktree has changes that in fact live in the other one.
 * Doing better means repeating git's own back-pointer validation, or another
 * git process per probe. git applies that validation itself and refuses every
 * removal of such an entry at every force level, so what is at stake is a
 * wrong answer and a wrong refusal, never a deletion.
 *
 * 日本語
 * この worktree が、読み取れる自身のチェックアウトをまだ持っているか。
 *
 * 持っていない worktree について問い合わせるのは、問い合わせないより悪い:
 * `getGitWorkingTreeStatus` は与えられたパスから「上へ」辿ってリポジトリを解決するので、
 * `<repo>/.qwen/worktrees/` 配下の壊れたエントリには「メイン」worktree のブランチとカウンタが返され、
 * それが呼び出し元が尋ねた worktree のものとして扱われてしまう。
 *
 * git はリンクされた worktree に `<path>/.git` の *gitfile*（gitdir を指すテキストファイル）経由で到達するので、
 * それを判定基準にする: それが無ければチェックアウトは失われている（git 自身の `prunable` マークが常に
 * そう言うとは限らない — *ロック中* の worktree には付かない）。そこに `.git` ディレクトリがあれば、
 * それは誰かが代わりに作ったリポジトリで、そのブランチも同様にひどく誤帰属される。
 * 正当にディレクトリを持つのはメイン worktree だけである。
 *
 * これは形を検査するもので、対応関係は検査しない: *別の* リポジトリに属する gitfile も通過し、
 * そのリポジトリのブランチとカウンタがこのエントリの下で報告される — さらに dirty による拒否にも
 * 再利用されるので、実際には別のリポジトリにある変更をこの worktree の変更としてユーザーに伝えかねない。
 * これ以上を望むなら git 自身の逆ポインタ検証を繰り返すか、プローブごとに git プロセスを増やすことになる。
 * git はその検証を自分で行い、そのようなエントリの削除をどの force レベルでも拒否するので、
 * 問題になるのは誤った回答と誤った拒否だけで、削除が起きることは決してない。
 */
function isReadableCheckout(entry: GitWorktreeEntry): boolean {
  try {
    return fs.statSync(path.join(entry.path, '.git')).isFile() || entry.isMain;
  } catch {
    return false;
  }
}

/**
 * Whether {@link isReadableCheckout} said no because the daemon could not
 * look, rather than because there is nothing of ours there.
 *
 * The two are worlds apart for a refusal: a worktree git has lost holds no
 * uncommitted work to warn about, while one behind an unreadable parent may
 * hold plenty — and saying nothing about it is the same as saying there is
 * none.
 *
 * 日本語
 * {@link isReadableCheckout} が「いいえ」と答えた理由が、我々のものが何も無いからではなく、
 * デーモンが覗けなかったからなのか。
 *
 * 拒否にとってこの 2 つは大違い: git が見失った worktree には警告すべき未コミットの作業は無いが、
 * 読めない親ディレクトリの奥にある worktree には大量にあるかもしれない — そして何も言わないことは
 * 「何も無い」と言うのと同じである。
 */
function checkoutIsUnseeable(entry: GitWorktreeEntry): boolean {
  try {
    fs.statSync(path.join(entry.path, '.git'));
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

/**
 * Whether a `path.relative` answer stays at or below where it started.
 *
 * Asked of the first segment, not the string: `..data` — a directory whose
 * own name begins with two dots — is inside, while a prefix test calls it
 * the parent and lets whatever lives there out of the gate that exists to
 * protect it. Segments are split on this platform's separator only: a
 * backslash is an ordinary character in a POSIX name, so `..\data` there is
 * one child directory, not the parent and then `data`.
 *
 * 日本語
 * `path.relative` の結果が、出発点か、その配下に留まっているか。
 *
 * 文字列ではなく最初のセグメントで判定する: `..data`（名前自体が 2 つのドットで始まるディレクトリ）は
 * 内側にあるが、接頭辞テストだと親ディレクトリと判定してしまい、守るべきものを関門の外に出してしまう。
 * セグメントはこのプラットフォームの区切り文字だけで分割する: POSIX の名前ではバックスラッシュは
 * 普通の文字なので、`..\data` はそこでは 1 つの子ディレクトリであり、親 + `data` ではない。
 */
function staysInside(relative: string): boolean {
  if (path.isAbsolute(relative)) return false;
  return relative.split(path.sep)[0] !== '..';
}

// 【補足】entry が管理ディレクトリ（worktree ルート、既定は `.qwen/worktrees`）配下にあれば、
// その直下のディレクトリ名（slug）を返す。管理外なら undefined。Web Shell 側で管理 worktree の識別に使う【推測】。
function managedSlug(
  entry: GitWorktreeEntry,
  managedDir: string | undefined,
): string | undefined {
  if (!managedDir) return undefined;
  const relative = path.relative(
    realpathOnDiskOrSelf(managedDir),
    realpathOnDiskOrSelf(entry.path),
  );
  return relative && staysInside(relative)
    ? relative.split(path.sep)[0]
    : undefined;
}

// 【補足】GitWorktreeEntry をクライアント送信用（wire 形式）の JSON に変換する。
// ロック理由・prunable 理由は git 由来の自由文なので伏せ字＋長さ制限をかける。
// isWorkspace はその worktree が現在のワークスペース自身かどうか。
function toWire(
  entry: GitWorktreeEntry,
  runtime: WorkspaceRuntime,
  managedDir: string | undefined,
): Record<string, unknown> {
  const slug = managedSlug(entry, managedDir);
  // `git worktree lock --reason` text: written by anyone who can run git in
  // this repository, unbounded, and free to quote absolute paths. It goes to
  // a browser, so it is redacted and bounded like any other git prose.
  // `git worktree lock --reason` のテキスト: このリポジトリで git を実行できる人なら誰でも書けて、
  // 長さの上限が無く、絶対パスを含めることもできる。ブラウザに送られるので、他の git の文章と
  // 同様に伏せ字にして長さを制限する。
  const locked =
    entry.locked !== undefined
      ? redactGitMessage(entry.locked, runtime.workspaceCwd)
      : undefined;
  return {
    path: entry.path,
    head: entry.head,
    branch: entry.branch,
    detached: entry.detached,
    bare: entry.bare,
    ...(locked !== undefined ? { locked } : {}),
    ...(entry.prunable !== undefined
      ? // git's own sentence, so bounded and redacted like the lock reason
        // beside it rather than passed through because today's wordings
        // happen to be short and path-free.
        // git 自身の文章なので、今の文言がたまたま短くパスを含まないからといって素通しにせず、
        // 隣のロック理由と同様に長さを制限して伏せ字にする。
        {
          prunable: redactGitMessage(
            entry.prunable,
            runtime.workspaceCwd,
          ).slice(0, 512),
        }
      : {}),
    isMain: entry.isMain,
    isWorkspace: samePlace(entry.path, runtime.workspaceCwd),
    ...(slug ? { slug } : {}),
  };
}

// 【補足】`{ error, code, ...extra }` 形式のエラー応答を送る小さなヘルパー。
// extra には拒否理由の詳細（sessions, changes など）を載せる。
function sendError(
  res: Response,
  status: number,
  code: string,
  error: string,
  extra: Record<string, unknown> = {},
): void {
  res.status(status).json({ error, code, ...extra });
}

/** The session list's transcript file name, less the `.jsonl`. （セッション一覧のトランスクリプトファイル名から `.jsonl` を除いた形） */
const SIDECAR_SESSION_ID = /^[0-9a-fA-F-]{32,36}$/;

/**
 * A sidecar read in full that parses, but not as a record.
 *
 * Only that: a file that does not parse is also what a read sees between an
 * in-place rewrite's truncate and its write — for as long as the writer
 * stalls there, however many times it is asked — and no prefix of a record
 * parses. That rests on every sidecar writer either going through
 * `writeWorktreeSession`, which renames a new file into place or, where it
 * cannot, truncates before it writes, or moving a whole file into place by
 * rename (archive, unarchive, a session's storage moving — the one of these
 * that falls back to a copy across devices, and the copy truncates first). A
 * tool that overwrote the bytes in place without truncating could splice two
 * records into something else.
 *
 * The reason is core's own words; one it rewords stops matching and falls
 * through to "could not tell", which only ever holds a removal.
 *
 * 日本語
 * 完全に読み込めてパースもできたが、レコードとしては成立していないサイドカー（sidecar）。
 *
 * それだけを指す: パースできないファイルは、その場書き換え（in-place rewrite）の truncate と write の間に
 * 読んだ場合にも見えるもの — 書き手がそこで止まっている間は、何度尋ねても同じ — であり、
 * レコードのどの接頭辞もパースできない。これは、すべてのサイドカーの書き手が `writeWorktreeSession`
 * （新しいファイルを rename で配置するか、できない場合は書く前に truncate する）を経由するか、
 * ファイル全体を rename で配置する（アーカイブ、アーカイブ解除、セッションのストレージ移動 — このうち
 * デバイスをまたぐときにコピーにフォールバックするものがあり、そのコピーは先に truncate する）ことを
 * 前提にしている。truncate せずにバイトをその場で上書きするツールがあると、2 つのレコードを
 * 別の何かに継ぎ合わせてしまいうる。
 *
 * reason は core 自身の文言。core が言い回しを変えると一致しなくなり「判断できない」側に落ちるが、
 * それは削除を保留させるだけ（安全側）。
 */
function isNoRecord(read: StrictWorktreeSession): boolean {
  return read.state === 'invalid' && read.reason === 'invalid sidecar contents';
}

/**
 * Live sessions whose checkout is this worktree, counted across every
 * registered runtime rather than only the selected one.
 *
 * This is the one place the route reads outside the runtime it resolved, and
 * it is deliberate: a worktree of this repository can host a session that
 * belongs to a *different* registered workspace, and deleting the directory
 * out from under it is exactly the harm the refusal exists to prevent. The
 * selected runtime still decides everything else, and still owns the git
 * invocation.
 *
 * `listManaged` rather than `listAll`, because a workspace that is draining,
 * blocked, or mid-replacement still holds a live bridge with live sessions,
 * and those are the sessions a removal would strand. Ids key the set so the
 * number the user is shown counts each session once.
 *
 * 日本語
 * チェックアウトがこの worktree である実行中セッションの数。選択されたランタイムだけでなく、
 * 登録されたすべてのランタイムを横断して数える。
 *
 * ルートが解決したランタイムの外を読むのはここだけで、意図的である: このリポジトリの worktree は
 * *別の* 登録ワークスペースに属するセッションをホストしうるし、その足元からディレクトリを削除することこそ
 * 拒否が防ぐべき害だからである。それ以外のすべては依然として選択されたランタイムが決め、
 * git の呼び出しもそのランタイムが担う。
 *
 * `listAll` ではなく `listManaged` を使う。ドレイン中・ブロック中・置き換え途中のワークスペースも
 * 生きたブリッジと生きたセッションを持っており、削除で取り残されるのはまさにそのセッションだからである。
 * 集合は ID をキーにするので、ユーザーに見せる数は各セッションを 1 回だけ数える。
 * 【補足】戻り値: sessions は確実にこの worktree にいるセッション数、unknown はサイドカーが読めず
 * 判断できなかったセッション数（どちらかが 1 以上なら削除を拒否する）。
 */
async function countLiveSessionsIn(
  registry: WorkspaceRegistry,
  worktreePath: string,
): Promise<{ sessions: number; unknown: number }> {
  const target = realpathOnDiskOrSelf(worktreePath);
  // Sessions usually carry the very path git listed, so compare the strings
  // before spending a `realpath` syscall on each one.
  // セッションは通常 git が列挙したのと同じパスを持つので、各セッションに `realpath` の
  // システムコールを使う前に文字列を比較する。
  const names = (candidate: string) =>
    candidate === worktreePath || realpathOnDiskOrSelf(candidate) === target;
  const sessionIds = new Set<string>();
  const unknownIds = new Set<string>();
  for (const runtime of registry.listManaged()) {
    let sessions: SessionService | undefined;
    for (const session of runtime.bridge.listWorkspaceSessions(
      runtime.workspaceCwd,
    )) {
      if (session.worktree !== undefined && names(session.worktree.path)) {
        sessionIds.add(session.sessionId);
        continue;
      }
      // A session that moved into a worktree after it started —
      // `enter_worktree` — is recorded in that session's worktree sidecar,
      // not in the bridge's summary of it. The tab reads the sidecar to put
      // the session's chip on this row; a gate that did not would show the
      // session here and then delete its checkout on the first click. Only
      // sessions the bridge says are running get this far, so a sidecar can
      // only add a session that is live, never invent one. The id check
      // keeps a session id from naming a file outside the chats directory,
      // and admits every id the session list reads a transcript — and so a
      // chip — for.
      // 開始後に worktree に移ったセッション（`enter_worktree`）は、ブリッジのセッション概要ではなく
      // そのセッションの worktree サイドカーに記録される。タブはサイドカーを読んでこの行にセッションの
      // チップを表示するので、サイドカーを読まない関門では、セッションをここに表示しておきながら
      // 最初のクリックでそのチェックアウトを削除してしまう。ここまで来るのはブリッジが実行中と言う
      // セッションだけなので、サイドカーが追加できるのは生きているセッションだけで、架空のセッションを
      // 作り出すことはない。ID のチェックは、セッション ID が chats ディレクトリの外のファイルを指さない
      // ようにするもので、セッション一覧がトランスクリプトを読む（＝チップを出す）すべての ID を受け入れる。
      if (
        !isValidSessionId(session.sessionId) &&
        !SIDECAR_SESSION_ID.test(session.sessionId)
      ) {
        continue;
      }
      sessions ??= createWorkspaceRuntimeSessionService(runtime);
      // The strict reader: it never follows a link and never waits on a
      // FIFO, so a planted sidecar can neither point this elsewhere nor hold
      // the request (and the thread pool) open.
      // 厳格な読み取り: リンクを辿らず FIFO で待つこともないので、仕込まれたサイドカーがこれを
      // 別の場所に向けたり、リクエスト（およびスレッドプール）を開いたまま止めたりできない。
      const sidecar = sessions.getWorktreeSessionPathForArchiveState(
        session.sessionId,
        'active',
      );
      let recorded = await readWorktreeSessionStrict(sidecar);
      // Writers replace the file by rename (or, where they cannot, truncate
      // and rewrite it) and clear it by unlink or by renaming it away. A read
      // that overlaps a rename or an unlink finds the file gone or replaced
      // under it — or, from an lstat that caught the old inode with no links
      // left, an unsafe file type. Those answers are about the moment, not
      // the record, so any unreadable answer is asked again before it is
      // allowed to hold a removal anywhere.
      // 書き手はファイルを rename で置き換え（できない場合は truncate して書き直し）、unlink か
      // rename で退避することで消去する。rename や unlink と重なった読み取りは、ファイルが消えたか
      // 差し替わったのを見る — あるいはリンク数 0 の古い inode を捉えた lstat から、安全でない
      // ファイル種別を見る。これらは「その瞬間」についての答えでありレコードについてではないので、
      // 読めないという答えは、削除を保留させる前にもう一度尋ね直す（最大 2 回リトライ）。
      // 【補足】`&&=` は論理 AND 代入。3 回とも「レコード無し」だった場合だけ heldNoRecord が true のまま残る。
      let heldNoRecord = isNoRecord(recorded);
      for (let retry = 0; retry < 2 && recorded.state === 'invalid'; retry++) {
        recorded = await readWorktreeSessionStrict(sidecar);
        heldNoRecord &&= isNoRecord(recorded);
      }
      // A file that parses and holds no record names no worktree, which is
      // also what the session list makes of it: it puts no chip anywhere.
      // パースできてレコードを持たないファイルはどの worktree も指さない。セッション一覧も
      // 同じように解釈し、どこにもチップを置かない。
      if (heldNoRecord) continue;
      // A record that is there but cannot be read might name this worktree:
      // could not look is not nothing there, so it holds the removal as its
      // own warning rather than as a session claimed to be running here.
      // 存在するが読めないレコードは、この worktree を指しているかもしれない: 覗けないことは
      // 何も無いことではないので、ここで実行中と主張するセッションとしてではなく、
      // 独自の警告（unknown）として削除を保留させる。
      if (recorded.state === 'invalid') {
        unknownIds.add(session.sessionId);
        continue;
      }
      // Superseded or not: a worktree reset that could not stop the old
      // session leaves it live inside the checkout, and the tab still shows
      // its chip on this row.
      // 置き換え済み（superseded）かどうかに関係なく: 古いセッションを止められなかった worktree の
      // リセットは、そのセッションをチェックアウト内で生かしたまま残し、タブは依然としてこの行に
      // そのチップを表示する。
      if (recorded.state === 'valid' && names(recorded.session.worktreePath)) {
        sessionIds.add(session.sessionId);
      }
    }
  }
  for (const id of sessionIds) unknownIds.delete(id);
  return { sessions: sessionIds.size, unknown: unknownIds.size };
}

// 【補足】target（クライアント指定のパス）と完全一致する worktree を git の一覧から探す。
// 3 状態の戻り値: undefined = target が不正（400 用）、null = 見つからない（404 用）、それ以外 = 該当エントリ。
// クライアントのパスをそのまま使わず、必ず git の一覧にあるパスに限定するのがセキュリティ上の要点。
async function findWorktree(
  runtime: WorkspaceRuntime,
  target: unknown,
): Promise<GitWorktreeEntry | null | undefined> {
  if (typeof target !== 'string' || !target) return undefined;
  const entries = await listGitWorktrees(
    runtime.workspaceCwd,
    runtime.env.effectiveEnv,
  );
  return entries.find((entry) => entry.path === target) ?? null;
}

/**
 * What two removals have to agree on to be serialised against each other.
 *
 * Not the workspace: two registered workspaces can be two checkouts of one
 * repository, and a prune in either reaches the same registrations. git lists
 * the main worktree first and it is the same entry from anywhere inside, so
 * it names the repository without another git process.
 *
 * 日本語
 * 2 つの削除が互いに直列化されるために一致すべきもの（takePruneTurn のキー）。
 *
 * ワークスペースではない: 2 つの登録ワークスペースが同じリポジトリの 2 つのチェックアウトでありうるし、
 * どちらで prune しても同じ登録群に届く。git はメイン worktree を最初に列挙し、内部のどこから見ても
 * 同じエントリなので、追加の git プロセス無しでリポジトリを特定できる。
 */
async function repositoryKey(runtime: WorkspaceRuntime): Promise<string> {
  const entries = await listGitWorktrees(
    runtime.workspaceCwd,
    runtime.env.effectiveEnv,
  );
  return realpathOrSelf(entries[0]?.path ?? runtime.workspaceCwd);
}

/**
 * Workspace-scoped: every route resolves inside the selected runtime and
 * lists, inspects, or removes worktrees of that workspace's repository only.
 * The single exception is the removal refusal, which counts live sessions
 * across every registered workspace's live bridge — see
 * {@link countLiveSessionsIn}.
 *
 * 日本語
 * ワークスペーススコープ: すべてのルートは選択されたランタイム内で解決し、そのワークスペースの
 * リポジトリの worktree だけを一覧・検査・削除する。唯一の例外は削除の拒否判定で、登録されたすべての
 * ワークスペースの生きたブリッジを横断して実行中セッションを数える — {@link countLiveSessionsIn} を参照。
 */
export function registerWorkspaceQualifiedGitWorktreeRoutes(
  app: Application,
  deps: {
    workspaceRegistry: WorkspaceRegistry;
    sendBridgeError: SendBridgeError;
    mutate: (opts?: { strict?: boolean }) => RequestHandler;
  },
): void {
  // 【補足】worktree 一覧。git の実行に失敗したら available: false の空一覧を返す（エラーにしない）。
  app.get('/workspaces/:workspace/git/worktrees', async (req, res) => {
    const route = 'GET /workspaces/:workspace/git/worktrees';
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    try {
      runtime.generationGuard?.assertOpen();
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      deps.sendBridgeError(res, err, { route });
      return;
    }
    try {
      applyReadHeaders(res);
      const entries = await listGitWorktrees(
        runtime.workspaceCwd,
        runtime.env.effectiveEnv,
      ).catch(() => null);
      if (!entries) {
        res.status(200).json({
          v: 1,
          workspaceCwd: runtime.workspaceCwd,
          available: false,
          worktrees: [],
        });
        return;
      }
      const parsedWorktreeRoot = tryReadRuntimeWorktreeRoot(runtime);
      let managedDir: string | undefined;
      if (parsedWorktreeRoot !== undefined) {
        try {
          managedDir = resolveContainedWorktreeRoot(
            runtime.workspaceCwd,
            parsedWorktreeRoot,
          );
        } catch {
          managedDir = undefined;
        }
      }
      // Listing a repository takes as long as git takes, and the workspace
      // can be replaced meanwhile. Answering then would describe a
      // repository this connection no longer owns.
      // リポジトリの一覧取得は git 次第で時間がかかり、その間にワークスペースが置き換えられうる。
      // その後で応答すると、この接続がもう所有していないリポジトリを説明することになる。
      runtime.generationGuard?.assertOpen();
      res.status(200).json({
        v: 1,
        workspaceCwd: runtime.workspaceCwd,
        available: true,
        worktrees: entries.map((entry) => toWire(entry, runtime, managedDir)),
      });
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      sendGitError(res, err, route, deps.sendBridgeError, runtime.workspaceCwd);
    }
  });

  // 【補足】`?path=` で指定した worktree の作業ツリー状態（ブランチ、各種変更件数、ahead/behind）を返す。
  app.get('/workspaces/:workspace/git/worktrees/status', async (req, res) => {
    const route = 'GET /workspaces/:workspace/git/worktrees/status';
    const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
    if (!runtime) return;
    try {
      runtime.generationGuard?.assertOpen();
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      deps.sendBridgeError(res, err, { route });
      return;
    }
    try {
      applyReadHeaders(res);
      const entry = await findWorktree(runtime, req.query['path']);
      if (entry === undefined) {
        sendError(res, 400, 'invalid_path', 'path query parameter is required');
        return;
      }
      if (entry === null) {
        sendError(
          res,
          404,
          'worktree_not_found',
          'No worktree of this repository has that path',
        );
        return;
      }
      // A broken worktree has no state of its own to report, and probing for
      // it would answer about the main worktree instead — see
      // {@link isReadableCheckout}.
      // 壊れた worktree には報告すべき自身の状態が無く、それを探るとメイン worktree について
      // 答えてしまう — {@link isReadableCheckout} を参照。
      const status = isReadableCheckout(entry)
        ? await getGitWorkingTreeStatus(entry.path, {
            env: runtime.env.effectiveEnv,
          })
        : null;
      runtime.generationGuard?.assertOpen();
      res.status(200).json(
        status
          ? {
              v: 1,
              path: entry.path,
              available: true,
              branch: status.branch,
              detached: status.detached,
              hasHead: status.hasHead,
              staged: status.staged,
              unstaged: status.unstaged,
              untracked: status.untracked,
              conflicted: status.conflicted,
              ahead: status.ahead,
              behind: status.behind,
            }
          : { v: 1, path: entry.path, available: false },
      );
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      // git's stderr names absolute host paths; the destructive route has
      // always redacted it and these two read routes reach the same git.
      // git の stderr にはホストの絶対パスが含まれる。破壊的ルートは常にそれを伏せ字にしてきたし、
      // この 2 つの読み取りルートも同じ git に到達する。
      sendGitError(res, err, route, deps.sendBridgeError, runtime.workspaceCwd);
    }
  });

  // 【補足】worktree 削除ルート。ボディ: path（必須、git の一覧にあるパスと完全一致）、force（任意）。
  // 大まかな流れ:
  //   1. 対象 worktree を特定（400/404）。自前のシールドロックが残っていれば先に解放
  //   2. メイン worktree・登録ワークスペースを含む worktree は常に拒否（409）
  //   3. force でなければ、失われるもの（変更・未マージコミット・進行中操作・サブモジュール・
  //      実行中セッション・ロック）をすべて集め、1 つでもあれば 409 で拒否（クライアントは確認後 force で再送）
  //   4. `git worktree remove` を実行。失敗しても登録が残っていて prunable なら、
  //      他の stale 登録をロックで守ってから `git worktree prune` するフォールバック
  //   5. ディレクトリが残ったか（directoryRemains）を含めて 200 を返す
  app.post(
    '/workspaces/:workspace/git/worktrees/remove',
    deps.mutate({ strict: true }),
    async (req, res) => {
      const route = 'POST /workspaces/:workspace/git/worktrees/remove';
      const runtime = resolveTrustedRuntime(deps.workspaceRegistry, req, res);
      if (!runtime) return;
      try {
        runtime.generationGuard?.assertOpen();
      } catch (err) {
        if (sendGenerationClosedError(res, err)) return;
        deps.sendBridgeError(res, err, { route });
        return;
      }
      const failWithGitError = (err: unknown): void => {
        if (sendGenerationClosedError(res, err)) return;
        sendGitError(
          res,
          err,
          route,
          deps.sendBridgeError,
          runtime.workspaceCwd,
        );
      };
      const body = safeBody(req);
      const force = body['force'] === true;
      let entry: GitWorktreeEntry | null | undefined;
      try {
        entry = await findWorktree(runtime, body['path']);
      } catch (err) {
        failWithGitError(err);
        return;
      }
      if (entry === undefined) {
        sendError(res, 400, 'invalid_path', 'path is required');
        return;
      }
      if (entry === null) {
        sendError(
          res,
          404,
          'worktree_not_found',
          'No worktree of this repository has that path',
        );
        return;
      }
      // A shield lock this route left behind is not a user's lock, and git
      // refuses a locked worktree at every force level while prune skips it.
      // Releasing it is the only way back, so it happens whether or not the
      // request forces — and the mark it suppressed is re-read, because the
      // fallback that clears such an entry is keyed on it.
      //
      // Inside the repository's turn: a release that ran outside one would
      // take a shield another removal is relying on right now, and widen its
      // prune to the bystander that shield is protecting.
      //
      // Keyed lazily: the key costs a listing of its own, and the two paths
      // that serialise are the rare ones. Its failure is a git failure like
      // any other on this route, so it goes out redacted rather than as
      // whatever the framework makes of an unhandled rejection.
      // このルートが残したシールドロックはユーザーのロックではなく、git はロックされた worktree を
      // どの force レベルでも拒否し、prune もそれを飛ばす。解放が唯一の戻り道なので、リクエストが
      // force かどうかに関係なく解放する — そしてそのロックが抑えていたマーク（prunable）を読み直す。
      // そのようなエントリを片付けるフォールバックはそのマークをキーにしているからである。
      //
      // リポジトリの順番の中で行う: 順番の外で解放すると、別の削除が今まさに頼っているシールドを奪い、
      // その prune の範囲を、シールドが守っている無関係のエントリにまで広げてしまう。
      //
      // キーは遅延評価で求める: キーの算出にはそれ自体の一覧取得が必要で、直列化が要る 2 つの経路は
      // まれだからである。その失敗はこのルートの他の git 失敗と同じなので、未処理の拒否（unhandled
      // rejection）をフレームワークがどう扱うかに任せず、伏せ字にして返す。
      // 【補足】`??=`（Null 合体代入）で、最初の呼び出し時だけ repositoryKey を起動し Promise をキャッシュする。
      let repoTurnKeyOnce: Promise<string> | undefined;
      const repoTurnKey = (): Promise<string> =>
        (repoTurnKeyOnce ??= repositoryKey(runtime));
      let prunable = entry.prunable;
      if (isOwnGuardLock(entry)) {
        try {
          await takePruneTurn(await repoTurnKey(), async () => {
            await unlockGitWorktree(
              runtime.workspaceCwd,
              entry.path,
              runtime.env.effectiveEnv,
            ).catch(() => {});
            const refreshed = await findWorktree(runtime, entry.path).catch(
              () => null,
            );
            if (refreshed) prunable = refreshed.prunable;
          });
        } catch (err) {
          failWithGitError(err);
          return;
        }
      }
      // `bare` is redundancy, not a second way in: git prints the bare
      // entry first, which is what makes it main. Cheap to keep on a
      // destructive path, so no test pins it on its own.
      // `bare` は冗長な保険で、別の入口ではない: git は bare エントリを最初に出力し、それがメインと
      // される理由である。破壊的な経路で保持しておくのは安価なので、単独で固定するテストは無い。
      if (entry.isMain || entry.bare) {
        sendError(
          res,
          409,
          'worktree_is_main',
          'The main worktree cannot be removed',
        );
        return;
      }
      // At or under: a workspace rooted in a subdirectory of this worktree
      // goes with it just as surely as one rooted at its top, and this is the
      // gate that exists to stop that.
      // その場所か配下か: この worktree のサブディレクトリをルートとするワークスペースも、最上位を
      // ルートとするワークスペースと同様に確実に一緒に消える。この関門はそれを止めるために存在する。
      const containsWorkspace = (root: string): boolean => {
        const relative = path.relative(
          realpathOnDiskOrSelf(entry.path),
          realpathOnDiskOrSelf(root),
        );
        return relative === '' || staysInside(relative);
      };
      const blockingWorkspace = deps.workspaceRegistry
        .listAllEntries()
        .find((registered) => containsWorkspace(registered.workspaceCwd));
      if (blockingWorkspace) {
        sendError(
          res,
          409,
          'worktree_is_workspace',
          'A registered workspace lives here and cannot be removed from this tab',
          // Named, because the blocking workspace may be rooted below the
          // worktree the request asked about, and then it is not something
          // the caller can work back to from what it sent.
          // 名前を返す。ブロックしているワークスペースはリクエストが尋ねた worktree より下にルートを
          // 持つことがあり、その場合は呼び出し元が送った内容から逆算できないため。
          { workspaceCwd: blockingWorkspace.workspaceCwd },
        );
        return;
      }
      const stillRegistered = async (): Promise<boolean> =>
        (
          await listGitWorktrees(runtime.workspaceCwd, runtime.env.effectiveEnv)
        ).some((left) => left.path === entry.path);
      try {
        // Everything the second click would discard is gathered before any of
        // it is reported. Whichever refusal wins, the user answers it once
        // and `force` then overrides all of them at once — so a lock or a
        // live session reported on its own would hide the uncommitted work
        // behind a sentence that never mentions it.
        // 2 回目のクリックで破棄されるものは、どれかを報告する前にすべて集める。どの拒否が勝っても
        // ユーザーは 1 回答えるだけで、その後 `force` が全部をまとめて上書きする — なので、ロックや
        // 実行中セッションを単独で報告すると、未コミットの作業がそれに一言も触れない文の陰に隠れてしまう。
        if (!force) {
          // A worktree git can no longer reach has no uncommitted work of
          // its own to protect — usually the directory is gone entirely, and
          // where it survives without its gitfile git has stopped treating
          // its contents as a checkout. Asking anyway would answer about the
          // main worktree (see {@link isReadableCheckout}) and refuse this
          // removal over changes that live somewhere else.
          // git がもう到達できない worktree には守るべき自身の未コミット作業が無い — 通常はディレクトリ
          // ごと消えており、gitfile 無しで残っている場合も git はその中身をチェックアウトとして扱うのを
          // やめている。それでも尋ねるとメイン worktree について答えてしまい（{@link isReadableCheckout}
          // を参照）、別の場所にある変更を理由にこの削除を拒否してしまう。
          let changes = 0;
          let statusUnknown = false;
          let operation: string | undefined;
          if (isReadableCheckout(entry)) {
            // `countHiddenUntracked`, because a repository that sets
            // `status.showUntrackedFiles = no` hides those files from git's
            // own safety check as well, and this gate is what is left.
            // `countHiddenUntracked` を指定する。`status.showUntrackedFiles = no` を設定したリポジトリでは
            // それらのファイルが git 自身の安全チェックからも隠れてしまい、残る防御はこの関門だけだから。
            const status = await getGitWorkingTreeStatus(entry.path, {
              countHiddenUntracked: true,
              env: runtime.env.effectiveEnv,
            });
            if (!status) statusUnknown = true;
            else {
              changes =
                status.staged +
                status.unstaged +
                status.untracked +
                status.conflicted;
              // A halted rebase, merge, cherry-pick, revert or bisect can
              // leave every counter at zero and still be work: its state
              // lives in the admin directory the removal deletes.
              // 中断中の rebase・merge・cherry-pick・revert・bisect は、すべてのカウンタを 0 にしたままでも
              // 作業でありうる: その状態は削除によって消される管理ディレクトリ内にあるため。
              operation = status.operation;
            }
          } else if (checkoutIsUnseeable(entry)) {
            statusUnknown = true;
          }
          // A detached worktree is the only thing pointing at its own HEAD.
          // Its commits are not "uncommitted work" and no counter sees them,
          // yet nothing keeps them once the entry goes — which is the one
          // loss here that no amount of looking on disk can undo.
          // detached（ブランチ無し）の worktree は、自身の HEAD を指す唯一の存在である。そのコミットは
          // 「未コミットの作業」ではなくどのカウンタにも映らないが、エントリが消えると何もそれを保持しない
          // — これは、ディスクをどれだけ調べても取り戻せない、ここでの唯一の損失である。
          // 【補足】commitIsReachable で他のブランチ等から到達可能か調べ、不可なら unmergedHead に記録する。
          let unmergedHead: string | undefined;
          if (entry.detached && entry.head) {
            const reachable = await commitIsReachable(
              runtime.workspaceCwd,
              entry.head,
              runtime.env.effectiveEnv,
            ).catch(() => false);
            if (!reachable) unmergedHead = entry.head;
          }
          // What a refusal about something else still has to mention. Not
          // knowing counts too: "could not be checked" is a warning, and
          // returning it on its own here would hide a live session behind it.
          // 別の理由による拒否でも併せて言及しなければならないもの。「わからない」も含む:
          // 「確認できなかった」は警告であり、ここでそれを単独で返すと実行中セッションをその陰に隠してしまう。
          // 【補足】ネストした三項演算子とスプレッドで、該当するキーだけを持つオブジェクトを組み立てている。
          const alsoDiscards = {
            ...(statusUnknown
              ? { statusUnknown: true }
              : changes > 0
                ? { changes }
                : {}),
            ...(operation ? { operation } : {}),
            ...(unmergedHead ? { unmergedHead } : {}),
          };
          // A nested repository goes with the removal whether or not there
          // is a checkout left to ask, and the shape with none is the one
          // git leaves unguarded: it refuses a removal whose
          // `<admin>/<id>/modules` exists only while the checkout is still
          // there, and deletes that directory without a word once it is not.
          // So the admin side is asked first — it is the side the repository
          // is on, and the only one left to ask when the checkout is gone —
          // and `git submodule status` after it, for a submodule that keeps
          // its repository inside its own working directory instead.
          // A probe that fails has not found nothing: a timeout, a corrupt
          // index, a directory it may not read all leave the question open,
          // and a removal on the far side of an open question is exactly the
          // one that deletes a repository nobody named.
          // ネストしたリポジトリは、問い合わせるべきチェックアウトが残っているかどうかに関係なく削除と
          // 一緒に消える。そして残っていない形こそ git が無防備なまま残すもの: git は `<admin>/<id>/modules`
          // を持つ削除を、チェックアウトがまだある間だけ拒否し、無くなった後は何も言わずにそのディレクトリを
          // 削除する。だからまず管理ディレクトリ側を尋ねる — リポジトリがある側であり、チェックアウトが
          // 消えたときに尋ねられる唯一の側だから — そしてその後に `git submodule status` を、自身の
          // 作業ディレクトリ内にリポジトリを持つサブモジュールのために尋ねる。
          // 失敗したプローブは「何も無い」を見つけたわけではない: タイムアウト、壊れたインデックス、
          // 読めないディレクトリはいずれも問いを未解決のまま残し、未解決の問いの向こう側で行う削除こそ、
          // 誰も名指ししていないリポジトリを消してしまうものである。
          // 【補足】NestedRepositoryAnswer は 'present' | 'absent' | 'unknown' の 3 値。
          // probe は例外を 'unknown' に変換する（`as const` でリテラル型として扱わせている）。
          const probe = (
            look: () => Promise<NestedRepositoryAnswer>,
          ): Promise<NestedRepositoryAnswer> =>
            look().catch(() => 'unknown' as const);
          const adminSide = await probe(() =>
            worktreeAdminHoldsModules(
              runtime.workspaceCwd,
              entry.path,
              runtime.env.effectiveEnv,
            ),
          );
          const checkoutSide =
            adminSide === 'present' || !isReadableCheckout(entry)
              ? 'absent'
              : await probe(() =>
                  worktreeHoldsSubmodules(entry.path, runtime.env.effectiveEnv),
                );
          const nestedRepository =
            adminSide === 'present' || checkoutSide === 'present';
          const nestedUnknown =
            !nestedRepository &&
            (adminSide === 'unknown' || checkoutSide === 'unknown');
          // One exit for every refusal, because the invariant is that
          // whichever one answers names everything the second click takes —
          // and a per-branch payload is how a branch comes to forget one.
          // The nested repository is gathered before any of them rather than
          // asked for by the one that wins: a worktree stopped by any gate
          // above never reaches git, and its nested repository goes just the
          // same.
          // すべての拒否の出口を 1 つにする。どれが応答しても、2 回目のクリックで失われるものを
          // すべて名指しするという不変条件があり、分岐ごとのペイロードだと、ある分岐がどれかを
          // 言い忘れる原因になるから。ネストしたリポジトリは、勝った拒否に尋ねさせるのではなく、
          // どの拒否よりも前に集めておく: 上のどの関門で止まった worktree も git に到達しないが、
          // そのネストしたリポジトリは同じように消えるため。
          const refuse = async (
            code: string,
            message: string,
            extra: Record<string, unknown> = {},
          ): Promise<void> => {
            sendError(res, 409, code, message, {
              ...extra,
              ...alsoDiscards,
              ...(nestedRepository ? { submodules: true } : {}),
              ...(nestedUnknown ? { submodulesUnknown: true } : {}),
            });
          };
          // Reads every registered workspace's bridge, so a forced removal
          // never pays for an answer it would ignore.
          // 登録されたすべてのワークスペースのブリッジを読むので、強制削除（force）がどうせ無視する
          // 答えのためにコストを払わないよう、force でない場合だけここで数える。
          const liveSessions = await countLiveSessionsIn(
            deps.workspaceRegistry,
            entry.path,
          );
          if (liveSessions.sessions > 0 || liveSessions.unknown > 0) {
            await refuse(
              'worktree_in_use',
              liveSessions.sessions > 0
                ? 'Sessions are still running in this worktree'
                : 'Could not tell whether a running session is in this worktree',
              {
                sessions: liveSessions.sessions,
                ...(liveSessions.unknown > 0
                  ? { sessionsUnknown: liveSessions.unknown }
                  : {}),
              },
            );
            return;
          }
          // git refuses a locked worktree and says so by naming the override
          // ("use 'remove -f -f' to override or unlock first"). Refusing here
          // instead turns that into the same second click a dirty worktree
          // gets: the listing already carries the lock, so this costs nothing
          // and the alternative is git's sentence with nothing to press.
          // `--force --force` clears a lock on a checkout git can still
          // reach, and on one whose path holds nothing at all — there is
          // nothing left to validate. A dangling symlink is not that: git
          // finds the link and fails on it, so it stays with the shapes
          // below. What it never clears is a directory
          // that outlived its gitfile, and prune skips it for the lock, so
          // reporting *that* as a lock would offer a second click with
          // nowhere to land. Leave it to git and report git's own refusal.
          // git はロックされた worktree を拒否し、上書き方法を示してそれを伝える（"use 'remove -f -f' to
          // override or unlock first"）。代わりにここで拒否すれば、dirty な worktree と同じ「2 回目の
          // クリック」にできる: 一覧には既にロックが載っているのでコストはかからず、そうしなければ押す
          // ボタンの無い git の文章だけになる。
          // `--force --force` は、git がまだ到達できるチェックアウトのロックと、パスに何も無いもの
          // （検証すべきものが残っていない）のロックを解除する。リンク先の無いシンボリックリンクはそうではない:
          // git はリンクを見つけてそこで失敗するので、下の形の側に残る。決して解除できないのは gitfile より
          // 長生きしたディレクトリで、prune もロックのせいでそれを飛ばす。だからそれをロックとして報告すると、
          // 行き場の無い 2 回目のクリックを提示することになる。それは git に任せ、git 自身の拒否を報告する。
          if (
            !isOwnGuardLock(entry) &&
            entry.locked !== undefined &&
            (isReadableCheckout(entry) || pathIsAbsent(entry.path))
          ) {
            await refuse('worktree_locked', 'The worktree is locked', {
              ...(entry.locked
                ? {
                    reason: redactGitMessage(
                      entry.locked,
                      runtime.workspaceCwd,
                    ),
                  }
                : {}),
            });
            return;
          }
          if (unmergedHead) {
            await refuse(
              'worktree_unmerged_commits',
              'No branch keeps the commits this worktree points at',
            );
            return;
          }
          if (changes > 0) {
            await refuse(
              'worktree_dirty',
              'The worktree has uncommitted changes',
            );
            return;
          }
          if (operation) {
            await refuse(
              'worktree_operation_in_progress',
              'A git operation is unfinished in this worktree',
            );
            return;
          }
          if (statusUnknown) {
            await refuse(
              'worktree_status_unknown',
              'The working tree state could not be read',
            );
            return;
          }
          if (nestedRepository || nestedUnknown) {
            // Nothing above refused, so without this the only warning about
            // a repository that is about to be deleted would never render —
            // and the same holds when whether there is one could not be
            // told: the second click is the user's to make, knowing that.
            // 上のどれも拒否しなかったので、これが無いと、削除されようとしているリポジトリについての
            // 唯一の警告が表示されないままになる — そして存在するかどうか判断できなかった場合も同じ:
            // それを知った上で 2 回目のクリックをするかはユーザーが決めることである。
            await refuse(
              'worktree_nested_repository',
              nestedRepository
                ? 'A nested repository would be deleted with this worktree'
                : 'Whether a nested repository would be deleted with this worktree could not be checked',
            );
            return;
          }
        }
        // Every probe above is a git process, and the workspace can be
        // replaced while they run. Asking again here, right before git
        // deletes anything, is what keeps a removal from happening in a
        // repository the request no longer owns; asking only before the
        // answer would report it after the fact.
        // 上のプローブはどれも git プロセスであり、実行中にワークスペースが置き換えられうる。
        // git が何かを削除する直前にここでもう一度確認することで、リクエストがもう所有していない
        // リポジトリで削除が起きるのを防ぐ。応答の前だけで確認すると、事後に報告することになる。
        runtime.generationGuard?.assertOpen();
        try {
          await removeGitWorktree(
            runtime.workspaceCwd,
            entry.path,
            { force },
            runtime.env.effectiveEnv,
          );
        } catch (removeError) {
          // A rejection does not mean nothing happened: git deletes the
          // checkout and drops the registration as two steps, either can
          // fail, and a failed deletion does not stop the drop — so the
          // registration this route removes may already be gone. Ask the
          // listing rather than assume, or a retry of a request that
          // succeeded would answer 404.
          // 拒否（例外）は何も起きなかったことを意味しない: git はチェックアウトの削除と登録の解除を
          // 2 段階で行い、どちらも失敗しうるし、削除が失敗しても登録の解除は止まらない — なので、
          // このルートが外す登録は既に消えているかもしれない。推測せず一覧に尋ねる。そうしないと、
          // 成功したリクエストの再試行に 404 を返してしまう。
          if (await stillRegistered()) {
            // git refuses, at every force level, to remove a registration
            // it has marked prunable — a directory that outlived its gitfile,
            // or a path that is no longer a directory at all; `git worktree
            // prune` is the only command that clears those. It is
            // repository-wide — it
            // drops every registration git has already marked stale — which
            // is why it is the fallback and never the first move. It deletes
            // no files.
            // git は、prunable とマークした登録の削除をどの force レベルでも拒否する — gitfile より
            // 長生きしたディレクトリや、もはやディレクトリですらないパスなど。それを片付けられる
            // コマンドは `git worktree prune` だけ。これはリポジトリ全体に作用する — git が既に stale と
            // マークしたすべての登録を外す — ので、最初の手ではなくフォールバックになっている。
            // ファイルは一切削除しない。
            if (prunable === undefined) {
              // git refused and the registration still stands, so nothing
              // happened. Several of its refusals clear under
              // `--force --force` — a worktree holding initialised
              // submodules is git's own example, and `git status` calls such
              // a worktree clean, so nothing earlier could have caught it.
              // Reported as an unclassified failure the tab can only show,
              // this is a dead end for a removal the daemon can perform.
              //
              // Only for a checkout git can still reach: where
              // `isReadableCheckout` already says it cannot, no force level
              // clears it and a second click would spend itself on the same
              // refusal. That test is about the gitfile's shape, so the one
              // it does not screen out is a gitfile belonging to another
              // repository, which is offered a force that fails.
              // git は拒否し、登録はまだ残っているので、何も起きていない。git の拒否のいくつかは
              // `--force --force` で解除される — 初期化済みのサブモジュールを持つ worktree は git 自身が
              // 挙げる例で、`git status` はそのような worktree をクリーンと言うので、それ以前の段階では
              // 捕まえられなかった。タブが表示するしかない分類不能の失敗として報告すると、デーモンが
              // 実行できる削除にとって行き止まりになってしまう。
              //
              // git がまだ到達できるチェックアウトに限る: `isReadableCheckout` が既に到達できないと言う
              // 場合は、どの force レベルでも解除されず、2 回目のクリックは同じ拒否に費やされるだけ。
              // その判定は gitfile の形についてのものなので、それが除外しないのは別リポジトリに属する
              // gitfile で、その場合は失敗する force が提示される。
              if (!force && isReadableCheckout(entry)) {
                // git's usual reason for refusing a checkout it can reach is
                // a submodule — and the gathering above now asks git's own
                // trigger for that, so reaching here means it answered no and
                // re-asking would only spend another subprocess on a `false`.
                // What is left is a refusal the daemon did not predict, which
                // it can only quote.
                // git がまだ到達できるチェックアウトを拒否する通常の理由はサブモジュールだが、上の収集処理が
                // 既にその git 自身の判定条件を尋ねている。ここに来たということはそれが「いいえ」と答えたので、
                // 尋ね直しても `false` のためにサブプロセスをもう 1 つ使うだけ。残るのはデーモンが予測しなかった
                // 拒否で、デーモンにできるのはそれを引用することだけである。
                // 【補足】force でない場合のみ worktree_remove_refused（409）を返し、クライアントに force での
                // 再試行を促す。force 済みなら下の throw で通常の git エラーとして返す。
                sendError(
                  res,
                  409,
                  'worktree_remove_refused',
                  'git refused to remove this worktree',
                  {
                    detail: gitErrorText(removeError, runtime.workspaceCwd)
                      .message,
                  },
                );
                return;
              }
              throw removeError;
            }
            // One removal at a time per repository: the shield and the
            // dry run that proves it only hold if nothing else is
            // locking, pruning or unlocking underneath them.
            // リポジトリごとに 1 回に 1 つの削除: シールドとそれを証明する dry run は、その下で他の何も
            // ロック・prune・アンロックしていない場合にのみ成り立つ。
            await takePruneTurn(await repoTurnKey(), async () => {
              // `git worktree prune` has no per-path form: it drops every
              // registration git has marked stale, and with each one the admin
              // directory holding that worktree's HEAD and reflog — the last
              // thing pointing at commits nothing else keeps. git skips locked
              // worktrees, so the others are locked for the duration and this
              // becomes the per-path removal the rest of the route is.
              // `git worktree prune` にはパス単位の形が無い: git が stale とマークしたすべての登録を外し、
              // それぞれと一緒に、その worktree の HEAD と reflog を持つ管理ディレクトリも消す — それは、
              // 他に何も保持していないコミットを指す最後のものである。git はロックされた worktree を飛ばすので、
              // 実行中は他のものをロックしておき、これをこのルートの残りと同じパス単位の削除にする。
              // 【補足】held はロックした（シールドした）パスの一覧。finally で必ずアンロックする。
              const held: string[] = [];
              try {
                // Locking makes an entry stop being prunable, so a listing
                // that comes back with nothing new means everything it can see
                // is shielded. Anything that goes stale in between shows up in
                // the next pass.
                // ロックするとエントリは prunable でなくなるので、新しいものが何も返ってこない一覧は、
                // 見えるものすべてがシールドされたことを意味する。その間に stale になったものは
                // 次のパスで現れる（最大 3 パス）。
                let covered = false;
                for (let pass = 0; pass < 3 && !covered; pass += 1) {
                  const exposed = (
                    await listGitWorktrees(
                      runtime.workspaceCwd,
                      runtime.env.effectiveEnv,
                    )
                  ).filter(
                    (other) =>
                      other.prunable !== undefined &&
                      !samePath(other.path, entry.path),
                  );
                  if (exposed.length === 0) {
                    covered = true;
                    break;
                  }
                  for (const other of exposed) {
                    try {
                      await lockGitWorktree(
                        runtime.workspaceCwd,
                        other.path,
                        PRUNE_GUARD_REASON,
                        runtime.env.effectiveEnv,
                      );
                    } catch {
                      // The user asked about this worktree, not that one.
                      // ユーザーが尋ねたのはこの worktree であって、あちらではない
                      // （他の worktree のロック失敗ではなく、元の削除エラーを返す）。
                      throw removeError;
                    }
                    held.push(other.path);
                  }
                }
                if (!covered) throw removeError;
                // The listing is not the same set as what prune drops: a
                // registration whose gitdir file is missing or empty is invisible
                // to it and cannot be locked either, yet prune takes it — and
                // with it the last anchor for commits nothing else keeps. git's
                // own dry run is the complete answer, so the shield is proven
                // against that: exactly one entry left to drop, and it is the
                // one that was asked for.
                // 一覧は prune が外す集合と同じではない: gitdir ファイルが無いか空の登録は一覧から見えず、
                // ロックもできないが、prune はそれを外す — それと一緒に、他に何も保持していないコミットの
                // 最後の拠り所も。git 自身の dry run が完全な答えなので、シールドはそれに対して証明する:
                // 外されるエントリが残りちょうど 1 つで、それが要求されたものであること。
                const wouldDrop = await dryRunGitWorktreePrune(
                  runtime.workspaceCwd,
                  runtime.env.effectiveEnv,
                );
                // One entry, and it is this one: a count alone would let a
                // prune that no longer names the requested worktree take some
                // bystander instead and report it as this removal.
                // 1 件で、かつそれがこのエントリであること: 件数だけだと、要求された worktree をもう
                // 指さない prune が代わりに無関係のエントリを外し、それをこの削除として報告してしまう。
                if (
                  wouldDrop.length !== 1 ||
                  wouldDrop[0].worktreePath === null ||
                  !samePath(wouldDrop[0].worktreePath, entry.path)
                ) {
                  throw removeError;
                }
                runtime.generationGuard?.assertOpen();
                await pruneGitWorktrees(
                  runtime.workspaceCwd,
                  runtime.env.effectiveEnv,
                );
              } finally {
                for (const shielded of held) {
                  await unlockGitWorktree(
                    runtime.workspaceCwd,
                    shielded,
                    runtime.env.effectiveEnv,
                  ).catch(() => {
                    // Left locked with a reason that names this route, which
                    // the next removal of that entry recognises and releases —
                    // git itself would refuse it at every force level.
                    // このルートを名指しする理由文字列付きでロックされたまま残る。そのエントリを次に
                    // 削除するときにそれと認識して解放する — git 自身はどの force レベルでも拒否するので。
                  });
                }
              }
            });
            // git never marks a locked worktree prunable, so prune clears
            // what the listing showed — but the listing is a snapshot, and a
            // lock taken since then would make prune skip this one silently.
            // Confirm the registration actually went rather than inferring it
            // from prune having run: reporting a removal that did not happen
            // is the failure this route inherited and is not about to repeat.
            // git はロックされた worktree を prunable とマークしないので、prune は一覧が示したものを
            // 片付ける — ただし一覧はスナップショットであり、その後にロックが取られると prune は
            // これを黙って飛ばす。prune が実行されたことから推測せず、登録が実際に消えたことを確認する:
            // 起きていない削除を報告することは、このルートが受け継いだ失敗であり、繰り返すつもりはない。
            if (await stillRegistered()) throw removeError;
          }
        }
        // Removal is not all-or-nothing. git deletes the checkout first and
        // drops the registration second, and it drops it even when the
        // deletion failed — a read-only subtree, a file another process holds
        // open — while the prune fallback deletes no files at all. Both land
        // here, registration gone and something still at the path, and the
        // confirmation the user answered promised the directory would go. Say
        // which one happened instead of letting that promise stand — and say
        // it whenever the daemon cannot prove otherwise, since the case it
        // cannot see is exactly the one where a whole checkout survives.
        // Six git subprocesses have run since the guard was last asked, and
        // the workspace can be replaced in that time. Answering then would
        // report a deletion to a connection that no longer owns the
        // repository it happened in.
        // 削除はオール・オア・ナッシングではない。git はまずチェックアウトを削除し、次に登録を外すが、
        // 削除が失敗しても（読み取り専用のサブツリーや、他のプロセスが開いているファイルなど）登録は
        // 外す — 一方 prune のフォールバックはファイルを一切削除しない。どちらもここに来て、登録は消え、
        // パスには何かが残っている。ユーザーが答えた確認ダイアログはディレクトリが消えると約束したので、
        // その約束をそのままにせず、どちらが起きたかを伝える — そしてデーモンが反証できない限り常に伝える。
        // デーモンが見えないケースこそ、チェックアウト全体が生き残るケースだからである。
        // 前回ガードを確認してから git のサブプロセスが 6 つ実行されており、その間にワークスペースが
        // 置き換えられうる。その後で応答すると、削除が起きたリポジトリをもう所有していない接続に
        // 削除を報告することになる。
        // 【補足】ディレクトリが消えた場合のみ、カスタム worktree ルート用に追加した `info/exclude` の
        // ルールを後片付けする（GitWorktreeService.removeCustomWorktreeExcludeRule）。
        const remains = somethingRemainsAt(entry.path);
        if (!remains) {
          const parsedWorktreeRoot = tryReadRuntimeWorktreeRoot(runtime);
          if (parsedWorktreeRoot && !parsedWorktreeRoot.isDefault) {
            try {
              const managedDir = resolveContainedWorktreeRoot(
                runtime.workspaceCwd,
                parsedWorktreeRoot,
              );
              const removedSlug = managedSlug(entry, managedDir);
              if (removedSlug) {
                await new GitWorktreeService(runtime.workspaceCwd, {
                  worktreeRoot: parsedWorktreeRoot.normalized,
                }).removeCustomWorktreeExcludeRule(removedSlug);
              }
            } catch {
              // Best-effort cleanup of the per-checkout exclude entry.
              // チェックアウトごとの exclude エントリの後片付けはベストエフォート（失敗しても無視）。
            }
          }
        }
        runtime.generationGuard?.assertOpen();
        res.status(200).json({
          removed: true,
          path: entry.path,
          ...(remains ? { directoryRemains: true } : {}),
        });
      } catch (err) {
        failWithGitError(err);
      }
    },
  );
}
