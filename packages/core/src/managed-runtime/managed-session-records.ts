/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
} from '../utils/managed-session-format.js';
export {
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
} from '../utils/managed-session-format.js';

import { createHash } from 'node:crypto';
import { parseBranchCheckpointPayload } from '../services/branch-points.js';
import type { ChatRecord } from '../services/chatRecordingService.js';

import { stripAnsiAndControl } from '../utils/textUtils.js';
import { validateTranscriptRecord } from '../utils/transcript-records.js';

// 【補足】このファイルの役割: マネージドセッション（managed session。サーバー側で永続管理される
// エージェントセッション）のジャーナルに書かれるレコード形式の「型定義」と「厳密なパーサー/検証器」の中心。
//   - ジャーナルの 3 種のレコード: ヘッダー（header）・イベント（event）・コミットマーカー（commit marker）
//   - イベント種別（MANAGED_SESSION_EVENT_KINDS）、ドメインレコード（tool_stage や schedule など）の名前空間と
//     有効化ゲート（どのドメイン・モード・アダプターを現在受け付けるか）
//   - 各種 ID・durable ref・JSON 値の形・サイズ・深さの検証、イベント内容のダイジェスト計算
// 不正な入力は ManagedSessionRecordError で即座に拒否する（fail closed）。Java 側のストア
// （packages/managed-agent-server）も同じ形式を検証するため、両言語で仕様を一致させる必要がある。
// 主な利用元: managed-session-storage.ts（ジャーナル走査）、managed-session-authority.ts（追記）、
// managed-runtime 配下のほぼすべてのファイル（型の import）。

// 【補足】JSON として表現可能な値の再帰的なユニオン型（Java の Object より厳密に、
// null / boolean / number / string / 配列 / オブジェクトだけを許す）。
export type ManagedSessionJsonValue =
  | null
  | boolean
  | number
  | string
  | ManagedSessionJsonValue[]
  | { [key: string]: ManagedSessionJsonValue };

// 【補足】フォーマットのバージョンと、この実装が読める能力文字列（ヘッダーの minimumReader と比較される）。
export const MANAGED_SESSION_FORMAT_VERSION = 1;
export const MANAGED_SESSION_READER_CAPABILITY = 'managed-session/3';

const MANAGED_SESSION_DOMAIN_RECORD_VERSION = 1;
const MAX_ERROR_VALUE_LENGTH = 4096;

// 【補足】JSONL 各行の subtype。ヘッダー/イベント/コミットマーカーを見分けるために使う。
export const MANAGED_SESSION_HEADER_SUBTYPE = 'managed_session_header_v1';
export const MANAGED_SESSION_EVENT_SUBTYPE = 'managed_session_event_v1';
export const MANAGED_SESSION_COMMIT_SUBTYPE = 'managed_session_commit_v1';

// 【補足】イベント種別の閉じた一覧。`as const` で各要素をリテラル型にし、下の
// `(typeof X)[number]` でユニオン型（'input.accepted' | 'wake.requested' | ...）を導出する。
// 実行時の配列と型定義を 1 か所で管理する TypeScript の定番パターン（Java の enum に近い役割）。
export const MANAGED_SESSION_EVENT_KINDS = [
  'input.accepted',
  'wake.requested',
  'activation.changed',
  'model.attempt',
  'message.committed',
  'tool.intent',
  'action.changed',
  'tool.receipt',
  'tool.measured',
  'checkpoint.committed',
  'context.compacted',
  'cancel.requested',
  'turn.settled',
  'config.bound',
  'lifecycle.changed',
  'domain.committed',
  'message.delta',
  'message.retracted',
  'operation.replayed',
  'hosted.batch.planned',
  'hosted.cleanup',
] as const;

export type ManagedSessionEventKind =
  (typeof MANAGED_SESSION_EVENT_KINDS)[number];

/**
 * Closed v1 domain index. A name being parseable never means the capability is
 * implemented or admitted; enablement is decided per capability.
 *
 * 日本語
 * v1 のドメイン一覧（閉じた索引）。名前がパースできることは、その機能が実装済み・受付可能であることを
 * 意味しない。有効化は機能ごとに判断される。
 * 【補足】ドメインレコードは 'domain.committed' イベントで記録され、resource の kind は 'managed-<domain>'。
 */
export const MANAGED_SESSION_DOMAINS = [
  'config_install',
  'workspace_initialization',
  'skill_activation',
  'mcp_configuration',
  'mcp_operation',
  'hook_registration',
  'hook_execution',
  'tool_stage',
  'resource',
  'publication',
  'workspace_operation',
  'history_rewind',
  'history_copy',
  'history_maintenance',
  'channel_route',
  'channel_delivery',
  'schedule',
  'automation_run',
  'child_run',
  'child_acceptance',
  'memory_job',
  'monitor_run',
  'goal_state',
  'todo_state',
  'plan_mode',
  'team_state',
  'team_task',
  'team_message',
  'team_plan',
  'session_message',
  'session_command',
  'session_metadata',
  'file_history',
  'session_source',
  'hosted_harness_release',
] as const;

export type ManagedSessionDomain = (typeof MANAGED_SESSION_DOMAINS)[number];

/**
 * The domains a caller may actually submit today. The registry above is the
 * closed v1 name space; recognising a name never means the capability is
 * implemented or admitted, so submission is gated separately.
 *
 * 日本語
 * 現時点で呼び出し側が実際に提出できるドメイン。上の登録簿は v1 の閉じた名前空間であり、名前を認識できても
 * 実装済み・受付可能とは限らないので、提出は別途ゲートされる。
 */
export const MANAGED_SESSION_ENABLED_DOMAINS: readonly ManagedSessionDomain[] =
  [
    'tool_stage',
    'config_install',
    'goal_state',
    'todo_state',
    'session_metadata',
    'file_history',
    'session_source',
    'mcp_configuration',
    'mcp_operation',
    'hook_registration',
    'hook_execution',
    'history_maintenance',
    'schedule',
    'automation_run',
    'child_acceptance',
    'channel_route',
    'channel_delivery',
    // H4d-b: produced by send_message and the control plane's relay.
    // H4d-b: send_message とコントロールプレーンの中継によって生成される。
    'session_message',
    // H4e-b1: a lead's team and its task board.
    // H4e-b1: リードのチームとそのタスクボード。
    'team_state',
    'team_task',
    // H4e-b3: produced by member board tools and the control plane's relay.
    // H4e-b3: メンバーのボード用ツールとコントロールプレーンの中継によって生成される。
    'session_command',
    // H3 (#13856): the Monitor runtime, enabled after its physical
    // acceptance pass; the hold semantics land with the gate.
    // H3 (#13856): Monitor ランタイム。実環境での受け入れ確認を通過した後に有効化された。
    // 保持（hold）の意味論はこのゲートと同時に導入される。
    'monitor_run',
  ];

/**
 * The Schedule target modes a Session may actually commit today (H6b).
 * `schedule` and `automation_run` are enabled as domains, but a definition
 * names the mode its runs execute in, and the authority admits a definition
 * revision only for a mode listed here — every revision, not only the
 * first, because the mode is not a fixed key of the chain; runs bind to a
 * committed definition, so they are gated with it. `per_run` joins when
 * the H4 child Session pipeline carries it. The Java store validates both
 * bodies since H6a and deploys before any writer, keeping the server-first
 * order.
 *
 * 日本語
 * 現時点でセッションが実際にコミットできる Schedule のターゲットモード（H6b）。`schedule` と
 * `automation_run` はドメインとして有効だが、定義（definition）が実行モードを指定し、権威側は
 * ここに列挙されたモードの定義リビジョンのみを受け付ける。モードはチェーンの固定キーではないので、
 * 最初のリビジョンだけでなくすべてのリビジョンが対象。run はコミット済みの定義に束縛されるので、
 * 定義と一緒にゲートされる。`per_run` は H4 の子セッションパイプラインが対応した時点で加わる。
 * Java ストアは H6a 以降で両方のボディを検証し、どの書き手よりも先にデプロイされる
 * （サーバー先行の順序を守る）。
 */
export const MANAGED_SESSION_ENABLED_SCHEDULE_SESSION_MODES = Object.freeze([
  'persistent',
] as const);

/**
 * The Schedule mode gate. This stands beside {@link
 * assertManagedSessionDomainEnabled} for the two automation domains:
 * enablement is decided per target mode, and the definition names the mode.
 *
 * 日本語
 * Schedule モードのゲート。2 つの自動化ドメインについて {@link assertManagedSessionDomainEnabled} と
 * 並んで使う。有効化はターゲットモードごとに判断され、定義がそのモードを指定する。
 * 【補足】`as readonly string[]` は、リテラル型タプルに任意の string で includes() するための型キャスト。
 */
export function assertManagedSessionScheduleSessionModeEnabled(
  sessionMode: string,
): void {
  if (
    !(
      MANAGED_SESSION_ENABLED_SCHEDULE_SESSION_MODES as readonly string[]
    ).includes(sessionMode)
  ) {
    throw new ManagedSessionModeGateError(sessionMode);
  }
}

/**
 * The `child_run` body kinds a caller may actually submit today.
 * `child_run` carries three capabilities with independent enablement gates
 * — H3's background Shell, H4's child agent and H4's workflow — so it never
 * joins the plain enabled list as a whole. H4b admitted `child_agent`; the
 * shell kind joined once H3's hold semantics and physical acceptance landed
 * (#13856); the workflow kind joined with its runtime slice (#13803). The
 * kind gate fires on every `child_run` revision commitment, so a kind joins
 * this list only together with the runtime whose verbs commit its later
 * revisions (relay, cascade, funnel). The Java store validates every kind
 * ahead of any writer, keeping the server-first order H1/H2 used.
 *
 * 日本語
 * 現時点で呼び出し側が実際に提出できる `child_run` のボディ種別。`child_run` は独立した有効化ゲートを持つ
 * 3 つの機能（H3 のバックグラウンド Shell、H4 の子エージェント、H4 のワークフロー）を担うため、
 * 丸ごと通常の有効リストに入ることはない。H4b で `child_agent` が受け付けられ、shell は H3 の保持意味論と
 * 実環境受け入れが入った時点（#13856）で、workflow はそのランタイム部分（#13803）と共に加わった。
 * 種別ゲートは `child_run` のすべてのリビジョンのコミットで発火するので、ある種別がこのリストに入るのは、
 * 後続リビジョンをコミットする動詞（relay, cascade, funnel）を持つランタイムと一緒のときだけ。
 * Java ストアはどの書き手よりも先にすべての種別を検証し、H1/H2 と同じサーバー先行の順序を保つ。
 */
export const MANAGED_SESSION_ENABLED_CHILD_RUN_KINDS = Object.freeze([
  'child_agent',
  'shell',
  'workflow',
] as const);

