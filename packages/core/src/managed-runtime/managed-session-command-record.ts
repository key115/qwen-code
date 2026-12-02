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
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';

// The `managed-session_command` record body, schema version 1 (H4e-b3 of
// #12827): one command a member Session asks its leader to execute on the
// team. Each command is committed twice, once in each journal by that
// journal's own writer: the member's `outbound` record is the durable
// outbox entry and the leader's `inbound` record is the receipt, both keyed
// by the same `commandId`. A receipt carries a reply and no input — a
// command never wakes a model, and only a command that changes anything
// gets a receipt at all. The shared fixtures in
// contracts/managed-session-command-record-v1.fixtures.json pin it, and
// ManagedSessionCommandRecords in packages/sdk-java replays the same cases.
// See docs/design/2026-10-11-managed-agent-team-member-commands.md.
//
// 日本語
// `managed-session_command` レコード本体のスキーマバージョン 1（#12827 の H4e-b3）。
// メンバー Session がリーダーにチーム上での実行を依頼する 1 件のコマンドを表す。
// 各コマンドは 2 回コミットされ、それぞれのジャーナルにそのジャーナル自身の
// 書き手（writer）が書く: メンバー側の `outbound` レコードが永続的な送信箱（outbox）
// エントリ、リーダー側の `inbound` レコードが受領記録（receipt）で、どちらも同じ
// `commandId` をキーにする。受領記録は返信（reply）を持つが入力（input）は持たない。
// コマンドはモデルを起動（wake）せず、何かを変更するコマンドだけが受領記録を持つ。
// 共有フィクスチャ contracts/managed-session-command-record-v1.fixtures.json が
// 仕様を固定し、packages/sdk-java の ManagedSessionCommandRecords が同じケースを再生する。
// 設計は docs/design/2026-10-11-managed-agent-team-member-commands.md を参照。
//
// 【補足】このファイルの役割: セッションコマンドレコードの「検証（parse）側」。
// 構築側は managed-session-command-operations.ts。主な利用元:
// - managed-session-authority.ts（verifyExtensionResources() で本体を解析し、参照する
//   argsRef/replyRef リソースを検証）
// - managed-extension-projection.ts（isSessionCommandSuccessor でリビジョン連鎖を検証）
// - packages/cli/src/serve/hosted-session-command-session.ts（動詞ファネル）
// 姉妹ファイル managed-session-message-record.ts（セッションメッセージ）とほぼ同じ構造。

// 【補足】コマンドのサイズ上限。Object.freeze + `as const` で実行時・型の両方で
// 読み取り専用にしている（Java の static final 定数に近い）。
export const MANAGED_SESSION_COMMAND_LIMITS = Object.freeze({
  /**
   * Bytes of stored arguments, within the durable inline bound. A producer
   * bounds bytes before it commits; an oversized call is a tool error.
   *
   * 日本語
   * 保存される引数のバイト数。永続化のインライン上限内に収める。生成側は
   * コミット前にバイト数を制限し、超過した呼び出しはツールエラーになる。
   */
  maxArgsBytes: 64 * 1024,
  /**
   * Bytes of stored reply. A longer board listing is cut with a marker by
   * the funnel, never refused.
   *
   * 日本語
   * 保存される返信のバイト数。これより長いボード一覧はファネルがマーカー付きで
   * 切り詰める（拒否はしない）。
   */
  maxReplyBytes: 64 * 1024,
} as const);

/** Which side of the command a record is: the outbox entry or the receipt. （レコードがコマンドのどちら側か: 送信箱エントリか受領記録か） */
export type SessionCommandDirection = 'outbound' | 'inbound';
/** A command only ever travels from a member to its leader. （コマンドは常にメンバーからリーダーへ向かう） */
export type SessionCommandRoute = 'to_parent';
/** What the command asks the leader to do. （コマンドがリーダーに依頼する内容） */
// 【補足】文字列リテラルのユニオン型。Java の enum に相当するが、実体は単なる文字列。
// board_read=ボード読み取り、board_write=ボード書き込み、member_message=他メンバーへの
// メッセージ、plan_submit=計画の提出。
export type SessionCommandKind =
  | 'board_read'
  | 'board_write'
  | 'member_message'
  | 'plan_submit';

