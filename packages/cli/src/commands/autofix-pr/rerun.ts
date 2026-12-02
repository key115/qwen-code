/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen autofix-pr rerun`: re-run the failed jobs of a run the fix agent
// judged an infrastructure failure. Each check gets one re-run per head; the
// next failure of that check on the same head is treated as real.
// qwen autofix-pr rerun は修正エージェントがインフラ障害と判断した実行の失敗ジョブをやり直す。
// 各チェックにつき同じ先端では再実行は1回だけで、その後同じ先端で失敗すれば実際の失敗として扱う。

// 【補足】このファイルの役割: CI 失敗を「インフラ起因（不安定なランナー、ネットワーク断など）」と
// LLM エージェントが判断したとき、/autofix-pr スキルから `qwen autofix-pr rerun <pr> <run-id>` として呼ばれる。
// packages/cli/src/commands/autofix-pr.ts で withRefusals() に包まれてサブコマンド登録される。
// 「先端（head）」は PR ブランチの先頭コミット SHA。再実行枠は「チェックの識別子@head SHA@基準チェック実行」
// という文字列キーで状態ファイル（state.ts の rerunChecks。延期中の確保分は先頭に「run ID:」を付けて heldChecks）に記録され、snapshot.ts の
// rerunFrom()/checkEvents() が同じキーを読んで「再実行済みか」「後発の実行が結果を出したか」を判断する。
// 出力は RerunOutcome の JSON 1 行で、スキル側がそれを読んで次の行動（resync・延期・人に任せる）を決める。

import type { CommandModule } from 'yargs';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  ensureAuthenticated,
  ghWithInput,
  setGhHost,
} from '../review/lib/gh.js';
import {
  checkEvents,
  failedJobsOfRun,
  fetchPrData,
  rerunFrom,
} from './snapshot.js';
import {
  assertWatching,
  TASK_OPTION,
  taskArg,
  assertPositiveInteger,
  autofixPrPaths,
  checkAttemptKey,
  resolveWatchRoot,
  requireState,
  rerunFloors,
  withWatchLock,
  writeState,
  type AutofixPrPaths,
} from './state.js';
import { assertNoFixInFlight } from './fix.js';
import { AutofixPrRefusal } from './refusal.js';

export interface RerunOutcome {
  rerun: boolean;
  runId: number;
  checks: string[];
  action?: 'resync';
  /** The run is still going: GitHub re-runs a run only once it ended. The
   * gate reports its failures once more then. */
  // 実行全体がまだ進行中。
  // GitHub 側で再実行できるのは完了後だけなので、完了時に gate が失敗をもう一度報告する。
  deferred?: true;
  reason?: string;
}

// 【補足】rerun サブコマンドの本体。run-id を検証してから、監視ディレクトリのロック（withWatchLock）を
// 取った状態で rerunLocked() を実行する。ロックは同じ PR を扱う別プロセス（定期実行の tick や
// バックグラウンド修正）と状態ファイルの読み書きが競合しないようにするため。
// task は定期タスク ID で、assertWatching() が「このタスクがまだ監視の担当か」を確認するのに使う。
export function runRerun(
  prNumber: number,
  runId: number,
  task?: string,
): RerunOutcome {
  assertPositiveInteger(runId, 'run id');
  const paths = autofixPrPaths(resolveWatchRoot(prNumber), prNumber);
  return withWatchLock(paths, prNumber, () =>
    rerunLocked(paths, prNumber, runId, task),
  );
}

function rerunLocked(
  paths: AutofixPrPaths,
  prNumber: number,
  runId: number,
  task: string | undefined,
): RerunOutcome {
  // 【補足】処理の流れ:
  //   1. 状態ファイルの読み込みと前提確認（監視中か、修正処理が走っていないか、gh 認証済みか）
  //   2. PR が OPEN でなければ拒否、head が前回把握した SHA から動いていれば resync を返す
  //   3. 指定 run の失敗ジョブを集め、同じ head で再実行済みのチェックがあれば「本物の失敗」として返す
  //   4. run がまだ進行中なら枠を確保（heldChecks）して延期（deferred）を返す
  //   5. 枠を消費済みとして先に書き込み、`gh run rerun --failed` を実行。成功なら失敗を対応済みにする
  const state = requireState(paths.statePath, prNumber);
  assertWatching(state, task);
  assertNoFixInFlight(paths, prNumber);
  setGhHost(state.host);
  ensureAuthenticated();
  const { pr } = fetchPrData(state);
  if (pr.state !== 'OPEN') {
    throw new AutofixPrRefusal(
      'pr_closed',
      `PR #${prNumber} is ${pr.state.toLowerCase()}; nothing is re-run on it.`,
    );
  }
  // 【補足】エージェントが失敗を判断した後に新しいコミットが積まれていれば、その失敗は古い head のもの。
  // 再実行せず action: 'resync' を返し、スキル側に snapshot からやり直させる。
  if (pr.headRefOid !== state.lastKnownHeadSha) {
    return {
      rerun: false,
      runId,
      checks: [],
      action: 'resync',
      reason: `the PR head moved to ${pr.headRefOid.slice(0, 12)}; its checks are not the ones that failed`,
    };
  }
  // Only a job of this repository's Actions can be re-run with `gh run
  // rerun`: a commit status or another app may link any URL. `checkEvents`
  // gives a run id to such a job only, read against the PR's own URL — the
  // repository's current name, whatever name the watch was prepared under.
  // gh run rerun でやり直せるのはこのリポジトリの Actions のジョブだけ。
  // コミットステータスや他のアプリには任意の URL が入ることがある。
  // checkEvents は PR 自身の URL と照合し、この条件を満たすジョブだけに実行 ID を割り当てるため、監視準備時の名前が古くてもリポジトリの現在名で判断できる。
  const failed = checkEvents(pr, rerunFloors(state)).failed.filter(
    ({ event, actions }) => actions && event.runId === runId,
  );
  if (failed.length === 0) {
    throw new Error(
      `run ${runId} is no failed GitHub Actions run of ${state.owner}/${state.repo} on PR #${prNumber}'s head ${pr.headRefOid.slice(0, 12)}.`,
    );
  }
  // `--failed` re-runs every failed job of the run, one a later run of its
  // check took the place of on the PR included: each spends its re-run.
  // --failed は実行の失敗ジョブをすべてやり直す。
  // PR で後発の実行に置き換わったチェックも対象で、それぞれの再実行枠を使う。
  const jobs = failedJobsOfRun(pr, runId);
  const checks = [...new Set(jobs.map(({ check }) => check))];
  // Keyed by the check's identity, not its name: two workflows may each
  // have a failed job of the same name, and each has its own re-run.
  // 再実行枠は名前だけでなくチェックの識別子で管理する。
  // 別々のワークフローが同名の失敗ジョブを持っていても、それぞれに枠がある。
  const rerunKeys = jobs.map(({ identity }) => `${identity}@${pr.headRefOid}`);
  // Spent and held re-runs alike: a later run of a check answers either.
  // 使用済みと確保中のどちらの再実行枠も、後発のチェック実行がその結果に当たる。
  const already = rerunFrom(rerunFloors(state));
  // A run deferred while it was going holds its checks' re-runs apart from
  // the spent ones, under its own id: only it may spend them, and only for
  // the floor it held — a later run of a check (one a review started
  // before it ended, say) answers for it, as a re-run's would.
  // 進行中のため延期された実行は、各チェックの枠を自身の実行 ID で確保し、使用済みの枠と分けて保持する。
  // その実行だけが、確保時に基準としたチェックまでの枠を消費できる。
  // 完了前にレビューが起動したチェックなど後発の実行は、再実行と同じくその結果に当たる。
  const held = new Set(state.heldChecks ?? []);
  const holds = jobs.map(
    ({ floor }, index) => `${runId}:${rerunKeys[index]}@${floor}`,
  );
  // 【補足】repeated: すでに再実行枠を使った（または他の実行が確保している）チェック。
  // この run 自身が延期時に確保した枠（holds）は除外する。これがあれば再実行はせず「本物の失敗」とみなす。
  const repeated = jobs
    .filter(
      (_, index) => already.has(rerunKeys[index]) && !held.has(holds[index]),
    )
    .map(({ check }) => check);
  // The holds of other runs: this one's are spent by a re-run, or given
  // back by a refusal.
  // 他の実行が確保している枠。
  // この実行の枠は再実行時に消費し、拒否された場合は戻す。
  const othersHolds = (entries: string[]) =>
    entries.filter((entry) => !entry.startsWith(`${runId}:`));
  // Each with the check run the re-run's runs come after, the run's holds
  // included: a check it held that no longer fails in the run (a job
  // re-run on its own since) had its re-run all the same.
  // 各チェックに、再実行で起きる実行がそれより後になる基準のチェック実行（floor）を付けて記録する。この実行が確保していた分も含める。
  // 確保していたチェックのうち、その後ジョブが個別に再実行されて今は実行内で失敗していないものも、再実行枠は使ったものとして扱う。
  const reran = [
    ...new Set([
      ...(state.rerunChecks ?? []),
      ...jobs.map(({ floor }, index) => `${rerunKeys[index]}@${floor}`),
      ...(state.heldChecks ?? [])
        .filter((entry) => entry.startsWith(`${runId}:`))
        .map((entry) => entry.slice(`${runId}:`.length)),
    ]),
  ];
  if (repeated.length > 0) {
    return {
      rerun: false,
      runId,
      checks,
      reason: `${repeated.join(', ')} was re-run on this head already; treat the failure as real`,
    };
  }
  // 【補足】run 内にまだ実行中のジョブがあると GitHub は再実行を受け付けない。
  // そこで枠を「確保」として heldChecks に、run ID を deferredRuns に記録して延期する。
  // deferredRuns は snapshot.ts 側で読まれ、run 完了後に失敗を再報告するのに使われる。
  if (failed.some(({ runDone }) => !runDone)) {
    writeState(paths.statePath, {
      ...state,
      heldChecks: [...new Set([...(state.heldChecks ?? []), ...holds])],
      deferredRuns: [...new Set([...(state.deferredRuns ?? []), runId])],
    });
    return {
      rerun: false,
      runId,
      checks,
      deferred: true,
      reason: `run ${runId} is still in progress; the gate reports its failures again once it has ended, and a later run of these checks counts as their re-run`,
    };
  }
  const attempts = failed.map(({ event, attempt }) =>
    checkAttemptKey(event.check, pr.headRefOid, attempt),
  );
  // The re-run is counted before GitHub is asked, so one whose answer is
  // lost is not asked for twice: at most once, never twice. The failures
  // are marked handled only once GitHub took it, so a re-run GitHub refused
  // leaves them for a human instead of hiding them.
  // GitHub に要求する前に再実行枠を使ったと記録する。
  // 応答が届かなくても二重に再実行せず、最大1回とするため。
  // 失敗を対応済みにするのは GitHub が受理した後だけで、拒否された場合は隠さず人が対応できる状態にする。
  writeState(paths.statePath, {
    ...state,
    rerunChecks: reran,
    ...(state.heldChecks ? { heldChecks: othersHolds(state.heldChecks) } : {}),
    deferredRuns: (state.deferredRuns ?? []).filter((id) => id !== runId),
  });
  try {
    // `--failed` re-runs every failed job of the run, so every failed
    // check of it spends its re-run. Not retried, for the same reason.
    // --failed は実行の失敗ジョブをすべてやり直すため、失敗している各チェックの再実行枠をひとつずつ消費する。
    // 同じ理由でこの要求自体は再試行しない。
    ghWithInput(
      '',
      'run',
      'rerun',
      String(runId),
      '--failed',
      '-R',
      `${state.owner}/${state.repo}`,
    );
  } catch (err) {
    // 【補足】TypeScript の catch 変数は unknown 型なので、`as Error` で型アサーションしてから message を読む
    // （Java の catch (IOException e) のように型を宣言することはできない）。
    const message = (err as Error).message;
    // A refusal (4xx: no permission, a run too old) re-ran nothing, so the
    // budget is given back; anything else may have reached GitHub.
    // gh words a 403 as "run <id> cannot be rerun; <reason>" (a token
    // without `actions: write`, a run too old), other 4xx as "HTTP 4xx".
    // 権限不足や実行が古すぎるなど 4xx の拒否なら再実行されておらず、枠を戻す。
    // それ以外は要求が GitHub に届いた可能性がある。
    // gh は actions: write のないトークンや古すぎる実行の 403 を run <id> cannot be rerun; <reason>、その他の 4xx を HTTP 4xx と表す。
    const refused = /\bHTTP 4\d\d\b|\bcannot be rerun\b/.test(message);
    // One a deferral held is given back as well.
    // 延期のために確保していた枠も戻す。
    if (refused) {
      writeState(paths.statePath, {
        ...state,
        ...(state.heldChecks
          ? { heldChecks: othersHolds(state.heldChecks) }
          : {}),
      });
    }
    throw new AutofixPrRefusal(
      'rerun_failed',
      `GitHub did not re-run run ${runId}${refused ? '' : ' (or its answer was lost; the re-run is counted)'}: ${message.trim().split('\n').slice(-3).join(' ')} — answer its failures as needing a human.`,
    );
  }
  writeState(paths.statePath, {
    ...state,
    rerunChecks: reran,
    ...(state.heldChecks ? { heldChecks: othersHolds(state.heldChecks) } : {}),
    handledChecks: [...(state.handledChecks ?? []), ...attempts],
    deferredRuns: (state.deferredRuns ?? []).filter((id) => id !== runId),
  });
  return { rerun: true, runId, checks };
}

// 【補足】yargs のコマンド定義。builder で位置引数とオプションを宣言し、handler で runRerun() の結果を
// JSON 1 行として標準出力に書く。yargs は `run-id` を camelCase の argv['runId'] としても提供する。
export const rerunCommand: CommandModule = {
  command: 'rerun <pr> <run-id>',
  describe:
    "Re-run a run's failed jobs once per check and head, for a failure judged to be infrastructure",
  builder: (yargs) =>
    yargs
      .positional('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .positional('run-id', {
        type: 'number',
        demandOption: true,
        describe: 'Actions run id (`runId` of a ci_failed event)',
      })
      .option('task', TASK_OPTION),
  handler: (argv) => {
    writeStdoutLine(
      JSON.stringify(
        runRerun(Number(argv['pr']), Number(argv['runId']), taskArg(argv)),
      ),
    );
  },
};