/**
 * The input sources a child run's completion notification carries — the
 * child Session kinds of the gate above. A background `shell` run is not a
 * child Session and never posts an acceptance notification, so it stays
 * off this list. Consumers spread this constant instead of re-listing
 * `'child_agent', 'workflow'` by hand.
 *
 * 日本語
 * 子 run の完了通知が持つ入力ソース（上のゲートのうち子セッションである種別）。バックグラウンドの
 * `shell` run は子セッションではなく受け入れ通知を出さないので、このリストには含まれない。
 * 利用側は `'child_agent', 'workflow'` を手で書き直さず、この定数を展開して使う。
 */
export const CHILD_NOTIFICATION_SOURCES = Object.freeze([
  'child_agent',
  'workflow',
] as const);

/** True when an input's source names one of the child Session kinds. （入力のソースが子セッション種別のいずれかなら true） */
export function isChildNotificationSource(source: unknown): boolean {
  return (
    typeof source === 'string' &&
    (CHILD_NOTIFICATION_SOURCES as readonly string[]).includes(source)
  );
}
// 【補足】child_run の種別ゲート。有効でない種別なら例外を投げる。
export function assertManagedSessionChildRunKindEnabled(kind: string): void {
  if (
    !(MANAGED_SESSION_ENABLED_CHILD_RUN_KINDS as readonly string[]).includes(
      kind,
    )
  ) {
    throw new ManagedSessionRecordError(
      `domain child_run kind ${kind} is registered but not enabled for submission.`,
    );
  }
}

/**
 * Whether a child Session run may continue a completed one (H4d). Both
 * languages validate continuations and the rules they obey; H4d-b's relay
 * revives a continuation with its chain's history, so submission is open.
 *
 * 日本語
 * 子セッションの run が完了済みの run を継続（continuation）してよいか（H4d）。両言語とも継続と
 * それが従う規則を検証し、H4d-b の中継が継続をチェーンの履歴付きで復活させるので、提出は開放されている。
 */
export const MANAGED_SESSION_CHILD_CONTINUATIONS_ENABLED = true;

/**
 * The continuation gate. This stands beside {@link
 * assertManagedSessionChildRunKindEnabled}: a continuation is a `child_run`
 * of an enabled kind, so the kind gate alone would admit it.
 *
 * 日本語
 * 継続のゲート。{@link assertManagedSessionChildRunKindEnabled} と並んで使う。継続は有効な種別の
 * `child_run` なので、種別ゲートだけだと受け付けてしまうため、別に確認する。
 */
export function assertManagedSessionChildContinuationEnabled(): void {
  if (!MANAGED_SESSION_CHILD_CONTINUATIONS_ENABLED) {
    throw new ManagedSessionRecordError(
      'child_run continuations are registered but not enabled for submission.',
    );
  }
}

/**
 * The channel adapters whose routes a Session may actually commit today
 * (H5b/H5c). `channel_route` and `channel_delivery` are enabled as domains,
 * but a route's committed policy names the adapter that produced it, and
 * the authority admits a first route revision only for an adapter listed
 * here; deliveries bind to a committed route, so they are gated with it.
 * The Java store validates both bodies since H5a and deploys before any
 * writer, keeping the server-first order H1/H2 used.
 *
 * 日本語
 * 現時点でセッションがルートをコミットできるチャネルアダプター（H5b/H5c）。`channel_route` と
 * `channel_delivery` はドメインとして有効だが、ルートのコミット済みポリシーがそれを生成したアダプターを
 * 指定し、権威側はここに列挙されたアダプターについてのみ最初のルートリビジョンを受け付ける。配送は
 * コミット済みのルートに束縛されるので、一緒にゲートされる。Java ストアは H5a 以降で両方のボディを検証し、
 * どの書き手よりも先にデプロイされる（H1/H2 と同じサーバー先行の順序）。
 */
export const MANAGED_SESSION_ENABLED_CHANNEL_ADAPTERS = Object.freeze([
  'email',
  'dingtalk',
  'github',
  'wecom',
] as const);

/**
 * The channel adapter gate. This stands beside {@link
 * assertManagedSessionDomainEnabled} for the two channel domains: enablement
 * is decided per adapter, and the route policy names the adapter.
 *
 * 日本語
 * チャネルアダプターのゲート。2 つのチャネルドメインについて {@link assertManagedSessionDomainEnabled} と
 * 並んで使う。有効化はアダプターごとに判断され、ルートポリシーがアダプターを指定する。
 */
export function assertManagedSessionChannelAdapterEnabled(
  adapter: string,
): void {
  if (
    !(MANAGED_SESSION_ENABLED_CHANNEL_ADAPTERS as readonly string[]).includes(
      adapter,
    )
  ) {
    throw new ManagedSessionRecordError(
      `channel adapter ${adapter} is not enabled for submission.`,
    );
  }
}

/**
 * The enabled domains whose records commit through the envelope path
 * (`commitDomainRecord`), so they have no Stage H body. A slice that
 * defines a body for one of them must move that domain's commits to
 * `commitExtensionRecord` in the same change and remove its name from this
 * list; the bodies module refuses to load over a name left here.
 *
 * 日本語
 * 有効なドメインのうち、レコードがエンベロープ経路（`commitDomainRecord`）でコミットされ、
 * Stage H のボディを持たないもの。これらのいずれかにボディを定義する変更は、同じ変更内でそのドメインの
 * コミットを `commitExtensionRecord` に移し、このリストから名前を削除しなければならない。
 * ここに名前が残っていると、ボディ定義モジュールは読み込みを拒否する。
 */
export const MANAGED_SESSION_ENVELOPE_DOMAINS: readonly ManagedSessionDomain[] =
  [
    'config_install',
    'goal_state',
    'todo_state',
    'session_metadata',
    'file_history',
    'session_source',
  ];

// 【補足】ドメインの有効化ゲート。登録済みでも有効リストに無いドメインの提出は拒否する。
export function assertManagedSessionDomainEnabled(
  domain: ManagedSessionDomain,
): void {
  if (!MANAGED_SESSION_ENABLED_DOMAINS.includes(domain)) {
    throw new ManagedSessionRecordError(
      `domain ${domain} is registered but not enabled for submission.`,
    );
  }
}

// 【補足】書き込み主体の分類（ハーネス / コーディネーター / 信頼された入口 / 権威側）。
// 誰がそのトランザクションを書いたかを表し、操作ごとの書き込み許可判定に使われる。
export const MANAGED_SESSION_ACTOR_CLASSES = [
  'harness',
  'coordinator',
  'trusted_entry',
  'authority',
] as const;

export type ManagedSessionActorClass =
  (typeof MANAGED_SESSION_ACTOR_CLASSES)[number];

// 【補足】セッションのライフサイクル状態（'lifecycle.changed' イベントで遷移する）。
export const MANAGED_SESSION_LIFECYCLE_STATES = [
  'idle',
  'active',
  'closing',
  'closed',
  'archived',
  'deleting',
  'deleted',
  'recovery_blocked',
] as const;

export type ManagedSessionLifecycleState =
  (typeof MANAGED_SESSION_LIFECYCLE_STATES)[number];

// 【補足】'action.changed' イベント（承認などのユーザーアクション要求）の発生源と状態。
export const MANAGED_SESSION_ACTION_SOURCES = [
  'tool_call',
  'automation_run',
  'team_plan',
  'user_operation',
] as const;

export type ManagedSessionActionSource =
  (typeof MANAGED_SESSION_ACTION_SOURCES)[number];

const MANAGED_SESSION_ACTION_STATES = [
  'requested',
  'decided',
  'cancelled',
  'expired',
] as const;

type ManagedSessionActionState = (typeof MANAGED_SESSION_ACTION_STATES)[number];

// 【補足】セッションを一意に識別する複合キー（テナント・ワークスペース・セッション）。
export interface ManagedSessionKey {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly sessionId: string;
}

// 【補足】resource ストアに保存されたバイト列への永続参照。byteLength と digest（SHA-256 の 16 進）で
// 読み出し時に内容の同一性を検証できる。ジャーナルには大きな内容の代わりにこれを書く。
export interface ManagedSessionDurableRef {
  readonly resourceId: string;
  readonly kind: string;
  readonly schemaVersion: number;
  readonly byteLength: number;
  readonly digest: string;
}

// 【補足】イベントの「主語」（どのアクティベーション/ターン/フック操作に属するか）。
// `type` フィールドで判別する判別共用体（discriminated union）。
export type ManagedSessionSubject =
  | {
      readonly type: 'activation';
      readonly scopeId: string;
      readonly activationId: string;
      readonly epoch: number;
    }
  | { readonly type: 'turn'; readonly turnId: string }
  | {
      readonly type: 'hook_operation';
      readonly operationId: string;
      readonly occurrenceId: string;
    };

// 【補足】ジャーナルの 1 イベント。sequence は 1 から始まる連番、payload は kind ごとに形が決まる JSON。
export interface ManagedSessionEvent {
  readonly v: 1;
  readonly sequence: number;
  readonly eventId: string;
  readonly sessionKey: ManagedSessionKey;
  readonly kind: ManagedSessionEventKind;
  readonly occurredAt: number;
  readonly subject?: ManagedSessionSubject;
  readonly payload: Readonly<Partial<Record<string, ManagedSessionJsonValue>>>;
}

// 【補足】ジャーナル先頭のヘッダー。セッション定義とルートスナップショットへの参照を持つ。
export interface ManagedSessionHeader {
  readonly formatVersion: number;
  readonly minimumReader?: string;
  readonly sessionKey: ManagedSessionKey;
  readonly engine: 'managed';
  readonly definitionRef: ManagedSessionDurableRef;
  readonly rootSnapshotRef: ManagedSessionDurableRef;
  readonly createdBy: string;
  readonly baseTranscriptProof?: ManagedSessionDurableRef;
}

// 【補足】直前のイベント群を 1 トランザクションとして確定させるマーカー。eventsDigest で内容を、
// previousCommitDigest で前のマーカーを指し、ハッシュチェーンを形成する。
export interface ManagedSessionCommitMarker {
  readonly transactionId: string;
  readonly commandId: string;
  readonly operation: string;
  readonly contentDigest: string;
  readonly firstSequence: number;
  readonly lastSequence: number;
  readonly eventCount: number;
  readonly eventsDigest: string;
  readonly previousCommitDigest: string | null;
}

/**
 * The writer died on an earlier append: nothing new will ever commit, so
 * callers must not read this as a retriable or a shape conflict.
 *
 * 日本語
 * 以前の追記で書き込み主体が死んだ。今後新たにコミットされるものは一切無いので、呼び出し側はこれを
 * 再試行可能なエラーや形状の衝突として解釈してはならない。
 * 【補足】`override readonly code` は基底クラスのフィールドを上書きする宣言（Java の @Override に相当）。
 */
