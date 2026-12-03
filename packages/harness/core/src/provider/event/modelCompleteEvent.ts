/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル応答ストリームを「組み立て終わった結果」として表す型を定義する。
// - modelStreamEvent.ts が「差分（delta）単位の生イベント」を定義するのに対し、こちらは
//   ブロック単位・メッセージ単位で完成したコンテンツ（テキスト / 思考 / ツール呼び出し）を表す。
// - 主な生成元: provider/aggregate/defaultModelStreamAggregator.ts（ストリーム集約器）。
// - 主な利用者: tool-executor/streaming/streaming-tool-executor.ts（ブロック完成と同時にツール実行を開始）
//   や、メッセージ全体を履歴に積むエージェントループ側。
// - 型のみのファイルで実行時コードは無い（TypeScript の interface はコンパイル後に消える）。

import type {
  ModelReasoningMetadata,
  ModelStopReason,
  ModelStreamUsage,
} from './modelStreamEvent.js';

/** A completed text block. （完成したテキストブロック） */
// 【補足】`type: 'text'` のような文字列リテラル型は、下の ModelContentBlock ユニオン型で
// どの種類のブロックかを判別するための「判別子（discriminant）」。Java の sealed interface +
// instanceof の代わりに、`switch (block.type)` で型が絞り込まれる。
export interface ModelTextBlock {
  readonly type: 'text';
  readonly text: string;
}

/** A completed thinking block with its integrity signature. （完了した思考ブロック。改ざん検知用の署名付き） */
// 【補足】「思考（thinking）」はモデルが回答前に出力する推論過程。Anthropic などは署名（signature）を付け、
// 次ターンでそのまま送り返さないと検証エラーになるため、履歴に保持する必要がある。
export interface ModelThinkingBlock {
  readonly type: 'thinking';
  readonly thinking: string;
  readonly signature?: string;
  /** 随历史思考回传的记录身份、状态及原始摘要。 */
  // （上の中国語コメントの訳）履歴の思考と一緒に送り返す、記録の ID・状態・元の要約。
  readonly reasoning?: ModelReasoningMetadata;
}

/** A completed redacted thinking block. （完了した秘匿化（redacted）思考ブロック） */
// 【補足】安全上の理由で中身が暗号化され、人間には読めない思考ブロック。中身は使わないが、
// 次回リクエストで送り返さないと推論文脈が途切れるため保持する。
export interface ModelRedactedThinkingBlock {
  readonly type: 'redacted_thinking';
  /** Opaque provider data required to replay the reasoning context. （推論文脈を再現するのに必要な、プロバイダー固有の不透明データ） */
  readonly data: string;
  /** 与 data 属于同一条思考记录，回放时一并保留。 */
  // （上の中国語コメントの訳）data と同じ思考記録に属するので、再送（replay）時に一緒に保持する。
  readonly reasoning?: ModelReasoningMetadata;
}

/** A completed tool invocation block with its parsed input object. （完了したツール呼び出しブロック。入力はパース済みオブジェクト） */
export interface ModelToolUseBlock {
  readonly type: 'tool_use';
  readonly id: string;
  readonly name: string;
  /** Parsed from the incremental `input_json_delta` fragments. （少しずつ届く `input_json_delta` 断片を連結してパースしたもの） */
  readonly input: Record<string, unknown>;
  /** Present only when the accumulated fragments failed to parse as JSON. （連結した断片が JSON としてパースできなかったときだけ存在する） */
  // 【補足】パース失敗時は input が空オブジェクトになり、元の文字列がここに残る。
  // ツール実行側はこれを見て「引数が壊れている」エラーをモデルに返せる。
  readonly inputJson?: string;
  /** Opaque provider data (Gemini thought signature) replayed with history. （履歴と一緒に送り返すプロバイダー固有データ。Gemini の thought signature） */
  readonly thoughtSignature?: string;
}

// 【補足】完成ブロックのユニオン型（判別共用体）。`block.type` を見れば各メンバー型に絞り込める。
export type ModelContentBlock =
  | ModelTextBlock
  | ModelThinkingBlock
  | ModelRedactedThinkingBlock
  | ModelToolUseBlock;

/** Metadata for a tool_use block that started streaming but was abandoned before completion. （ストリーミングが始まったが完了前に放棄された tool_use ブロックのメタデータ） */
// 【補足】出力トークン上限（max_tokens）に達して途中で切れたツール呼び出しは、引数 JSON が不完全なので
// 実行できない。その事実を上位（エージェントループ）に伝えるために id と name だけ残す。
export interface ModelAbandonedToolCall {
  readonly index: number;
  readonly id: string;
  readonly name: string;
}

