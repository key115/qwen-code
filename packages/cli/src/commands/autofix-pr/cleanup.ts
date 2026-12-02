/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-pr cleanup`: end a watch. The worktree, its branch and the
// state file go away together, unless the worktree or the branch still holds
// work the PR does not have, or another checkout has the branch; then all
// three stay so the user can pick it up.
// qwen autofix-pr cleanup は監視を終了する。
// 作業ツリー、監視用ブランチ、状態ファイルはまとめて削除する。
// ただし作業ツリーやブランチに PR に含まれない作業があるか、別のチェックアウトがブランチを使っていれば、利用者が引き継げるよう3つとも残す。

// 【補足】このファイルの役割: `qwen autofix-pr cleanup <pr> [--force] [--take-over]` サブコマンド。
// /autofix-pr スキル（packages/core/src/skills/bundled/autofix-pr/SKILL.md）の「Stop」節（PR のマージ・クローズ、
// ユーザーの停止指示など）や、Start の取り消し時・単発実行（--once 等）の終了時に呼ばれる。
// 監視には 2 種類ある:
// - 通常の監視: prepare.ts が専用の git worktree とブランチ（paths.branch）を作る → 3 点セットで削除。
// - in-place 監視: ユーザー自身のチェックアウトで直接作業する → 監視用ファイルと非公開 ref だけ削除。
// 「失われる作業がないか」の判定（unsavedWork）は status.ts からも再利用される。
// 結果は標準出力に JSON 1 行（removed: true/false と理由）で返し、スキルがそれを読んで報告する。
// 状態ファイルの読み書きは state.ts の withWatchLock() でロックして、並行ヘルパーとの競合を防ぐ。

import type { CommandModule } from 'yargs';
import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isWithinRoot } from '../../config/path-comparison.js';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import { git, gitOpt, refExists, releaseWorktree } from '../review/lib/git.js';
import {
  assertOwnedBySession,
  autofixPrPaths,
  currentSessionId,
  historyPrefix,
  isRegularFile,
  keepHistory,
  readState,
  repoRoot,
  resolveWatchRoot,
  statePaths,
  trustAnchor,
  requireState,
  withWatchLock,
  writeState,
  type AutofixPrPaths,
  type AutofixPrState,
} from './state.js';
import { assertNoFixInFlight } from './fix.js';
import {
  branchHolder,
  checkoutHoldsWork,
  freeing,
  remoteRef,
  untrustedCheckoutGit,
  untrustedGitfile,
  untrustedSubmodules,
} from './worktree.js';

/**
 * The PR head on the remote, when it is reachable and its commit is here.
 * Work pushed from the worktree without the push helper is already on the
 * PR, although the recorded head never moved.
 */
// 接続できるリモートで PR の先端を調べ、そのコミットがローカルにあれば使う。
// push ヘルパーを通さず作業ツリーからプッシュした内容は、記録上の先端が変わっていなくても PR に含まれている。
// 【補足】`refs/pull/<n>/head` は GitHub が各 PR に用意する特殊な ref。remoteRef()（worktree.ts）で
// git ls-remote で問い合わせて SHA を得る（読めなければ undefined/null → 空文字扱い）。SHA-1（40 桁）/ SHA-256（64 桁）の 16 進数でなければ無視し、
// `cat-file -e <sha>^{commit}` でそのコミットがローカルに存在するときだけ返す（存在しないと rev-list で比較できない）。
function livePrHead(state: AutofixPrState, prNumber: number): string | null {
  const sha = remoteRef(state.remote, `refs/pull/${prNumber}/head`) ?? '';
  if (!/^[0-9a-f]{40,64}$/.test(sha)) return null;
  return gitOpt('cat-file', '-e', `${sha}^{commit}`) === null ? null : sha;
}

/**
 * Why the watch must be kept, or null when nothing would be lost. Commits are
 * looked for on the worktree's HEAD, or on the branch once the worktree is
 * gone, and count when no PR head the watch knows of contains them: the
 * recorded and pushed heads, then — only if those leave commits over, since
 * it asks the remote — `liveHead`. Without a recorded head they cannot be
 * ruled out.
 */
// 監視を残す必要がある理由を返し、失われるものがなければ null。
// 作業ツリーの HEAD、またはそれがなければブランチのコミットを調べる。
// 監視が記録した先端、プッシュ済みの先端のどちらにもなく、さらに必要な場合だけリモートの liveHead を確認しても含まれないものを数える。
// 記録された先端がなければ未反映のコミットを否定できない。
// 【補足】判定手順（上から順に、最初に見つかった理由を返す）:
// 1. 作業ツリーがあれば、その .git ファイルやサブモジュールが信頼できるクローンを指しているか検査
//    （改ざんされた .git を通して git を実行すると、攻撃者の設定（フック等）が動きうるため先に弾く）。
// 2. 作業ツリーが本当に独立した git 作業ツリーか（show-toplevel が自分自身か）。
// 3. 未コミットの変更があるか（git status --porcelain、in-place なら checkoutHoldsWork）。
// 4. 作業ツリー HEAD とブランチのそれぞれについて、既知の PR 先端（prHeads）に含まれないコミット数を
//    `git rev-list --count <対象> --not <PR 先端...>` で数える。0 でなければリモートの最新先端（liveHead）も
//    加えて再計算し、それでも残れば「PR に無いコミットがある」として保持理由を返す。
// liveHead は遅延評価のコールバック（`??=` で最初に必要になったときだけ 1 回呼ぶ）。ネットワーク問い合わせを最小化する。
// trustRoot / inPlace は既定値付き引数で、status.ts からの呼び出しやテストで差し替えられる。
export function unsavedWork(
  paths: AutofixPrPaths,
  prHeads: string[] | null,
  liveHead: () => string | null = () => null,
  trustRoot: string = repoRoot(),
  inPlace = false,
): string | null {
  const hasWorktree = existsSync(paths.worktreePath);
  if (hasWorktree) {
    // Trust is anchored to the genuine clone, never to the watch's root
    // worktree: a sibling checkout's `.git` can be rewritten by code that ran
    // inside it, so it must not vouch for a watch nested in it.
    // 信頼の基準は元のクローンであり、監視のルートにした作業ツリーではない。
    // 別のチェックアウトの .git はそこで動くコードに書き換えられるので、その下の監視の正当性を裏付けるものとして使わない。
    const untrusted =
      (inPlace
        ? untrustedCheckoutGit(paths.worktreePath, trustRoot)
        : untrustedGitfile(paths.worktreePath, trustRoot)) ??
      untrustedSubmodules(paths.worktreePath, trustRoot);
    // Not read: git would take the config of a git directory the tree holds.
    // 信頼できない場合は中身を読まない（git を実行しない）。作業ツリー内にある Git ディレクトリの設定を git が採用してしまうため。
    if (untrusted !== null) return untrusted;
    // Inside a directory that is not a worktree of its own, git finds the
    // enclosing clone and would judge that instead.
    // 独立した作業ツリーではないディレクトリで git を実行すると、外側のクローンを見つけ、その状態を判定してしまう。
    const top = gitOpt(
      '-C',
      paths.worktreePath,
      'rev-parse',
      '--show-toplevel',
    );
    if (top === null) return `git cannot read ${paths.worktreePath}`;
    if (realpathSync(top) !== realpathSync(paths.worktreePath)) {
      return `${paths.worktreePath} is not a git worktree, so git cannot tell what it holds`;
    }
    // Explicit: `status.showUntrackedFiles=no` would hide new files, and an
    // `ignore` setting for a submodule (in git config or `.gitmodules`) the
    // changes inside it.
    // No optional locks: `status` asks while a round's agent may commit
    // there, and a refreshed index would take its index.lock.
    // An in-place checkout holds the watch's own files under .qwen/tmp:
    // checkoutHoldsWork does not count them as the user's work.
    // 未追跡ファイルやサブモジュール内部の変更が status.showUntrackedFiles=no、Git 設定、.gitmodules の ignore 指定で隠れないよう、条件を明示する。
    // 周期処理のエージェントがコミットする可能性があるため、status のインデックス更新で index.lock を奪わないよう任意のロックを取らない。
    // in-place のチェックアウトの .qwen/tmp にある監視自身のファイルは checkoutHoldsWork が利用者の作業から除く。
    const holds = inPlace
      ? checkoutHoldsWork(paths.worktreePath)
      : gitOpt(
          '--no-optional-locks',
          '-C',
          paths.worktreePath,
          'status',
          '--porcelain',
          '--untracked-files=normal',
          '--ignore-submodules=none',
        );
    if (holds === null) return `git cannot read ${paths.worktreePath}`;
    if (inPlace ? holds : holds !== '') return 'it has uncommitted changes';
  }
  const hasBranch = refExists(`refs/heads/${paths.branch}`);
  if (!hasWorktree && !hasBranch) return null;
  if (prHeads === null) {
    const where = hasWorktree ? paths.worktreePath : `branch ${paths.branch}`;
    return `${where} may hold commits and no PR head is recorded to compare it with`;
  }
  // Cleanup removes the checkout and the branch, so each one that exists is
  // compared with the PR head: a worktree parked on an older commit says
  // nothing about the branch it was cut from.
  // cleanup はチェックアウトとブランチの両方を削除するので、存在するものをそれぞれ PR の先端と比較する。
  // 作業ツリーが古いコミットにあっても、そこを切り出したブランチの現在の状態は分からない。
  const compared: Array<[string, string[]]> = [];
  if (hasWorktree) {
    compared.push([
      paths.worktreePath,
      ['-C', paths.worktreePath, 'rev-list', '--count', 'HEAD'],
    ]);
  }
  if (hasBranch) {
    compared.push([
      `branch ${paths.branch}`,
      ['rev-list', '--count', `refs/heads/${paths.branch}`],
    ]);
  }
  let live: string | null | undefined;
  for (const [where, args] of compared) {
    let ahead = gitOpt(...args, '--not', ...prHeads);
    if (ahead !== null && ahead !== '0') {
      live ??= liveHead();
      if (live !== null) ahead = gitOpt(...args, '--not', ...prHeads, live);
    }
    if (ahead === null) return `git cannot compare ${where} with the PR head`;
    if (ahead !== '0') {
      return `${where} has ${ahead} commit(s) the PR does not have`;
    }
  }
  return null;
}

// 【補足】cleanup の本体。大まかな流れ:
// 1. 修正エージェントが作業中なら拒否（assertNoFixInFlight）。状態ファイルを読む（--force なら読めなくても続行）。
// 2. --take-over なら、他セッションが所有する監視を引き継いで止められるようにする（takenFrom）。
// 3. in-place 監視なら監視用ファイルと headRef だけ消して終了。
// 4. 通常監視: カレントディレクトリが作業ツリー内なら拒否（自分のいる場所は消せない）。
// 5. ブランチが別のチェックアウトで使われていれば、すべて残して監視だけ終了（endKept）。
// 6. --force でなければ unsavedWork() で失われる作業を確認し、あれば残して監視だけ終了。
// 7. 作業ツリー解放 → ブランチ削除 → headRef 削除 → 監視ファイル削除（remove）。ロック内で所有権を再確認する。
// 8. --force なら取り残されたロックや不正なゲートカーソルも掃除し、結果 JSON を出力する。
export function runCleanup(
  prNumber: number,
  force: boolean,
  takeOver = false,
): void {
  const root = resolveWatchRoot(prNumber);
  let paths = autofixPrPaths(root, prNumber);
  // With --force too, and before the state is read: a state file it cannot
  // read would otherwise send the user to --force, which then refuses the
  // same. The worktree is the one a fix agent works in now.
  // --force の場合も状態を読むより前に確認する。
  // 状態ファイルを読めず --force を案内したのに、その指定も同じ理由で拒否されるのを防ぐ。
  // ここにある作業ツリーは修正エージェントが現在使っているもの。
  assertNoFixInFlight(paths, prNumber);
  let state: AutofixPrState | null;
  try {
    state = readState(paths.statePath);
    if (state && state.prNumber !== prNumber) {
      throw new Error(
        `PR #${prNumber}'s state file (${paths.statePath}) records PR #${state.prNumber}; delete ${paths.statePath} or run \`qwen autofix-pr cleanup ${prNumber} --force\` to remove only PR #${prNumber}'s watch files.`,
      );
    }
  } catch (err) {
    // An unreadable or PR-mismatched state file must not pin the watch:
    // --force removes only this PR's watch files without reading the state.
    // 状態ファイルが読めない・記録された PR 番号が食い違う、という理由で監視が消せないまま固定されてはならない。
    // --force なら状態を読まず、この PR 自身の監視ファイルだけを除く。
    if (!force) throw err;
    state = null;
  }
  // Stopping a watch another session left behind — one whose session
  // ended, or whose PR the gate saw end — takes it over; unlike --force,
  // the work its worktree holds is still kept. The watch moves only as it
  // ends, under the lock below: moved before a step that fails, it would be
  // left owned by no running session, and its owner's gate would stop it.
  // 別のセッションが残した監視（そのセッションが終了したもの、または gate が PR の終了を確認したもの）を止めるときは、
  // 所有権を引き継ぐ。--force と異なり、作業ツリー内の成果は残す。
  // 所有権を移すのは、後のロック内で実際に監視を終了するときだけ。失敗する手順より前に移してしまうと、
  // どの実行中セッションにも所有されない監視が残り、その所有者の gate が監視を止めてしまうため。
  const takenFrom =
    state && !force && takeOver && state.sessionId !== currentSessionId()
      ? state.sessionId
      : null;
  // Taken by a third session meanwhile, the watch is that one's.
  // その間に3番目のセッションが引き継いでいれば、監視はそのセッションに属する。
  const assertStoppable = (current: AutofixPrState) => {
    if (takenFrom === null || current.sessionId !== takenFrom) {
      assertOwnedBySession(current);
    }
  };
  // What the watch posted and handled outlives it, so a later watch of the
  // PR does not answer the same comments again. The state file and
  // everything else this PR's watch wrote beside it (CI logs, briefs) go;
  // the gate cursor belongs to the scheduled task, which outlives a watch
  // and would report everything again without it.
  // 投稿・対応済みの記録は監視より長く保持し、後で同じ PR を監視しても同じコメントに再返信しない。
  // 状態ファイルと CI ログ、依頼文など同じ場所に書いた監視のファイルは削除する。
  // gate のカーソルは監視より長く存続する定期タスクのもので、消せばすべてを再報告するため残す。
  const removeWatchFiles = (watch: AutofixPrState | null): string | null => {
    const kept = watch ? keepHistory(paths, watch) : null;
    const tmp = dirname(paths.statePath);
    const prefix = `autofix-pr-${prNumber}-`;
    for (const name of existsSync(tmp) ? readdirSync(tmp) : []) {
      const path = join(tmp, name);
      if (
        name.startsWith(prefix) &&
        path !== paths.gatePath &&
        !name.startsWith(historyPrefix(paths))
      ) {
        // Recursive: a directory planted under one of these names would
        // otherwise outlive the --force meant to discard it.
        // --force で破棄する対象の名前にディレクトリがあっても残らないよう、再帰的に削除する。
        rmSync(path, { force: true, recursive: true });
      }
    }
    return kept;
  };
  // Named, so a later watch of another repository's PR of this number
  // knows which file its gate refuses.
  // 後で別のリポジトリの同じ番号の PR を監視したときに、gate がどのファイルを拒否したのか分かるよう名前を示す。
  const reportRemoved = (history: string | null, inPlace: boolean): void => {
    const kept = {
      ...(existsSync(paths.gatePath) ? { gateCursor: paths.gatePath } : {}),
      ...(history ? { history } : {}),
      ...(inPlace ? { inPlace: true } : {}),
    };
    writeStdoutLine(
      JSON.stringify({
        removed: true,
        worktreePath: paths.worktreePath,
        ...kept,
      }),
    );
  };
  if (state?.inPlace) {
    // An in-place watch ends by removing only its files: the checkout and
    // the branch are the user's, and no --force touches them.
    // in-place の監視を終える際に削除するのは監視用ファイルだけ。
    // チェックアウトとブランチは利用者のものなので、--force でも手を付けない。
    paths = statePaths(root, state);
    assertNoFixInFlight(paths, prNumber);
    if (!force) {
      assertStoppable(state);
      withWatchLock(paths, prNumber, () => {
        const current = requireState(paths.statePath, prNumber);
        assertStoppable(current);
        assertNoFixInFlight(paths, prNumber);
        const history = removeWatchFiles(current);
        // The private ref the in-place prepare fetched the PR head into.
        // in-place の prepare が PR の先端を取得した非公開の参照。
        gitOpt('update-ref', '-d', paths.headRef);
        reportRemoved(history, true);
      });
    } else {
      const history = removeWatchFiles(state);
      gitOpt('update-ref', '-d', paths.headRef);
      // A lock a killed helper left behind would otherwise outlive the
      // watch; so would a cursor that is no regular file.
      // 強制終了されたヘルパーが残したロックや、通常ファイルでないカーソルを監視終了後まで残さない。
      rmSync(paths.lockPath, { force: true, recursive: true });
      rmSync(`${paths.lockPath}.break`, { force: true, recursive: true });
      if (
        lstatSync(paths.gatePath, { throwIfNoEntry: false }) &&
        !isRegularFile(paths.gatePath)
      ) {
        rmSync(paths.gatePath, { force: true, recursive: true });
      }
      reportRemoved(history, true);
    }
    return;
  }
  if (
    existsSync(paths.worktreePath) &&
    isWithinRoot(realpathSync(process.cwd()), realpathSync(paths.worktreePath))
  ) {
    throw new Error(
      `cannot remove ${paths.worktreePath} from inside it; run cleanup from ${root}.`,
    );
  }
  if (state && !force) assertStoppable(state);

  // The watch has ended all the same when all three are kept. A round of it
  // that still runs — a fire queued before its task was deleted, a second
  // process of the session — is refused by its helpers, or it would discard
  // what is kept; and `resume` does not start its task again. A start does.
  // 3つとも保持する場合でも、監視自体は終了する。
  // タスクの削除より前にキューに入った実行や、同じセッションの別プロセスがまだ動いていても、保持した作業を破棄しないようヘルパーが拒否する。
  // また resume ではそのタスクは再開されず、新たな start なら再開される。
  const endKept = (reason: string) => {
    if (!state) return;
    withWatchLock(paths, prNumber, () => {
      const current = readState(paths.statePath);
      if (!current) return;
      // Taken over meanwhile: the watch is the new owner's, and goes on.
      // その間に引継ぎがあった場合は新しい所有者の監視として続行する。
      if (!force) assertStoppable(current);
      assertNoFixInFlight(paths, prNumber);
      // 【補足】分割代入の残余（rest）構文で watch プロパティだけを除いたコピーを作る。
      // `_ended` は使わない変数であることを示す命名（eslint.config.js の varsIgnorePattern: "^_" で未使用警告を除外）。
      const { watch: _ended, ...rest } = current;
      // Ended under this session, as a stop of its own would.
      // このセッション名義で終了扱いにする（このセッション自身が停止した場合と同じ形）。
      writeState(paths.statePath, {
        ...rest,
        sessionId: currentSessionId(),
        ended: { at: new Date().toISOString(), reason },
      });
      // Its gate answers `watch_ended` from now on and checks nothing,
      // so no check of it may look recent.
      // 以後 gate は watch_ended を返して何も確認しないため、チェックが最近行われたように見える記録を残さない。
      rmSync(paths.checkedPath, { force: true });
    });
  };

  // A branch another checkout has is one git refuses to delete, --force or
  // not, and the worktree would be gone before git said so: all three stay
  // until that checkout lets the branch go.
  // 別のチェックアウトで使われているブランチは --force でも git が削除を拒否する。
  // 削除を試みると git が拒否を返す前に作業ツリーだけが先に消えてしまうので、相手がブランチを解放するまで3つとも残す。
  const holder = branchHolder(root, paths.worktreePath, paths.branch);
  if (holder) {
    const reason = `${paths.branch} is checked out in ${holder.path}`;
    endKept(reason);
    writeStdoutLine(
      JSON.stringify({
        removed: false,
        worktreePath: paths.worktreePath,
        heldBy: holder.path,
        reason: `kept because ${reason}${freeing(holder, root)}; then run \`qwen autofix-pr cleanup ${prNumber}\` again`,
      }),
    );
    return;
  }

  if (!force) {
    const reason = unsavedWork(
      paths,
      state ? [state.lastKnownHeadSha, ...state.pushedShas] : null,
      () => (state ? livePrHead(state, prNumber) : null),
      state ? trustAnchor(state) : repoRoot(),
    );
    if (reason) {
      endKept(reason);
      writeStdoutLine(
        JSON.stringify({
          removed: false,
          worktreePath: paths.worktreePath,
          reason: `kept because ${reason}; re-run with --force to discard it`,
        }),
      );
      return;
    }
  }

  // 【補足】実際の削除処理。releaseWorktree()（review/lib/git.ts）は worktree の登録解除と
  // ディレクトリ削除を行い、消せなかった場合は理由を返す。戻り値は keepHistory() が残した履歴ファイルのパス。
  const remove = (watch: AutofixPrState | null): string | null => {
    const released = releaseWorktree(paths.worktreePath);
    if (released.existed && !released.freed) {
      throw new Error(
        `could not remove ${paths.worktreePath}: ${released.reason ?? 'unknown'}`,
      );
    }
    // `git`, not `gitOpt`: a branch that survives must keep its state file,
    // or the next `prepare` finds a leftover branch with nothing to compare
    // it to.
    // エラーを隠す gitOpt でなく git を使う。
    // ブランチが残るなら状態ファイルも残さないと、次の prepare が比較対象のない取り残されたブランチを見つけてしまう。
    if (refExists(`refs/heads/${paths.branch}`)) {
      git('branch', '-D', paths.branch);
    }
    if (refExists(paths.headRef)) {
      gitOpt('update-ref', '-d', paths.headRef);
    }
    return removeWatchFiles(watch);
  };
  // Under the lock, the ownership checked again: taken over while the
  // checks above asked the remote, the watch is the new owner's, and no
  // helper of it can start between the check and the removal.
  // Removed without the lock: checked once more just before.
  // ロックを取って所有権を再確認する。
  // リモートへの問い合わせ中に引き継がれた監視は新しい所有者のものであり、確認して削除するまでの間にその所有者のヘルパーが開始しないようにする。
  // ロックなしで削除する場合も直前にもう一度確認する。
  if (!state || force) assertNoFixInFlight(paths, prNumber);
  const history =
    state && !force
      ? withWatchLock(paths, prNumber, () => {
          const current = requireState(paths.statePath, prNumber);
          assertStoppable(current);
          assertNoFixInFlight(paths, prNumber);
          return remove(current);
        })
      : remove(state);
  if (force) {
    // A lock a killed helper left behind would otherwise outlive the watch.
    // 強制終了したヘルパーが残したロックが監視より長く残らないようにする。
    rmSync(paths.lockPath, { force: true, recursive: true });
    rmSync(`${paths.lockPath}.break`, { force: true, recursive: true });
    // So would a cursor that is no regular file, which fails every gate.
    // 通常ファイルでないカーソルも、残せば毎回 gate に失敗するため同じ扱いにする。
    if (
      lstatSync(paths.gatePath, { throwIfNoEntry: false }) &&
      !isRegularFile(paths.gatePath)
    ) {
      rmSync(paths.gatePath, { force: true, recursive: true });
    }
  }
  reportRemoved(history, false);
}

export const cleanupCommand: CommandModule = {
  command: 'cleanup <pr>',
  describe:
    'End a watch: remove its worktree, branch and state file unless the worktree holds unpushed work',
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .option('force', {
        type: 'boolean',
        default: false,
        describe:
          'Remove even when the worktree holds unpushed work or another session owns the watch',
      })
      .option('take-over', {
        type: 'boolean',
        default: false,
        describe:
          'Take the watch from the session that owns it first; unpushed work is still kept',
      }),
  handler: (argv) => {
    runCleanup(
      Number(argv['pr']),
      Boolean(argv['force']),
      Boolean(argv['takeOver']),
    );
  },
};