export class ManagedSessionWritesStoppedError extends ManagedSessionRecordError {
  override readonly code: string = 'managed_session_writes_stopped';

  constructor(cause: Error) {
    super(
      `session log writes stopped after an earlier failure: ${cause.message}`,
    );
    this.name = 'ManagedSessionWritesStoppedError';
  }
}

/**
 * An append the journal could not observe: the transaction may or may not have
 * committed. A journal that can prove the answer from its durable head keeps
 * the attempt and answers `settleAppend`; until then the authority must not
 * latch the log dead, because a lapsed writer lease is re-acquirable.
 *
 * 日本語
 * ジャーナルが結果を観測できなかった追記。トランザクションはコミットされたかもしれないし、されていないかも
 * しれない。永続化された先頭から答えを証明できるジャーナルは試行内容を保持して `settleAppend` に答える。
 * それまでの間、権威側はログを死んだものとして固定してはならない。失効した書き込みリースは再取得できるため。
 */
export class ManagedSessionAppendUnsettledError extends ManagedSessionRecordError {
  override readonly code: string = 'managed_session_append_unsettled';

  constructor(readonly failure: Error) {
    super(`session log append outcome is unknown: ${failure.message}`);
    this.name = 'ManagedSessionAppendUnsettledError';
  }
}

/**
 * Settlement proved another writer owns this append position. Unlike an
 * unknown outcome, this fence is permanent: the Session needs a takeover.
 * It is typed so the Hosted routes classify it as a store-side fence rather
 * than as a request-shape refusal.
 *
 * 日本語
 * 確定処理により、この追記位置を別の書き込み主体が所有していることが証明された。結果不明の場合と違い、
 * このフェンスは永続的で、セッションには引き継ぎ（takeover）が必要。Hosted のルートがこれを要求形状の
 * 拒否ではなくストア側のフェンスとして分類できるよう、専用の型にしている。
 */
export class ManagedSessionJournalFencedError extends ManagedSessionRecordError {
  override readonly code: string = 'managed_session_journal_fenced';

  constructor(message: string) {
    super(message);
    this.name = 'ManagedSessionJournalFencedError';
  }
}

/** A target mode the mode gate has not enabled for submission. （モードゲートが提出を有効化していないターゲットモード） */
export class ManagedSessionModeGateError extends ManagedSessionRecordError {
  override readonly code: string = 'managed_session_mode_disabled';

  constructor(sessionMode: string) {
    super(
      `schedule session mode ${sessionMode} is not enabled for submission.`,
    );
    this.name = 'ManagedSessionModeGateError';
  }
}

// 【補足】戻り値型 `never` は「決して正常に戻らない」ことを表す。これにより呼び出し後のコードで
// 型の絞り込み（narrowing）が効く。
function fail(message: string): never {
  throw new ManagedSessionRecordError(message);
}

// 【補足】エラーメッセージに埋め込む外部由来の値から ANSI エスケープや制御文字を除き、長さを制限する
// （ログ/端末インジェクション対策）。
export function safeErrorValue(value: string): string {
  return stripAnsiAndControl(value).slice(0, MAX_ERROR_VALUE_LENGTH);
}

