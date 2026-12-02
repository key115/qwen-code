/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-pr push`: send the worktree's commits to the PR branch. Only
// a fast-forward of the head the watch knows goes out, with a lease on that
// head, so a push from anyone else in the meantime turns into `resync`
// instead of being overwritten. Pre-push hooks run; nothing is forced.
// qwen autofix-pr push は作業ツリーのコミットを PR のブランチへ送る。
// 監視が把握している先端からの早送りだけを許可し、リースでその先端が変わっていないことを確かめる。
// 他の人が先にプッシュしていれば上書きせず resync を返す。
// pre-push フックを実行し、強制更新は行わない。

import type { CommandModule } from 'yargs';
import { execFileSync } from 'node:child_process';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import { ensureAuthenticated, gh, setGhHost } from '../review/lib/gh.js';
import { git } from '../review/lib/git.js';
import { pushTargetFor } from './prepare.js';
import {
  MAX_PUSHES,
  assertWatching,
  TASK_OPTION,
  taskArg,
  autofixPrPaths,
  statePaths,
  isBranchName,
  isCommandSafeName,
  trustAnchor,
  resolveWatchRoot,
  requireState,
  withWatchLock,
  writeState,
  type AutofixPrPaths,
  type AutofixPrState,
} from './state.js';
import { assertNoFixInFlight, readSnapshotRoundId } from './fix.js';
import {
  checkoutHoldsWork,
  hasUncommittedChanges,
  isAncestor,
  networkGitEnv,
  remoteRef,
  requireWorktree,
} from './worktree.js';
import { AutofixPrRefusal } from './refusal.js';

/**
 * Pre-push hooks may run a test suite; the 2-minute git default is short.
 * Nine minutes ends the push inside the shell tool's longest timeout (ten),
 * so the helper still records what happened.
 */
// pre-push フックはテスト一式を実行する場合があり、git の既定の2分では短い。
// 9分に制限すればシェルツールの最大10分以内にプッシュが終わり、ヘルパーが結果を記録する時間も残る。
const PUSH_TIMEOUT_MS = 9 * 60_000;

interface LivePr {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  headRefName: string;
  baseRefName: string;
  isCrossRepository: boolean;
  headRepository: { name: string } | null;
  headRepositoryOwner: { login: string } | null;
}

/**
 * Asks GitHub for the PR and, while it is open, checks that its head branch
 * and the destination of pushes to it — found from this clone's remotes the
 * way `prepare` found them — are still the ones the state file names. The
 * state file alone must not redirect a push, nor a fetch into the worktree.
 */
// GitHub に PR を問い合わせ、開いている場合は先端ブランチとプッシュ先がなお状態ファイルと一致するかを確認する。
// プッシュ先は prepare と同じくクローンのリモートから調べる。
// 状態ファイルだけでプッシュ先や作業ツリーのフェッチ元を変更させない。
export function liveDestination(
  state: AutofixPrState,
  prNumber: number,
): LivePr {
  setGhHost(state.host);
  ensureAuthenticated();
  const live = JSON.parse(
    gh(
      'pr',
      'view',
      String(prNumber),
      '-R',
      `${state.owner}/${state.repo}`,
      '--json',
      'state,headRefName,baseRefName,isCrossRepository,headRepository,headRepositoryOwner',
    ),
  ) as LivePr;
  if (live.state !== 'OPEN') return live;
  if (!live.headRepository || !live.headRepositoryOwner) {
    throw new Error(`PR #${prNumber}'s head repository no longer exists.`);
  }
  if (live.headRefName !== state.headRefName) {
    throw new Error(
      `PR #${prNumber}'s head branch is ${live.headRefName}, not the ${state.headRefName} this watch was prepared for.`,
    );
  }
  const target = pushTargetFor(
    git('remote', '-v'),
    state.host,
    live.headRepositoryOwner.login,
    live.headRepository.name,
  );
  if (target !== state.pushTarget) {
    throw new Error(
      `pushes to PR #${prNumber}'s head repository now go to ${target}, not the ${state.pushTarget} this watch was prepared with; ` +
        `run \`qwen autofix-pr cleanup ${prNumber}\` and prepare it again.`,
    );
  }
  return live;
}

