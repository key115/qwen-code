/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-pr prepare`: check that a PR can be watched and fixed from
// here, then give it a pushable worktree and a state file. Re-running it in
// the session that owns the watch reports the existing state, so a watch
// resumes without losing its cursor or work in progress.
// qwen autofix-pr prepare は、この場所から PR の監視と修正ができるかを調べ、プッシュ可能な作業ツリーと状態ファイルを用意する。
// 所有セッションから再実行すると既存状態を報告し、カーソルや進行中の作業を失わず監視を再開できる。

// 【補足】このファイルの役割: `qwen autofix-pr prepare <pr> --repo <owner>/<repo>` サブコマンド。
// /autofix-pr スキルが PR の監視を開始（または再開）するときに最初に呼ぶ。主な処理:
// 1. 適格性チェック（eligibilityError）: PR が OPEN か、ブランチ名が安全か、閲覧者にプッシュ権限があるか。
// 2. PR 作成者の権限確認（authorCanPush）: 信頼できない第三者の PR のコードを利用者の認証情報の下で
//    実行しないための安全策（設計第 8 節）。
// 3. リモート解決（remotesFor / pushTargetFor）: `git remote -v` からフェッチ元とプッシュ先を決める。
// 4. 専用 git worktree とブランチの作成、または --in-place なら利用者のチェックアウトをそのまま使う。
// 5. 状態ファイル（state.ts の AutofixPrState）を書き込み、結果を JSON 1 行で標準出力に報告（report）。
// 既存の監視があれば「再開（resumed: true）」として扱い、--take-over で他セッションから所有権を移せる。
// pushTargetFor() は push.ts の liveDestination() からも呼ばれ、プッシュ先が変わっていないかの再検証に使われる。

import type { CommandModule } from 'yargs';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { realpathNearestExisting } from '@qwen-code/qwen-code-core/utils/paths.js';
import { isWithinRoot } from '../../config/path-comparison.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  currentUser,
  ensureAuthenticated,
  gh,
  isOwnerRepo,
  resolveGhHost,
  setGhHost,
} from '../review/lib/gh.js';
import { git, gitOpt, refExists } from '../review/lib/git.js';
import { matchRemotes } from '../review/lib/remote-match.js';
import { redirectedAncestor } from '../review/lib/worktree.js';
import {
  assertOwnedBySession,
  assertTreeHasNoWatchFiles,
  assertWatchFilesNotTracked,
  autofixPrPaths,
  currentSessionId,
  ghNotFound,
  historyPath,
  isBranchName,
  isCommandSafeName,
  isTakeOver,
  cloneWorktreeRoots,
  findWatchRoot,
  vouchedScanRoots,
  readHistory,
  readState,
  repoRoot,
  repositoryMismatchMessage,
  watchRoot,
  requireState,
  sameRepository,
  withKnownHead,
  withWatchLock,
  writeAnchor,
  writeState,
  type AutofixPrHistory,
  type AutofixPrState,
} from './state.js';
import { assertNoFixInFlight, clearAbandonedFix } from './fix.js';
import { checkoutHoldsWork, isAncestor, networkGit } from './worktree.js';
import { AutofixPrRefusal } from './refusal.js';

// 【補足】`gh pr view --json <PR_FIELDS>` の応答形状。JSON.parse の結果を `as PrView` で型付けしているだけで、
// 実行時の型検証はしない（gh の出力を信頼する前提）。
export interface PrView {
  number: number;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  url: string;
  isDraft: boolean;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isCrossRepository: boolean;
  maintainerCanModify: boolean;
  headRepository: { name: string } | null;
  headRepositoryOwner: { login: string } | null;
  author: { login: string } | null;
}

export interface RepoView {
  viewerPermission: string | null;
  defaultBranchRef: { name: string } | null;
}

const PR_FIELDS =
  'number,state,url,isDraft,headRefName,headRefOid,baseRefName,' +
  'isCrossRepository,maintainerCanModify,headRepository,headRepositoryOwner,author';

// 【補足】GitHub のリポジトリ権限（viewerPermission）のうち、プッシュ可能とみなす値。READ / TRIAGE は不可。
const WRITE_PERMISSIONS = new Set(['WRITE', 'MAINTAIN', 'ADMIN']);

/** Why this PR cannot be watched and pushed to by `viewer`, or null. */
// viewer がこの PR を監視しプッシュできない理由を返す。
// 可能なら null。
// 【補足】判定の順序: PR の状態 → head リポジトリの存在 → head/base ブランチ名の安全性 →
// 既定ブランチへの直接プッシュ禁止 → プッシュ権限。
// 権限は「同一リポジトリの PR ならリポジトリへの書き込み権限」「フォークからの PR ならフォーク所有者本人か、
// 書き込み権限＋『メンテナーによる編集を許可（maintainerCanModify）』」のいずれかが必要。
export function eligibilityError(
  pr: PrView,
  repo: RepoView,
  viewer: string,
): string | null {
  if (pr.state !== 'OPEN') {
    return `PR #${pr.number} is ${pr.state.toLowerCase()}; autofix needs an open PR.`;
  }
  if (!pr.headRepository || !pr.headRepositoryOwner) {
    return `PR #${pr.number}'s head repository no longer exists.`;
  }
  if (!isBranchName(pr.headRefName)) {
    return `PR #${pr.number}'s head branch ${JSON.stringify(pr.headRefName)} is not a name autofix can hand to git.`;
  }
  // The round's brief has the fix agent merge the base by name.
  // この周期の依頼文では、修正エージェントが名前を指定してベースブランチをマージする。
  if (!isBranchName(pr.baseRefName) || !isCommandSafeName(pr.baseRefName)) {
    return `PR #${pr.number}'s base branch ${JSON.stringify(pr.baseRefName)} cannot be named in a command as it is.`;
  }
  if (!pr.isCrossRepository && pr.headRefName === repo.defaultBranchRef?.name) {
    return `PR #${pr.number}'s head is the default branch (${pr.headRefName}); autofix never pushes there.`;
  }
  const canWrite = WRITE_PERMISSIONS.has(repo.viewerPermission ?? '');
  if (!pr.isCrossRepository) {
    return canWrite
      ? null
      : `${viewer} cannot push to this repository (permission: ${repo.viewerPermission ?? 'none'}).`;
  }
  if (pr.headRepositoryOwner.login === viewer) return null;
  if (canWrite && pr.maintainerCanModify) return null;
  return `${viewer} cannot push to the fork ${pr.headRepositoryOwner.login}/${pr.headRepository.name}: the PR does not allow edits from maintainers.`;
}

// 【補足】リモートが見つからない場合のプッシュ先 URL を組み立てる。protocol は `gh config get git_protocol` の値
// （https / ssh）。例: pushUrl('github.com', 'o', 'r', 'ssh') → 'git@github.com:o/r.git'。
export function pushUrl(
  host: string,
  owner: string,
  repo: string,
  protocol: string,
): string {
  if (protocol !== 'ssh') return `https://${host}/${owner}/${repo}.git`;
  // The scp-like form has no port: git would read `host:8443:owner/repo`
  // as host `host` and path `8443:owner/repo`.
  // scp 風の書式はポート番号を持たない。
  // git は host:8443:owner/repo をホスト host、パス 8443:owner/repo として解釈する。
  return host.includes(':')
    ? `ssh://git@${host}/${owner}/${repo}.git`
    : `git@${host}:${owner}/${repo}.git`;
}

