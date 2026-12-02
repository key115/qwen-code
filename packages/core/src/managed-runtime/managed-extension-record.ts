/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  assertManagedSessionDigest,
  assertManagedSessionDurableRef,
  assertManagedSessionKey,
  assertManagedSessionSequence,
  assertManagedSessionStableId,
  assertManagedSessionTime,
  MANAGED_SESSION_DOMAINS,
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
  managedSessionKeysEqual,
  type ManagedSessionDomain,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
  type ManagedSessionKey,
} from './managed-session-records.js';
import { MANAGED_TOOL_RESULT_KINDS } from './managed-tool-result.js';

// The managed-extension-record/1 contract (H0b of #12827): the records that
// the Stage H capabilities share. The shared fixtures in
// contracts/managed-extension-record-v1.fixtures.json pin it, and
// ManagedExtensionRecords in packages/managed-agent-server replays
// the same cases. The Session authority commits them (H0c, see
// managed-extension-projection.ts).
//
// 日本語
// managed-extension-record/1 契約（#12827 の H0b）: Stage H の各機能が共有するレコード。
// contracts/managed-extension-record-v1.fixtures.json の共有フィクスチャがこれを固定しており、
// packages/managed-agent-server の ManagedExtensionRecords（Java）も同じケースを再生して検証する。
// これらのレコードは Session Authority がコミットする（H0c。managed-extension-projection.ts を参照）。
//
// 【補足】このファイルの役割:
// 1. 拡張系レコード共通の「run ブロック」（ExtensionRun）の型と、3 本の状態遷移ライン
//    （論理的な run / 物理的な execution / 結果の delivery）の定義
// 2. 操作許可（OperationGrant: リース付きの操作権限）、定義ピン（DefinitionPin）、
//    Monitor の run レコード（MonitorRun）の厳密なパーサー
// 3. 「最初のリビジョンとして妥当か（is*Start）」「直前のリビジョンの後継として妥当か（is*Successor）」の判定
// 主な利用箇所: managed-extension-projection.ts、managed-session-authority.ts、
// managed-operation-grant-gate.ts、各ドメインのレコード（managed-child-run-record.ts、
// managed-mcp-record.ts、managed-hook-record.ts 等。いずれも parseExtensionRun を内部で使う）、
// packages/cli/src/serve/managed-*-runtime.ts。
// 設計の要点: 不正な状態遷移・矛盾する組み合わせをパース時点で拒否し（fail-closed）、
// 1 リビジョンでは各状態ラインを高々 1 ステップしか進めない。

// 【補足】レコードの各種上限値。`300_000` のアンダースコアは数値リテラルの桁区切り（Java と同じ）。
export const MANAGED_EXTENSION_RECORD_LIMITS = Object.freeze({
  /** The Managed Session stable ID rule, which every id field follows. （すべての ID フィールドが従う、マネージドセッションの安定 ID 規則） */
  maxIdBytes: MANAGED_SESSION_LIMITS.maxIdBytes,
  /** The lease bounds of the durable Session store's writer lease. （永続セッションストアの書き込みリースの期間の範囲） */
  minLeaseDurationMs: 1000,
  maxLeaseDurationMs: 300_000,
  maxGrantPhases: 16,
  maxPhaseLength: 64,
  /** The Monitor tool's own ceilings. （Monitor ツール自身の上限値） */
  maxMonitorEvents: 10_000,
  maxMonitorIdleTimeoutMs: 600_000,
  maxMonitorDebounceMs: 600_000,
} as const);

export const MANAGED_EXTENSION_RECORD_KINDS = Object.freeze({
  monitorRun: 'managed-monitor_run',
  monitorOutput: MANAGED_TOOL_RESULT_KINDS.manifest,
} as const);

// 【補足】各状態・理由の列挙値。
// - RUN_STATES: 論理的な run の状態（予約 → 受理 → 実行中/待機中 → 完了/失敗/キャンセル、復旧待ち）
// - EXECUTION_STATES: 物理的な実行の状態（意図記録 → ディスパッチ開始 → 実行中（接続済み） →
//   完了 / 未開始が証明済み / 結果不明 / 破損）
// - DELIVERY_STATES: 結果配信の状態（channel 向けは送信系、session 向けは受理系の状態を使う）
// - RECOVERY_REASONS: 復旧が必要な理由、QUOTA_REASONS: クォータ超過による失敗理由
// - STOP_REASONS: Monitor が停止した理由
const RUN_STATES = [
  'reserved',
  'admitted',
  'running',
  'waiting',
  'settled',
  'failed',
  'cancelled',
  'recovery_blocked',
] as const;
const EXECUTION_STATES = [
  'intent',
  'dispatch_started',
  'running_attached',
  'settled',
  'not_started_proven',
  'outcome_unknown',
  'corrupt',
] as const;
const DELIVERY_STATES = [
  'planned',
  'sending',
  'partial',
  'delivered',
  'accepting',
  'accepted',
  'consumed',
  'unknown',
  'rejected',
  'cancelled',
] as const;
const DELIVERY_TARGETS = ['channel', 'session'] as const;
const RECOVERY_REASONS = [
  'outcome_unknown',
  'execution_corrupt',
  'runtime_lost',
  'dispatch_unknown',
  'handler_unavailable',
] as const;
const QUOTA_REASONS = [
  'count_limit',
  'rate_limit',
  'depth_limit',
  'byte_limit',
  'budget_exhausted',
  'duration_limit',
] as const;
const STOP_REASONS = [
  'exited',
  'max_events',
  'idle_timeout',
  'start_failed',
  'watch_failed',
  'quota_exceeded',
  'stop_requested',
] as const;

export type ExtensionStateLine = 'run' | 'execution' | 'delivery';
export type ExtensionRunState = (typeof RUN_STATES)[number];
export type ExtensionExecutionState = (typeof EXECUTION_STATES)[number];
export type ExtensionDeliveryState = (typeof DELIVERY_STATES)[number];
export type ExtensionDeliveryTarget = (typeof DELIVERY_TARGETS)[number];
export type ExtensionRecoveryReason = (typeof RECOVERY_REASONS)[number];
export type ExtensionQuotaReason = (typeof QUOTA_REASONS)[number];
export type ExtensionReason = ExtensionRecoveryReason | ExtensionQuotaReason;
export type MonitorStopReason = (typeof STOP_REASONS)[number];