// 【補足】素の JSON オブジェクト（プロトタイプが Object.prototype か null）であることを保証する。
// クラスインスタンスや配列を弾く。
function object(
  value: unknown,
  label: string,
): Record<string, ManagedSessionJsonValue> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${label} must be a JSON object.`);
  }
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    fail(`${label} must be a plain JSON object.`);
  }
  return value as Record<string, ManagedSessionJsonValue>;
}

// 【補足】assertJsonValue が共有オブジェクト（同じオブジェクトが複数箇所から参照される DAG）を
// 効率よく検証するためのメモ化情報。
interface JsonShape {
  /** Object levels from this object down; a primitive leaf adds none. （このオブジェクトから下のオブジェクト階層数。プリミティブの葉は数えない） */
  readonly height: number;
  /** A lower bound on the serialized size of the expanded subtree. （展開した部分木をシリアライズしたサイズの下限） */
  readonly bytes: number;
  /** Whether some object below is reached through more than one path. （配下のいずれかのオブジェクトが複数経路から到達されるか） */
  readonly shared: boolean;
}

// 【補足】任意の値が厳密な JSON 値であることを再帰的に検証する。戻り値型 `asserts value is X` は
// アサーション関数で、正常に戻れば以降 value を X 型として扱える（TypeScript 固有の型ガード）。
// 拒否するもの: 有限でない数値、関数/undefined/symbol、深さ超過、循環参照、疎な配列や getter を持つ
// オブジェクト、Symbol キー、プレーンでないオブジェクト、共有参照で展開サイズが上限を超えるもの。
function assertJsonValue(
  value: unknown,
  label: string,
  ancestors = new Set<object>(),
  depth = 1,
  shapes = new Map<object, JsonShape>(),
): asserts value is ManagedSessionJsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(`${label} numbers must be finite.`);
    return;
  }
  if (typeof value !== 'object') {
    fail(`${label} must contain only JSON values.`);
  }
  if (depth > MANAGED_SESSION_LIMITS.maxJsonDepth) {
    fail(
      `${label} exceeds the maximum JSON depth of ${MANAGED_SESSION_LIMITS.maxJsonDepth}.`,
    );
  }
  if (ancestors.has(value)) fail(`${label} must not contain cycles.`);
  // Sharing references is legal, but the ancestors set is path-scoped, so a
  // shared DAG would be walked once per path — exponentially. Memo the
  // subtree height so each distinct object is walked once per call while
  // the depth bound still accounts for the visiting path.
  // 参照の共有自体は合法だが、ancestors 集合は経路単位なので、共有された DAG は経路ごとに 1 回ずつ
  // （指数的に）辿られてしまう。部分木の高さをメモ化して、異なるオブジェクトはそれぞれ 1 回の呼び出しで
  // 1 回だけ辿りつつ、深さの上限は訪問中の経路を考慮して判定する。
  const seen = shapes.get(value);
  if (seen !== undefined) {
    if (depth + seen.height - 1 > MANAGED_SESSION_LIMITS.maxJsonDepth) {
      fail(
        `${label} exceeds the maximum JSON depth of ${MANAGED_SESSION_LIMITS.maxJsonDepth}.`,
      );
    }
    return;
  }

  ancestors.add(value);
  try {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    const prototype = Object.getPrototypeOf(value) as object | null;
    let height = 1;
    let bytes = 2;
    let shared = false;
    // JSON.stringify expands every path of a shared graph, so the expanded
    // size is what serialization will cost. A tree never reaches this bound
    // through sharing (its size is its own), so only shared subgraphs are
    // held to the largest budget any caller serializes into.
    // JSON.stringify は共有グラフのすべての経路を展開するので、シリアライズのコストは展開後のサイズになる。
    // 木構造は共有によってこの上限に達することはない（サイズはそれ自身のもの）ので、共有を含む部分グラフだけを
    // 呼び出し側がシリアライズし得る最大の予算（maxTransactionBytes）で制限する。
    const visit = (child: unknown, childLabel: string, keyBytes: number) => {
      const isObject = typeof child === 'object' && child !== null;
      const reached = isObject && shapes.has(child);
      assertJsonValue(child, childLabel, ancestors, depth + 1, shapes);
      const shape = isObject ? shapes.get(child) : undefined;
      height = Math.max(height, (shape?.height ?? 0) + 1);
      bytes +=
        keyBytes +
        (shape?.bytes ?? (typeof child === 'string' ? child.length + 2 : 1));
      shared = shared || reached || shape?.shared === true;
      if (shared && bytes > MANAGED_SESSION_LIMITS.maxTransactionBytes) {
        fail(
          `${label} expands past ${MANAGED_SESSION_LIMITS.maxTransactionBytes} bytes through shared references.`,
        );
      }
    };
    if (Array.isArray(value)) {
      if (prototype !== Array.prototype) {
        fail(`${label} must be a plain JSON array.`);
      }
      if (
        keys.length !== value.length + 1 ||
        keys.some(
          (key) =>
            key !== 'length' &&
            (typeof key !== 'string' ||
              !/^(0|[1-9][0-9]*)$/.test(key) ||
              Number(key) >= value.length ||
              !descriptors[key].enumerable ||
              !('value' in descriptors[key])),
        )
      ) {
        fail(`${label} must be a dense JSON array.`);
      }
      for (let index = 0; index < value.length; index++) {
        visit(descriptors[String(index)].value, `${label}[${index}]`, 0);
      }
      shapes.set(value, { height, bytes, shared });
      return;
    }

    if (prototype !== Object.prototype && prototype !== null) {
      fail(`${label} objects must be plain JSON objects.`);
    }
    for (const key of keys) {
      if (typeof key !== 'string') {
        fail(`${label} objects must not contain symbol keys.`);
      }
      const keyLabel = safeErrorValue(`${label}.${key}`);
      const descriptor = descriptors[key];
      if (!descriptor.enumerable || !('value' in descriptor)) {
        fail(`${keyLabel} must be an enumerable data property.`);
      }
      visit(descriptor.value, keyLabel, key.length + 3);
    }
    shapes.set(value, { height, bytes, shared });
  } finally {
    ancestors.delete(value);
  }
}

// 【補足】許可リストにないフィールドを拒否する（スキーマの厳密化。将来フィールドの誤用や混入を防ぐ）。
function assertNoUnknownKeys(
  input: Record<string, ManagedSessionJsonValue>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      fail(`${label} has the unknown field "${safeErrorValue(key)}".`);
    }
  }
}

// 【補足】空でない・UTF-8 バイト長が上限以下・制御文字を含まない文字列であることを検証して返す。
export function boundedString(
  value: ManagedSessionJsonValue | undefined,
  label: string,
  maxBytes: number,
): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail(`${label} must be a non-empty string.`);
  }
  if (Buffer.byteLength(value, 'utf8') > maxBytes) {
    fail(`${label} exceeds ${maxBytes} UTF-8 bytes.`);
  }
  // Shared rule from textUtils: every stripped sequence holds a control
  // character, so a changed result means control content was present.
  // textUtils と共通の規則: 除去される各シーケンスは必ず制御文字を含むので、結果が変わったなら
  // 制御文字が含まれていたことを意味する。
  if (stripAnsiAndControl(value) !== value) {
    fail(`${label} must not contain control characters.`);
  }
  return value;
}

// 【補足】安定 ID の検証。boundedString に加えて、正しい UTF-8（孤立サロゲートを含まない）であり、
// Unicode 正規化 NFC 済みであることを要求する（見た目が同じ別表現の ID を区別しないため）。
// 注意: '/' や '..' は禁止していないので、パスに使う側で別途検証が必要（managed-session-resources.ts 参照）。
export function assertManagedSessionStableId(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): string {
  const id = boundedString(value, label, MANAGED_SESSION_LIMITS.maxIdBytes);
  if (Buffer.from(id, 'utf8').toString('utf8') !== id) {
    fail(`${label} must be valid UTF-8 text.`);
  }
  if (id.normalize('NFC') !== id) {
    fail(`${label} must use NFC normalization.`);
  }
  return id;
}

// 【補足】非負の安全な整数（Number.MAX_SAFE_INTEGER = 2^53-1 未満）であることを検証する。
// 最大値ちょうどは「もう進められない」ため拒否する。
export function assertManagedSessionSequence(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(`${label} must be a non-negative safe integer.`);
  }
  if (value === Number.MAX_SAFE_INTEGER) {
    fail(`${label} reached the maximum safe integer and cannot advance.`);
  }
  return value;
}

// 【補足】UTC の Unix ミリ秒（非負の安全な整数かつ上限以下）であることを検証する。
export function assertManagedSessionTime(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(`${label} must be UTC Unix milliseconds as a safe integer.`);
  }
  if (value > MANAGED_SESSION_LIMITS.maxTimeMs) {
    fail(`${label} exceeds the maximum UTC Unix millisecond value.`);
  }
  return value;
}

// 【補足】小文字 64 桁の 16 進（SHA-256）であることを検証する。
export function assertManagedSessionDigest(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    fail(`${label} must be a lowercase SHA-256 hex digest.`);
  }
  return value;
}

// 【補足】JSON からセッションキーを検証しつつ組み立てる（未知のキーは拒否）。
export function assertManagedSessionKey(
  value: ManagedSessionJsonValue | undefined,
  label = 'sessionKey',
): ManagedSessionKey {
  const record = object(value, label);
  assertNoUnknownKeys(record, ['tenantId', 'workspaceId', 'sessionId'], label);
  return {
    tenantId: assertManagedSessionStableId(
      record['tenantId'],
      `${label}.tenantId`,
    ),
    workspaceId: assertManagedSessionStableId(
      record['workspaceId'],
      `${label}.workspaceId`,
    ),
    sessionId: assertManagedSessionStableId(
      record['sessionId'],
      `${label}.sessionId`,
    ),
  };
}

export function managedSessionKeysEqual(
  left: ManagedSessionKey,
  right: ManagedSessionKey,
): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.workspaceId === right.workspaceId &&
    left.sessionId === right.sessionId
  );
}

/** Whether two references name the same resource with the same identity. （2 つの参照が同じ ID・同じ同一性情報で同じ resource を指すか） */
export function managedSessionDurableRefsEqual(
  left: ManagedSessionDurableRef,
  right: ManagedSessionDurableRef,
): boolean {
  return (
    left.resourceId === right.resourceId &&
    left.kind === right.kind &&
    left.schemaVersion === right.schemaVersion &&
    left.byteLength === right.byteLength &&
    left.digest === right.digest
  );
}

// 【補足】JSON から durable ref を検証して組み立てる。managed-runtime 全体で ref を読む際の入口。
export function assertManagedSessionDurableRef(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): ManagedSessionDurableRef {
  const record = object(value, label);
  assertNoUnknownKeys(
    record,
    ['resourceId', 'kind', 'schemaVersion', 'byteLength', 'digest'],
    label,
  );
  return {
    resourceId: assertManagedSessionStableId(
      record['resourceId'],
      `${label}.resourceId`,
    ),
    kind: assertManagedSessionStableId(record['kind'], `${label}.kind`),
    schemaVersion: assertManagedSessionSequence(
      record['schemaVersion'],
      `${label}.schemaVersion`,
    ),
    byteLength: assertManagedSessionSequence(
      record['byteLength'],
      `${label}.byteLength`,
    ),
    digest: assertManagedSessionDigest(record['digest'], `${label}.digest`),
  };
}

// 【補足】過去形式のブランチチェックポイント（ChatRecord の system/branch_checkpoint レコード）が、
// コミット済みの ID・セッションと一致し、v1 ペイロードとして正しいことを検証する。
// 呼び出し元: managed-session-resources.ts の readManagedBranchCheckpoint()。
export function assertManagedBranchRecord(
  value: unknown,
  sessionKey: ManagedSessionKey,
  recordId: string,
): ChatRecord {
  const record = object(value, 'branch record');
  if (
    record['type'] !== 'system' ||
    record['subtype'] !== 'branch_checkpoint' ||
    record['uuid'] !== recordId ||
    record['sessionId'] !== sessionKey.sessionId ||
    typeof record['timestamp'] !== 'string' ||
    !Number.isFinite(Date.parse(record['timestamp'])) ||
    typeof record['cwd'] !== 'string' ||
    typeof record['version'] !== 'string' ||
    (record['parentUuid'] !== null &&
      (typeof record['parentUuid'] !== 'string' ||
        record['parentUuid'].length === 0)) ||
    parseBranchCheckpointPayload(
      record['systemPayload'] as unknown as ChatRecord['systemPayload'],
    ) === undefined
  ) {
    fail('branch record does not match its committed identity or v1 payload.');
  }
  return record as unknown as ChatRecord;
}

// 【補足】type ごとに許可フィールドを確認してイベントの subject を組み立てる。
function assertSubject(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): ManagedSessionSubject {
  const record = object(value, label);
  const type = record['type'];
  if (type === 'activation') {
    assertNoUnknownKeys(
      record,
      ['type', 'scopeId', 'activationId', 'epoch'],
      label,
    );
    return {
      type: 'activation',
      scopeId: assertManagedSessionStableId(
        record['scopeId'],
        `${label}.scopeId`,
      ),
      activationId: assertManagedSessionStableId(
        record['activationId'],
        `${label}.activationId`,
      ),
      epoch: assertManagedSessionSequence(record['epoch'], `${label}.epoch`),
    };
  }
  if (type === 'turn') {
    assertNoUnknownKeys(record, ['type', 'turnId'], label);
    return {
      type: 'turn',
      turnId: assertManagedSessionStableId(record['turnId'], `${label}.turnId`),
    };
  }
  if (type === 'hook_operation') {
    assertNoUnknownKeys(record, ['type', 'operationId', 'occurrenceId'], label);
    return {
      type: 'hook_operation',
      operationId: assertManagedSessionStableId(
        record['operationId'],
        `${label}.operationId`,
      ),
      occurrenceId: assertManagedSessionStableId(
        record['occurrenceId'],
        `${label}.occurrenceId`,
      ),
    };
  }
  return fail(`${label}.type must be activation, turn or hook_operation.`);
}

// 【補足】subject の同値比較。`Extract<Union, {type: 'x'}>` はユニオンから該当メンバーだけを取り出す型。
// default 節の `const exhaustive: never = left` は網羅性チェックで、ユニオンに新しい type が追加されて
// case が漏れるとコンパイルエラーになる（Java の sealed + switch パターンの網羅性検査に相当）。
function subjectsEqual(
  left: ManagedSessionSubject,
  right: ManagedSessionSubject,
): boolean {
  if (left.type !== right.type) return false;
  switch (left.type) {
    case 'activation': {
      const other = right as Extract<
        ManagedSessionSubject,
        { type: 'activation' }
      >;
      return (
        left.scopeId === other.scopeId &&
        left.activationId === other.activationId &&
        left.epoch === other.epoch
      );
    }
    case 'turn': {
      const other = right as Extract<ManagedSessionSubject, { type: 'turn' }>;
      return left.turnId === other.turnId;
    }
    case 'hook_operation': {
      const other = right as Extract<
        ManagedSessionSubject,
        { type: 'hook_operation' }
      >;
      return (
        left.operationId === other.operationId &&
        left.occurrenceId === other.occurrenceId
      );
    }
    default: {
      const exhaustive: never = left;
      return exhaustive;
    }
  }
}

// 【補足】イベントペイロードの各フィールドの型指定。'xxxOrNull' は null を許す版、'ids'/'refs' は配列、
// 'rawText' は制御文字チェックをしないテキスト（メッセージ本文の差分など）、'json' は任意の JSON。
type FieldKind =
  | 'id'
  | 'idOrNull'
  | 'ids'
  | 'sequence'
  | 'sequenceOrNull'
  | 'timeOrNull'
  | 'ref'
  | 'refOrNull'
  | 'refs'
  | 'text'
  | 'textOrNull'
  | 'rawText'
  | 'subject'
  | 'json';

interface PayloadSchema {
  readonly fields: Readonly<Record<string, FieldKind>>;
  readonly optional?: readonly string[];
}

// 【補足】イベント種別ごとのペイロードスキーマ。optional に挙げたフィールドは省略可能（古いログとの互換）。
// `Record<ManagedSessionEventKind, ...>` なので、イベント種別を追加するとここへの定義追加が型で強制される。
const EVENT_SCHEMAS: Readonly<Record<ManagedSessionEventKind, PayloadSchema>> =
  {
    'input.accepted': {
      fields: {
        inputId: 'id',
        turnId: 'id',
        source: 'text',
        contentRef: 'ref',
        deadline: 'timeOrNull',
        admissionRef: 'ref',
        notBefore: 'timeOrNull',
      },
      optional: ['notBefore'],
    },
    'wake.requested': {
      fields: {
        wakeId: 'id',
        reason: 'text',
        subject: 'subject',
        sourceEventId: 'id',
        requiredSequence: 'sequence',
      },
    },
    'activation.changed': {
      fields: {
        activationId: 'id',
        epoch: 'sequence',
        workerId: 'id',
        subject: 'subject',
        phase: 'text',
        leaseDurationMs: 'sequenceOrNull',
        expiresAt: 'timeOrNull',
        installRef: 'refOrNull',
        boundaryRef: 'refOrNull',
        renewalSeq: 'sequence',
      },
      optional: ['renewalSeq'],
    },
    'model.attempt': {
      fields: {
        attemptId: 'id',
        routeRef: 'ref',
        inputCheckpointRef: 'refOrNull',
        state: 'text',
        usageRef: 'refOrNull',
        recoveryRef: 'ref',
      },
      optional: ['recoveryRef'],
    },
    'message.committed': {
      fields: {
        messageId: 'id',
        role: 'text',
        contentRef: 'ref',
        modelAttemptId: 'idOrNull',
        parentMessageId: 'idOrNull',
        diagnosticsRef: 'ref',
      },
      optional: ['modelAttemptId', 'diagnosticsRef'],
    },
    'tool.intent': {
      fields: {
        executionCallId: 'id',
        batchId: 'id',
        ordinal: 'sequence',
        toolDefinitionRef: 'ref',
        argsRef: 'ref',
        outcomeSource: 'text',
        diagnosticsRef: 'ref',
      },
      optional: ['diagnosticsRef'],
    },
    'message.delta': {
      fields: {
        messageId: 'id',
        turnId: 'id',
        role: 'text',
        text: 'rawText',
      },
    },
    // A published message whose deltas a restarted model attempt replaces
    // (#13319). `fromSequence` is the journal sequence of the message's first
    // delta; every delta of the message carries a sequence >= it.
    // 再起動したモデル試行が差分（delta）を置き換える、公開済みメッセージの取り消し（#13319）。
    // `fromSequence` はそのメッセージの最初の delta のジャーナルシーケンスで、メッセージのすべての delta は
    // これ以上のシーケンスを持つ。
    'message.retracted': {
      fields: {
        messageId: 'id',
        turnId: 'id',
        fromSequence: 'sequence',
        sourceBootId: 'id',
        sourceEventEpoch: 'id',
        throughSequence: 'sequence',
      },
      optional: ['sourceBootId', 'sourceEventEpoch', 'throughSequence'],
    },
    'hosted.batch.planned': {
      fields: { batchId: 'id', planRevision: 'sequence', planRef: 'ref' },
    },
    'hosted.cleanup': {
      fields: { cleanupId: 'id', descriptorRef: 'ref', state: 'text' },
    },
    'action.changed': {
      fields: {
        requestId: 'id',
        kind: 'text',
        source: 'text',
        inputRevision: 'sequence',
        optionsRef: 'refOrNull',
        state: 'text',
        decisionRef: 'refOrNull',
      },
    },
    'tool.measured': {
      fields: {
        executionCallId: 'id',
        toolOutcomeRef: 'ref',
        measurementsRef: 'ref',
      },
    },
    'tool.receipt': {
      fields: {
        executionCallId: 'id',
        toolOutcomeRef: 'ref',
        resultRef: 'refOrNull',
        resources: 'refs',
        historyRevision: 'sequence',
      },
    },
    'checkpoint.committed': {
      fields: {
        checkpointId: 'id',
        coveredSequence: 'sequence',
        previousCheckpointId: 'idOrNull',
        stateRef: 'ref',
        boundary: 'textOrNull',
      },
    },
    'context.compacted': {
      fields: {
        compactionId: 'id',
        fromSequence: 'sequence',
        toSequence: 'sequence',
        summaryRef: 'ref',
        replacedMessageIds: 'ids',
        tokenCountsRef: 'refOrNull',
      },
    },
    'cancel.requested': {
      fields: {
        requestId: 'id',
        target: 'json',
        reason: 'text',
        requestedBy: 'text',
      },
    },
    'turn.settled': {
      fields: {
        turnId: 'id',
        outcome: 'text',
        stopReason: 'textOrNull',
        resultRef: 'refOrNull',
        usageRef: 'refOrNull',
        pendingOwnersRef: 'refOrNull',
      },
    },
    'config.bound': {
      fields: {
        revision: 'sequence',
        previousRevision: 'sequenceOrNull',
        bundleRef: 'ref',
        rootSnapshotRef: 'ref',
      },
    },
    'lifecycle.changed': {
      fields: {
        operationId: 'id',
        from: 'textOrNull',
        to: 'text',
        reason: 'text',
        pendingOwnersRef: 'refOrNull',
      },
    },
    'domain.committed': {
      fields: {
        domain: 'text',
        version: 'sequence',
        operationId: 'id',
        recordRef: 'ref',
      },
    },
    'operation.replayed': {
      fields: {
        domain: 'text',
        recordId: 'id',
        revision: 'sequence',
        recordRef: 'ref',
      },
    },
  };

/**
 * Which actor class may request each kind. The authority still performs every
 * append; these entries constrain who is allowed to ask for it.
 *
 * 日本語
 * 各イベント種別を要求してよいアクター分類。追記そのものは常に権威側（authority）が行い、
 * これらのエントリは誰がそれを依頼してよいかを制限する。
 */
const EVENT_ACTORS: Readonly<
  Record<ManagedSessionEventKind, readonly ManagedSessionActorClass[]>
> = {
  'input.accepted': ['trusted_entry'],
  'wake.requested': ['authority'],
  'activation.changed': ['coordinator'],
  'model.attempt': ['harness'],
  'message.committed': ['harness', 'trusted_entry'],
  'tool.intent': ['harness'],
  'message.delta': ['harness'],
  'message.retracted': ['harness'],
  'hosted.batch.planned': ['harness'],
  'hosted.cleanup': ['harness'],
  'action.changed': ['harness', 'trusted_entry'],
  'tool.receipt': ['trusted_entry'],
  'tool.measured': ['harness'],
  'checkpoint.committed': ['harness'],
  'context.compacted': ['harness'],
  'cancel.requested': ['trusted_entry'],
  'turn.settled': ['harness', 'authority'],
  'config.bound': ['trusted_entry'],
  'lifecycle.changed': ['trusted_entry'],
  'domain.committed': ['trusted_entry'],
  'operation.replayed': ['trusted_entry'],
};

// 【補足】true のイベント種別は、subject として type='activation' を必須とする
// （モデル試行やツール意図などは「どのアクティベーション中に起きたか」が必ず必要なため）。
const ACTIVATION_SUBJECT_KINDS: Readonly<
  Record<ManagedSessionEventKind, boolean>
> = {
  'input.accepted': false,
  'wake.requested': false,
  'activation.changed': false,
  'model.attempt': true,
  'message.committed': false,
  'tool.intent': true,
  'message.delta': true,
  'message.retracted': true,
  'hosted.batch.planned': true,
  'hosted.cleanup': true,
  'action.changed': false,
  'tool.receipt': false,
  'tool.measured': true,
  'checkpoint.committed': true,
  'context.compacted': true,
  'cancel.requested': false,
  'turn.settled': false,
  'config.bound': false,
  'lifecycle.changed': false,
  'domain.committed': false,
  'operation.replayed': false,
};

// 【補足】1 フィールドを FieldKind に従って検証する。'subject' の場合だけ解析結果を返し、
// 呼び出し側でイベント本体の subject との一致確認に使う。
function assertField(
  payload: Record<string, ManagedSessionJsonValue>,
  name: string,
  kind: FieldKind,
  label: string,
): ManagedSessionSubject | undefined {
  const value = payload[name];
  const at = `${label}.${name}`;
  switch (kind) {
    case 'id':
      assertManagedSessionStableId(value, at);
      return;
    case 'idOrNull':
      if (value !== null) assertManagedSessionStableId(value, at);
      return;
    case 'ids':
      if (!Array.isArray(value)) fail(`${at} must be an array.`);
      value.forEach((item, index) =>
        assertManagedSessionStableId(item, `${at}[${index}]`),
      );
      return;
    case 'sequence':
      assertManagedSessionSequence(value, at);
      return;
    case 'sequenceOrNull':
      if (value !== null) assertManagedSessionSequence(value, at);
      return;
    case 'timeOrNull':
      if (value !== null) assertManagedSessionTime(value, at);
      return;
    case 'ref':
      assertManagedSessionDurableRef(value, at);
      return;
    case 'refOrNull':
      if (value !== null) assertManagedSessionDurableRef(value, at);
      return;
    case 'refs':
      if (!Array.isArray(value)) fail(`${at} must be an array.`);
      value.forEach((item, index) =>
        assertManagedSessionDurableRef(item, `${at}[${index}]`),
      );
      return;
    case 'text':
      boundedString(value, at, MANAGED_SESSION_LIMITS.maxTextBytes);
      return;
    case 'textOrNull':
      if (value !== null) {
        boundedString(value, at, MANAGED_SESSION_LIMITS.maxTextBytes);
      }
      return;
    case 'rawText':
      // Free-form model output (e.g. streamed deltas) carries newlines and
      // tabs legitimately; only shape and size are bounded here.
      // 自由形式のモデル出力（ストリーミングされた差分など）は正当に改行やタブを含むので、
      // ここでは形とサイズだけを制限する。
      if (typeof value !== 'string' || value.length === 0) {
        fail(`${at} must be a non-empty string.`);
      }
      if (
        Buffer.byteLength(value, 'utf8') > MANAGED_SESSION_LIMITS.maxTextBytes
      ) {
        fail(
          `${at} exceeds ${MANAGED_SESSION_LIMITS.maxTextBytes} UTF-8 bytes.`,
        );
      }
      return;
    case 'subject':
      return assertSubject(value, at);
    case 'json':
      assertJsonValue(value, at);
      return;
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

// 【補足】値が許可された文字列のいずれかであることを検証するジェネリック関数。
// `<T extends string>` は Java の `<T extends String>` に近い境界付き型パラメータで、戻り値をリテラル型に絞れる。
function assertEnum<T extends string>(
  value: ManagedSessionJsonValue,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    fail(`${label} must be one of: ${allowed.join(', ')}.`);
  }
  return value as T;
}

// 【補足】フィールド単位の型検証の後に行う、種別ごとの意味的な規則（フィールド間の整合性）の検証。
// 例: activation.changed の phase と必須フィールドの組み合わせ、action.changed の decided と decisionRef の対応、
// lifecycle.changed の遷移可否、domain.committed の recordRef.kind が 'managed-<domain>' であること等。
function assertPayloadRules(
  kind: ManagedSessionEventKind,
  payload: Record<string, ManagedSessionJsonValue>,
): void {
  const at = `payload`;
  switch (kind) {
    case 'wake.requested': {
      if ((payload['requiredSequence'] as number) < 1) {
        fail(`${at}.requiredSequence must start at 1.`);
      }
      return;
    }
    case 'activation.changed': {
      const subject = payload['subject'] as Record<
        string,
        ManagedSessionJsonValue
      >;
      // hook_operation is the hosted Hook caller's legal subject; a turn
      // identifies nothing here, and a mismatched activation contradicts
      // the record it rides on.
      // hook_operation は hosted Hook 呼び出し側の正当な subject。turn はここでは何も識別せず、
      // 不一致の activation は自身が載っているレコードと矛盾する。
      // 【補足】phase が installing/active（開いている）なら leaseDurationMs と installRef が必須で
      // boundaryRef は null、released/revoked（閉じた）なら boundaryRef が必須。expiresAt は常に必須。
      if (subject['type'] === 'turn') {
        fail(`${at}.subject must identify the activation it changes.`);
      }
      if (
        subject['type'] === 'activation' &&
        (subject['activationId'] !== payload['activationId'] ||
          subject['epoch'] !== payload['epoch'])
      ) {
        fail(`${at}.subject must identify the activation it changes.`);
      }
      const phase = assertEnum(
        payload['phase'],
        ['installing', 'active', 'released', 'revoked'] as const,
        `${at}.phase`,
      );
      const open = phase === 'installing' || phase === 'active';
      if (payload['expiresAt'] === null) {
        fail(`${at}.expiresAt must be present when phase is ${phase}.`);
      }
      if (open) {
        for (const name of ['leaseDurationMs', 'installRef']) {
          if (payload[name] === null) {
            fail(`${at}.${name} must be present when phase is ${phase}.`);
          }
        }
        if (payload['boundaryRef'] !== null) {
          fail(`${at}.boundaryRef must be null when phase is ${phase}.`);
        }
        return;
      }
      if (payload['boundaryRef'] === null) {
        fail(`${at}.boundaryRef must be present when phase is ${phase}.`);
      }
      return;
    }
    case 'model.attempt': {
      const state = assertEnum(
        payload['state'],
        ['started', 'output_committed', 'abandoned'] as const,
        `${at}.state`,
      );
      if (state === 'started' && payload['usageRef'] !== null) {
        fail(`${at}.usageRef must be null while the attempt is started.`);
      }
      if (Object.hasOwn(payload, 'recoveryRef')) {
        const ref = payload[
          'recoveryRef'
        ] as unknown as ManagedSessionDurableRef;
        if (ref.kind !== 'hosted-model-request' || ref.schemaVersion !== 1) {
          fail(`${at}.recoveryRef must be a hosted-model-request/1.`);
        }
      }
      return;
    }
    case 'hosted.batch.planned': {
      if ((payload['planRevision'] as number) < 1) {
        fail(`${at}.planRevision must start at 1.`);
      }
      const ref = payload['planRef'] as unknown as ManagedSessionDurableRef;
      if (
        ref.kind !== 'hosted-approval-continuation' ||
        ref.schemaVersion !== 1
      ) {
        fail(`${at}.planRef must be a hosted-approval-continuation/1.`);
      }
      return;
    }
    case 'hosted.cleanup': {
      assertEnum(
        payload['state'],
        ['owed', 'confirmed'] as const,
        `${at}.state`,
      );
      const ref = payload[
        'descriptorRef'
      ] as unknown as ManagedSessionDurableRef;
      if (ref.kind !== 'hosted-turn-cleanup' || ref.schemaVersion !== 1) {
        fail(`${at}.descriptorRef must be a hosted-turn-cleanup/1.`);
      }
      return;
    }
    case 'message.retracted': {
      const fields = ['sourceBootId', 'sourceEventEpoch', 'throughSequence'];
      const count = fields.filter((name) =>
        Object.hasOwn(payload, name),
      ).length;
      if (count !== 0 && count !== fields.length) {
        fail(`${at} bounded source fields must be present together.`);
      }
      if (
        (payload['fromSequence'] as number) < 1 ||
        (count > 0 &&
          (payload['throughSequence'] as number) <
            (payload['fromSequence'] as number))
      ) {
        fail(`${at} retraction range is invalid.`);
      }
      return;
    }
    case 'action.changed': {
      assertEnum(
        payload['source'],
        MANAGED_SESSION_ACTION_SOURCES,
        `${at}.source`,
      );
      const state = assertEnum(
        payload['state'],
        MANAGED_SESSION_ACTION_STATES,
        `${at}.state`,
      );
      if ((state === 'decided') === (payload['decisionRef'] === null)) {
        fail(
          `${at}.decisionRef must be ${
            state === 'decided' ? 'present' : 'null'
          } when state is ${state}.`,
        );
      }
      return;
    }
    case 'lifecycle.changed': {
      const to = assertEnum(
        payload['to'],
        MANAGED_SESSION_LIFECYCLE_STATES,
        `${at}.to`,
      );
      const from =
        payload['from'] === null
          ? null
          : assertEnum(
              payload['from'],
              MANAGED_SESSION_LIFECYCLE_STATES,
              `${at}.from`,
            );
      if (!isManagedSessionLifecycleTransitionAllowed(from, to)) {
        fail(`${at} cannot transition from ${from ?? 'null'} to ${to}.`);
      }
      return;
    }
    case 'context.compacted': {
      const from = payload['fromSequence'] as number;
      const to = payload['toSequence'] as number;
      if (from < 1 || to < 1) {
        fail(`${at} sequence references must start at 1.`);
      }
      if (to < from) {
        fail(`${at}.toSequence must not precede ${at}.fromSequence.`);
      }
      return;
    }
    case 'checkpoint.committed': {
      if ((payload['coveredSequence'] as number) < 1) {
        fail(`${at}.coveredSequence must start at 1.`);
      }
      if (
        payload['previousCheckpointId'] !== null &&
        payload['previousCheckpointId'] === payload['checkpointId']
      ) {
        fail(`${at}.previousCheckpointId must not name itself.`);
      }
      return;
    }
    case 'message.committed': {
      if (
        payload['parentMessageId'] !== null &&
        payload['parentMessageId'] === payload['messageId']
      ) {
        fail(`${at}.parentMessageId must not name itself.`);
      }
      return;
    }
    case 'config.bound': {
      if (
        payload['previousRevision'] !== null &&
        (payload['previousRevision'] as number) >=
          (payload['revision'] as number)
      ) {
        fail(`${at}.previousRevision must precede ${at}.revision.`);
      }
      return;
    }
    case 'domain.committed': {
      const domain = assertEnum(
        payload['domain'],
        MANAGED_SESSION_DOMAINS,
        `${at}.domain`,
      );
      if (payload['version'] !== MANAGED_SESSION_DOMAIN_RECORD_VERSION) {
        fail(`${at}.version must be ${MANAGED_SESSION_DOMAIN_RECORD_VERSION}.`);
      }
      const recordRef = payload[
        'recordRef'
      ] as unknown as ManagedSessionDurableRef;
      if (recordRef.kind !== `managed-${domain}`) {
        fail(`${at}.recordRef.kind must be managed-${domain}.`);
      }
      if (recordRef.schemaVersion !== MANAGED_SESSION_DOMAIN_RECORD_VERSION) {
        fail(
          `${at}.recordRef.schemaVersion must be ${MANAGED_SESSION_DOMAIN_RECORD_VERSION}.`,
        );
      }
      return;
    }
    case 'operation.replayed': {
      const domain = assertEnum(
        payload['domain'],
        MANAGED_SESSION_DOMAINS,
        `${at}.domain`,
      );
      const recordRef = payload[
        'recordRef'
      ] as unknown as ManagedSessionDurableRef;
      if (recordRef.kind !== `managed-${domain}`) {
        fail(`${at}.recordRef.kind must be managed-${domain}.`);
      }
      if (recordRef.schemaVersion !== MANAGED_SESSION_DOMAIN_RECORD_VERSION) {
        fail(
          `${at}.recordRef.schemaVersion must be ${MANAGED_SESSION_DOMAIN_RECORD_VERSION}.`,
        );
      }
      return;
    }
    case 'input.accepted':
    case 'tool.intent':
    case 'message.delta':
    case 'tool.receipt':
    case 'tool.measured':
    case 'cancel.requested':
    case 'turn.settled':
      return;
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

// 【補足】ジャーナルのイベント 1 件をパース・検証する公開入口。
// 呼び出し元: managed-session-storage.ts の scanManagedSessionJournal() など。
// 手順: JSON 値として検証 → 許可キー確認 → v・sequence・kind を検証 → スキーマに従ってペイロードの
// 各フィールドを検証（optional 以外は必須）→ 種別ごとの規則 → subject の要否と payload.subject との一致確認。
export function parseManagedSessionEvent(value: unknown): ManagedSessionEvent {
  assertJsonValue(value, 'event');
  const record = object(value, 'event');
  assertNoUnknownKeys(
    record,
    [
      'v',
      'sequence',
      'eventId',
      'sessionKey',
      'kind',
      'occurredAt',
      'subject',
      'payload',
    ],
    'event',
  );
  if (record['v'] !== MANAGED_SESSION_FORMAT_VERSION) {
    fail(`event.v must be ${MANAGED_SESSION_FORMAT_VERSION}.`);
  }
  const sequence = assertManagedSessionSequence(
    record['sequence'],
    'event.sequence',
  );
  if (sequence < 1) fail('event.sequence must start at 1.');
  const kind = assertEnum(
    record['kind'],
    MANAGED_SESSION_EVENT_KINDS,
    'event.kind',
  );
  const schema = EVENT_SCHEMAS[kind];
  const payload = object(record['payload'], 'payload');
  const names = Object.keys(schema.fields);
  assertNoUnknownKeys(payload, names, 'payload');
  const optional = schema.optional ?? [];
  // Only a field declared with the 'subject' kind yields a value; kinds
  // carrying another field named subject skip the cross-check entirely.
  // 値を返すのは 'subject' 種別で宣言されたフィールドだけ。別の種別で subject という名前のフィールドを
  // 持つイベント種別は、相互チェックを完全にスキップする。
  let payloadSubject: ManagedSessionSubject | undefined;
  for (const name of names) {
    if (!(name in payload)) {
      if (optional.includes(name)) continue;
      fail(`payload.${name} is required for ${kind}.`);
    }
    const parsed = assertField(payload, name, schema.fields[name], 'payload');
    if (parsed !== undefined) payloadSubject = parsed;
  }
  assertPayloadRules(kind, payload);
  if (
    kind === 'wake.requested' &&
    payload['sourceEventId'] === record['eventId']
  ) {
    fail('payload.sourceEventId must not name itself.');
  }

  const subject =
    record['subject'] === undefined
      ? undefined
      : assertSubject(record['subject'], 'event.subject');
  if (ACTIVATION_SUBJECT_KINDS[kind] && subject?.type !== 'activation') {
    fail(`${kind} requires an activation subject.`);
  }
  if (
    subject !== undefined &&
    payloadSubject !== undefined &&
    !subjectsEqual(subject, payloadSubject)
  ) {
    fail(`${kind} requires event.subject to match payload.subject.`);
  }

  return {
    v: MANAGED_SESSION_FORMAT_VERSION,
    sequence,
    eventId: assertManagedSessionStableId(record['eventId'], 'event.eventId'),
    sessionKey: assertManagedSessionKey(
      record['sessionKey'],
      'event.sessionKey',
    ),
    kind,
    occurredAt: assertManagedSessionTime(
      record['occurredAt'],
      'event.occurredAt',
    ),
    ...(subject === undefined ? {} : { subject }),
    payload,
  };
}

/**
 * The refs an event carries at its schema-declared positions. Anything that
 * merely has the ref field names without being a declared ref position — a
 * free-form `json` payload field, for example — is not a dependency.
 *
 * 日本語
 * イベントがスキーマで宣言された位置に持つ ref の一覧。宣言された ref 位置ではないのに ref のフィールド名を
 * 持っているだけのもの（例えば自由形式の `json` ペイロードフィールド）は依存関係とみなさない。
 * 【補足】resource の到達可能性計算（managed-session-resource-references.ts と対になる処理）に使われる。
 */
export function managedSessionEventRefs(
  event: ManagedSessionEvent,
): ManagedSessionDurableRef[] {
  const schema = EVENT_SCHEMAS[event.kind];
  const refs: ManagedSessionDurableRef[] = [];
  for (const [name, kind] of Object.entries(schema.fields)) {
    if (kind !== 'ref' && kind !== 'refOrNull' && kind !== 'refs') continue;
    const value = event.payload[name];
    if (value === null || value === undefined) continue;
    if (kind === 'refs') {
      (value as ManagedSessionJsonValue[]).forEach((item, index) =>
        refs.push(
          assertManagedSessionDurableRef(
            item,
            `${event.kind}.${name}[${index}]`,
          ),
        ),
      );
    } else {
      refs.push(assertManagedSessionDurableRef(value, `${event.kind}.${name}`));
    }
  }
  return refs;
}

/**
 * Domains whose body is a whole reader-facing record. The rest carry their own
 * shape and are not something a reader replays.
 *
 * 日本語
 * ボディが読み手向けのレコード全体であるドメイン。それ以外は独自の形を持ち、読み手が再生（replay）する
 * 対象ではない。
 */
const RECORD_CARRYING_DOMAINS: ReadonlySet<unknown> = new Set([
  'goal_state',
  'file_history',
  'session_source',
]);

/** Whether a domain's envelope carries a whole reader-facing record. （ドメインのエンベロープが読み手向けのレコード全体を運ぶか） */
export function managedSessionDomainCarriesRecord(domain: unknown): boolean {
  return RECORD_CARRYING_DOMAINS.has(domain);
}

/**
 * Where a whole reader-facing record lives, for the channels that carry one.
 *
 * A domain body is the authority's envelope wrapping the content, so the record
 * sits under its own key there, unlike the event channels whose body is the
 * record itself.
 *
 * This list is deliberately wider than the hot `project()`: a reader
 * rebuilding the whole history needs turn results, compaction summaries and
 * record-carrying domains materialized, while a live message projection
 * presents them as events. The writer fences this same list at commit time, so
 * a channel added here is validated on both sides at once.
 *
 * 日本語
 * 読み手向けのレコード全体が、それを運ぶチャネルのどこにあるか。
 *
 * ドメインのボディは内容を包む権威側のエンベロープなので、レコードはその中の専用キーの下にある
 * （ボディそのものがレコードであるイベントチャネルとは異なる）。
 *
 * この一覧はホットパスの `project()` より意図的に広い。履歴全体を再構築する読み手はターン結果・
 * 圧縮要約・レコードを運ぶドメインを実体化する必要があるが、ライブのメッセージ投影はそれらを
 * イベントとして提示する。書き手はコミット時に同じ一覧でフェンスするので、ここに追加したチャネルは
 * 両側で同時に検証される。
 * 【補足】戻り値の inDomainEnvelope が true なら、ref の指すバイト列は権威側エンベロープで、
 * 中のキーからレコードを取り出す必要がある。該当しないイベントは undefined。
 */
export function managedSessionReaderFacingBody(event: ManagedSessionEvent):
  | {
      readonly ref: ManagedSessionEvent['payload'][string];
      readonly inDomainEnvelope: boolean;
    }
  | undefined {
  switch (event.kind) {
    case 'message.committed':
      return { ref: event.payload['contentRef'], inDomainEnvelope: false };
    case 'turn.settled':
      return { ref: event.payload['resultRef'], inDomainEnvelope: false };
    case 'context.compacted':
      return { ref: event.payload['summaryRef'], inDomainEnvelope: false };
    case 'domain.committed':
      return managedSessionDomainCarriesRecord(event.payload['domain'])
        ? { ref: event.payload['recordRef'], inDomainEnvelope: true }
        : undefined;
    default:
      return undefined;
  }
}

/**
 * The acceptance predicate the writer fence and the cold reader share, so the
 * two cannot drift: a body the writer commits is a body the reader replays.
 * Returns the validated record, or the refusal reason for the caller to wrap
 * in its own error context.
 *
 * 日本語
 * 書き手のフェンスとコールド（オフライン）読み手が共有する受け入れ判定。共有することで両者がずれず、
 * 書き手がコミットしたボディは必ず読み手が再生できる。検証済みレコードを返すか、呼び出し側が自身の
 * エラー文脈で包むための拒否理由を返す。
 * 【補足】戻り値は `{record} | {error}` のユニオン型で、呼び出し側は `'error' in result` 等で分岐する
 * （例外ではなく値でエラーを返す Result 型風の設計）。
 */
export function validateManagedReaderFacingRecord(
  value: unknown,
  sessionId: string,
): { readonly record: ChatRecord } | { readonly error: string } {
  const { record, diagnostics } = validateTranscriptRecord(value);
  const candidate = record as Partial<ChatRecord> | undefined;
  if (record !== undefined && record.sessionId !== sessionId) {
    return {
      error: `it belongs to session ${safeErrorValue(record.sessionId)}, not ${safeErrorValue(sessionId)}.`,
    };
  }
  if (
    record === undefined ||
    typeof candidate?.cwd !== 'string' ||
    typeof candidate?.version !== 'string' ||
    typeof candidate?.timestamp !== 'string' ||
    diagnostics.length > 0
  ) {
    return {
      error:
        diagnostics.map((entry) => entry.message).join('; ') ||
        'missing sessionId/cwd/version/timestamp',
    };
  }
  return { record: candidate as ChatRecord };
}

/**
 * Rejects an actor class that may not request the kind. `action.changed` is
 * split by source and state because only the current Harness may raise a
 * tool_call request, while every final decision goes through the arbiter.
 *
 * 日本語
 * その種別を要求してはならないアクター分類を拒否する。`action.changed` は source と state によって分ける。
 * tool_call の要求を出せるのは現在のハーネスだけで、最終的な決定はすべて調停者（trusted_entry）を通るため。
 * 【補足】また、ハーネスからのイベントは必ず activation の subject を持つ必要がある。
 */
export function assertManagedSessionEventActor(
  event: ManagedSessionEvent,
  actor: ManagedSessionActorClass,
): void {
  if (!EVENT_ACTORS[event.kind].includes(actor)) {
    fail(`${event.kind} must not be requested by ${actor}.`);
  }
  if (event.kind === 'action.changed') {
    const source = event.payload['source'] as ManagedSessionActionSource;
    const state = event.payload['state'] as ManagedSessionActionState;
    const expected: ManagedSessionActorClass =
      state === 'requested' && source === 'tool_call'
        ? 'harness'
        : 'trusted_entry';
    if (actor !== expected) {
      fail(
        `action.changed ${state}/${source} must be requested by ${expected}, not ${actor}.`,
      );
    }
  }
  if (actor === 'harness' && event.subject?.type !== 'activation') {
    fail(`${event.kind} from the harness requires an activation subject.`);
  }
}

// 【補足】ライフサイクルの状態遷移表（from → 許可される to の一覧）。状態機械の定義。
// 例: idle ⇄ active、どちらからも closing → closed → archived/deleting → deleted。
const LIFECYCLE_TRANSITIONS: Readonly<
  Record<ManagedSessionLifecycleState, readonly ManagedSessionLifecycleState[]>
> = {
  idle: ['active', 'closing'],
  active: ['idle', 'closing'],
  closing: ['closed'],
  closed: ['archived', 'deleting'],
  archived: ['closed', 'deleting'],
  deleting: ['deleted'],
  deleted: [],
  // Recovery returns the session to the intended stage it saved when it
  // blocked, so the caller must still match `to` against that saved stage.
  // 復旧は、ブロックされた時に保存しておいた本来の段階へセッションを戻すので、呼び出し側は
  // `to` がその保存済みの段階と一致することを別途確認しなければならない。
  recovery_blocked: [
    'idle',
    'active',
    'closing',
    'closed',
    'archived',
    'deleting',
  ],
};

// 【補足】遷移可否の判定。初回（from=null）は idle へのみ。recovery_blocked へは deleted と
// recovery_blocked 自身以外のどこからでも遷移できる。それ以外は遷移表に従う。
export function isManagedSessionLifecycleTransitionAllowed(
  from: ManagedSessionLifecycleState | null,
  to: ManagedSessionLifecycleState,
): boolean {
  if (
    (from !== null && !MANAGED_SESSION_LIFECYCLE_STATES.includes(from)) ||
    !MANAGED_SESSION_LIFECYCLE_STATES.includes(to)
  ) {
    return false;
  }
  if (from === null) return to === 'idle';
  if (to === 'recovery_blocked') {
    return from !== 'deleted' && from !== 'recovery_blocked';
  }
  return LIFECYCLE_TRANSITIONS[from].includes(to);
}

// 【補足】'managed-session/<N>' 形式の能力文字列から N を取り出す（形式外なら null）。
export function managedSessionReaderVersion(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^managed-session\/(0|[1-9][0-9]*)$/.exec(value);
  if (match === null) return null;
  const version = Number(match[1]);
  return Number.isSafeInteger(version) ? version : null;
}

// 【補足】ジャーナルヘッダーのパース。minimumReader が指定されていれば、このリーダーの能力
// （MANAGED_SESSION_READER_CAPABILITY）以下であることを要求する（新しすぎる形式を誤読しないための前方互換ガード）。
// 省略可能なフィールドは条件付きスプレッド `...(cond ? {} : {x})` で「存在する場合だけ」キーを付ける。
export function parseManagedSessionHeader(
  value: unknown,
): ManagedSessionHeader {
  assertJsonValue(value, 'header');
  const record = object(value, 'header');
  assertNoUnknownKeys(
    record,
    [
      'formatVersion',
      'minimumReader',
      'sessionKey',
      'engine',
      'definitionRef',
      'rootSnapshotRef',
      'createdBy',
      'baseTranscriptProof',
    ],
    'header',
  );
  if (record['formatVersion'] !== MANAGED_SESSION_FORMAT_VERSION) {
    fail('header.formatVersion is not supported by this reader.');
  }
  const minimumReader = record['minimumReader'];
  if (minimumReader !== undefined) {
    const requiredReaderVersion = managedSessionReaderVersion(minimumReader);
    const currentReaderVersion = managedSessionReaderVersion(
      MANAGED_SESSION_READER_CAPABILITY,
    );
    if (
      requiredReaderVersion === null ||
      currentReaderVersion === null ||
      requiredReaderVersion > currentReaderVersion
    ) {
      fail('header.minimumReader is not supported by this reader.');
    }
  }
  if (record['engine'] !== 'managed') {
    fail('header.engine must be managed.');
  }
  const proof = record['baseTranscriptProof'];
  return {
    formatVersion: MANAGED_SESSION_FORMAT_VERSION,
    ...(minimumReader === undefined
      ? {}
      : { minimumReader: minimumReader as string }),
    sessionKey: assertManagedSessionKey(
      record['sessionKey'],
      'header.sessionKey',
    ),
    engine: 'managed',
    definitionRef: assertManagedSessionDurableRef(
      record['definitionRef'],
      'header.definitionRef',
    ),
    rootSnapshotRef: assertManagedSessionDurableRef(
      record['rootSnapshotRef'],
      'header.rootSnapshotRef',
    ),
    createdBy: assertManagedSessionStableId(
      record['createdBy'],
      'header.createdBy',
    ),
    ...(proof === undefined
      ? {}
      : {
          baseTranscriptProof: assertManagedSessionDurableRef(
            proof,
            'header.baseTranscriptProof',
          ),
        }),
  };
}

// 【補足】コミットマーカーのパース。シーケンス範囲と eventCount の整合、1 トランザクションあたりの
// 最大イベント数を検証する（前マーカーとのチェーンや内容ダイジェストの照合は scanManagedSessionJournal 側）。
export function parseManagedSessionCommitMarker(
  value: unknown,
): ManagedSessionCommitMarker {
  assertJsonValue(value, 'commit');
  const record = object(value, 'commit');
  assertNoUnknownKeys(
    record,
    [
      'transactionId',
      'commandId',
      'operation',
      'contentDigest',
      'firstSequence',
      'lastSequence',
      'eventCount',
      'eventsDigest',
      'previousCommitDigest',
    ],
    'commit',
  );
  const firstSequence = assertManagedSessionSequence(
    record['firstSequence'],
    'commit.firstSequence',
  );
  const lastSequence = assertManagedSessionSequence(
    record['lastSequence'],
    'commit.lastSequence',
  );
  const eventCount = assertManagedSessionSequence(
    record['eventCount'],
    'commit.eventCount',
  );
  if (firstSequence < 1) fail('commit.firstSequence must start at 1.');
  if (eventCount < 1) fail('commit.eventCount must cover at least one event.');
  if (eventCount > MANAGED_SESSION_LIMITS.maxTransactionEvents) {
    fail(
      `commit.eventCount exceeds ${MANAGED_SESSION_LIMITS.maxTransactionEvents} events.`,
    );
  }
  if (lastSequence - firstSequence + 1 !== eventCount) {
    fail('commit sequence range must match commit.eventCount.');
  }
  const previous = record['previousCommitDigest'];
  return {
    transactionId: assertManagedSessionStableId(
      record['transactionId'],
      'commit.transactionId',
    ),
    commandId: assertManagedSessionStableId(
      record['commandId'],
      'commit.commandId',
    ),
    operation: boundedString(
      record['operation'],
      'commit.operation',
      MANAGED_SESSION_LIMITS.maxTextBytes,
    ),
    contentDigest: assertManagedSessionDigest(
      record['contentDigest'],
      'commit.contentDigest',
    ),
    firstSequence,
    lastSequence,
    eventCount,
    eventsDigest: assertManagedSessionDigest(
      record['eventsDigest'],
      'commit.eventsDigest',
    ),
    previousCommitDigest:
      previous === null
        ? null
        : assertManagedSessionDigest(previous, 'commit.previousCommitDigest'),
  };
}

/**
 * Digest over the full committed events, including payloads and session scope.
 *
 * 日本語
 * ペイロードとセッションのスコープを含む、コミットされたイベント全体のダイジェスト。
 * 【補足】キーをソートした正規化 JSON（canonical JSON）の SHA-256 なので、キー順が違っても同じ値になる。
 * コミットマーカーの eventsDigest として書かれ、読み込み時に再計算して照合される。
 */
export function managedSessionEventsDigest(
  events: readonly ManagedSessionEvent[],
): string {
  if (events.length === 0) {
    return fail('transaction identity must contain at least one event.');
  }
  if (events.length > MANAGED_SESSION_LIMITS.maxTransactionEvents) {
    return fail(
      `transaction identity must not exceed ${MANAGED_SESSION_LIMITS.maxTransactionEvents} events.`,
    );
  }
  assertJsonValue(events, 'events', new Set<object>(), 0);
  const encoded = canonicalManagedSessionJson(
    events as unknown as ManagedSessionJsonValue,
  );
  if (
    Buffer.byteLength(encoded, 'utf8') >
    MANAGED_SESSION_LIMITS.maxTransactionBytes
  ) {
    return fail('transaction identity exceeds the maximum encoded size.');
  }
  return createHash('sha256').update(encoded).digest('hex');
}

/**
 * SHA-256 over the canonical JSON of one JSON value: the canonical form
 * `managedSessionEventsDigest` applies to an event list, for a committed
 * body that is not a journal event (the public event row a `public_event`
 * envelope binds).
 *
 * 日本語
 * 1 つの JSON 値の正規化 JSON に対する SHA-256。`managedSessionEventsDigest` がイベント列に適用するのと
 * 同じ正規形を、ジャーナルイベントではないコミット済みボディ（`public_event` エンベロープが束縛する
 * 公開イベント行）に適用する。
 */
export function managedSessionJsonDigest(value: unknown): string {
  assertJsonValue(value, 'value', new Set<object>(), 0);
  return createHash('sha256')
    .update(canonicalManagedSessionJson(value))
    .digest('hex');
}

// 【補足】正規化 JSON 文字列を生成する: オブジェクトはキーを辞書順にソートし、空白を入れない。
// 例: {b:1, a:[2]} → '{"a":[2],"b":1}'。
function canonicalManagedSessionJson(value: ManagedSessionJsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalManagedSessionJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalManagedSessionJson(value[key])}`,
      )
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

