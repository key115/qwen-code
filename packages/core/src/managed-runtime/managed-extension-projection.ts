/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { ManagedToolInvocationStatus } from '../tools/managed-tool-runtime.js';
import {
  isMonitorRunStart,
  isMonitorRunSuccessor,
  isTerminalRunState,
  parseMonitorRun,
  type ExtensionExecutionState,
  type ExtensionRun,
  type ExtensionRunState,
} from './managed-extension-record.js';
import {
  MANAGED_SESSION_ENVELOPE_DOMAINS,
  type ManagedSessionDomain,
} from './managed-session-records.js';
import {
  isMcpConfigurationStart,
  isMcpConfigurationSuccessor,
  isMcpOperationStart,
  isMcpOperationSuccessor,
  parseMcpConfiguration,
  parseMcpOperation,
} from './managed-mcp-record.js';
import {
  isHookRegistrationStart,
  isHookRegistrationSuccessor,
  isHookExecutionStart,
  isHookExecutionSuccessor,
  parseHookRegistration,
  parseHookExecution,
} from './managed-hook-record.js';
import {
  isChildRunStart,
  isChildRunSuccessor,
  parseChildRun,
  type AnyChildRun,
} from './managed-child-run-record.js';
import {
  isChannelDeliveryStart,
  isChannelDeliverySuccessor,
  isChannelRouteStart,
  isChannelRouteSuccessor,
  parseChannelDelivery,
  parseChannelRoute,
} from './managed-channel-record.js';
import {
  isAutomationRunStart,
  isAutomationRunSuccessor,
  isScheduleStart,
  isScheduleSuccessor,
  parseAutomationRunRecord,
  parseScheduleRecord,
} from './managed-automation-record.js';
import {
  isChildAcceptanceStart,
  isChildAcceptanceSuccessor,
  parseChildAcceptance,
} from './managed-child-acceptance-record.js';
import {
  isSessionMessageStart,
  isSessionMessageSuccessor,
  parseSessionMessage,
} from './managed-session-message-record.js';
import {
  isSessionCommandStart,
  isSessionCommandSuccessor,
  parseSessionCommand,
} from './managed-session-command-record.js';
import {
  isTeamMessageStart,
  isTeamMessageSuccessor,
  isTeamPlanStart,
  isTeamPlanSuccessor,
  isTeamStateStart,
  isTeamStateSuccessor,
  isTeamTaskStart,
  isTeamTaskSuccessor,
  parseTeamMessage,
  parseTeamPlan,
  parseTeamState,
  parseTeamTask,
} from './managed-team-record.js';
import {
  parseHistoryMaintenance,
  isHistoryMaintenanceStart,
  isHistoryMaintenanceSuccessor,
} from './managed-history-maintenance-record.js';
import {
  parseManagedToolStage,
  isManagedToolStageStart,
  isManagedToolStageSuccessor,
} from './managed-tool-stage-record.js';

// H0c of #12827: how the Session authority keys, chains and projects the
// Stage H records of managed-extension-record/1. The shared fixtures in
// contracts/managed-extension-projection-v1.fixtures.json pin it, and
// ManagedExtensionProjection in packages/managed-agent-server
// replays the same cases.
//
// 日本語
// #12827 の H0c: Session Authority が managed-extension-record/1 の Stage H レコードを
// どのようにキー付けし、連鎖（chain）させ、投影（project）するかを定める。
// contracts/managed-extension-projection-v1.fixtures.json の共有フィクスチャがこれを固定しており、
// packages/managed-agent-server の ManagedExtensionProjection（Java）も同じケースを再生して検証する。
//
// 【補足】このファイルの役割:
// 1. ドメイン（tool_stage, child_run, monitor_run, team_task など）ごとのレコード本体の
//    パーサーと「開始判定 / 後継判定」を MANAGED_EXTENSION_RECORD_BODIES に登録する
// 2. レコードのリビジョン連鎖キーとタスク ID の導出（managedExtensionRecordKey / managedTaskId）
// 3. レコードの実行状態（ExtensionRun）から公開用のタスクビュー（状態・ランタイム状態・時刻）を計算する
//    projectManagedTask()
// 4. Broker の実行報告を内部の実行状態へ変換する extensionExecutionOf()
// 主な利用箇所: packages/core/src/managed-runtime/managed-session-authority.ts、
// packages/core/src/managed-runtime/http-managed-session-store.ts。
// 用語: 「投影（projection）」は、イベント／レコードの履歴から読み取り用のビューを導出すること
// （CQRS / イベントソーシングのリードモデルに相当）。

