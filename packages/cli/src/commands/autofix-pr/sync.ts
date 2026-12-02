/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-pr sync`: adopt a PR head someone else pushed, and record it
// as the head the next push builds on. The head is read from the PR branch
// where pushes go — the ref the push lease protects, which moves at once,
// unlike `refs/pull/<n>/head`.
//
// A head built on the known one is adopted: the worktree fast-forwards to
// it, or, holding unpushed commits of a round, must merge it first (never
// rebase). A head that does not contain the known one rewrote the history
// (the author rebased, force-pushed or rolled the branch back): the
// worktree is replaced by it, since anything built on the old history would
// put back what the author removed, and an unpushed attempt is dropped.
// `--discard` returns the worktree to the PR head whatever it holds, to end
// a round whose work was not pushed.
// qwen autofix-pr sync は他の人がプッシュした PR の先端を取り込み、次のプッシュの起点として記録する。
// 即座には更新されない refs/pull/<n>/head でなく、リースが保護する実際のプッシュ先ブランチから先端を読む。
// 既知の先端に新しいコミットが積まれていれば作業ツリーを早送りし、周期の未プッシュのコミットがあればリベースせず先にマージする。
// 既知の先端を含まないなら、作成者がリベース、強制プッシュ、巻き戻しなどで履歴を書き換えた。
// 古い履歴で作業を続けて削除済みの内容を復活させないよう、新しい履歴に置き換え未プッシュの試行を破棄する。
// --discard は未プッシュの周期を終了するため、作業ツリーの内容によらず PR の先端に戻す。

// 【補足】このファイルの役割: `qwen autofix-pr sync <pr> [--discard] [--task]` サブコマンドの実装。
// - packages/cli/src/commands/autofix-pr.ts が withRefusals(syncCommand) として登録し、AutofixPrRefusal を
//   機械可読な JSON 1 行に変換する（refusal.ts）。
// - /autofix-pr スキル（packages/core/src/skills/bundled/autofix-pr/SKILL.md）が各周期（round）の最初に呼び、
//   出力 JSON（SyncOutcome）の synced / action / reason を見て次の手順（マージ、修正、終了など）を決める。
// - 主な依存: state.ts（状態ファイル・ロック）、worktree.ts（作業ツリーの検証と git 実行）、push.ts（PR の最新情報）、
//   fix.ts（バックグラウンド修正の検出）。
// - 2 つの作業モードがある: 専用の作業ツリー（git worktree）で修正する通常モードと、
//   利用者自身のチェックアウトで直接修正する in-place モード。in-place では利用者のファイルを決して消さない方針。

import type { CommandModule } from 'yargs';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { isWithinRoot } from '../../config/path-comparison.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import { git, gitOpt, gitRaw } from '../review/lib/git.js';
import { liveDestination, withLiveBase } from './push.js';
import {
  assertTreeHasNoWatchFiles,
  assertWatchFilesNotTracked,
  assertWatching,
  TASK_OPTION,
  taskArg,
  autofixPrPaths,
  statePaths,
  trustAnchor,
  resolveWatchRoot,
  requireState,
  withKnownHead,
  withWatchLock,
  writeState,
  type AutofixPrPaths,
} from './state.js';
import {
  checkoutHoldsWork,
  hasUncommittedChanges,
  isAncestor,
  networkGit,
  networkGitEnv,
  requireWorktree,
  SwitchBackRefused,
} from './worktree.js';
import { assertNoFixInFlight, clearAbandonedFix } from './fix.js';
import { AutofixPrRefusal } from './refusal.js';

// 【補足】sync の結果。synced が true なら作業ツリーは PR の先端（またはそれを含む状態）にそろい、次の修正に進める。
// false の場合は reason（人と LLM 向けの説明）や action（'merge' なら手元でマージが必要）で次の行動を示す。
export interface SyncOutcome {
  synced: boolean;
  headSha: string;
  /** Whether the PR head differs from the one the watch knew. */
  // PR の先端が監視の把握していたものと異なるかどうか。
  moved: boolean;
  /** When not synced: what the worktree must do first. */
  // 同期できていない場合に、作業ツリーで先に必要な操作。
  action?: 'merge';
  reason?: string;
  /** Unpushed commits dropped: the author rewrote the history they were
   * made on, or `--discard` asked for it. */
  // 作成者が基になった履歴を書き換えたか --discard が指定されたため、破棄した未プッシュのコミット数。
  dropped?: number;
  /** `--discard` threw away uncommitted changes as well. */
  // --discard が未コミットの変更も破棄したことを示す。
  discardedChanges?: true;
  /** Commits the worktree holds that the PR does not: a round's work not
   * pushed yet — or left behind by a round that never ended. */
  // 作業ツリーにあって PR にないコミット。
  // まだプッシュしていない周期の作業か、終了しなかった周期が置き去りにした作業。
  unpushed?: number;
  /** A background fix whose session ended before its round went on: its
   * marker is gone, and the round discards what the worktree holds. */
  // 周期が続行する前にセッションが終了したバックグラウンド修正。
  // そのマーカーは削除済みで、周期は作業ツリーの内容を破棄する。
  abandonedFix?: { startedAt: string | null };
}

/**
 * `task` is the scheduled task that woke the round: a round starts with
 * `sync`, so one a replaced task's queued fire began goes no further.
 */
// task はこの周期を起動した定期タスク。
// 周期は sync から始まるため、登録し直す前のタスクの実行がキューに残っていてもここから先には進まない。
export function runSync(
  prNumber: number,
  discard = false,
  task?: string,
): SyncOutcome {
  // 【補足】監視の状態を持つ作業ツリー（ルート）を特定し、PR ごとのロック（withWatchLock）の中で処理する。
  // 同じ PR に対する他のヘルパー（push, snapshot など）と同時に作業ツリーを動かさないための排他制御。
  // ロックを取れなければ 'busy' の拒否になる。
  const root = resolveWatchRoot(prNumber);
  const paths = autofixPrPaths(root, prNumber);
  return withWatchLock(paths, prNumber, () => {
    // Before anything moves: the attempt's agent may be working in the
    // worktree. Only the session that owns the watch removes a marker its
    // session left behind (Section 6.14): `syncLocked` checks it first.
    // 何か動かす前に、作業ツリーで試行のエージェントがまだ作業中でないか確認する。
    // セッションが放置したマーカーを消せるのは監視を所有するセッションだけなので、syncLocked はこれを最初に調べる（第6.14節）。
    assertNoFixInFlight(paths, prNumber);
    // Removed once the sync answered: one that fails keeps it for the
    // next, which then reports it.
    // 同期結果を返してから取り除く。
    // 失敗した場合は次回に残して、そのとき報告する。
    const outcome = syncLocked(paths, prNumber, discard, root, task);
    const abandonedFix = clearAbandonedFix(paths);
    return abandonedFix ? { ...outcome, abandonedFix } : outcome;
  });
}

// 【補足】ロック取得後の sync 本体。大まかな流れ:
//   1. 状態ファイルを読み（requireState）、監視中かつ起動元タスクが正しいか確認する（assertWatching）。
//   2. 作業ツリーが使える状態か確認する（requireWorktree）。
//   3. PR ブランチの最新の先端（prHead）をフェッチする（discard 時は失敗しても既知の先端で続行）。
//   4. 既知の先端（known）・現在の HEAD・prHead の祖先関係で分岐する:
//      - discard: 強制的に prHead へリセットし、未追跡ファイルも消す。
//      - known が prHead の祖先でない: 履歴が書き換えられたので prHead へリセット（in-place では拒否）。
//      - HEAD が prHead より遅れているだけ: 早送り（--ff-only）マージ。
//      - 双方に独自のコミットがある: action: 'merge' を返し、マージを LLM 側に任せる（リベースは禁止）。
//   5. サブモジュールをそろえ、状態ファイルに新しい既知の先端を書き込み、最後に作業ツリーがクリーンか確認する。
function syncLocked(
  paths: AutofixPrPaths,
  prNumber: number,
  discard: boolean,
  root: string,
  task: string | undefined,
): SyncOutcome {
  const state = requireState(paths.statePath, prNumber);
  assertWatching(state, task);
  // An in-place watch works in the checkout the state names, not the
  // worktree path the PR number alone derives.
  // in-place の監視は状態に記録されたチェックアウトで作業する。
  // PR 番号だけで導いた作業ツリーのパスは使わない。
  paths = statePaths(root, state);
  const worktree = paths.worktreePath;
  const inPlace = state.inPlace === true;
  if (discard && inPlace) {
    throw new Error(
      `an in-place watch never discards the user's checkout (${worktree}); commit or stash what it holds, or end the watch with \`qwen autofix-pr cleanup ${prNumber}\``,
    );
  }
  try {
    requireWorktree(
      paths,
      prNumber,
      root,
      discard,
      trustAnchor(state),
      inPlace,
    );
  } catch (err) {
    // Git refused to take the worktree back to the watch's branch: it
    // cannot be cleaned, as one still dirty after discarding is not.
    // git が監視用のブランチに戻すのを拒否した場合は、変更を破棄してもまだ汚れが残る場合と同様に、作業ツリーを片付けられない。
    if (err instanceof SwitchBackRefused) {
      return {
        synced: false,
        headSha: state.lastKnownHeadSha,
        moved: false,
        reason: err.message,
      };
    }
    throw err;
  }

  const known = state.lastKnownHeadSha;
  // The state with the PR's base as GitHub names it now.
  // GitHub が現在示している PR のベースを反映した状態。
  let current = state;
  // FETCH_HEAD is per worktree, so in the worktree mode this leaves the
  // user's checkout alone. An in-place watch IS the user's checkout, where
  // a concurrent fetch (an IDE's autofetch, another terminal) rewrites
  // FETCH_HEAD between the fetch and the read: fetch and read the watch's
  // private ref instead, as prepare does.
  // FETCH_HEAD は作業ツリーごとにあるので、専用作業ツリー方式では利用者のチェックアウトに影響しない。
  // in-place では作業場所自体が利用者のチェックアウトで、IDE や別端末のフェッチが取得と読み取りの間に FETCH_HEAD を書き換えることがある。
  // prepare と同じく監視用の非公開参照に取得し、そこから読む。
  // 【補足】アロー関数をローカル変数に入れたクロージャー。呼ぶたびに PR の最新状態（liveDestination）を取得し、
  // 外側の current も書き換える（Java のラムダと違い、外側の let 変数を再代入できる）。
  const fetchPrHead = (): string => {
    const live = liveDestination(state, prNumber);
    if (live.state !== 'OPEN') {
      throw new AutofixPrRefusal(
        'pr_closed',
        `PR #${prNumber} is ${live.state.toLowerCase()}; there is no head to follow.`,
      );
    }
    current = withLiveBase(state, live, prNumber);
    // Submodules are fetched by `alignSubmodules`, as each one needs it: a
    // submodule commit that cannot be fetched must not fail the PR's own.
    // サブモジュールは必要なものを alignSubmodules が取得する。
    // 取得できないサブモジュールのコミットがあっても PR 自身のフェッチは失敗させない。
    networkGit([
      '-C',
      worktree,
      'fetch',
      '--quiet',
      '--no-recurse-submodules',
      state.pushTarget,
      inPlace
        ? `+refs/heads/${state.headRefName}:${paths.headRef}`
        : `refs/heads/${state.headRefName}`,
    ]);
    return git(
      '-C',
      worktree,
      'rev-parse',
      inPlace ? `${paths.headRef}^{commit}` : 'FETCH_HEAD^{commit}',
    );
  };
  let prHead: string;
  if (discard) {
    // Ending a round must not depend on the PR still having a branch: a
    // closed PR, a deleted branch or a lost connection leave the worktree
    // at the head the watch last knew.
    // 周期を終えるのに PR のブランチがまだ存在することを必須としない。
    // PR が閉じた、ブランチが消えた、接続が切れた場合は監視が最後に把握した先端に作業ツリーを戻す。
    try {
      prHead = fetchPrHead();
    } catch {
      prHead = known;
    }
  } else {
    prHead = fetchPrHead();
  }
  // The branch check in requireWorktree ran before the network round-trips;
  // the user may have switched branches while they waited. Revalidate
  // immediately before reading HEAD and moving the checkout — advancing the
  // branch the user switched to is exactly the mid-round switch refusal.
  // requireWorktree でのブランチ確認はネットワークへの問い合わせ前なので、その間に利用者が切り替えた可能性がある。
  // 利用者の移動先のブランチを進めないよう、HEAD を読んでチェックアウトを動かす直前に再検証する。
  if (inPlace) {
    const nowBranch = gitOpt('-C', worktree, 'symbolic-ref', '-q', 'HEAD');
    if (nowBranch !== `refs/heads/${state.branch}`) {
      throw new AutofixPrRefusal(
        'worktree_dirty',
        `${worktree} has ${nowBranch ? `branch ${nowBranch.replace(/^refs\/heads\//, '')}` : 'a detached HEAD'} checked out, not ${state.branch}; switch it back before pushing or syncing.`,
      );
    }
  }
  const head = git('-C', worktree, 'rev-parse', 'HEAD');
  const moved = prHead !== known;
  // Commits of a round that are not on the PR: the worktree's own work.
  // Not the PR head's either: a round that merged it holds its commits.
  // PR にはない、その周期の作業ツリー独自のコミット。
  // 周期が PR の先端をマージしていればその先端のコミットも手元にあるため、これらは独自分から除く。
  // 【補足】`git rev-list --count HEAD --not known prHead` は「HEAD から到達できるが known と prHead からは
  // 到達できない」コミット数。gitOpt が失敗して null を返すと `?? 'NaN'` で NaN になり、直後の検査で例外にする。
  const own = Number(
    gitOpt(
      '-C',
      worktree,
      'rev-list',
      '--count',
      'HEAD',
      '--not',
      known,
      prHead,
    ) ?? 'NaN',
  );
  if (!Number.isInteger(own)) {
    throw new Error(`git cannot count the unpushed commits in ${worktree}`);
  }

  let dropped: number | undefined;
  let discardedChanges = false;
  if (discard) {
    // Whatever git can still read of it: a worktree it cannot read is
    // reset all the same, and judged again below.
    // この時点で git が読める範囲を使う。
    // 読めない作業ツリーもリセットした後に改めて判定する。
    discardedChanges = dirtyOrUnreadable(worktree);
    git(
      '-C',
      worktree,
      'reset',
      '--hard',
      '--quiet',
      '--no-recurse-submodules',
      prHead,
    );
    // `-ff`: an untracked nested repository would survive one `-f`, and
    // keep the worktree from ever being clean again.
    // -ff を使う。
    // -f が1つだけでは未追跡の入れ子リポジトリが残り、作業ツリーを変更のない状態に戻せない。
    git('-C', worktree, 'clean', '-ffdq');
    alignSubmodules(worktree);
    if (own > 0) dropped = own;
    if (dirtyOrUnreadable(worktree)) {
      if (moved || current !== state) {
        writeState(paths.statePath, withKnownHead(current, prHead));
      }
      return {
        synced: false,
        headSha: prHead,
        moved,
        reason: `${worktree} is still not clean after discarding (a submodule git could not reset?); remove it with \`qwen autofix-pr cleanup ${prNumber} --force\` and prepare the watch again`,
      };
    }
  } else if (!isAncestor(worktree, known, prHead)) {
    // The author rewrote the history the watch knew.
    // 作成者が監視の知っていた履歴を書き換えた。
    if (inPlace) {
      // The user's branch is theirs to reconcile: no reset, ever.
      // 利用者自身のブランチの履歴を調整するのは本人に任せ、リセットは行わない。
      return {
        synced: false,
        headSha: prHead,
        moved,
        reason: `the author rewrote the PR's history; reconcile ${worktree} with the new head ${prHead.slice(0, 12)} yourself — an in-place watch never resets your branch`,
      };
    }
    if (hasUncommittedChanges(worktree)) {
      throw new AutofixPrRefusal(
        'worktree_dirty',
        `${worktree} has uncommitted changes; commit or discard them before moving it to the new PR head.`,
      );
    }
    git(
      '-C',
      worktree,
      'reset',
      '--hard',
      '--quiet',
      '--no-recurse-submodules',
      prHead,
    );
    alignSubmodules(worktree);
    if (own > 0) dropped = own;
    // 【補足】ここに来るのは「known は prHead の祖先（履歴は書き換えられていない）」場合。
    // HEAD が prHead と異なり、かつ HEAD が prHead をまだ含んでいないなら、早送りかマージが必要。
  } else if (head !== prHead && !isAncestor(worktree, prHead, head)) {
    if (!isAncestor(worktree, head, prHead)) {
      return {
        synced: false,
        headSha: prHead,
        moved,
        action: 'merge',
        reason:
          `the worktree has ${own} unpushed commit(s) and the PR head ${prHead.slice(0, 12)} was pushed on top of the known head: ` +
          `merge ${prHead} into the worktree (never rebase), then run sync again`,
      };
    }
    // The checkout holds the watch's own files under .qwen/tmp: they are
    // not the user's work.
    // チェックアウトの .qwen/tmp 下にある監視自身のファイルは利用者の作業に数えない。
    const dirty = inPlace
      ? (checkoutHoldsWork(worktree) ?? true)
      : hasUncommittedChanges(worktree);
    if (dirty) {
      if (inPlace) {
        return {
          synced: false,
          headSha: prHead,
          moved,
          reason: `${worktree} has uncommitted changes; commit or stash them before the round moves it to the new PR head.`,
        };
      }
      throw new AutofixPrRefusal(
        'worktree_dirty',
        `${worktree} has uncommitted changes; commit or discard them before moving it to the new PR head.`,
      );
    }
    if (inPlace) {
      assertWatchFilesNotTracked(worktree, prNumber);
      assertTreeHasNoWatchFiles(worktree, prNumber, prHead);
      // The dirty gate ignores ignored files on purpose; the merge must not
      // overwrite them when the PR head starts tracking the same path.
      // --no-overwrite-ignore refuses instead, and the collision is the
      // user's to resolve — an in-place watch never destroys their files.
      // 変更確認では無視対象のファイルを意図的に飛ばす。
      // PR が同じパスの追跡を始めてもそれらをマージで上書きしないよう、--no-overwrite-ignore を使って拒否する。
      // in-place の監視は利用者のファイルを消さず、衝突の解決は本人に委ねる。
      try {
        git(
          '-c',
          'submodule.recurse=false',
          '-C',
          worktree,
          'merge',
          '--ff-only',
          '--quiet',
          '--no-overwrite-ignore',
          prHead,
        );
      } catch (err) {
        // 【補足】git の標準エラー出力から「would be overwritten by merge」の後に並ぶファイル名を拾い、
        // どの無視対象ファイルと衝突したかを利用者に具体的に示す。`as { stderr?: unknown }` は型アサーションで、
        // execFileSync の例外オブジェクトが stderr プロパティを持つ前提で読む（実行時の変換はしない）。
        const stderr = String((err as { stderr?: unknown }).stderr ?? '');
        const lines = stderr.split('\n');
        const header = lines.findIndex((line) =>
          line.includes('would be overwritten by merge'),
        );
        const collided: string[] = [];
        if (header !== -1) {
          for (const line of lines.slice(header + 1)) {
            const trimmed = line.trim();
            if (trimmed === '' || trimmed.startsWith('Please')) break;
            collided.push(trimmed);
          }
        }
        return {
          synced: false,
          headSha: prHead,
          moved,
          reason:
            collided.length > 0
              ? `the PR head starts tracking ${collided.join(', ')}, which ${worktree} holds as ignored file(s); move aside or unignore them, then sync again — an in-place watch never overwrites your files`
              : `the fast-forward of ${worktree} to ${prHead.slice(0, 12)} failed: ${stderr.trim().split('\n').slice(-3).join(' ') || (err as Error).message}`,
        };
      }
    } else {
      git(
        '-c',
        'submodule.recurse=false',
        '-C',
        worktree,
        'merge',
        '--ff-only',
        '--quiet',
        prHead,
      );
    }
    // In the user's checkout a submodule holding work is left alone, and
    // one whose target commit would overwrite an ignored file is reported.
    // 利用者のチェックアウトでは、未反映の作業を持つサブモジュールに手を加えない。
    // 移動先のコミットが無視対象のファイルを上書きしかねない場合はそのサブモジュールを報告する。
    const collisions: string[] = [];
    alignSubmodules(worktree, inPlace, inPlace ? collisions : undefined);
    if (collisions.length > 0) {
      return {
        synced: false,
        headSha: prHead,
        moved,
        reason: submoduleCollisionReason(collisions),
      };
    }
  }

  if (!discard && (head === prHead || isAncestor(worktree, prHead, head))) {
    // The worktree contains the PR head already (a round merged it): a
    // merge moves the gitlinks, not the checked-out submodules. Nothing was
    // checked for uncommitted changes on this path, so a submodule holding
    // work of its own is left for the check below.
    // 作業ツリーが PR の先端を含む場合、上位ツリーの gitlink が移動してもチェックアウト済みのサブモジュール自体は動かない。
    // この経路では未コミット変更をまだ調べていないので、独自の作業を持つサブモジュールは後の確認に任せる。
    const collisions: string[] = [];
    alignSubmodules(worktree, true, inPlace ? collisions : undefined);
    if (collisions.length > 0) {
      return {
        synced: false,
        headSha: prHead,
        moved,
        reason: submoduleCollisionReason(collisions),
      };
    }
  }
  if (moved || current !== state) {
    writeState(paths.statePath, withKnownHead(current, prHead));
  }
  // A submodule the new head moved, which git could not check out, would
  // otherwise be committed back to its old commit by the next fix.
  // 新しい先端が指定するサブモジュールのコミットを git がチェックアウトできなかった場合、その状態を放置すると次の修正で古いコミットへ戻す変更を誤ってコミットしてしまう。
  const stillDirty = inPlace
    ? (checkoutHoldsWork(worktree) ?? true)
    : dirtyOrUnreadable(worktree);
  if (!discard && stillDirty) {
    return {
      synced: false,
      headSha: prHead,
      moved,
      ...(dropped === undefined ? {} : { dropped }),
      reason: inPlace
        ? `${worktree} is not clean at ${prHead.slice(0, 12)}: it has uncommitted or untracked files, or a submodule holding work or one whose recorded commit could not be fetched; commit or stash what it holds, or fetch the submodule's commit yourself`
        : `${worktree} is not clean at ${prHead.slice(0, 12)}: it has uncommitted or untracked files, or a submodule git could not move; run \`qwen autofix-pr sync ${prNumber} --discard\``,
    };
  }
  // 【補足】スプレッド構文 `...(条件 ? {} : { key })` で、値があるときだけプロパティを足している。
  // JSON 出力に不要なキー（undefined 値）を含めないための書き方。`true as const` はリテラル型 true として扱わせる指定。
  return {
    synced: true,
    headSha: prHead,
    moved,
    ...(dropped === undefined ? {} : { dropped }),
    ...(discardedChanges ? { discardedChanges: true as const } : {}),
    ...(!discard && dropped === undefined && own > 0 ? { unpushed: own } : {}),
  };
}

/** A submodule fetch gets less than the helper's own time. */
// サブモジュールを1件フェッチする時間は、ヘルパー全体の制限時間より短くする。
const SUBMODULE_FETCH_TIMEOUT_MS = 60_000;
/** All the submodule fetches of one `sync` together. */
// sync 1回ですべてのサブモジュールをフェッチする合計時間。
const SUBMODULE_FETCH_BUDGET_MS = 180_000;

interface Alignment {
  root: string;
  /** Leave a submodule that holds work a reset would lose. */
  // リセットすると作業を失うサブモジュールはそのまま残す。
  keepWork: boolean;
  deadline: number;
  /** When present (an in-place watch), ignored-file collisions are
   * collected here and the submodule is left untouched instead of reset. */
  // in-place の監視では、無視対象ファイルとの衝突をここに集め、そのサブモジュールをリセットせず残す。
  collisions?: string[];
}

/**
 * Moves the checked-out submodules to the commits the worktree's head
 * records, and cleans them. Only checked-out submodules are visited (one
 * that is not would get a gitfile pointing nowhere, and leave the worktree
 * unreadable). `foreach` only lists them: a child it starts would outlive a
 * timeout that kills the top-level git, and go on changing the submodule
 * after the helper returned. A commit a submodule lacks is fetched from its
 * own remote, under the protocol policy git applies to submodules.
 */
// チェックアウト済みのサブモジュールを、上位作業ツリーの先端が記録したコミットにそろえて片付ける。
// 未展開のものまで処理すると参照先のない gitfile ができ、作業ツリーを読めなくなるため対象外。
// foreach は一覧取得だけに使う。
// foreach が子プロセスを起動すると、最上位の git を終了させる時間切れの後も生き残り、ヘルパーが戻った後もサブモジュールを変更し続けてしまう。
// 不足するコミットは git のサブモジュール用プロトコルポリシーの下で、自身のリモートからフェッチする。
function alignSubmodules(
  repository: string,
  keepWork = false,
  collisions?: string[],
): void {
  alignLevel(
    repository,
    {
      root: realpathSync(repository),
      keepWork,
      deadline: Date.now() + SUBMODULE_FETCH_BUDGET_MS,
      collisions,
    },
    0,
  );
}

// 【補足】alignSubmodules() から再帰的に呼ばれ、1 階層ずつサブモジュールを記録どおりのコミットへリセットする。
// depth は入れ子の深さで、8 を超えたら打ち切る（【推測】循環や極端な入れ子への防御）。
// 各サブモジュールについて: 自分の管理下か確認 → 不足コミットをフェッチ → 作業を守る指定なら残す →
// in-place なら無視対象ファイルとの衝突を確認 → reset --hard と clean → 次の階層へ。
function alignLevel(
  repository: string,
  alignment: Alignment,
  depth: number,
): void {
  // One level at a time: a nested submodule's commit is the one its parent
  // records once the parent has moved, so it is listed only then.
  // 1階層ずつ処理する。
  // 入れ子のサブモジュールが使うコミットは親が移動した後の記録で決まるので、その時点で初めて列挙する。
  if (depth > 8) return;
  // NUL-terminated: a path the PR names may hold a newline, and read by
  // lines, what follows it would pass for another submodule.
  // PR が指定するパスには改行を含められるため NUL で終端する。
  // 行単位で読むと改行より後を別のサブモジュールと取り違える。
  const listed = gitOpt(
    '-C',
    repository,
    'submodule',
    'foreach',
    '--quiet',
    'printf "%s %s\\0" "$sha1" "$sm_path"',
  );
  if (!listed) return;
  const modules = gitOpt(
    '-C',
    repository,
    'rev-parse',
    '--git-path',
    'modules',
  );
  let ownModules: string | null = null;
  try {
    if (modules !== null)
      ownModules = realpathSync(resolve(repository, modules));
  } catch {
    // No submodule git directory here yet.
    // ここにはサブモジュールの Git ディレクトリがまだない。
  }
  for (const record of listed.split('\0')) {
    // 【補足】`<sha> <path>` を分解する。40〜64 桁は SHA-1（40）と SHA-256（64）の両方に対応するため。
    // `s` フラグで `.` が改行にも一致し、改行を含むパスでも 1 件として扱える。
    const match = /^([0-9a-f]{40,64}) (.+)$/s.exec(record);
    if (!match) continue;
    const [, sha, path] = match;
    const dir = join(repository, path);
    if (!isOwnSubmodule(dir, alignment.root, ownModules)) continue;
    if (gitOpt('-C', dir, 'cat-file', '-e', `${sha}^{commit}`) === null) {
      fetchSubmoduleCommit(dir, sha, alignment.deadline);
    }
    if (alignment.keepWork && holdsWork(dir, sha)) continue;
    if (alignment.collisions) {
      // The dirty gate ignores ignored files on purpose; a reset would
      // overwrite one the target commit tracks, at the same path or across
      // a file/directory transition. An unreadable listing is a refusal
      // too — never an assumption that there is nothing to lose.
      // 変更確認では無視対象のファイルを敢えて数えないが、リセット先が同じパスを追跡していたりファイルとディレクトリが入れ替わったりすると上書きされる。
      // パス一覧を読めない場合も拒否し、失われるものがないと推測しない。
      const collided = ignoredCollisions(dir, sha);
      const rel = relative(alignment.root, dir);
      if (collided === null) {
        alignment.collisions.push(`${rel}: (path listing unreadable)`);
        continue;
      }
      if (collided.length > 0) {
        alignment.collisions.push(...collided.map((p) => `${rel}: ${p}`));
        continue;
      }
    }
    if (
      gitOpt(
        '-C',
        dir,
        'reset',
        '--hard',
        '--quiet',
        '--no-recurse-submodules',
        sha,
      ) !== null
    ) {
      gitOpt('-C', dir, 'clean', '-ffdq');
      alignLevel(dir, alignment, depth + 1);
    }
  }
}

/**
 * Whether `dir` is a submodule checked out inside the worktree, with a
 * repository of its own: inside a plain directory `git -C` finds the
 * enclosing repository, and through a `.git` file naming another one — or
 * a `core.worktree` naming another tree — a reset would move that
 * repository's branch, or write to that tree.
 */
// dir が作業ツリー内にチェックアウトされた独自のリポジトリを持つサブモジュールかを確かめる。
// 通常のディレクトリで git -C を使うと外側の親リポジトリを見つけてしまうし、.git ファイルが別のリポジトリを指していたり core.worktree が別のツリーを指していたりすれば、リセットがそのリポジトリのブランチを動かしたり、そのツリーに書き込んだりしてしまう。
function isOwnSubmodule(
  dir: string,
  root: string,
  ownModules: string | null,
): boolean {
  try {
    const real = realpathSync(dir);
    if (real === root || !isWithinRoot(real, root)) return false;
    const top = gitOpt('-C', dir, 'rev-parse', '--show-toplevel');
    const gitDir = gitOpt('-C', dir, 'rev-parse', '--absolute-git-dir');
    if (top === null || gitDir === null || realpathSync(top) !== real) {
      return false;
    }
    // Where `git submodule` puts it, or embedded in the submodule itself.
    // git submodule が配置する場所、またはサブモジュール自身に埋め込まれた場所。
    const realGitDir = realpathSync(gitDir);
    return (
      isWithinRoot(realGitDir, real) ||
      (ownModules !== null && isWithinRoot(realGitDir, ownModules))
    );
  } catch {
    return false;
  }
}

/** The refusal naming the submodules whose reset would overwrite an
 * ignored file of the user's, or whose path listings could not be read. */
// リセットすると利用者の無視対象ファイルを上書きするか、パス一覧を読めなかったサブモジュールを名前付きで示す拒否理由。
function submoduleCollisionReason(collisions: string[]): string {
  return `in-place sync refused to reset submodule(s): the PR head's tracked paths collide with ignored files in your checkout, or a path listing could not be read (${collisions.join('; ')}); resolve them, then sync again — an in-place watch never overwrites your files`;
}

/**
 * Ignored files of a submodule that the target commit's tracked paths would
 * overwrite: the exact path, or a file/directory transition in either
 * direction (an ignored directory whose path the target tracks as a blob,
 * or an ignored file the target tracks under as a directory). Both listings
 * are NUL-delimited, so a C-quoted path cannot dodge the match. Comparisons
 * honor the submodule's core.ignorecase: on a case-insensitive filesystem
 * differently cased names are the same path. Returns null when either
 * listing cannot be read — the caller must then refuse the reset, not
 * assume there is nothing to lose.
 */
// サブモジュールの無視対象のうち、移動先の追跡パスで上書きされるものを調べる。
// 同一パスに加え、無視したディレクトリがファイルになる場合や、無視したファイルの下をディレクトリとして追跡する場合も含む。
// 両方の一覧を NUL 区切りで読み、C 形式の引用で照合結果が変わらないようにする。
// 比較にはサブモジュールの core.ignorecase を反映する（大文字小文字を区別しないファイルシステムでは、表記の違う名前も同じパスとみなす）。
// どちらかの一覧を読めなければ null を返し、呼び出し側は失われるものがないと推測せずリセットを拒否する。
function ignoredCollisions(dir: string, sha: string): string[] | null {
  const decode = (buf: Buffer): string | null => {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      return null;
    }
  };
  let ignoredRaw: string;
  let trackedRaw: string;
  try {
    // gitRaw, not gitOpt: a large ignored dependency tree runs past the
    // 1 MiB default buffer, and a failed read must not read as "no ignored
    // files". A failure throws and refuses the reset below.
    // gitOpt でなく gitRaw を使う。
    // 無視した依存関係のディレクトリが大きいと既定の1 MiB のバッファーを超える。
    // 読み取り失敗を「無視対象なし」とせず、例外にして後のリセットを拒否する。
    const ignoredDecoded = decode(
      gitRaw(
        '-C',
        dir,
        'ls-files',
        '--others',
        '--ignored',
        '--exclude-standard',
        '-z',
      ),
    );
    const trackedDecoded = decode(
      gitRaw('-C', dir, 'ls-tree', '-r', '--name-only', '-z', sha),
    );
    if (ignoredDecoded === null || trackedDecoded === null) return null;
    ignoredRaw = ignoredDecoded;
    trackedRaw = trackedDecoded;
  } catch {
    return null;
  }
  // Git's own view of the filesystem: core.ignorecase is set where
  // differently cased names identify the same path. Folding more than git
  // does (Unicode case) only over-refuses, which is the safe direction.
  // git 自身のファイルシステム認識に従う。大文字・小文字だけが違う名前が同じパスを指す環境では core.ignorecase が設定されている。
  // Unicode のケース変換で git より多くのものを同一視しても、余分に拒否する安全側の誤判定にとどまる。
  const ignoreCase =
    gitOpt('-C', dir, 'config', '--bool', 'core.ignorecase') === 'true';
  const norm = (p: string): string => (ignoreCase ? p.toLowerCase() : p);
  // 【補足】ignoredSet は無視対象のパスそのもの、ignoredAncestors はその祖先ディレクトリの集合。
  // 例: 無視対象 `node_modules/a/b.js` → ignoredAncestors に `node_modules` と `node_modules/a` が入る。
  const ignoredSet = new Set<string>();
  const ignoredAncestors = new Set<string>();
  for (const raw of ignoredRaw.split('\0')) {
    if (raw === '') continue;
    // An entirely ignored directory is listed with a trailing slash.
    // ディレクトリ全体が無視対象なら、一覧に末尾のスラッシュが付く。
    const p = norm(raw.endsWith('/') ? raw.slice(0, -1) : raw);
    ignoredSet.add(p);
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) {
      ignoredAncestors.add(parts.slice(0, i).join('/'));
    }
  }
  if (ignoredSet.size === 0) return [];
  const collisions: string[] = [];
  for (const raw of trackedRaw.split('\0')) {
    if (raw === '') continue;
    const t = norm(raw);
    // The target tracks an ignored path itself, or a path under it.
    // 移動先が無視されたパス自体か、その下のパスを追跡している。
    if (ignoredSet.has(t) || ignoredAncestors.has(t)) {
      collisions.push(raw);
      continue;
    }
    // The target tracks a directory where an ignored file sits.
    // 無視対象のファイルがある位置を、移動先ではディレクトリとして追跡する。
    const parts = t.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (ignoredSet.has(parts.slice(0, i).join('/'))) {
        collisions.push(raw);
        break;
      }
    }
  }
  return collisions;
}

