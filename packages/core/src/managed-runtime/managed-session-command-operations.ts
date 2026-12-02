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
  SessionCommand,
  SessionCommandKind,
} from './managed-session-command-record.js';
import {
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';

// H4e-b3 of #12827: the pure construction side of the member command
// channel. Every revision body the member, its leader and the control
// plane's message relay commit is built here; the verb funnel in
// packages/cli/src/serve/hosted-session-command-session.ts serializes them
// onto `commitExtensionRecord`. See
// docs/design/2026-10-11-managed-agent-team-member-commands.md.
//
// 日本語
// #12827 の H4e-b3: メンバーコマンドチャネルの「純粋な構築側」。メンバー、
// そのリーダー、コントロールプレーンのメッセージリレーがコミットする
// リビジョン本体（revision body）はすべてここで組み立てられる。
// packages/cli/src/serve/hosted-session-command-session.ts の動詞ファネル
// （verb funnel）がそれらを `commitExtensionRecord` へ直列化して渡す。
// 設計は docs/design/2026-10-11-managed-agent-team-member-commands.md を参照。
//
// 【補足】このファイルの役割: エージェントチーム機能で「メンバー（子セッション）→
// リーダー（親セッション）」へ送るセッションコマンド（SessionCommand）の
// 各リビジョンのレコード本体を生成する純粋関数群。I/O は一切行わない。
// 主な利用元: packages/cli/src/serve/hosted-session-command-session.ts、
// packages/cli/src/serve/hosted-workspace-tool-turn.ts、
// packages/cli/src/serve/hosted-runtime-recovery.ts。
// 状態遷移（outbound 側）の流れ:
//   1. outboundCommandBody          → planned（宛先未確定）
//   2. outboundCommandHandoverBody  → accepting（リレーが受領し宛先確定）
//   3. outboundCommandAnsweredBody  → accepted（リーダーの返信をコピー）
//   4. outboundCommandConsumedBody  → consumed（待機中の呼び出しが返信を読んだ）
//   （それ以外の単一配送ステップ cancelled/rejected/unknown は outboundCommandFinishedBody。
//     unknown は終端とは限らず、リレーの再試行用語としても使われる）
// inbound 側（リーダーの受領記録）は inboundCommandBody で最初から consumed。
// 生成物はすべて Object.freeze で不変化している（Java の不変オブジェクトに近い）。

/**
 * The member mints the command id from its own Session, the collapsed
 * prompt key of its Turn and the call, so the id is unique across Sessions
 * and a re-driven call names the same command again (replay stability).
 * `promptKey` arrives already collapsed the way H4e-b2's call keys are
 * (`hostedPromptKey` in hosted-member-chain.ts).
 *
 * 日本語
 * メンバーは自身の Session、Turn の畳み込み済みプロンプトキー、呼び出し（call）から
 * コマンド ID を生成する。そのため ID は Session をまたいで一意であり、
 * 再実行（re-drive）された呼び出しは同じコマンドを再び指す（リプレイ安定性）。
 * `promptKey` は H4e-b2 の呼び出しキーと同じ方法で既に畳み込まれた状態で渡される
 * （hosted-member-chain.ts の `hostedPromptKey`）。
 *
 * 【補足】3 要素を NUL（\0）区切りで連結して SHA-256 を取り、先頭 32 桁の 16 進を
 * `cmd_` 接頭辞付きで返す。NUL 区切りにより "a"+"bc" と "ab"+"c" の衝突を防ぐ。
 * 乱数ではなく決定的（deterministic）なので、クラッシュ後に同じ呼び出しを
 * 再実行しても二重コマンドにならない（冪等性の要）。
 */
export function sessionCommandId(params: {
  readonly senderSessionId: string;
  readonly promptKey: string;
  readonly callId: string;
}): string {
  const digest = createHash('sha256')
    .update(`${params.senderSessionId}\0${params.promptKey}\0${params.callId}`)
    .digest('hex');
  return `cmd_${digest.slice(0, 32)}`;
}

// 【補足】コマンドレコード共通の `run` フィールド（ExtensionRun）を作る内部ヘルパー。
// 実行状態は常に 'settled' で、意味のある情報は delivery.state（配送状態）と
// executionCallId（outbound のみ。inbound は null）だけ。他の項目は null 固定。
function commandRun(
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

/** The member's outbox entry, revision 1: planned, its target unfixed. （メンバーの送信箱（outbox）エントリ、リビジョン 1: planned 状態で、宛先は未確定） */
// 【補足】targetSessionId は null。宛先（リーダーの Session）はリレーが受領した
// 時点で outboundCommandHandoverBody により確定する。argsDigest は argsRef の
// ダイジェストを複製し、レコード単体で引数の整合性を検証できるようにしている。
export function outboundCommandBody(params: {
  readonly commandId: string;
  readonly kind: SessionCommandKind;
  readonly childRunId: string;
  readonly senderSessionId: string;
  readonly argsRef: ManagedSessionDurableRef;
  readonly executionCallId: string;
}): SessionCommand {
  return Object.freeze({
    direction: 'outbound',
    commandId: params.commandId,
    route: 'to_parent',
    kind: params.kind,
    childRunId: params.childRunId,
    senderSessionId: params.senderSessionId,
    targetSessionId: null,
    argsRef: params.argsRef,
    argsDigest: params.argsRef.digest,
    replyRef: null,
    replyDigest: null,
    run: commandRun(params.executionCallId, 'planned'),
  });
}

/** The relay claimed the command: the target is fixed at the handover. （リレーがコマンドを受領した: 引き渡し時点で宛先が確定する） */
// 【補足】`...previous` はスプレッド構文で前リビジョンの全フィールドを複製し、
// 指定したフィールドだけ上書きする（Java ならビルダーの toBuilder() に近い）。
export function outboundCommandHandoverBody(
  previous: SessionCommand,
  targetSessionId: string,
): SessionCommand {
  return Object.freeze({
    ...previous,
    targetSessionId,
    run: commandRun(previous.run.executionCallId, 'accepting'),
  });
}

/**
 * The leader answered the command: the reply is copied back with the
 * `accepted` revision (the relay's `answered` verb).
 *
 * 日本語
 * リーダーがコマンドに応答した: 返信は `accepted` リビジョンとして
 * メンバー側にコピーされる（リレーの `answered` 動詞に対応）。
 */
export function outboundCommandAnsweredBody(
  previous: SessionCommand,
  replyRef: ManagedSessionDurableRef,
): SessionCommand {
  return Object.freeze({
    ...previous,
    replyRef,
    replyDigest: replyRef.digest,
    run: commandRun(previous.run.executionCallId, 'accepted'),
  });
}

/** The parked call read the reply: the outbox entry is consumed. （待機中（parked）の呼び出しが返信を読んだ: 送信箱エントリは消費済みになる） */
export function outboundCommandConsumedBody(
  previous: SessionCommand,
): SessionCommand {
  return Object.freeze({
    ...previous,
    run: commandRun(previous.run.executionCallId, 'consumed'),
  });
}

/** Any other single delivery step of an outbox entry. （送信箱エントリのその他の単一配送ステップ。state は cancelled/rejected/unknown のいずれか） */
export function outboundCommandFinishedBody(
  previous: SessionCommand,
  state: 'cancelled' | 'rejected' | 'unknown',
): SessionCommand {
  return Object.freeze({
    ...previous,
    run: commandRun(previous.run.executionCallId, state),
  });
}

/**
 * The leader's receipt, revision 1: opens consumed with the reply the
 * leader knew at once. A command that changes nothing (a board read)
 * commits no receipt — only the member's journal keeps that reply.
 *
 * 日本語
 * リーダー側の受領記録（receipt）、リビジョン 1: リーダーが即座に把握した返信を
 * 持って consumed 状態で開始する。何も変更しないコマンド（ボード読み取り）は
 * 受領記録をコミットせず、その返信はメンバーのジャーナルにだけ残る。
 *
 * 【補足】`Exclude<SessionCommandKind, 'board_read'>` は TypeScript のユーティリティ型で、
 * ユニオン型から 'board_read' を除いた型。読み取り専用コマンドで inbound レコードを
 * 作ることをコンパイル時に禁止している。
 */
export function inboundCommandBody(params: {
  readonly commandId: string;
  readonly kind: Exclude<SessionCommandKind, 'board_read'>;
  readonly childRunId: string;
  readonly senderSessionId: string;
  readonly targetSessionId: string;
  readonly argsRef: ManagedSessionDurableRef;
  readonly replyRef: ManagedSessionDurableRef;
}): SessionCommand {
  return Object.freeze({
    direction: 'inbound',
    commandId: params.commandId,
    route: 'to_parent',
    kind: params.kind,
    childRunId: params.childRunId,
    senderSessionId: params.senderSessionId,
    targetSessionId: params.targetSessionId,
    argsRef: params.argsRef,
    argsDigest: params.argsRef.digest,
    replyRef: params.replyRef,
    replyDigest: params.replyRef.digest,
    run: commandRun(null, 'consumed'),
  });
}

/**
 * The reply document, `{ "outcome": "answered" | "refused", "text": "…" }`:
 * `answered` is the call's result, `refused` ends the call with a tool
 * error. A refusal is still a reply. The shape is deliberately closed so
 * the leader-side producer and the member-side reader agree in both
 * languages.
 *
 * 日本語
 * 返信ドキュメント `{ "outcome": "answered" | "refused", "text": "…" }`。
 * `answered` は呼び出しの結果、`refused` は呼び出しをツールエラーで終わらせる。
 * 拒否も返信の一種である。形を意図的に閉じている（追加フィールド不可）ので、
 * リーダー側の生成者とメンバー側の読み手が両言語（TypeScript と Java）で一致する。
 */
export interface SessionCommandReply {
  readonly outcome: 'answered' | 'refused';
  readonly text: string;
}

// 【補足】以下 2 つは返信ドキュメントのファクトリ。応答（answered）と拒否（refused）。
export function answeredCommandReply(text: string): SessionCommandReply {
  return Object.freeze({ outcome: 'answered', text });
}

export function refusedCommandReply(text: string): SessionCommandReply {
  return Object.freeze({ outcome: 'refused', text });
}

/**
 * Parses the reply document carried under a `replyRef` resource.
 *
 * 日本語
 * `replyRef` リソースに格納された返信ドキュメントを解析する。
 *
 * 【補足】キー数がちょうど 2 であることも検査し、未知フィールドを含む文書を拒否する
 * （「閉じた形」の強制）。不正なら ManagedSessionRecordError を投げる。
 */
export function parseSessionCommandReply(value: unknown): SessionCommandReply {
  const json = value as { outcome?: unknown; text?: unknown };
  if (
    typeof json !== 'object' ||
    json === null ||
    Object.keys(json).length !== 2 ||
    (json.outcome !== 'answered' && json.outcome !== 'refused') ||
    typeof json.text !== 'string'
  ) {
    throw new ManagedSessionRecordError(
      'Session command reply must be { outcome: answered | refused, text: string }.',
    );
  }
  return Object.freeze({ outcome: json.outcome, text: json.text });
}

/** The reply's serialized form, canonical so both sides digest it alike. （返信のシリアライズ形式。両側で同じダイジェストになるよう正規化された形） */
// 【補足】JSON.stringify はキーを挿入順で出力する。answeredCommandReply などが
// 常に outcome → text の順で生成するため、出力バイト列が一意に定まる。
export function sessionCommandReplyBytes(reply: SessionCommandReply): Buffer {
  return Buffer.from(JSON.stringify(reply), 'utf8');
}

/** Reads the reply resource bytes back into a reply document. （返信リソースのバイト列を返信ドキュメントに読み戻す） */
export function sessionCommandReplyFromBytes(
  bytes: Buffer,
): SessionCommandReply {
  return parseSessionCommandReply(
    JSON.parse(bytes.toString('utf8')) as ManagedSessionJsonValue,
  );
}

/**
 * The runtime's own bound on one member: commands, reads included, one of
 * its runs may ever make. It bounds what a looping model can ask of the
 * relay and of the leader's journal.
 *
 * 日本語
 * 1 メンバーに対するランタイム独自の上限: その 1 回の実行（run）が発行できる
 * コマンド数（読み取りを含む）。ループに陥ったモデルがリレーやリーダーの
 * ジャーナルに要求できる量を制限する。
 *
 * 【補足】`as const` はリテラル型（256）として固定し、Object.freeze で実行時にも
 * 変更不可にしている。
 */
export const MANAGED_SESSION_COMMAND_RUNTIME_LIMITS = Object.freeze({
  maxPerRun: 256,
} as const);
