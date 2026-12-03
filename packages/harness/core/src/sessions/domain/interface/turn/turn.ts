/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Turn — one round of user input, keyed by {@link PromptId}.
 *
 * A turn starts when the user submits input and ends when the agent's work
 * for it settles. Everything the round produces — the human input message,
 * tool-result messages, assistant messages, subagent sidechains — belongs
 * to the turn:
 *
 * - The promptId is persisted on the user entries of the turn (the human
 *   input entry carries it alongside its requestSetId; tool-result messages
 *   repeat it), so turns are recoverable from disk — no in-memory grouping
 *   required.
 * - A turn references its owning session by {@link SessionId} alone — the
 *   id fully addresses the session (file name = id), so no other locator
 *   is needed on the entity.
 * - Assistant messages in the turn are linked through the message DAG
 *   (parentUuid), not through the promptId.
 * - Rewind targets are turns: rolling back to a turn means moving the active
 *   leaf before the turn's user message.
 *
 * 日本語
 * Turn（ターン）— ユーザー入力 1 回分のやり取り。キーは PromptId。
 *
 * ターンはユーザーが入力を送信した時点で始まり、それに対するエージェントの処理が落ち着いた時点で終わる。
 * そのラウンドで生まれたもの — 人間の入力メッセージ、ツール結果メッセージ、アシスタントメッセージ、
 * サブエージェントのサイドチェーン — はすべてそのターンに属する:
 *
 * - promptId はターン内の user エントリーに保存される（人間の入力エントリーは requestSetId と一緒に持ち、
 *   ツール結果メッセージも同じ値を繰り返し持つ）。そのためメモリ上でグループ化しなくても、
 *   ディスクからターンを復元できる。
 * - ターンは所属セッションを SessionId だけで参照する。ID だけでセッションを完全に特定できる
 *   （ファイル名 = ID）ので、エンティティに他の位置情報は要らない。
 * - ターン内のアシスタントメッセージは promptId ではなく、メッセージ DAG（parentUuid）で繋がる。
 * - 巻き戻し（rewind）の対象はターン単位。あるターンへ戻すとは、active leaf をそのターンの
 *   user メッセージの直前へ移動することを意味する。
 *
 * 【補足】このファイルの役割: ターン集約の読み取り専用インターフェース。
 * 実装は domain/impl/turn/turn-impl.ts、組み立ては factory/turn-factory.ts（メッセージ列をターンに分割）。
 * Session.getTurns() から取得され、巻き戻し UI（どこまで戻すかの選択肢）などに使われる。
 */

import type { Message } from '../message/message.js';

/**
 * One user turn, keyed by {@link PromptId}.
 *
 * 日本語
 * ユーザーの 1 ターン（キーは PromptId）。
 */
export interface Turn {
  getPromptId(): string;
  /** Owning session — the id alone fully addresses it (file name = id). （所属セッション。ID だけで完全に特定できる（ファイル名 = ID）） */
  getSessionId(): string;
  /** Request-set grouping key for the model requests this turn issued. （このターンが発行したモデル要求群をまとめるグループキー） */
  getRequestSetId(): string | undefined;

  /** The human-authored anchor message that started the turn. Its uuid is
   * what a rewind plan targets.
   *
   * 日本語
   * ターンを開始した、人間が書いた起点（アンカー）メッセージ。巻き戻し計画はこの uuid を対象にする。
   */
  getUserMessage(): Message;
  /** Original human input, used to prefill the editor after a rewind. （人間の元の入力。巻き戻し後に入力欄へ再表示するのに使う） */
  getPromptText(): string;
  /** How the input was entered. （入力方法: 通常のプロンプトか、bash（シェル）モードか） */
  getInputMode(): 'prompt' | 'bash';

  // ── Sidechain / rewind semantics ──
  // ── サイドチェーンと巻き戻しに関する意味 ──
  /** Owning subagent, when this turn belongs to a sidechain. （サイドチェーンに属する場合の所有サブエージェント） */
  getAgentId(): string | undefined;
  /** Whether this turn runs on a subagent sidechain. （サブエージェントのサイドチェーン上のターンか） */
  isSidechain(): boolean;
  /** The user message uuid a rewind plan moves the active leaf before. （巻き戻し時に active leaf をその直前へ移す、対象 user メッセージの uuid） */
  getRewindTargetUuid(): string;
  /** Whether this turn starts at a compact boundary head. （コンパクション境界の先頭から始まるターンか） */
  isCompactBoundary(): boolean;

  /** All messages produced during the turn, chain-ordered. （ターン中に生まれた全メッセージ。チェーン順） */
  getMessages(): readonly Message[];
}