/** The body of a `managed-session_command` schema version 1 record. （`managed-session_command` スキーマバージョン 1 レコードの本体） */
export interface SessionCommand {
  readonly direction: SessionCommandDirection;
  readonly commandId: string;
  readonly route: SessionCommandRoute;
  readonly kind: SessionCommandKind;
  /** The lineage edge: the child run in the leader Session's journal. （系譜の辺: リーダー Session のジャーナル内の子ラン） */
  readonly childRunId: string;
  readonly senderSessionId: string;
  /** Fixed at handover on the outbound side; this Session on the inbound. （outbound 側では引き渡し時に確定、inbound 側では自 Session） */
  readonly targetSessionId: string | null;
  /** The holding Session's own copy of the call's arguments. （保持する Session 自身が持つ呼び出し引数のコピー） */
  readonly argsRef: ManagedSessionDurableRef;
  readonly argsDigest: string;
  /**
   * The reply, `{ "outcome": "answered" | "refused", "text": "…" }`, set
   * once on the outbound's `accepted` revision and at the opening of the
   * inbound receipt; `null` before and never on a failed delivery.
   *
   * 日本語
   * 返信 `{ "outcome": "answered" | "refused", "text": "…" }`。outbound の
   * `accepted` リビジョンと inbound 受領記録の開始時に一度だけ設定される。
   * それ以前は `null` で、配送失敗時には決して設定されない。
   */
  readonly replyRef: ManagedSessionDurableRef | null;
  readonly replyDigest: string | null;
  readonly run: ExtensionRun;
}

const BODY_KEYS = [
  'argsDigest',
  'argsRef',
  'childRunId',
  'commandId',
  'direction',
  'kind',
  'replyDigest',
  'replyRef',
  'route',
  'run',
  'senderSessionId',
  'targetSessionId',
] as const;
/**
 * Every key but the run is fixed across revisions, except `targetSessionId`
 * and the reply pair, which are set once.
 *
 * 日本語
 * run 以外のキーはリビジョンをまたいで不変。ただし `targetSessionId` と
 * 返信のペア（replyRef/replyDigest）は一度だけ設定される。
 */
const FIXED_KEYS = [
  'argsDigest',
  'argsRef',
  'childRunId',
  'commandId',
  'direction',
  'kind',
  'route',
  'senderSessionId',
] as const;

// 【補足】戻り値型 `never` は「必ず例外を投げて戻らない」ことを型で表す。
// これにより呼び出し後の行で TypeScript の型の絞り込み（narrowing）が効く。
function fail(message: string): never {
  throw new ManagedSessionRecordError(message);
}

// 【補足】「閉じた」オブジェクト検証: プレーンオブジェクトで、キー集合が keys と
// 完全一致することを確認する（余分なキーも欠けたキーも拒否）。プロトタイプ確認で
// クラスインスタンスなどを弾く。ジェネリクス <Key> により戻り値の型にキー名が残る。
function closed<Key extends string>(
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
    fail(`Session command must have exactly the keys ${keys.join(', ')}.`);
  return { ...value } as Record<Key, ManagedSessionJsonValue>;
}

function nullableId(value: ManagedSessionJsonValue, label: string) {
  return value === null ? null : assertManagedSessionStableId(value, label);
}

// 【補足】検証エラー（ManagedSessionRecordError）だけを false に変換する述語ラッパー。
// それ以外の予期しない例外はそのまま再送出してバグを隠さない。
function accepts(check: () => boolean): boolean {
  try {
    return check();
  } catch (error) {
    if (error instanceof ManagedSessionRecordError) return false;
    throw error;
  }
}