// 【補足】公開タスクの種類・状態・ランタイム状態の一覧。`as const` 配列から下の型エイリアスで
// ユニオン型を作っており、値の一覧と型を一箇所で管理できる。
export const MANAGED_TASK_KINDS = [
  'child_agent',
  'workflow',
  'background_shell',
  'monitor',
  'automation_run',
  'channel_delivery',
] as const;
export const MANAGED_TASK_STATES = [
  'pending',
  'running',
  'waiting',
  'completed',
  'failed',
  'cancelled',
  'degraded',
  'recovery_blocked',
] as const;
export const MANAGED_TASK_RUNTIME_STATES = [
  'unbound',
  'provisioning',
  'ready',
  'draining',
  'lost',
] as const;

export type ManagedTaskKind = (typeof MANAGED_TASK_KINDS)[number];
export type ManagedTaskState = (typeof MANAGED_TASK_STATES)[number];
export type ManagedTaskRuntimeState =
  (typeof MANAGED_TASK_RUNTIME_STATES)[number];

/**
 * A Stage H record body the authority can commit. `parse` returns the
 * identity that keys the record's revision chain and the run it embeds.
 * `taskKindOf` gives the task kind of one parsed record — a constant for
 * every body so far except `child_run`, whose kind follows the body's own
 * `kind` field — and null for a body that projects no task.
 *
 * 日本語
 * Authority がコミットできる Stage H のレコード本体。`parse` は、レコードのリビジョン連鎖の
 * キーとなる識別子と、レコードに埋め込まれた run を返す。`taskKindOf` はパース済みレコード 1 件の
 * タスク種別を返す — 現時点では `child_run` を除くすべての本体で定数（`child_run` は本体自身の
 * `kind` フィールドに従う）— また、タスクを投影しない本体では null を返す。
 *
 * 【補足】isStart は「連鎖の最初のリビジョンとして妥当か」、isSuccessor は「previous の次の
 * リビジョンとして next が妥当な遷移か」を判定する。Authority はこれで不正な状態遷移を拒否する。
 */
export interface ManagedExtensionRecordBody {
  readonly taskKindOf: (record: unknown) => ManagedTaskKind | null;
  /** The parsed body is closed and frozen; the authority stores exactly it. （パース済みの本体は閉じて凍結されており、Authority はそれをそのまま保存する） */
  parse(value: unknown): {
    readonly record: unknown;
    readonly recordId: string;
    readonly run: ExtensionRun;
  };
  isStart(value: unknown): boolean;
  isSuccessor(previous: unknown, next: unknown): boolean;
}

/**
 * The task kind one child run projects, by its own kind. Each kind is
 * named, so a kind added to `AnyChildRun` fails to compile here rather
 * than projecting as a child agent by default.
 *
 * 日本語
 * 子 run 1 件が投影するタスク種別を、その run 自身の kind から決める。各 kind を明示的に
 * 列挙しているので、`AnyChildRun` に kind が追加されると、既定で child_agent として投影される
 * のではなく、ここでコンパイルエラーになる。
 *
 * 【補足】default 節の `const exhaustive: never = record` は網羅性チェックの定番イディオム。
 * すべてのケースを処理済みなら record は never 型に絞り込まれるが、未処理のケースがあると代入できず
 * コンパイルエラーになる（Java 21 の sealed + switch パターンの網羅性チェックに近い）。
 */
function childRunTaskKind(record: AnyChildRun): ManagedTaskKind {
  switch (record.kind) {
    case 'shell':
      return 'background_shell';
    case 'child_agent':
      return 'child_agent';
    case 'workflow':
      return 'workflow';
    default: {
      const exhaustive: never = record;
      return exhaustive;
    }
  }
}

