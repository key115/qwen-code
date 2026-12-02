/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isExtensionRunSuccessor,
  parseExtensionRun,
  type ExtensionRun,
} from './managed-extension-record.js';
import {
  assertManagedSessionDigest,
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  boundedString,
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';

// The four team record bodies, schema version 1 (H4e of #12827): a team's
// roster and lifecycle (`managed-team_state`), its board
// (`managed-team_task`), its mailbox (`managed-team_message`) and its plan
// approvals (`managed-team_plan`), all held by the lead Session. They keep
// the Legacy team vocabulary of packages/core/src/agents/team. The shared
// fixtures in contracts/managed-team-record-v1.fixtures.json pin them, and
// ManagedTeamRecords in packages/managed-agent-server replays the
// same cases. See docs/design/2026-10-10-managed-agent-teams.md.
//
// 日本語
// チームレコード本体 4 種類、スキーマバージョン 1（#12827 の H4e）: チームの名簿とライフサイクル
// （`managed-team_state`）、タスクボード（`managed-team_task`）、メールボックス（`managed-team_message`）、
// プラン承認（`managed-team_plan`）。いずれもリード（lead）セッションが保持する。
// packages/core/src/agents/team の旧来（Legacy）チームの用語をそのまま使う。共有フィクスチャ
// contracts/managed-team-record-v1.fixtures.json がこれらを固定し、packages/managed-agent-server の
// ManagedTeamRecords が同じケースを再生（replay）する。docs/design/2026-10-10-managed-agent-teams.md を参照。
//
// 【補足】このファイルの役割: エージェントチーム機能（リードが複数のメンバー（子エージェント）を束ね、
// タスク・メッセージ・プラン承認をやり取りする）を Managed セッションのジャーナルに記録するための
// レコード形式のパーサー（parseX）、初期レコード判定（isXStart）、遷移判定（isXSuccessor）を定義する。
// - 呼び出し元: managed-team-operations.ts（レコード生成）、managed-extension-projection.ts /
//   managed-session-authority.ts（ジャーナル検証）、packages/cli/src/serve/hosted-team-session.ts など。
// - run は ExtensionRun（managed-extension-record.ts）で、チームレコードでは物理実行を伴わない
//   「論理的な」ライフサイクルとして使われる。

// 【補足】上限値。名前は小文字英数とハイフン、最大 64 文字。メンバーは最大 10 人（リードは含まない）。
export const MANAGED_TEAM_LIMITS = Object.freeze({
  /** Legacy `MAX_TEAMMATES`; the lead is not a member. （旧来の `MAX_TEAMMATES`。リードはメンバーに含まれない） */
  maxMembers: 10,
  maxNameLength: 64,
  maxBlockers: 64,
  /** Bytes of a description, a message, a plan or its feedback. （説明・メッセージ・プラン・そのフィードバックのバイト数上限） */
  maxContentBytes: 64 * 1024,
  /** Legacy `MAX_METADATA_BYTES`. （旧来の `MAX_METADATA_BYTES`） */
  maxMetadataBytes: 32 * 1024,
} as const);

/** The name `leader` stands for the lead wherever a record names a participant. （レコードが参加者を名前で示す箇所では、`leader` という名前がリードを表す） */
export const MANAGED_TEAM_LEADER = 'leader';

export type TeamLifecycle = 'active' | 'closing' | 'deleted';
export type TeamTaskStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'deleted';
export type TeamMessageKind =
  | 'message'
  | 'task_assignment'
  | 'plan_approval_request'
  | 'plan_approval_response'
  | 'shutdown_request'
  | 'shutdown_approved'
  | 'shutdown_rejected';
export type TeamPlanDecision = 'approved' | 'rejected';

// 【補足】planModeRequired が true のメンバーは、作業前にプランを提出してリードの承認を得る必要がある【推測】。
export interface TeamMember {
  readonly name: string;
  /** The member's child Session run in the lead's journal. （リードのジャーナル内における、このメンバーの子セッション実行の ID） */
  readonly childRunId: string;
  readonly planModeRequired: boolean;
}

/** The body of a `managed-team_state` schema version 1 record. （`managed-team_state` スキーマ v1 レコードの本体） */
export interface TeamState {
  readonly teamId: string;
  readonly name: string;
  readonly leadSessionId: string;
  readonly lifecycle: TeamLifecycle;
  /** One more than the member count: each membership fact is one step. （メンバー数 + 1。メンバー加入の事実 1 件ごとに 1 段進む） */
  readonly membershipRevision: number;
  readonly members: readonly TeamMember[];
  readonly run: ExtensionRun;
}

/** The body of a `managed-team_task` schema version 1 record. （`managed-team_task` スキーマ v1 レコードの本体） */
// 【補足】説明本文・メタデータは本体に埋め込まず、別保存したリソースへの参照（Ref）だけを持つ（大きくなりうるため【推測】）。
export interface TeamTask {
  readonly teamId: string;
  readonly taskId: string;
  /** The board's `#N`, unique in the team. （ボード上の `#N` 番号。チーム内で一意） */
  readonly number: number;
  readonly subject: string;
  readonly descriptionRef: ManagedSessionDurableRef;
  readonly activeForm: string | null;
  readonly metadataRef: ManagedSessionDurableRef | null;
  readonly owner: string | null;
  readonly status: TeamTaskStatus;
  /** The one stored direction of each dependency; `blocks` is its reverse. （依存関係は片方向だけを保存する。`blocks` はその逆向きとして導出する） */
  readonly blockedBy: readonly string[];
  readonly run: ExtensionRun;
}

/** The body of a `managed-team_message` schema version 1 record. （`managed-team_message` スキーマ v1 レコードの本体） */
export interface TeamMessage {
  readonly teamId: string;
  readonly messageId: string;
  readonly kind: TeamMessageKind;
  readonly from: string;
  readonly to: string;
  readonly contentRef: ManagedSessionDurableRef;
  readonly contentDigest: string;
  /** Fixed at handover. （引き渡し時に確定する） */
  readonly targetSessionId: string | null;
  /** The input that carries the message in the target Session. （宛先セッション内でこのメッセージを運ぶ入力の ID） */
  readonly inputId: string | null;
  readonly run: ExtensionRun;
}

/** The body of a `managed-team_plan` schema version 1 record. （`managed-team_plan` スキーマ v1 レコードの本体） */
export interface TeamPlan {
  readonly teamId: string;
  /** The member's plan_submit command id, not a D6 Action. （メンバーの plan_submit コマンド ID。D6 Action ではない） */
  readonly requestId: string;
  readonly member: string;
  readonly planRevision: number;
  readonly planRef: ManagedSessionDurableRef;
  readonly decision: TeamPlanDecision | null;
  readonly feedbackRef: ManagedSessionDurableRef | null;
  readonly run: ExtensionRun;
}

const STATE_KEYS = [
  'lifecycle',
  'leadSessionId',
  'members',
  'membershipRevision',
  'name',
  'run',
  'teamId',
] as const;
const MEMBER_KEYS = ['childRunId', 'name', 'planModeRequired'] as const;
const TASK_KEYS = [
  'activeForm',
  'blockedBy',
  'descriptionRef',
  'metadataRef',
  'number',
  'owner',
  'run',
  'status',
  'subject',
  'taskId',
  'teamId',
] as const;
const MESSAGE_KEYS = [
  'contentDigest',
  'contentRef',
  'from',
  'inputId',
  'kind',
  'messageId',
  'run',
  'targetSessionId',
  'teamId',
  'to',
] as const;
const PLAN_KEYS = [
  'decision',
  'feedbackRef',
  'member',
  'planRef',
  'planRevision',
  'requestId',
  'run',
  'teamId',
] as const;
// 【補足】*_KEYS は各レコードの許可キー集合（閉じた形式の検証用）、*_FIXED_KEYS は遷移で不変のキー。
const STATE_FIXED_KEYS = ['leadSessionId', 'name', 'teamId'] as const;
const TASK_FIXED_KEYS = ['number', 'taskId', 'teamId'] as const;
/** Every message key but the run is fixed, except the two set once. （run と、一度だけ設定される 2 つ（targetSessionId / inputId）を除き、メッセージのキーはすべて不変） */
const MESSAGE_FIXED_KEYS = [
  'contentDigest',
  'contentRef',
  'from',
  'kind',
  'messageId',
  'teamId',
  'to',
] as const;
const PLAN_FIXED_KEYS = [
  'member',
  'planRef',
  'planRevision',
  'requestId',
  'teamId',
] as const;

const LIFECYCLES: readonly TeamLifecycle[] = ['active', 'closing', 'deleted'];
const TASK_STATUSES: readonly TeamTaskStatus[] = [
  'pending',
  'in_progress',
  'completed',
  'deleted',
];
/** Who may send each kind: a member to the leader, or the reverse. （種類ごとの送信方向: メンバー → リード、またはその逆） */
const TO_LEADER: readonly TeamMessageKind[] = [
  'plan_approval_request',
  'shutdown_approved',
  'shutdown_rejected',
];
const FROM_LEADER: readonly TeamMessageKind[] = [
  'plan_approval_response',
  'shutdown_request',
];
const MESSAGE_KINDS: readonly TeamMessageKind[] = [
  'message',
  'task_assignment',
  ...TO_LEADER,
  ...FROM_LEADER,
];
/** Legacy `sanitizeName` output: dash-separated lowercase runs. （旧来の `sanitizeName` の出力形式: 小文字英数字の並びをハイフンで区切ったもの） */
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** The largest integer both validators read exactly. （両方の検証器が正確に読める最大の整数。両方 = この TS 実装と packages/managed-agent-server の Java 実装 ManagedTeamRecords（同じ値 MAX_COUNT を持つ）） */
const MAX_COUNT = 9_007_199_254_740_990;

function fail(message: string): never {
  throw new ManagedSessionRecordError(message);
}

// 【補足】以下は検証ヘルパー群（closed=キー集合の完全一致、count=範囲付き整数、name=チーム名規則、
// ref=サイズ上限付き永続参照、nullable=null 許容）。不正なら ManagedSessionRecordError を投げる。
function closed<Key extends string>(
  label: string,
  value: unknown,
  keys: readonly Key[],
): Record<Key, ManagedSessionJsonValue> {
  if (
    typeof value !== 'object' ||
    value === null ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null) ||
    Object.keys(value).length !== keys.length ||
    Object.keys(value).some((key) => !keys.includes(key as Key))
  )
    fail(`${label} must have exactly the keys ${keys.join(', ')}.`);
  return { ...value } as Record<Key, ManagedSessionJsonValue>;
}