/**
 * The state with the base branch GitHub names now: a PR can be retargeted
 * while a watch runs, and the round's brief merges the recorded base.
 */
// GitHub が現在示すベースブランチを反映した状態。
// 監視中でも PR のベースが変更される場合があり、各周期の依頼では記録上のベースをマージする。
export function withLiveBase(
  state: AutofixPrState,
  live: LivePr,
  prNumber: number,
): AutofixPrState {
  if (live.state !== 'OPEN' || live.baseRefName === state.baseRefName) {
    return state;
  }
  if (!isBranchName(live.baseRefName) || !isCommandSafeName(live.baseRefName)) {
    throw new Error(
      `PR #${prNumber}'s base branch is now ${JSON.stringify(live.baseRefName)}, which cannot be named in a command as it is.`,
    );
  }
  return { ...state, baseRefName: live.baseRefName };
}

export interface PushOutcome {
  pushed: boolean;
  /** What the skill does next when nothing was pushed. */
  // プッシュしていない場合にスキルが次に行うこと。
  action?: 'resync' | 'stop';
  sha?: string;
  pushes?: number;
  maxPushes?: number;
  reason?: string;
}

/**
 * One porcelain line of `git push --porcelain` per ref: `<flag>\t<from>:<to>\t<summary>`.
 * A lease that no longer holds is reported as `[rejected] (stale info)`.
 */
// git push --porcelain は参照ごとに、フラグ、元と先、要約をタブ区切りで1行返す。
// リースの前提が崩れたときは [rejected] (stale info) となる。
export function leaseRejected(porcelain: string): boolean {
  return porcelain
    .split('\n')
    .some((line) => line.startsWith('!\t') && line.includes('(stale info)'));
}

/** Whether the branch on the remote is no longer `known` (or is gone). */
// リモートのブランチが known から動いたか、削除されたかを判定する。
export function remoteHeadMoved(
  worktreePath: string,
  target: string,
  headRef: string,
  known: string,
): boolean {
  const remote = remoteHead(worktreePath, target, headRef);
  return remote !== undefined && remote !== known;
}

/**
 * The branch's commit on the remote: `null` when the branch is gone,
 * `undefined` when the remote could not be asked.
 */
// リモートにあるブランチのコミット。
// ブランチがなければ null、リモートに問い合わせられなければ undefined。
function remoteHead(
  worktreePath: string,
  target: string,
  headRef: string,
): string | null | undefined {
  return remoteRef(target, `refs/heads/${headRef}`, worktreePath);
}

function pushRef(
  worktreePath: string,
  target: string,
  sha: string,
  headRef: string,
  expected: string,
): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(
      'git',
      [
        '-C',
        worktreePath,
        'push',
        '--porcelain',
        // Only the one ref: `push.followTags` would send the annotated tags
        // the commit reaches, `push.recurseSubmodules` submodule branches.
        // 送信するのはこの参照1つだけ。
        // push.followTags が有効なら到達可能な注釈付きタグ、push.recurseSubmodules が有効ならサブモジュールのブランチも送ってしまう。
        '--no-follow-tags',
        '--recurse-submodules=no',
        target,
        // The commit that was checked, not `HEAD`: the worktree may move
        // while GitHub is asked, and the lease alone would let a commit
        // that does not build on the known head through.
        // GitHub へ問い合わせる間に作業ツリーが移動することがあるので、HEAD でなく検証済みのコミットを送る。
        // リースだけでは、既知の先端の上にない別のコミットを通すおそれがある。
        `${sha}:refs/heads/${headRef}`,
        `--force-with-lease=refs/heads/${headRef}:${expected}`,
      ],
      {
        encoding: 'utf8',
        timeout: PUSH_TIMEOUT_MS,
        // A hook that runs a test suite prints more than the 1 MiB default.
        // テスト一式を実行するフックの出力は、既定の1 MiB を超えることがある。
        maxBuffer: 256 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: networkGitEnv(),
      },
    );
    return { ok: true, stdout, stderr: '' };
  } catch (err) {
    const { stdout, stderr } = err as { stdout?: unknown; stderr?: unknown };
    return {
      ok: false,
      stdout: typeof stdout === 'string' ? stdout : '',
      stderr:
        typeof stderr === 'string' ? stderr : ((err as Error).message ?? ''),
    };
  }
}