// 【補足】JSON 文字列化して比較する簡易的な深い等価判定。parse 済みの値は
// キー順が一定なので、この比較で十分という前提。
function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Parses the body of a `managed-session_command` schema version 1 record.
 * The reply is the act's result: the run is settled from its first
 * revision and only its session delivery moves. The outbound run names the
 * commanding call; the inbound run names nothing.
 *
 * 日本語
 * `managed-session_command` スキーマバージョン 1 レコードの本体を解析する。
 * 返信がその行為の結果であり、run は最初のリビジョンから settled で、
 * 動くのはセッション配送（delivery）だけ。outbound の run はコマンドを出した
 * 呼び出しを指し、inbound の run は何も指さない。
 *
 * 【補足】検証手順:
 *   1. キー集合・run の形式を確認し、run が「純粋に論理的」（実行系フィールドが全て null）かつ settled であること
 *   2. ID・参照（DurableRef）・ダイジェストの形式と一致、サイズ上限
 *   3. 返信は ref と digest が「両方あるか両方ないか」
 *   4. 方向別の制約（outbound: 呼び出し ID 必須・claim 後は宛先必須・accepted 以降のみ返信あり／
 *      inbound: board_read 不可・最初から consumed・宛先と返信が必須）
 * 失敗時は ManagedSessionRecordError を投げる。戻り値は凍結（freeze）された不変オブジェクト。
 */
export function parseSessionCommand(value: unknown): SessionCommand {
  const body = closed(value, BODY_KEYS);
  const run = parseExtensionRun(body.run);
  const direction = body.direction;
  if (direction !== 'outbound' && direction !== 'inbound') {
    fail('Session command direction must be outbound or inbound.');
  }
  const route = body.route;
  if (route !== 'to_parent') {
    fail('Session command route must be to_parent.');
  }
  const kind = body.kind;
  if (
    kind !== 'board_read' &&
    kind !== 'board_write' &&
    kind !== 'member_message' &&
    kind !== 'plan_submit'
  ) {
    fail(
      'Session command kind must be one of board_read, board_write, member_message, plan_submit.',
    );
  }
  if (
    run.definition !== null ||
    run.effectId !== null ||
    run.dispatchId !== null ||
    run.deliveryId !== null ||
    run.execution !== null ||
    run.runtime !== null
  ) {
    fail('Session command run must be purely logical.');
  }
  if (run.state !== 'settled') {
    fail('Session command run must be settled.');
  }
  const delivery = run.delivery;
  // The run carries no deliveryId, so the delivery is a session one.
  // run は deliveryId を持たないので、配送はセッション配送である。
  if (delivery === null) {
    fail('Session command delivery must be a session delivery.');
  }
  const commandId = assertManagedSessionStableId(body.commandId, 'commandId');
  const childRunId = assertManagedSessionStableId(
    body.childRunId,
    'childRunId',
  );
  const senderSessionId = assertManagedSessionStableId(
    body.senderSessionId,
    'senderSessionId',
  );
  const targetSessionId = nullableId(body.targetSessionId, 'targetSessionId');
  const argsRef = Object.freeze(
    assertManagedSessionDurableRef(body.argsRef, 'argsRef'),
  );
  if (argsRef.byteLength > MANAGED_SESSION_COMMAND_LIMITS.maxArgsBytes) {
    fail(
      `Session command arguments exceed ${MANAGED_SESSION_COMMAND_LIMITS.maxArgsBytes} bytes.`,
    );
  }
  const argsDigest = assertManagedSessionDigest(body.argsDigest, 'argsDigest');
  if (argsDigest !== argsRef.digest) {
    fail("Session command argsDigest must name the arguments' digest.");
  }
  const replyRef =
    body.replyRef === null
      ? null
      : Object.freeze(
          assertManagedSessionDurableRef(body.replyRef, 'replyRef'),
        );
  const replyDigest =
    body.replyDigest === null
      ? null
      : assertManagedSessionDigest(body.replyDigest, 'replyDigest');
  if ((replyRef === null) !== (replyDigest === null)) {
    fail('Session command names its reply as a pair, or not at all.');
  }
  if (replyRef !== null) {
    if (replyRef.byteLength > MANAGED_SESSION_COMMAND_LIMITS.maxReplyBytes) {
      fail(
        `Session command reply exceeds ${MANAGED_SESSION_COMMAND_LIMITS.maxReplyBytes} bytes.`,
      );
    }
    if (replyDigest !== replyRef.digest) {
      fail("Session command replyDigest must name the reply's digest.");
    }
  }
  if (targetSessionId !== null && targetSessionId === senderSessionId) {
    fail('Session command cannot address its own sender.');
  }
  // 【補足】ここから方向別の不変条件。outbound では配送が planned/cancelled 以外
  // （＝claim 済み）なら宛先が確定している必要がある。
  if (direction === 'outbound') {
    if (run.executionCallId === null) {
      fail('Outbound session command run must name its commanding call.');
    }
    if (
      targetSessionId === null &&
      delivery.state !== 'planned' &&
      delivery.state !== 'cancelled'
    ) {
      fail(
        'Outbound session command must fix its target once its delivery is claimed.',
      );
    }
    if (
      (replyRef !== null) !==
      (delivery.state === 'accepted' || delivery.state === 'consumed')
    ) {
      fail('Outbound session command names its reply exactly once accepted.');
    }
  } else {
    if (kind === 'board_read') {
      fail(
        'Inbound session command is never a board read; reads commit nothing.',
      );
    }
    if (run.executionCallId !== null) {
      fail('Inbound session command run must name no call.');
    }
    if (delivery.state !== 'consumed') {
      fail('Inbound session command opens consumed with its reply.');
    }
    if (targetSessionId === null) {
      fail('Inbound session command must name its target.');
    }
    if (replyRef === null) {
      fail('Inbound session command opens with its reply.');
    }
  }
  return Object.freeze({
    direction,
    commandId,
    route,
    kind,
    childRunId,
    senderSessionId,
    targetSessionId,
    argsRef,
    argsDigest,
    replyRef,
    replyDigest,
    run,
  });
}

