/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージド実行エンジン（managed engine）の「Harness チェックポイント」v1 の
// 型定義・厳密パーサー・生成関数をまとめたもの。Harness はエージェントのターン（Turn）実行を
// 包む制御層で、プロセスがクラッシュ・再起動しても安全に再開できるよう、ターンの進行段階
// （phase）と未完了の作業（ツール実行、承認待ち、子エージェント待ち、コマンド待ちなど）を
// セッションログに永続化する。
// - parse*/tryParse*: 永続化されたバイト列を検証して HarnessCheckpointV1 に戻す（不正は fail-closed）。
// - create*HarnessCheckpoint: 直前のチェックポイントから次のフェーズのチェックポイントを作る遷移関数。
// 主な呼び出し元: packages/core/src/managed-runtime/managed-harness-factory.ts（Harness ハンドル）、
// managed-session-authority.ts / http-managed-session-store.ts（tryParseHarnessCheckpointV1 で読み戻し）、
// packages/cli/src/serve/hosted-runtime-recovery.ts などのホスト側復旧処理。
import type { ManagedSessionJsonValue } from './managed-session-inbox.js';
import {
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
  assertManagedSessionDigest,
  assertManagedSessionDurableRef,
  assertManagedSessionKey,
  assertManagedSessionSequence,
  assertManagedSessionStableId,
  managedSessionKeysEqual,
  parseManagedSessionRecordJson,
  type ManagedSessionDurableRef,
  type ManagedSessionKey,
} from './managed-session-records.js';

export const HARNESS_CHECKPOINT_SCHEMA_VERSION = 1;

// 【補足】ターンの進行段階（phase）の一覧。`as const` で読み取り専用タプルのリテラル型にし、
// 下の `(typeof X)[number]` で要素の文字列ユニオン型を導出する（Java の enum に相当する定番パターン）。
// - before_model: モデル呼び出し前（ターン開始可能）
// - model_output_committed: モデル出力が確定済み（次のモデル呼び出しが可能）
// - await_action: ユーザー承認待ち（安全点 B）
// - await_runtime: ランタイムでのツール実行待ち（安全点 C）
// - await_agent: フォアグラウンド子エージェントの完了待ち
// - await_command: メンバーのコマンド呼び出しがリーダーの応答待ち
// - results_ready: ツール結果がすべて揃った
// - turn_settled: ターン完了
export const HARNESS_CHECKPOINT_PHASES = [
  'before_model',
  'model_output_committed',
  'await_action',
  'await_runtime',
  'await_agent',
  'await_command',
  'results_ready',
  'turn_settled',
] as const;

export type HarnessCheckpointPhase = (typeof HARNESS_CHECKPOINT_PHASES)[number];

/**
 * Phases from which R2.S2 may start a model request. Awaited approvals and
 * in-flight Runtime work are R2.S3; those phases are runnable checkpoints
 * but not a finished-turn safety point.
 *
 * 日本語
 * R2.S2（設計段階の識別子）がモデルリクエストを開始してよいフェーズ。承認待ちや実行中の
 * ランタイム作業は R2.S3 の扱いで、それらのフェーズは実行可能（runnable）なチェックポイント
 * ではあるが、ターン完了の安全点ではない。
 * 【補足】managed-harness-factory.ts の requireModelStart() がこの集合で判定する
 * （managed-session-authority.ts、managed-session-record-sink.ts、cli の hosted-runtime-recovery.ts でも参照）。
 */
export const HARNESS_MODEL_START_PHASES: ReadonlySet<HarnessCheckpointPhase> =
  new Set([
    'before_model',
    'model_output_committed',
    'results_ready',
    'turn_settled',
  ]);

/** Event-payload boundary for a finished turn with no pending Harness work. （保留中の Harness 作業がない完了ターンを示すイベントペイロード上の境界値） */
export const HARNESS_TURN_COMPLETE_BOUNDARY = 'turn_complete';

/** Event-payload boundary for an approval or in-flight Runtime wait. （承認待ち、または実行中のランタイム作業待ちを示すイベントペイロード上の境界値） */
export const HARNESS_DURABLE_WAIT_BOUNDARY = 'durable_wait';

// 【補足】以下は各グループの状態を表す列挙値。いずれも `as const` + `(typeof X)[number]` パターン。
// - ACTION_SOURCES: 承認要求の発生源（ツール呼び出し、自動実行、チーム計画、ユーザー操作）
// - TOOL_ITEM_STATES: ツール呼び出し 1 件の状態（未開始 → 実行中 → 決着）
// - TOOL_OUTCOME_SOURCES: ツール結果の出どころ
// - RUNTIME_STATES: ランタイム束縛（binding）の状態（dispatch=送出済み → settled → committed）
// - APPROVAL_STATES: 承認の状態
// - ATTEMPT_OUTPUT_STATES: モデル呼び出し試行の出力状態（started はストリーミング中で再開不可）

export const HARNESS_ACTION_SOURCES = [
  'tool_call',
  'automation_run',
  'team_plan',
  'user_operation',
] as const;

export type HarnessActionSource = (typeof HARNESS_ACTION_SOURCES)[number];

export const HARNESS_TOOL_ITEM_STATES = [
  'not_started',
  'in_progress',
  'settled',
] as const;

export type HarnessToolItemState = (typeof HARNESS_TOOL_ITEM_STATES)[number];

export const HARNESS_TOOL_OUTCOME_SOURCES = [
  'runtime',
  'orchestration',
  'domain',
] as const;

export type HarnessToolOutcomeSource =
  (typeof HARNESS_TOOL_OUTCOME_SOURCES)[number];

export const HARNESS_RUNTIME_STATES = [
  'dispatch',
  'settled',
  'committed',
] as const;

export type HarnessRuntimeState = (typeof HARNESS_RUNTIME_STATES)[number];

export const HARNESS_APPROVAL_STATES = [
  'requested',
  'decided',
  'cancelled',
  'expired',
] as const;

export type HarnessApprovalState = (typeof HARNESS_APPROVAL_STATES)[number];

export const HARNESS_ATTEMPT_OUTPUT_STATES = [
  'started',
  'output_committed',
  'abandoned',
] as const;

export type HarnessAttemptOutputState =
  (typeof HARNESS_ATTEMPT_OUTPUT_STATES)[number];

// 【補足】チェックポイントの識別情報。どのセッションの、どのシーケンス番号（coveredSequence）までを
// カバーし、どのアクティベーション（activationId: 実行権を持つプロセスの世代）・ターンに属するかを持つ。
// previousCheckpointId で直前のチェックポイントと連鎖する。
export interface HarnessCheckpointIdentity {
  readonly schemaVersion: typeof HARNESS_CHECKPOINT_SCHEMA_VERSION;
  readonly sessionKey: ManagedSessionKey;
  readonly engine: 'managed';
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly activationId: string;
  readonly turnId: string | null;
  readonly promptId: string | null;
  readonly definitionRevision: string;
  readonly configRevision: string;
  readonly inputDigest: string;
  readonly previousCheckpointId: string | null;
}

// 【補足】再開時に会話記録（recording）を正しく繋ぐための情報（最後に完了したメッセージの UUID など）。
export interface HarnessResumeRecording {
  readonly lastCompletedUuid: string | null;
  readonly turnParentUuids: readonly string[];
  readonly parentSessionId: string | null;
  readonly sourceType: string | null;
  readonly sourceId: string | null;
  readonly lastAssistantModel: string | null;
  readonly executionEngine: 'managed';
}

/**
 * Resume state is rebuilt from the session log through `throughSequence`.
 * Large arrays live behind refs so the checkpoint does not clone the Agent.
 *
 * 日本語
 * 再開状態はセッションログを `throughSequence` まで読み直して再構築する。
 * 大きな配列（API 履歴やファイル履歴など）は参照（ref）の先に置き、チェックポイントが
 * エージェントの状態を丸ごと複製しないようにしている。
 */
export interface HarnessResumeGroup {
  readonly source: 'session_log';
  readonly throughSequence: number;
  readonly recording: HarnessResumeRecording;
  readonly initialTurn: number;
  readonly consumedNotificationIds: readonly string[];
  readonly apiHistoryRef: ManagedSessionDurableRef | null;
  readonly fileHistoryRef: ManagedSessionDurableRef | null;
  readonly artifactRef: ManagedSessionDurableRef | null;
  readonly goalRecordsRef: ManagedSessionDurableRef | null;
  readonly goalCheckpointWindowRef: ManagedSessionDurableRef | null;
  readonly tokenCountsRef: ManagedSessionDurableRef | null;
  readonly uiTelemetryRef: ManagedSessionDurableRef | null;
  readonly attributionRef: ManagedSessionDurableRef | null;
  readonly goalRecoverySourceUuid: string | null;
}

// 【補足】ターンの現在フェーズと、未処理のイベント ID。
export interface HarnessContinuationGroup {
  readonly phase: HarnessCheckpointPhase;
  readonly pendingEventIds: readonly string[];
}

// 【補足】モデル呼び出し 1 回（attempt）の情報。routeRef は使用したモデル経路、
// budgetConsumed は消費した予算（トークン等）を表す【推測】。
export interface HarnessAttemptGroup {
  readonly attemptId: string;
  readonly routeRef: ManagedSessionDurableRef;
  readonly capabilityRef: ManagedSessionDurableRef | null;
  readonly samplingRef: ManagedSessionDurableRef | null;
  readonly outputState: HarnessAttemptOutputState;
  readonly usageRef: ManagedSessionDurableRef | null;
  readonly budgetConsumed: number;
}

// 【補足】ツール呼び出し（Tool Calling）1 件。functionCallId はモデルが発行した呼び出し ID、
// executionCallId はランタイム側の実行 ID。ordinal はバッチ内の順序。consumed は結果が
// 次のモデルリクエストに渡された（消費された）かどうか。
export interface HarnessToolItem {
  readonly functionCallId: string;
  readonly toolName: string;
  readonly executionCallId: string;
  readonly modelMessageId: string;
  readonly partIndex: number;
  readonly ordinal: number;
  readonly inputDigest: string;
  readonly outcomeSource: HarnessToolOutcomeSource;
  readonly state: HarnessToolItemState;
  readonly outcomeRef: ManagedSessionDurableRef | null;
  readonly consumed: boolean;
}

export interface HarnessToolsGroup {
  readonly batchId: string | null;
  readonly items: readonly HarnessToolItem[];
}

// 【補足】ツール実行をランタイム（サンドボックス等の実行基盤）へ送出した際の束縛情報。
// 能力・ポリシーのバージョンを記録し、再開時に同じ条件で扱えるようにする。
export interface HarnessRuntimeBinding {
  readonly executionCallId: string;
  readonly invocationBindingId: string;
  readonly capabilityVersion: string;
  readonly policyVersion: string;
  readonly mediaVersion: string | null;
  readonly state: HarnessRuntimeState;
  readonly progressCursor: string | null;
}

export interface HarnessRuntimeGroup {
  readonly bindings: readonly HarnessRuntimeBinding[];
}

// 【補足】ユーザー承認（権限確認）の要求とその決定。tool_call 由来なら invocationRef（呼び出し内容）が必須。
export interface HarnessApprovalGroup {
  readonly requestId: string;
  readonly kind: string;
  readonly source: HarnessActionSource;
  readonly optionsRef: ManagedSessionDurableRef;
  readonly inputRevision: string;
  readonly confirmationVersion: string | null;
  readonly state: HarnessApprovalState;
  readonly decisionRef: ManagedSessionDurableRef | null;
  readonly invocationRef: ManagedSessionDurableRef | null;
}

