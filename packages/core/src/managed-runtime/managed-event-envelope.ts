/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  assertManagedSessionDigest,
  assertManagedSessionSequence,
  assertManagedSessionStableId,
  assertManagedSessionTime,
  MANAGED_SESSION_EVENT_KINDS,
  ManagedSessionRecordError,
  managedSessionEventsDigest,
  managedSessionJsonDigest,
  type ManagedSessionEvent,
  type ManagedSessionEventKind,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';

// The managed-event-envelope/1 contract: the distribution notice an
// EventTransport publishes after a commit — `authoritative_journal` for a
// Session Authority journal fact (cross-node wake), `public_event` for a row
// of the public `managed_agent_event` stream (materialization). The design
// invariants pin it: only committed facts fly, the transport is never
// Session truth and an offset is never a recovery credential. So the
// envelope identifies the committed row by its tenant-scoped ordering key
// (tenantId + sessionId + stream + sequence), carries the row's own
// timestamp and kind, and binds the body by digest only — the payload body
// stays in the SQL record. No TypeScript runtime path consumes the envelope
// (the gate test proves that); the Java control plane is its producer and
// consumer, mirroring these rules against the shared fixtures.
//
// 日本語
// managed-event-envelope/1 契約: EventTransport がコミット後に発行する配信通知（distribution notice）。
// Session Authority のジャーナル事実（ノード間の起床通知 cross-node wake 用）には `authoritative_journal`、
// 公開ストリーム `managed_agent_event` の 1 行（マテリアライズ用）には `public_event` を使う。
// 設計上の不変条件により、配信されるのはコミット済みの事実だけであり、トランスポートは決して
// セッションの真実（Session truth）ではなく、オフセットが復旧の根拠（recovery credential）になることもない。
// そのためエンベロープは、テナント単位の順序キー（tenantId + sessionId + stream + sequence）で
// コミット済みの行を特定し、行自身のタイムスタンプと kind を持ち、本文はダイジェストでのみ束縛する
// — ペイロード本文は SQL レコード側に残る。TypeScript の実行時経路でエンベロープを消費する
// ものは無く（ゲートテストがそれを証明している）、生産者・消費者は Java のコントロールプレーンであり、
// 共有フィクスチャに対して同じ規則を Java 側でも再現している。
//
// 【補足】このファイルの役割: 上記エンベロープの型・定数、厳密なパーサー
// （parseManagedEventEnvelope / parseManagedPublicEventRow）、ジャーナルイベントや公開イベント行から
// エンベロープを導出する関数、再配信判定用のキー比較を提供する。TS 側では主に
// managed-event-envelope.test.ts から使われ、Java 実装（packages/managed-agent-server）と
// 同じ規則であることを共有フィクスチャで確認するための「仕様の TS 実装」という位置付け【推測】。

/** The envelope format version carried by `v`. （`v` フィールドに入るエンベロープ形式のバージョン） */
export const MANAGED_EVENT_ENVELOPE_FORMAT_VERSION = 1;

/**
 * The committed source whose sequence an envelope names. A Session keeps two
 * independent counters — the journal's commit sequence and the public
 * `managed_agent_event.sequence_id` — that reuse the same numbers for
 * different facts, so a sequence is only an identity together with its
 * stream. `public_event` is an additive extension of v1: every envelope
 * valid before it stays valid with the same meaning.
 *
 * 日本語
 * エンベロープが示す sequence がどのコミット済みソースのものかを表す。1 つのセッションは
 * 2 つの独立したカウンタ — ジャーナルのコミットシーケンスと公開 `managed_agent_event.sequence_id` —
 * を持ち、両者は同じ番号を別々の事実に使い回すため、sequence はストリームと組み合わせて
 * 初めて識別子になる。`public_event` は v1 への追加的な拡張であり、それ以前に有効だった
 * エンベロープはすべて同じ意味のまま有効であり続ける。
 *
 * 【補足】`as const` で要素をリテラル型の読み取り専用タプルにし、Object.freeze で実行時にも
 * 変更不可にしている。直後の `(typeof X)[number]` はその要素型のユニオン
 * （'authoritative_journal' | 'public_event'）を取り出す TypeScript の定番イディオム。
 */
