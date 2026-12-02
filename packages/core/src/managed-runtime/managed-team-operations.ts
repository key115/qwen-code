/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExtensionRun } from './managed-extension-record.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import type {
  TeamLifecycle,
  TeamMember,
  TeamPlan,
  TeamPlanDecision,
  TeamState,
  TeamTask,
  TeamTaskStatus,
} from './managed-team-record.js';

// H4e-b1 of #12827: the pure construction side of the lead-side team
// runtime — every team and board revision the team funnel
// (packages/cli/src/serve/hosted-team-session.ts) commits, and the blocked
// state a reader derives from a board. See
// docs/design/2026-10-10-managed-agent-team-lead-runtime.md.
//
// 日本語
// #12827 の H4e-b1: リード（lead）側チームランタイムのうち、純粋な「構築」部分。
// チームファネル（packages/cli/src/serve/hosted-team-session.ts）がコミットする
// チームとボード（タスク板）のすべてのリビジョンと、読み手がボードから導出する
// ブロック状態をここで組み立てる。
// docs/design/2026-10-10-managed-agent-team-lead-runtime.md を参照。
//
// 【補足】このファイルの役割: エージェントチーム機能（リードセッションがメンバーを束ね、
// タスクボードと計画承認を管理する）の永続レコード本体（body）を生成する純関数群。
// 副作用は一切なく、すべて Object.freeze した不変オブジェクトを返す（前の版をスプレッドで
// コピーして一部を差し替える「イミュータブル更新」。Java の record + with メソッドに近い）。
// 主な呼び出し元: packages/cli/src/serve/hosted-team-session.ts。型は managed-team-record.ts。

// 【補足】チーム関連レコードに埋め込む「論理的な run」を作る。チームやタスクは実プロセスを
// 持たないため、実行関連フィールド（executionCallId や delivery など）はすべて null で、
// state（admitted / waiting / settled / cancelled など）だけが意味を持つ。
function logicalRun(state: ExtensionRun['state']): ExtensionRun {
  return Object.freeze({
    state,
    reason: null,
    definition: null,
    executionCallId: null,
    effectId: null,
    dispatchId: null,
    deliveryId: null,
    execution: null,
    runtime: null,
    delivery: null,
  });
}

// 【補足】メンバーが提出した計画（plan）承認要求を開く。決定（decision）とフィードバックは未設定、
// run は 'waiting'（リードの判断待ち）で始まる。
export function teamPlanOpenBody(params: {
  readonly teamId: string;
  readonly requestId: string;
  readonly member: string;
  readonly planRevision: number;
  readonly planRef: ManagedSessionDurableRef;
}): TeamPlan {
  return Object.freeze({
    ...params,
    decision: null,
    feedbackRef: null,
    run: logicalRun('waiting'),
  });
}

// 【補足】リードが計画に判断（承認/却下など）を下した次の版。run は 'settled'（決着済み）になる。
export function teamPlanDecisionBody(
  previous: TeamPlan,
  decision: TeamPlanDecision,
  feedbackRef: ManagedSessionDurableRef | null,
): TeamPlan {
  return Object.freeze({
    ...previous,
    decision,
    feedbackRef,
    run: logicalRun('settled'),
  });
}

// 【補足】計画承認要求の取り下げ。内容はそのままで run だけ 'cancelled' にする。
export function teamPlanWithdrawBody(previous: TeamPlan): TeamPlan {
  return Object.freeze({ ...previous, run: logicalRun('cancelled') });
}

/** The opening of a team: active, led by this Session, with no members. （チームの開設: active 状態、このセッションがリード、メンバーなし） */
// 【補足】membershipRevision は 1 から始まり、メンバー追加（teamJoinBody）ごとに +1 されるメンバー構成のリビジョン番号。
export function teamOpenBody(params: {
  readonly teamId: string;
  readonly name: string;
  readonly leadSessionId: string;
}): TeamState {
  return Object.freeze({
    teamId: params.teamId,
    name: params.name,
    leadSessionId: params.leadSessionId,
    lifecycle: 'active',
    membershipRevision: 1,
    members: Object.freeze([]),
    run: logicalRun('admitted'),
  });
}

/** One membership fact: the member appended to the roster. （1 件のメンバーシップ事実: 名簿の末尾にメンバーを追加する） */
export function teamJoinBody(
  previous: TeamState,
  member: TeamMember,
): TeamState {
  return Object.freeze({
    ...previous,
    membershipRevision: previous.membershipRevision + 1,
    members: Object.freeze([...previous.members, Object.freeze({ ...member })]),
  });
}