/**
 * One foreground child-agent call this Turn waits on. Agent calls bypass
 * the Broker pipeline, so the wait cannot ride `tools.items`: the durable
 * evidence is the run's ledger identity plus the call's journal identity —
 * the round a resume re-derives from the journal itself, so no call-site
 * position is carried. `consumed` marks the fold done; the run stays listed
 * — never filtered out — until a later all-consumed group is replaced by a
 * new foreground wait or the Turn ends, so a second crash re-enters
 * idempotently instead of losing the consumption identity.
 *
 * 日本語
 * このターンが待っているフォアグラウンド子エージェント呼び出し 1 件。エージェント呼び出しは
 * Broker パイプラインを経由しないため、待ちを `tools.items` に載せられない。永続的な証跡は
 * 実行（run）の台帳（ledger）上の識別子と、呼び出しのジャーナル上の識別子であり、
 * 再開時はラウンドをジャーナル自体から再導出するので、呼び出し箇所の位置情報は持たない。
 * `consumed` は結果の取り込み（fold）完了を示す。run はリストから除外されず、後で
 * 全件 consumed のグループが新しいフォアグラウンド待ちに置き換えられるか、ターンが終わるまで
 * 残る。こうすることで 2 回目のクラッシュ時にも冪等（idempotent）に再突入でき、
 * 消費済みの識別情報を失わない。
 */
export interface HarnessAgentWaitRun {
  readonly childRunId: string;
  readonly functionCallId: string;
  readonly toolName: string;
  readonly modelMessageId: string;
  readonly consumed: boolean;
}

/** The foreground child-agent waits of one Turn (safety point: await_agent). （1 ターン分のフォアグラウンド子エージェント待ち。安全点: await_agent） */
export interface HarnessAgentWaitGroup {
  readonly runs: readonly HarnessAgentWaitRun[];
}

/**
 * One member command call this Turn waits on (H4e-b3). The wait rides its
 * own group rather than `tools.items`, same lifetime rule as the agent
 * wait: the durable evidence is the command's outbox identity plus the
 * call's journal identity, and a resume re-derives the round from the
 * journal itself, so no call-site position is carried. `folded` marks the
 * reply fold done; the call stays listed — never filtered out — until a
 * later all-folded group is replaced by a new command wait or the Turn
 * ends, so a second crash re-enters idempotently.
 *
 * 日本語
 * このターンが待っているメンバーのコマンド呼び出し 1 件（H4e-b3）。待ちは `tools.items` ではなく
 * 専用グループに載せ、寿命のルールはエージェント待ちと同じ。永続的な証跡はコマンドの
 * outbox 上の識別子と呼び出しのジャーナル上の識別子で、再開時はラウンドをジャーナルから
 * 再導出するため呼び出し位置は持たない。`folded` は応答の取り込み完了を示す。呼び出しは
 * 除外されず、全件 folded のグループが新しいコマンド待ちに置き換えられるかターンが終わるまで
 * 残るので、2 回目のクラッシュでも冪等に再突入できる。
 * 【補足】「メンバー」「リーダー」はチーム（複数エージェント協調）機能での役割【推測】。
 */
export interface HarnessCommandWaitRun {
  readonly commandId: string;
  readonly functionCallId: string;
  readonly toolName: string;
  readonly modelMessageId: string;
  readonly folded: boolean;
}

/**
 * The parked member-command waits of one Turn (safety point:
 * await_command). `holdsWorkspaceMount` answers whether the Turn keeps the
 * Workspace mount it took in an earlier batch, so a resumed wait takes the
 * Runtime lease back when it did — `execute` never needs the mount, so
 * holding it through the wait cannot deadlock with the leader.
 *
 * 日本語
 * 1 ターン分の保留中メンバーコマンド待ち（安全点: await_command）。`holdsWorkspaceMount` は、
 * ターンが以前のバッチで取得したワークスペースのマウントを保持し続けているかを表す。
 * 保持していた場合、再開された待ちはランタイムのリース（lease）を取り戻す。`execute` は
 * マウントを必要としないため、待ちの間マウントを持ち続けてもリーダーとデッドロックしない。
 */
export interface HarnessCommandWaitGroup {
  readonly runs: readonly HarnessCommandWaitRun[];
  readonly holdsWorkspaceMount: boolean;
}

/**
 * Decision 4's durable lock (H4e-b3): once one command call of a Turn
 * timed out, every later command call of that Turn is refused at once.
 * It is the Turn's state, not the wait group's — a later command batch
 * replaces the group and Runtime work clears it — so it rides every
 * checkpoint of the Turn that stamped it, and a replacement owner re-arms
 * from whichever checkpoint it resumes. A checkpoint of another Turn
 * drops it.
 *
 * 日本語
 * 決定事項 4 の永続ロック（H4e-b3）: あるターンのコマンド呼び出しが 1 回でもタイムアウトしたら、
 * そのターンの以降のコマンド呼び出しはすべて即座に拒否する。これは待ちグループではなく
 * ターンの状態である（後続のコマンドバッチはグループを置き換え、ランタイム作業はグループを
 * 消すため）。よって、ロックを刻んだターンのすべてのチェックポイントに引き継がれ、
 * 代替オーナー（replacement owner）はどのチェックポイントから再開してもロックを再設定する。
 * 別のターンのチェックポイントではロックは破棄される。
 */
export interface HarnessCommandLockGroup {
  readonly turnId: string;
}

// 【補足】ターン出力（LLM 向けコンテンツ、Hook 結果、メディア、親履歴の束縛）への参照。
export interface HarnessOutputGroup {
  readonly llmContentRef: ManagedSessionDurableRef | null;
  readonly physicalStatus: string | null;
  readonly hookResultRef: ManagedSessionDurableRef | null;
  readonly mediaRefs: readonly ManagedSessionDurableRef[];
  readonly parentHistory: {
    readonly bindingId: string;
    readonly revision: number;
  } | null;
}

// 【補足】ターン後に処理すべき後続作業（保留入力、キャンセル要求、ゴール許可、cron、通知、子実行など）の ID 群。
export interface HarnessFollowUpGroup {
  readonly pendingInputIds: readonly string[];
  readonly cancelRequestIds: readonly string[];
  readonly goalPermitIds: readonly string[];
  readonly cronIds: readonly string[];
  readonly notificationIds: readonly string[];
  readonly childRunIds: readonly string[];
  readonly stopBudgetRemaining: number | null;
  readonly scopeLineage: readonly string[];
}

// 【補足】チェックポイント v1 の全体構造。null 許容のグループは該当作業がないとき null。
// どのグループが非 null でよいかは phase ごとに assertPhaseShape() が検証する。
export interface HarnessCheckpointV1 {
  readonly identity: HarnessCheckpointIdentity;
  readonly resume: HarnessResumeGroup;
  readonly continuation: HarnessContinuationGroup;
  readonly attempt: HarnessAttemptGroup | null;
  readonly tools: HarnessToolsGroup | null;
  readonly runtime: HarnessRuntimeGroup | null;
  readonly approval: HarnessApprovalGroup | null;
  readonly agentWait: HarnessAgentWaitGroup | null;
  readonly commandWait: HarnessCommandWaitGroup | null;
  readonly commandLock: HarnessCommandLockGroup | null;
  readonly output: HarnessOutputGroup;
  readonly followUp: HarnessFollowUpGroup;
}

// 【補足】パース失敗理由: opaque = Harness のチェックポイントとして読めない（JSON でない、
// schemaVersion がない等）、invalid = Harness 形式だが検証に失敗した。
export type HarnessCheckpointParseFailureReason = 'opaque' | 'invalid';

export type HarnessCheckpointParseResult =
  | { readonly ok: true; readonly checkpoint: HarnessCheckpointV1 }
  | {
      readonly ok: false;
      readonly reason: HarnessCheckpointParseFailureReason;
      readonly message: string;
    };

// 【補足】Harness を実行してよいかの判定結果（status で判別するユニオン型）。
// initial = まだチェックポイントがない新規セッション、runnable = 再開可能、blocked = 再開不可（理由付き）。
// 生成元は managed-session-authority.ts の LocalManagedSessionAuthority.harnessRunAuthorization()。
export type HarnessRunAuthorization =
  | { readonly status: 'initial' }
  | { readonly status: 'runnable'; readonly checkpoint: HarnessCheckpointV1 }
  | {
      readonly status: 'blocked';
      readonly reason:
        | 'missing_checkpoint'
        | 'missing_state'
        | 'opaque_state'
        | 'invalid_state'
        | 'identity_mismatch';
      readonly message?: string;
    };

const ROOT_KEYS = [
  'identity',
  'resume',
  'continuation',
  'attempt',
  'tools',
  'runtime',
  'approval',
  'agentWait',
  'commandWait',
  'commandLock',
  'output',
  'followUp',
] as const;

// 【補足】以下はパース用の小さなヘルパー群。いずれも不正値なら fail() で
// ManagedSessionRecordError を投げる（`never` 型なので以降の型絞り込みが効く）。
function fail(message: string): never {
  throw new ManagedSessionRecordError(message);
}