export const MANAGED_EVENT_ENVELOPE_STREAMS = Object.freeze([
  'authoritative_journal',
  'public_event',
] as const);

export type ManagedEventEnvelopeStream =
  (typeof MANAGED_EVENT_ENVELOPE_STREAMS)[number];

/**
 * The byte ceiling of a `public_event` kind: the public event type column
 * (`managed_agent_event.event_type`) and the public API both cap a type at
 * 128 characters, and the grammar below is ASCII, so characters and UTF-8
 * bytes agree.
 *
 * 日本語
 * `public_event` の kind のバイト上限。公開イベント型カラム（`managed_agent_event.event_type`）と
 * 公開 API はいずれも型名を 128 文字に制限しており、下記の文法は ASCII のみなので
 * 文字数と UTF-8 のバイト数は一致する。
 */
export const MANAGED_PUBLIC_EVENT_KIND_MAX_BYTES = 128;

/**
 * The `public_event` kind grammar: lowercase dot-separated segments, each
 * starting with a letter (`turn.accepted`, `item.output_text.delta`). The
 * public type set is open — a later minor version may add types — so the
 * kind is checked by shape, never against a closed list; the journal stream
 * keeps its closed record vocabulary.
 *
 * 日本語
 * `public_event` の kind の文法: 小文字のドット区切りセグメントで、各セグメントは英字で始まる
 * （例 `turn.accepted`、`item.output_text.delta`）。公開型の集合は開いている — 後のマイナー
 * バージョンで型が追加され得る — ため、kind は閉じた一覧ではなく形でのみ検査する。
 * 一方ジャーナルストリームは閉じたレコード語彙（MANAGED_SESSION_EVENT_KINDS）を維持する。
 */
export const MANAGED_PUBLIC_EVENT_KIND_PATTERN =
  /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;

/**
 * The field names an envelope must never carry: the internals and secrets
 * the design bars from every public surface (`SessionTaskView` hides
 * `runtimeBindingId`, generation, Runtime endpoint, Pod, absolute path, raw
 * PID, SecretHandle and local sidecar; the acceptance list forbids
 * SecretHandle, Runtime endpoint, absolute path and PID on public APIs).
 * A transport message reaches across nodes, so the same vocabulary is
 * refused here by name rather than only by shape.
 *
 * 日本語
 * エンベロープが決して持ってはならないフィールド名。設計があらゆる公開面から締め出している
 * 内部情報や秘密（`SessionTaskView` は `runtimeBindingId`、世代、Runtime エンドポイント、Pod、
 * 絶対パス、生の PID、SecretHandle、ローカルサイドカーを隠す。受け入れ基準でも公開 API での
 * SecretHandle、Runtime エンドポイント、絶対パス、PID を禁止している）。トランスポートの
 * メッセージはノードをまたいで届くため、形だけでなく名前でも同じ語彙をここで拒否する。
 *
 * 【補足】キー集合チェック（closed()）より先にこの禁止名チェックを行うので、禁止フィールドが
 * 混入した場合は「キーが違う」ではなく「禁止フィールド」として明確に拒否される。
 */
export const MANAGED_EVENT_ENVELOPE_FORBIDDEN_FIELDS = Object.freeze([
  'absolutePath',
  'localPath',
  'pid',
  'pod',
  'runtimeBindingId',
  'runtimeEndpoint',
  'secretHandle',
  'sidecar',
] as const);