/**
 * The record bodies defined so far. A domain joins when its slice defines
 * its body; enabling it for submission remains a separate step. A body
 * never joins a domain that is already enabled for envelope commits: the
 * envelopes `commitDomainRecord` wrote for it predate the body, and every
 * closed body rejects their keys.
 *
 * 日本語
 * これまでに定義されたレコード本体。あるドメインは、その実装スライスが本体を定義した時点で
 * ここに加わる。送信（submission）を有効化するのは別の手順である。すでにエンベロープコミットが
 * 有効になっているドメインに本体が加わることは決してない: `commitDomainRecord` がそのドメイン向けに
 * 書いたエンベロープは本体より前のものであり、閉じた本体はすべてそれらのキーを拒否してしまうため。
 *
 * 【補足】`Partial<Record<K, V>>` は「K の各キーを任意で持つオブジェクト」という型
 * （Java の EnumMap<K, V> に近いが、すべてのキーが存在するとは限らない）。
 * 各エントリは、ドメイン固有のパーサー（managed-*-record.ts）を共通インターフェースに適合させる
 * アダプターになっている。recordId はドメインごとに異なるフィールド（toolStageId, operationId,
 * monitorId 等）から取る。
 */
export const MANAGED_EXTENSION_RECORD_BODIES: Readonly<
  Partial<Record<ManagedSessionDomain, ManagedExtensionRecordBody>>
> = Object.freeze({
  tool_stage: Object.freeze({
    taskKindOf: () => null,
    parse: (value: unknown) => {
      const record = parseManagedToolStage(value);
      return { record, recordId: record.toolStageId, run: record.run };
    },
    isStart: isManagedToolStageStart,
    isSuccessor: isManagedToolStageSuccessor,
  }),
  history_maintenance: Object.freeze({
    taskKindOf: () => null,
    parse: (value: unknown) => {
      const record = parseHistoryMaintenance(value);
      return { record, recordId: record.operationId, run: record.run };
    },
    isStart: isHistoryMaintenanceStart,
    isSuccessor: isHistoryMaintenanceSuccessor,
  }),
  mcp_configuration: Object.freeze({
    taskKindOf: () => null,
    parse: (value: unknown) => {
      const record = parseMcpConfiguration(value);
      return { record, recordId: record.configurationId, run: record.run };
    },
    isStart: isMcpConfigurationStart,
    isSuccessor: isMcpConfigurationSuccessor,
  }),
  mcp_operation: Object.freeze({
    taskKindOf: () => null,
    parse: (value: unknown) => {
      const record = parseMcpOperation(value);
      return { record, recordId: record.operationId, run: record.run };
    },
    isStart: isMcpOperationStart,
    isSuccessor: isMcpOperationSuccessor,
  }),
  hook_registration: Object.freeze({
    taskKindOf: () => null,
    parse: (value: unknown) => {
      const record = parseHookRegistration(value);
      return { record, recordId: record.registrationId, run: record.run };
    },
    isStart: isHookRegistrationStart,
    isSuccessor: isHookRegistrationSuccessor,
  }),
  hook_execution: Object.freeze({
    taskKindOf: () => null,
    parse: (value: unknown) => {
      const record = parseHookExecution(value);
      return { record, recordId: record.hookExecutionId, run: record.run };
    },
    isStart: isHookExecutionStart,
    isSuccessor: isHookExecutionSuccessor,
  }),
  monitor_run: Object.freeze({
    taskKindOf: () => 'monitor',
    parse: (value: unknown) => {
      const monitor = parseMonitorRun(value);
      return { record: monitor, recordId: monitor.monitorId, run: monitor.run };
    },
    isStart: isMonitorRunStart,
    isSuccessor: isMonitorRunSuccessor,
  }),
  child_run: Object.freeze({
    taskKindOf: (record: unknown) => childRunTaskKind(record as AnyChildRun),
    parse: (value: unknown) => {
      const record = parseChildRun(value);
      return {
        record,
        recordId: record.kind === 'shell' ? record.shellId : record.childRunId,
        run: record.run,
      };
    },
    isStart: isChildRunStart,
    isSuccessor: isChildRunSuccessor,
  }),
  channel_route: Object.freeze({
    taskKindOf: () => null,
    parse: (value: unknown) => {
      const record = parseChannelRoute(value);
      return { record, recordId: record.routeId, run: record.run };
    },
    isStart: isChannelRouteStart,
    isSuccessor: isChannelRouteSuccessor,
  }),
  channel_delivery: Object.freeze({
    taskKindOf: () => 'channel_delivery',
    parse: (value: unknown) => {
      const record = parseChannelDelivery(value);
      return { record, recordId: record.deliveryId, run: record.run };
    },
    isStart: isChannelDeliveryStart,
    isSuccessor: isChannelDeliverySuccessor,
  }),
  child_acceptance: Object.freeze({
    taskKindOf: () => null,
    parse: (value: unknown) => {
      const record = parseChildAcceptance(value);
      return { record, recordId: record.childRunId, run: record.run };
    },
    isStart: isChildAcceptanceStart,
    isSuccessor: isChildAcceptanceSuccessor,
  }),
  schedule: Object.freeze({
    taskKindOf: () => null,
    parse: (value: unknown) => {
      const record = parseScheduleRecord(value);
      return { record, recordId: record.scheduleId, run: record.run };
    },
    isStart: isScheduleStart,
    isSuccessor: isScheduleSuccessor,
  }),
  automation_run: Object.freeze({
    taskKindOf: () => 'automation_run',
    parse: (value: unknown) => {
      const record = parseAutomationRunRecord(value);
      return { record, recordId: record.automationRunId, run: record.run };
    },
    isStart: isAutomationRunStart,
    isSuccessor: isAutomationRunSuccessor,
  }),
  session_message: Object.freeze({
    taskKindOf: () => null,
    parse: (value: unknown) => {
      const record = parseSessionMessage(value);
      return { record, recordId: record.messageId, run: record.run };
    },
    isStart: isSessionMessageStart,
    isSuccessor: isSessionMessageSuccessor,
  }),
  session_command: Object.freeze({
    taskKindOf: () => null,
    parse: (value: unknown) => {
      const record = parseSessionCommand(value);
      return { record, recordId: record.commandId, run: record.run };
    },
    isStart: isSessionCommandStart,
    isSuccessor: isSessionCommandSuccessor,
  }),
  team_state: Object.freeze({
    taskKindOf: () => null,
    parse: (value: unknown) => {
      const record = parseTeamState(value);
      return { record, recordId: record.teamId, run: record.run };
    },
    isStart: isTeamStateStart,
    isSuccessor: isTeamStateSuccessor,
  }),
  team_task: Object.freeze({
    taskKindOf: () => null,
    parse: (value: unknown) => {
      const record = parseTeamTask(value);
      return { record, recordId: record.taskId, run: record.run };
    },
    isStart: isTeamTaskStart,
    isSuccessor: isTeamTaskSuccessor,
  }),
  team_message: Object.freeze({
    taskKindOf: () => null,
    parse: (value: unknown) => {
      const record = parseTeamMessage(value);
      return { record, recordId: record.messageId, run: record.run };
    },
    isStart: isTeamMessageStart,
    isSuccessor: isTeamMessageSuccessor,
  }),
  team_plan: Object.freeze({
    taskKindOf: () => null,
    parse: (value: unknown) => {
      const record = parseTeamPlan(value);
      return { record, recordId: record.requestId, run: record.run };
    },
    isStart: isTeamPlanStart,
    isSuccessor: isTeamPlanSuccessor,
  }),
});

