/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Per (chat session, agent) run queue. Pure; no I/O.
 *
 * The rule that keeps a native session from being driven by two processes
 * at once (session-multi-agent design §8-3): per agent in a session, at most ONE executing run
 * (`running` / `awaiting_approval`) and at most ONE queued run. A trigger
 * that arrives while a run is queued is coalesced into it (its record id is
 * appended and the queued run will read it); one that arrives while a run
 * executes and nothing is queued creates the queued run. An executing run
 * never takes new triggers: its prompt is already built.
 *
 * Functions operate on the run array in place and report what they did.
 *
 * 日本語
 * （チャットセッション, エージェント）ごとの実行（run）キュー。純粋関数のみで I/O は行わない。
 *
 * 1 つのネイティブセッションが 2 つのプロセスから同時に駆動されないようにするためのルール
 * （session-multi-agent 設計書 §8-3）: セッション内のエージェントごとに、実行中の run
 * （`running` / `awaiting_approval`）は最大 1 つ、待機中（queued）の run も最大 1 つ。
 * run が待機中の間に届いたトリガーはその run にまとめられる（coalesce: レコード ID が追記され、
 * 待機中の run が後でそれを読む）。run が実行中で待機中のものがない間に届いたトリガーは、
 * 新しい待機中 run を作る。実行中の run は新しいトリガーを受け付けない（プロンプトが既に組み立て済みのため）。
 *
 * 各関数は run 配列をその場で（in place）変更し、何をしたかを返す。
 */

// 【補足】このファイルの役割: セッションエージェントの run 状態遷移のうち「キューイング」だけを扱う
// 小さな純粋ロジック。./orchestrator.ts が enqueueTrigger（トリガー受付）、nextRunnable（次に起動する run の選択）、
// queuePosition（フレームに載せる待ち順位）を呼ぶ。I/O を持たないので run-queue.test.ts で単体テストしやすい。
// 「トリガー」とはチャットへの投稿（レコード）でエージェントが呼び出されたこと（@メンション等）を指す。

import { coalesceChainDepth } from '@qwen-code/qwen-code-core/agents/session-agents/chain.js';
import type { SessionAgentRun } from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';

// 【補足】「実行中」とみなす状態。承認待ち（awaiting_approval）もプロセスを占有しているので実行中扱い。
export function isExecutingRun(run: SessionAgentRun): boolean {
  return run.status === 'running' || run.status === 'awaiting_approval';
}

export function isQueuedRun(run: SessionAgentRun): boolean {
  return run.status === 'queued';
}

export interface EnqueueTriggerInput {
  agentId: string;
  /** The chat record that triggered the run. （run を起動したチャットレコード） */
  recordId: string;
  // 【補足】エージェントがエージェントを起動する連鎖の深さ（人の投稿起点なら 0）。無限連鎖の抑止に使う。
  chainDepth: number;
  now: number;
  // 【補足】新規 run 作成時だけ呼ばれる ID 生成関数（テストで決定的な ID を注入できるよう関数で受け取る）。
  newRunId: () => string;
  /**
   * Run the agent as this squad's leader. Coalesced into a queued run that
   * has no squad yet; a queued run already leading another squad keeps it.
   *
   * 日本語
   * エージェントをこのスクワッド（squad: 複数エージェントのチーム）のリーダーとして実行する。
   * まだスクワッドを持たない待機中 run にまとめる場合はこの値が設定されるが、
   * 既に別のスクワッドを率いている待機中 run はそのスクワッドを保持する。
   */
  squadId?: string;
}

// 【補足】判別可能ユニオン型（discriminated union）。`kind` の値で分岐すると TypeScript が
// 各分岐の型を絞り込む。Java の sealed interface + record のパターンマッチに近い。
export type EnqueueTriggerOutcome =
  /** A new queued run. （新しい待機中 run を作成した） */
  | { kind: 'created'; run: SessionAgentRun }
  /** Appended to the agent's queued run. （エージェントの既存の待機中 run に追記した） */
  | { kind: 'coalesced'; run: SessionAgentRun }
  /** A live run already carries this record (an idempotent replay). （生存中の run が既にこのレコードを持っている＝冪等な再送） */
  | { kind: 'duplicate'; run: SessionAgentRun };

// 【補足】トリガーを run キューへ投入する。判定順:
// 1. 同じエージェントの生存中（待機中 or 実行中）run が同じ recordId を既に持つ → duplicate（何もしない）
// 2. 待機中 run がある → recordId を追記し、chainDepth は浅い方（coalesceChainDepth = Math.min）を採用 → coalesced
// 3. それ以外 → 新しい queued run を配列に push → created
// `??=` は左辺が null/undefined のときだけ代入する演算子（既存の squadId を上書きしない）。
// orchestrator.ts のトリガー受付処理から呼ばれる。
export function enqueueTrigger(
  runs: SessionAgentRun[],
  input: EnqueueTriggerInput,
): EnqueueTriggerOutcome {
  const live = runs.filter(
    (run) =>
      run.agentId === input.agentId &&
      (isQueuedRun(run) || isExecutingRun(run)),
  );
  const duplicate = live.find((run) =>
    run.triggerRecordIds.includes(input.recordId),
  );
  if (duplicate) return { kind: 'duplicate', run: duplicate };
  const queued = live.find(isQueuedRun);
  if (queued) {
    queued.triggerRecordIds.push(input.recordId);
    queued.chainDepth = coalesceChainDepth(queued.chainDepth, input.chainDepth);
    if (input.squadId !== undefined) queued.squadId ??= input.squadId;
    return { kind: 'coalesced', run: queued };
  }
  const run: SessionAgentRun = {
    id: input.newRunId(),
    agentId: input.agentId,
    status: 'queued',
    triggerRecordIds: [input.recordId],
    chainDepth: input.chainDepth,
    createdAt: input.now,
    attempts: 0,
    ...(input.squadId !== undefined ? { squadId: input.squadId } : {}),
  };
  runs.push(run);
  return { kind: 'created', run };
}

/**
 * The run to start next for `agentId`: its oldest queued run, unless one of
 * its runs is already executing.
 *
 * 日本語
 * `agentId` について次に開始すべき run。そのエージェントの最も古い待機中 run を返すが、
 * 既に実行中の run があれば undefined を返す。
 */
export function nextRunnable(
  runs: readonly SessionAgentRun[],
  agentId: string,
): SessionAgentRun | undefined {
  const mine = runs.filter((run) => run.agentId === agentId);
  if (mine.some(isExecutingRun)) return undefined;
  return mine.filter(isQueuedRun).sort((a, b) => a.createdAt - b.createdAt)[0];
}

/**
 * 1-based position among the agent's queued runs in `runs`, oldest first;
 * undefined when not queued. The orchestrator passes the runs of every chat
 * session, since an agent's `maxConcurrentRuns` is shared across them.
 *
 * 日本語
 * `runs` 内でのエージェントの待機中 run の中での 1 始まりの順位（古い順）。待機中でなければ undefined。
 * エージェントの `maxConcurrentRuns`（同時実行数上限）は全チャットセッションで共有されるため、
 * オーケストレーターは全チャットセッションの run を渡す。
 */
export function queuePosition(
  runs: readonly SessionAgentRun[],
  run: SessionAgentRun,
): number | undefined {
  if (!isQueuedRun(run)) return undefined;
  const queued = runs
    .filter(
      (candidate) =>
        candidate.agentId === run.agentId && isQueuedRun(candidate),
    )
    .sort((a, b) => a.createdAt - b.createdAt);
  const index = queued.findIndex((candidate) => candidate.id === run.id);
  return index === -1 ? undefined : index + 1;
}