/**
 * The body this envelope binds, never a lookup handle: the receiver
 * locates the row by the envelope key `(tenantId, sessionId, stream,
 * sequence)` and recomputes this value over the single event to confirm
 * it has not been altered. It is the digest of the full committed event
 * in the same canonical form the commit marker's transaction-wide
 * `eventsDigest` uses — over the one-event range this envelope announces,
 * so the two are equal only for a single-event transaction and a
 * multi-event transaction stores no column equal to it. The body itself
 * never travels.
 *
 * 日本語
 * このエンベロープが束縛する本文（参照用のハンドルではない）。受信側はエンベロープのキー
 * `(tenantId, sessionId, stream, sequence)` で行を探し、その単一イベントについてこの値を
 * 再計算して改変されていないことを確認する。これはコミット済みイベント全体のダイジェストで、
 * コミットマーカーのトランザクション全体の `eventsDigest` と同じ正規形（canonical form）を使うが、
 * 対象はこのエンベロープが告知する 1 イベントの範囲のみ。したがって両者が等しくなるのは
 * 単一イベントのトランザクションの場合だけで、複数イベントのトランザクションではこれと
 * 等しい値を持つカラムは保存されていない。本文そのものは決して送られない。
 */
export interface ManagedEventEnvelopePayloadRef {
  readonly digest: string;
}

/**
 * One committed event as distributed to other nodes. On the journal stream
 * `sessionId`, `tenantId` and `workspaceId` flatten the row's `sessionKey`;
 * `sequence`, `eventId`, `kind` and `occurredAt` are taken from the row
 * unchanged. `occurredAt` is the UTC Unix millisecond at which the event's
 * own writer recorded it — the recorder-side timestamp committed with the
 * event, so it precedes commit by however long the call took in flight. It
 * is not a commit order; ordering per Session rides `(tenantId, sessionId,
 * stream, sequence)` — within one stream, by `sequence`.
 *
 * 日本語
 * 他ノードへ配信される 1 件のコミット済みイベント。ジャーナルストリームでは `sessionId`、
 * `tenantId`、`workspaceId` は行の `sessionKey` を平坦化したもので、`sequence`、`eventId`、
 * `kind`、`occurredAt` は行の値をそのまま使う。`occurredAt` はイベントの書き手が記録した
 * UTC の Unix ミリ秒 — イベントと一緒にコミットされる記録側のタイムスタンプ — なので、
 * 呼び出しが処理中だった時間の分だけコミットより前になる。これはコミット順ではない。
 * セッションごとの順序は `(tenantId, sessionId, stream, sequence)` で決まり、
 * 1 つのストリーム内では `sequence` 順となる。
 */
interface ManagedEventEnvelopeFields {
  readonly v: 1;
  readonly sessionId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly sequence: number;
  readonly eventId: string;
  readonly occurredAt: number;
  readonly payloadRef: ManagedEventEnvelopePayloadRef;
}

/** A Session Authority journal fact; `kind` is the record vocabulary. （Session Authority のジャーナル事実。`kind` はレコード語彙のいずれか） */
export interface ManagedJournalEventEnvelope
  extends ManagedEventEnvelopeFields {
  readonly stream: 'authoritative_journal';
  readonly kind: ManagedSessionEventKind;
}

/**
 * A row of the public `managed_agent_event` stream: `sequence` is its
 * `sequence_id`, `kind` its public type, `occurredAt` its `created_at`, and
 * `workspaceId` the Session's workspace binding — for an unbound Session,
 * the workspace its journal records carry. The public row carries none, so a
 * Session with neither has no distributable rows.
 *
 * 日本語
 * 公開 `managed_agent_event` ストリームの 1 行: `sequence` はその `sequence_id`、`kind` は公開型、
 * `occurredAt` は `created_at`、`workspaceId` はセッションのワークスペース束縛
 * （未束縛セッションでは、ジャーナルレコードが持つワークスペース）。公開行自体はワークスペースを
 * 持たないため、どちらも無いセッションには配信可能な行が存在しない。
 */
export interface ManagedPublicEventEnvelope extends ManagedEventEnvelopeFields {
  readonly stream: 'public_event';
  readonly kind: string;
}

export type ManagedEventEnvelope =
  | ManagedJournalEventEnvelope
  | ManagedPublicEventEnvelope;