// 【補足】状態遷移表の型: 各状態 → 1 ステップで遷移可能な状態の配列。
// `State extends string` はジェネリクスの型制約（Java の `<S extends ...>` と同様）。
type Transitions<State extends string> = Readonly<
  Record<State, readonly State[]>
>;

interface StateLine<State extends string> {
  readonly states: readonly State[];
  readonly transitions: Transitions<State>;
}

// 【補足】状態一覧と遷移表から、深く凍結（freeze）した状態ラインを作るヘルパー。
function line<State extends string>(
  states: readonly State[],
  transitions: Record<State, readonly State[]>,
): StateLine<State> {
  const frozen = {} as Record<State, readonly State[]>;
  for (const state of states) {
    frozen[state] = Object.freeze([...transitions[state]]);
  }
  return Object.freeze({
    states: Object.freeze([...states]),
    transitions: Object.freeze(frozen),
  });
}

/**
 * The three state lines and the single steps each allows. A logical run,
 * its physical execution and the delivery of its result are separate facts:
 * none of them may stand in for another.
 *
 * 日本語
 * 3 本の状態ラインと、それぞれが許す 1 ステップの遷移。論理的な run、その物理的な実行、
 * そして結果の配信は別々の事実であり、どれかが他のどれかの代わりになることはない。
 *
 * 【補足】空配列 `[]` の状態は終端（それ以上遷移できない）。例えば execution の outcome_unknown は
 * 後から running_attached（再接続）や settled 等に解決され得るが、settled / not_started_proven / corrupt は終端。
 */
export const MANAGED_EXTENSION_STATE_LINES = Object.freeze({
  run: line(RUN_STATES, {
    reserved: ['admitted', 'failed', 'cancelled'],
    admitted: ['running', 'waiting', 'failed', 'cancelled', 'recovery_blocked'],
    running: ['waiting', 'settled', 'failed', 'cancelled', 'recovery_blocked'],
    waiting: ['running', 'settled', 'failed', 'cancelled', 'recovery_blocked'],
    settled: [],
    failed: [],
    cancelled: [],
    recovery_blocked: ['running', 'waiting', 'settled', 'failed', 'cancelled'],
  }),
  execution: line(EXECUTION_STATES, {
    intent: [
      'dispatch_started',
      'not_started_proven',
      'outcome_unknown',
      'corrupt',
    ],
    dispatch_started: [
      'running_attached',
      'settled',
      'not_started_proven',
      'outcome_unknown',
      'corrupt',
    ],
    running_attached: ['settled', 'outcome_unknown', 'corrupt'],
    settled: [],
    not_started_proven: [],
    outcome_unknown: [
      'running_attached',
      'settled',
      'not_started_proven',
      'corrupt',
    ],
    corrupt: [],
  }),
  delivery: line(DELIVERY_STATES, {
    planned: ['sending', 'accepting', 'cancelled'],
    sending: ['delivered', 'partial', 'unknown', 'rejected'],
    partial: ['sending', 'unknown'],
    delivered: [],
    accepting: ['accepted', 'unknown', 'rejected'],
    accepted: ['consumed'],
    consumed: [],
    unknown: ['delivered', 'partial', 'accepted', 'rejected'],
    rejected: [],
    cancelled: [],
  }),
});

/** The delivery states each target can reach. （配信先ごとに到達し得る配信状態） */
export const MANAGED_EXTENSION_DELIVERY_TARGETS = Object.freeze({
  channel: Object.freeze([
    'planned',
    'sending',
    'partial',
    'delivered',
    'unknown',
    'rejected',
    'cancelled',
  ] as const),
  session: Object.freeze([
    'planned',
    'accepting',
    'accepted',
    'consumed',
    'unknown',
    'rejected',
    'cancelled',
  ] as const),
});

export const MANAGED_EXTENSION_REASONS = Object.freeze({
  recovery: Object.freeze([...RECOVERY_REASONS]),
  quota: Object.freeze([...QUOTA_REASONS]),
});

/** Why a Monitor ended, by the state its run ended in. （Monitor が終了した理由を、run の終了状態ごとに定めたもの） */
export const MANAGED_EXTENSION_MONITOR_STOP_REASONS = Object.freeze({
  settled: Object.freeze(['exited', 'max_events', 'idle_timeout'] as const),
  failed: Object.freeze([
    'start_failed',
    'watch_failed',
    'quota_exceeded',
  ] as const),
  cancelled: Object.freeze(['stop_requested'] as const),
});

// 【補足】操作許可（operation grant）。Session Authority がランタイムに対して「このセッションの
// この操作（operationId / revision）を、このワークスペース世代で、指定フェーズに限り、期限まで
// 実行してよい」と与えるリース付きの権限。ランタイム側の操作ごとのゲート
// （managed-operation-grant-gate.ts）が検証し、古い許可での実行を防ぐ。
export interface OperationGrant {
  readonly sessionKey: ManagedSessionKey;
  readonly operationId: string;
  readonly domain: ManagedSessionDomain;
  readonly operationRevision: number;
  readonly ownerId: string;
  /** Decimal text, so a 64-bit value never passes through Number. （10 進文字列。64 ビット値が Number（倍精度浮動小数点）を経由して精度を失わないようにするため） */
  readonly workspaceGeneration: string;
  readonly resourceScope: {
    /** The committed domain record that holds the operation's plan. （操作の計画を保持するコミット済みドメインレコード） */
    readonly recordRef: ManagedSessionDurableRef;
    /** The phases of that plan the grant admits. （その計画のうち、この許可が認めるフェーズ） */
    readonly phases: readonly string[];
  };
  readonly leaseDurationMs: number;
  readonly expiresAt: number;
}

// 【補足】run が従う定義（例: エージェント定義やワークフロー定義）の固定参照。
export interface DefinitionPin {
  readonly definitionId: string;
  readonly definitionRevision: number;
  readonly definitionDigest: string;
}

