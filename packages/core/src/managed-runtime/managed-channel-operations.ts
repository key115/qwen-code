/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネルランタイムの「構築側」の純粋関数群（I/O なし）。
// - 受信イベントの識別子（ingress key / inputId / routeId / セッション作成キー / deliveryId）の導出
// - ルートポリシー・入力エンベロープ・返信のエンコード/デコードと検証
// - モデルに渡す入力テキスト（<channel-message> XML 風）の生成
// - 返信テキストのセグメント分割（planChannelSegments）と切り詰め
// - ルート/配信レコードの各改訂版ボディの組み立て（channelRoute*Body / channelDelivery*Body）
// 実際の書き込みは packages/cli/src/serve/hosted-channel-session.ts がこれらを使って
// commitExtensionRecord へ直列化する。検証側は managed-channel-record.ts。
import { createHash } from 'node:crypto';
import {
  CHANNEL_DELIVERY_MAX_SEGMENTS,
  CHANNEL_ROUTE_SCOPE_KINDS,
  type ChannelDelivery,
  type ChannelDeliveryReceipt,
  type ChannelRoute,
  type ChannelRouteScope,
} from './managed-channel-record.js';
import type { ExtensionRun } from './managed-extension-record.js';
import {
  ManagedSessionRecordError,
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';

// H5b/H5c of #12827: the pure construction side of the channel runtime —
// the ingress identities the control plane and the Harness derive alike,
// the input envelope and reply resources, the route policy pin, and every
// revision body the channel funnel commits. Writers go through the verb
// funnel (packages/cli/src/serve/hosted-channel-session.ts), which
// serializes these builders onto `commitExtensionRecord`. See
// docs/design/2026-10-07-managed-channel-runtime.md.
//
// 日本語
// #12827 の H5b/H5c: チャネルランタイムの純粋な構築側。コントロールプレーンとハーネスが同じように
// 導出する受信（ingress）識別子、入力エンベロープと返信リソース、ルートポリシーの固定（pin）、
// そしてチャネルの漏斗（funnel）がコミットするすべての改訂ボディを扱う。書き込み側は動詞の漏斗
// （packages/cli/src/serve/hosted-channel-session.ts）を経由し、そこでこれらのビルダーが
// `commitExtensionRecord` 上に直列化される。docs/design/2026-10-07-managed-channel-runtime.md を参照。

/** The inbound and outbound bounds of the first channel runtime slice. （チャネルランタイム最初のスライスにおける受信・送信の上限値） */
export const MANAGED_CHANNEL_LIMITS = Object.freeze({
  maxTextChars: 32_000,
  /** The inline resource bound of the hosted Session store. （ホスト型セッションストアのインラインリソース上限） */
  maxEnvelopeBytes: 64 * 1024,
  maxAttachments: 16,
  maxInlineAttachmentBytes: 64 * 1024,
  maxReplyContextBytes: 8 * 1024,
  maxSegmentBytes: 48 * 1024,
  maxSegments: CHANNEL_DELIVERY_MAX_SEGMENTS,
  /**
   * The segment-text budget one `claim_delivery` answer may carry. The
   * control plane reads that answer through a 1 MiB JSON response cap, so a
   * claim returns only the leading unreceipted segments that fit this budget
   * (with room left for the reply and the delivery record) and the adapter
   * re-claims the rest after each receipt. Kept well under the cap even for
   * escape-heavy text; a single segment always fits.
   *
   * 日本語
   * 1 回の `claim_delivery` 応答が運べるセグメント本文の予算。コントロールプレーンはその応答を
   * 1 MiB の JSON 応答上限で読むため、claim はこの予算に収まる先頭の未受領セグメントだけを返し
   * （返信本体と配信レコードの分の余裕を残す）、アダプターは受領のたびに残りを再 claim する。
   * エスケープの多いテキストでも上限を十分下回るよう設定されており、単一セグメントは必ず収まる。
   */
  maxClaimTextBytes: 512 * 1024,
  maxSubjectChars: 200,
} as const);

/** The `source` of every channel input, as the wake scheduler admits it. （すべてのチャネル入力の `source` 値。ウェイクスケジューラーが受け付ける形） */
export const CHANNEL_INPUT_SOURCE = 'channel';

// 【補足】チャネル関連で publish する永続リソースの種別名。
export const CHANNEL_RESOURCE_KINDS = Object.freeze({
  policy: 'managed-channel-policy',
  input: 'managed-input',
  attachment: 'managed-channel-attachment',
  reply: 'managed-channel-reply',
  segment: 'managed-channel-segment',
} as const);

// 【補足】ハッシュ入力の区切りに NUL 文字を使う。値自体に NUL を禁止（assertNoSeparator）することで、
// 連結の曖昧さ（"ab"+"c" と "a"+"bc" の衝突）を防ぐ。
const SEPARATOR = '\u0000';

function sha256(parts: ReadonlyArray<string | number>): string {
  return createHash('sha256')
    .update(parts.map(String).join(SEPARATOR), 'utf8')
    .digest('hex');
}

function fail(message: string): never {
  throw new ManagedSessionRecordError(message);
}

function assertNoSeparator(value: string, label: string): string {
  if (value.length === 0 || value.includes(SEPARATOR)) {
    fail(`${label} must be non-empty and hold no NUL.`);
  }
  return value;
}

function positive(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail(`${label} must be a positive integer.`);
  }
  return value;
}