// 【補足】追記前のトランザクション検証: イベント数・エンコード後サイズの上限、全イベントが同じセッション、
// シーケンスが連続していること。呼び出し元は managed-session-authority.ts の追記処理（イベントを
// JSON 化して 1 件ごとのサイズ上限を確認した直後）。
export function assertManagedSessionTransaction(
  events: readonly ManagedSessionEvent[],
  encodedBytes: number,
): void {
  if (events.length === 0) {
    fail('a transaction must contain at least one event.');
  }
  if (events.length > MANAGED_SESSION_LIMITS.maxTransactionEvents) {
    fail(
      `a transaction must not exceed ${MANAGED_SESSION_LIMITS.maxTransactionEvents} events.`,
    );
  }
  assertJsonValue(events, 'transaction.events', new Set<object>(), 0);
  if (!Number.isSafeInteger(encodedBytes) || encodedBytes < 1) {
    fail('transaction encoded size must be a positive safe integer.');
  }
  if (encodedBytes > MANAGED_SESSION_LIMITS.maxTransactionBytes) {
    fail(
      `a transaction must not exceed ${MANAGED_SESSION_LIMITS.maxTransactionBytes} bytes.`,
    );
  }
  const key = events[0].sessionKey;
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    if (!managedSessionKeysEqual(event.sessionKey, key)) {
      fail('a transaction must not span sessions.');
    }
    if (index > 0 && event.sequence !== events[index - 1].sequence + 1) {
      fail('a transaction must append a contiguous sequence range.');
    }
  }
}

