/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type {
  ExtensionDeliveryState,
  ExtensionRun,
} from './managed-extension-record.js';
import type {
  SessionMessage,
  SessionMessageRoute,
} from './managed-session-message-record.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';

// H4d-b of #12827: the pure construction side of the session message
// runtime. Every revision body the senders, the receivers and the control
// plane's message relay commit is built here; the verb funnel in
// packages/cli/src/serve/hosted-session-message-session.ts serializes them
// onto `commitExtensionRecord`. See
// docs/design/2026-10-10-managed-session-message-runtime.md.
//
// 日本語
// #12827 の H4d-b: セッションメッセージランタイムの「純粋な構築側」。送信者、
// 受信者、コントロールプレーンのメッセージリレーがコミットするリビジョン本体は
// すべてここで組み立てられる。packages/cli/src/serve/hosted-session-message-session.ts
// の動詞ファネル（verb funnel）がそれらを `commitExtensionRecord` へ直列化して渡す。
// 設計は docs/design/2026-10-10-managed-session-message-runtime.md を参照。
//
// 【補足】このファイルの役割: 親子 Session 間メッセージ（SessionMessage）の各リビジョン
// 本体を生成する純粋関数群（I/O なし）。検証側は managed-session-message-record.ts。
// 主な利用元: packages/cli/src/serve/hosted-session-message-session.ts、
// hosted-workspace-tool-turn.ts、hosted-runtime-recovery.ts、hosted-child-agent-session.ts。
// outbound（送信者側）の配送状態の流れ:
//   1. outboundMessageBody    → planned（宛先未確定）
//   2. outboundHandoverBody   → accepting（リレーが受領し宛先確定）
//   3. outboundAcceptedBody   → accepted（宛先が受領記録をコミットし inputId 確定）
//   4. outboundDeliveryBody   → consumed / cancelled / rejected / unknown
// inbound（宛先側）: inboundMessageBody（accepted）→ inboundConsumedBody（consumed）。
// 生成物は Object.freeze で不変。`...previous` のスプレッド構文で前リビジョンを
// コピーしつつ一部だけ差し替える（Java の with 系メソッドで新インスタンスを作るのに近い）。

/**
 * The sender mints the message id from its own Session and the sending
 * call, so the id is unique across Sessions (H4d-a decision 1) and a
 * re-driven call names the same message again.
 *
 * 日本語
 * 送信者は自身の Session と送信した呼び出しからメッセージ ID を生成する。
 * そのため ID は Session をまたいで一意であり（H4d-a の決定 1）、再実行された
 * 呼び出しは同じメッセージを再び指す。
 *
 * 【補足】senderSessionId・turnId・callId を NUL（\0）区切りで連結し SHA-256 を取り、
 * 先頭 32 桁の 16 進に `msg_` を付ける。乱数でなく決定的なので、クラッシュ後の
 * 再実行でも二重送信にならない（冪等性）。
 */
export function sessionMessageId(params: {
  readonly senderSessionId: string;
  readonly turnId: string;
  readonly callId: string;
}): string {
  const digest = createHash('sha256')
    .update(`${params.senderSessionId}\0${params.turnId}\0${params.callId}`)
    .digest('hex');
  return `msg_${digest.slice(0, 32)}`;
}

/** The input (and wake turn) that carries a message in its target. （宛先でメッセージを運ぶ入力（および起動ターン）の ID） */
// 【補足】messageId から決定的に導出されるので、宛先側で再試行しても同じ入力 ID になる。
export function sessionMessageInputId(messageId: string): string {
  return `${messageId}:message`;
}

// 【補足】メッセージレコード共通の `run`（ExtensionRun）を作る内部ヘルパー。
// 実行状態は常に 'settled'。意味を持つのは executionCallId（outbound のみ）と
// delivery.state（配送状態）だけで、他の実行系フィールドは null 固定
// （parseSessionMessage の「純粋に論理的な run」の条件を満たすため）。
function messageRun(
  executionCallId: string | null,
  state: ExtensionDeliveryState,
): ExtensionRun {
  return Object.freeze({
    state: 'settled',
    reason: null,
    definition: null,
    executionCallId,
    effectId: null,
    dispatchId: null,
    deliveryId: null,
    execution: null,
    runtime: null,
    delivery: Object.freeze({ target: 'session', state }),
  });
}

/** The sender's outbox entry, revision 1: planned, its target unfixed. （送信者の送信箱エントリ、リビジョン 1: planned 状態で宛先は未確定） */
// 【補足】contentDigest は contentRef.digest の複製。レコード単体で本文の整合性を検証できる。
export function outboundMessageBody(params: {
  readonly messageId: string;
  readonly route: SessionMessageRoute;
  readonly childRunId: string;
  readonly senderSessionId: string;
  readonly contentRef: ManagedSessionDurableRef;
  readonly executionCallId: string;
}): SessionMessage {
  return Object.freeze({
    direction: 'outbound',
    messageId: params.messageId,
    route: params.route,
    childRunId: params.childRunId,
    senderSessionId: params.senderSessionId,
    targetSessionId: null,
    contentRef: params.contentRef,
    contentDigest: params.contentRef.digest,
    inputId: null,
    run: messageRun(params.executionCallId, 'planned'),
  });
}