/** The four-part ingress identity of one platform event (H5 decision 2). （1 つのプラットフォームイベントの受信識別子（H5 決定事項 2）） */
// 【注意: 実装との差異】フィールド数は 5（tenantId, channelInstanceId, accountGeneration,
// platformEventId, semanticRevision）で、コメントの "four-part" と一致しない
// （tenantId を範囲として別扱いしている可能性あり【推測】）。
export interface ChannelIngressIdentity {
  readonly tenantId: string;
  readonly channelInstanceId: string;
  readonly accountGeneration: number;
  readonly platformEventId: string;
  readonly semanticRevision: number;
}

/**
 * The V47 `route_key`: sha256 over the tenant, the instance, the account
 * generation, the platform event and the semantic revision, NUL-joined —
 * the exact derivation of `ChannelRouteRepository.routeKey` in Java.
 *
 * 日本語
 * V47 の `route_key`: テナント、インスタンス、アカウント世代、プラットフォームイベント、意味的改訂番号を
 * NUL で連結して sha256 したもの。Java の `ChannelRouteRepository.routeKey` と完全に同じ導出。
 */
export function channelIngressKey(identity: ChannelIngressIdentity): string {
  return sha256([
    assertNoSeparator(identity.tenantId, 'tenantId'),
    assertNoSeparator(identity.channelInstanceId, 'channelInstanceId'),
    positive(identity.accountGeneration, 'accountGeneration'),
    assertNoSeparator(identity.platformEventId, 'platformEventId'),
    positive(identity.semanticRevision, 'semanticRevision'),
  ]);
}

/** A provider redelivery derives the same input id; two events never do. （プロバイダーの再配送は同じ入力 ID を導き、別々の 2 イベントが同じ ID になることはない） */
// 【補足】これにより Webhook の重複配送を冪等に処理できる。
export function channelInputId(identity: ChannelIngressIdentity): string {
  return `chin-${channelIngressKey(identity)}`;
}

/** The route chain identity: the scope, never the generation (decision 3). （ルートチェーンの識別子: スコープから導き、世代は含めない（決定事項 3）） */
// 【補足】世代を含めないので、アカウントの鍵更新（ロールオーバー）後も同じルート（同じセッション）が続く。
export function channelRouteId(params: {
  readonly channelInstanceId: string;
  readonly accountId: string;
  readonly scope: ChannelRouteScope;
}): string {
  return `chrt-${sha256([
    assertNoSeparator(params.channelInstanceId, 'channelInstanceId'),
    assertNoSeparator(params.accountId, 'accountId'),
    params.scope.kind,
    params.scope.senderId ?? '',
    params.scope.chatId ?? '',
    params.scope.threadId ?? '',
  ])}`;
}

/** The idempotency key of the route's Session creation (decision 4). （ルートのセッション作成の冪等性キー（決定事項 4）） */
export function channelSessionCreationKey(params: {
  readonly tenantId: string;
  readonly channelInstanceId: string;
  readonly routeId: string;
}): string {
  return `chcr-${sha256([
    assertNoSeparator(params.tenantId, 'tenantId'),
    assertNoSeparator(params.channelInstanceId, 'channelInstanceId'),
    assertNoSeparator(params.routeId, 'routeId'),
  ])}`;
}

/** One reply per input turn; a resend opens its own chain beside it. （入力ターンごとに返信は 1 つ。再送はその隣に独自のチェーンを開く） */
export function channelDeliveryId(inputId: string): string {
  return `${inputId}:reply`;
}

// 【補足】再送用の deliveryId。例: `chin-...:reply:r1`。
export function channelResendDeliveryId(
  deliveryId: string,
  attempt: number,
): string {
  return `${deliveryId}:r${positive(attempt, 'attempt')}`;
}

// 【補足】送信者ポリシー: allowlist（許可リストのみ）/ open（誰でも）/ disabled（受け付けない）。
// ディスパッチモード: followup（実行中ターンの後に追加入力として処理）/ steer（実行中ターンに割り込んで
// 方向修正）【推測】。
export const CHANNEL_SENDER_POLICIES = [
  'allowlist',
  'open',
  'disabled',
] as const;
export const CHANNEL_DISPATCH_MODES = ['followup', 'steer'] as const;

/** The `policyRef` content: the admission configuration pinned per route. （`policyRef` の中身: ルートごとに固定される受け入れ設定） */
export interface ChannelPolicy {
  readonly adapter: string;
  readonly senderPolicy: (typeof CHANNEL_SENDER_POLICIES)[number];
  readonly allowedSenders: readonly string[];
  readonly dispatchMode: (typeof CHANNEL_DISPATCH_MODES)[number];
}

