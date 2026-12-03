/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * What crosses a peer connection: the auth line that opens it, and the
 * frames after it.
 *
 * One JSON object per line. Every field is checked on arrival, because the
 * process at the other end is only as trustworthy as anything else running
 * as this user. A value of the wrong shape is dropped rather than reported:
 * a newer peer is then merely partly unintelligible, never fatal.
 *
 * 日本語
 * ピア接続（peer connection）上を流れるもの: 接続の最初に送る認証行（auth line）と、その後のフレーム群。
 *
 * 1 行に 1 つの JSON オブジェクト（いわゆる JSON Lines / NDJSON）。相手側のプロセスは、
 * このユーザーとして動く他の何かと同程度にしか信用できないので、到着時にすべてのフィールドを検査する。
 * 形の合わない値はエラー報告せずに捨てる。そうすれば、新しいバージョンのピアが相手でも
 * 「一部が理解できない」だけで済み、致命的にはならない（前方互換性）。
 *
 * 【補足】このファイルの役割: プロトコルの「電文フォーマット」層。
 *   - 送信側: buildAuthLine() / buildUserFrame() / encodePeerFrame() → client.ts の sendPeerFrame() が書き込む
 *   - 受信側: inbox.ts が 1 行ずつ parsePeerAuthLine() / parsePeerFrame() で解析する
 *   - フレームは 2 種類: 'user'（本文を運ぶメッセージ）と 'control'（配達状況の受領通知 = receipt）
 * Qwen Code 本体側の同等実装は packages/harness/core/src/messaging/ にあり、形式を一致させる必要がある。
 */

import { randomUUID } from 'node:crypto';

/** Bumped only when the shape of an existing field changes. （既存フィールドの形が変わるときだけ上げるプロトコルバージョン。フィールド追加だけでは上げない） */
export const PEER_FRAME_VERSION = 1;

/**
 * Longest line either side accepts, in UTF-16 code units.
 *
 * Counted on the decoded string rather than in bytes: both ends compare it
 * against a JS string, and re-encoding every line just to count bytes would
 * cost more than the precision is worth. A receiver drops the connection on
 * a longer line, so a sender measures first and fails with a reason instead
 * of a bare reset.
 *
 * 日本語
 * 送受信どちらの側も受け付ける 1 行の最大長（UTF-16 コード単位数）。
 *
 * バイト数ではなくデコード後の文字列で数える。両端とも JS の文字列と比較するし、
 * バイト数を数えるためだけに毎行を再エンコードするのは、精度に見合わないコストだから。
 * 受信側はこれより長い行が来ると接続を切るので、送信側は先に長さを測り、
 * 単なる接続リセットではなく理由付きで失敗するようにする。
 */
export const MAX_FRAME_CHARS = 1024 * 1024;

/**
 * Most ids one `dropped` receipt settles beyond the one it is addressed for.
 * The list is drawn from ids senders chose, so it is bounded like every
 * other array that crosses a process boundary.
 *
 * 日本語
 * 1 つの `dropped` 受領通知が、宛先となる 1 件に加えて決着させる（settle）ID の最大数。
 * このリストは送信者が選んだ ID から作られるので、プロセス境界をまたぐ他の配列と同様に上限を設ける。
 */
export const MAX_DROPPED_MSG_IDS = 256;

/** How a delivered message competes with whatever the recipient is doing. （配達されたメッセージが受信側の作業とどう競合するか。'now' は割り込み、'next' は現在の作業の後） */
export type PeerMessagePriority = 'now' | 'next';

/**
 * The review class a sender asserts: `prompting` when a person reviews each
 * action, `bypass` when some apply without review. A claim, not a
 * credential; a program that is not a coding session has no honest value to
 * give and should leave it out.
 *
 * 日本語
 * 送信者が自己申告するレビュー区分: 人が各操作をレビューするなら `prompting`、
 * 一部の操作がレビューなしで適用されるなら `bypass`。これは主張であって資格証明（credential）ではない。
 * コーディングセッションではないプログラムには正直に答えられる値がないので、省略すべき。
 */
export type PeerModeClass = 'bypass' | 'prompting';

/** Which wall a `dropped` message met. （`dropped` になったメッセージが何に阻まれたか: レート制限・重複・キュー満杯） */
export type PeerDropReason = 'rate-limited' | 'duplicate' | 'queue-full';