// 【補足】すべての Stage H レコードに埋め込まれる run ブロック。
// - state / reason: 論理的な run の状態と、その理由（復旧理由・クォータ理由。無ければ null）
// - definition: 固定された定義（ディスパッチ時までに設定）
// - executionCallId / effectId: 物理的な実行の識別子（どちらか一方のみ）
// - dispatchId / deliveryId: ディスパッチと channel 配信の識別子
// - execution: 物理的な実行の状態、runtime: 実行を担うランタイムの束縛（ID と世代）
// - delivery: 結果配信の宛先と状態
export interface ExtensionRun {
  readonly state: ExtensionRunState;
  readonly reason: ExtensionReason | null;
  readonly definition: DefinitionPin | null;
  readonly executionCallId: string | null;
  readonly effectId: string | null;
  readonly dispatchId: string | null;
  readonly deliveryId: string | null;
  readonly execution: ExtensionExecutionState | null;
  readonly runtime: {
    readonly runtimeBindingId: string;
    /** Decimal text, so a 64-bit value never passes through Number. （10 進文字列。64 ビット値が Number を経由して精度を失わないようにするため） */
    readonly generation: string;
  } | null;
  readonly delivery: {
    readonly target: ExtensionDeliveryTarget;
    readonly state: ExtensionDeliveryState;
  } | null;
}

/** The body of a `managed-monitor_run` domain record. （`managed-monitor_run` ドメインレコードの本体） */
// 【補足】Monitor（コマンドの出力を監視し、イベントとしてモデルに通知するツール）の 1 回の実行。
// - maxEvents / idleTimeoutMs / debounceMs: 監視のポリシー（全リビジョンで不変）
// - startReceiptRef: 監視が実際に開始したことの受領証（開始前は null）
// - observationSequence / lastObservationRef: 観測の通し番号と最後の観測への参照
// - notifiedThrough: どの観測番号までモデルに通知済みか（通知の水位線 watermark）
// - stopReason / outputRef: 終了理由（終端状態のときだけ設定）と出力マニフェストへの参照
export interface MonitorRun {
  readonly monitorId: string;
  readonly ownerScopeId: string;
  /** The start call's `argsRef`, which holds the command and its directory. （開始呼び出しの `argsRef`。コマンドとその作業ディレクトリを保持する） */
  readonly commandRef: ManagedSessionDurableRef;
  readonly maxEvents: number;
  readonly idleTimeoutMs: number;
  readonly debounceMs: number;
  readonly startReceiptRef: ManagedSessionDurableRef | null;
  readonly observationSequence: number;
  readonly lastObservationRef: ManagedSessionDurableRef | null;
  readonly notifiedThrough: number;
  readonly stopReason: MonitorStopReason | null;
  readonly outputRef: ManagedSessionDurableRef | null;
  readonly run: ExtensionRun;
}

const LIMITS = MANAGED_EXTENSION_RECORD_LIMITS;
const LINES = MANAGED_EXTENSION_STATE_LINES;
// 【補足】世代番号は 1〜2^63-1（Java の long の最大値）の 10 進文字列。`2n` の `n` は BigInt リテラル
// （任意精度整数。Java の BigInteger に相当）で、Number の 2^53 を超える値も正確に比較できる。
const GENERATION_PATTERN = /^[1-9][0-9]{0,18}$/;
const MAX_GENERATION = 2n ** 63n - 1n;
const PHASE_PATTERN = new RegExp(
  `^[a-z][a-z0-9_]{0,${LIMITS.maxPhaseLength - 1}}$`,
);
const TERMINAL_RUN_STATES: readonly ExtensionRunState[] = [
  'settled',
  'failed',
  'cancelled',
];
/** Physical states that prove nothing is still running. （もう何も実行されていないことを証明する物理状態） */
const PROVEN_EXECUTION_STATES: readonly ExtensionExecutionState[] = [
  'settled',
  'not_started_proven',
];
// 【補足】監視がまだ開始していない（開始受領証を持てない）実行状態。
const UNSTARTED_EXECUTION_STATES: ReadonlyArray<ExtensionExecutionState | null> =
  [null, 'intent', 'dispatch_started', 'not_started_proven'];

// 【補足】各オブジェクトが持つべきキーの完全な一覧（closed() で過不足を検査する）。
const GRANT_KEYS = [
  'domain',
  'expiresAt',
  'leaseDurationMs',
  'operationId',
  'operationRevision',
  'ownerId',
  'resourceScope',
  'sessionKey',
  'workspaceGeneration',
] as const;
const SCOPE_KEYS = ['phases', 'recordRef'] as const;
const PIN_KEYS = [
  'definitionDigest',
  'definitionId',
  'definitionRevision',
] as const;
const RUN_KEYS = [
  'definition',
  'delivery',
  'deliveryId',
  'dispatchId',
  'effectId',
  'execution',
  'executionCallId',
  'reason',
  'runtime',
  'state',
] as const;
const RUNTIME_KEYS = ['generation', 'runtimeBindingId'] as const;
const DELIVERY_KEYS = ['state', 'target'] as const;
const MONITOR_KEYS = [
  'commandRef',
  'debounceMs',
  'idleTimeoutMs',
  'lastObservationRef',
  'maxEvents',
  'monitorId',
  'notifiedThrough',
  'observationSequence',
  'outputRef',
  'ownerScopeId',
  'run',
  'startReceiptRef',
  'stopReason',
] as const;
/** The fields that no revision of a monitor may change. （Monitor のどのリビジョンでも変更してはならないフィールド） */
const MONITOR_FIXED_KEYS = [
  'monitorId',
  'ownerScopeId',
  'commandRef',
  'maxEvents',
  'idleTimeoutMs',
  'debounceMs',
] as const;

function fail(message: string): never {
  throw new ManagedSessionRecordError(message);
}

/**
 * Copies an object's fields when its own keys are exactly `keys`, so every
 * later check and use reads one snapshot.
 *
 * 日本語
 * オブジェクト自身のキーがちょうど `keys` と一致する場合にだけ、そのフィールドをコピーする。
 * これにより後続のすべての検査と利用が 1 つのスナップショットを読むことになる。
 *
 * 【補足】スナップショットを取るのは、getter 等で読むたびに値が変わるオブジェクトによる
 * 「検査時と使用時で値が違う（TOCTOU）」問題を避けるため【推測】。
 */
function closed<Key extends string>(
  value: unknown,
  keys: readonly Key[],
  label: string,
): Record<Key, unknown> {
  if (typeof value !== 'object' || value === null) {
    fail(`${label} must be a JSON object.`);
  }
  // An array fails here too, since its prototype is Array.prototype.
  // 配列もここで弾かれる（プロトタイプが Array.prototype のため）。
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    fail(`${label} must be a plain JSON object.`);
  }
  const present = Object.keys(value);
  if (
    present.length !== keys.length ||
    present.some((key) => !keys.includes(key as Key))
  ) {
    fail(`${label} must have exactly the keys ${keys.join(', ')}.`);
  }
  const snapshot = {} as Record<Key, unknown>;
  for (const key of keys) {
    snapshot[key] = (value as Record<Key, unknown>)[key];
  }
  return snapshot;
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    fail(`${label} must be one of: ${allowed.join(', ')}.`);
  }
  return value as T;
}