/**
 * Whether a reset would lose work held in a submodule: uncommitted
 * changes, or commits the recorded one does not contain.
 */
// リセットによりサブモジュールの未コミット変更や、記録したコミットに含まれない独自コミットを失うか調べる。
function holdsWork(dir: string, sha: string): boolean {
  try {
    return hasUncommittedChanges(dir) || !isAncestor(dir, 'HEAD', sha);
  } catch {
    return true;
  }
}

/** A worktree git cannot read counts as not clean. */
// git が状態を読み取れない作業ツリーはクリーンとしない。
function dirtyOrUnreadable(worktree: string): boolean {
  try {
    return hasUncommittedChanges(worktree);
  } catch {
    return true;
  }
}

// 【補足】サブモジュールに不足しているコミットを origin から 1 件フェッチする。
// タイムアウトは 1 件あたりの上限と sync 全体の残り予算の小さい方。時間切れは SIGKILL で確実に止める。
// 失敗しても例外にせず、後続のリセット失敗 → synced:false という形で呼び出し元に伝わる。
function fetchSubmoduleCommit(
  dir: string,
  sha: string,
  deadline: number,
): void {
  const timeout = Math.min(SUBMODULE_FETCH_TIMEOUT_MS, deadline - Date.now());
  if (timeout <= 0) return;
  try {
    execFileSync(
      'git',
      ['-C', dir, 'fetch', '--quiet', '--no-recurse-submodules', 'origin', sha],
      {
        timeout,
        killSignal: 'SIGKILL',
        stdio: 'ignore',
        // As in `git submodule` itself: transports a submodule's URL may
        // use only with the user's own consent (`file://` among them) stay
        // refused.
        // git submodule 自身と同じく、明示的な利用者の同意を要する通信方式（file:// など）のサブモジュール URL は拒否したままにする。
        env: { ...networkGitEnv(), GIT_PROTOCOL_FROM_USER: '0' },
      },
    );
  } catch {
    // Not fetched: the reset fails, and sync answers synced:false.
    // フェッチできなかった場合はリセットが失敗し、sync は synced:false を返す。
  }
}

// 【補足】yargs のサブコマンド定義。runSync() の結果（SyncOutcome）を 1 行の JSON で標準出力に書く。
// --task は定期タスクの識別子で、置き換え済みの古いタスクからの実行を assertWatching() で弾くために使う。
export const syncCommand: CommandModule = {
  command: 'sync <pr>',
  describe:
    'Adopt a PR head pushed by someone else: fast-forward the worktree to it, say what to merge first, or follow a rewritten history',
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .option('discard', {
        type: 'boolean',
        default: false,
        describe:
          "Return the worktree to the PR head, dropping a round's unpushed commits and uncommitted changes",
      })
      .option('task', TASK_OPTION),
  handler: (argv) => {
    writeStdoutLine(
      JSON.stringify(
        runSync(Number(argv['pr']), Boolean(argv['discard']), taskArg(argv)),
      ),
    );
  },
};