/**
 * What became of a message on the receiving side.
 *
 * The one list of them: the type is derived from it, so the set the parser
 * accepts cannot drift from the set the type names.
 *
 * 日本語
 * 受信側でメッセージがどうなったか（配達状況）。
 *
 * これが唯一の一覧で、型はここから導出する。だからパーサーが受け付ける集合と、型が示す集合がずれることはない。
 * 【補足】`as const` で配列を読み取り専用のリテラル型タプルにし、
 * 下の `(typeof PEER_DELIVERY_STATUSES)[number]` で要素のユニオン型 'held' | 'denied' | ... を作る。
 * 各値の意味は末尾の describeDeliveryStatus() を参照（held=保留中、denied=拒否、refused=受け付けない種類、
 * expired=期限切れ、delivered=配達済み、misaddressed=宛先違い、dropped=誰も見ないうちに破棄）。
 */
export const PEER_DELIVERY_STATUSES = [
  'held',
  'denied',
  'refused',
  'expired',
  'delivered',
  'misaddressed',
  'dropped',
] as const;

export type PeerDeliveryStatus = (typeof PEER_DELIVERY_STATUSES)[number];

// 【補足】本文を運ぶ 'user' フレーム。msgId は送信者が付ける一意 ID（randomUUID）。
export interface PeerUserFrame {
  msgV: number;
  msgId: string;
  type: 'user';
  /** The sender's own inbox path, where receipts go. （送信者自身の受信ソケットのパス。受領通知の返送先） */
  from?: string;
  /** The token the sender's inbox requires, so receipts authenticate. （送信者の受信箱が要求するトークン。受領通知が認証を通るように渡す） */
  replyToken?: string;
  fromName?: string;
  fromMode?: PeerModeClass;
  /** The session id the sender read from the recipient's record. （送信者が受信者のレコードから読んだセッション ID。宛先違い検出に使う） */
  toSessionId?: string;
  priority: PeerMessagePriority;
  message: { role: 'user'; content: string };
}

// 【補足】配達状況を知らせる 'control' フレーム（受領通知 = receipt）。受信側から送信者の inbox へ送られる。
export interface PeerControlFrame {
  msgV: number;
  msgId: string;
  type: 'control';
  action: 'delivery_status';
  status: PeerDeliveryStatus;
  /** The `msgId` this receipt reports on. （この受領通知が報告対象とする `msgId`） */
  origMsgId: string;
  from?: string;
  /** Free text for a person. Never parse it. （人向けの自由文。プログラムで解析してはならない） */
  reason?: string;
  /** Only meaningful with `status: 'dropped'`. （`status: 'dropped'` のときだけ意味を持つ） */
  dropReason?: PeerDropReason;
  /** Further ids this receipt settles. Only with `status: 'dropped'`. （この受領通知がさらに決着させる ID 群。`status: 'dropped'` のときのみ） */
  droppedMsgIds?: string[];
}

export type PeerFrame = PeerUserFrame | PeerControlFrame;

/**
 * The shape a message id must have.
 *
 * Ids double as handles a person types to decide a held message, so one
 * with whitespace, or one that strips to nothing, could never be decided on
 * its own — and one that canonicalizes to `all` would decide everything.
 *
 * 日本語
 * メッセージ ID が満たすべき形式。
 *
 * ID は、保留（held）されたメッセージを承認・拒否するときに人が入力するハンドルも兼ねる。
 * 空白を含む ID や、除去すると空になる ID は単独で指定できなくなり、
 * 正規化して `all` になる ID は「すべて」を決定してしまう。そのため英数字始まり・64 文字以内に限定する。
 */
const MSG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Dashes stripped, case folded: the form every id comparison uses. （ダッシュを除去し小文字化した形。ID の比較はすべてこの形で行う） */
export function canonicalizeMsgId(msgId: string): string {
  return msgId.replace(/-/g, '').toLowerCase();
}

// 【補足】`value is string` は型ガード（type guard）。true を返した分岐では value が string 型として扱われる。
export function isPeerMsgId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    MSG_ID_RE.test(value) &&
    canonicalizeMsgId(value) !== 'all'
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function isDeliveryStatus(value: unknown): value is PeerDeliveryStatus {
  return (
    typeof value === 'string' &&
    (PEER_DELIVERY_STATUSES as readonly string[]).includes(value)
  );
}