/**
 * Whether `value` may open a command chain: an outbox entry still planned,
 * or a receipt already consumed with its reply — never an empty wait.
 *
 * 日本語
 * `value` がコマンド連鎖の先頭（最初のリビジョン）になれるか: まだ planned の
 * 送信箱エントリか、返信付きで既に consumed の受領記録のどちらか。空の待機状態
 * から始まることはない。
 *
 * 【補足】managed-extension-projection.ts がドメインレコードの最初のリビジョンを
 * 受け入れるかの判定（isStart）に使う。
 */
export function isSessionCommandStart(value: unknown): boolean {
  return accepts(() => {
    const command = parseSessionCommand(value);
    return (
      command.run.delivery?.state ===
      (command.direction === 'outbound' ? 'planned' : 'consumed')
    );
  });
}

/**
 * Whether `next` may follow `previous`: the command, its edge, its sender
 * and its arguments never change, the target and the reply are set once,
 * and the delivery takes one shared step at a time. A receipt opens
 * consumed, so only an identical restatement follows it.
 *
 * 日本語
 * `next` が `previous` の次のリビジョンとして許されるか: コマンド本体、系譜の辺、
 * 送信者、引数は決して変わらず、宛先と返信は一度だけ設定され、配送状態は共通の
 * 遷移規則に従って 1 段ずつ進む。受領記録は consumed で始まるので、その後に
 * 続けられるのは完全に同一の再記述（restatement）だけ。
 *
 * 【補足】判定手順: (1) FIXED_KEYS が一致 (2) 既に設定済みの宛先・返信が変わっていない
 * (3) run の遷移が isExtensionRunSuccessor で妥当 (4) inbound なら run が完全一致。
 * 【推測】再試行で同じリビジョンが再コミットされても冪等に受理できるようにするための設計。
 */
export function isSessionCommandSuccessor(
  previous: unknown,
  next: unknown,
): boolean {
  return accepts(() => {
    const before = parseSessionCommand(previous);
    const after = parseSessionCommand(next);
    if (FIXED_KEYS.some((key) => !same(before[key], after[key]))) return false;
    if (
      (before.targetSessionId !== null &&
        before.targetSessionId !== after.targetSessionId) ||
      (before.replyRef !== null && !same(before.replyRef, after.replyRef)) ||
      (before.replyDigest !== null && before.replyDigest !== after.replyDigest)
    ) {
      return false;
    }
    if (!isExtensionRunSuccessor(before.run, after.run)) return false;
    if (before.direction === 'outbound') return true;
    return same(before.run, after.run);
  });
}