// 【補足】`git remote -v` の出力から、指定リポジトリをフェッチ元とするリモートがちょうど 1 つならその名前を返す。
// 0 個や複数個（どれを使うべきか曖昧）なら null。matchRemotes は review/lib/remote-match.ts の照合関数。
function onlyRemote(
  remoteV: string,
  owner: string,
  repo: string,
  host: string,
): string | null {
  const { matched } = matchRemotes(remoteV, { owner, repo, host });
  return matched.length === 1 ? matched[0] : null;
}

/**
 * Where pushes to the head repository go: the one local remote that fetches
 * from it, when every URL that remote pushes to names it as well, else the
 * repository's URL. `matchRemotes` reads the fetch side only, and a remote
 * may push elsewhere — through its own `pushurl`, or through a second `url`
 * entry, which git fetches from the first of and pushes to all of. Each
 * effective push URL is judged by the same matcher that chose the remote.
 */
// 先端側リポジトリへのプッシュ先。
// そのリポジトリからフェッチするローカルリモートが一意で、すべてのプッシュ URL も同じリポジトリならそれを使い、それ以外はリポジトリの URL を使う。
// matchRemotes が見るのはフェッチ元だけで、専用の pushurl や複数の url でプッシュ先が異なることがある。
// 複数の url の場合 git は最初のものから取得しすべてへプッシュするため、実際に使われる各プッシュ URL も同じ照合処理に通す。
export function pushTargetFor(
  remoteV: string,
  host: string,
  owner: string,
  repo: string,
): string {
  const remote = onlyRemote(remoteV, owner, repo, host);
  if (remote !== null && remotePushesTo(remote, host, owner, repo)) {
    return remote;
  }
  return pushUrl(
    host,
    owner,
    repo,
    gh('config', 'get', 'git_protocol', '-h', host),
  );
}

function remotePushesTo(
  remote: string,
  host: string,
  owner: string,
  repo: string,
): boolean {
  const pushUrls = gitOpt('remote', 'get-url', '--push', '--all', remote);
  if (pushUrls === null) return false;
  const urls = pushUrls
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return (
    urls.length > 0 &&
    urls.every((url) =>
      // The matcher reads `<name>\t<url> (fetch)` lines; one line per push
      // URL asks it the same question about each destination.
      // 照合処理は名前、タブ、URL、(fetch) という形式の行を読む。
      // プッシュ URL ごとにその形式の行を作り、各宛先を同じ基準で判断する。
      matchRemotes(`${remote}\t${url} (fetch)`, {
        owner,
        repo,
        host,
      }).matched.includes(remote),
    )
  );
}

/**
 * Whether the PR's author could push to the base repository: the user, or
 * someone with write access. Anyone else's PR is never watched: verifying a
 * fix runs its code with the user's credentials in reach (design Section 8).
 */
// PR の作成者がベースリポジトリへプッシュできるかを調べる。
// 利用者本人か書き込み権限のある人が対象。
// 修正の検証では利用者の認証情報が届く環境で PR のコードを実行するため、その他の人の PR を継続監視しない（設計第8節）。
function authorCanPush(slug: string, author: string, viewer: string): boolean {
  if (!author) return false;
  if (author === viewer) return true;
  try {
    const permission = gh(
      'api',
      `repos/${slug}/collaborators/${encodeURIComponent(author)}/permission`,
      '--jq',
      '.permission',
    );
    return permission === 'admin' || permission === 'write';
  } catch (err) {
    // Not a collaborator: GitHub answers 404. Anything else — a rate
    // limit, the network — says nothing of the author, and must not pass
    // for a no: a resume would end a watch over it.
    // コラボレーターでなければ GitHub は 404 を返す。
    // レート制限やネットワーク障害など他の結果は作成者の権限を示さない。
    // 再開時に監視を誤って終了しないよう、それらを権限なしと扱わない。
    if (ghNotFound(err)) return false;
    const text = `${(err as Error).message}\n${String((err as { stderr?: unknown }).stderr ?? '')}`;
    throw new Error(
      `could not ask GitHub whether ${author} can push to ${slug}; try again: ${text.trim().split('\n').at(-1) ?? ''}`,
    );
  }
}

// 【補足】prepare の結果をスキルへ JSON 1 行で伝える。extra には resumed / inPlace / tookOver / wasEnded や
// localCopy() の結果（利用者のローカルブランチに未プッシュ作業があるか）を含める。
// `Record<string, unknown>` は「任意の文字列キーと任意型の値を持つオブジェクト」（Java の Map<String, Object> 相当）。
function report(state: AutofixPrState, extra: Record<string, unknown>): void {
  writeStdoutLine(
    JSON.stringify({
      worktreePath: state.worktreePath,
      branch: state.branch,
      headSha: state.lastKnownHeadSha,
      headRefName: state.headRefName,
      baseRefName: state.baseRefName,
      pushTarget: state.pushTarget,
      viewer: state.viewer,
      prAuthor: state.prAuthor,
      sessionId: state.sessionId,
      host: state.host,
      preparedAt: state.preparedAt ?? null,
      authorCanPush: state.authorCanPush ?? false,
      ...extra,
    }),
  );
}

/**
 * What the user's own copy of the watch's head branch holds, as the report
 * says it: commits the PR does not have, uncommitted work in a checkout of
 * that copy, and whether any of it could not be read — never a "no" that
 * only means git could not answer. Only a local branch whose upstream is the
 * head branch on the push remote counts as that copy.
 */
// 利用者が持つ監視対象の先端ブランチのローカルコピーについて、PR にないコミット、チェックアウト内の未コミット作業、読み取れなかった情報を報告する。
// git が判定できなかっただけで「作業なし」とはしない。
// プッシュ先リモートの先端ブランチを上流にしているローカルブランチだけが該当する。
// 【補足】`Pick<T, 'a' | 'b'>` は型 T から指定プロパティだけを抜き出す TS のユーティリティ型。
// 呼び出し側は完全な状態でなくても、必要な 3 項目さえ持つオブジェクトを渡せる。
function localCopy(
  state: Pick<
    AutofixPrState,
    'headRefName' | 'pushTarget' | 'lastKnownHeadSha'
  >,
): {
  localUnpushedCommits: number;
  localUncommittedChanges: boolean;
  localWorkUnknown: boolean;
} {
  const upstream = gitOpt(
    'for-each-ref',
    '--format=%(upstream:short)',
    `refs/heads/${state.headRefName}`,
  );
  if (upstream !== `${state.pushTarget}/${state.headRefName}`) {
    return {
      localUnpushedCommits: 0,
      localUncommittedChanges: false,
      localWorkUnknown: false,
    };
  }
  // A head this clone does not have — pushed from another one — is unreadable
  // here, and a zero would read as "nothing unpushed".
  // 他のクローンからプッシュされたなど、手元にない先端はここでは解析できない。
  // ゼロとすると未プッシュの作業がないように見えてしまう。
  const unpushed = gitOpt(
    'rev-list',
    '--count',
    `refs/heads/${state.headRefName}`,
    '--not',
    state.lastKnownHeadSha,
  );
  const checkouts = worktreeCheckouts(state.headRefName);
  const work = checkouts?.map(checkoutHoldsWork) ?? null;
  return {
    localUnpushedCommits: unpushed === null ? 0 : Number(unpushed),
    localUncommittedChanges: work?.some((held) => held === true) ?? false,
    localWorkUnknown:
      unpushed === null || work === null || work.some((held) => held === null),
  };
}

/**
 * Paths of this clone's worktrees that have `branch` checked out: the copies
 * the user may be working in, or null when git cannot list them.
 */