function optionalDropReason(value: unknown): PeerDropReason | undefined {
  return value === 'rate-limited' ||
    value === 'duplicate' ||
    value === 'queue-full'
    ? value
    : undefined;
}

/**
 * Parse one line into a frame, or return null.
 *
 * A higher `msgV`, an unknown `type` and a malformed field all come back as
 * null rather than an error: nothing about an unintelligible line is worth
 * interrupting anyone for.
 *
 * 日本語
 * 1 行をフレームとして解析する。解析できなければ null を返す。
 *
 * より新しい `msgV`、未知の `type`、不正な形式のフィールドは、どれもエラーではなく null として返す。
 * 理解できない行のために誰かを煩わせる価値はない。
 * 【補足】inbox.ts の接続処理から 1 行ごとに呼ばれる。任意フィールドは型が違えば省略し、
 * priority は 'now' 以外すべて 'next' 扱い。
 */
export function parsePeerFrame(line: string): PeerFrame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const msgV = parsed['msgV'];
  if (typeof msgV !== 'number' || msgV > PEER_FRAME_VERSION) return null;
  const msgId = parsed['msgId'];
  if (!isPeerMsgId(msgId)) return null;

  if (parsed['type'] === 'user') {
    const message = parsed['message'];
    if (!isRecord(message) || message['role'] !== 'user') return null;
    const content = message['content'];
    if (typeof content !== 'string' || content.length === 0) return null;
    const fromMode = parsed['fromMode'];
    const replyToken = optionalString(parsed['replyToken']);
    const toSessionId = optionalString(parsed['toSessionId']);
    return {
      msgV,
      msgId,
      type: 'user',
      from: optionalString(parsed['from']),
      ...(replyToken !== undefined ? { replyToken } : {}),
      fromName: optionalString(parsed['fromName']),
      ...(fromMode === 'bypass' || fromMode === 'prompting'
        ? { fromMode }
        : {}),
      ...(toSessionId !== undefined ? { toSessionId } : {}),
      priority: parsed['priority'] === 'now' ? 'now' : 'next',
      message: { role: 'user', content },
    };
  }

  if (parsed['type'] === 'control') {
    if (parsed['action'] !== 'delivery_status') return null;
    const status = parsed['status'];
    if (!isDeliveryStatus(status)) return null;
    const origMsgId = parsed['origMsgId'];
    if (typeof origMsgId !== 'string' || origMsgId.length === 0) return null;
    // Only a drop carries these. Reading them off any other status would let
    // a peer attach ids to, say, a `delivered` receipt and settle messages
    // that receipt says nothing about.
    // これらを持つのは drop（dropped）の通知だけ。他の状態から読み取ってしまうと、相手が例えば
    // `delivered` の受領通知に ID を付け足し、その通知と無関係なメッセージまで決着させられてしまう。
    const dropReason =
      status === 'dropped'
        ? optionalDropReason(parsed['dropReason'])
        : undefined;
    const rawIds = status === 'dropped' ? parsed['droppedMsgIds'] : undefined;
    const droppedMsgIds = Array.isArray(rawIds)
      ? rawIds.filter(isPeerMsgId).slice(0, MAX_DROPPED_MSG_IDS)
      : [];
    return {
      msgV,
      msgId,
      type: 'control',
      action: 'delivery_status',
      status,
      origMsgId,
      from: optionalString(parsed['from']),
      reason: optionalString(parsed['reason']),
      ...(dropReason !== undefined ? { dropReason } : {}),
      ...(droppedMsgIds.length > 0 ? { droppedMsgIds } : {}),
    };
  }

  return null;
}

/** One frame as one line, terminator included. （1 フレームを改行付きの 1 行に変換する） */
export function encodePeerFrame(frame: PeerFrame): string {
  return `${JSON.stringify(frame)}\n`;
}

/**
 * The first line of a connection to an inbox that requires a token.
 *
 * Shaped like a frame, so an inbox that requires no token reads it as an
 * unknown type and skips it: leading with it is always safe.
 *
 * 日本語
 * トークンを要求する受信箱への接続で、最初に送る行。
 *
 * フレームと同じ形をしているので、トークンを要求しない受信箱は未知の type として読み飛ばす。
 * したがって常に先頭に付けても安全。
 */
export function buildAuthLine(token: string): string {
  return `${JSON.stringify({ msgV: PEER_FRAME_VERSION, type: 'auth', token })}\n`;
}

