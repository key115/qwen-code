/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Stamp for constructing a {@link Message} aggregate from external data.
 *
 * All fields are optional so that callers with partial data (e.g. daemon
 * RPC-loaded JSONL entries) can still construct a Session projection. The
 * factory applies sensible defaults for missing identity/timing fields.
 *
 * 日本語
 * 外部データから Message 集約を組み立てるためのスタンプ（stamp: 生成用の入力 DTO）。
 *
 * 部分的なデータしか持たない呼び出し側（例: デーモンの RPC で読み込まれた JSONL エントリー）でも
 * Session の射影を作れるよう、全フィールドを任意（optional）にしている。
 * 欠けている識別子・時刻フィールドにはファクトリーが妥当な既定値を入れる。
 *
 * 【補足】このファイルの役割: factory/message-factory.ts の buildMessage() への入力型。
 * `readonly x?: T` は「読み取り専用かつ省略可能なプロパティ」。Java のレコード/DTO に近いが、
 * TypeScript ではクラスを作らずオブジェクトリテラル `{ uuid: '...', role: 'user' }` で渡せる。
 */
export interface MessageStamp {
  readonly uuid?: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  /** Parent uuid in the transcript DAG; null for root messages. （トランスクリプト DAG 上の親 uuid。ルートメッセージは null） */
  readonly parent?: string | null;
  readonly logicalParent?: string | null;
  readonly sidechainOf?: string;
  readonly timestamp?: string;
  /** Message role discriminant. （メッセージのロール判別子） */
  readonly role?: 'user' | 'assistant' | 'system' | 'attachment';
  /**
   * Opaque protocol payload carried by the message. The writer serializes this
   * record into the JSONL transcript entry, so it must be JSON-serializable.
   *
   * 日本語
   * メッセージが運ぶ不透明なプロトコルペイロード。ライターがこれを JSONL トランスクリプトの
   * エントリーへシリアライズするので、JSON シリアライズ可能でなければならない。
   */
  readonly payload?: Record<string, unknown>;

  // ── Turn context ──
  // ── ターンに関する情報 ──
  /** Identifier shared by all messages created for the same user turn. （同じユーザーターンで作られた全メッセージが共有する ID） */
  readonly promptId?: string;
  /** Request-set grouping key started by this human message, when applicable. （この人間のメッセージから始まるモデル要求群のグループキー。該当時のみ） */
  readonly requestSetId?: string;
  /** Owning subagent, when this message belongs to a sidechain. （サイドチェーンに属する場合の所有サブエージェント） */
  readonly agentId?: string;
  /** Fork provenance, present only for messages copied by a fork. （フォーク元情報。フォークでコピーされたメッセージにのみ存在） */
  readonly forkedFrom?: {
    /** Source session id that was forked. （フォーク元のセッション ID） */
    readonly sessionId: string;
    /** Source message UUID carried over in the fork. （フォークで引き継いだ元メッセージの UUID） */
    readonly messageUuid: string;
  };

  // ── Classification flags ──
  // ── 分類フラグ ──
  /** Synthetic/meta message (not a real user/assistant interaction). （合成/メタメッセージ。実際のやり取りではない） */
  readonly isMeta?: boolean;
  /** Whether this message belongs to a sidechain (subagent conversation). （サイドチェーン（サブエージェントの会話）に属するか） */
  readonly isSidechain?: boolean;
  /** Origin metadata for user messages; maps to the legacy `UserMessage.origin`. （user メッセージの出自情報。旧実装の `UserMessage.origin` に対応） */
  readonly origin?: { readonly kind: string };
}