function plainObject(value: unknown, label: string): Record<string, unknown> {
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    fail(`${label} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

// 【補足】キー集合がちょうど keys と一致するか（順不同）を検証する。
function exactKeys(
  record: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): void {
  const present = Object.keys(record).sort();
  if (present.join(',') !== [...keys].sort().join(',')) {
    fail(`${label} must have exactly the keys ${keys.join(', ')}.`);
  }
}

function parseJson(bytes: Buffer, label: string): unknown {
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    fail(`${label} must be JSON.`);
  }
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.length > max) {
    fail(`${label} must be text of at most ${max} characters.`);
  }
  return value;
}

function nullableText(
  value: unknown,
  label: string,
  max: number,
): string | null {
  return value === null ? null : text(value, label, max);
}

// 【補足】エンコード時もいったん検証（decode）を通すことで、不正なポリシーを保存しないようにしている。
export function encodeChannelPolicy(policy: ChannelPolicy): Buffer {
  return Buffer.from(JSON.stringify(decodeChannelPolicyValue(policy)), 'utf8');
}

export function decodeChannelPolicy(bytes: Buffer): ChannelPolicy {
  return decodeChannelPolicyValue(parseJson(bytes, 'Channel policy'));
}

/** A policy as a request carries it, before it is pinned as a resource. （リソースとして固定される前の、リクエストに含まれる形のポリシーを検証する） */
export function assertChannelPolicy(value: unknown): ChannelPolicy {
  return decodeChannelPolicyValue(value);
}

function decodeChannelPolicyValue(value: unknown): ChannelPolicy {
  const record = plainObject(value, 'Channel policy');
  exactKeys(
    record,
    ['adapter', 'senderPolicy', 'allowedSenders', 'dispatchMode'],
    'Channel policy',
  );
  const adapter = text(record['adapter'], 'Channel policy adapter', 64);
  if (!/^[a-z][a-z0-9-]*$/.test(adapter)) {
    fail('Channel policy adapter must be a lowercase identifier.');
  }
  const senderPolicy = record['senderPolicy'];
  if (!(CHANNEL_SENDER_POLICIES as readonly unknown[]).includes(senderPolicy)) {
    fail('Channel policy senderPolicy must be allowlist, open or disabled.');
  }
  const dispatchMode = record['dispatchMode'];
  if (!(CHANNEL_DISPATCH_MODES as readonly unknown[]).includes(dispatchMode)) {
    fail('Channel policy dispatchMode must be followup or steer.');
  }
  const senders = record['allowedSenders'];
  if (
    !Array.isArray(senders) ||
    senders.length > 1024 ||
    !senders.every((sender) => typeof sender === 'string' && sender.length > 0)
  ) {
    fail('Channel policy allowedSenders must list sender identities.');
  }
  return Object.freeze({
    adapter,
    senderPolicy: senderPolicy as ChannelPolicy['senderPolicy'],
    allowedSenders: Object.freeze([...(senders as string[])]),
    dispatchMode: dispatchMode as ChannelPolicy['dispatchMode'],
  });
}

export interface ChannelAttachmentStaged {
  readonly fileName: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly digest: string;
  readonly ref: ManagedSessionDurableRef;
}

/** An attachment beyond the inline bound: listed, never silently dropped. （インライン上限を超えた添付: 一覧には載せ、黙って捨てることはしない） */
export interface ChannelAttachmentOmitted {
  readonly fileName: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly digest: string;
  readonly omitted: 'too_large';
}

// 【補足】判別可能ユニオン（discriminated union）。`'omitted' in attachment` で
// どちらの型かを絞り込める（Java の instanceof による分岐に相当）。
export type ChannelAttachment =
  | ChannelAttachmentStaged
  | ChannelAttachmentOmitted;

/**
 * The `contentRef` content of a channel input: everything the turn and the
 * reply need, committed with the input and immutable afterwards. The route
 * pin names the binding revision the reply must go back through.
 *
 * 日本語
 * チャネル入力の `contentRef` の中身: ターンと返信に必要なものすべて。入力と一緒にコミットされ、
 * 以後は不変。ルートの固定値（routeId/routeRevision）は、返信が通るべきバインディング改訂を示す。
 */
export interface ChannelInputEnvelope {
  readonly channelInstanceId: string;
  readonly accountId: string;
  readonly accountGeneration: number;
  readonly platformEventId: string;
  readonly semanticRevision: number;
  readonly routeId: string;
  readonly routeRevision: number;
  readonly senderId: string;
  readonly chatId: string | null;
  readonly threadId: string | null;
  /** Untrusted presentation metadata (a subject line); never authority. （信頼できない表示用メタデータ（件名）。権限の根拠には決して使わない） */
  readonly subject: string | null;
  readonly text: string;
  readonly attachments: readonly ChannelAttachment[];
  /** Adapter-opaque reply addressing, bounded JSON; echoed into the reply. （アダプター固有で中身を解釈しない返信宛先情報。サイズ制限付き JSON で、返信にそのまま引き継がれる） */
  readonly replyContext: unknown;
}

const ENVELOPE_KEYS = [
  'channelInstanceId',
  'accountId',
  'accountGeneration',
  'platformEventId',
  'semanticRevision',
  'routeId',
  'routeRevision',
  'senderId',
  'chatId',
  'threadId',
  'subject',
  'text',
  'attachments',
  'replyContext',
] as const;

const DIGEST = /^[a-f0-9]{64}$/;

// 【補足】添付 1 件を検証する。omitted 付きなら「大きすぎて省略」、そうでなければ ref 付きで
// ref の digest/byteLength が添付の申告値と一致することを確認する。
function parseAttachment(value: unknown, index: number): ChannelAttachment {
  const label = `attachments[${index}]`;
  const record = plainObject(value, label);
  const common = {
    fileName: text(record['fileName'], `${label}.fileName`, 128),
    mimeType: text(record['mimeType'], `${label}.mimeType`, 128),
    byteLength: record['byteLength'],
    digest: record['digest'],
  };
  if (
    !Number.isSafeInteger(common.byteLength) ||
    (common.byteLength as number) < 0 ||
    typeof common.digest !== 'string' ||
    !DIGEST.test(common.digest)
  ) {
    fail(`${label} must carry a byte length and a sha256 digest.`);
  }
  if ('omitted' in record) {
    exactKeys(
      record,
      ['fileName', 'mimeType', 'byteLength', 'digest', 'omitted'],
      label,
    );
    if (record['omitted'] !== 'too_large') {
      fail(`${label}.omitted must be too_large.`);
    }
    return Object.freeze({
      ...(common as Omit<ChannelAttachmentOmitted, 'omitted'>),
      omitted: 'too_large',
    });
  }
  exactKeys(
    record,
    ['fileName', 'mimeType', 'byteLength', 'digest', 'ref'],
    label,
  );
  const ref = assertManagedSessionDurableRef(
    record['ref'] as ManagedSessionJsonValue,
    `${label}.ref`,
  );
  if (ref.digest !== common.digest || ref.byteLength !== common.byteLength) {
    fail(`${label} must describe the bytes its reference names.`);
  }
  return Object.freeze({
    ...(common as Omit<ChannelAttachmentStaged, 'ref'>),
    ref: Object.freeze(ref),
  });
}

// 【補足】入力エンベロープ全体の検証。各 ID の長さ・NUL 禁止・正の整数、添付数、
// replyContext のバイト数などをチェックし、凍結したオブジェクトを返す。
function decodeEnvelopeValue(value: unknown): ChannelInputEnvelope {
  const record = plainObject(value, 'Channel input envelope');
  exactKeys(record, ENVELOPE_KEYS, 'Channel input envelope');
  const attachments = record['attachments'];
  if (
    !Array.isArray(attachments) ||
    attachments.length > MANAGED_CHANNEL_LIMITS.maxAttachments
  ) {
    fail(
      `Channel input attachments must number at most ${MANAGED_CHANNEL_LIMITS.maxAttachments}.`,
    );
  }
  const replyContext = record['replyContext'];
  if (
    Buffer.byteLength(JSON.stringify(replyContext ?? null), 'utf8') >
    MANAGED_CHANNEL_LIMITS.maxReplyContextBytes
  ) {
    fail(
      `Channel reply context exceeds ${MANAGED_CHANNEL_LIMITS.maxReplyContextBytes} bytes (byte_limit).`,
    );
  }
  const envelope: ChannelInputEnvelope = {
    channelInstanceId: assertNoSeparator(
      text(record['channelInstanceId'], 'channelInstanceId', 128),
      'channelInstanceId',
    ),
    accountId: assertNoSeparator(
      text(record['accountId'], 'accountId', 256),
      'accountId',
    ),
    accountGeneration: positive(
      record['accountGeneration'] as number,
      'accountGeneration',
    ),
    platformEventId: assertNoSeparator(
      text(record['platformEventId'], 'platformEventId', 512),
      'platformEventId',
    ),
    semanticRevision: positive(
      record['semanticRevision'] as number,
      'semanticRevision',
    ),
    routeId: text(record['routeId'], 'routeId', 512),
    routeRevision: positive(record['routeRevision'] as number, 'routeRevision'),
    senderId: text(record['senderId'], 'senderId', 256),
    chatId: nullableText(record['chatId'], 'chatId', 256),
    threadId: nullableText(record['threadId'], 'threadId', 256),
    subject: nullableText(
      record['subject'],
      'subject',
      MANAGED_CHANNEL_LIMITS.maxSubjectChars,
    ),
    text: text(record['text'], 'text', MANAGED_CHANNEL_LIMITS.maxTextChars),
    attachments: Object.freeze(
      (attachments as unknown[]).map((entry, index) =>
        parseAttachment(entry, index),
      ),
    ),
    replyContext: replyContext === undefined ? null : replyContext,
  };
  return Object.freeze(envelope);
}

export function encodeChannelInputEnvelope(
  envelope: ChannelInputEnvelope,
): Buffer {
  const bytes = Buffer.from(
    JSON.stringify(decodeEnvelopeValue(envelope)),
    'utf8',
  );
  if (bytes.byteLength > MANAGED_CHANNEL_LIMITS.maxEnvelopeBytes) {
    fail(
      `Channel input envelope exceeds ${MANAGED_CHANNEL_LIMITS.maxEnvelopeBytes} bytes (byte_limit).`,
    );
  }
  return bytes;
}

export function decodeChannelInputEnvelope(
  bytes: Buffer,
): ChannelInputEnvelope {
  return decodeEnvelopeValue(parseJson(bytes, 'Channel input envelope'));
}

// 【補足】ユーザー由来の文字列で XML 風タグが壊されたり偽装されたりしないようにエスケープする
// （プロンプトインジェクション対策の一部）。
function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * The model-facing text of one channel input. The subject and the sender
 * are untrusted presentation; the route decided the authority already.
 *
 * 日本語
 * 1 つのチャネル入力の、モデル向けテキスト。件名と送信者は信頼できない表示情報であり、
 * 権限はすでにルート側で決定済み。
 * 【補足】出力例:
 *   <channel-message>
 *   <channel>inst-1</channel>
 *   <sender>U123</sender>
 *   <platform-event-id>ev-1</platform-event-id>
 *   <text>こんにちは</text>
 *   </channel-message>
 */
export function channelInputText(envelope: ChannelInputEnvelope): string {
  const lines = [
    '<channel-message>',
    `<channel>${escapeXml(envelope.channelInstanceId)}</channel>`,
    `<sender>${escapeXml(envelope.senderId)}</sender>`,
    `<platform-event-id>${escapeXml(envelope.platformEventId)}</platform-event-id>`,
  ];
  if (envelope.subject !== null) {
    lines.push(
      `<subject untrusted="true">${escapeXml(envelope.subject)}</subject>`,
    );
  }
  if (envelope.attachments.length > 0) {
    lines.push('<attachments>');
    for (const attachment of envelope.attachments) {
      const status =
        'omitted' in attachment
          ? ' omitted="too_large"'
          : ` resource="${escapeXml(attachment.ref.resourceId)}"`;
      lines.push(
        `<attachment name="${escapeXml(attachment.fileName)}" type="${escapeXml(attachment.mimeType)}" bytes="${attachment.byteLength}" sha256="${attachment.digest}"${status}/>`,
      );
    }
    lines.push('</attachments>');
  }
  lines.push(`<text>${escapeXml(envelope.text)}</text>`, '</channel-message>');
  return lines.join('\n');
}

/** The `contentRef` content of a delivery: the formal reply. （配信の `contentRef` の中身: 正式な返信） */
export interface ChannelReply {
  readonly text: string;
  readonly replyContext: unknown;
}

export function encodeChannelReply(reply: ChannelReply): Buffer {
  return Buffer.from(
    JSON.stringify({ text: reply.text, replyContext: reply.replyContext }),
    'utf8',
  );
}

export function decodeChannelReply(bytes: Buffer): ChannelReply {
  const record = plainObject(
    parseJson(bytes, 'Channel reply'),
    'Channel reply',
  );
  exactKeys(record, ['text', 'replyContext'], 'Channel reply');
  if (typeof record['text'] !== 'string')
    fail('Channel reply text is missing.');
  return Object.freeze({
    text: record['text'],
    replyContext: record['replyContext'],
  });
}

// 【補足】セグメントサイズ超過で切り詰めたときに末尾へ付ける通知文（ユーザーに見える文字列）。
const TRUNCATION_NOTICE =
  '\n\n[Reply truncated because it exceeded the channel segment size limit.]';

/** The notice a truncation appends, exported so further shrinks keep it. （切り詰め時に付加する通知文。さらに縮める処理でも保持できるよう export している） */
export const CHANNEL_TRUNCATION_NOTICE = TRUNCATION_NOTICE;

const CAPACITY_NOTICE =
  '\n\n[Reply truncated because it exceeded the channel delivery segment capacity.]';

/**
 * The notice the segment-count overflow appends: the answer exceeded the
 * whole delivery's capacity, not any one segment's size. Exported so the
 * reply envelope-shrink recognizes and strips it like the size notice.
 *
 * 日本語
 * セグメント数の超過時に付加する通知文: 個々のセグメントのサイズではなく、配信全体の容量を
 * 超えたことを示す。返信エンベロープを縮める処理がサイズ通知と同様に認識・除去できるよう export している。
 */
export const CHANNEL_CAPACITY_NOTICE = CAPACITY_NOTICE;

/**
 * Cuts text at a code-point boundary under a UTF-8 byte budget and keeps
 * the given notice; within the budget the text returns unchanged.
 *
 * 日本語
 * UTF-8 のバイト予算以内になるよう、コードポイント境界でテキストを切り、指定の通知文を付ける。
 * 予算内ならテキストをそのまま返す。
 * 【補足】`(byte & 0xc0) === 0x80` は UTF-8 の継続バイト（10xxxxxx）の判定。継続バイトの位置で
 * 切らないよう、先頭バイトまで戻ってから切る。
 */
export function truncateChannelTextUtf8(
  text: string,
  maxBytes: number,
  notice: string = TRUNCATION_NOTICE,
): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength <= maxBytes) {
    return text;
  }
  const limit = Math.max(0, maxBytes - Buffer.byteLength(notice, 'utf8'));
  let end = limit;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8') + notice;
}

/**
 * The email plan: ordered segments under the per-segment byte bound. A
 * reply that fits one segment plans one, unchanged; a longer reply splits
 * into up to maxSegments pieces, preferring a line end within the byte
 * budget when the remainder still fits the remaining segment budget and
 * falling back to a code-point boundary otherwise. A reply within
 * maxSegments * maxSegmentBytes is kept whole up to code-point alignment:
 * the back-off leaves at most 3 bytes of slack per full-width piece, so an
 * adversarial mixed-width input at exactly the capacity can still overflow
 * by that slack plus the notice room, visibly marked (uniform-width text
 * never drifts). A reply past that capacity drops its tail, and the last
 * kept piece carries the truncation notice. A provider with cards or threads
 * supplies its own plan against the same segment contract.
 *
 * 日本語
 * メール向けの分割計画: セグメントごとのバイト上限以下に収めた順序付きセグメント列。1 セグメントに
 * 収まる返信はそのまま 1 つで計画する。長い返信は最大 maxSegments 個に分割し、残りが残りの
 * セグメント予算に収まる場合はバイト予算内の行末で切ることを優先し、そうでなければコードポイント境界で
 * 切る。maxSegments * maxSegmentBytes 以内の返信は、コードポイント境界への調整を除き全体が保持される:
 * 後退によって全幅のピースごとに最大 3 バイトの余りが出るため、ちょうど容量ぴったりの悪意ある混在幅入力は
 * その余り分と通知文の分だけ溢れうるが、その場合は目に見える形で印が付く（幅が均一なテキストではずれない）。
 * 容量を超える返信は末尾を捨て、最後に残したピースに切り詰め通知を付ける。カードやスレッドを持つ
 * プロバイダーは、同じセグメント契約に従って独自の計画を供給する。
 * 【補足】呼び出し元: packages/cli/src/serve/hosted-channel-session.ts。
 */
export function planChannelSegments(text: string): readonly string[] {
  const maxBytes = MANAGED_CHANNEL_LIMITS.maxSegmentBytes;
  const maxSegments = MANAGED_CHANNEL_LIMITS.maxSegments;
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength <= maxBytes) {
    return Object.freeze([text]);
  }
  const pieces: string[] = [];
  let offset = 0;
  while (offset < bytes.byteLength && pieces.length < maxSegments) {
    if (bytes.byteLength - offset <= maxBytes) {
      pieces.push(bytes.subarray(offset).toString('utf8'));
      offset = bytes.byteLength;
      break;
    }
    let end = offset + maxBytes;
    const newline = bytes.lastIndexOf(0x0a, end - 1);
    // A line-end cut is taken only when it is worth a segment slot and the
    // bytes after it still fit the remaining segment budget. The fill floor
    // rejects a newline at (or a couple of bytes past) the window start, which
    // would otherwise emit a 1-2 byte segment — its own publish, claim entry
    // and provider message — but stays low enough to accept a real paragraph
    // break a KiB or more into the window instead of cutting mid-word. The
    // capacity check rejects a cut that would spend the 64-segment count below
    // the nominal byte capacity on long-line input. Either failure falls back
    // to the full-width cut, which keeps the whole byte capacity reachable.
    // 行末での切断は、セグメント 1 枠を使う価値があり、かつその後ろのバイトが残りのセグメント予算に
    // 収まる場合に限って採用する。充填量の下限は、ウィンドウ先頭（またはその 1〜2 バイト後）にある改行を
    // 拒否する。そうしないと 1〜2 バイトのセグメント（それぞれに publish、claim エントリ、
    // プロバイダーメッセージが発生する）が出てしまう。一方で下限は十分低く、ウィンドウ内 1 KiB 以上
    // 先にある本物の段落区切りは受け入れ、単語の途中で切ることを避ける。容量チェックは、長い行の
    // 入力で 64 セグメントの枠を名目上のバイト容量より前に使い切ってしまう切断を拒否する。どちらかに
    // 失敗したら全幅での切断に戻り、バイト容量全体を使えるようにする。
    const fill = newline + 1 - offset;
    const roomForRest = (maxSegments - pieces.length - 1) * maxBytes;
    if (fill > 1024 && bytes.byteLength - (newline + 1) <= roomForRest) {
      end = newline + 1;
    } else {
      while (end > offset && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    }
    pieces.push(bytes.subarray(offset, end).toString('utf8'));
    offset = end;
  }
  if (offset < bytes.byteLength) {
    const last = pieces.length - 1;
    pieces[last] = truncateChannelTextUtf8(
      pieces[last]! + CAPACITY_NOTICE,
      maxBytes,
      CAPACITY_NOTICE,
    );
  }
  return Object.freeze(pieces);
}

// 【補足】ルート用の初期実行状態（admitted、effectId=routeId のみ）。
function routeRun(routeId: string): ExtensionRun {
  return Object.freeze({
    state: 'admitted',
    reason: null,
    definition: null,
    executionCallId: null,
    effectId: routeId,
    dispatchId: null,
    deliveryId: null,
    execution: null,
    runtime: null,
    delivery: null,
  });
}

// 【補足】リクエストから来たスコープの形だけを検証する。kind ごとの ID の組み合わせ検査は
// managed-channel-record.ts の parseScope（レコード検証時）で行われる。
export function assertChannelRouteScope(value: unknown): ChannelRouteScope {
  const record = plainObject(value, 'Channel route scope');
  exactKeys(record, ['kind', 'senderId', 'chatId', 'threadId'], 'scope');
  if (
    !(CHANNEL_ROUTE_SCOPE_KINDS as readonly unknown[]).includes(record['kind'])
  ) {
    fail(
      'Channel route scope kind must be user, chat_thread, thread or single.',
    );
  }
  return Object.freeze({
    kind: record['kind'] as ChannelRouteScope['kind'],
    senderId: nullableText(record['senderId'], 'scope.senderId', 256),
    chatId: nullableText(record['chatId'], 'scope.chatId', 256),
    threadId: nullableText(record['threadId'], 'scope.threadId', 256),
  });
}

/** Revision 1 of a route: the binding opened with its first input. （ルートの改訂 1: 最初の入力とともに開かれるバインディング） */
export function channelRouteOpenBody(params: {
  readonly routeId: string;
  readonly channelInstanceId: string;
  readonly accountId: string;
  readonly accountGeneration: number;
  readonly rootSessionId: string;
  readonly sessionId: string;
  readonly scope: ChannelRouteScope;
  readonly policyRef: ManagedSessionDurableRef;
}): ChannelRoute {
  return Object.freeze({
    routeId: params.routeId,
    channelInstanceId: params.channelInstanceId,
    accountId: params.accountId,
    accountGeneration: positive(params.accountGeneration, 'accountGeneration'),
    routeRevision: 1,
    rootSessionId: params.rootSessionId,
    sessionId: params.sessionId,
    scope: params.scope,
    policyRef: params.policyRef,
    run: routeRun(params.routeId),
  });
}

/**
 * A provider re-key: the next binding revision pins the newer generation.
 * An older generation is refused here, before anything is published.
 *
 * 日本語
 * プロバイダー側の鍵更新: 次のバインディング改訂で新しい世代を固定する。
 * 古い世代は、何かを publish する前にここで拒否する。
 */
export function channelRouteRolloverBody(
  previous: ChannelRoute,
  params: {
    readonly accountGeneration: number;
    readonly policyRef?: ManagedSessionDurableRef;
  },
): ChannelRoute {
  if (
    positive(params.accountGeneration, 'accountGeneration') <=
    previous.accountGeneration
  ) {
    fail(
      `Channel route ${previous.routeId} cannot roll its generation back to ${params.accountGeneration} (channel_generation_stale).`,
    );
  }
  return Object.freeze({
    ...previous,
    accountGeneration: params.accountGeneration,
    routeRevision: previous.routeRevision + 1,
    policyRef: params.policyRef ?? previous.policyRef,
  });
}

// 【補足】配信用の実行状態を作る。state は run 全体の状態、line は配信ラインの状態
// （チャネル配信では planned/sending/partial/delivered/unknown/rejected/cancelled を使う。
// 型としては managed-extension-record.ts の DELIVERY_STATES 全体）。
// NonNullable<T> は T から null/undefined を除く型。
function deliveryRun(
  deliveryId: string,
  state: ExtensionRun['state'],
  line: NonNullable<ExtensionRun['delivery']>['state'],
): ExtensionRun {
  return Object.freeze({
    state,
    reason: null,
    definition: null,
    executionCallId: null,
    effectId: deliveryId,
    dispatchId: null,
    deliveryId,
    execution: null,
    runtime: null,
    delivery: Object.freeze({ target: 'channel' as const, state: line }),
  });
}

/** Revision 1 of a delivery: the plan, before any send. （配信の改訂 1: 送信前の計画） */
export function channelDeliveryPlanBody(params: {
  readonly deliveryId: string;
  readonly routeId: string;
  readonly routeRevision: number;
  readonly sourceTurnId: string;
  readonly contentRef: ManagedSessionDurableRef;
  readonly segments: ReadonlyArray<{
    readonly segmentId: string;
    readonly contentRef: ManagedSessionDurableRef;
  }>;
}): ChannelDelivery {
  if (
    params.segments.length < 1 ||
    params.segments.length > MANAGED_CHANNEL_LIMITS.maxSegments
  ) {
    fail(
      `Channel delivery plans 1 to ${MANAGED_CHANNEL_LIMITS.maxSegments} segments.`,
    );
  }
  return Object.freeze({
    deliveryId: params.deliveryId,
    routeId: params.routeId,
    routeRevision: positive(params.routeRevision, 'routeRevision'),
    sourceTurnId: params.sourceTurnId,
    contentRef: params.contentRef,
    segments: Object.freeze(
      params.segments.map((segment, ordinal) =>
        Object.freeze({
          segmentId: segment.segmentId,
          ordinal,
          contentRef: segment.contentRef,
          receipt: null,
        }),
      ),
    ),
    cancelRequested: false,
    run: deliveryRun(params.deliveryId, 'admitted', 'planned'),
  });
}

// 【補足】前の版をコピーし、一部変更（changes）と新しい実行状態を適用した次の版を作る。
function withRun(
  previous: ChannelDelivery,
  state: ExtensionRun['state'],
  line: NonNullable<ExtensionRun['delivery']>['state'],
  changes: Partial<Pick<ChannelDelivery, 'segments' | 'cancelRequested'>> = {},
): ChannelDelivery {
  return Object.freeze({
    ...previous,
    ...changes,
    run: deliveryRun(previous.deliveryId, state, line),
  });
}

/** The dispatcher claimed the delivery (or resumed a partial one). （ディスパッチャーが配信を claim した（または部分配信を再開した）） */
export function channelDeliverySendingBody(
  previous: ChannelDelivery,
): ChannelDelivery {
  return withRun(previous, 'running', 'sending');
}

// 【補足】受領（receipt）のある＝送信済みと証明されたセグメント数。
export function channelDeliveryProvenSegments(
  delivery: ChannelDelivery,
): number {
  return delivery.segments.filter((segment) => segment.receipt !== null).length;
}

/**
 * The provider accepted one segment. The last receipt settles the run as
 * delivered; an earlier one leaves the rest outstanding as partial.
 *
 * 日本語
 * プロバイダーがセグメントを 1 つ受け付けた。最後の受領で run は delivered として確定し、
 * それより前の受領では残りを未処理のまま partial とする。
 */
export function channelDeliveryReceiptBody(
  previous: ChannelDelivery,
  ordinal: number,
  receipt: ChannelDeliveryReceipt,
): ChannelDelivery {
  const segment = previous.segments[ordinal];
  if (segment === undefined) {
    fail(`Channel delivery ${previous.deliveryId} has no segment ${ordinal}.`);
  }
  if (segment.receipt !== null) {
    fail(
      `Channel delivery segment ${segment.segmentId} already has a receipt.`,
    );
  }
  const segments = previous.segments.map((entry, index) =>
    index === ordinal ? Object.freeze({ ...entry, receipt }) : entry,
  );
  const settled = segments.filter((entry) => entry.receipt !== null).length;
  const complete = settled === segments.length;
  return withRun(
    previous,
    complete
      ? 'settled'
      : previous.run.state === 'waiting'
        ? 'waiting'
        : 'running',
    complete ? 'delivered' : 'partial',
    { segments: Object.freeze(segments) },
  );
}

/** A send whose outcome cannot be proven: the provider may hold it. （結果を証明できない送信: プロバイダー側が受け取っている可能性がある） */
// 【補足】例: タイムアウトや接続断。二重送信を避けるため自動再送はせず unknown で待機する。
export function channelDeliveryUnknownBody(
  previous: ChannelDelivery,
): ChannelDelivery {
  return withRun(previous, 'waiting', 'unknown');
}

/** A definitive provider refusal of the outstanding segments. （未送信セグメントに対するプロバイダーの確定的な拒否） */
export function channelDeliveryRejectedBody(
  previous: ChannelDelivery,
): ChannelDelivery {
  return withRun(previous, 'failed', 'rejected');
}

/** A cancel was requested; set once, never cleared. （キャンセルが要求された。一度立てたら解除しない） */
export function channelDeliveryCancelRequestedBody(
  previous: ChannelDelivery,
): ChannelDelivery {
  return Object.freeze({ ...previous, cancelRequested: true });
}

/** A planned delivery that never dispatched settles cancelled. （一度もディスパッチされなかった計画済み配信は cancelled で確定する） */
export function channelDeliveryCancelledBody(
  previous: ChannelDelivery,
): ChannelDelivery {
  if (previous.run.delivery?.state !== 'planned') {
    fail(
      `Channel delivery ${previous.deliveryId} is ${previous.run.delivery?.state} and can no longer be cancelled.`,
    );
  }
  return withRun(previous, 'cancelled', 'cancelled', { cancelRequested: true });
}

/** The delivery states an explicit resend may be opened from. （明示的な再送を開始できる配信状態か） */
export function channelDeliveryResendable(delivery: ChannelDelivery): boolean {
  const state = delivery.run.delivery?.state;
  return (
    (state === 'unknown' || state === 'rejected') &&
    channelDeliveryProvenSegments(delivery) < delivery.segments.length
  );
}

/**
 * An explicit resend: a new chain carrying only the segments the provider
 * never provably accepted, renumbered densely, identities kept. The
 * original record stays as it is (decision 11).
 *
 * 日本語
 * 明示的な再送: プロバイダーが受け付けたと証明できなかったセグメントだけを運ぶ新しいチェーン。
 * 番号は詰めて振り直し、識別子（segmentId）は維持する。元のレコードはそのまま残す（決定事項 11）。
 */
export function channelDeliveryResendBody(
  previous: ChannelDelivery,
  deliveryId: string,
): ChannelDelivery {
  if (!channelDeliveryResendable(previous)) {
    fail(
      `Channel delivery ${previous.deliveryId} is ${previous.run.delivery?.state} and cannot be resent.`,
    );
  }
  return channelDeliveryPlanBody({
    deliveryId,
    routeId: previous.routeId,
    routeRevision: previous.routeRevision,
    sourceTurnId: previous.sourceTurnId,
    contentRef: previous.contentRef,
    segments: previous.segments
      .filter((segment) => segment.receipt === null)
      .map((segment) => ({
        segmentId: segment.segmentId,
        contentRef: segment.contentRef,
      })),
  });
}