function id(value: unknown, label: string): string {
  return assertManagedSessionStableId(value as ManagedSessionJsonValue, label);
}

// 【補足】非負の安全な整数で、min〜max（max 省略時は上限なし）の範囲にあることを要求する。
function count(value: unknown, label: string, min = 0, max?: number): number {
  const number = assertManagedSessionSequence(
    value as ManagedSessionJsonValue,
    label,
  );
  if (number < min || (max !== undefined && number > max)) {
    // Pair to the Java store's identical refusal, so a cross-language
    // failure reads alike wherever the boundary caught it.
    // Java 側ストアの同一の拒否メッセージと対にしている。言語をまたぐ失敗が、どちらの境界で
    // 検出されても同じように読めるようにするため。
    fail(
      max !== undefined
        ? `${label} must be an integer from ${min} to ${max}.`
        : `${label} must be an integer from ${min} or more.`,
    );
  }
  return number;
}

function generation(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    !GENERATION_PATTERN.test(value) ||
    BigInt(value) > MAX_GENERATION
  ) {
    fail(`${label} must be canonical decimal text from 1 to 2^63-1.`);
  }
  return value;
}

function ref(value: unknown, label: string): ManagedSessionDurableRef {
  return Object.freeze(
    assertManagedSessionDurableRef(value as ManagedSessionJsonValue, label),
  );
}

// 【補足】null ならそのまま null、それ以外は parse に委ねる（null 許容フィールド用）。
function nullable<T>(value: unknown, parse: (value: unknown) => T): T | null {
  return value === null ? null : parse(value);
}

// 【補足】パースを試み、検証エラー（ManagedSessionRecordError）なら undefined を返す。
// 想定外の例外は再スローする。is*Successor 系の真偽判定で使う。
function attempt<T>(parse: () => T): T | undefined {
  try {
    return parse();
  } catch (error) {
    if (error instanceof ManagedSessionRecordError) return undefined;
    throw error;
  }
}

// 【補足】JSON 文字列化して比較する簡易な深い等価判定。パーサーがキー順を固定した
// スナップショットを返すため、キー順の違いによる誤判定は起きにくい。
function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** The run states after which no observation, output or run change may land. （これ以降は観測・出力・run の変更が一切反映されない run 状態（終端状態）か） */
export function isTerminalRunState(state: ExtensionRunState): boolean {
  return TERMINAL_RUN_STATES.includes(state);
}

function isTerminal(state: ExtensionRunState): boolean {
  return isTerminalRunState(state);
}

function isRecoveryReason(
  reason: ExtensionReason | null,
): reason is ExtensionRecoveryReason {
  return (RECOVERY_REASONS as readonly string[]).includes(reason ?? '');
}

function isQuotaReason(
  reason: ExtensionReason | null,
): reason is ExtensionQuotaReason {
  return (QUOTA_REASONS as readonly string[]).includes(reason ?? '');
}

// 【補足】Object.hasOwn で自身のプロパティかを確認してから参照する。'__proto__' や 'toString' のような
// プロトタイプ由来の名前が渡されても誤って遷移表と解釈しないための防御。
function transitionsOf(
  stateLine: ExtensionStateLine,
): Transitions<string> | undefined {
  return Object.hasOwn(LINES, stateLine)
    ? (LINES[stateLine].transitions as Transitions<string>)
    : undefined;
}

/** Whether one step of `stateLine` may go from `from` to `to`. （状態ライン `stateLine` で `from` から `to` への 1 ステップの遷移が許されるか） */
export function isExtensionTransitionAllowed(
  stateLine: ExtensionStateLine,
  from: string,
  to: string,
): boolean {
  const transitions = transitionsOf(stateLine);
  return (
    transitions !== undefined &&
    Object.hasOwn(transitions, from) &&
    transitions[from].includes(to)
  );
}

/**
 * A revision moves a state line by one allowed step at most, so every step,
 * and the evidence it rests on, is committed before the next one acts.
 *
 * 日本語
 * 1 回のリビジョンで状態ラインが進めるのは、許可された 1 ステップまで（または据え置き）。
 * これにより各ステップと、それが依拠する証拠が、次のステップが動く前に必ずコミットされる。
 */
function advances(
  stateLine: ExtensionStateLine,
  from: string,
  to: string,
): boolean {
  return from === to || isExtensionTransitionAllowed(stateLine, from, to);
}

// 【補足】操作許可の厳密な検証。recordRef の種類が `managed-<domain>` v1 であること、
// フェーズが 1〜16 個で重複なし・形式 PHASE_PATTERN、リース期間が 1 秒〜5 分であることなどを確認する。
// 呼び出し元: managed-operation-grant-gate.ts、packages/cli/src/serve/managed-*-runtime.ts など。
export function parseOperationGrant(value: unknown): OperationGrant {
  const grant = closed(value, GRANT_KEYS, 'grant');
  const domain = oneOf(grant.domain, MANAGED_SESSION_DOMAINS, 'grant.domain');
  const scope = closed(grant.resourceScope, SCOPE_KEYS, 'grant.resourceScope');
  const recordRef = ref(scope.recordRef, 'grant.resourceScope.recordRef');
  // The same pairing `domain.committed` requires of its recordRef.
  // `domain.committed` イベントが recordRef に要求するのと同じ対応関係（domain と種類の一致）。
  if (recordRef.kind !== `managed-${domain}` || recordRef.schemaVersion !== 1) {
    fail(
      `grant.resourceScope.recordRef must reference managed-${domain} version 1.`,
    );
  }
  if (
    !Array.isArray(scope.phases) ||
    scope.phases.length === 0 ||
    scope.phases.length > LIMITS.maxGrantPhases
  ) {
    fail(
      `grant.resourceScope.phases must list 1 to ${LIMITS.maxGrantPhases} phases.`,
    );
  }
  // Array.from visits holes too, so a sparse array fails on its first hole.
  // Array.from は穴（未定義の要素）も訪れるため、疎な配列は最初の穴で失敗する。
  // （【補足】map / forEach は穴を飛ばしてしまうので、あえて Array.from を使っている）
  const phases = Array.from(scope.phases as unknown[], (phase, index) => {
    if (typeof phase !== 'string' || !PHASE_PATTERN.test(phase)) {
      fail(
        `grant.resourceScope.phases[${index}] must match ${PHASE_PATTERN.source}.`,
      );
    }
    return phase;
  });
  if (new Set(phases).size !== phases.length) {
    fail('grant.resourceScope.phases must not repeat a phase.');
  }
  return Object.freeze({
    sessionKey: Object.freeze(
      assertManagedSessionKey(
        grant.sessionKey as ManagedSessionJsonValue,
        'grant.sessionKey',
      ),
    ),
    operationId: id(grant.operationId, 'grant.operationId'),
    domain,
    operationRevision: count(
      grant.operationRevision,
      'grant.operationRevision',
      1,
    ),
    ownerId: id(grant.ownerId, 'grant.ownerId'),
    workspaceGeneration: generation(
      grant.workspaceGeneration,
      'grant.workspaceGeneration',
    ),
    resourceScope: Object.freeze({
      recordRef,
      phases: Object.freeze(phases),
    }),
    leaseDurationMs: count(
      grant.leaseDurationMs,
      'grant.leaseDurationMs',
      LIMITS.minLeaseDurationMs,
      LIMITS.maxLeaseDurationMs,
    ),
    expiresAt: assertManagedSessionTime(
      grant.expiresAt as ManagedSessionJsonValue,
      'grant.expiresAt',
    ),
  });
}