// このクローンのうち branch をチェックアウトしている作業ツリーのパス。
// 利用者が作業中かもしれないコピーであり、git で列挙できなければ null。
function worktreeCheckouts(branch: string): string[] | null {
  // `-z` keeps a path git would otherwise C-quote, which `git -C` then
  // cannot open. Git before 2.36 has no `-z`; the line form still answers,
  // and a path it quotes reads as unknown rather than as no work.
  // git が C 形式で引用したパスは git -C でそのまま開けないため、-z で元のパスを保持する。
  // Git 2.36 より前には -z がなく行単位の出力を使うが、その場合に引用されるパスは作業なしとせず、不明とする。
  const z = gitOpt('worktree', 'list', '--porcelain', '-z');
  if (z !== null) return parseWorktrees(z.split('\0'), branch);
  const plain = gitOpt('worktree', 'list', '--porcelain');
  return plain === null ? null : parseWorktrees(plain.split('\n'), branch);
}

/** `git worktree list --porcelain` records, split into fields. */
// git worktree list --porcelain のレコードをフィールドに分割する。
// 【補足】porcelain 出力は「worktree <path>」「HEAD <sha>」「branch refs/heads/<name>」の行が並び、
// 空行（-z 時は空フィールド）でレコードが区切られる。branch 行が対象ブランチのレコードの path を集める。
function parseWorktrees(fields: string[], branch: string): string[] {
  const paths: string[] = [];
  let worktree: string | null = null;
  for (const field of fields) {
    if (field === '') {
      worktree = null;
    } else if (field.startsWith('worktree ')) {
      worktree = field.slice('worktree '.length);
    } else if (worktree !== null && field === `branch refs/heads/${branch}`) {
      paths.push(worktree);
    }
  }
  return paths;
}

/**
 * The clone's remote for the PR's repository and the target its head is
 * pushed to, from `git remote -v` — never from a state file, which the code
 * a round runs can reach.
 */
// PR のリポジトリを指すクローンのリモートと先端ブランチのプッシュ先は git remote -v から取得する。
// 周期中に動くコードが書き換え得る状態ファイルには依存しない。
function remotesFor(
  host: string,
  owner: string,
  repo: string,
  headOwner: string,
  headName: string,
): { remote: string; pushTarget: string } {
  const remoteV = git('remote', '-v');
  const remote = onlyRemote(remoteV, owner, repo, host);
  if (!remote) {
    throw new Error(
      `no single git remote here serves ${host}/${owner}/${repo}; autofix needs a clone of the PR's repository.`,
    );
  }
  // The brief names it in the fix agent's merge command.
  // 修正エージェントのマージコマンドに使う名前を依頼文に載せる。
  if (!isBranchName(remote) || !isCommandSafeName(remote)) {
    throw new Error(
      `the remote ${JSON.stringify(remote)} cannot be named in a command as it is; rename it (\`git remote rename\`) to watch this PR.`,
    );
  }
  return {
    remote,
    pushTarget: pushTargetFor(remoteV, host, headOwner, headName),
  };
}

export interface PrepareArgs {
  pr: number;
  repo: string;
  host?: string;
  /** Move a watch another session owns to this one (`--take-over`). */
  // 他のセッションが所有する監視をこのセッションに移す（--take-over）。
  takeOver?: boolean;
  /** Fix in the user's own checkout of the head branch (`--in-place`). */
  // 利用者自身の、先端ブランチをチェックアウトした作業場所で修正する（--in-place）。
  inPlace?: boolean;
  /** With `--in-place`: consent to scheduled rounds (`--watch`). */
  // --in-place を使うときの、定期的な処理への同意（--watch）。
  watch?: boolean;
}

/**
 * A daemon session runs the fix agent's commands only inside the session's own
 * working directory or a worktree that session owns, so a worktree outside it
 * can be created but never used: no test, no commit, no push. Refuse before a
 * fresh start creates anything, and before a resume reports that same
 * worktree as ready.
 */
// デーモンセッションが修正エージェントのコマンドを実行できるのは、自身の作業ディレクトリかそのセッションが所有する作業ツリー内だけ。
// 範囲外に作業ツリーを作れてもテスト、コミット、プッシュはできないため、新規作成より前、既存の作業ツリーを利用可能と報告するより前に拒否する。
// 【補足】QWEN_CODE_SERVE=1 は `qwen serve`（デーモン）配下で動いていることを示す環境変数。
// 通常の対話 CLI ではこの制限は無いので即 return する。realpathNearestExisting() は、まだ存在しない
// パスでも存在する最も近い祖先までシンボリックリンクを解決した実パスを返す（core の utils/paths.ts）。
function assertSessionCanRunWorktree(root: string, worktreePath: string): void {
  if (process.env['QWEN_CODE_SERVE'] !== '1') return;
  const sessionDir = realpathNearestExisting(process.cwd());
  if (isWithinRoot(realpathNearestExisting(worktreePath), sessionDir)) return;
  throw new Error(
    `${worktreePath} is outside this session's working directory ` +
      `(${sessionDir}): the daemon runs the fix agent's commands only there, ` +
      `so a watch here could never run its checks, commit or push. Prepare the ` +
      `PR from ${root}, where the worktree is inside the session's directory.`,
  );
}

/**
 * Reconcile a PR's history across the clone on a fresh prepare (a new watch or
 * a relocation). Several worktrees may hold a history — one per hop, including
 * the destination's own when a watch returns to a root it left — so the settled
 * lists (handled comments, posted replies, spent checks/reruns) are unioned
 * across every copy: a first-match would import a stale copy and re-answer what
 * a later hop handled, and skipping the destination's copy would lose what a
 * later hop settled on a return. The pending lists (holds, deferred runs,
 * announced posts) are settlement state, not a union: they come from the most
 * recently written copy, and a hold whose floor was already spent is dropped,
 * so a relocation never resurrects a hold a later watch spent (`keepHistory`
 * avoids merging these back for the same reason). Only JSON metadata is read;
 * no git command runs in a discovered worktree.
 */
