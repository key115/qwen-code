/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { buildBackgroundEntryLabel } from '@qwen-code/qwen-code-core';
import type {
  Config,
  TaskStatus,
  WorkflowStatus,
} from '@qwen-code/qwen-code-core';
import { formatDuration } from './formatters.js';
import { stripUnsafeCharacters, truncateToWidth } from './textUtils.js';

// 【補足】このファイルの役割: セッションを切り替える操作（/clear・/new、/resume、/branch など）の前に、
// 実行中のバックグラウンド作業（バックグラウンドのサブエージェント、モニター、バックグラウンドシェル、
// ワークフロー実行）があるかを判定し、あれば切り替えを止めてその一覧を案内する。切り替え時には
// 各レジストリ（実行中の作業を管理する台帳）をリセットする。
// 主な呼び出し元: packages/cli/src/ui/commands/clearCommand.ts、../hooks/useResumeCommand.ts、
// ../hooks/useBranchCommand.ts、../opentui/session-switch.ts。
// 4 つのレジストリはいずれも packages/core 側（Config の getXxxRegistry()）が持つ。

// 【補足】切り替えを妨げる実行中の作業が 1 つでもあれば true。呼び出し元はこれが true のとき
// buildBackgroundWorkBlockedMessage() でエラーメッセージを作って切り替えを中止する。
export function hasBlockingBackgroundWork(config: Config): boolean {
  return (
    // hasRunningTasks, not hasUnfinalizedTasks: a cancelled task whose
    // finalize callback hasn't fired yet must not block /clear or
    // session resume — both abort-and-reset the registry right after
    // this gate, suppressing the pending notification anyway. Gating on
    // the unfinalized set made /new silently no-op when typed in the
    // window between cancel and finalize (issue #5949).
    //
    // 日本語
    // hasUnfinalizedTasks ではなく hasRunningTasks を使う。キャンセル済みで終了処理（finalize）の
    // コールバックがまだ呼ばれていないタスクが /clear やセッション再開を妨げてはならない。どちらもこの判定の
    // 直後にレジストリを中断してリセットするので、保留中の通知はいずれにせよ抑止される。未終了処理の集合で
    // 判定していたときは、キャンセルから終了処理までの間に /new と入力すると、何も起きずに無視されていた（issue #5949）。
    config.getBackgroundTaskRegistry().hasRunningTasks() ||
    config.getMonitorRegistry().getRunning().length > 0 ||
    config.getBackgroundShellRegistry().hasRunningEntries() ||
    // R7 (wenshao): the WorkflowRunRegistry is a 4th sibling that the
    // earlier P4b commit forgot to wire here. Without this OR clause,
    // /clear and session-resume happily ran while a workflow was
    // mid-run, orphaning the dispatch loop.
    //
    // 日本語
    // R7（wenshao）: WorkflowRunRegistry は 4 つ目の同種のレジストリで、以前の P4b コミットではここへの
    // 接続が漏れていた。この OR 条件が無いと、ワークフローの実行途中でも /clear やセッション再開が
    // そのまま実行され、ディスパッチループ（ワークフローの実行制御）が置き去りになっていた。
    // 【補足】「R7」「P4b」はレビューの指摘番号・コミット段階を指す開発時の記号【推測】。
    config.getWorkflowRunRegistry().hasRunningEntries()
  );
}

// 【補足】セッション切り替え時に、4 つのレジストリの状態を初期化する。hasBlockingBackgroundWork() で
// 実行中の作業が無いことを確認した後に呼ばれる。
export function resetBackgroundStateForSessionSwitch(config: Config): void {
  config.getBackgroundTaskRegistry().reset();
  config.getMonitorRegistry().reset();
  config.getBackgroundShellRegistry().reset();
  // R7 (wenshao): symmetric with hasBlockingBackgroundWork — without
  // this call, terminal workflow rows from the previous session
  // leaked into the next session's pill / dialog / /workflows list.
  // R12 (doudouOUC): abort BEFORE reset — paused runs no longer block
  // the switch (hasRunningEntries() excludes them), and reset() alone
  // would drop their entries without aborting the controllers, leaving
  // the gated script and its vm context alive indefinitely. The gate
  // still blocks running / pausing runs, so only paused entries are
  // cancelled here; the runner's finally still writes their snapshot
  // and telemetry as they settle.
  //
  // 日本語
  // R7（wenshao）: hasBlockingBackgroundWork と対称にする。この呼び出しが無いと、前のセッションで終了した
  // ワークフローの行が次のセッションのピル表示・ダイアログ・/workflows の一覧に漏れ出していた。
  // R12（doudouOUC）: リセットの「前に」中断（abort）する。一時停止中の実行はもう切り替えを妨げない
  // （hasRunningEntries() はそれらを除外する）。reset() だけだと、コントローラーを中断しないまま
  // エントリを捨ててしまい、待機中のスクリプトとその vm コンテキストがいつまでも生き残る。判定は依然として
  // 実行中・一時停止処理中の実行を止めるので、ここでキャンセルされるのは一時停止中のエントリだけである。
  // それらが終わるとき、ランナーの finally 節がスナップショットとテレメトリを書き出す。
  config.getWorkflowRunRegistry().abortAll();
  config.getWorkflowRunRegistry().reset();
}