const SNAPSHOT_ROUND_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function runPush(
  prNumber: number,
  task?: string,
  snapshotRound?: string,
): PushOutcome {
  if (snapshotRound !== undefined && !SNAPSHOT_ROUND_RE.test(snapshotRound)) {
    throw new TypeError(
      `--snapshot-round must be a valid round id; got ${JSON.stringify(snapshotRound)}.`,
    );
  }
  const root = resolveWatchRoot(prNumber);
  const paths = autofixPrPaths(root, prNumber);
  return withWatchLock(paths, prNumber, () =>
    pushLocked(paths, prNumber, root, task, snapshotRound),
  );
}

function pushLocked(
  paths: AutofixPrPaths,
  prNumber: number,
  root: string,
  task: string | undefined,
  snapshotRound: string | undefined,
): PushOutcome {
  const state = requireState(paths.statePath, prNumber);
  assertWatching(state, task);
  assertNoFixInFlight(paths, prNumber);
  // An in-place watch works in the checkout the state names, not the
  // worktree path the PR number alone derives.
  // in-place の監視が使うのは状態に記録されたチェックアウト。
  // PR 番号だけから導いた作業ツリーパスは使わない。
  paths = statePaths(root, state);
  // Require the caller to pass the `roundId` from the snapshot that supplied
  // this round's work, and verify it still matches the active snapshot on disk
  // before any network call or `git push` (which may pause in a pre-push hook).
  // If omitted or already replaced by a newer snapshot, withhold `lastPush` so
  // neither round can mis-authorize review thread resolution.
  // この周期の作業を取得したスナップショットの roundId を呼び出し側に渡させる。
  // ネットワークアクセスや pre-push フックで一時停止しうる git push の前に、ディスク上の有効なスナップショットとまだ一致するか調べる。
  // 省略された場合や新しいスナップショットに置き換わった場合は lastPush を記録せず、どちらの周期も誤った根拠でレビュースレッドを解決できないようにする。
  const diskSnapshotRoundId = readSnapshotRoundId(paths, prNumber);
  const authorizedSnapshotRoundId =
    snapshotRound !== undefined &&
    diskSnapshotRoundId !== null &&
    diskSnapshotRoundId === snapshotRound
      ? snapshotRound
      : null;
  const worktree = paths.worktreePath;
  requireWorktree(
    paths,
    prNumber,
    root,
    false,
    trustAnchor(state),
    state.inPlace === true,
  );
  // An in-place checkout holds the watch's own files under .qwen/tmp:
  // they are not the user's work.
  // in-place のチェックアウトでは、.qwen/tmp の監視自身のファイルを利用者の作業に数えない。
  const dirty =
    state.inPlace === true
      ? (checkoutHoldsWork(worktree) ?? true)
      : hasUncommittedChanges(worktree);
  if (dirty) {
    throw new AutofixPrRefusal(
      'worktree_dirty',
      `${worktree} has uncommitted changes; commit them, or discard what should not be pushed, before pushing.`,
    );
  }
  const head = git('-C', worktree, 'rev-parse', 'HEAD');
  const known = state.lastKnownHeadSha;
  if (head === known) {
    return { pushed: false, reason: 'nothing to push: HEAD is the PR head' };
  }
  if (!isAncestor(worktree, known, head)) {
    throw new Error(
      `HEAD ${head.slice(0, 12)} does not build on the PR head ${known.slice(0, 12)}; autofix never rewrites a PR's history. ` +
        `Merge the PR head into the worktree instead of rebasing.`,
    );
  }
  const pushes = state.pushCount ?? 0;
  if (pushes >= MAX_PUSHES) {
    return {
      pushed: false,
      action: 'stop',
      pushes,
      maxPushes: MAX_PUSHES,
      reason: `this watch has used its ${MAX_PUSHES} pushes`,
    };
  }

  const live = liveDestination(state, prNumber);
  if (live.state !== 'OPEN') {
    return {
      pushed: false,
      action: 'stop',
      reason: `PR #${prNumber} is ${live.state.toLowerCase()}`,
    };
  }
  const current = withLiveBase(state, live, prNumber);
  const slug = `${state.owner}/${state.repo}`;
  // Asked at push time, not trusted from `prepare`: the default branch can
  // be renamed while a watch runs.
  // 監視中に既定ブランチの名前が変わることがあるため、prepare 時の値を信用せずプッシュ時に問い合わせる。
  if (!live.isCrossRepository) {
    const defaultBranch = gh(
      'repo',
      'view',
      slug,
      '--json',
      'defaultBranchRef',
      '--jq',
      '.defaultBranchRef.name',
    );
    if (state.headRefName === defaultBranch) {
      throw new Error(
        `PR #${prNumber}'s head is the default branch (${defaultBranch}); autofix never pushes there.`,
      );
    }
  }

  // A commit the remote holds already was not pushed by this watch — the
  // worktree was moved onto someone else's push — so it is adopted through
  // `sync`, never recorded as a push (git would answer it "up to date").
  // リモートにすでにあるコミットはこの監視がプッシュしたものではなく、作業ツリーが他の人のプッシュ先へ移動した状態。
  // git は up to date と答えるので、プッシュとして記録せず sync で取り込む。
  if (remoteHead(worktree, state.pushTarget, state.headRefName) === head) {
    return {
      pushed: false,
      action: 'resync',
      reason: `the PR branch already holds ${head.slice(0, 12)}: it was pushed from elsewhere`,
    };
  }
  const result = pushRef(
    worktree,
    state.pushTarget,
    head,
    state.headRefName,
    known,
  );
  // A push whose answer was lost (the connection dropped after the remote
  // took it) is a push: the remote already holds the commit.
  // プッシュがリモートに受理された後で接続が切れ応答を失っても、先方にコミットがあればプッシュは成立している。
  const landed =
    !result.ok &&
    remoteHead(worktree, state.pushTarget, state.headRefName) === head;
  if (!result.ok && !landed) {
    // The porcelain summary is one witness; asking the remote is the other,
    // and does not depend on the language git prints in.
    // porcelain の要約に加え、リモートへの問い合わせも確認の根拠になる。
    // 後者は git の表示言語に依存しない。
    if (
      leaseRejected(result.stdout) ||
      remoteHeadMoved(worktree, state.pushTarget, state.headRefName, known)
    ) {
      return {
        pushed: false,
        action: 'resync',
        reason: `the PR head is no longer ${known.slice(0, 12)}: someone else pushed`,
      };
    }
    const detail = (result.stderr || result.stdout).trim().split('\n');
    throw new AutofixPrRefusal(
      'push_failed',
      `git push to ${state.headRefName} failed:\n${detail.slice(-20).join('\n')}`,
    );
  }

  const { lastPush: _prevPush, ...baseState } = current;
  writeState(paths.statePath, {
    ...baseState,
    lastKnownHeadSha: head,
    pushedShas: [...state.pushedShas, head],
    pushCount: pushes + 1,
    ...(authorizedSnapshotRoundId
      ? { lastPush: { sha: head, snapshotRoundId: authorizedSnapshotRoundId } }
      : {}),
  });
  return {
    pushed: true,
    sha: head,
    pushes: pushes + 1,
    maxPushes: MAX_PUSHES,
  };
}

export const pushCommand: CommandModule = {
  command: 'push <pr>',
  describe:
    "Push the worktree's commits to the PR branch: fast-forward only, leased on the known head, never to the default branch",
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .option('task', TASK_OPTION)
      .option('snapshot-round', {
        type: 'string',
        requiresArg: true,
        describe:
          'Round id from the initiating snapshot; required to authorize review thread resolution',
      }),
  handler: (argv) => {
    const snapshotRound =
      typeof argv['snapshot-round'] === 'string'
        ? argv['snapshot-round']
        : undefined;
    writeStdoutLine(
      JSON.stringify(runPush(Number(argv['pr']), taskArg(argv), snapshotRound)),
    );
  },
};