/** One lifecycle step; a deleted team's run is cancelled, which freezes it. （ライフサイクルを 1 段進める。削除されたチームの run は cancelled となり、以後凍結される） */
// 【補足】`Exclude<TeamLifecycle, 'active'>` はユーティリティ型で、ユニオン型から 'active' を除いたもの。
// 開設時以外に 'active' へ戻す遷移を型レベルで禁止している。
export function teamLifecycleBody(
  previous: TeamState,
  lifecycle: Exclude<TeamLifecycle, 'active'>,
): TeamState {
  return Object.freeze({
    ...previous,
    lifecycle,
    run: logicalRun(lifecycle === 'deleted' ? 'cancelled' : 'admitted'),
  });
}

/** The opening of a board task: pending, unowned and unblocked. （ボードタスクの作成: pending 状態、担当者なし、ブロッカーなし） */
export function teamTaskOpenBody(params: {
  readonly teamId: string;
  readonly taskId: string;
  readonly number: number;
  readonly subject: string;
  readonly descriptionRef: ManagedSessionDurableRef;
  readonly activeForm: string | null;
  readonly metadataRef: ManagedSessionDurableRef | null;
}): TeamTask {
  return Object.freeze({
    ...params,
    owner: null,
    status: 'pending',
    blockedBy: Object.freeze([]),
    run: logicalRun('admitted'),
  });
}

/**
 * The next revision of a task: the given fields replaced, the new blockers
 * appended after the stored ones (an edge already stored is kept once),
 * and a deletion ending the run.
 *
 * 日本語
 * タスクの次のリビジョン: 指定されたフィールドを置き換え、新しいブロッカーは保存済みのものの後ろに
 * 追加し（既に保存済みの依存辺は 1 回だけ保持）、削除（status='deleted'）なら run を終了させる。
 * 【補足】処理手順:
 *   1. 分割代入で addBlockedBy（既定値 []）とそれ以外の fields に分ける。
 *   2. fields のうち値が undefined のキーは除外して上書きする（省略=変更なし、null=明示的クリア）。
 *   3. blockedBy は「既存に無い」かつ「addBlockedBy 内で最初の出現」のものだけを追記（重複排除・順序保持）。
 *   4. 新しい status が 'deleted' なら run を 'cancelled' に、それ以外は 'admitted' にする。
 */
export function teamTaskRevisionBody(
  previous: TeamTask,
  changes: {
    readonly subject?: string;
    readonly descriptionRef?: ManagedSessionDurableRef;
    readonly activeForm?: string | null;
    readonly metadataRef?: ManagedSessionDurableRef | null;
    readonly owner?: string | null;
    readonly status?: TeamTaskStatus;
    readonly addBlockedBy?: readonly string[];
  },
): TeamTask {
  const { addBlockedBy = [], ...fields } = changes;
  const status = fields.status ?? previous.status;
  return Object.freeze({
    ...previous,
    ...Object.fromEntries(
      Object.entries(fields).filter(([, value]) => value !== undefined),
    ),
    blockedBy: Object.freeze([
      ...previous.blockedBy,
      ...addBlockedBy.filter(
        (blocker, index) =>
          !previous.blockedBy.includes(blocker) &&
          addBlockedBy.indexOf(blocker) === index,
      ),
    ]),
    run: logicalRun(status === 'deleted' ? 'cancelled' : 'admitted'),
  });
}

/**
 * The blockers that still block `task`: a dependency is stored once and
 * only grows, so whether it blocks is read from the blocker, which stops
 * blocking once it is completed or deleted.
 *
 * 日本語
 * `task` を現在もブロックしているブロッカー一覧。依存関係は一度だけ保存され増える一方なので、
 * ブロック中かどうかはブロッカー側の状態から読み取る。ブロッカーは completed か deleted になると
 * ブロックしなくなる。
 * 【補足】ボードに存在しない ID（tasks.get が undefined）は status が undefined となり、
 * 「まだブロック中」として扱われる点に注意。
 */
export function teamTaskOpenBlockers(
  task: TeamTask,
  tasks: ReadonlyMap<string, TeamTask>,
): string[] {
  return task.blockedBy.filter((blocker) => {
    const status = tasks.get(blocker)?.status;
    return status !== 'completed' && status !== 'deleted';
  });
}