/** Cap on enumerated lines so a pathological registry can't produce a wall of text. （異常なレジストリで大量の文字が出力されないよう、列挙する行数の上限。） */
const MAX_LISTED_BLOCKING_ENTRIES = 10;
// 【補足】1 行に表示するラベル（コマンド名など）の最大表示幅。
const MAX_BLOCKING_LABEL_WIDTH = 80;

// 【補足】describeBlockingBackgroundWork() の戻り値。
export interface BlockingBackgroundWork {
  /**
   * One formatted line per blocking entry, sorted by start time, e.g.
   * `  [bg_ab12cd34] npm run dev (running 21h 4m)`. Capped at
   * `MAX_LISTED_BLOCKING_ENTRIES` plus a `…and N more` tail. Sanitized —
   * labels are user/process-supplied.
   *
   * 日本語
   * 切り替えを妨げているエントリ 1 つにつき 1 行の整形済みテキスト。開始時刻順に並ぶ。例:
   * `  [bg_ab12cd34] npm run dev (running 21h 4m)`。最大 `MAX_LISTED_BLOCKING_ENTRIES` 行で、超えた分は
   * `…and N more` の行にまとめる。ラベルはユーザーやプロセスが与えたものなので無害化（サニタイズ）済み。
   */
  lines: string[];
  /** True when at least one blocking entry is an agent, shell, or monitor
   *  (the kinds `/tasks` lists).
   *  切り替えを妨げるエントリに、エージェント・シェル・モニター（`/tasks` が一覧表示する種類）が
   *  1 つ以上あれば true。 */
  hasTaskEntries: boolean;
  /** True when at least one blocking workflow run is actually inspectable on
   *  `/workflows`. A reserved-but-unregistered run is not: that command reads
   *  `registry.list()`, which the reservation has not entered yet.
   *  切り替えを妨げるワークフロー実行のうち、`/workflows` で実際に確認できるものが 1 つ以上あれば true。
   *  予約済みだが未登録の実行は確認できない。このコマンドは `registry.list()` を読むが、予約はまだそこに
   *  入っていないため。 */
  hasInspectableWorkflowRuns: boolean;
  // 【補足】開始処理中（予約済み・未登録）のワークフロー実行があれば true。
  hasStartingWorkflowRuns: boolean;
}

/**
 * Enumerates the entries that make `hasBlockingBackgroundWork()` true,
 * mirroring its per-registry predicate exactly (background agents:
 * `isBackgrounded` + `running`; monitors: `running`; shells: `running`;
 * workflow runs: `running` or `pausing`, plus the reserved-but-
 * unregistered runs `hasRunningEntries()` counts via `starting`). Returns `undefined`
 * when nothing is enumerated — e.g. an entry settled between the gate check
 * and this call — so callers fall back to their base message instead of
 * rendering an empty list.
 *
 * 日本語
 * `hasBlockingBackgroundWork()` を true にしているエントリを列挙する。レジストリごとの判定条件は
 * それと完全に一致させている（バックグラウンドのエージェント: `isBackgrounded` かつ `running`、
 * モニター: `running`、シェル: `running`、ワークフロー実行: `running` または `pausing`、さらに
 * `hasRunningEntries()` が `starting` として数える予約済み・未登録の実行）。何も列挙されない場合
 * （例: 判定とこの呼び出しの間にエントリが終了した）は `undefined` を返し、呼び出し側は空の一覧を描画せず
 * 基本のメッセージに戻る。
 * 【補足】4 種類のレジストリを共通の形（開始時刻・ID・ラベル・状態）の配列 entries に集め、
 * 開始時刻順に並べて整形する。
 */