/** The receiver-side idempotence key: the per-key ordering coordinate.
 * Sessions are tenant-scoped (one `qwen_managed_session_journal_head` row per
 * tenant and session), so a key is only identity-ending within its tenant —
 * the same session id under another tenant is another Session.
 *
 * 日本語
 * 受信側の冪等性（idempotence）キー: キーごとの順序座標。セッションはテナント単位
 * （テナントとセッションごとに `qwen_managed_session_journal_head` が 1 行）なので、キーが
 * 同一性を確定させるのはそのテナント内に限られる — 別テナントの同じセッション ID は別のセッションである。 */
export interface ManagedEventEnvelopeKey {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly stream: ManagedEventEnvelopeStream;
  readonly sequence: number;
}

const ENVELOPE_KEYS = [
  'v',
  'sessionId',
  'tenantId',
  'workspaceId',
  'stream',
  'sequence',
  'eventId',
  'kind',
  'occurredAt',
  'payloadRef',
] as const;
const PAYLOAD_REF_KEYS = ['digest'] as const;

// 【補足】戻り値型 never は「決して正常に戻らない」ことを表す（必ず例外を投げる）。
// これにより呼び出し後のコードで TypeScript が型の絞り込みを行える。
function fail(message: string): never {
  throw new ManagedSessionRecordError(message);
}

// 【補足】「閉じた（closed）」オブジェクト検証: value がプレーンな JSON オブジェクト
// （プロトタイプが Object.prototype か null）であり、禁止フィールドを含まず、キーが keys と
// 過不足なく一致することを確認し、浅いコピーを返す。class インスタンス等を弾くことで
// JSON 由来でない値の混入を防ぐ。
function closed<Key extends string>(
  value: unknown,
  keys: readonly Key[],
  label: string,
): Record<Key, ManagedSessionJsonValue> {
  if (
    typeof value !== 'object' ||
    value === null ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  ) {
    fail(`${label} must be a plain JSON object.`);
  }
  for (const key of Object.keys(value)) {
    if (
      (MANAGED_EVENT_ENVELOPE_FORBIDDEN_FIELDS as readonly string[]).includes(
        key,
      )
    ) {
      fail(`${label} must not carry the forbidden field "${key}".`);
    }
  }
  if (
    Object.keys(value).length !== keys.length ||
    Object.keys(value).some((key) => !keys.includes(key as Key))
  ) {
    fail(`${label} must have exactly the keys ${keys.join(', ')}.`);
  }
  return { ...value } as Record<Key, ManagedSessionJsonValue>;
}

function assertEnum<T extends string>(
  value: ManagedSessionJsonValue | undefined,
  allowed: readonly T[],
  label: string,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    fail(`${label} must be one of: ${allowed.join(', ')}.`);
  }
  return value as T;
}

// 【補足】公開イベント型名の検証（長さ 128 以下かつ MANAGED_PUBLIC_EVENT_KIND_PATTERN に一致）。
function assertPublicKind(
  value: ManagedSessionJsonValue | undefined,
  label: string,
): string {
  if (
    typeof value !== 'string' ||
    value.length > MANAGED_PUBLIC_EVENT_KIND_MAX_BYTES ||
    !MANAGED_PUBLIC_EVENT_KIND_PATTERN.test(value)
  ) {
    fail(
      `${label} must be a public event type: lowercase dot-separated segments of at most ${MANAGED_PUBLIC_EVENT_KIND_MAX_BYTES} characters.`,
    );
  }
  return value;
}

