/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MessageForkInfo } from './message-fork-info.js';

/**
 * Message — the DAG node, keyed by {@link MessageUuid}.
 *
 * A message carries structural facts (where it sits in the session graph)
 * plus the underlying protocol payload. Together with the active-leaf cursor
 * it forms the conversation DAG.
 *
 * Graph-level structures such as {@link MessageNode}, {@link MessageDag} and
 * {@link ActiveLeaf} live in {@link message-graph.js} so that this file stays
 * focused on the domain message interface alone.
 *
 * 日本語
 * Message（メッセージ）— 会話 DAG（有向非巡回グラフ）のノード。キーは MessageUuid。
 *
 * メッセージは「セッションのグラフのどこに位置するか」という構造上の事実と、
 * その下にあるプロトコルのペイロード（実データ）を持つ。これに
 * 「アクティブな末端（active leaf）」を指すカーソルを組み合わせることで会話 DAG が成り立つ。
 *
 * MessageNode / MessageDag / ActiveLeaf といったグラフ単位の構造は
 * message-graph.js 側に置き、このファイルはドメインのメッセージインターフェースだけに集中させている。
 *
 * 【補足】このファイルの役割: セッション（sessions）ドメインにおける 1 メッセージの読み取り専用ビュー。
 * - 実装は domain/impl 配下（factory/message-factory.ts の buildMessage() で生成）。
 * - SessionTranscriptWriter が getPayload() の中身を JSONL（1 行 1 JSON）のトランスクリプトへ書き出す。
 * - なぜ DAG か: 巻き戻し（rewind）やフォーク、コンパクション（要約による圧縮）で会話が分岐するため、
 *   単純な配列ではなく parent（親 uuid）で繋がるグラフとして保存している。
 * Java でいえば「getter だけを持つ不変エンティティのインターフェース」に相当する。
 */

/**
 * One persisted message in a session's DAG, keyed by {@link MessageUuid}.
 *
 * This is the sessions domain view of a message: structural facts
 * (where the node sits in the graph) plus the underlying protocol payload.
 * Callers consume it through {@link index.ts} without needing to know about
 * the protocol-level message union.
 *
 * 日本語
 * セッション DAG 内に永続化された 1 メッセージ（キーは MessageUuid）。
 *
 * セッションドメインから見たメッセージ像で、構造上の事実（グラフ内での位置）と
 * プロトコルのペイロードを併せ持つ。呼び出し側は index.ts 経由でこれを使い、
 * プロトコル層のメッセージ型ユニオン（user/assistant/... の判別共用体）を知らずに済む。
 */
export interface Message {
  /** Node key. （ノードのキー＝メッセージ uuid） */
  getUuid(): string;
  /** Owning session (persisted on every entry). （所属セッション。全エントリーに保存される） */
  getSessionId(): string;
  /** Owning turn; persisted on user entries of the turn. （所属ターン。そのターンの user エントリーに保存される） */
  getTurnId(): string | undefined;
  /** Chain edge: the predecessor this message was appended after. （チェーンの辺: このメッセージの直前に追記された親メッセージの uuid。ルートなら null） */
  getParent(): string | null;
  /** Optional semantic edge (post-compaction head → summarized tail). （任意の意味的な辺: コンパクション後の先頭 → 要約された元の末尾を指す） */
  getLogicalParent(): string | null | undefined;
  /** Subagent owner when this message belongs to a sidechain. （サイドチェーンに属する場合の所有サブエージェント） */
  getSidechainOf(): string | undefined;
  /** ISO timestamp; orders siblings within the file. （ISO 形式の時刻。同じ親を持つ兄弟メッセージの順序付けに使う） */
  getTimestamp(): string;

  // ── Turn context ──
  // ── ターン（1 回のユーザー入力）に関する情報 ──
  /** Identifier shared by all messages created for the same user turn. （同じユーザーターンで作られた全メッセージが共有する ID） */
  getPromptId(): string | undefined;
  /** Request-set grouping key started by this human message, when applicable. （この人間のメッセージから始まるモデル要求群（request set）のグループキー。該当時のみ） */
  getRequestSetId(): string | undefined;
  /** Owning subagent, when this message belongs to a sidechain. （サイドチェーンに属する場合の所有サブエージェント ID） */
  getAgentId(): string | undefined;