function object(
  value: unknown,
  label: string,
): Record<string, ManagedSessionJsonValue> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${label} must be a JSON object.`);
  }
  return value as Record<string, ManagedSessionJsonValue>;
}

function assertNoUnknownKeys(
  input: Record<string, ManagedSessionJsonValue>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      fail(`${label} has the unknown field "${key}".`);
    }
  }
}

function oneOf<T extends string>(
  value: ManagedSessionJsonValue | undefined,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    fail(`${label} must be one of ${allowed.join(', ')}.`);
  }
  return value as T;
}

function idOrNull(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): string | null {
  if (value === null) return null;
  return assertManagedSessionStableId(value, label);
}

function refOrNull(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): ManagedSessionDurableRef | null {
  if (value === null) return null;
  return assertManagedSessionDurableRef(value, label);
}

function sequenceOrNull(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): number | null {
  if (value === null) return null;
  return assertManagedSessionSequence(value, label);
}

function jsonArray(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): ManagedSessionJsonValue[] {
  if (!Array.isArray(value)) {
    fail(`${label} must be a JSON array.`);
  }
  return value;
}

function idList(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): string[] {
  return jsonArray(value, label).map((item, index) =>
    assertManagedSessionStableId(item, `${label}[${index}]`),
  );
}

function uniqueIds(ids: readonly string[], label: string): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) {
      fail(`${label} repeats "${id}".`);
    }
    seen.add(id);
  }
}

// 【補足】以下 parseXxx 群は各グループを「未知キー拒否 + 各フィールドの型/形式検証」で読み戻す。
// 未知のフィールドを拒否するのは、将来の形式や改ざんされたデータを黙って受け入れないため。
function parseIdentity(
  value: ManagedSessionJsonValue | undefined,
): HarnessCheckpointIdentity {
  const record = object(value, 'identity');
  assertNoUnknownKeys(
    record,
    [
      'schemaVersion',
      'sessionKey',
      'engine',
      'checkpointId',
      'coveredSequence',
      'activationId',
      'turnId',
      'promptId',
      'definitionRevision',
      'configRevision',
      'inputDigest',
      'previousCheckpointId',
    ],
    'identity',
  );
  if (record['schemaVersion'] !== HARNESS_CHECKPOINT_SCHEMA_VERSION) {
    fail('identity.schemaVersion must be 1.');
  }
  if (record['engine'] !== 'managed') {
    fail('identity.engine must be managed.');
  }
  return {
    schemaVersion: HARNESS_CHECKPOINT_SCHEMA_VERSION,
    sessionKey: assertManagedSessionKey(
      record['sessionKey'],
      'identity.sessionKey',
    ),
    engine: 'managed',
    checkpointId: assertManagedSessionStableId(
      record['checkpointId'],
      'identity.checkpointId',
    ),
    coveredSequence: assertManagedSessionSequence(
      record['coveredSequence'],
      'identity.coveredSequence',
    ),
    activationId: assertManagedSessionStableId(
      record['activationId'],
      'identity.activationId',
    ),
    turnId: idOrNull(record['turnId'], 'identity.turnId'),
    promptId: idOrNull(record['promptId'], 'identity.promptId'),
    definitionRevision: assertManagedSessionStableId(
      record['definitionRevision'],
      'identity.definitionRevision',
    ),
    configRevision: assertManagedSessionStableId(
      record['configRevision'],
      'identity.configRevision',
    ),
    inputDigest: assertManagedSessionDigest(
      record['inputDigest'],
      'identity.inputDigest',
    ),
    previousCheckpointId: idOrNull(
      record['previousCheckpointId'],
      'identity.previousCheckpointId',
    ),
  };
}

function parseRecording(
  value: ManagedSessionJsonValue | undefined,
): HarnessResumeRecording {
  const record = object(value, 'resume.recording');
  assertNoUnknownKeys(
    record,
    [
      'lastCompletedUuid',
      'turnParentUuids',
      'parentSessionId',
      'sourceType',
      'sourceId',
      'lastAssistantModel',
      'executionEngine',
    ],
    'resume.recording',
  );
  if (record['executionEngine'] !== 'managed') {
    fail('resume.recording.executionEngine must be managed.');
  }
  return {
    lastCompletedUuid: idOrNull(
      record['lastCompletedUuid'],
      'resume.recording.lastCompletedUuid',
    ),
    turnParentUuids: idList(
      record['turnParentUuids'],
      'resume.recording.turnParentUuids',
    ),
    parentSessionId: idOrNull(
      record['parentSessionId'],
      'resume.recording.parentSessionId',
    ),
    sourceType: idOrNull(record['sourceType'], 'resume.recording.sourceType'),
    sourceId: idOrNull(record['sourceId'], 'resume.recording.sourceId'),
    lastAssistantModel: idOrNull(
      record['lastAssistantModel'],
      'resume.recording.lastAssistantModel',
    ),
    executionEngine: 'managed',
  };
}

function parseResume(
  value: ManagedSessionJsonValue | undefined,
  coveredSequence: number,
): HarnessResumeGroup {
  const record = object(value, 'resume');
  assertNoUnknownKeys(
    record,
    [
      'source',
      'throughSequence',
      'recording',
      'initialTurn',
      'consumedNotificationIds',
      'apiHistoryRef',
      'fileHistoryRef',
      'artifactRef',
      'goalRecordsRef',
      'goalCheckpointWindowRef',
      'tokenCountsRef',
      'uiTelemetryRef',
      'attributionRef',
      'goalRecoverySourceUuid',
    ],
    'resume',
  );
  if (record['source'] !== 'session_log') {
    fail('resume.source must be session_log.');
  }
  const throughSequence = assertManagedSessionSequence(
    record['throughSequence'],
    'resume.throughSequence',
  );
  if (throughSequence !== coveredSequence) {
    fail('resume.throughSequence must equal identity.coveredSequence.');
  }
  const consumedNotificationIds = idList(
    record['consumedNotificationIds'],
    'resume.consumedNotificationIds',
  );
  uniqueIds(consumedNotificationIds, 'resume.consumedNotificationIds');
  return {
    source: 'session_log',
    throughSequence,
    recording: parseRecording(record['recording']),
    initialTurn: assertManagedSessionSequence(
      record['initialTurn'],
      'resume.initialTurn',
    ),
    consumedNotificationIds,
    apiHistoryRef: refOrNull(record['apiHistoryRef'], 'resume.apiHistoryRef'),
    fileHistoryRef: refOrNull(
      record['fileHistoryRef'],
      'resume.fileHistoryRef',
    ),
    artifactRef: refOrNull(record['artifactRef'], 'resume.artifactRef'),
    goalRecordsRef: refOrNull(
      record['goalRecordsRef'],
      'resume.goalRecordsRef',
    ),
    goalCheckpointWindowRef: refOrNull(
      record['goalCheckpointWindowRef'],
      'resume.goalCheckpointWindowRef',
    ),
    tokenCountsRef: refOrNull(
      record['tokenCountsRef'],
      'resume.tokenCountsRef',
    ),
    uiTelemetryRef: refOrNull(
      record['uiTelemetryRef'],
      'resume.uiTelemetryRef',
    ),
    attributionRef: refOrNull(
      record['attributionRef'],
      'resume.attributionRef',
    ),
    goalRecoverySourceUuid: idOrNull(
      record['goalRecoverySourceUuid'],
      'resume.goalRecoverySourceUuid',
    ),
  };
}

function parseContinuation(
  value: ManagedSessionJsonValue | undefined,
): HarnessContinuationGroup {
  const record = object(value, 'continuation');
  assertNoUnknownKeys(record, ['phase', 'pendingEventIds'], 'continuation');
  const pendingEventIds = idList(
    record['pendingEventIds'],
    'continuation.pendingEventIds',
  );
  uniqueIds(pendingEventIds, 'continuation.pendingEventIds');
  return {
    phase: oneOf(
      record['phase'],
      HARNESS_CHECKPOINT_PHASES,
      'continuation.phase',
    ),
    pendingEventIds,
  };
}

function parseAttempt(
  value: ManagedSessionJsonValue | undefined,
): HarnessAttemptGroup | null {
  if (value === null) return null;
  const record = object(value, 'attempt');
  assertNoUnknownKeys(
    record,
    [
      'attemptId',
      'routeRef',
      'capabilityRef',
      'samplingRef',
      'outputState',
      'usageRef',
      'budgetConsumed',
    ],
    'attempt',
  );
  const outputState = oneOf(
    record['outputState'],
    HARNESS_ATTEMPT_OUTPUT_STATES,
    'attempt.outputState',
  );
  const usageRef = refOrNull(record['usageRef'], 'attempt.usageRef');
  if (outputState === 'started' && usageRef !== null) {
    fail('attempt.usageRef must be null while outputState is started.');
  }
  return {
    attemptId: assertManagedSessionStableId(
      record['attemptId'],
      'attempt.attemptId',
    ),
    routeRef: assertManagedSessionDurableRef(
      record['routeRef'],
      'attempt.routeRef',
    ),
    capabilityRef: refOrNull(record['capabilityRef'], 'attempt.capabilityRef'),
    samplingRef: refOrNull(record['samplingRef'], 'attempt.samplingRef'),
    outputState,
    usageRef,
    budgetConsumed: assertManagedSessionSequence(
      record['budgetConsumed'],
      'attempt.budgetConsumed',
    ),
  };
}

function parseToolItem(
  value: ManagedSessionJsonValue,
  label: string,
): HarnessToolItem {
  const record = object(value, label);
  assertNoUnknownKeys(
    record,
    [
      'functionCallId',
      'toolName',
      'executionCallId',
      'modelMessageId',
      'partIndex',
      'ordinal',
      'inputDigest',
      'outcomeSource',
      'state',
      'outcomeRef',
      'consumed',
    ],
    label,
  );
  const state = oneOf(
    record['state'],
    HARNESS_TOOL_ITEM_STATES,
    `${label}.state`,
  );
  const outcomeRef = refOrNull(record['outcomeRef'], `${label}.outcomeRef`);
  if (state === 'settled' && outcomeRef === null) {
    fail(`${label}.outcomeRef is required once the item is settled.`);
  }
  if (state !== 'settled' && outcomeRef !== null) {
    fail(`${label}.outcomeRef must be null until the item is settled.`);
  }
  if (typeof record['consumed'] !== 'boolean') {
    fail(`${label}.consumed must be a boolean.`);
  }
  if (record['consumed'] && state !== 'settled') {
    fail(`${label} cannot be consumed before it is settled.`);
  }
  return {
    functionCallId: assertManagedSessionStableId(
      record['functionCallId'],
      `${label}.functionCallId`,
    ),
    toolName: assertManagedSessionStableId(
      record['toolName'],
      `${label}.toolName`,
    ),
    executionCallId: assertManagedSessionStableId(
      record['executionCallId'],
      `${label}.executionCallId`,
    ),
    modelMessageId: assertManagedSessionStableId(
      record['modelMessageId'],
      `${label}.modelMessageId`,
    ),
    partIndex: assertManagedSessionSequence(
      record['partIndex'],
      `${label}.partIndex`,
    ),
    ordinal: assertManagedSessionSequence(
      record['ordinal'],
      `${label}.ordinal`,
    ),
    inputDigest: assertManagedSessionDigest(
      record['inputDigest'],
      `${label}.inputDigest`,
    ),
    outcomeSource: oneOf(
      record['outcomeSource'],
      HARNESS_TOOL_OUTCOME_SOURCES,
      `${label}.outcomeSource`,
    ),
    state,
    outcomeRef,
    consumed: record['consumed'],
  };
}

function parseTools(
  value: ManagedSessionJsonValue | undefined,
): HarnessToolsGroup | null {
  if (value === null) return null;
  const record = object(value, 'tools');
  assertNoUnknownKeys(record, ['batchId', 'items'], 'tools');
  const items = jsonArray(record['items'], 'tools.items').map((item, index) =>
    parseToolItem(item, `tools.items[${index}]`),
  );
  uniqueIds(
    items.map((item) => item.executionCallId),
    'tools.items.executionCallId',
  );
  uniqueIds(
    items.map((item) => item.functionCallId),
    'tools.items.functionCallId',
  );
  const ordinals = new Set<number>();
  for (const item of items) {
    if (ordinals.has(item.ordinal)) {
      fail(`tools.items repeats ordinal ${item.ordinal}.`);
    }
    ordinals.add(item.ordinal);
  }
  return {
    batchId: idOrNull(record['batchId'], 'tools.batchId'),
    items,
  };
}

function parseRuntimeBinding(
  value: ManagedSessionJsonValue,
  label: string,
): HarnessRuntimeBinding {
  const record = object(value, label);
  assertNoUnknownKeys(
    record,
    [
      'executionCallId',
      'invocationBindingId',
      'capabilityVersion',
      'policyVersion',
      'mediaVersion',
      'state',
      'progressCursor',
    ],
    label,
  );
  return {
    executionCallId: assertManagedSessionStableId(
      record['executionCallId'],
      `${label}.executionCallId`,
    ),
    invocationBindingId: assertManagedSessionStableId(
      record['invocationBindingId'],
      `${label}.invocationBindingId`,
    ),
    capabilityVersion: assertManagedSessionStableId(
      record['capabilityVersion'],
      `${label}.capabilityVersion`,
    ),
    policyVersion: assertManagedSessionStableId(
      record['policyVersion'],
      `${label}.policyVersion`,
    ),
    mediaVersion: idOrNull(record['mediaVersion'], `${label}.mediaVersion`),
    state: oneOf(record['state'], HARNESS_RUNTIME_STATES, `${label}.state`),
    progressCursor: idOrNull(
      record['progressCursor'],
      `${label}.progressCursor`,
    ),
  };
}

function parseRuntime(
  value: ManagedSessionJsonValue | undefined,
): HarnessRuntimeGroup | null {
  if (value === null) return null;
  const record = object(value, 'runtime');
  assertNoUnknownKeys(record, ['bindings'], 'runtime');
  const bindings = jsonArray(record['bindings'], 'runtime.bindings').map(
    (item, index) => parseRuntimeBinding(item, `runtime.bindings[${index}]`),
  );
  uniqueIds(
    bindings.map((item) => item.executionCallId),
    'runtime.bindings.executionCallId',
  );
  uniqueIds(
    bindings.map((item) => item.invocationBindingId),
    'runtime.bindings.invocationBindingId',
  );
  return { bindings };
}

function parseApproval(
  value: ManagedSessionJsonValue | undefined,
): HarnessApprovalGroup | null {
  if (value === null) return null;
  const record = object(value, 'approval');
  assertNoUnknownKeys(
    record,
    [
      'requestId',
      'kind',
      'source',
      'optionsRef',
      'inputRevision',
      'confirmationVersion',
      'state',
      'decisionRef',
      'invocationRef',
    ],
    'approval',
  );
  const state = oneOf(
    record['state'],
    HARNESS_APPROVAL_STATES,
    'approval.state',
  );
  const source = oneOf(
    record['source'],
    HARNESS_ACTION_SOURCES,
    'approval.source',
  );
  const decisionRef = refOrNull(record['decisionRef'], 'approval.decisionRef');
  if (state === 'decided' && decisionRef === null) {
    fail('approval.decisionRef is required once the approval is decided.');
  }
  if (state !== 'decided' && decisionRef !== null) {
    fail('approval.decisionRef must be null until the approval is decided.');
  }
  const invocationRef = refOrNull(
    record['invocationRef'],
    'approval.invocationRef',
  );
  if (source === 'tool_call' && invocationRef === null) {
    fail('approval.invocationRef is required for a tool_call approval.');
  }
  if (source === 'user_operation' && invocationRef !== null) {
    fail('approval.invocationRef must be null for a user_operation approval.');
  }
  return {
    requestId: assertManagedSessionStableId(
      record['requestId'],
      'approval.requestId',
    ),
    kind: assertManagedSessionStableId(record['kind'], 'approval.kind'),
    source,
    optionsRef: assertManagedSessionDurableRef(
      record['optionsRef'],
      'approval.optionsRef',
    ),
    inputRevision: assertManagedSessionStableId(
      record['inputRevision'],
      'approval.inputRevision',
    ),
    confirmationVersion: idOrNull(
      record['confirmationVersion'],
      'approval.confirmationVersion',
    ),
    state,
    decisionRef,
    invocationRef,
  };
}

function parseAgentWaitRun(
  value: ManagedSessionJsonValue,
  label: string,
): HarnessAgentWaitRun {
  const record = object(value, label);
  assertNoUnknownKeys(
    record,
    ['childRunId', 'functionCallId', 'toolName', 'modelMessageId', 'consumed'],
    label,
  );
  if (typeof record['consumed'] !== 'boolean') {
    fail(`${label}.consumed must be a boolean.`);
  }
  return {
    childRunId: assertManagedSessionStableId(
      record['childRunId'],
      `${label}.childRunId`,
    ),
    functionCallId: assertManagedSessionStableId(
      record['functionCallId'],
      `${label}.functionCallId`,
    ),
    toolName: assertManagedSessionStableId(
      record['toolName'],
      `${label}.toolName`,
    ),
    modelMessageId: assertManagedSessionStableId(
      record['modelMessageId'],
      `${label}.modelMessageId`,
    ),
    consumed: record['consumed'],
  };
}

function parseAgentWait(
  value: ManagedSessionJsonValue | undefined,
): HarnessAgentWaitGroup | null {
  if (value === null) return null;
  const record = object(value, 'agentWait');
  assertNoUnknownKeys(record, ['runs'], 'agentWait');
  const runs = jsonArray(record['runs'], 'agentWait.runs').map((item, index) =>
    parseAgentWaitRun(item, `agentWait.runs[${index}]`),
  );
  // Fail-closed on cardinality too: no producer ever mints an empty
  // group, and an empty one would otherwise read as an `await_agent`
  // report with zero executions (R3-3).
  //
  // 日本語
  // 件数についても fail-closed（疑わしければ拒否）にする。空のグループを作る生成元は存在せず、
  // 許してしまうと実行 0 件の `await_agent` 報告として読まれてしまう（R3-3）。
  if (runs.length === 0) {
    fail('agent wait requires at least one run.');
  }
  uniqueIds(
    runs.map((run) => run.childRunId),
    'agentWait.runs.childRunId',
  );
  uniqueIds(
    runs.map((run) => run.functionCallId),
    'agentWait.runs.functionCallId',
  );
  return { runs };
}

function parseCommandWaitRun(
  value: ManagedSessionJsonValue,
  label: string,
): HarnessCommandWaitRun {
  const record = object(value, label);
  assertNoUnknownKeys(
    record,
    ['commandId', 'functionCallId', 'toolName', 'modelMessageId', 'folded'],
    label,
  );
  if (typeof record['folded'] !== 'boolean') {
    fail(`${label}.folded must be a boolean.`);
  }
  return {
    commandId: assertManagedSessionStableId(
      record['commandId'],
      `${label}.commandId`,
    ),
    functionCallId: assertManagedSessionStableId(
      record['functionCallId'],
      `${label}.functionCallId`,
    ),
    toolName: assertManagedSessionStableId(
      record['toolName'],
      `${label}.toolName`,
    ),
    modelMessageId: assertManagedSessionStableId(
      record['modelMessageId'],
      `${label}.modelMessageId`,
    ),
    folded: record['folded'],
  };
}

function parseCommandWait(
  value: ManagedSessionJsonValue | undefined,
): HarnessCommandWaitGroup | null {
  if (value === null) return null;
  const record = object(value, 'commandWait');
  assertNoUnknownKeys(record, ['runs', 'holdsWorkspaceMount'], 'commandWait');
  const runs = jsonArray(record['runs'], 'commandWait.runs').map(
    (item, index) => parseCommandWaitRun(item, `commandWait.runs[${index}]`),
  );
  if (runs.length === 0) {
    fail('command wait requires at least one run.');
  }
  uniqueIds(
    runs.map((run) => run.commandId),
    'commandWait.runs.commandId',
  );
  uniqueIds(
    runs.map((run) => run.functionCallId),
    'commandWait.runs.functionCallId',
  );
  const mount = record['holdsWorkspaceMount'];
  if (typeof mount !== 'boolean') {
    fail('commandWait.holdsWorkspaceMount must be a boolean.');
  }
  return { runs, holdsWorkspaceMount: mount };
}

function parseCommandLock(
  value: ManagedSessionJsonValue | undefined,
): HarnessCommandLockGroup | null {
  if (value === null) return null;
  const record = object(value, 'commandLock');
  assertNoUnknownKeys(record, ['turnId'], 'commandLock');
  return {
    turnId: assertManagedSessionStableId(
      record['turnId'],
      'commandLock.turnId',
    ),
  };
}

/**
 * The lock `previous` hands to its Turn's next checkpoint: kept within
 * the Turn that stamped it, dropped by any other Turn's checkpoint.
 *
 * 日本語
 * `previous` がそのターンの次のチェックポイントへ引き継ぐロック。ロックを刻んだターン内では
 * 保持され、他のターンのチェックポイントでは破棄される。
 */
function carriedCommandLock(
  previous: HarnessCheckpointV1,
): HarnessCommandLockGroup | null {
  const lock = previous.commandLock;
  return lock !== null && lock.turnId === previous.identity.turnId
    ? lock
    : null;
}

/**
 * Decision 4's lock for the checkpoint's own Turn. Only a Turn-bound
 * checkpoint can carry it: a command wait always names its Turn.
 *
 * 日本語
 * チェックポイント自身のターンに対する決定事項 4 のロックを作る。ターンに紐づいた
 * チェックポイントだけがロックを持てる（コマンド待ちは必ずターンを名指しするため）。
 */
export function harnessCommandLockOf(
  checkpoint: HarnessCheckpointV1,
): HarnessCommandLockGroup {
  if (checkpoint.identity.turnId === null) {
    throw new ManagedSessionRecordError(
      'a command timeout lock requires the Turn it binds.',
    );
  }
  return { turnId: checkpoint.identity.turnId };
}

/** Whether decision 4's lock binds the Turn `turnId`. （決定事項 4 のロックがターン `turnId` に掛かっているか） */
export function harnessCommandLocked(
  checkpoint: HarnessCheckpointV1,
  turnId: string,
): boolean {
  return checkpoint.commandLock?.turnId === turnId;
}

function parseParentHistory(
  value: ManagedSessionJsonValue | undefined,
): HarnessOutputGroup['parentHistory'] {
  if (value === null) return null;
  const record = object(value, 'output.parentHistory');
  assertNoUnknownKeys(
    record,
    ['bindingId', 'revision'],
    'output.parentHistory',
  );
  return {
    bindingId: assertManagedSessionStableId(
      record['bindingId'],
      'output.parentHistory.bindingId',
    ),
    revision: assertManagedSessionSequence(
      record['revision'],
      'output.parentHistory.revision',
    ),
  };
}

function parseOutput(
  value: ManagedSessionJsonValue | undefined,
): HarnessOutputGroup {
  const record = object(value, 'output');
  assertNoUnknownKeys(
    record,
    [
      'llmContentRef',
      'physicalStatus',
      'hookResultRef',
      'mediaRefs',
      'parentHistory',
    ],
    'output',
  );
  return {
    llmContentRef: refOrNull(record['llmContentRef'], 'output.llmContentRef'),
    physicalStatus: idOrNull(record['physicalStatus'], 'output.physicalStatus'),
    hookResultRef: refOrNull(record['hookResultRef'], 'output.hookResultRef'),
    mediaRefs: jsonArray(record['mediaRefs'], 'output.mediaRefs').map(
      (item, index) =>
        assertManagedSessionDurableRef(item, `output.mediaRefs[${index}]`),
    ),
    parentHistory: parseParentHistory(record['parentHistory']),
  };
}

function parseFollowUp(
  value: ManagedSessionJsonValue | undefined,
): HarnessFollowUpGroup {
  const record = object(value, 'followUp');
  assertNoUnknownKeys(
    record,
    [
      'pendingInputIds',
      'cancelRequestIds',
      'goalPermitIds',
      'cronIds',
      'notificationIds',
      'childRunIds',
      'stopBudgetRemaining',
      'scopeLineage',
    ],
    'followUp',
  );
  const pendingInputIds = idList(
    record['pendingInputIds'],
    'followUp.pendingInputIds',
  );
  const cancelRequestIds = idList(
    record['cancelRequestIds'],
    'followUp.cancelRequestIds',
  );
  const goalPermitIds = idList(
    record['goalPermitIds'],
    'followUp.goalPermitIds',
  );
  const cronIds = idList(record['cronIds'], 'followUp.cronIds');
  const notificationIds = idList(
    record['notificationIds'],
    'followUp.notificationIds',
  );
  const childRunIds = idList(record['childRunIds'], 'followUp.childRunIds');
  uniqueIds(pendingInputIds, 'followUp.pendingInputIds');
  uniqueIds(cancelRequestIds, 'followUp.cancelRequestIds');
  uniqueIds(goalPermitIds, 'followUp.goalPermitIds');
  uniqueIds(cronIds, 'followUp.cronIds');
  uniqueIds(notificationIds, 'followUp.notificationIds');
  uniqueIds(childRunIds, 'followUp.childRunIds');
  return {
    pendingInputIds,
    cancelRequestIds,
    goalPermitIds,
    cronIds,
    notificationIds,
    childRunIds,
    stopBudgetRemaining: sequenceOrNull(
      record['stopBudgetRemaining'],
      'followUp.stopBudgetRemaining',
    ),
    scopeLineage: idList(record['scopeLineage'], 'followUp.scopeLineage'),
  };
}

function toolItems(
  tools: HarnessToolsGroup | null,
): readonly HarnessToolItem[] {
  return tools?.items ?? [];
}

function runtimeBindings(
  runtime: HarnessRuntimeGroup | null,
): readonly HarnessRuntimeBinding[] {
  return runtime?.bindings ?? [];
}

// 【補足】ランタイム束縛はすべて対応するツール項目（同じ executionCallId）を持たなければならない。
function assertRuntimeMatchesTools(
  tools: HarnessToolsGroup | null,
  runtime: HarnessRuntimeGroup | null,
): void {
  const calls = new Set(toolItems(tools).map((item) => item.executionCallId));
  for (const binding of runtimeBindings(runtime)) {
    if (!calls.has(binding.executionCallId)) {
      fail(
        `runtime binding ${binding.executionCallId} has no matching tool item.`,
      );
    }
  }
}

// 【補足】フェーズごとの「形（shape）」の不変条件を検証する。各フェーズで持ってよい／持つべき
// グループを決め、矛盾した組み合わせ（例: 承認待ちと子エージェント待ちの同時存在）を拒否する。
// 原則として「永続的な待ち（durable wait）は同時に 1 種類だけ」。最後の分岐は turn_settled 用。
function assertPhaseShape(checkpoint: HarnessCheckpointV1): void {
  const { phase } = checkpoint.continuation;
  const items = toolItems(checkpoint.tools);
  const bindings = runtimeBindings(checkpoint.runtime);
  const inFlightTools = items.some((item) => item.state === 'in_progress');
  const unsettledTools = items.some((item) => item.state !== 'settled');
  const dispatchRuntime = bindings.some((item) => item.state === 'dispatch');

  if (phase === 'before_model') {
    if (checkpoint.attempt !== null) {
      fail('before_model cannot carry a model attempt.');
    }
    if (items.length > 0 || bindings.length > 0) {
      fail('before_model cannot carry tools or runtime bindings.');
    }
    if (checkpoint.approval !== null) {
      fail('before_model cannot carry an approval.');
    }
    if (checkpoint.agentWait !== null) {
      fail('before_model cannot carry an agent wait.');
    }
    if (checkpoint.commandWait !== null) {
      fail('before_model cannot carry a command wait.');
    }
    return;
  }

  if (checkpoint.attempt === null) {
    fail(`${phase} requires a model attempt.`);
  }
  if (checkpoint.attempt.outputState === 'started') {
    fail('an in-flight model stream is not a runnable checkpoint phase.');
  }

  if (phase === 'model_output_committed') {
    if (checkpoint.attempt.outputState !== 'output_committed') {
      fail('model_output_committed requires outputState output_committed.');
    }
    if (checkpoint.approval !== null) {
      fail('model_output_committed cannot carry an approval.');
    }
    if (inFlightTools || dispatchRuntime) {
      fail('model_output_committed cannot carry in-flight tools.');
    }
    // A folded agent wait survives into the model round that owes the
    // consumption, so a second crash re-enters it instead of losing the
    // consumption identity; an unconsumed wait may only stay in await_agent.
    // 日本語: 取り込み済みのエージェント待ちは、その消費を負うモデルラウンドまで持ち越される。
    // これにより 2 回目のクラッシュでも消費の識別情報を失わずに再突入できる。
    // 未消費の待ちは await_agent にしか留まれない。
    if (
      checkpoint.agentWait !== null &&
      checkpoint.agentWait.runs.some((run) => !run.consumed)
    ) {
      fail('model_output_committed cannot carry an unconsumed agent wait.');
    }
    // Same rule for a folded command wait (H4e-b3).
    // 取り込み済みのコマンド待ちにも同じ規則を適用する（H4e-b3）。
    if (
      checkpoint.commandWait !== null &&
      checkpoint.commandWait.runs.some((run) => !run.folded)
    ) {
      fail('model_output_committed cannot carry an unfolded command wait.');
    }
    return;
  }

  if (phase === 'await_action') {
    if (
      checkpoint.approval === null ||
      checkpoint.approval.state !== 'requested'
    ) {
      fail('await_action requires a requested approval.');
    }
    if (
      checkpoint.approval.source === 'user_operation' &&
      bindings.length > 0
    ) {
      fail('a user_operation approval cannot carry runtime bindings.');
    }
    if (checkpoint.agentWait !== null) {
      fail('await_action cannot carry an agent wait.');
    }
    if (checkpoint.commandWait !== null) {
      fail('await_action cannot carry a command wait.');
    }
    return;
  }

  if (phase === 'await_runtime') {
    if (!inFlightTools || !dispatchRuntime) {
      fail('await_runtime requires in-progress tools and dispatch bindings.');
    }
    if (checkpoint.approval?.state === 'requested') {
      fail('await_runtime cannot keep a requested approval.');
    }
    if (checkpoint.agentWait !== null) {
      fail('await_runtime cannot carry an agent wait.');
    }
    if (checkpoint.commandWait !== null) {
      fail('await_runtime cannot carry a command wait.');
    }
    return;
  }

  // One durable wait domain at a time: the agent wait excludes a requested
  // approval and any in-flight Runtime work the same way those exclude it.
  // 日本語: 永続的な待ちの種類は同時に 1 つ。エージェント待ちは、承認要求中や実行中の
  // ランタイム作業を排除する（逆にそれらもエージェント待ちを排除する）。
  if (phase === 'await_agent') {
    if (
      checkpoint.agentWait === null ||
      checkpoint.agentWait.runs.length === 0
    ) {
      fail('await_agent requires the agent wait runs.');
    }
    // Every run consumed means the wait already advanced — an all-consumed
    // group belongs only at model_output_committed, so reading it as still
    // awaited must fail closed too (R3-3).
    // 日本語: 全 run が消費済みなら待ちは既に先へ進んでいる。全件消費済みのグループは
    // model_output_committed にのみ属するので、それを待ち中として読むのも拒否する（R3-3）。
    if (checkpoint.agentWait.runs.every((run) => run.consumed)) {
      fail('await_agent cannot keep an all-consumed agent wait.');
    }
    if (checkpoint.approval?.state === 'requested') {
      fail('await_agent cannot keep a requested approval.');
    }
    if (inFlightTools || dispatchRuntime) {
      fail('await_agent cannot carry in-flight Runtime work.');
    }
    if (checkpoint.commandWait !== null) {
      fail('await_agent cannot carry a command wait.');
    }
    return;
  }

  // The command wait (H4e-b3): a member's batch parked on the leader's
  // replies. It obeys the same exclusions as the agent wait, and may keep
  // the Workspace mount only as a flag — the mount is the Turn's, taken in
  // an earlier batch, so it never shows as in-flight Runtime work here.
  // 日本語: コマンド待ち（H4e-b3）はメンバーのバッチがリーダーの応答を待って保留している状態。
  // エージェント待ちと同じ排他規則に従い、ワークスペースのマウントはフラグとしてのみ保持できる。
  // マウントは以前のバッチで取得したターンの所有物なので、ここで実行中のランタイム作業としては現れない。
  if (phase === 'await_command') {
    if (
      checkpoint.commandWait === null ||
      checkpoint.commandWait.runs.length === 0
    ) {
      fail('await_command requires the command wait runs.');
    }
    if (checkpoint.commandWait.runs.every((run) => run.folded)) {
      fail('await_command cannot keep an all-folded command wait.');
    }
    if (checkpoint.approval?.state === 'requested') {
      fail('await_command cannot keep a requested approval.');
    }
    if (inFlightTools || dispatchRuntime) {
      fail('await_command cannot carry in-flight Runtime work.');
    }
    if (checkpoint.agentWait !== null) {
      fail('await_command cannot carry an agent wait.');
    }
    return;
  }

  if (phase === 'results_ready') {
    if (items.length === 0 || unsettledTools) {
      fail('results_ready requires every tool item to be settled.');
    }
    if (dispatchRuntime || inFlightTools) {
      fail('results_ready cannot carry in-flight tools.');
    }
    if (checkpoint.approval?.state === 'requested') {
      fail('results_ready cannot keep a requested approval.');
    }
    if (checkpoint.agentWait !== null) {
      fail('results_ready cannot carry an agent wait.');
    }
    if (checkpoint.commandWait !== null) {
      fail('results_ready cannot carry a command wait.');
    }
    return;
  }

  if (
    inFlightTools ||
    dispatchRuntime ||
    checkpoint.approval?.state === 'requested' ||
    checkpoint.agentWait !== null ||
    checkpoint.commandWait !== null
  ) {
    fail(
      'turn_settled cannot carry in-flight tools, a requested approval, an agent wait, or a command wait.',
    );
  }
}

// 【補足】JSON オブジェクトから HarnessCheckpointV1 を組み立てる中核のパーサー。
// 各グループを個別に検証した後、グループ間の整合性（ランタイムとツールの対応、フェーズの形）を検証する。
export function parseHarnessCheckpointObject(
  value: ManagedSessionJsonValue,
): HarnessCheckpointV1 {
  const record = object(value, 'harness checkpoint');
  assertNoUnknownKeys(record, ROOT_KEYS, 'harness checkpoint');
  const identity = parseIdentity(record['identity']);
  const checkpoint: HarnessCheckpointV1 = {
    identity,
    resume: parseResume(record['resume'], identity.coveredSequence),
    continuation: parseContinuation(record['continuation']),
    attempt: parseAttempt(record['attempt']),
    tools: parseTools(record['tools']),
    runtime: parseRuntime(record['runtime']),
    approval: parseApproval(record['approval']),
    agentWait: parseAgentWait(record['agentWait']),
    commandWait: parseCommandWait(record['commandWait']),
    commandLock: parseCommandLock(record['commandLock']),
    output: parseOutput(record['output']),
    followUp: parseFollowUp(record['followUp']),
  };
  assertRuntimeMatchesTools(checkpoint.tools, checkpoint.runtime);
  assertPhaseShape(checkpoint);
  return checkpoint;
}

// 【補足】永続化されたバイト列（UTF-8 JSON）を読む。サイズ上限は maxEventBytes。失敗時は例外。
export function parseHarnessCheckpointV1(bytes: Buffer): HarnessCheckpointV1 {
  return parseHarnessCheckpointObject(
    parseManagedSessionRecordJson(
      bytes.toString('utf8'),
      MANAGED_SESSION_LIMITS.maxEventBytes,
    ),
  );
}

/**
 * The checkpoint carries a live agent wait: still outstanding at
 * `await_agent`, or the same wait a breath past its last fold at
 * `model_output_committed` with the all-consumed group carried. The two
 * clauses travel together — the carried shape is only sound because the
 * phase-shape invariant above guarantees a carried group is fully
 * consumed, so recovery and the route's phase gate share this, never
 * their own copies.
 *
 * 日本語
 * チェックポイントが生きているエージェント待ちを持っているか: `await_agent` でまだ未完了か、
 * または最後の取り込み直後で全件消費済みのグループを持ち越した `model_output_committed` か。
 * この 2 条件は一体で扱う。持ち越し形が健全なのは、上のフェーズ形状の不変条件が
 * 持ち越されたグループは全件消費済みであると保証しているからであり、復旧処理とルートの
 * フェーズゲートは独自のコピーを作らずこの関数を共有する。
 */
export function harnessCheckpointIsAgentWait(
  checkpoint: HarnessCheckpointV1,
): boolean {
  return (
    checkpoint.continuation.phase === 'await_agent' ||
    (checkpoint.continuation.phase === 'model_output_committed' &&
      checkpoint.agentWait !== null)
  );
}

/**
 * The checkpoint carries a live command wait (H4e-b3): still outstanding
 * at `await_command`, or the same wait a breath past its last fold at
 * `model_output_committed` with the all-folded group carried. Recovery and
 * the route's phase gate share this predicate, never their own copies.
 *
 * 日本語
 * チェックポイントが生きているコマンド待ち（H4e-b3）を持っているか: `await_command` で未完了か、
 * 最後の取り込み直後で全件 folded のグループを持ち越した `model_output_committed` か。
 * 復旧処理とルートのフェーズゲートは独自コピーを作らずこの述語を共有する。
 */
export function harnessCheckpointIsCommandWait(
  checkpoint: HarnessCheckpointV1,
): boolean {
  return (
    checkpoint.continuation.phase === 'await_command' ||
    (checkpoint.continuation.phase === 'model_output_committed' &&
      checkpoint.commandWait !== null)
  );
}

// 【補足】例外を投げない版のパーサー。結果を { ok, ... } のユニオンで返す。
// 手順: 1) JSON として読めなければ opaque、2) オブジェクトでない／identity.schemaVersion が
// 無ければ opaque（Harness 以外の状態とみなす）、3) 検証エラーなら invalid、
// 4) 想定外の例外（バグ等）はそのまま再送出する。
// 呼び出し元: managed-session-authority.ts、http-managed-session-store.ts、managed-checkpoint-history.ts など。
export function tryParseHarnessCheckpointV1(
  bytes: Buffer,
): HarnessCheckpointParseResult {
  let json: ManagedSessionJsonValue;
  try {
    json = parseManagedSessionRecordJson(
      bytes.toString('utf8'),
      MANAGED_SESSION_LIMITS.maxEventBytes,
    );
  } catch (error) {
    return {
      ok: false,
      reason: 'opaque',
      message:
        error instanceof Error ? error.message : 'unreadable checkpoint state',
    };
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    return {
      ok: false,
      reason: 'opaque',
      message: 'checkpoint state is not a JSON object.',
    };
  }
  const identity = json['identity'];
  if (
    identity === null ||
    typeof identity !== 'object' ||
    Array.isArray(identity) ||
    identity['schemaVersion'] === undefined
  ) {
    return {
      ok: false,
      reason: 'opaque',
      message: 'checkpoint state has no Harness schemaVersion.',
    };
  }
  try {
    return { ok: true, checkpoint: parseHarnessCheckpointObject(json) };
  } catch (error) {
    if (error instanceof ManagedSessionRecordError) {
      return { ok: false, reason: 'invalid', message: error.message };
    }
    throw error;
  }
}

export function encodeHarnessCheckpointV1(
  checkpoint: HarnessCheckpointV1,
): Buffer {
  return Buffer.from(JSON.stringify(checkpoint), 'utf8');
}

function formatHarnessIdentity(input: {
  readonly sessionKey: ManagedSessionKey;
  readonly checkpointId: string;
  readonly coveredSequence: number;
}): string {
  return `${input.checkpointId}@${input.coveredSequence} ${input.sessionKey.tenantId}/${input.sessionKey.workspaceId}/${input.sessionKey.sessionId}`;
}

// 【補足】読み戻したチェックポイントが期待するセッション・ID・シーケンスと一致するかを確認し、
// 一致すれば runnable、しなければ identity_mismatch で blocked を返す。
// 戻り値型の Extract<..., {status: 'runnable' | 'blocked'}> はユニオンから該当メンバーだけを取り出す型演算。
export function authorizeParsedHarnessCheckpoint(
  checkpoint: HarnessCheckpointV1,
  expected: {
    readonly sessionKey: ManagedSessionKey;
    readonly checkpointId: string;
    readonly coveredSequence: number;
  },
): Extract<HarnessRunAuthorization, { status: 'runnable' | 'blocked' }> {
  if (
    !managedSessionKeysEqual(
      checkpoint.identity.sessionKey,
      expected.sessionKey,
    ) ||
    checkpoint.identity.checkpointId !== expected.checkpointId ||
    checkpoint.identity.coveredSequence !== expected.coveredSequence ||
    checkpoint.identity.engine !== 'managed'
  ) {
    return {
      status: 'blocked',
      reason: 'identity_mismatch',
      message: `checkpoint ${formatHarnessIdentity(checkpoint.identity)} does not match ${formatHarnessIdentity(
        {
          sessionKey: expected.sessionKey,
          checkpointId: expected.checkpointId,
          coveredSequence: expected.coveredSequence,
        },
      )}`,
    };
  }
  return { status: 'runnable', checkpoint };
}

// 【補足】セッション最初のチェックポイント（phase = before_model、ほぼ全グループが空）を作る。
// managed-harness-factory.ts の commitInitialBeforeModel() から呼ばれる。
export function createInitialHarnessCheckpoint(input: {
  readonly sessionKey: ManagedSessionKey;
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly activationId: string;
  readonly turnId: string | null;
  readonly promptId: string | null;
  readonly definitionRevision: string;
  readonly configRevision: string;
  readonly inputDigest: string;
  readonly previousCheckpointId: string | null;
  readonly pendingEventIds?: readonly string[];
  readonly initialTurn?: number;
}): HarnessCheckpointV1 {
  return {
    identity: {
      schemaVersion: HARNESS_CHECKPOINT_SCHEMA_VERSION,
      sessionKey: input.sessionKey,
      engine: 'managed',
      checkpointId: input.checkpointId,
      coveredSequence: input.coveredSequence,
      activationId: input.activationId,
      turnId: input.turnId,
      promptId: input.promptId,
      definitionRevision: input.definitionRevision,
      configRevision: input.configRevision,
      inputDigest: input.inputDigest,
      previousCheckpointId: input.previousCheckpointId,
    },
    resume: {
      source: 'session_log',
      throughSequence: input.coveredSequence,
      recording: {
        lastCompletedUuid: null,
        turnParentUuids: [],
        parentSessionId: null,
        sourceType: null,
        sourceId: null,
        lastAssistantModel: null,
        executionEngine: 'managed',
      },
      initialTurn: input.initialTurn ?? 0,
      consumedNotificationIds: [],
      apiHistoryRef: null,
      fileHistoryRef: null,
      artifactRef: null,
      goalRecordsRef: null,
      goalCheckpointWindowRef: null,
      tokenCountsRef: null,
      uiTelemetryRef: null,
      attributionRef: null,
      goalRecoverySourceUuid: null,
    },
    continuation: {
      phase: 'before_model',
      pendingEventIds: [...(input.pendingEventIds ?? [])],
    },
    attempt: null,
    tools: null,
    runtime: null,
    approval: null,
    agentWait: null,
    commandWait: null,
    commandLock: null,
    output: {
      llmContentRef: null,
      physicalStatus: null,
      hookResultRef: null,
      mediaRefs: [],
      parentHistory: null,
    },
    followUp: {
      pendingInputIds: [],
      cancelRequestIds: [],
      goalPermitIds: [],
      cronIds: [],
      notificationIds: [],
      childRunIds: [],
      stopBudgetRemaining: null,
      scopeLineage: [],
    },
  };
}

/**
 * Next-turn-ready v1 after a finished turn with no pending work. Phase is
 * `before_model` so the following model request may start; attempt/tools
 * from the completed turn stay in the log rather than in this checkpoint.
 *
 * 日本語
 * 保留作業のない完了ターンの後に作る「次のターン準備完了」の v1 チェックポイント。
 * phase を `before_model` にして次のモデルリクエストを開始できるようにする。完了したターンの
 * attempt や tools はこのチェックポイントには入れず、ログ側に残す。
 * 【補足】以下 create*HarnessCheckpoint 群はすべて「previous を土台にフェーズ固有の部分だけ
 * 差し替えた新しいオブジェクト」を返す純粋関数（イミュータブル更新）。スプレッド構文 `...` で
 * 既存フィールドをコピーしている。
 */
export function createNextTurnReadyHarnessCheckpoint(input: {
  readonly previous: HarnessCheckpointV1;
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly previousCheckpointId: string | null;
  readonly activationId: string;
  readonly turnId: string | null;
  readonly promptId: string | null;
}): HarnessCheckpointV1 {
  return {
    identity: {
      ...input.previous.identity,
      checkpointId: input.checkpointId,
      coveredSequence: input.coveredSequence,
      activationId: input.activationId,
      turnId: input.turnId,
      promptId: input.promptId,
      previousCheckpointId: input.previousCheckpointId,
    },
    resume: {
      ...input.previous.resume,
      throughSequence: input.coveredSequence,
    },
    continuation: {
      phase: 'before_model',
      pendingEventIds: [],
    },
    attempt: null,
    tools: null,
    runtime: null,
    approval: null,
    agentWait: null,
    commandWait: null,
    // The Turn that stamped decision 4's lock has finished, whichever Turn
    // comes next.
    // 日本語: 決定事項 4 のロックを刻んだターンは終了したので、次がどのターンであってもロックは外す。
    commandLock: null,
    output: {
      llmContentRef: null,
      physicalStatus: null,
      hookResultRef: null,
      mediaRefs: [],
      parentHistory: input.previous.output.parentHistory,
    },
    followUp: input.previous.followUp,
  };
}

/**
 * Approval wait (safety point B). Requires a committed model attempt and a
 * requested approval; does not start or settle tools.
 *
 * 日本語
 * 承認待ち（安全点 B）。確定済みのモデル試行と、要求中の承認が必要。ツールの開始や決着は行わない。
 */
export function createAwaitActionHarnessCheckpoint(input: {
  readonly previous: HarnessCheckpointV1;
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly previousCheckpointId: string | null;
  readonly attempt: HarnessAttemptGroup;
  readonly approval: HarnessApprovalGroup;
}): HarnessCheckpointV1 {
  return {
    identity: {
      ...input.previous.identity,
      checkpointId: input.checkpointId,
      coveredSequence: input.coveredSequence,
      previousCheckpointId: input.previousCheckpointId,
    },
    resume: {
      ...input.previous.resume,
      throughSequence: input.coveredSequence,
    },
    continuation: {
      phase: 'await_action',
      pendingEventIds: [],
    },
    attempt: input.attempt,
    tools: input.previous.tools,
    runtime: input.previous.runtime,
    approval: input.approval,
    agentWait: null,
    commandWait: null,
    commandLock: carriedCommandLock(input.previous),
    output: input.previous.output,
    followUp: input.previous.followUp,
  };
}

/**
 * The agent-wait safety point: one or more admitted foreground child runs
 * are in progress. The relay owns their execution; the next model request
 * stays blocked until every folded run is consumed. A carried all-consumed
 * group from the previous wait is replaced — its folds are already durable
 * in the journal, so the new wait owes nothing to it — while any
 * unconsumed run makes the replacement a conflict.
 *
 * 日本語
 * エージェント待ちの安全点: 受理済みのフォアグラウンド子実行が 1 件以上進行中。実行そのものは
 * リレー（relay）が担当し、取り込まれた run がすべて消費されるまで次のモデルリクエストは
 * ブロックされる。前回の待ちから持ち越された全件消費済みグループは置き換えてよい（取り込み結果は
 * 既にジャーナルに永続化されており、新しい待ちはそれに何も負わない）。一方、未消費の run が
 * 1 件でもあれば置き換えは競合（エラー）になる。
 */
export function createAwaitAgentHarnessCheckpoint(input: {
  readonly previous: HarnessCheckpointV1;
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly previousCheckpointId: string | null;
  readonly attempt: HarnessAttemptGroup | null;
  readonly agentWait: HarnessAgentWaitGroup;
}): HarnessCheckpointV1 {
  if (input.previous.approval?.state === 'requested') {
    throw new ManagedSessionRecordError(
      'await_agent cannot keep a requested approval.',
    );
  }
  if (
    input.previous.agentWait !== null &&
    input.previous.agentWait.runs.some((run) => !run.consumed)
  ) {
    throw new ManagedSessionRecordError(
      'await_agent cannot replace an unfinished agent wait.',
    );
  }
  if (
    input.previous.commandWait !== null &&
    input.previous.commandWait.runs.some((run) => !run.folded)
  ) {
    throw new ManagedSessionRecordError(
      'await_agent cannot replace an unfinished command wait.',
    );
  }
  if (
    input.previous.tools?.items.some((item) => item.state === 'in_progress')
  ) {
    throw new ManagedSessionRecordError(
      'await_agent cannot carry in-flight Runtime work.',
    );
  }
  const attempt = input.attempt ?? input.previous.attempt;
  if (attempt === null) {
    throw new ManagedSessionRecordError('await_agent requires the attempt.');
  }
  if (input.agentWait.runs.length === 0) {
    throw new ManagedSessionRecordError(
      'await_agent requires at least one run.',
    );
  }
  return {
    identity: {
      ...input.previous.identity,
      checkpointId: input.checkpointId,
      coveredSequence: input.coveredSequence,
      previousCheckpointId: input.previousCheckpointId,
    },
    resume: {
      ...input.previous.resume,
      throughSequence: input.coveredSequence,
    },
    continuation: {
      phase: 'await_agent',
      pendingEventIds: [],
    },
    attempt,
    tools: input.previous.tools,
    runtime: input.previous.runtime,
    approval: null,
    agentWait: input.agentWait,
    commandWait: null,
    commandLock: carriedCommandLock(input.previous),
    output: input.previous.output,
    followUp: input.previous.followUp,
  };
}

/**
 * The command-wait safety point (H4e-b3): one or more member command calls
 * of the batch are parked on the leader's replies. The relay owns their
 * execution; the next model request stays blocked until every call is
 * folded from the journal. A carried all-folded group from the previous
 * wait is replaced — its folds are already durable in the journal — while
 * any unfolded call makes the replacement a conflict. `holdsWorkspaceMount`
 * tells a resumed wait whether it owes the Turn's Runtime lease back.
 *
 * 日本語
 * コマンド待ちの安全点（H4e-b3）: バッチ内のメンバーのコマンド呼び出しが 1 件以上、リーダーの
 * 応答待ちで保留中。実行はリレーが担当し、すべての呼び出しがジャーナルから取り込まれるまで
 * 次のモデルリクエストはブロックされる。前回の待ちから持ち越された全件 folded のグループは
 * 置き換えてよい（取り込み結果は既にジャーナルに永続化済み）が、未 folded の呼び出しがあれば
 * 置き換えは競合になる。`holdsWorkspaceMount` は、再開された待ちがターンのランタイムリースを
 * 取り戻す必要があるかを伝える。
 */
export function createAwaitCommandHarnessCheckpoint(input: {
  readonly previous: HarnessCheckpointV1;
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly previousCheckpointId: string | null;
  readonly attempt: HarnessAttemptGroup | null;
  readonly commandWait: HarnessCommandWaitGroup;
}): HarnessCheckpointV1 {
  if (input.previous.approval?.state === 'requested') {
    throw new ManagedSessionRecordError(
      'await_command cannot keep a requested approval.',
    );
  }
  if (
    input.previous.commandWait !== null &&
    input.previous.commandWait.runs.some((run) => !run.folded)
  ) {
    throw new ManagedSessionRecordError(
      'await_command cannot replace an unfinished command wait.',
    );
  }
  if (
    input.previous.agentWait !== null &&
    input.previous.agentWait.runs.some((run) => !run.consumed)
  ) {
    throw new ManagedSessionRecordError(
      'await_command cannot replace an unfinished agent wait.',
    );
  }
  if (
    input.previous.tools?.items.some((item) => item.state === 'in_progress')
  ) {
    throw new ManagedSessionRecordError(
      'await_command cannot carry in-flight Runtime work.',
    );
  }
  const attempt = input.attempt ?? input.previous.attempt;
  if (attempt === null) {
    throw new ManagedSessionRecordError('await_command requires the attempt.');
  }
  if (input.commandWait.runs.length === 0) {
    throw new ManagedSessionRecordError(
      'await_command requires at least one run.',
    );
  }
  return {
    identity: {
      ...input.previous.identity,
      checkpointId: input.checkpointId,
      coveredSequence: input.coveredSequence,
      previousCheckpointId: input.previousCheckpointId,
    },
    resume: {
      ...input.previous.resume,
      throughSequence: input.coveredSequence,
    },
    continuation: {
      phase: 'await_command',
      pendingEventIds: [],
    },
    attempt,
    tools: input.previous.tools,
    runtime: input.previous.runtime,
    approval: null,
    agentWait: null,
    commandWait: input.commandWait,
    commandLock: carriedCommandLock(input.previous),
    output: input.previous.output,
    followUp: input.previous.followUp,
  };
}

/**
 * Marks one parked command call folded after its reply committed. The
 * wait's phase stays `await_command` while calls remain; with every call
 * folded the continuation advances to `model_output_committed` — the folded
 * replies owe the next model round, and the all-folded group rides along
 * so a second crash re-enters idempotently.
 *
 * 日本語
 * 保留中のコマンド呼び出し 1 件について、その応答がコミットされた後に folded（取り込み済み）を付ける。
 * 未完了の呼び出しが残る間は phase は `await_command` のまま。全件 folded になると
 * `model_output_committed` へ進む（取り込んだ応答は次のモデルラウンドに渡す義務がある）。
 * 全件 folded のグループも一緒に持ち越すので、2 回目のクラッシュでも冪等に再突入できる。
 */
export function createConsumedCommandWaitHarnessCheckpoint(input: {
  readonly previous: HarnessCheckpointV1;
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly previousCheckpointId: string | null;
  readonly commandId: string;
  readonly timedOut?: boolean;
}): HarnessCheckpointV1 {
  if (input.previous.continuation.phase !== 'await_command') {
    throw new ManagedSessionRecordError(
      'folded command wait requires an await_command checkpoint.',
    );
  }
  if (input.previous.commandWait === null) {
    throw new ManagedSessionRecordError(
      'folded command wait requires the command wait runs.',
    );
  }
  const waited = input.previous.commandWait.runs.find(
    (run) => run.commandId === input.commandId,
  );
  if (waited === undefined) {
    throw new ManagedSessionRecordError(
      `await_command has no run ${input.commandId}.`,
    );
  }
  if (waited.folded) {
    throw new ManagedSessionRecordError(
      `command wait run ${input.commandId} is already folded.`,
    );
  }
  const runs = input.previous.commandWait.runs.map((run) =>
    run.commandId === input.commandId ? { ...run, folded: true } : run,
  );
  const allFolded = runs.every((run) => run.folded);
  return {
    identity: {
      ...input.previous.identity,
      checkpointId: input.checkpointId,
      coveredSequence: input.coveredSequence,
      previousCheckpointId: input.previousCheckpointId,
    },
    resume: {
      ...input.previous.resume,
      throughSequence: input.coveredSequence,
    },
    continuation: {
      phase: allFolded ? 'model_output_committed' : 'await_command',
      pendingEventIds: [],
    },
    attempt: input.previous.attempt,
    tools: input.previous.tools,
    runtime: input.previous.runtime,
    approval: null,
    agentWait: null,
    commandWait: {
      runs,
      holdsWorkspaceMount: input.previous.commandWait.holdsWorkspaceMount,
    },
    // A fold carrying the timeout stamps the Turn's lock; any other fold
    // keeps the lock the Turn already holds.
    // 日本語: タイムアウトを伴う取り込みならターンのロックを刻み、それ以外は既存のロックを維持する。
    commandLock:
      input.timedOut === true
        ? harnessCommandLockOf(input.previous)
        : carriedCommandLock(input.previous),
    output: input.previous.output,
    followUp: input.previous.followUp,
  };
}

/**
 * Marks one waited child run consumed after its fold committed. The wait's
 * phase stays `await_agent` while runs remain; with every run consumed the
 * continuation advances to `model_output_committed` — the folded results owe
 * the next model round, and the consumed `agentWait` rides along so a second
 * crash re-enters idempotently instead of losing the consumption identity.
 *
 * 日本語
 * 待っていた子実行 1 件について、その取り込みがコミットされた後に consumed を付ける。run が残る間は
 * phase は `await_agent` のまま。全件消費されると `model_output_committed` へ進む（取り込んだ結果は
 * 次のモデルラウンドに渡す義務がある）。消費済みの `agentWait` も持ち越すため、2 回目の
 * クラッシュでも消費の識別情報を失わず冪等に再突入できる。
 */
export function createConsumedAgentWaitHarnessCheckpoint(input: {
  readonly previous: HarnessCheckpointV1;
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly previousCheckpointId: string | null;
  readonly childRunId: string;
}): HarnessCheckpointV1 {
  if (input.previous.continuation.phase !== 'await_agent') {
    throw new ManagedSessionRecordError(
      'consumed agent wait requires an await_agent checkpoint.',
    );
  }
  if (input.previous.agentWait === null) {
    throw new ManagedSessionRecordError(
      'consumed agent wait requires the agent wait runs.',
    );
  }
  const waited = input.previous.agentWait.runs.find(
    (run) => run.childRunId === input.childRunId,
  );
  if (waited === undefined) {
    throw new ManagedSessionRecordError(
      `await_agent has no run ${input.childRunId}.`,
    );
  }
  if (waited.consumed) {
    throw new ManagedSessionRecordError(
      `agent wait run ${input.childRunId} is already consumed.`,
    );
  }
  const runs = input.previous.agentWait.runs.map((run) =>
    run.childRunId === input.childRunId ? { ...run, consumed: true } : run,
  );
  const allConsumed = runs.every((run) => run.consumed);
  return {
    identity: {
      ...input.previous.identity,
      checkpointId: input.checkpointId,
      coveredSequence: input.coveredSequence,
      previousCheckpointId: input.previousCheckpointId,
    },
    resume: {
      ...input.previous.resume,
      throughSequence: input.coveredSequence,
    },
    continuation: {
      phase: allConsumed ? 'model_output_committed' : 'await_agent',
      pendingEventIds: [],
    },
    attempt: input.previous.attempt,
    tools: input.previous.tools,
    runtime: input.previous.runtime,
    approval: null,
    agentWait: { runs },
    commandWait: null,
    commandLock: carriedCommandLock(input.previous),
    output: input.previous.output,
    followUp: input.previous.followUp,
  };
}

/**
 * Safety point C: an admitted Runtime tool is in progress. Coordinator owns
 * dispatch; the next model request stays blocked until results_ready.
 *
 * 日本語
 * 安全点 C: 受理済みのランタイムツールが実行中。送出（dispatch）はコーディネーターが担当し、
 * results_ready になるまで次のモデルリクエストはブロックされる。
 */
export function createAwaitRuntimeHarnessCheckpoint(input: {
  readonly previous: HarnessCheckpointV1;
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly previousCheckpointId: string | null;
  readonly attempt: HarnessAttemptGroup;
  readonly tools: HarnessToolsGroup;
  readonly runtime: HarnessRuntimeGroup;
}): HarnessCheckpointV1 {
  if (input.previous.approval?.state === 'requested') {
    throw new ManagedSessionRecordError(
      'await_runtime cannot keep a requested approval.',
    );
  }
  return {
    identity: {
      ...input.previous.identity,
      checkpointId: input.checkpointId,
      coveredSequence: input.coveredSequence,
      previousCheckpointId: input.previousCheckpointId,
    },
    resume: {
      ...input.previous.resume,
      throughSequence: input.coveredSequence,
    },
    continuation: {
      phase: 'await_runtime',
      pendingEventIds: [],
    },
    attempt: input.attempt,
    tools: input.tools,
    runtime: input.runtime,
    approval: null,
    agentWait: null,
    commandWait: null,
    commandLock: carriedCommandLock(input.previous),
    output: input.previous.output,
    followUp: input.previous.followUp,
  };
}

/**
 * Records one admitted Runtime result. The turn stays in `await_runtime`
 * until every execution settles, then advances to `results_ready`.
 *
 * 日本語
 * 受理済みのランタイム結果を 1 件記録する。すべての実行が決着するまでターンは `await_runtime` に
 * 留まり、全件決着したら `results_ready` へ進む。
 */
export function createResultsReadyHarnessCheckpoint(input: {
  readonly previous: HarnessCheckpointV1;
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly previousCheckpointId: string | null;
  readonly executionCallId: string;
  readonly outcomeRef: ManagedSessionDurableRef;
}): HarnessCheckpointV1 {
  if (input.previous.continuation.phase !== 'await_runtime') {
    throw new ManagedSessionRecordError(
      'results_ready resume requires an await_runtime checkpoint.',
    );
  }
  if (input.previous.attempt === null || input.previous.tools === null) {
    throw new ManagedSessionRecordError(
      'results_ready requires the waited attempt and tools.',
    );
  }
  const settledItem = input.previous.tools.items.find(
    (item) => item.executionCallId === input.executionCallId,
  );
  if (settledItem?.state !== 'in_progress') {
    throw new ManagedSessionRecordError(
      `await_runtime has no in-progress execution ${input.executionCallId}.`,
    );
  }
  const items = input.previous.tools.items.map((item) =>
    item.executionCallId === input.executionCallId
      ? {
          ...item,
          state: 'settled' as const,
          outcomeRef: input.outcomeRef,
          consumed: false,
        }
      : item,
  );
  const allSettled = items.every((item) => item.state === 'settled');
  return {
    identity: {
      ...input.previous.identity,
      checkpointId: input.checkpointId,
      coveredSequence: input.coveredSequence,
      previousCheckpointId: input.previousCheckpointId,
    },
    resume: {
      ...input.previous.resume,
      throughSequence: input.coveredSequence,
    },
    continuation: {
      phase: allSettled ? 'results_ready' : 'await_runtime',
      pendingEventIds: [],
    },
    attempt: input.previous.attempt,
    tools: {
      batchId: input.previous.tools.batchId,
      items,
    },
    runtime: {
      bindings: runtimeBindings(input.previous.runtime).map((binding) =>
        binding.executionCallId === input.executionCallId &&
        binding.state === 'dispatch'
          ? { ...binding, state: 'settled' }
          : binding,
      ),
    },
    approval: null,
    agentWait: null,
    commandWait: null,
    commandLock: carriedCommandLock(input.previous),
    output: input.previous.output,
    followUp: input.previous.followUp,
  };
}

/**
 * After a consumed Runtime continuation finishes without another tool
 * call, close the recovery window. Until this checkpoint exists, a
 * successor may re-read the original receipts and must not dispatch again.
 *
 * 日本語
 * 消費済みのランタイム継続が、追加のツール呼び出しなしで終わった後に復旧ウィンドウを閉じる。
 * このチェックポイントができるまでは、後継（successor）が元の受領結果（receipt）を読み直す
 * ことはあっても、再送出（再実行）してはならない。
 */
export function createTurnSettledHarnessCheckpoint(input: {
  readonly previous: HarnessCheckpointV1;
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly previousCheckpointId: string | null;
}): HarnessCheckpointV1 {
  if (input.previous.continuation.phase !== 'results_ready') {
    throw new ManagedSessionRecordError(
      'turn_settled resume requires a results_ready checkpoint.',
    );
  }
  const items = input.previous.tools?.items ?? [];
  if (
    items.length === 0 ||
    items.some((item) => item.state !== 'settled' || item.consumed !== true)
  ) {
    throw new ManagedSessionRecordError(
      'turn_settled requires every Runtime receipt to be consumed.',
    );
  }
  return {
    identity: {
      ...input.previous.identity,
      checkpointId: input.checkpointId,
      coveredSequence: input.coveredSequence,
      previousCheckpointId: input.previousCheckpointId,
    },
    resume: {
      ...input.previous.resume,
      throughSequence: input.coveredSequence,
    },
    continuation: {
      phase: 'turn_settled',
      pendingEventIds: [],
    },
    attempt: input.previous.attempt,
    tools: input.previous.tools,
    runtime: input.previous.runtime,
    approval: null,
    agentWait: null,
    commandWait: null,
    commandLock: carriedCommandLock(input.previous),
    output: input.previous.output,
    followUp: input.previous.followUp,
  };
}

/** An after-tool Hook ended the turn before its results reached a model. （ツール実行後の Hook が、結果をモデルに渡す前にターンを終了させた場合のチェックポイント） */
export function createHookStoppedRuntimeHarnessCheckpoint(input: {
  readonly previous: HarnessCheckpointV1;
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly previousCheckpointId: string | null;
}): HarnessCheckpointV1 {
  const items = input.previous.tools?.items ?? [];
  if (
    input.previous.continuation.phase !== 'results_ready' ||
    items.length === 0 ||
    items.some((item) => item.state !== 'settled') ||
    items.every((item) => item.consumed)
  ) {
    throw new ManagedSessionRecordError(
      'Hook stop requires settled Runtime results not yet consumed by a model.',
    );
  }
  return {
    ...input.previous,
    identity: {
      ...input.previous.identity,
      checkpointId: input.checkpointId,
      coveredSequence: input.coveredSequence,
      previousCheckpointId: input.previousCheckpointId,
    },
    resume: {
      ...input.previous.resume,
      throughSequence: input.coveredSequence,
    },
    continuation: { phase: 'turn_settled', pendingEventIds: [] },
  };
}

/**
 * After the original Runtime receipts are present on the next model
 * request, mark those settled items consumed. Phase stays
 * `results_ready` so the same turn may still start the model.
 *
 * 日本語
 * 元のランタイム受領結果が次のモデルリクエストに載った後、決着済み項目に consumed を付ける。
 * phase は `results_ready` のままなので、同じターンでモデルを開始できる。
 */
export function createConsumedRuntimeResultsHarnessCheckpoint(input: {
  readonly previous: HarnessCheckpointV1;
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly previousCheckpointId: string | null;
}): HarnessCheckpointV1 {
  if (input.previous.continuation.phase !== 'results_ready') {
    throw new ManagedSessionRecordError(
      'consumed Runtime results require a results_ready checkpoint.',
    );
  }
  if (input.previous.tools === null) {
    throw new ManagedSessionRecordError(
      'consumed Runtime results require the settled tools.',
    );
  }
  return {
    identity: {
      ...input.previous.identity,
      checkpointId: input.checkpointId,
      coveredSequence: input.coveredSequence,
      previousCheckpointId: input.previousCheckpointId,
    },
    resume: {
      ...input.previous.resume,
      throughSequence: input.coveredSequence,
    },
    continuation: {
      phase: 'results_ready',
      pendingEventIds: [],
    },
    attempt: input.previous.attempt,
    tools: {
      batchId: input.previous.tools.batchId,
      items: input.previous.tools.items.map((item) =>
        item.state === 'settled' && item.consumed === false
          ? { ...item, consumed: true }
          : item,
      ),
    },
    runtime: input.previous.runtime,
    approval: null,
    agentWait: null,
    commandWait: null,
    commandLock: carriedCommandLock(input.previous),
    output: input.previous.output,
    followUp: input.previous.followUp,
  };
}

/**
 * After a durable wait is resolved, the turn continues without a new model
 * start reservation. Phase is `model_output_committed` so the next model
 * request is allowed; the requested approval is cleared.
 *
 * 日本語
 * 永続的な待ちが解消された後、ターンは新しいモデル開始の予約なしに続行する。phase を
 * `model_output_committed` にして次のモデルリクエストを許可し、要求中だった承認はクリアする。
 */
export function createModelOutputCommittedHarnessCheckpoint(input: {
  readonly previous: HarnessCheckpointV1;
  readonly checkpointId: string;
  readonly coveredSequence: number;
  readonly previousCheckpointId: string | null;
}): HarnessCheckpointV1 {
  if (input.previous.attempt === null) {
    throw new ManagedSessionRecordError(
      'model_output_committed requires the waited attempt.',
    );
  }
  // A carried group belongs only to the all-consumed advancement this
  // same module mints — an unconsumed one would be a checkpoint its own
  // assertPhaseShape refuses, durable-blocked at the next read.
  // 日本語: 持ち越されたグループは、このモジュール自身が作る「全件消費済みへの前進」にだけ属する。
  // 未消費のものを持ち越すと、自身の assertPhaseShape が拒否するチェックポイントになり、
  // 次の読み出しで永続的にブロックされてしまう。
  const carried = input.previous.agentWait;
  if (carried !== null && carried.runs.some((run) => !run.consumed)) {
    throw new ManagedSessionRecordError(
      'model_output_committed cannot carry an unconsumed agent wait.',
    );
  }
  const carriedCommands = input.previous.commandWait;
  if (
    carriedCommands !== null &&
    carriedCommands.runs.some((run) => !run.folded)
  ) {
    throw new ManagedSessionRecordError(
      'model_output_committed cannot carry an unfolded command wait.',
    );
  }
  return {
    identity: {
      ...input.previous.identity,
      checkpointId: input.checkpointId,
      coveredSequence: input.coveredSequence,
      previousCheckpointId: input.previousCheckpointId,
    },
    resume: {
      ...input.previous.resume,
      throughSequence: input.coveredSequence,
    },
    continuation: {
      phase: 'model_output_committed',
      pendingEventIds: [],
    },
    attempt: input.previous.attempt,
    tools: input.previous.tools,
    runtime: input.previous.runtime,
    approval: null,
    agentWait: input.previous.agentWait,
    commandWait: input.previous.commandWait,
    commandLock: carriedCommandLock(input.previous),
    output: input.previous.output,
    followUp: input.previous.followUp,
  };
}