// An envelope domain's commits predates any body a later slice could
// register, and every closed body would reject them; refuse the collision
// at build time rather than at the Sessions' next open.
// エンベロープドメインのコミットは、後のスライスが登録し得るどの本体よりも前に存在し、閉じた本体は
// すべてそれを拒否してしまう。そのため衝突はセッションを次に開くときではなく、モジュール構築時
// （このモジュールの読み込み時）に拒否する。
// 【補足】これはトップレベルで実行されるコードなので、import した時点で検査が走る。
const envelopeBodyCollision = Object.keys(
  MANAGED_EXTENSION_RECORD_BODIES,
).filter((domain) =>
  (MANAGED_SESSION_ENVELOPE_DOMAINS as readonly string[]).includes(domain),
);
if (envelopeBodyCollision.length > 0) {
  throw new Error(
    `record bodies stay out of the envelope domains: ${envelopeBodyCollision.join(', ')}`,
  );
}

/**
 * The key of one record's revision chain: SHA-256 over the Session ID, the
 * domain and the record's own identity, joined by NUL. The task ID is the
 * same key with a `task_` prefix, so both sides derive it without a lookup.
 *
 * 日本語
 * 1 レコードのリビジョン連鎖のキー: セッション ID・ドメイン・レコード自身の識別子を NUL 文字で
 * 連結したものに対する SHA-256。タスク ID は同じキーに `task_` 接頭辞を付けたものなので、
 * TS 側と Java 側の双方が検索なしで導出できる。
 */