/**
 * Whether `next` may replace `previous` at a Runtime's per-operation gate: a
 * renewal of the same revision that only extends the lease, or a later
 * revision of the same operation that does not go back to an older
 * Workspace generation. An earlier revision is stale.
 *
 * 日本語
 * ランタイムの操作ごとのゲートで、`next` が `previous` を置き換えてよいか: 同じリビジョンで
 * リースを延長するだけの更新か、同じ操作のより新しいリビジョンで、より古いワークスペース世代に
 * 戻らないもの。より古いリビジョンは陳腐化（stale）している。
 *
 * 【補足】同一リビジョンの場合、expiresAt 以外のフィールドがすべて一致し、かつ期限が延びていることを
 * 確認する（expiresAt を 0 に揃えて sameJson で比較）。世代の比較は BigInt で行う。
 */
export function isOperationGrantSuccessor(
  previous: unknown,
  next: unknown,
): boolean {
  const before = attempt(() => parseOperationGrant(previous));
  const after = attempt(() => parseOperationGrant(next));
  if (
    !before ||
    !after ||
    !managedSessionKeysEqual(before.sessionKey, after.sessionKey) ||
    before.operationId !== after.operationId ||
    before.domain !== after.domain
  ) {
    return false;
  }
  if (after.operationRevision === before.operationRevision) {
    return (
      after.expiresAt > before.expiresAt &&
      sameJson({ ...before, expiresAt: 0 }, { ...after, expiresAt: 0 })
    );
  }
  return (
    after.operationRevision > before.operationRevision &&
    BigInt(after.workspaceGeneration) >= BigInt(before.workspaceGeneration)
  );
}

export function parseDefinitionPin(
  value: unknown,
  label = 'definition',
): DefinitionPin {
  const pin = closed(value, PIN_KEYS, label);
  return Object.freeze({
    definitionId: id(pin.definitionId, `${label}.definitionId`),
    definitionRevision: count(
      pin.definitionRevision,
      `${label}.definitionRevision`,
      1,
    ),
    definitionDigest: assertManagedSessionDigest(
      pin.definitionDigest as ManagedSessionJsonValue,
      `${label}.definitionDigest`,
    ),
  });
}

/** Whether two pins agree: a definition revision never names two digests. （2 つのピンが矛盾しないか: 同じ定義リビジョンが 2 つの異なるダイジェストを指すことはない） */
// 【補足】ID かリビジョンが異なれば別物なので矛盾なし（true）。同じ ID・リビジョンならダイジェストの一致が必要。
export function isDefinitionPinConsistent(
  first: unknown,
  second: unknown,
): boolean {
  const a = attempt(() => parseDefinitionPin(first));
  const b = attempt(() => parseDefinitionPin(second));
  return (
    a !== undefined &&
    b !== undefined &&
    (a.definitionId !== b.definitionId ||
      a.definitionRevision !== b.definitionRevision ||
      a.definitionDigest === b.definitionDigest)
  );
}

function parseReason(value: unknown, label: string): ExtensionReason | null {
  return nullable(value, (reason) =>
    oneOf(reason, [...RECOVERY_REASONS, ...QUOTA_REASONS], label),
  );
}

// 【補足】run 状態と理由（reason）の組み合わせ規則:
// - recovery_blocked: 復旧理由が必須
// - running / waiting: 理由なし、または復旧理由（劣化して継続）
// - failed: 理由なし、またはクォータ理由
// - それ以外: 理由なし
// さらに、理由ごとに execution / runtime / dispatchId との整合（例: execution_corrupt ⇔ execution が corrupt）を確認する。
function assertReason(
  label: string,
  run: Pick<
    ExtensionRun,
    'state' | 'reason' | 'execution' | 'runtime' | 'dispatchId'
  >,
): void {
  const { state, reason } = run;
  const allowed =
    state === 'recovery_blocked'
      ? isRecoveryReason(reason)
      : state === 'running' || state === 'waiting'
        ? reason === null || isRecoveryReason(reason)
        : state === 'failed'
          ? reason === null || isQuotaReason(reason)
          : reason === null;
  if (!allowed) fail(`${label}.reason does not fit the ${state} state.`);
  if (reason === 'outcome_unknown' && run.execution !== 'outcome_unknown') {
    fail(`${label}.reason outcome_unknown needs an unknown execution.`);
  }
  if ((reason === 'execution_corrupt') !== (run.execution === 'corrupt')) {
    fail(`${label}.reason is execution_corrupt exactly when it is corrupt.`);
  }
  if (reason === 'runtime_lost' && run.runtime === null) {
    fail(`${label}.reason runtime_lost needs the Runtime binding it lost.`);
  }
  if (
    reason === 'runtime_lost' &&
    state === 'recovery_blocked' &&
    run.execution === 'running_attached'
  ) {
    fail(`${label} cannot be blocked on a lost Runtime while attached.`);
  }
  if (reason === 'dispatch_unknown' && run.dispatchId === null) {
    fail(`${label}.reason dispatch_unknown needs a dispatchId.`);
  }
}