// 【補足】信頼できない入力をエンベロープとして厳密に検証し、凍結（Object.freeze）した値を返す。
// 手順: キー集合と禁止フィールド → v（=1）→ sequence（1 以上）→ payloadRef（digest のみ）→
// sessionId / tenantId / workspaceId → stream → eventId → stream に応じた kind の語彙 → occurredAt → digest。
// 不正な場合は ManagedSessionRecordError を投げる。
export function parseManagedEventEnvelope(
  value: unknown,
): ManagedEventEnvelope {
  const body = closed(value, ENVELOPE_KEYS, 'envelope');
  if (body.v !== MANAGED_EVENT_ENVELOPE_FORMAT_VERSION) {
    fail(`envelope.v must be ${MANAGED_EVENT_ENVELOPE_FORMAT_VERSION}.`);
  }
  const sequence = assertManagedSessionSequence(
    body.sequence,
    'envelope.sequence',
  );
  if (sequence < 1) {
    fail('envelope.sequence must start at 1.');
  }
  const ref = closed(body.payloadRef, PAYLOAD_REF_KEYS, 'envelope.payloadRef');
  const sessionId = assertManagedSessionStableId(
    body.sessionId,
    'envelope.sessionId',
  );
  const tenantId = assertManagedSessionStableId(
    body.tenantId,
    'envelope.tenantId',
  );
  const workspaceId = assertManagedSessionStableId(
    body.workspaceId,
    'envelope.workspaceId',
  );
  const stream = assertEnum(
    body.stream,
    MANAGED_EVENT_ENVELOPE_STREAMS,
    'envelope.stream',
  );
  const eventId = assertManagedSessionStableId(
    body.eventId,
    'envelope.eventId',
  );
  // The kind vocabulary is the stream's: the closed record vocabulary on the
  // journal, the open public type grammar on the public stream.
  // kind の語彙はストリームに従う: ジャーナルでは閉じたレコード語彙、公開ストリームでは開いた公開型の文法。
  const kind =
    stream === 'authoritative_journal'
      ? assertEnum(body.kind, MANAGED_SESSION_EVENT_KINDS, 'envelope.kind')
      : assertPublicKind(body.kind, 'envelope.kind');
  const occurredAt = assertManagedSessionTime(
    body.occurredAt,
    'envelope.occurredAt',
  );
  const payloadRef = Object.freeze({
    digest: assertManagedSessionDigest(
      ref.digest,
      'envelope.payloadRef.digest',
    ),
  });
  return Object.freeze({
    v: MANAGED_EVENT_ENVELOPE_FORMAT_VERSION,
    sessionId,
    tenantId,
    workspaceId,
    stream,
    sequence,
    eventId,
    kind,
    occurredAt,
    payloadRef,
  }) as ManagedEventEnvelope;
}

/**
 * The envelope of one committed event, derived from the row the journal
 * commits plus a per-event digest recomputed in the same canonical form
 * the commit marker's transaction-wide `eventsDigest` uses. It is not the
 * marker's value: the marker digests the whole transaction, so the two are
 * equal only for a single-event transaction. It exists to prove the commit
 * path can supply every field today without new record state; it is not
 * wired into that path.
 *
 * 日本語
 * 1 件のコミット済みイベントのエンベロープ。ジャーナルがコミットする行と、コミットマーカーの
 * トランザクション全体の `eventsDigest` と同じ正規形で再計算したイベント単位のダイジェストから導出する。
 * これはマーカーの値ではない: マーカーはトランザクション全体をダイジェストするので、
 * 両者が等しいのは単一イベントのトランザクションのときだけ。この関数は、コミット経路が新たな
 * レコード状態なしで現時点ですべてのフィールドを供給できることを証明するために存在し、
 * その経路には組み込まれていない。
 */
export function managedEventEnvelopeFrom(
  event: ManagedSessionEvent,
): ManagedJournalEventEnvelope {
  return Object.freeze({
    v: MANAGED_EVENT_ENVELOPE_FORMAT_VERSION,
    sessionId: event.sessionKey.sessionId,
    tenantId: event.sessionKey.tenantId,
    workspaceId: event.sessionKey.workspaceId,
    stream: 'authoritative_journal',
    sequence: event.sequence,
    eventId: event.eventId,
    kind: event.kind,
    occurredAt: event.occurredAt,
    payloadRef: Object.freeze({
      digest: managedSessionEventsDigest([event]),
    }),
  });
}