export function managedExtensionRecordKey(
  sessionId: string,
  domain: ManagedSessionDomain,
  recordId: string,
): string {
  return createHash('sha256')
    .update(`${sessionId}\u0000${domain}\u0000${recordId}`, 'utf8')
    .digest('hex');
}

export function managedTaskId(recordKey: string): string {
  return `task_${recordKey}`;
}

/** The task ID of one child run: what its launch answers and `send_message` takes. （子 run 1 件のタスク ID: 起動時の応答で返され、`send_message` が引数として受け取る値） */
export function managedChildTaskId(
  sessionId: string,
  childRunId: string,
): string {
  return managedTaskId(
    managedExtensionRecordKey(sessionId, 'child_run', childRunId),
  );
}

/** The part of `SessionTaskView` that the record revisions determine. （`SessionTaskView` のうち、レコードのリビジョンから決まる部分） */
export interface ManagedTaskProjection {
  readonly state: ManagedTaskState;
  readonly runtimeState: ManagedTaskRuntimeState | null;
  readonly definitionRevision: number | null;
  readonly createdAt: number;
  readonly startedAt: number | null;
  readonly settledAt: number | null;
}

/** `SessionTaskView` without the fields no H0c record produces yet. （まだどの H0c レコードも生成しないフィールドを除いた `SessionTaskView`） */
export interface ManagedSessionTaskView extends ManagedTaskProjection {
  readonly taskId: string;
  readonly sessionId: string;
  readonly kind: ManagedTaskKind;
}

/**
 * Run states that mean the work began. A blocked run may still prove that it
 * never started, so it sets no start of its own.
 *
 * 日本語
 * 作業が開始されたことを意味する run 状態。blocked の run は「一度も開始しなかった」ことを
 * まだ証明し得るため、それ自体では開始時刻を設定しない。
 */
const STARTED: readonly ExtensionRunState[] = ['running', 'waiting', 'settled'];
/** Delivery states that still need the dispatcher: to send, or to find out. （まだディスパッチャーが必要な配信状態: 送信する、または結果を確認する必要がある） */
const PENDING_DELIVERY = new Set([
  'planned',
  'sending',
  'partial',
  'accepting',
  'unknown',
]);

// 【補足】内部の run 状態 → 公開タスク状態への対応:
// reserved / admitted → pending、running / waiting → そのまま（復旧理由があれば degraded）、
// settled → completed、それ以外（failed / cancelled / recovery_blocked 等）→ 同名の状態。
function taskState(run: ExtensionRun): ManagedTaskState {
  switch (run.state) {
    case 'reserved':
    case 'admitted':
      return 'pending';
    case 'running':
    case 'waiting':
      // Only a recovery reason fits these states: the run goes on degraded.
      // これらの状態で付き得る理由は復旧理由だけ: その場合 run は劣化（degraded）状態で継続している。
      return run.reason === null ? run.state : 'degraded';
    case 'settled':
      return 'completed';
    default:
      return run.state;
  }
}

// 【補足】ランタイム（実行環境）の状態を導出する。判定順:
// 1. 終了済み、または物理実行を伴わない run → null（ランタイム状態なし）
// 2. ランタイム未割り当て → unbound
// 3. 実行中でランタイムに接続済み → ready（停止要求中なら draining）
// 4. 理由が runtime_lost → lost
// 5. 実行意図の記録済み / ディスパッチ開始済み → provisioning（停止要求中なら draining）
function runtimeState(
  run: ExtensionRun,
  stopRequested: boolean,
): ManagedTaskRuntimeState | null {
  if (isTerminalRunState(run.state) || run.execution === null) return null;
  if (run.runtime === null) return 'unbound';
  if (run.execution === 'running_attached') {
    return stopRequested ? 'draining' : 'ready';
  }
  if (run.reason === 'runtime_lost') return 'lost';
  if (run.execution === 'intent' || run.execution === 'dispatch_started') {
    return stopRequested ? 'draining' : 'provisioning';
  }
  return null;
}

