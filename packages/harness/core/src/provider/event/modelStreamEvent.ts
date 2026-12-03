/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル出力ストリームの「生イベント」型（プロトコル非依存）を定義する。
// - 各 transport（provider/transport/impl/ の messagesTransport.ts, chatCompletionsTransport.ts,
//   geminiTransport.ts, responsesTransport.ts）が、各社 API の SSE 応答をこの共通イベント列に変換する。
// - イベントの流れは Anthropic Messages API の形を踏襲している:
//   1. message_start → 2. content_block_start → 3. content_block_delta（複数回）
//   → 4. content_block_stop → （2〜4 をブロック数だけ繰り返す）→ 5. message_delta → 6. message_stop
// - これを集約して完成形にするのが provider/aggregate/defaultModelStreamAggregator.ts、
//   完成形の型は同ディレクトリの modelCompleteEvent.ts。

/**
 * 思考记录的回放元数据；响应与请求历史共用，不含协议 DTO 或重复密文。
 *
 * 日本語（上の中国語コメントの訳）
 * 思考記録を再送（replay）するためのメタデータ。応答とリクエスト履歴の両方で共用し、
 * プロトコル固有の DTO や重複した暗号文は含めない。
 * 【補足】主に OpenAI Responses API の reasoning アイテム（id / status / summary）を、
 * 次ターンのリクエストへ正しく送り返すために使う。
 */
export interface ModelReasoningMetadata {
  readonly id?: string;
  readonly type?: string;
  readonly status?: 'in_progress' | 'completed' | 'incomplete';
  readonly summary?: ReadonlyArray<{
    readonly type: string;
    readonly text: string;
  }>;
  readonly content?: ReadonlyArray<{
    readonly type: string;
    readonly text: string;
  }>;
}

/**
 * Protocol-neutral token usage reported by a model stream: input, output,
 * cache-read input, cache-creation input, and reasoning tokens.
 *
 * All counters are optional because providers expose different usage details
 * at different stages of the stream.
 *
 * 日本語
 * モデルストリームが報告する、プロトコル非依存のトークン使用量: 入力、出力、キャッシュ読み取り入力、
 * キャッシュ作成入力、推論（reasoning）トークン。
 *
 * プロバイダーによって、どの使用量をストリームのどの段階で出すかが異なるため、すべて省略可能にしている。
 * 【補足】例: Anthropic は message_start で入力、message_delta で出力を返す。OpenAI 互換 API は最後の
 * チャンクでまとめて返すことが多い。集約器が段階ごとの値をマージする。
 */
export interface ModelStreamUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadInputTokens?: number;
  readonly cacheCreationInputTokens?: number;
  readonly reasoningTokens?: number;
}

/** Why a normally completed model message stopped producing content. （正常完了したモデルメッセージが出力を止めた理由） */
// 【補足】end_turn=回答完了、tool_use=ツール呼び出しを要求して停止（エージェントループはツールを実行して続行）、
// max_tokens=出力上限に到達、refusal=安全上の拒否。エラーや中断はここに含めず例外として扱う。
export type ModelStopReason =
  | 'end_turn'
  | 'tool_use'
  | 'max_tokens'
  | 'refusal';

// 【補足】ストリーム開始イベント。メッセージ ID・実際に応答したモデル名・（あれば）入力トークン数を運ぶ。
export interface ModelMessageStartEvent {
  readonly type: 'message_start';
  readonly message: {
    readonly id: string;
    readonly role: 'assistant';
    readonly model: string;
    readonly usage?: ModelStreamUsage;
  };
}

// 【補足】以下 4 つは content_block_start（ブロック開始）のバリエーション。`index` はメッセージ内の
// ブロック番号で、後続の delta / stop イベントはこの index でどのブロックの続きかを示す。
// `text: ''` のように空文字リテラル型にしているのは「開始時点では中身は常に空」を型で表すため。
export interface ModelTextBlockStartEvent {
  readonly type: 'content_block_start';
  readonly index: number;
  readonly contentBlock: {
    readonly type: 'text';
    readonly text: '';
  };
}

export interface ModelThinkingBlockStartEvent {
  readonly type: 'content_block_start';
  readonly index: number;
  readonly contentBlock: {
    readonly type: 'thinking';
    readonly thinking: '';
    readonly reasoning?: ModelReasoningMetadata;
  };
}

export interface ModelRedactedThinkingBlockStartEvent {
  readonly type: 'content_block_start';
  readonly index: number;
  readonly contentBlock: {
    readonly type: 'redacted_thinking';
    /** Opaque provider data required to replay the reasoning context. （推論文脈を再現するのに必要な、プロバイダー固有の不透明データ） */
    readonly data: string;
    readonly reasoning?: ModelReasoningMetadata;
  };
}