/**
 * One committed row of the public `managed_agent_event` stream as the Java
 * control plane reads it back: `sequence` is `sequence_id`, `type` is
 * `event_type`, `data` is the parsed `data_json`, `createdAt` is
 * `created_at`, and `turnId` is null for a Session-level event. These nine
 * fields are the body a `public_event` envelope binds; identity metadata
 * (schema/projection versions, Item and Part ids) is left out. A stream
 * reconciliation rewrites rows in place — it empties a retracted delta's
 * `data` too — so the digest binds the row as published, not forever.
 *
 * 日本語
 * Java コントロールプレーンが読み戻す、公開 `managed_agent_event` ストリームのコミット済み 1 行:
 * `sequence` は `sequence_id`、`type` は `event_type`、`data` はパース済みの `data_json`、
 * `createdAt` は `created_at`、`turnId` はセッションレベルのイベントでは null。これら 9 フィールドが
 * `public_event` エンベロープの束縛する本文で、識別用メタデータ（スキーマ／プロジェクションの
 * バージョン、Item や Part の ID）は含めない。ストリームの整合処理（reconciliation）は行をその場で
 * 書き換える — 取り消された delta の `data` も空にする — ため、ダイジェストが束縛するのは
 * 「公開された時点の行」であって永続的な内容ではない。
 */
export interface ManagedPublicEventRow {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly sequence: number;
  readonly eventId: string;
  readonly turnId: string | null;
  readonly type: string;
  readonly data: ManagedSessionJsonValue;
  readonly terminal: boolean;
  readonly createdAt: number;
}

const PUBLIC_EVENT_ROW_KEYS = [
  'tenantId',
  'sessionId',
  'sequence',
  'eventId',
  'turnId',
  'type',
  'data',
  'terminal',
  'createdAt',
] as const;

/** Parse one public event row, refusing anything an envelope cannot name. （公開イベント行を 1 件パースし、エンベロープで表現できないものは拒否する） */
export function parseManagedPublicEventRow(
  value: unknown,
): ManagedPublicEventRow {
  const row = closed(value, PUBLIC_EVENT_ROW_KEYS, 'publicEvent');
  const sequence = assertManagedSessionSequence(
    row.sequence,
    'publicEvent.sequence',
  );
  if (sequence < 1) {
    fail('publicEvent.sequence must start at 1.');
  }
  if (typeof row.terminal !== 'boolean') {
    fail('publicEvent.terminal must be a boolean.');
  }
  // Check the data where the derivation digests it — two levels down, inside
  // the `[row]` list — so a non-JSON or over-deep value is refused here
  // exactly when the derivation would refuse it.
  // data は導出処理がダイジェストするのと同じ位置 — `[row]` リストの内側、2 階層下 — で検査する。
  // これにより JSON でない値や深すぎる値は、導出が拒否するのとまったく同じ条件でここでも拒否される。
  // 【補足】戻り値は捨てており、例外を投げるかどうかだけを利用している。
  managedSessionJsonDigest([{ data: row.data }]);
  return Object.freeze({
    tenantId: assertManagedSessionStableId(
      row.tenantId,
      'publicEvent.tenantId',
    ),
    sessionId: assertManagedSessionStableId(
      row.sessionId,
      'publicEvent.sessionId',
    ),
    sequence,
    eventId: assertManagedSessionStableId(row.eventId, 'publicEvent.eventId'),
    turnId:
      row.turnId === null
        ? null
        : assertManagedSessionStableId(row.turnId, 'publicEvent.turnId'),
    type: assertPublicKind(row.type, 'publicEvent.type'),
    data: row.data,
    terminal: row.terminal,
    createdAt: assertManagedSessionTime(row.createdAt, 'publicEvent.createdAt'),
  });
}