/**
 * Protocol-neutral aggregated outcome of one model stream: the same content
 * the `ModelStreamEvent` leg produced, assembled into a single result.
 *
 * Deliberately excludes billing, routing, and account metadata, and does not
 * reuse the legacy BetaMessage-compatible assembler shape.
 *
 * 日本語
 * 1 回のモデルストリームを集約した、プロトコル非依存の最終結果。`ModelStreamEvent` 側で流れた
 * 内容と同じものを 1 つの結果にまとめたもの。
 *
 * 課金・ルーティング・アカウント関連のメタデータは意図的に含めず、旧来の BetaMessage 互換の
 * 組み立て形式も再利用していない。
 * 【補足】「プロトコル非依存」とは、OpenAI Chat Completions / Anthropic Messages / Gemini / Responses API
 * など通信形式の違いを transport 層で吸収した後の共通形という意味。
 */
export interface ModelMessage {
  readonly messageId: string;
  readonly model: string;
  readonly blocks: readonly ModelContentBlock[];
  readonly stopReason?: ModelStopReason;
  readonly usage?: ModelStreamUsage;
  /** Open tool calls discarded at a `max_tokens` stop without execution. （`max_tokens` で停止した際、実行されずに破棄された未完了のツール呼び出し） */
  readonly abandonedToolCalls?: readonly ModelAbandonedToolCall[];
}

/**
 * Aggregate completion events, emitted by the stream aggregator into the
 * `events` leg as a supplement to the raw block-lifecycle primitives.
 *
 * Two completion dimensions:
 * - `content_block_complete`: one per finished content block, carried before
 *   the matching `content_block_stop` (mirroring the legacy assistant_block
 *   timing) so per-block consumers such as streaming tool execution can act
 *   immediately.
 * - `message_complete`: one per finished message, carried at end of stream
 *   with the fully aggregated outcome (same content `completed` resolves
 *   with) for consumers that read the whole message inline.
 *
 * Callers that only render incremental deltas can ignore this union
 * entirely.
 *
 * This is deliberately a separate union from `ModelStreamEvent`: the two
 * layers have different discriminant shapes (primitives carry `index`,
 * aggregate completions carry full content), and mixing them would force
 * every consumer to disambiguate layers before dispatching.
 *
 * 日本語
 * 集約済みの「完了イベント」。ストリーム集約器（aggregator）が、ブロックの開始/差分/終了という
 * 生のイベントに加えて `events` 側へ流す。
 *
 * 完了には 2 つの粒度がある:
 * - `content_block_complete`: コンテンツブロック 1 つが完成するたびに 1 回。対応する
 *   `content_block_stop` より「前」に流す（旧 assistant_block と同じタイミング）。こうすることで
 *   ストリーミング中のツール実行のような、ブロック単位で動く利用者がすぐに処理を始められる。
 * - `message_complete`: メッセージ 1 つが完成するたびに 1 回。ストリーム末尾で、完全に集約された
 *   結果（`completed` Promise が解決する値と同じ）を運ぶ。メッセージ全体をインラインで読みたい利用者向け。
 *
 * 差分を逐次描画するだけの呼び出し側は、このユニオンを完全に無視してよい。
 *
 * これを `ModelStreamEvent` と別のユニオンにしているのは意図的。2 つの層は判別子の形が異なり
 * （生イベントは `index` を持ち、集約完了イベントは完全なコンテンツを持つ）、混ぜると全利用者が
 * 処理を振り分ける前に「どちらの層のイベントか」を判定しなければならなくなるため。
 */
export interface ModelBlockCompleteEvent {
  readonly type: 'content_block_complete';
  readonly index: number;
  /**
   * The fully assembled block. The `input` of a `tool_use` block is the
   * parsed object; when the accumulated fragments failed to parse, the raw
   * JSON string is kept in `inputJson` instead.
   *
   * 日本語
   * 完全に組み立てられたブロック。`tool_use` ブロックの `input` はパース済みオブジェクト。
   * 断片の連結結果がパースできなかった場合は、生の JSON 文字列が代わりに `inputJson` に残る。
   */
  readonly block: ModelContentBlock;
}

export interface ModelMessageCompleteEvent {
  readonly type: 'message_complete';
  /** The fully aggregated message outcome, identical to `completed`. （完全に集約されたメッセージ結果。`completed` と同一内容） */
  readonly result: ModelMessage;
}

// 【補足】集約完了イベントの判別共用体。`event.type` で 2 種類を振り分ける。
export type ModelCompleteEvent =
  | ModelBlockCompleteEvent
  | ModelMessageCompleteEvent;