/**
 * Parses the run block every Stage H record embeds: the three state lines,
 * the reason, the pinned definition, the stable identities and the Runtime
 * binding, together with the rules that tie them to each other.
 *
 * 日本語
 * すべての Stage H レコードが埋め込む run ブロックをパースする: 3 本の状態ライン、理由、
 * 固定された定義、安定した識別子、ランタイムの束縛、そしてそれらを互いに結び付ける規則を検査する。
 *
 * 【補足】主な整合規則:
 * - 物理的な識別子（executionCallId / effectId）は高々 1 つ。execution があるならどちらかが必須
 * - runtime があるなら execution も必須、deliveryId は channel 配信のときだけ設定
 * - reserved の間は何もディスパッチされていない
 * - 結果不明 / 破損の実行は原則 recovery_blocked でしか存在できない（failed + outcome_unknown は例外）
 * - 終端状態は「終了が証明された」実行を要する。未開始が証明された実行は settled / running にできない
 * - session 宛ての配信は run の終了前に引き渡せない
 */
export function parseExtensionRun(value: unknown, label = 'run'): ExtensionRun {
  const run = closed(value, RUN_KEYS, label);
  const optionalId = (field: (typeof RUN_KEYS)[number]) =>
    nullable(run[field], (each) => id(each, `${label}.${field}`));
  const parsed: ExtensionRun = {
    state: oneOf(run.state, RUN_STATES, `${label}.state`),
    reason: parseReason(run.reason, `${label}.reason`),
    definition: nullable(run.definition, (pin) =>
      parseDefinitionPin(pin, `${label}.definition`),
    ),
    executionCallId: optionalId('executionCallId'),
    effectId: optionalId('effectId'),
    dispatchId: optionalId('dispatchId'),
    deliveryId: optionalId('deliveryId'),
    execution: nullable(run.execution, (state) =>
      oneOf(state, EXECUTION_STATES, `${label}.execution`),
    ),
    runtime: nullable(run.runtime, (runtime) => {
      const binding = closed(runtime, RUNTIME_KEYS, `${label}.runtime`);
      return Object.freeze({
        runtimeBindingId: id(
          binding.runtimeBindingId,
          `${label}.runtime.runtimeBindingId`,
        ),
        generation: generation(
          binding.generation,
          `${label}.runtime.generation`,
        ),
      });
    }),
    delivery: nullable(run.delivery, (delivery) => {
      const entry = closed(delivery, DELIVERY_KEYS, `${label}.delivery`);
      const target = oneOf(
        entry.target,
        DELIVERY_TARGETS,
        `${label}.delivery.target`,
      );
      return Object.freeze({
        target,
        state: oneOf(
          entry.state,
          MANAGED_EXTENSION_DELIVERY_TARGETS[target],
          `${label}.delivery.state`,
        ),
      });
    }),
  };
  const { state, execution, delivery } = parsed;

  if (parsed.executionCallId !== null && parsed.effectId !== null) {
    fail(`${label} names one physical identity at most.`);
  }
  if (
    execution !== null &&
    parsed.executionCallId === null &&
    parsed.effectId === null
  ) {
    fail(`${label}.execution needs an executionCallId or an effectId.`);
  }
  if (parsed.runtime !== null && execution === null) {
    fail(`${label}.runtime needs an execution.`);
  }
  if ((parsed.deliveryId !== null) !== (delivery?.target === 'channel')) {
    fail(`${label}.deliveryId is set exactly for a channel delivery.`);
  }
  if (state === 'reserved' && (execution !== null || delivery !== null)) {
    fail(`${label} has nothing dispatched while reserved.`);
  }
  // An execution that nobody can prove never passes for a settled one.
  // The one failure that needs no proof: the run stopped inside its turn,
  // so `failed` names the turn, `outcome_unknown` names what could not be
  // known, and the pair stays visible instead of guessed (F3).
  // 誰も証明できない実行が、完了済みの実行として扱われることは決してない。
  // 証明を必要としない唯一の失敗: run がそのターン内で停止した場合で、`failed` はそのターンを、
  // `outcome_unknown` は知り得なかったことを表し、この組は推測で埋めずに見える形で残す（F3）。
  if (
    (execution === 'outcome_unknown' || execution === 'corrupt') &&
    state !== 'recovery_blocked' &&
    !(execution === 'outcome_unknown' && state === 'failed')
  ) {
    fail(
      `${label}.state must be recovery_blocked while execution is ${execution}.`,
    );
  }
  if (
    isTerminal(state) &&
    execution !== null &&
    !PROVEN_EXECUTION_STATES.includes(execution) &&
    !(state === 'failed' && execution === 'outcome_unknown')
  ) {
    fail(`${label}.state ${state} needs an execution proven to have ended.`);
  }
  if (state === 'settled' && execution === 'not_started_proven') {
    fail(`${label} cannot settle an execution that never started.`);
  }
  // Nor go on: the execution line has ended, so the run could only fail or
  // be cancelled, and its task would show a run that is not happening.
  // 継続（running / waiting）することもできない: 実行ラインは終わっているので run は失敗か
  // キャンセルしかあり得ず、継続を許すとタスクが実際には起きていない run を表示してしまう。
  if (
    (state === 'running' || state === 'waiting') &&
    execution === 'not_started_proven'
  ) {
    fail(`${label} cannot run on an execution that never started.`);
  }
  if (
    delivery?.target === 'session' &&
    delivery.state !== 'planned' &&
    delivery.state !== 'cancelled' &&
    !isTerminal(state)
  ) {
    fail(`${label}.delivery cannot hand over a result before the run ends.`);
  }
  assertReason(label, parsed);
  return Object.freeze(parsed);
}

// 【補足】「一度設定したら変えない」フィールドの検査: 以前が null なら何でも可、そうでなければ同値のみ可。
function setOnce(before: unknown, after: unknown): boolean {
  return before === null || sameJson(before, after);
}