/** The relay claimed the message: the target is fixed at the handover. （リレーがメッセージを引き受けた: 引き渡し時に宛先が確定する） */
export function outboundHandoverBody(
  previous: SessionMessage,
  targetSessionId: string,
): SessionMessage {
  return Object.freeze({
    ...previous,
    targetSessionId,
    run: messageRun(previous.run.executionCallId, 'accepting'),
  });
}

/** The target committed its receipt: the sender names the carrying input. （宛先が受領記録をコミットした: 送信者はメッセージを運ぶ入力を記録する） */
export function outboundAcceptedBody(
  previous: SessionMessage,
  inputId: string,
): SessionMessage {
  return Object.freeze({
    ...previous,
    inputId,
    run: messageRun(previous.run.executionCallId, 'accepted'),
  });
}

/** Any other single delivery step of an outbox entry. （送信箱エントリのその他の単一配送ステップ） */
// 【補足】引数 state をリテラルのユニオン型に限定し、planned/accepting/accepted への
// 遷移をここから作れないよう型で防いでいる（それらは専用関数で行う）。
export function outboundDeliveryBody(
  previous: SessionMessage,
  state: 'consumed' | 'cancelled' | 'rejected' | 'unknown',
): SessionMessage {
  return Object.freeze({
    ...previous,
    run: messageRun(previous.run.executionCallId, state),
  });
}

/** The target's receipt, revision 1: accepted together with its input. （宛先の受領記録、リビジョン 1: 入力と同時に accepted で作られる） */
export function inboundMessageBody(params: {
  readonly messageId: string;
  readonly route: SessionMessageRoute;
  readonly childRunId: string;
  readonly senderSessionId: string;
  readonly targetSessionId: string;
  readonly contentRef: ManagedSessionDurableRef;
}): SessionMessage {
  return Object.freeze({
    direction: 'inbound',
    messageId: params.messageId,
    route: params.route,
    childRunId: params.childRunId,
    senderSessionId: params.senderSessionId,
    targetSessionId: params.targetSessionId,
    contentRef: params.contentRef,
    contentDigest: params.contentRef.digest,
    inputId: sessionMessageInputId(params.messageId),
    run: messageRun(null, 'accepted'),
  });
}

/** The receipt's only successor: the turn that read it settled. （受領記録の唯一の後続: それを読んだターンが完了した） */
export function inboundConsumedBody(previous: SessionMessage): SessionMessage {
  return Object.freeze({
    ...previous,
    run: messageRun(null, 'consumed'),
  });
}

/**
 * The runtime's own bounds on one lineage edge, per direction: messages a
 * sender may have in flight at once (not yet handed over: planned or
 * accepting), and messages it may send to one child run in all. They bound
 * what a model can make the relay poll and what a ping-pong costs. A
 * handed-over message leaves the in-flight count whether or not its reading
 * turn completed, so a failed turn never pins the edge.
 *
 * 日本語
 * 1 本の系譜の辺（lineage edge）に対するランタイム独自の上限（方向ごと）:
 * 送信者が同時に処理中（in flight: まだ引き渡されていない＝planned か accepting）に
 * できるメッセージ数と、1 つの子ランへ合計で送れるメッセージ数。これらは
 * モデルがリレーにポーリングさせうる量と、ピンポン（往復の応酬）のコストを制限する。
 * 引き渡し済みのメッセージは、それを読むターンが完了したかどうかに関わらず
 * 処理中の数から外れるので、失敗したターンが辺を塞ぎ続けることはない。
 *
 * 【補足】【推測】モデル（LLM）がメッセージ送信を暴走的に繰り返すことへの安全弁。
 */
export const MANAGED_SESSION_MESSAGE_RUNTIME_LIMITS = Object.freeze({
  maxInFlightPerRun: 8,
  maxPerRun: 64,
} as const);

/**
 * Whether an outbox entry still owes its handover to the target — the
 * in-flight count of the runtime limits. An entry the relay gave up on
 * moved to `unknown` (or `cancelled`), so it holds nothing any more.
 *
 * 日本語
 * 送信箱エントリがまだ宛先への引き渡しを済ませていないか — ランタイム上限の
 * 「処理中」の数え方。リレーが諦めたエントリは `unknown`（または `cancelled`）に
 * 移っているので、もう何も占有しない。
 *
 * 【補足】`?.`（オプショナルチェーン）は delivery が null/undefined なら undefined を返す。
 */
export function isUndeliveredMessage(message: SessionMessage): boolean {
  const state = message.run.delivery?.state;
  return (
    message.direction === 'outbound' &&
    (state === 'planned' || state === 'accepting')
  );
}
