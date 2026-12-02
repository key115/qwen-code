/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  claimInterruptedWorkflowRuns,
  type InterruptedWorkflowRun,
} from '@qwen-code/qwen-code-core/agents/workflow-checkpoint.js';
import {
  buildResumeCall,
  hasUninlinableResumeArgs,
} from '@qwen-code/qwen-code-core/agents/workflow-resume-call.js';
import { snapshotArgsUnavailable } from '@qwen-code/qwen-code-core/agents/workflow-snapshot.js';
import { stripAnsiAndControl } from '@qwen-code/qwen-code-core/utils/textUtils.js';

/** Runs named one by one in the notice; the rest are counted. （通知に個別の名前を載せる実行の数。残りは件数だけを表示する。） */
const MAX_LISTED_RUNS = 3;

/**
 * The startup notice for runs a previous process left unfinished: one line per
 * run with how far it got, and the call that resumes it when it can be
 * resumed. For the user, not the model — it is never added to the
 * conversation.
 *
 * 日本語
 * 前のプロセスが未完了のまま残した実行について、起動時に通知する。
 * 各実行の進み具合と、再開可能な場合は再開する呼び出しを 1 行ずつ表示する。
 * ユーザー向けの通知なので、モデルとの会話には追加しない。
 */
export function formatInterruptedWorkflowRunsNotice(
  runs: readonly InterruptedWorkflowRun[],
  options: { nameOnly?: boolean } = {},
): string | undefined {
  if (runs.length === 0) return undefined;
  const lines = [
    runs.length === 1
      ? 'A workflow run was interrupted when the Qwen Code process running it exited:'
      : `${runs.length} workflow runs were interrupted when the Qwen Code process running them exited:`,
  ];
  for (const { snapshot, resumeName, hasJournal } of runs.slice(
    0,
    MAX_LISTED_RUNS,
  )) {
    const name = stripAnsiAndControl(
      snapshot.meta?.name ?? snapshot.workflowName ?? '',
    );
    const agents =
      snapshot.agentsDispatched > 0
        ? ` · ${snapshot.agentsCompleted}/${snapshot.agentsDispatched} agents finished`
        : '';
    lines.push(`  ${snapshot.runId}${name ? ` · ${name}` : ''}${agents}`);
    const target = {
      runId: snapshot.runId,
      scriptPath: snapshot.scriptPath,
      args: snapshot.args,
      resumeName,
      nameOnly: options.nameOnly === true,
    };
    const call = hasJournal ? buildResumeCall(target) : null;
    if (call) {
      // The third reader of this predicate, beside the daemon's refusal and
      // the task projection. This notice is a call to paste, and on this
      // path nothing refuses it: a run whose history cannot name its args
      // would resume with none, replay nothing and re-dispatch every agent.
      //
      // 日本語
      // この判定の読み取り箇所は、デーモン側の拒否、タスクへの投影、そしてここ。
      // 通知はユーザーに貼り付ける呼び出しを案内する。この経路では拒否されないため、
      // 履歴から引数を特定できない実行を再開すると、引数なしになり、
      // 何も再生せず全エージェントに処理を再投入する。
      const argsNote =
        snapshotArgsUnavailable(snapshot) || hasUninlinableResumeArgs(target)
          ? ' (pass its original args too)'
          : '';
      lines.push(`    resume: ${call}${argsNote}`);
    }
  }
  if (runs.length > MAX_LISTED_RUNS) {
    lines.push(`  …and ${runs.length - MAX_LISTED_RUNS} more.`);
  }
  lines.push('Run /workflows to see them.');
  return lines.join('\n');
}

/**
 * Claim the runs a previous process left unfinished and describe them.
 * Never throws: a notice is not worth failing startup over.
 *
 * 日本語
 * 前のプロセスが未完了のまま残した実行の処理権を取得し、その情報を返す。
 * 通知のために起動を失敗させないよう、例外は投げない。
 */
export async function getInterruptedWorkflowRunsNotice(
  config: Config,
): Promise<string | undefined> {
  try {
    const runs = await claimInterruptedWorkflowRuns(config);
    return formatInterruptedWorkflowRunsNotice(runs, {
      nameOnly: config.isWorkflowNameOnly?.() === true,
    });
  } catch {
    return undefined;
  }
}