/**
 * Whether `next` may follow `previous` as the next revision of one run: each
 * state line stays or takes one allowed step, an execution starts at
 * `intent` and a delivery at `planned`, identities and the pinned definition
 * never change once set, the pin and the Runtime binding are recorded by the
 * dispatch, the binding changes only when an unknown execution is attached
 * again under a later generation, and a run that ended changes only its
 * delivery, with the delivery ID a first Channel delivery brings.
 *
 * 日本語
 * `next` が 1 つの run の次のリビジョンとして `previous` の後に続いてよいか: 各状態ラインは
 * 据え置きか許可された 1 ステップだけ進む。実行は `intent` から、配信は `planned` から始まる。
 * 識別子と固定された定義は一度設定されたら変わらない。ピンとランタイム束縛はディスパッチ時までに
 * 記録される。束縛が変わるのは、結果不明の実行がより新しい世代で再接続された場合だけ。そして
 * 終了した run が変更できるのは配信だけ（最初の Channel 配信がもたらす配信 ID を含む）。
 *
 * 【補足】Authority がレコードの新しいリビジョンを受け付ける前の検査として、各ドメインの
 * is*Successor（例 isMonitorRunSuccessor）から呼ばれる。
 */
export function isExtensionRunSuccessor(
  previous: unknown,
  next: unknown,
): boolean {
  const before = attempt(() => parseExtensionRun(previous));
  const after = attempt(() => parseExtensionRun(next));
  if (!before || !after || !advances('run', before.state, after.state)) {
    return false;
  }
  if (
    isTerminal(before.state) &&
    !sameJson(
      { ...before, delivery: null, deliveryId: null },
      { ...after, delivery: null, deliveryId: null },
    )
  ) {
    return false;
  }
  if (
    !setOnce(before.definition, after.definition) ||
    !setOnce(before.executionCallId, after.executionCallId) ||
    !setOnce(before.effectId, after.effectId) ||
    !setOnce(before.dispatchId, after.dispatchId) ||
    !setOnce(before.deliveryId, after.deliveryId)
  ) {
    return false;
  }
  // A run is pinned to its definition and bound to its Runtime by the time
  // it dispatches, never later.
  // run はディスパッチする時点までに定義に固定され、ランタイムに束縛される。それより後になることはない。
  const dispatched = before.execution !== null && before.execution !== 'intent';
  if (dispatched && before.definition === null && after.definition !== null) {
    return false;
  }
  if (
    before.execution === null
      ? after.execution !== null && after.execution !== 'intent'
      : after.execution === null ||
        !advances('execution', before.execution, after.execution)
  ) {
    return false;
  }
  if (
    before.delivery === null
      ? after.delivery !== null && after.delivery.state !== 'planned'
      : after.delivery === null ||
        before.delivery.target !== after.delivery.target ||
        !advances('delivery', before.delivery.state, after.delivery.state)
  ) {
    return false;
  }
  if (before.runtime === null) return after.runtime === null || !dispatched;
  if (sameJson(before.runtime, after.runtime)) return true;
  return (
    after.runtime !== null &&
    before.execution === 'outcome_unknown' &&
    after.execution === 'running_attached' &&
    BigInt(after.runtime.generation) > BigInt(before.runtime.generation)
  );
}

/**
 * Whether `value` may open a run: it starts reserved or admitted, with no
 * execution beyond an intent and no delivery beyond a plan, so the first
 * revision of a record never skips a step the later ones take one at a time.
 *
 * 日本語
 * `value` が run を開始してよいか: reserved か admitted で始まり、実行は intent まで、配信は
 * plan（planned）までに限る。これにより、レコードの最初のリビジョンが、後続のリビジョンが
 * 1 つずつ踏むステップを飛ばすことは決してない。
 */
export function isExtensionRunStart(value: unknown): boolean {
  const run = attempt(() => parseExtensionRun(value));
  return (
    run !== undefined &&
    (run.state === 'reserved' || run.state === 'admitted') &&
    (run.execution === null || run.execution === 'intent') &&
    (run.delivery === null || run.delivery.state === 'planned')
  );
}