export interface ModelToolUseBlockStartEvent {
  readonly type: 'content_block_start';
  readonly index: number;
  readonly contentBlock: {
    readonly type: 'tool_use';
    readonly id: string;
    readonly name: string;
    /** Tool input arrives incrementally through `input_json_delta` events. （ツール入力は `input_json_delta` イベントで少しずつ届く） */
    // 【補足】`Record<string, never>` は「キーを 1 つも持てない＝空オブジェクト `{}`」を表す型。
    readonly input: Readonly<Record<string, never>>;
    /** Opaque provider data (Gemini thought signature) replayed with history. （履歴と一緒に送り返すプロバイダー固有データ。Gemini の thought signature） */
    readonly thoughtSignature?: string;
  };
}

export type ModelContentBlockStartEvent =
  | ModelTextBlockStartEvent
  | ModelThinkingBlockStartEvent
  | ModelRedactedThinkingBlockStartEvent
  | ModelToolUseBlockStartEvent;

// 【補足】以下 4 つは content_block_delta（ブロックへの追記差分）のバリエーション。
// 集約器は同じ index の delta を順に連結してブロックを完成させる。
export interface ModelTextBlockDeltaEvent {
  readonly type: 'content_block_delta';
  readonly index: number;
  readonly delta: {
    readonly type: 'text_delta';
    readonly text: string;
  };
}

export interface ModelThinkingBlockDeltaEvent {
  readonly type: 'content_block_delta';
  readonly index: number;
  readonly delta: {
    readonly type: 'thinking_delta';
    readonly thinking: string;
  };
}

export interface ModelSignatureBlockDeltaEvent {
  readonly type: 'content_block_delta';
  readonly index: number;
  readonly delta: {
    readonly type: 'signature_delta';
    /** Opaque integrity data associated with a thinking block. （思考ブロックに紐づく、改ざん検知用の不透明データ） */
    readonly signature: string;
  };
}

export interface ModelToolInputBlockDeltaEvent {
  readonly type: 'content_block_delta';
  readonly index: number;
  readonly delta: {
    readonly type: 'input_json_delta';
    /** A JSON fragment; consumers parse it only after the block closes. （JSON の断片。利用側はブロックが閉じてから初めてパースする） */
    // 【補足】例: `{"pa` → `th":"a.t` → `xt"}` のように途中で切れて届くため、単体ではパースできない。
    readonly partial_json: string;
  };
}

export type ModelContentBlockDeltaEvent =
  | ModelTextBlockDeltaEvent
  | ModelThinkingBlockDeltaEvent
  | ModelSignatureBlockDeltaEvent
  | ModelToolInputBlockDeltaEvent;

export interface ModelContentBlockStopEvent {
  readonly type: 'content_block_stop';
  readonly index: number;
  /** 思考记录元数据可晚于文本到达，在关块时并入完整思考块。 */
  // （上の中国語コメントの訳）思考記録のメタデータはテキストより後に届くことがあるため、
  // ブロックを閉じるタイミングで完成した思考ブロックへマージする。
  readonly reasoning?: ModelReasoningMetadata;
}

/**
 * Final message-level state. This is emitted once after all content blocks,
 * not after each `content_block_stop`.
 *
 * 日本語
 * メッセージ全体の最終状態。各 `content_block_stop` の後ではなく、全ブロックの後に 1 回だけ流れる。
 * 【補足】停止理由（stopReason）と最終的なトークン使用量をここで受け取る。
 */
export interface ModelMessageDeltaEvent {
  readonly type: 'message_delta';
  readonly delta: {
    readonly stopReason: ModelStopReason;
  };
  readonly usage?: ModelStreamUsage;
}

export interface ModelMessageStopEvent {
  readonly type: 'message_stop';
}

/**
 * Protocol-neutral model output stream.
 *
 * Provider errors and cancellation are iterator failures rather than members
 * of this union. Provider billing, routing, and account metadata are excluded.
 *
 * 日本語
 * プロトコル非依存のモデル出力ストリーム。
 *
 * プロバイダーのエラーやキャンセルはこのユニオンのメンバーではなく、イテレーターの失敗
 * （`for await` ループ中の例外）として表現する。課金・ルーティング・アカウント情報は含めない。
 * 【補足】利用側は `for await (const ev of stream)` で受け取り、`switch (ev.type)` で処理を振り分ける。
 * エラーは try/catch で捕まえる設計なので、「error イベント」を別途扱う必要がない。
 */
export type ModelStreamEvent =
  | ModelMessageStartEvent
  | ModelContentBlockStartEvent
  | ModelContentBlockDeltaEvent
  | ModelContentBlockStopEvent
  | ModelMessageDeltaEvent
  | ModelMessageStopEvent;