/**
 * Parses one raw record line. Duplicate keys survive in the wire bytes but are
 * silently collapsed by `JSON.parse`, so they are rejected before parsing.
 *
 * 日本語
 * 生のレコード 1 行をパースする。重複キーは送信バイト列には残るが `JSON.parse` によって黙って
 * 1 つに潰される（後勝ち）ので、パース前に拒否する。
 * 【補足】重複キーを許すと、ダイジェスト計算対象と解釈結果が食い違う攻撃（パーサー差異）につながるため。
 */
export function parseManagedSessionRecordJson(
  text: string,
  maxBytes: number,
): ManagedSessionJsonValue {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    fail('record byte limit must be a positive safe integer.');
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    fail(`record exceeds ${maxBytes} UTF-8 bytes.`);
  }
  assertNoDuplicateJsonKeys(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail('record is not valid JSON.');
  }
  assertJsonValue(parsed, 'record');
  return parsed;
}

const JSON_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

// 【補足】JSON テキストを 1 文字ずつ走査する簡易スキャナー。`{`/`[` でスタックに新しいキー集合を積み、
// 文字列の直後に ':' が来ればそれを現在のオブジェクトのキーとして記録し、重複なら拒否する。
// 深さ上限もここで確認する（JSON.parse の前に深すぎる入力を弾く）。文字列中のエスケープも正しく解釈する。
function assertNoDuplicateJsonKeys(text: string): void {
  let index = 0;
  const stack: Array<Set<string>> = [];
  const enter = (): void => {
    if (stack.length + 1 > MANAGED_SESSION_LIMITS.maxJsonDepth) {
      fail(
        `record exceeds the maximum JSON depth of ${MANAGED_SESSION_LIMITS.maxJsonDepth}.`,
      );
    }
    stack.push(new Set<string>());
  };
  const readString = (): string => {
    let out = '';
    index++;
    while (index < text.length) {
      const char = text[index];
      if (char === '"') {
        index++;
        return out;
      }
      if (char === '\\') {
        const escape = text[index + 1];
        index += 2;
        if (escape === 'u') {
          const code = text.slice(index, index + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(code)) {
            fail('record has an invalid JSON unicode escape.');
          }
          index += 4;
          out += String.fromCharCode(Number.parseInt(code, 16));
          continue;
        }
        const decoded = JSON_ESCAPES[escape];
        if (decoded === undefined) {
          fail('record has an invalid JSON string escape.');
        }
        out += decoded;
        continue;
      }
      out += char;
      index++;
    }
    return fail('record has an unterminated JSON string.');
  };
  while (index < text.length) {
    const char = text[index];
    if (char === '"') {
      const value = readString();
      // A string directly followed by ':' is a key in the enclosing object.
      // 直後に ':' が続く文字列は、囲んでいるオブジェクトのキーである。
      let probe = index;
      while (probe < text.length && /\s/.test(text[probe])) probe++;
      if (text[probe] === ':' && stack.length > 0) {
        const keys = stack[stack.length - 1];
        if (keys.has(value)) {
          fail(`record has the duplicate JSON key "${safeErrorValue(value)}".`);
        }
        keys.add(value);
      }
      continue;
    }
    if (char === '{') {
      enter();
    } else if (char === '}') {
      stack.pop();
    } else if (char === '[') {
      // Array members are not keys of the enclosing object.
      // 配列の要素は囲んでいるオブジェクトのキーではない（なので配列用に別の集合を積む）。
      enter();
    } else if (char === ']') {
      stack.pop();
    }
    index++;
  }
}