/** The token an auth line presents, or null when the line is not one. （認証行が提示するトークン。認証行でなければ null） */
export function parsePeerAuthLine(line: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const msgV = parsed['msgV'];
  if (typeof msgV !== 'number' || msgV > PEER_FRAME_VERSION) return null;
  if (parsed['type'] !== 'auth') return null;
  const token = parsed['token'];
  return typeof token === 'string' && token.length > 0 ? token : null;
}

// 【補足】buildUserFrame() の入力。content 以外は任意で、未指定のものはフレームに含めない。
export interface BuildUserFrameFields {
  content: string;
  from?: string;
  replyToken?: string;
  fromName?: string;
  fromMode?: PeerModeClass;
  toSessionId?: string;
  priority?: PeerMessagePriority;
}

// 【補足】送信用 'user' フレームを組み立てる。msgId は毎回新しい UUID、priority の既定は 'next'。
// endpoint.ts の send() から使われる。
export function buildUserFrame(fields: BuildUserFrameFields): PeerUserFrame {
  return {
    msgV: PEER_FRAME_VERSION,
    msgId: randomUUID(),
    type: 'user',
    ...(fields.from !== undefined ? { from: fields.from } : {}),
    ...(fields.replyToken !== undefined
      ? { replyToken: fields.replyToken }
      : {}),
    ...(fields.fromName !== undefined ? { fromName: fields.fromName } : {}),
    ...(fields.fromMode !== undefined ? { fromMode: fields.fromMode } : {}),
    ...(fields.toSessionId !== undefined
      ? { toSessionId: fields.toSessionId }
      : {}),
    priority: fields.priority ?? 'next',
    message: { role: 'user', content: fields.content },
  };
}

export interface BuildDeliveryStatusFields {
  status: PeerDeliveryStatus;
  origMsgId: string;
  from?: string;
  reason?: string;
  dropReason?: PeerDropReason;
  droppedMsgIds?: readonly string[];
}

// 【補足】受領通知（'control' フレーム）を組み立てる。reason 未指定なら describeDeliveryStatus() の定型文。
// dropReason / droppedMsgIds は status が 'dropped' のときだけ付ける。
export function buildDeliveryStatusFrame(
  fields: BuildDeliveryStatusFields,
): PeerControlFrame {
  return {
    msgV: PEER_FRAME_VERSION,
    msgId: randomUUID(),
    type: 'control',
    action: 'delivery_status',
    status: fields.status,
    origMsgId: fields.origMsgId,
    ...(fields.from !== undefined ? { from: fields.from } : {}),
    reason: fields.reason ?? describeDeliveryStatus(fields.status),
    ...(fields.status === 'dropped' && fields.dropReason !== undefined
      ? { dropReason: fields.dropReason }
      : {}),
    // Left off rather than sent empty: the field means "these ids too".
    // 空配列で送らずに省略する。このフィールドは「これらの ID も」という意味だから。
    ...(fields.status === 'dropped' &&
    fields.droppedMsgIds !== undefined &&
    fields.droppedMsgIds.length > 0
      ? { droppedMsgIds: fields.droppedMsgIds.slice(0, MAX_DROPPED_MSG_IDS) }
      : {}),
  };
}

/** A sentence for a person about what a status means for the sender. （その状態が送信者にとって何を意味するかを人向けに説明する 1 文） */
export function describeDeliveryStatus(status: PeerDeliveryStatus): string {
  switch (status) {
    case 'held':
      return 'Your message is waiting for the recipient to review it.';
    case 'denied':
      return 'The recipient reviewed your message and declined it.';
    case 'refused':
      return 'The recipient does not take messages like this one, so nobody saw it. Do not re-send it.';
    case 'expired':
      return 'Your message was not delivered: it waited too long, or the recipient closed first.';
    case 'delivered':
      return 'Your message was delivered.';
    case 'misaddressed':
      return 'That address belongs to a different session than the one you named. Look the recipient up again before re-sending.';
    case 'dropped':
      return 'Your message was turned away before anyone saw it. Treat it as unsent.';
    // 【補足】網羅性チェック: すべての case を処理していれば status は never 型になる。
    // 新しい状態を PEER_DELIVERY_STATUSES に追加して case を書き忘れるとコンパイルエラーになる。
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}