export function describeBlockingBackgroundWork(
  config: Config,
): BlockingBackgroundWork | undefined {
  const now = Date.now();
  const entries: Array<{
    startTime: number;
    id: string;
    label: string;
    status: TaskStatus | WorkflowStatus | 'starting';
    isWorkflowRun: boolean;
    isStarting?: boolean;
  }> = [];

  for (const entry of config.getBackgroundTaskRegistry().getAll()) {
    if (!entry.isBackgrounded || entry.status !== 'running') continue;
    entries.push({
      startTime: entry.startTime,
      id: entry.agentId,
      label: buildBackgroundEntryLabel(entry),
      status: entry.status,
      isWorkflowRun: false,
    });
  }
  for (const entry of config.getMonitorRegistry().getRunning()) {
    entries.push({
      startTime: entry.startTime,
      id: entry.monitorId,
      label: entry.description,
      status: entry.status,
      isWorkflowRun: false,
    });
  }
  for (const entry of config.getBackgroundShellRegistry().getAll()) {
    if (entry.status !== 'running') continue;
    entries.push({
      startTime: entry.startTime,
      id: entry.shellId,
      label: entry.command,
      status: entry.status,
      isWorkflowRun: false,
    });
  }
  for (const entry of config.getWorkflowRunRegistry().list()) {
    if (entry.status !== 'running' && entry.status !== 'pausing') continue;
    entries.push({
      startTime: entry.startTime,
      id: entry.runId,
      label: entry.meta?.name ?? entry.runId,
      status: entry.status,
      isWorkflowRun: true,
    });
  }
  // `hasRunningEntries()` also counts runs reserved by `reserveStart` and
  // not yet registered (journal replay on retry, saved-workflow background
  // start). `list()` never contains them, so the gate was true with nothing
  // to name: during the starting window /clear, /branch and /resume were
  // refused with the bare base message and no blocker. A reservation has
  // no registered startTime and no meta yet, so it sorts as the newest
  // entry and renders without a duration.
  //
  // 日本語
  // `hasRunningEntries()` は、`reserveStart` で予約されたがまだ登録されていない実行（再試行時のジャーナル
  // 再生、保存済みワークフローのバックグラウンド開始）も数える。`list()` にはそれらが決して含まれないので、
  // 以前は判定が true なのに名前を挙げるものが無く、開始処理中の間 /clear・/branch・/resume が妨げの
  // 一覧なしの基本メッセージだけで拒否されていた。予約には登録済みの開始時刻もメタ情報もまだ無いので、
  // 最も新しいエントリとして並び、経過時間なしで表示される。
  for (const runId of config.getWorkflowRunRegistry().listStartingRunIds()) {
    entries.push({
      startTime: now,
      id: runId,
      label: runId,
      status: 'starting',
      isWorkflowRun: true,
      isStarting: true,
    });
  }

  if (entries.length === 0) return undefined;

  entries.sort((a, b) => a.startTime - b.startTime);
  const listed = entries.slice(0, MAX_LISTED_BLOCKING_ENTRIES);
  // 【補足】ラベルは制御文字などの危険な文字を取り除き、改行を空白にして、表示幅 80 に切り詰める
  // （端末の表示崩れやエスケープシーケンス注入を防ぐ）。
  const lines = listed.map((entry) => {
    const label = truncateToWidth(
      stripUnsafeCharacters(entry.label).replace(/[\r\n]+/g, ' '),
      MAX_BLOCKING_LABEL_WIDTH,
    );
    // The label of a reservation is its run id, which the bracket already
    // carries; printing it twice reads as a duplicated row.
    // 予約のラベルは実行 ID で、それは角括弧内にすでに表示されている。2 回表示すると行が重複して見える。
    if (entry.isStarting) return `  [${entry.id}] (starting)`;
    return `  [${entry.id}] ${label} (${entry.status} ${formatDuration(
      now - entry.startTime,
      { hideTrailingZeros: true },
    )})`;
  });
  const overflow = entries.length - listed.length;
  if (overflow > 0) {
    lines.push(`  …and ${overflow} more`);
  }
  return {
    lines,
    hasTaskEntries: entries.some((entry) => !entry.isWorkflowRun),
    hasInspectableWorkflowRuns: entries.some(
      (entry) => entry.isWorkflowRun && !entry.isStarting,
    ),
    hasStartingWorkflowRuns: entries.some((entry) => entry.isStarting),
  };
}

/**
 * Builds the session-switch blocked error: the caller's base message plus
 * one line per blocking entry and a pointer to the command that lists
 * each kind (`/tasks` for agents/shells/monitors, `/workflows` for
 * registered workflow runs; a still-starting run is on neither, so it
 * gets a plain retry hint instead). Falls back to the bare base message
 * when nothing is enumerated (see `describeBlockingBackgroundWork`).
 *
 * 日本語
 * セッション切り替えが妨げられたときのエラーメッセージを組み立てる。呼び出し元の基本メッセージに、
 * 妨げているエントリ 1 つにつき 1 行と、各種類を一覧表示するコマンドへの案内（エージェント・シェル・
 * モニターは `/tasks`、登録済みのワークフロー実行は `/workflows`。開始処理中の実行はどちらにも載らないので、
 * 代わりに単純な再試行の案内）を加える。何も列挙されない場合は基本メッセージだけを返す
 * （`describeBlockingBackgroundWork` を参照）。
 * 【補足】出力例:
 *   Stop the current session's running background tasks before starting a new session.
 *     ↑ baseMessage（clearCommand.ts が指定する文言の例）
 *     [bg_ab12cd34] npm run dev (running 21h 4m)
 *   Use /tasks to inspect them, then retry.
 * `...(条件 ? [要素] : [])` は条件が真のときだけ配列に要素を加えるスプレッド構文の慣用句。
 */
export function buildBackgroundWorkBlockedMessage(
  config: Config,
  baseMessage: string,
): string {
  const blocking = describeBlockingBackgroundWork(config);
  if (!blocking) return baseMessage;
  const surfaces = [
    ...(blocking.hasTaskEntries ? ['/tasks'] : []),
    ...(blocking.hasInspectableWorkflowRuns ? ['/workflows'] : []),
  ].join(' and ');
  return [
    baseMessage,
    ...blocking.lines,
    ...(surfaces ? [`Use ${surfaces} to inspect them, then retry.`] : []),
    ...(blocking.hasStartingWorkflowRuns
      ? ['Retry once the run has finished starting.']
      : []),
  ].join('\n');
}