function oneOf<T extends string>(
  value: ManagedSessionJsonValue,
  allowed: readonly T[],
  message: string,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) fail(message);
  return value as T;
}

function count(
  value: ManagedSessionJsonValue,
  label: string,
  min: number,
  max = MAX_COUNT,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    fail(`${label} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function bool(value: ManagedSessionJsonValue, label: string): boolean {
  if (typeof value !== 'boolean') fail(`${label} must be boolean.`);
  return value;
}

function name(value: ManagedSessionJsonValue, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length > MANAGED_TEAM_LIMITS.maxNameLength ||
    !NAME.test(value)
  ) {
    fail(
      `${label} must be dash-separated lowercase letters and digits, at most ${MANAGED_TEAM_LIMITS.maxNameLength} characters.`,
    );
  }
  return value;
}

function ref(
  value: ManagedSessionJsonValue,
  label: string,
  maxBytes: number,
): ManagedSessionDurableRef {
  const parsed = Object.freeze(assertManagedSessionDurableRef(value, label));
  if (parsed.byteLength > maxBytes) fail(`${label} exceeds ${maxBytes} bytes.`);
  return parsed;
}

function nullable<T>(
  value: ManagedSessionJsonValue,
  parse: (value: ManagedSessionJsonValue) => T,
): T | null {
  return value === null ? null : parse(value);
}

/**
 * A purely logical lifecycle in one of `states`: nothing runs for a team
 * record, so it pins no definition and names no physical identity.
 *
 * 日本語
 * `states` のいずれかにある、純粋に論理的なライフサイクル: チームレコードのために実際に実行されるものは
 * 何もないので、定義（definition）を固定せず、物理的な識別子（実行呼び出し ID 等）も持たない。
 */
function logicalRun(
  value: ManagedSessionJsonValue,
  label: string,
  states: readonly string[],
): ExtensionRun {
  const run = parseExtensionRun(value);
  if (
    run.definition !== null ||
    run.executionCallId !== null ||
    run.effectId !== null ||
    run.dispatchId !== null ||
    run.deliveryId !== null ||
    run.execution !== null ||
    run.runtime !== null ||
    run.delivery !== null
  ) {
    fail(`${label} run must be purely logical.`);
  }
  if (!states.includes(run.state)) {
    fail(`${label} run must be ${states.join(' or ')}.`);
  }
  return run;
}

// 【補足】検証エラーを false に変換する（is〜 系判定関数用）。それ以外の例外は再送出。
// same=JSON 比較による深い等価、fixed=指定キーが前後で不変、prefix=before が after の先頭部分に一致（追記のみ）。
function accepts(check: () => boolean): boolean {
  try {
    return check();
  } catch (error) {
    if (error instanceof ManagedSessionRecordError) return false;
    throw error;
  }
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function fixed<T>(before: T, after: T, keys: ReadonlyArray<keyof T>): boolean {
  return keys.every((key) => same(before[key], after[key]));
}

function prefix(before: readonly unknown[], after: readonly unknown[]) {
  return before.every((each, index) => same(each, after[index]));
}

function parseMember(value: ManagedSessionJsonValue): TeamMember {
  const member = closed('Team member', value, MEMBER_KEYS);
  const memberName = name(member.name, 'Team member name');
  if (memberName === MANAGED_TEAM_LEADER) {
    fail('Team member cannot be named leader.');
  }
  return Object.freeze({
    name: memberName,
    childRunId: assertManagedSessionStableId(
      member.childRunId,
      'members.childRunId',
    ),
    planModeRequired: bool(member.planModeRequired, 'members.planModeRequired'),
  });
}

/**
 * Parses the body of a `managed-team_state` schema version 1 record: the
 * append-only roster and the lifecycle. The run is `admitted` while the
 * team lives and `cancelled` once it is deleted.
 *
 * 日本語
 * `managed-team_state` スキーマ v1 レコードの本体を解析する: 追記専用の名簿とライフサイクル。
 * run はチームが存続している間は `admitted`、削除されると `cancelled` になる。
 * 【補足】他に、メンバー名と childRunId の重複禁止、membershipRevision = メンバー数 + 1 を検証する。
 */
export function parseTeamState(value: unknown): TeamState {
  const body = closed('Team state', value, STATE_KEYS);
  const lifecycle = oneOf(
    body.lifecycle,
    LIFECYCLES,
    'Team lifecycle must be active, closing or deleted.',
  );
  const run = logicalRun(body.run, 'Team', ['admitted', 'cancelled']);
  if ((lifecycle === 'deleted') !== (run.state === 'cancelled')) {
    fail('Team run must be cancelled exactly once the team is deleted.');
  }
  if (!Array.isArray(body.members)) fail('Team members must be an array.');
  if (body.members.length > MANAGED_TEAM_LIMITS.maxMembers) {
    fail(`Team members exceed ${MANAGED_TEAM_LIMITS.maxMembers} entries.`);
  }
  const members = Object.freeze(body.members.map(parseMember));
  if (
    new Set(members.map((member) => member.name)).size !== members.length ||
    new Set(members.map((member) => member.childRunId)).size !== members.length
  ) {
    fail('Team members must have distinct names and child runs.');
  }
  const membershipRevision = count(
    body.membershipRevision,
    'membershipRevision',
    1,
  );
  if (membershipRevision !== members.length + 1) {
    fail('Team membershipRevision must be one more than its member count.');
  }
  return Object.freeze({
    teamId: assertManagedSessionStableId(body.teamId, 'teamId'),
    name: name(body.name, 'Team name'),
    leadSessionId: assertManagedSessionStableId(
      body.leadSessionId,
      'leadSessionId',
    ),
    lifecycle,
    membershipRevision,
    members,
    run,
  });
}

/** Whether `value` may open a team: active, with no members yet. （`value` がチームを開始するレコードになれるか: active で、まだメンバーがいないこと） */
export function isTeamStateStart(value: unknown): boolean {
  return accepts(() => {
    const team = parseTeamState(value);
    return team.lifecycle === 'active' && team.members.length === 0;
  });
}

/**
 * Whether `next` may follow `previous`: the team's identity and lead never
 * change, the lifecycle stays or takes one step, and an active team that
 * stays active may gain one member, appended. A deleted team is frozen.
 *
 * 日本語
 * `next` が `previous` の後に続けられるかどうか: チームの識別子とリードは決して変わらず、
 * ライフサイクルは据え置きか 1 段だけ進む（active → closing → deleted）。active のままのチームは
 * メンバーを 1 人だけ末尾に追加できる。削除済みのチームは凍結される。
 * 【補足】「凍結」は明示的な分岐ではなく、次の条件の組み合わせで成立する: deleted より先の段階が無いので
 * lifecycle は据え置き、active でないのでメンバー追加不可（prefix + joined === 0）、固定キーは不変、
 * run は終端状態（cancelled）なので isExtensionRunSuccessor が配送以外の変化を許さない。
 */
export function isTeamStateSuccessor(
  previous: unknown,
  next: unknown,
): boolean {
  return accepts(() => {
    const before = parseTeamState(previous);
    const after = parseTeamState(next);
    if (
      !fixed(before, after, STATE_FIXED_KEYS) ||
      !isExtensionRunSuccessor(before.run, after.run)
    ) {
      return false;
    }
    const step = LIFECYCLES.indexOf(after.lifecycle);
    const from = LIFECYCLES.indexOf(before.lifecycle);
    if (step !== from && step !== from + 1) return false;
    if (!prefix(before.members, after.members)) return false;
    const joined = after.members.length - before.members.length;
    return (
      joined === 0 ||
      (joined === 1 &&
        before.lifecycle === 'active' &&
        after.lifecycle === 'active')
    );
  });
}

/**
 * Parses the body of a `managed-team_task` schema version 1 record: one
 * board item of the Legacy task model. Its run is `admitted` until the
 * task is deleted and `cancelled` after.
 *
 * 日本語
 * `managed-team_task` スキーマ v1 レコードの本体を解析する: 旧来タスクモデルのボード項目 1 件。
 * run はタスクが削除されるまで `admitted`、削除後は `cancelled`。
 * 【補足】in_progress には担当者（owner）が必須。blockedBy は重複なし・自分自身を含まない最大 64 件。
 */
export function parseTeamTask(value: unknown): TeamTask {
  const body = closed('Team task', value, TASK_KEYS);
  const status = oneOf(
    body.status,
    TASK_STATUSES,
    'Team task status must be pending, in_progress, completed or deleted.',
  );
  const run = logicalRun(body.run, 'Team task', ['admitted', 'cancelled']);
  if ((status === 'deleted') !== (run.state === 'cancelled')) {
    fail('Team task run must be cancelled exactly once the task is deleted.');
  }
  const taskId = assertManagedSessionStableId(body.taskId, 'taskId');
  const owner = nullable(body.owner, (each) => name(each, 'Team task owner'));
  if (status === 'in_progress' && owner === null) {
    fail('Team task in progress must have an owner.');
  }
  if (!Array.isArray(body.blockedBy)) {
    fail('Team task blockedBy must be an array.');
  }
  if (body.blockedBy.length > MANAGED_TEAM_LIMITS.maxBlockers) {
    fail(
      `Team task blockedBy exceeds ${MANAGED_TEAM_LIMITS.maxBlockers} entries.`,
    );
  }
  const blockedBy = Object.freeze(
    body.blockedBy.map((each) =>
      assertManagedSessionStableId(each, 'blockedBy'),
    ),
  );
  if (
    new Set(blockedBy).size !== blockedBy.length ||
    blockedBy.includes(taskId)
  ) {
    fail('Team task blockedBy must name distinct other tasks.');
  }
  return Object.freeze({
    teamId: assertManagedSessionStableId(body.teamId, 'teamId'),
    taskId,
    number: count(body.number, 'number', 1),
    subject: boundedString(
      body.subject,
      'subject',
      MANAGED_SESSION_LIMITS.maxTextBytes,
    ),
    descriptionRef: ref(
      body.descriptionRef,
      'descriptionRef',
      MANAGED_TEAM_LIMITS.maxContentBytes,
    ),
    activeForm: nullable(body.activeForm, (each) =>
      boundedString(each, 'activeForm', MANAGED_SESSION_LIMITS.maxTextBytes),
    ),
    metadataRef: nullable(body.metadataRef, (each) =>
      ref(each, 'metadataRef', MANAGED_TEAM_LIMITS.maxMetadataBytes),
    ),
    owner,
    status,
    blockedBy,
    run,
  });
}

/** Whether `value` may open a task: any status but deleted. （`value` がタスクを開始できるか: deleted 以外の任意の状態） */
export function isTeamTaskStart(value: unknown): boolean {
  return accepts(() => parseTeamTask(value).status !== 'deleted');
}

/**
 * Whether `next` may follow `previous`: the task's identity and number
 * never change, its dependencies only grow, and every other field moves
 * freely until the task is deleted, which freezes it.
 *
 * 日本語
 * `next` が `previous` の後に続けられるかどうか: タスクの識別子と番号は決して変わらず、依存関係は
 * 増えるだけで、その他のフィールドはタスクが削除されるまで自由に変えられる。削除されると凍結される。
 */
export function isTeamTaskSuccessor(previous: unknown, next: unknown): boolean {
  return accepts(() => {
    const before = parseTeamTask(previous);
    const after = parseTeamTask(next);
    if (
      !fixed(before, after, TASK_FIXED_KEYS) ||
      !isExtensionRunSuccessor(before.run, after.run) ||
      !prefix(before.blockedBy, after.blockedBy)
    ) {
      return false;
    }
    return before.status !== 'deleted' || same(before, after);
  });
}

/**
 * Parses the body of a `managed-team_message` schema version 1 record: one
 * mailbox message to one recipient, held as the lead's outbox entry. As
 * with a Session message, the send is an act completed by the commit, so
 * the run is settled from its first revision and only its session delivery
 * moves.
 *
 * 日本語
 * `managed-team_message` スキーマ v1 レコードの本体を解析する: 1 人の宛先への 1 通のメールボックスメッセージで、
 * リードの送信箱（outbox）のエントリとして保持される。セッションメッセージと同様に、送信はコミットによって
 * 完了する行為なので、run は最初のリビジョンから settled であり、変化するのはセッション配送（delivery）だけ。
 * 【補足】検証内容:
 * - 送信方向: TO_LEADER の種類はメンバー → リード、FROM_LEADER の種類はリード → メンバー、
 *   task_assignment はメンバー宛てのみ。自分宛ては禁止。
 * - contentDigest は contentRef のダイジェストと一致。
 * - 配送が planned / cancelled 以外（受け取りが始まった）なら targetSessionId が確定済み。
 * - inputId は配送が accepted / consumed のときに限り設定される。
 */
export function parseTeamMessage(value: unknown): TeamMessage {
  const body = closed('Team message', value, MESSAGE_KEYS);
  const kind = oneOf(
    body.kind,
    MESSAGE_KINDS,
    `Team message kind must be one of ${MESSAGE_KINDS.join(', ')}.`,
  );
  const from = name(body.from, 'Team message from');
  const to = name(body.to, 'Team message to');
  if (from === to) fail('Team message cannot address its own sender.');
  if (
    TO_LEADER.includes(kind) &&
    (from === MANAGED_TEAM_LEADER || to !== MANAGED_TEAM_LEADER)
  ) {
    fail(`Team message of kind ${kind} must go from a member to the leader.`);
  }
  if (
    FROM_LEADER.includes(kind) &&
    (from !== MANAGED_TEAM_LEADER || to === MANAGED_TEAM_LEADER)
  ) {
    fail(`Team message of kind ${kind} must go from the leader to a member.`);
  }
  if (kind === 'task_assignment' && to === MANAGED_TEAM_LEADER) {
    fail('Team message of kind task_assignment must go to a member.');
  }
  const run = parseExtensionRun(body.run);
  if (
    run.definition !== null ||
    run.effectId !== null ||
    run.dispatchId !== null ||
    run.deliveryId !== null ||
    run.execution !== null ||
    run.runtime !== null
  ) {
    fail('Team message run must be purely logical.');
  }
  if (run.state !== 'settled') fail('Team message run must be settled.');
  if (run.executionCallId === null) {
    fail('Team message run must name its sending call.');
  }
  const delivery = run.delivery;
  // The run carries no deliveryId, so the delivery is a session one.
  // run は deliveryId を持たないので、この配送はセッション配送である。
  if (delivery === null) {
    fail('Team message delivery must be a session delivery.');
  }
  const contentRef = ref(
    body.contentRef,
    'contentRef',
    MANAGED_TEAM_LIMITS.maxContentBytes,
  );
  const contentDigest = assertManagedSessionDigest(
    body.contentDigest,
    'contentDigest',
  );
  if (contentDigest !== contentRef.digest) {
    fail("Team message contentDigest must name the content's digest.");
  }
  const targetSessionId = nullable(body.targetSessionId, (each) =>
    assertManagedSessionStableId(each, 'targetSessionId'),
  );
  const inputId = nullable(body.inputId, (each) =>
    assertManagedSessionStableId(each, 'inputId'),
  );
  if (
    targetSessionId === null &&
    delivery.state !== 'planned' &&
    delivery.state !== 'cancelled'
  ) {
    fail('Team message must fix its target once its delivery is claimed.');
  }
  if (
    (inputId !== null) !==
    (delivery.state === 'accepted' || delivery.state === 'consumed')
  ) {
    fail("Team message names its target's input exactly once accepted.");
  }
  return Object.freeze({
    teamId: assertManagedSessionStableId(body.teamId, 'teamId'),
    messageId: assertManagedSessionStableId(body.messageId, 'messageId'),
    kind,
    from,
    to,
    contentRef,
    contentDigest,
    targetSessionId,
    inputId,
    run,
  });
}

/** Whether `value` may open a message: its delivery is still planned. （`value` がメッセージを開始できるか: 配送がまだ planned であること） */
export function isTeamMessageStart(value: unknown): boolean {
  return accepts(
    () => parseTeamMessage(value).run.delivery?.state === 'planned',
  );
}

/**
 * Whether `next` may follow `previous`: the message, its parties and its
 * content never change, the target and the input are set once, and the
 * delivery takes one shared step at a time.
 *
 * 日本語
 * `next` が `previous` の後に続けられるかどうか: メッセージ・当事者・内容は決して変わらず、
 * 宛先セッションと入力 ID は一度だけ設定され、配送は共通の規則に従って 1 段ずつ進む。
 */
export function isTeamMessageSuccessor(
  previous: unknown,
  next: unknown,
): boolean {
  return accepts(() => {
    const before = parseTeamMessage(previous);
    const after = parseTeamMessage(next);
    return (
      fixed(before, after, MESSAGE_FIXED_KEYS) &&
      (before.targetSessionId === null ||
        before.targetSessionId === after.targetSessionId) &&
      (before.inputId === null || before.inputId === after.inputId) &&
      isExtensionRunSuccessor(before.run, after.run)
    );
  });
}

/**
 * Parses the body of a `managed-team_plan` schema version 1 record: one
 * plan a member submitted for the leader's approval. Its run waits for the
 * decision, settles with it, or is cancelled when the plan is withdrawn or
 * superseded.
 *
 * 日本語
 * `managed-team_plan` スキーマ v1 レコードの本体を解析する: メンバーがリードの承認を求めて提出した
 * プラン 1 件。run は決定を待ち（waiting）、決定とともに確定（settled）し、プランが取り下げられたり
 * 新しいものに置き換えられたりすると取り消される（cancelled）。
 * 【補足】decision は settled のときに限り設定され、feedbackRef は decision がある場合のみ持てる。
 */
export function parseTeamPlan(value: unknown): TeamPlan {
  const body = closed('Team plan', value, PLAN_KEYS);
  const run = logicalRun(body.run, 'Team plan', [
    'waiting',
    'settled',
    'cancelled',
  ]);
  const member = name(body.member, 'Team plan member');
  if (member === MANAGED_TEAM_LEADER) {
    fail('Team plan member cannot be the leader.');
  }
  const decision = nullable(body.decision, (each) =>
    oneOf<TeamPlanDecision>(
      each,
      ['approved', 'rejected'],
      'Team plan decision must be approved or rejected.',
    ),
  );
  if ((decision !== null) !== (run.state === 'settled')) {
    fail('Team plan has a decision exactly once its run settled.');
  }
  const feedbackRef = nullable(body.feedbackRef, (each) =>
    ref(each, 'feedbackRef', MANAGED_TEAM_LIMITS.maxContentBytes),
  );
  if (feedbackRef !== null && decision === null) {
    fail('Team plan feedback comes only with a decision.');
  }
  return Object.freeze({
    teamId: assertManagedSessionStableId(body.teamId, 'teamId'),
    requestId: assertManagedSessionStableId(body.requestId, 'requestId'),
    member,
    planRevision: count(body.planRevision, 'planRevision', 1),
    planRef: ref(body.planRef, 'planRef', MANAGED_TEAM_LIMITS.maxContentBytes),
    decision,
    feedbackRef,
    run,
  });
}

/** Whether `value` may open a plan request: it waits for its decision. （`value` がプラン要求を開始できるか: 決定待ち（waiting）であること） */
export function isTeamPlanStart(value: unknown): boolean {
  return accepts(() => parseTeamPlan(value).run.state === 'waiting');
}

/**
 * Whether `next` may follow `previous`: the request, its member and its
 * plan never change, and the run ends once, which fixes the decision.
 *
 * 日本語
 * `next` が `previous` の後に続けられるかどうか: 要求・メンバー・プランは決して変わらず、
 * run は一度だけ終了し、それによって決定が確定する（終了後は完全一致のみ許可）。
 */
export function isTeamPlanSuccessor(previous: unknown, next: unknown): boolean {
  return accepts(() => {
    const before = parseTeamPlan(previous);
    const after = parseTeamPlan(next);
    return (
      fixed(before, after, PLAN_FIXED_KEYS) &&
      isExtensionRunSuccessor(before.run, after.run) &&
      (before.run.state === 'waiting' || same(before, after))
    );
  });
}