/** Parses the body of a `managed-monitor_run` domain record. （`managed-monitor_run` ドメインレコードの本体をパースする） */
// 【補足】フィールド単位の検証の後、監視特有の整合規則を確認する:
// - lastObservationRef は観測が 1 件以上あるときだけ設定
// - 観測がある、または接続中なら startReceiptRef が必須。未開始の実行状態では startReceiptRef は null
// - stopReason は run が終端状態のときだけ設定され、終端状態に合った理由であること
// - settled は「開始して終了した監視」のみ、max_events は観測数 = maxEvents のときのみ、など
export function parseMonitorRun(value: unknown): MonitorRun {
  const monitor = closed(value, MONITOR_KEYS, 'monitorRun');
  const run = parseExtensionRun(monitor.run, 'monitorRun.run');
  // A Monitor is started by one tool call and delivers through its
  // notification watermark, not through a dispatch or a delivery.
  // Monitor は 1 回のツール呼び出しで開始され、ディスパッチや配信ではなく
  // 通知の水位線（notification watermark）を通じて結果を届ける。
  if (
    run.executionCallId === null ||
    run.effectId !== null ||
    run.dispatchId !== null ||
    run.deliveryId !== null ||
    run.delivery !== null ||
    run.definition !== null
  ) {
    fail('monitorRun.run must name its start call and nothing else.');
  }
  const maxEvents = count(
    monitor.maxEvents,
    'monitorRun.maxEvents',
    1,
    LIMITS.maxMonitorEvents,
  );
  const observationSequence = count(
    monitor.observationSequence,
    'monitorRun.observationSequence',
    0,
    maxEvents,
  );
  const parsed: MonitorRun = {
    monitorId: id(monitor.monitorId, 'monitorRun.monitorId'),
    ownerScopeId: id(monitor.ownerScopeId, 'monitorRun.ownerScopeId'),
    commandRef: ref(monitor.commandRef, 'monitorRun.commandRef'),
    maxEvents,
    idleTimeoutMs: count(
      monitor.idleTimeoutMs,
      'monitorRun.idleTimeoutMs',
      1,
      LIMITS.maxMonitorIdleTimeoutMs,
    ),
    debounceMs: count(
      monitor.debounceMs,
      'monitorRun.debounceMs',
      0,
      LIMITS.maxMonitorDebounceMs,
    ),
    startReceiptRef: nullable(monitor.startReceiptRef, (each) =>
      ref(each, 'monitorRun.startReceiptRef'),
    ),
    observationSequence,
    lastObservationRef: nullable(monitor.lastObservationRef, (each) =>
      ref(each, 'monitorRun.lastObservationRef'),
    ),
    notifiedThrough: count(
      monitor.notifiedThrough,
      'monitorRun.notifiedThrough',
      0,
      observationSequence,
    ),
    stopReason: nullable(monitor.stopReason, (reason) =>
      oneOf(reason, STOP_REASONS, 'monitorRun.stopReason'),
    ),
    outputRef: nullable(monitor.outputRef, (each) => {
      const output = ref(each, 'monitorRun.outputRef');
      if (
        output.kind !== MANAGED_EXTENSION_RECORD_KINDS.monitorOutput ||
        output.schemaVersion !== 1
      ) {
        fail(
          `monitorRun.outputRef must reference ${MANAGED_EXTENSION_RECORD_KINDS.monitorOutput} version 1.`,
        );
      }
      return output;
    }),
    run,
  };
  const { execution, state } = run;
  const { startReceiptRef, stopReason } = parsed;

  if ((parsed.lastObservationRef === null) !== (observationSequence === 0)) {
    fail('monitorRun.lastObservationRef is set exactly after an observation.');
  }
  if (
    startReceiptRef === null &&
    (observationSequence > 0 || execution === 'running_attached')
  ) {
    fail('monitorRun.startReceiptRef must be set once the watch started.');
  }
  if (
    startReceiptRef !== null &&
    UNSTARTED_EXECUTION_STATES.includes(execution)
  ) {
    fail('monitorRun.startReceiptRef must be null before the watch starts.');
  }
  if (startReceiptRef !== null && run.runtime === null) {
    fail(
      'monitorRun.startReceiptRef needs the Runtime binding that started it.',
    );
  }
  if ((stopReason === null) === isTerminal(state)) {
    fail('monitorRun.stopReason is set exactly when the run ends.');
  }
  const fitting: readonly MonitorStopReason[] = Object.hasOwn(
    MANAGED_EXTENSION_MONITOR_STOP_REASONS,
    state,
  )
    ? MANAGED_EXTENSION_MONITOR_STOP_REASONS[
        state as keyof typeof MANAGED_EXTENSION_MONITOR_STOP_REASONS
      ]
    : [];
  if (stopReason !== null && !fitting.includes(stopReason)) {
    fail(
      `monitorRun.stopReason ${stopReason} does not fit the ${state} state.`,
    );
  }
  if (
    state === 'settled' &&
    (execution !== 'settled' || startReceiptRef === null)
  ) {
    fail('monitorRun.run settles only with a watch that started and ended.');
  }
  if (stopReason === 'max_events' && observationSequence !== maxEvents) {
    fail('monitorRun.stopReason max_events needs maxEvents observations.');
  }
  if (
    stopReason === 'start_failed' &&
    (startReceiptRef !== null || execution === null)
  ) {
    fail(
      'monitorRun.stopReason start_failed needs a watch that never started.',
    );
  }
  if (stopReason === 'watch_failed' && startReceiptRef === null) {
    fail('monitorRun.stopReason watch_failed needs a watch that started.');
  }
  if ((stopReason === 'quota_exceeded') !== isQuotaReason(run.reason)) {
    fail('monitorRun.stopReason is quota_exceeded exactly for a quota reason.');
  }
  return Object.freeze(parsed);
}

/**
 * Whether `value` may be the first revision of a monitor: its run opens, and
 * it has written no output, which needs a watch. It cannot have observed
 * anything either, since an observation needs a start receipt.
 *
 * 日本語
 * `value` が Monitor の最初のリビジョンになり得るか: run が開始条件を満たし、出力をまだ
 * 書いていない（出力には監視が必要なため）。観測もまだあり得ない（観測には開始受領証が必要なため）。
 */
export function isMonitorRunStart(value: unknown): boolean {
  const monitor = attempt(() => parseMonitorRun(value));
  return (
    monitor !== undefined &&
    isExtensionRunStart(monitor.run) &&
    monitor.outputRef === null
  );
}

/**
 * Whether `next` may follow `previous` as a later revision of one monitor:
 * its definition is fixed, its run moves forward, its observation and
 * notification watermarks never go back, observations grow only while a
 * watch is attached, a new Runtime generation brings a
 * new start receipt and nothing else does, and once it ended only the
 * notification watermark may still advance.
 *
 * 日本語
 * `next` が 1 つの Monitor の後続リビジョンとして `previous` に続いてよいか: 定義（固定フィールド）は
 * 不変、run は前進し、観測と通知の水位線は決して戻らず、観測が増えるのは監視が接続中の間だけ。
 * 新しいランタイム世代は新しい開始受領証をもたらし、それ以外では受領証は変わらない。そして終了後は
 * 通知の水位線だけがまだ進み得る。
 *
 * 【補足】最後の rebuilt 判定: 既存のランタイム束縛が変わった（再構築された）場合、以前に開始受領証が
 * あったなら新しい受領証に変わっている必要がある。束縛が変わっていない場合は受領証は「一度設定したら不変」。
 */
export function isMonitorRunSuccessor(
  previous: unknown,
  next: unknown,
): boolean {
  const before = attempt(() => parseMonitorRun(previous));
  const after = attempt(() => parseMonitorRun(next));
  if (
    !before ||
    !after ||
    MONITOR_FIXED_KEYS.some((key) => !sameJson(before[key], after[key])) ||
    !isExtensionRunSuccessor(before.run, after.run) ||
    after.observationSequence < before.observationSequence ||
    // Only an attached watch observes, so a lost or ended one adds nothing.
    // 観測するのは接続中の監視だけなので、失われた監視や終了した監視は何も追加しない。
    (after.observationSequence > before.observationSequence &&
      before.run.execution !== 'running_attached' &&
      after.run.execution !== 'running_attached') ||
    after.notifiedThrough < before.notifiedThrough ||
    (after.observationSequence === before.observationSequence &&
      !sameJson(before.lastObservationRef, after.lastObservationRef)) ||
    (before.outputRef !== null && after.outputRef === null)
  ) {
    return false;
  }
  if (
    isTerminal(before.run.state) &&
    !sameJson(
      { ...before, notifiedThrough: 0 },
      { ...after, notifiedThrough: 0 },
    )
  ) {
    return false;
  }
  const rebuilt =
    before.run.runtime !== null &&
    !sameJson(before.run.runtime, after.run.runtime);
  return rebuilt
    ? before.startReceiptRef === null ||
        !sameJson(before.startReceiptRef, after.startReceiptRef)
    : setOnce(before.startReceiptRef, after.startReceiptRef);
}