/**
 * The envelope of one committed public event row. The row carries no
 * workspace, so the Session's workspace is passed alongside it; the digest is
 * SHA-256 over the canonical JSON of the one-element list `[row]` — the
 * journal derivation's canonical form, over the nine row fields. A stream
 * reconciliation may later rewrite the row in place, so a receiver that
 * recomputes a different digest reads the row as changed since publication,
 * never as forged.
 *
 * 日本語
 * コミット済み公開イベント行 1 件のエンベロープ。行はワークスペースを持たないので、セッションの
 * ワークスペースを別引数で渡す。ダイジェストは 1 要素リスト `[row]` の正規化 JSON に対する
 * SHA-256 — ジャーナル導出と同じ正規形で、9 つの行フィールドが対象。ストリーム整合処理が後で
 * 行をその場で書き換えることがあるため、受信側で再計算したダイジェストが異なれば
 * 「公開後に変更された行」と解釈し、決して「偽造」とは見なさない。
 *
 * 【補足】最後に parseManagedEventEnvelope() を通すことで、導出結果も受信側と同じ検証に必ず合格することを保証している。
 */
export function managedEventEnvelopeFromPublicEvent(
  row: ManagedPublicEventRow,
  workspaceId: string,
): ManagedPublicEventEnvelope {
  const parsed = parseManagedPublicEventRow(row);
  return parseManagedEventEnvelope({
    v: MANAGED_EVENT_ENVELOPE_FORMAT_VERSION,
    sessionId: parsed.sessionId,
    tenantId: parsed.tenantId,
    workspaceId,
    stream: 'public_event',
    sequence: parsed.sequence,
    eventId: parsed.eventId,
    kind: parsed.type,
    occurredAt: parsed.createdAt,
    payloadRef: {
      digest: managedSessionJsonDigest([
        {
          tenantId: parsed.tenantId,
          sessionId: parsed.sessionId,
          sequence: parsed.sequence,
          eventId: parsed.eventId,
          turnId: parsed.turnId,
          type: parsed.type,
          data: parsed.data,
          terminal: parsed.terminal,
          createdAt: parsed.createdAt,
        },
      ]),
    },
  }) as ManagedPublicEventEnvelope;
}

/** The idempotence key of a parsed envelope: `(tenantId, sessionId,
 * stream, sequence)`.
 * （パース済みエンベロープの冪等性キー `(tenantId, sessionId, stream, sequence)` を返す） */
export function managedEventEnvelopeKey(
  envelope: ManagedEventEnvelope,
): ManagedEventEnvelopeKey {
  return Object.freeze({
    tenantId: envelope.tenantId,
    sessionId: envelope.sessionId,
    stream: envelope.stream,
    sequence: envelope.sequence,
  });
}

/**
 * Redelivery-safe comparison: two parses announce the same committed event
 * when their keys are exactly equal. A broker may redeliver a fact any
 * number of times, and the committed row it identifies cannot change, so
 * equality compares the key (tenant included) and nothing
 * else — differing surroundings with an equal key still name the one fact,
 * and anything unparseable announces nothing.
 *
 * 日本語
 * 再配信に安全な比較: 2 つのパース結果は、キーが完全に一致するとき同じコミット済みイベントを
 * 告知していると見なす。ブローカーは同じ事実を何度でも再配信し得るが、それが指すコミット済み
 * 行は変わらないため、比較するのはキー（テナントを含む）だけ — キーが等しければ周辺の値が
 * 違っても同じ事実を指しており、パースできないものは何も告知していない（= false）。
 *
 * 【補足】keyOf はパース失敗（ManagedSessionRecordError）のみ null に変換し、それ以外の
 * 予期しない例外はそのまま再スローする（バグを握りつぶさないため【推測】）。
 */
export function isManagedEventEnvelopeRedelivered(
  delivered: unknown,
  seen: unknown,
): boolean {
  const keyOf = (candidate: unknown): ManagedEventEnvelopeKey | null => {
    try {
      return managedEventEnvelopeKey(parseManagedEventEnvelope(candidate));
    } catch (error) {
      if (error instanceof ManagedSessionRecordError) return null;
      throw error;
    }
  };
  const left = keyOf(delivered);
  const right = keyOf(seen);
  return (
    left !== null &&
    right !== null &&
    left.tenantId === right.tenantId &&
    left.sessionId === right.sessionId &&
    left.stream === right.stream &&
    left.sequence === right.sequence
  );
}