  // ── Role / classification ──
  // ── ロール（役割）と分類 ──
  /** Discriminant of the underlying protocol message. （元のプロトコルメッセージの判別子（discriminant）） */
  getRole(): 'user' | 'assistant' | 'system' | 'attachment';
  /** Hidden from default history (synthetic/tool-result user messages). （既定の履歴表示から隠すか。合成メッセージやツール結果の user メッセージが該当） */
  isHiddenUserMessage(): boolean;
  /** Whether this is a tool-result user message. （ツール実行結果を運ぶ user メッセージか） */
  isToolResult(): boolean;
  /** Whether this message is a compact summary. （コンパクション（会話圧縮）の要約メッセージか） */
  isCompactSummary(): boolean;
  /**
   * Whether this is a synthetic/meta message not from a real user/assistant
   * interaction. Maps to the legacy `MessageBase.isMeta`.
   *
   * 日本語
   * 実際のユーザー/アシスタントのやり取りではない合成（メタ）メッセージか。
   * 旧実装の `MessageBase.isMeta` に対応する。
   */
  isMeta(): boolean;
  /**
   * Whether this message belongs to a sidechain (subagent conversation).
   * Maps to the legacy `TranscriptMessage.isSidechain`.
   *
   * 日本語
   * サイドチェーン（サブエージェントの会話）に属するか。
   * 旧実装の `TranscriptMessage.isSidechain` に対応する。
   */
  isSidechain(): boolean;
  /**
   * Whether this user message was locally sourced (human or auto-continuation).
   * Returns `true` for non-user messages, since `origin` only applies to user
   * entries. Maps to the legacy `isLocallySourcedUserEntry`.
   *
   * 日本語
   * この user メッセージがローカル発（人間の入力、または自動継続）か。
   * `origin` は user エントリーにしか無いため、user 以外のメッセージでは常に `true` を返す。
   * 旧実装の `isLocallySourcedUserEntry` に対応する。
   */
  isLocallySourced(): boolean;

  // ── Text extraction ──
  // ── テキスト抽出 ──
  /** Searchable text: assistant text blocks, or the user's displayable text. （検索用テキスト: assistant ならテキストブロック、user なら表示用テキスト） */
  getSearchText(): string;
  /** User text as shown in history; undefined for non-displayable messages. （履歴に表示されるユーザーテキスト。表示対象外なら undefined） */
  getDisplayableUserText(): string | undefined;
  /** The real human prompt, when this message carries one; null otherwise. （人間が実際に入力したプロンプト。無ければ null） */
  getRealUserPromptText(): string | null;
  /** Fallback display text (command/slash wrappers) for user messages. （user メッセージの代替表示テキスト。スラッシュコマンド等のラッパーから取り出す） */
  getPromptFallbackText(): string | undefined;

  /**
   * Whether this message is resumable context for a continued conversation.
   *
   * User messages that are hidden from default history or synthetic local
   * actions are not resumable; compact summaries and real human prompts are.
   *
   * 日本語
   * 会話を再開（resume）するときの文脈として使えるメッセージか。
   *
   * 既定の履歴から隠される user メッセージや、ローカルで合成された操作は再開対象にならない。
   * コンパクション要約と、人間が実際に入力したプロンプトは再開対象になる。
   * 【補足】Session.hasResumableMessages() がこれを使い、「再開する価値のあるセッションか」を判定する。
   */
  isResumable(): boolean;

  /** Fork provenance, present only for messages copied by a fork. （フォーク元の情報。フォークでコピーされたメッセージにのみ存在） */
  getForkedFrom(): MessageForkInfo | undefined;

  /**
   * Returns the opaque protocol payload carried by this message. The writer
   * serializes this record into the JSONL transcript entry; callers that need
   * full round-tripping should supply a JSON-serializable payload at
   * construction time.
   *
   * 日本語
   * このメッセージが運ぶ不透明な（中身を解釈しない）プロトコルペイロードを返す。
   * ライターはこのレコードを JSONL トランスクリプトのエントリーへシリアライズする。
   * 書いて読み戻したときに完全に復元（round-trip）したい呼び出し側は、
   * 生成時に JSON シリアライズ可能なペイロードを渡すこと。
   * 【補足】Record<string, unknown> は Java の Map<String, Object> に近い型。
   */
  getPayload(): Record<string, unknown> | undefined;
}