// 新しい監視や移行先で prepare する際は、クローン全体から PR の履歴を照合する。
// 移行のたびに別の作業ツリーに履歴が残り、以前のルートに戻るときは移行先自身にも履歴がある。
// 対応済みコメント、投稿済み返信、使用済みの修正・再実行枠などの確定済み一覧は全コピーの和集合にする。
// 最初の一致だけだと古い履歴で再返信し、移行先のコピーを飛ばすと後から確定した履歴を失う。
// 保留中の枠、延期した実行、通知した投稿は寄せ集めず、最後に書かれたコピーの状態を使う。
// 基準となる実行の枠が消費済みならその保留は外す（keepHistory でも同じ理由で再統合しない）。
// 読むのは JSON メタデータだけで、見つけた作業ツリーで git は動かさない。
function reconcileHistory(
  prNumber: number,
  repository: { host: string; owner: string; repo: string },
  local: AutofixPrHistory | null,
  localRoot: string,
): AutofixPrHistory | null {
  // 【補足】`new Set([...a, ...b])` を再び配列に展開することで重複を除いた和集合を作る。
  // copies には「このルートの履歴」と「同じクローンの他の作業ツリーにある履歴」を集め、
  // 確定済み一覧は和集合、保留中の一覧と handledConflictSha は最も新しい（mtime が最大の）コピーから採る。
  const union = (a: string[] = [], b: string[] = []) => [
    ...new Set([...a, ...b]),
  ];
  const copies: Array<{ history: AutofixPrHistory; mtimeMs: number }> = [];
  const consider = (h: AutofixPrHistory | null, path: string) => {
    if (!h || !sameRepository(h, repository)) return;
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      // An unreadable mtime only loses the recency tie-break.
      // 更新時刻を読めなければ、新しさで優先順位を決められないだけ。
    }
    copies.push({ history: h, mtimeMs });
  };
  consider(local, historyPath(autofixPrPaths(localRoot, prNumber), repository));
  const exclude = realpathNearestExisting(localRoot);
  for (const root of vouchedScanRoots(cloneWorktreeRoots())) {
    if (realpathNearestExisting(root) === exclude) continue;
    const path = historyPath(autofixPrPaths(root, prNumber), repository);
    let h: AutofixPrHistory | null = null;
    try {
      h = readHistory(path);
    } catch {
      continue;
    }
    consider(h, path);
  }
  if (copies.length === 0) return null;
  let merged: AutofixPrHistory = { ...copies[0]!.history };
  for (const { history } of copies.slice(1)) {
    merged = {
      ...merged,
      handledCommentIds: union(
        merged.handledCommentIds,
        history.handledCommentIds,
      ),
      postedCommentIds: union(
        merged.postedCommentIds,
        history.postedCommentIds,
      ),
      handledChecks: union(merged.handledChecks, history.handledChecks),
      rerunChecks: union(merged.rerunChecks, history.rerunChecks),
    };
  }
  const newest = copies.reduce((a, b) =>
    b.mtimeMs > a.mtimeMs ? b : a,
  ).history;
  const settledFloors = new Set(merged.rerunChecks ?? []);
  return {
    ...merged,
    // The conflict marker is a scalar settlement, not an accumulating list:
    // the most recent copy wins, so a stale main-root marker cannot override a
    // newer linked-root settlement (which would re-fix a conflict already left
    // to a human).
    // 競合マーカーは累積する一覧ではなく、確定した単一値。
    // 最も新しいコピーを選ぶ。
    // メイン側の古いマーカーがリンク先の新しい解決結果を上書きし、すでに人に委ねた競合を再度修正するのを防ぐ。
    handledConflictSha: newest.handledConflictSha ?? null,
    heldChecks: (newest.heldChecks ?? []).filter(
      (hold) => !settledFloors.has(hold.replace(/^\d+:/, '')),
    ),
    deferredRuns: newest.deferredRuns ?? [],
    pendingPosts: newest.pendingPosts ?? [],
  };
}

/**
 * `prepare --in-place`: the user's own checkout of the PR head branch is
 * the workspace — no worktree and no branch of the watch's own. Every
 * precondition is checked before anything is written; the checkout is
 * never repaired into shape, and nothing it holds is ever discarded.
 */