/**
 * The task view after one more committed revision of its record, from the
 * view before it (null for the first revision), the revision's run and the
 * time its `domain.committed` event occurred. The times come from the
 * journal, so a rebuild yields the same view; a writer's clock may run
 * behind the one before it, so a time never precedes an earlier one. A
 * stop-requested record whose run is attached (`running_attached`) or
 * still provisioning (`intent`/`dispatch_started`) projects its Runtime as
 * `draining`; a lost, terminal or unbound row keeps its own Runtime state
 * (H3's `child_run`; every earlier record passes false).
 *
 * 日本語
 * レコードのコミット済みリビジョンがもう 1 つ増えた後のタスクビューを、直前のビュー
 * （最初のリビジョンなら null）、そのリビジョンの run、およびその `domain.committed` イベントが
 * 発生した時刻から求める。時刻はジャーナル由来なので、再構築しても同じビューになる。書き手の
 * 時計は直前の書き手より遅れている場合があるため、時刻が以前の時刻より前になることはない
 * （Math.max で単調にしている）。停止要求済みのレコードで、run が接続中（`running_attached`）
 * またはまだ準備中（`intent`/`dispatch_started`）であれば、そのランタイムは `draining` として
 * 投影する。lost・終了済み・未束縛の行は自身のランタイム状態を保つ（stopRequested を渡すのは
 * H3 の `child_run` のみで、それ以前のレコードはすべて false を渡す）。
 *
 * 【補足】createdAt / startedAt / settledAt は一度決まったら変わらない（previous の値を `??` で優先）。
 * `a ?? b` は a が null / undefined のときだけ b を使う演算子（`||` と違い 0 や '' は保持される）。
 * 呼び出し元: managed-session-authority.ts、http-managed-session-store.ts。
 */
export function projectManagedTask(
  previous: ManagedTaskProjection | null,
  run: ExtensionRun,
  occurredAt: number,
  stopRequested = false,
): ManagedTaskProjection {
  const createdAt = previous?.createdAt ?? occurredAt;
  const startedAt =
    previous?.startedAt ??
    (STARTED.includes(run.state) ? Math.max(occurredAt, createdAt) : null);
  const settledAt =
    previous?.settledAt ??
    (isTerminalRunState(run.state)
      ? Math.max(occurredAt, startedAt ?? createdAt)
      : null);
  return Object.freeze({
    state: taskState(run),
    runtimeState: runtimeState(run, stopRequested),
    definitionRevision: run.definition?.definitionRevision ?? null,
    createdAt,
    startedAt,
    settledAt,
  });
}

/** Whether the run's delivery is in the outbox: still to send or reconcile. （run の配信がアウトボックスにあるか: まだ送信または整合確認が必要か） */
export function isExtensionDeliveryPending(run: ExtensionRun): boolean {
  return run.delivery !== null && PENDING_DELIVERY.has(run.delivery.state);
}

/** What the Broker reports for one tool execution, as the Harness sees it. （Harness から見た、1 回のツール実行について Broker が報告する内容） */
// 【補足】outcome が 'known' なら status（状態と結果）を持ち、'unknown' なら Broker も結果を知らない。
export type ManagedRuntimeExecutionView =
  | {
      readonly outcome: 'known';
      readonly status: Pick<ManagedToolInvocationStatus, 'state' | 'result'>;
    }
  | { readonly outcome: 'unknown' };

/**
 * The physical execution state a Broker report proves. The wire folds a
 * claimed but unsent dispatch into `executing`, so this side reads it as
 * dispatched: taking a call that may have been sent for an unsent one could
 * run it twice, while the reverse still ends in a proof either way.
 *
 * 日本語
 * Broker の報告が証明する物理的な実行状態。ワイヤー上では「確保されたが未送信のディスパッチ」も
 * `executing` にまとめられるため、こちら側はそれを「ディスパッチ済み」として読む: 送信済みかも
 * しれない呼び出しを未送信とみなすと二重実行になり得るが、逆（未送信を送信済みとみなす）は
 * いずれにせよ最終的に証明（proof）で決着するため安全である。
 *
 * 【補足】対応: prepared → intent、executing / cancel_requested → dispatch_started、
 * settled → settled（結果が not_started なら not_started_proven）、Broker が不明 → outcome_unknown。
 */
export function extensionExecutionOf(
  view: ManagedRuntimeExecutionView,
): ExtensionExecutionState {
  if (view.outcome === 'unknown') return 'outcome_unknown';
  switch (view.status.state) {
    case 'prepared':
      return 'intent';
    case 'executing':
    case 'cancel_requested':
      return 'dispatch_started';
    case 'settled':
      return view.status.result?.executionStatus === 'not_started'
        ? 'not_started_proven'
        : 'settled';
    default: {
      const exhaustive: never = view.status.state;
      return exhaustive;
    }
  }
}