// prepare --in-place は、利用者自身の PR 先端ブランチのチェックアウトを作業場所にする。
// 監視専用の作業ツリーやブランチは作らない。
// 書き込み前に前提をすべて確認し、自動で状態を修復したり利用者の作業を破棄したりしない。
// 【補足】in-place 版 prepare の流れ:
// 1. セッションの位置とチェックアウトの位置関係を検査（デーモン配下なら最上位がセッションのディレクトリ内）。
// 2. 監視ファイル置き場がシンボリックリンク経由でないか、監視ファイルが git 管理下にないかを確認。
// 3. 既存の監視があれば「同じ PR・同じリポジトリ・同じチェックアウトの in-place 監視」に限り再開を許す。
// 4. GitHub で PR の適格性と作成者の権限を確認し、リモートとプッシュ先を解決。
// 5. HEAD が PR の head ブランチで、その上流が <pushTarget>/<branch> であることを要求（自動では直さない）。
// 6. 再開なら非公開 ref へフェッチして状態を更新、新規なら未コミット変更が無くローカル先端が PR 先端以前で
//    あることを確認した上で、ロック内で状態ファイルを新規作成する。
function runInPlacePrepare(
  args: PrepareArgs,
  owner: string,
  repoName: string,
  host: string,
): void {
  const prNumber = args.pr;
  // The checkout the session sits in.
  // このセッションがいるチェックアウト。
  const checkout = git('rev-parse', '--show-toplevel');
  const sessionDir = realpathNearestExisting(process.cwd());
  const checkoutReal = realpathNearestExisting(checkout);
  if (process.env['QWEN_CODE_SERVE'] === '1') {
    // The daemon runs the fix agent's commands only inside the session's
    // directory: for a checkout toplevel that means the session root.
    // デーモンはセッションのディレクトリ内だけで修正エージェントのコマンドを実行する。
    // チェックアウトの最上位を使う場合、それがセッションルートでなければならない。
    if (!isWithinRoot(checkoutReal, sessionDir)) {
      throw new Error(
        `--in-place needs the session opened at the checkout root (${checkout}): the daemon runs the fix agent's commands only inside the session's working directory (${sessionDir}).`,
      );
    }
  } else if (!isWithinRoot(sessionDir, checkoutReal)) {
    throw new Error(
      `run --in-place from inside the checkout of the PR's head branch (${checkout}).`,
    );
  }

  const redirected = redirectedAncestor(
    dirname(autofixPrPaths(checkout, prNumber).statePath),
    checkout,
  );
  if (redirected !== null) {
    throw new Error(
      `refusing to prepare PR #${prNumber} in ${checkout}: ${redirected} is a symlink.`,
    );
  }
  assertWatchFilesNotTracked(checkout, prNumber);

  const alreadyWatched = (where: string) =>
    `PR #${prNumber} already has a watch in this clone (${where}); run \`qwen autofix-pr cleanup ${prNumber}\` first.`;
  const sameInPlaceWatch = (state: AutofixPrState, where: string) => {
    if (!state.inPlace) {
      throw new Error(alreadyWatched(where));
    }
    if (state.prNumber !== prNumber) {
      const badPath = autofixPrPaths(where, prNumber).statePath;
      throw new Error(
        `PR #${prNumber}'s state file (${badPath}) records PR #${state.prNumber}; delete ${badPath} and run prepare again.`,
      );
    }
    if (!sameRepository(state, { host, owner, repo: repoName })) {
      throw new Error(
        repositoryMismatchMessage(state, prNumber, host, args.repo),
      );
    }
    if (realpathNearestExisting(where) !== checkoutReal) {
      throw new Error(
        `PR #${prNumber} already has an in-place watch in ${where}; run from there or run \`qwen autofix-pr cleanup ${prNumber}\` first.`,
      );
    }
  };

  // A worktree watch or a watch in another checkout or repository is cleaned
  // up first (never silently converted); an in-place watch of this PR in this
  // checkout can be resumed or taken over with --take-over.
  // 作業ツリー用の監視や別チェックアウト・リポジトリの監視がある場合、黙って形式を変えず先に片付ける。
  // このチェックアウトで同じ PR を監視する in-place の監視なら再開でき、--take-over で所有を引き継げる。
  const found = findWatchRoot(prNumber);
  const existingPaths = found === null ? null : autofixPrPaths(found, prNumber);
  const existing =
    existingPaths === null ? null : readState(existingPaths.statePath);
  if (existing) {
    sameInPlaceWatch(existing, found!);
    if (!isTakeOver(existing, args.takeOver)) assertOwnedBySession(existing);
  }

  ensureAuthenticated();
  const pr = JSON.parse(
    gh('pr', 'view', String(prNumber), '-R', args.repo, '--json', PR_FIELDS),
  ) as PrView;
  const repo = JSON.parse(
    gh(
      'repo',
      'view',
      args.repo,
      '--json',
      'viewerPermission,defaultBranchRef',
    ),
  ) as RepoView;
  const viewer = currentUser();
  const refusal = eligibilityError(pr, repo, viewer);
  if (refusal) {
    throw new AutofixPrRefusal(
      pr.state === 'OPEN' ? 'failed' : 'pr_closed',
      refusal,
    );
  }
  const canPush = authorCanPush(args.repo, pr.author?.login ?? '', viewer);
  const { remote, pushTarget } = remotesFor(
    host,
    owner,
    repoName,
    pr.headRepositoryOwner!.login,
    pr.headRepository!.name,
  );

  // The head branch is checked out and tracks the push target.
  // 先端ブランチがチェックアウトされ、プッシュ先を追跡していることを確認する。
  const head = gitOpt('-C', checkout, 'symbolic-ref', '-q', 'HEAD');
  if (head !== `refs/heads/${pr.headRefName}`) {
    throw new Error(
      `--in-place needs the PR's head branch ${pr.headRefName} checked out in ${checkout} (it has ${head ? `branch ${head.replace(/^refs\/heads\//, '')}` : 'a detached HEAD'}); switch to it yourself first.`,
    );
  }
  // The push target must be a named remote: git can only track
  // `<remote>/<branch>`, never a URL, so a URL push target (no remote of
  // this clone serves the head repository) has no representable upstream.
  // git が上流に設定できるのは <remote>/<branch> だけなので、プッシュ先は名前付きのリモートでなければならない。
  // このクローンのリモートに先端リポジトリがなく、プッシュ先が URL だけの場合は上流を表現できない。
  const remoteNames = (gitOpt('remote') ?? '')
    .split('\n')
    .filter((name) => name !== '');
  if (!remoteNames.includes(pushTarget)) {
    throw new Error(
      `--in-place needs a named git remote whose fetch and push URLs both serve ${pr.headRepositoryOwner!.login}/${pr.headRepository!.name}; add one (git remote add <name> <url>) and set ${pr.headRefName}'s upstream to <name>/${pr.headRefName}.`,
    );
  }
  const upstream = gitOpt(
    'for-each-ref',
    '--format=%(upstream:short)',
    `refs/heads/${pr.headRefName}`,
  );
  if (upstream !== `${pushTarget}/${pr.headRefName}`) {
    throw new Error(
      `the branch ${pr.headRefName} must track ${pushTarget}/${pr.headRefName} for --in-place (it tracks ${upstream || 'nothing'}); set its upstream first.`,
    );
  }

  const paths = existingPaths ?? autofixPrPaths(checkout, prNumber);
  if (existing) {
    // Fetch into the private ref without touching any branch or working tree,
    // so localCopy can tell behind from unpushed local commits accurately.
    // 利用者のローカルブランチが単に遅れているのか、未プッシュのコミットを持つのかを localCopy が正確に判定できるよう、どのブランチや作業ツリーも動かさず非公開の参照へフェッチする。
    networkGit([
      '-C',
      checkout,
      'fetch',
      '--quiet',
      '--no-recurse-submodules',
      remote,
      `+refs/pull/${prNumber}/head:${paths.headRef}`,
    ]);
    assertTreeHasNoWatchFiles(checkout, prNumber, paths.headRef);
    const headSha = git(
      '-C',
      checkout,
      'rev-parse',
      `${paths.headRef}^{commit}`,
    );
    let tookOver = false;
    const resumedState = withWatchLock(paths, prNumber, () => {
      assertWatchFilesNotTracked(checkout, prNumber);
      const current = requireState(paths.statePath, prNumber);
      sameInPlaceWatch(current, found!);
      if (isTakeOver(current, args.takeOver)) tookOver = true;
      else assertOwnedBySession(current);
      const next: AutofixPrState = {
        ...current,
        sessionId: currentSessionId(),
        authorCanPush: canPush,
        remote,
        pushTarget,
        headRefName: pr.headRefName,
        baseRefName: pr.baseRefName,
        branch: pr.headRefName,
        worktreePath: checkout,
        ...(args.watch || current.inPlaceWatch || current.watch
          ? { inPlaceWatch: true as const }
          : {}),
      };
      writeAnchor(current, current.prNumber, repoRoot());
      if (JSON.stringify(next) !== JSON.stringify(current)) {
        writeState(paths.statePath, next);
      }
      return next;
    });
    report(resumedState, {
      resumed: true,
      inPlace: true,
      url: pr.url,
      isDraft: pr.isDraft,
      isCrossRepository: pr.isCrossRepository,
      ...localCopy({ ...resumedState, lastKnownHeadSha: headSha }),
      ...(tookOver ? { tookOver } : {}),
    });
    return;
  }

  const holds = checkoutHoldsWork(checkout);
  if (holds === null) {
    throw new Error(
      `git cannot read ${checkout}; --in-place needs a readable, clean checkout.`,
    );
  }
  if (holds) {
    throw new Error(
      `${checkout} has uncommitted changes; commit or stash them before starting --in-place.`,
    );
  }
  // The PR head, fetched into the watch's private ref without moving any
  // branch; the local tip is at it or behind it — never ahead, never
  // diverged. A behind branch is left for the first round's sync to
  // fast-forward. Not FETCH_HEAD: the user's concurrent fetches (an IDE's
  // autofetch, another terminal) rewrite it in this shared checkout.
  // ブランチを動かさず監視用の非公開参照へ取り込んだ PR の先端。
  // ローカルの先端はそこに一致するか遅れており、先行や分岐は許容しない。
  // 遅れたブランチは最初の周期の sync で早送りする。
  // 共有チェックアウトで IDE の自動フェッチや別端末のフェッチが書き換える FETCH_HEAD は使わない。
  networkGit([
    '-C',
    checkout,
    'fetch',
    '--quiet',
    '--no-recurse-submodules',
    remote,
    `+refs/pull/${prNumber}/head:${paths.headRef}`,
  ]);
  assertTreeHasNoWatchFiles(checkout, prNumber, paths.headRef);
  const headSha = git('-C', checkout, 'rev-parse', `${paths.headRef}^{commit}`);
  const localSha = git(
    '-C',
    checkout,
    'rev-parse',
    `refs/heads/${pr.headRefName}`,
  );
  if (localSha !== headSha && !isAncestor(checkout, localSha, headSha)) {
    throw new Error(
      `${pr.headRefName} has commits the PR does not have; reconcile it with the PR head ${headSha.slice(0, 12)} first — an in-place watch never discards or rewrites your commits.`,
    );
  }

  mkdirSync(dirname(paths.lockPath), { recursive: true });
  const state = withWatchLock(paths, prNumber, () => {
    assertWatchFilesNotTracked(checkout, prNumber);
    // Another start (here or in a sibling worktree) may have raced the check above.
    // この作業ツリーか同じクローンの別の作業ツリーで、直前の確認と並行して別の開始処理が進んだ可能性がある。
    const raced = findWatchRoot(prNumber);
    if (raced !== null) {
      throw new Error(alreadyWatched(raced));
    }
    let history: AutofixPrHistory | null = null;
    try {
      history = readHistory(
        historyPath(paths, { host, owner, repo: repoName }),
      );
    } catch {
      // An unreadable history is ignored; cleanup replaces it.
      // 読めない履歴は読み飛ばす。
      // cleanup が置き換える。
    }
    if (history && !sameRepository(history, { host, owner, repo: repoName })) {
      history = null;
    }
    history = reconcileHistory(
      prNumber,
      { host, owner, repo: repoName },
      history,
      checkout,
    );
    const next: AutofixPrState = {
      version: 1,
      sessionId: currentSessionId(),
      host,
      owner,
      repo: repoName,
      prNumber,
      remote,
      pushTarget,
      headRefName: pr.headRefName,
      baseRefName: pr.baseRefName,
      branch: pr.headRefName,
      worktreePath: checkout,
      inPlace: true,
      ...(args.watch ? { inPlaceWatch: true as const } : {}),
      viewer,
      prAuthor: pr.author?.login ?? '',
      authorCanPush: canPush,
      lastKnownHeadSha: headSha,
      preparedAt: new Date().toISOString(),
      pushedShas: [],
      handledCommentIds: history?.handledCommentIds ?? [],
      postedCommentIds: history?.postedCommentIds ?? [],
      ...(history
        ? {
            handledChecks: history.handledChecks,
            rerunChecks: history.rerunChecks,
            handledConflictSha: history.handledConflictSha ?? null,
            pendingPosts: history.pendingPosts ?? [],
            deferredRuns: history.deferredRuns ?? [],
            heldChecks: history.heldChecks ?? [],
          }
        : {}),
    };
    writeAnchor({ host, owner, repo: repoName }, prNumber, repoRoot());
    writeState(paths.statePath, next);
    return next;
  });
  report(state, {
    resumed: false,
    inPlace: true,
    url: pr.url,
    isDraft: pr.isDraft,
    isCrossRepository: pr.isCrossRepository,
    ...localCopy(state),
  });
}

// 【補足】prepare の入口（通常の worktree 監視）。大きく 2 つの経路がある:
// A. 既存の監視があり作業ツリーも残っている → 「再開」: 所有権確認（--take-over 可）、作成者権限とリモートを
//    GitHub / git から取り直し、ロック内で状態を更新して report(resumed: true) を出力して終了。
// B. 新規、または作業ツリーだけ消えた監視 → 適格性チェック後、ロック内で
//    残骸の検査 → `git fetch <remote> +refs/pull/<n>/head:refs/heads/<branch>` → `git worktree add` →
//    履歴の照合（reconcileHistory）→ 状態ファイル作成 → report(resumed: false)。
// どちらも withWatchLock() で排他し、ロック取得前に読んだ状態はロック内で読み直す（TOCTOU 対策）。
export function runPrepare(args: PrepareArgs): void {
  if (!isOwnerRepo(args.repo)) {
    throw new TypeError(`--repo must be <owner>/<repo>, got ${args.repo}`);
  }
  if (args.watch && !args.inPlace) {
    throw new Error(
      '--watch is only used with --in-place (worktree watches are scheduled by default).',
    );
  }
  const [owner, repoName] = args.repo.split('/');
  const host = resolveGhHost(args.host) ?? 'github.com';
  if (args.inPlace) {
    runInPlacePrepare(args, owner, repoName, host);
    return;
  }
  // Resume the watch wherever the clone holds it; a fresh one roots at the
  // session's own worktree. assertSessionCanRunWorktree below still refuses a
  // resolved worktree outside the session's working directory.
  // 監視がクローン内のどこにあってもその場所で再開し、新規ならセッション自身の作業ツリーをルートにする。
  // 解決した場所がセッションの作業ディレクトリ外なら、後の assertSessionCanRunWorktree が従来どおり拒否する。
  const root = findWatchRoot(args.pr) ?? watchRoot();
  const paths = autofixPrPaths(root, args.pr);

  // A resume hands back the same worktree, so both refusals come before the
  // state is read: a symlinked parent would put the worktree somewhere else,
  // and a daemon session runs commands only inside its own directory.
  // 再開時には同じ作業ツリーを返すので、2つの拒否条件を状態の読み取り前に調べる。
  // 親がシンボリックリンクなら別の場所に達してしまい、デーモンセッションは自身のディレクトリの外でコマンドを実行できない。
  const redirected = redirectedAncestor(dirname(paths.worktreePath), root);
  if (redirected !== null) {
    throw new Error(
      `refusing to prepare ${paths.worktreePath}: ${redirected} is a symlink.`,
    );
  }
  assertSessionCanRunWorktree(root, paths.worktreePath);

  // State is keyed by PR number alone, and one clone can reach several
  // repositories with a PR of that number.
  // 状態のキーは PR 番号だけで、1つのクローンから同じ番号の PR を持つ複数のリポジトリに接続できる。
  const sameWatch = (state: AutofixPrState) => {
    if (!sameRepository(state, { host, owner, repo: repoName })) {
      throw new Error(
        repositoryMismatchMessage(state, args.pr, host, args.repo),
      );
    }
  };
  // An in-place watch is never converted into a worktree watch: pass
  // --in-place to resume it in the user's checkout, or cleanup first to
  // switch modes. Checked again under the lock — an in-place start may land
  // during the gh calls above.
  // in-place の監視を専用作業ツリー方式へ自動変換しない。
  // 利用者のチェックアウトで再開するには --in-place を渡し、方式を変えるには先に cleanup を行う。
  // 前の gh 呼び出し中に in-place の開始が完了するかもしれないため、ロック下でも確認し直す。
  const inPlaceMismatch = `PR #${args.pr} here is an in-place watch (the user's own checkout); run \`qwen autofix-pr cleanup ${args.pr}\` first, then prepare again (with --in-place to keep fixing in your checkout).`;
  let existing = readState(paths.statePath);
  if (existing?.inPlace) {
    throw new Error(inPlaceMismatch);
  }
  let tookOver = false;
  let recreated = false;
  let wasEnded: AutofixPrState['ended'];
  // 【補足】`AutofixPrState['ended']` はインデックスアクセス型で、AutofixPrState の ended プロパティの型を取り出す。
  // isTakeOver()（state.ts）は --take-over 指定があり、かつ監視の所有者が現在のセッションと異なるときに true を返す。
  const takesOver = (state: AutofixPrState) => isTakeOver(state, args.takeOver);
  if (existing) {
    sameWatch(existing);
    // A fix agent works in the worktree now, for whichever session.
    // どのセッションのものであれ、いま修正エージェントが作業ツリーで動いていれば拒否する。
    assertNoFixInFlight(paths, args.pr);
    // The recorded path goes stale when the clone moves; this one does not.
    // クローンを移動すると記録したパスは古くなるが、ここで求めるパスは使い続けられる。
    if (existsSync(paths.worktreePath)) {
      // A /clear or /resume gives the session a new id while its scheduled
      // task goes on: the user hands the watch, history and budgets kept,
      // to the session that asks. The other session's helpers refuse from
      // then on.
      // /clear や /resume でセッション ID が変わっても、定期タスクは続く。
      // 利用者が引継ぎを指定したセッションへ履歴と回数枠を保って監視を移し、それ以降は元のセッションのヘルパーを拒否する。
      if (!takesOver(existing)) assertOwnedBySession(existing);
      // The state file sits beside the worktree, in reach of the code a
      // round runs: whether the PR's author can push — which decides
      // whether the PR may be watched at all — is asked of GitHub again,
      // not read back from it. Asked first: a failure leaves the watch with
      // the session that has it.
      // 状態ファイルは作業ツリーのそばにあり、周期中に実行するコードが触れられる。
      // PR を監視する条件となる作成者のプッシュ権限はここから読み戻さず、GitHub に改めて問い合わせる。
      // 先に確かめることで、照会できなければ現所有者の監視を維持する。
      ensureAuthenticated();
      const live = JSON.parse(
        gh(
          'pr',
          'view',
          String(args.pr),
          '-R',
          args.repo,
          '--json',
          'author,headRepository,headRepositoryOwner,headRefOid',
        ),
      ) as Pick<
        PrView,
        'author' | 'headRepository' | 'headRepositoryOwner' | 'headRefOid'
      >;
      if (!live.headRepository || !live.headRepositoryOwner) {
        throw new Error(
          `PR #${args.pr}'s head repository no longer exists; nothing can be pushed to it.`,
        );
      }
      const canPush = authorCanPush(
        args.repo,
        live.author?.login ?? '',
        currentUser(),
      );
      // So are the remote a round merges from and the push target: this
      // clone must serve the repository the file names.
      // 周期でマージするリモートとプッシュ先も同じように確認し、このクローンがファイルに指定されたリポジトリを扱えることを求める。
      const remotes = remotesFor(
        host,
        owner,
        repoName,
        live.headRepositoryOwner.login,
        live.headRepository.name,
      );
      existing = withWatchLock(paths, args.pr, () => {
        const current = requireState(paths.statePath, args.pr);
        if (takesOver(current)) tookOver = true;
        else assertOwnedBySession(current);
        assertNoFixInFlight(paths, args.pr);
        // An attempt whose session left it behind is no longer anyone's.
        // セッションに放置された試行は、もはや誰のものでもない（引継ぎ時はここで片付ける）。
        if (tookOver) clearAbandonedFix(paths);
        // A start resumes a watch `cleanup` ended keeping its worktree: the
        // user asked for it, and the start's confirmation said what the
        // worktree holds. Read here, under the lock that also clears it.
        // cleanup が作業ツリーを残して終了した監視を、利用者の要求で再開する。
        // 開始時の確認では作業ツリーの残作業を表示済み。
        // ここで、記録を解除するのと同じロックの下で読み取る。
        wasEnded = current.ended;
        const { ended: _resumed, ...rest } = current;
        const next = {
          ...rest,
          sessionId: currentSessionId(),
          authorCanPush: canPush,
          ...remotes,
        };
        // Re-confirm the anchor from the current cwd; this also re-establishes
        // it under a new main after a clone move (`git worktree repair`).
        // 現在の cwd を使って信頼の基準を再確認する。
        // クローンを移動して git worktree repair を実行した場合も、新しいメイン作業ツリーの下で基準を再設定できる。
        writeAnchor(current, current.prNumber, repoRoot());
        if (JSON.stringify(next) !== JSON.stringify(current)) {
          writeState(paths.statePath, next);
        }
        return next;
      });
      report(
        { ...existing, worktreePath: paths.worktreePath },
        {
          resumed: true,
          // Against the PR's head now, not the one the watch last synced:
          // a commit the user has since pushed is not unpushed.
          // 最後の同期時点でなく現在の PR の先端と比べる。
          // 利用者がその後にプッシュしたコミットを未プッシュとして扱わない。
          ...localCopy({ ...existing, lastKnownHeadSha: live.headRefOid }),
          ...(tookOver ? { tookOver } : {}),
          ...(wasEnded ? { wasEnded } : {}),
        },
      );
      return;
    }
    // A removed worktree is made again below, once the PR has been checked:
    // a take-over moves the watch only then, so a refusal leaves it with the
    // session that has it.
    // 削除された作業ツリーは、この後 PR を検証してから作り直す。
    // 引継ぎ時も監視の所有を移すのはその時点なので、拒否されたら元の所有者に残る。
    if (!args.takeOver) assertOwnedBySession(existing);
  }

  ensureAuthenticated();
  const pr = JSON.parse(
    gh('pr', 'view', String(args.pr), '-R', args.repo, '--json', PR_FIELDS),
  ) as PrView;
  const repo = JSON.parse(
    gh(
      'repo',
      'view',
      args.repo,
      '--json',
      'viewerPermission,defaultBranchRef',
    ),
  ) as RepoView;
  const viewer = currentUser();
  const refusal = eligibilityError(pr, repo, viewer);
  if (refusal) {
    throw new AutofixPrRefusal(
      pr.state === 'OPEN' ? 'failed' : 'pr_closed',
      refusal,
    );
  }
  const headOwner = pr.headRepositoryOwner!.login;
  const headName = pr.headRepository!.name;
  // Asked before anything is fetched or made: a refusal leaves nothing
  // behind.
  // 取得や作成の前に問い合わせる。
  // 拒否されても何も残さない。
  const canPush = authorCanPush(args.repo, pr.author?.login ?? '', viewer);

  const { remote, pushTarget } = remotesFor(
    host,
    owner,
    repoName,
    headOwner,
    headName,
  );

  // One start at a time: two sessions starting the same PR would both pass
  // the leftover checks, and the one whose `worktree add` failed would roll
  // back the worktree and branch the other just made.
  // 開始は一度に1件だけ。
  // 同じ PR を2セッションで同時に始めると両方が残作業の検査を通り、worktree add に失敗した側がもう一方の作ったばかりの作業ツリーとブランチを巻き戻してしまう。
  mkdirSync(dirname(paths.lockPath), { recursive: true });
  // 【補足】ここから先はロック内で実行。ロック内で throw された例外は withWatchLock() がロックを解放した上で
  // 呼び出し元へ伝播し、最終的に refusal.ts の withRefusals() が JSON の拒否行に変換する。
  const state = withWatchLock(paths, args.pr, () => {
    // What was read before the lock may have moved since: another session
    // took the watch over, or a helper recorded more. Read it again.
    // ロック前に読んだ内容はその後の引継ぎや追加記録で変わっている可能性があるので、もう一度読む。
    existing = readState(paths.statePath);
    if (existing?.inPlace) {
      throw new Error(inPlaceMismatch);
    }
    if (existing) {
      sameWatch(existing);
      // The state written below names this session.
      // この後で書く状態にはこのセッションを記録する。
      if (takesOver(existing)) tookOver = true;
      else assertOwnedBySession(existing);
      assertNoFixInFlight(paths, args.pr);
      if (tookOver) clearAbandonedFix(paths);
      recreated = true;
      // A watch `stop` ended keeping its worktree, the worktree removed
      // since: the start resumes it all the same, and says so.
      // stop が監視を終了して作業ツリーを残し、その作業ツリーが後から削除された場合も、開始操作で監視を再開してその旨を知らせる。
      if (existing.ended) wasEnded = existing.ended;
    }
    // Never discard what an earlier watch left: only `cleanup` knows when that
    // is safe. The one exception is a branch whose worktree was removed and
    // that holds nothing beyond the PR head it was cut from.
    // 以前の監視の作業は捨てない。
    // 安全に消せるかを判断するのは cleanup だけ。
    // 例外は、作業ツリーが削除され、作成元の PR の先端より先のコミットを持たないブランチだけ。
    const leftover = `Run \`qwen autofix-pr cleanup ${args.pr}\` first.`;
    if (existsSync(paths.worktreePath)) {
      throw new Error(
        `${paths.worktreePath} is left over from an earlier watch. ${leftover}`,
      );
    }
    // A worktree deleted with `rm -rf` stays registered and pins its branch.
    // rm -rf で手動削除された作業ツリーは登録が残り、対応するブランチを解放しない。
    gitOpt('worktree', 'prune');
    if (refExists(`refs/heads/${paths.branch}`)) {
      const ahead = existing
        ? gitOpt(
            'rev-list',
            '--count',
            `refs/heads/${paths.branch}`,
            '--not',
            existing.lastKnownHeadSha,
          )
        : null;
      if (ahead !== '0') {
        throw new Error(
          `branch ${paths.branch} is left over from an earlier watch and may hold unpushed work. ${leftover}`,
        );
      }
      git('branch', '-D', paths.branch);
    }

    // Not into submodules: a submodule commit the PR records but no remote
    // has must not fail the PR's own fetch, which would leave the branch
    // behind with no state file to account for it.
    // サブモジュールへはフェッチしない。
    // PR が記録しているがどのリモートにも無いサブモジュールのコミットのせいで、PR 自身のフェッチを失敗させてはならない。
    // 失敗すると、それを説明する状態ファイルの無いブランチが取り残されるため。
    networkGit([
      'fetch',
      '--quiet',
      '--no-recurse-submodules',
      remote,
      `+refs/pull/${args.pr}/head:refs/heads/${paths.branch}`,
    ]);
    const headSha = git('rev-parse', `refs/heads/${paths.branch}`);
    mkdirSync(dirname(paths.worktreePath), { recursive: true });
    // Submodules stay unpopulated whatever `submodule.recurse` says: a fix
    // that needs one checks it out itself.
    // submodule.recurse の設定にかかわらずサブモジュールには内容を展開しない。
    // 修正に必要なものだけ、その修正自身がチェックアウトする。
    try {
      git(
        '-c',
        'submodule.recurse=false',
        'worktree',
        'add',
        '--quiet',
        paths.worktreePath,
        paths.branch,
      );
    } catch (err) {
      // A post-checkout hook that fails leaves the worktree made: with no
      // state file to account for it, neither a new `prepare` nor `cleanup`
      // could take it away. Nothing was done in it yet.
      // post-checkout フックが失敗しても作業ツリーは作成済み。
      // まだ中で何もしていないので、状態ファイルもなく後の prepare や cleanup が削除できない作業ツリーを残さない。
      gitOpt('worktree', 'remove', '--force', paths.worktreePath);
      gitOpt('worktree', 'prune');
      gitOpt('branch', '-D', paths.branch);
      throw err;
    }

    let history: AutofixPrHistory | null = null;
    try {
      history = readHistory(
        historyPath(paths, { host, owner, repo: repoName }),
      );
    } catch {
      // An unreadable history is ignored; cleanup replaces it.
      // 読めない履歴は読み飛ばす。
      // cleanup が置き換える。
    }
    if (history && !sameRepository(history, { host, owner, repo: repoName })) {
      history = null;
    }
    // A fresh prepare (a new watch or a relocation) reconciles the PR's history
    // across the clone, including the destination's own copy, so neither a
    // first move nor a return hop forgets what an earlier watch handled or
    // settled. A resume (`existing`) keeps the running watch's state as it is.
    // 新しい監視や移行時の prepare は、移行先のコピーも含めクローン全体の PR 履歴を照合する。
    // 最初の移行でも後から以前のルートに戻っても、過去の対応や確定済みの結果を失わない。
    // 再開（existing）の場合は稼働中の監視状態をそのまま使う。
    if (!existing) {
      history = reconcileHistory(
        args.pr,
        { host, owner, repo: repoName },
        history,
        root,
      );
    }
    const state: AutofixPrState = {
      version: 1,
      sessionId: currentSessionId(),
      host,
      owner,
      repo: repoName,
      prNumber: args.pr,
      remote,
      pushTarget,
      headRefName: pr.headRefName,
      baseRefName: pr.baseRefName,
      branch: paths.branch,
      worktreePath: paths.worktreePath,
      viewer,
      prAuthor: pr.author?.login ?? '',
      authorCanPush: canPush,
      lastKnownHeadSha: headSha,
      preparedAt: new Date().toISOString(),
      // A watch whose worktree was removed keeps its history, so it does not
      // answer the same comments again, and keeps its budgets. A new watch of
      // a PR watched before starts from what that one posted and handled.
      // 作業ツリーがなくなった監視も、同じコメントに再返信しないよう履歴を保ち、回数枠も引き継ぐ。
      // 以前監視した PR を新規に監視する場合も、過去の投稿・対応済み記録から始める。
      pushedShas: existing?.pushedShas ?? [],
      handledCommentIds:
        existing?.handledCommentIds ?? history?.handledCommentIds ?? [],
      postedCommentIds:
        existing?.postedCommentIds ?? history?.postedCommentIds ?? [],
      ...(history && !existing
        ? {
            handledChecks: history.handledChecks,
            rerunChecks: history.rerunChecks,
            handledConflictSha: history.handledConflictSha ?? null,
            pendingPosts: history.pendingPosts ?? [],
            deferredRuns: history.deferredRuns ?? [],
            heldChecks: history.heldChecks ?? [],
          }
        : {}),
      ...(existing
        ? {
            handledChecks: existing.handledChecks,
            rerunChecks: existing.rerunChecks,
            handledConflictSha: existing.handledConflictSha,
            pushCount: existing.pushCount,
            summarizedSha: existing.summarizedSha,
            reportedNeedsHuman: existing.reportedNeedsHuman,
            pendingPosts: existing.pendingPosts,
            deferredRuns: existing.deferredRuns,
            heldChecks: existing.heldChecks,
            failingChecks: existing.failingChecks,
            // The task `resume` starts again, and what is left for a person.
            // resume が再開するタスクと、利用者の対応が必要な残作業。
            watch: existing.watch,
            needsHuman: existing.needsHuman,
          }
        : {}),
    };
    // Record the clone this watch is confirmed against, in the anchor store
    // outside the workspace (defense-in-depth; see `anchorStoreRoot`).
    // この監視の正当性を確認したクローンを、ワークスペース外の信頼情報ストアへ記録する。
    // 追加の保護の詳細は anchorStoreRoot を参照。
    writeAnchor({ host, owner, repo: repoName }, args.pr, repoRoot());
    // A head someone else pushed gives every check its fix pushes back, as
    // `sync` adopting it does.
    // 他の人がプッシュした先端を採用したら、sync と同様、各チェックの修正用プッシュ枠を戻す。
    const known = withKnownHead(state, headSha);
    writeState(paths.statePath, known);
    return known;
  });

  // Work in the user's own copy of the head branch: the worktree starts from
  // the PR head and never sees it, and the watch's push races the user's.
  // 利用者が先端ブランチの手元のコピーで行った作業。
  // 監視用作業ツリーは PR の先端から始まるためその作業が見えず、監視のプッシュが利用者のプッシュと競合することがある。
  report(state, {
    resumed: false,
    // The watch was there and keeps what it recorded: only its worktree is
    // new. A start that is cancelled must not clean it up.
    // 監視はすでに存在し、記録済みの内容を保持する。
    // 新しいのは作業ツリーだけなので、ここで開始を取り消しても既存の監視は片付けない。
    ...(recreated ? { recreated } : {}),
    ...(wasEnded ? { wasEnded } : {}),
    url: pr.url,
    isDraft: pr.isDraft,
    isCrossRepository: pr.isCrossRepository,
    ...localCopy(state),
    ...(tookOver ? { tookOver } : {}),
  });
}

// 【補足】yargs のコマンド定義。`--take-over` のようなケバブケースのオプションは、yargs が自動で
// キャメルケース（argv['takeOver']）の別名も作るので、handler ではそちらを読んでいる。
export const prepareCommand: CommandModule = {
  command: 'prepare <pr>',
  describe:
    'Check that a PR can be watched and pushed to, then create its worktree and state file (re-running resumes an existing watch)',
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .option('repo', {
        type: 'string',
        demandOption: true,
        describe: 'The PR repository as <owner>/<repo>',
      })
      .option('host', {
        type: 'string',
        describe:
          'GitHub host (omitted: inherit an exported GH_HOST, else github.com)',
      })
      .option('take-over', {
        type: 'boolean',
        default: false,
        describe:
          'Move a watch of this PR that another session owns to this session',
      })
      .option('in-place', {
        type: 'boolean',
        default: false,
        describe:
          "Fix in the user's own checkout of the PR head branch: attended, foreground, nothing ever discarded (one round per start; --watch only records consent for scheduled rounds, which `schedule` creates)",
      })
      .option('watch', {
        type: 'boolean',
        default: false,
        describe:
          'With --in-place: record that the start consented to scheduled rounds (required by schedule)',
      }),
  handler: (argv) => {
    const host = (argv as { host?: string }).host;
    setGhHost(host);
    runPrepare({
      pr: Number(argv['pr']),
      repo: String(argv['repo']),
      host,
      takeOver: Boolean(argv['takeOver']),
      inPlace: Boolean(argv['inPlace']),
      watch: Boolean(argv['watch']),
    });
  },
};
