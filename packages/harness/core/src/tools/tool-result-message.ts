/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * tool-result-message.ts — Unified carrier for tool execution output
 * destined for conversation history.
 *
 * We use a discriminated union `ToolConversationMessage` for type-safe
 * exhaustive `switch/case` in consumers.
 *
 * Pipeline position:
 *   ToolUseResultBuilder.build() → ToolResultMessage[]
 *     → ToolExecutionResult.resultMessages
 *     → CompletedToolCall.resultMessages
 *     → ToolBridgeExecuteResult.allMessages
 *     → agent-loop conversationMessages
 *
 * 日本語
 * tool-result-message.ts — ツール実行の出力を会話履歴（conversation history）へ
 * 運ぶための統一的な入れ物（carrier）。
 *
 * 判別可能ユニオン（discriminated union）`ToolConversationMessage` を使い、
 * 利用側が `switch/case` で型安全かつ網羅的（exhaustive）に分岐できるようにしている。
 *
 * パイプライン上の位置: 上記の矢印のとおり、ToolUseResultBuilder.build() で生成され、
 * 実行結果 → 完了済みツール呼び出し → ツールブリッジ → エージェントループの会話メッセージへと渡る。
 */

// 【補足】このファイルの役割: ツール結果を「会話履歴に書き込むメッセージ」として表す型だけを定義する。
// 実体は tool-use-result-builder.ts の ToolUseResultBuilder.build() が生成し、
// tool-executor/streaming/streaming-tool-executor.ts（STE）や agent-loop が消費する。
// Java でいえば sealed interface + record 群に近い。`type` フィールドの文字列リテラルで種類を見分ける。
// 型だけのファイルなので実行時のロジックはない（コンパイル後はほぼ空になる）。

import type { ToolUseContext } from './tool-types.js';
/** 工具结果携带的缓存提示；由会话／请求边界映射到各自契约。 （ツール結果に付くキャッシュヒント。セッション／リクエストの境界でそれぞれの契約形式に変換される） */
// 【補足】Anthropic 系 API の prompt caching の `cache_control: { type: 'ephemeral' }` に相当する。
// ttl は任意のキャッシュ保持期間（例: '5m', '1h'）。プロバイダーごとの形式変換は送信側で行う。
export interface ToolResultCacheControl {
  readonly type: 'ephemeral';
  readonly ttl?: string;
}

/** 工具执行／结果收集阶段的文本，不依赖模型请求或 transcript 类型。 （ツール実行・結果収集段階のテキスト部品。モデルリクエストや transcript の型には依存しない） */
export interface ToolResultTextPart {
  readonly type: 'text';
  readonly text: string;
  readonly cacheControl?: ToolResultCacheControl;
}

/** 工具执行／结果收集阶段的图片，保留内联数据或 URL 引用。 （ツール実行・結果収集段階の画像部品。インラインデータか URL 参照のどちらかを保持する） */
// 【補足】source はユニオン型で、type: 'base64'（データ埋め込み）か type: 'url'（参照）のどちらか。
// 例: 画像ファイルを読むツールは base64 + mediaType 'image/png' を返す。
export interface ToolResultImagePart {
  readonly type: 'image';
  readonly source:
    | {
        readonly type: 'base64';
        readonly mediaType: string;
        readonly data: string;
      }
    | {
        readonly type: 'url';
        readonly url: string;
      };
  readonly cacheControl?: ToolResultCacheControl;
}

export type ToolResultContentPart = ToolResultTextPart | ToolResultImagePart;

/** 工具结果总线的正文；落盘与模型请求在各自边界转换。 （ツール結果バス上の本文。ディスク保存とモデルリクエストはそれぞれの境界で変換する） */
// 【補足】単純な文字列か、テキスト／画像部品の読み取り専用配列のどちらか。
// `readonly T[]` は Java の Collections.unmodifiableList に近く、型レベルで変更操作（push 等）を禁止する。
export type ToolResultContent = string | readonly ToolResultContentPart[];

// ---------------------------------------------------------------------------
// ToolResultMessage — the unified result item
// （ToolResultMessage — 統一された結果アイテム）
// ---------------------------------------------------------------------------

/**
 * A single item in the tool-result stream.
 *
 * Every injection source (tool data, hook context, permission feedback,
 * newMessages) produces one or more of these. They are collected by
 * ToolUseResultBuilder and yielded in a deterministic order.
 *
 * 日本語
 * ツール結果ストリーム内の 1 アイテム。
 *
 * すべての注入元（ツールのデータ、フックのコンテキスト、権限フィードバック、newMessages）が
 * これを 1 つ以上生成する。ToolUseResultBuilder が収集し、決まった順序で返す（yield する）。
 */
export interface ToolResultMessage {
  /** The conversation message to write to history. （履歴に書き込む会話メッセージ） */
  readonly message: ToolConversationMessage;

  /**
   * Optional context modifier piggybacked on this message.
   * Only the tool_result message should carry this.
   *
   * 日本語
   * このメッセージに相乗りさせる任意のコンテキスト変更関数。
   * tool_result メッセージだけがこれを持つべき。
   */
  readonly contextModifier?: ContextModifierEntry;
}

/**
 * A context modifier attached to a specific tool call.
 *
 * Applied by the STE:
 * - Serial tools: immediately after the tool completes.
 * - Concurrent tools: deferred to after the batch completes.
 *
 * 日本語
 * 特定のツール呼び出しに紐づくコンテキスト変更関数。
 *
 * STE（StreamingToolExecutor）が適用する:
 * - 逐次（serial）実行のツール: ツール完了直後に適用。
 * - 並行（concurrent）実行のツール: バッチ全体の完了後まで遅延して適用。
 *
 * 【補足】modifyContext は「古い ToolUseContext を受け取り新しいものを返す」純粋関数。
 * 並行ツールで即時適用すると、同じバッチ内の他ツールが途中で異なるコンテキストを見てしまうため遅延させる。
 */
export interface ContextModifierEntry {
  readonly toolCallId: string;
  readonly modifyContext: (ctx: ToolUseContext) => ToolUseContext;
}

// ---------------------------------------------------------------------------
// ToolConversationMessage — discriminated union
// （ToolConversationMessage — 判別可能ユニオン）
// ---------------------------------------------------------------------------

/**
 * Discriminated union of all message types that can appear on the
 * tool-result bus. Consumers should `switch` on `type` for exhaustive
 * handling.
 *
 * 日本語
 * ツール結果バスに現れうる全メッセージ型の判別可能ユニオン。
 * 利用側は `type` で `switch` し、網羅的に処理すること。
 *
 * 【補足】TypeScript では `switch (msg.type)` の各 case 内で msg の型が自動的に絞り込まれる
 * （型の narrowing）。Java の instanceof パターンマッチングに似ているが、判別キーは文字列リテラル。
 */
export type ToolConversationMessage =
  | ToolResultConversationMessage
  | HookContextConversationMessage
  | SupplementaryConversationMessage
  | StopConversationMessage;

/**
 * The primary tool_result — maps 1:1 with a tool_use block.
 * This is the primary data channel.
 *
 * 日本語
 * 主たる tool_result。tool_use ブロックと 1 対 1 に対応する主要なデータチャネル。
 *
 * 【補足】LLM API の仕様上、モデルが出した tool_use（toolCallId で識別）ごとに必ず対応する
 * tool_result を返す必要がある。欠けると次のリクエストが API 側でエラーになる。
 * isError: true ならモデルに「ツールが失敗した」と伝わる。
 */
export interface ToolResultConversationMessage {
  readonly type: 'tool_result';
  readonly toolCallId: string;
  readonly content: ToolResultContent;
  readonly isError: boolean;
}

/**
 * Hook-injected context (pre or post).
 *
 * P2 — reserved for system-reminder wrapping. Currently collected but
 * not consumed by agent-loop.
 *
 * 日本語
 * フックが注入したコンテキスト（ツール実行の前または後）。
 *
 * P2（優先度 2）— system-reminder で包む用途のために予約。現状は収集されるが
 * agent-loop では使われていない。
 *
 */
export interface HookContextConversationMessage {
  readonly type: 'hook_context';
  /** Source identifier, e.g. 'PreToolUse:ReadFile' or 'PostToolUse:Bash'. （発生元の識別子。例: 'PreToolUse:ReadFile'、'PostToolUse:Bash'） */
  readonly source: string;
  readonly text: string;
}

/**
 * Extra messages from ToolResult.newMessages.
 *
 * These produce independent messages in conversation history. Images that are
 * part of a tool's result belong in ToolResultConversationMessage instead.
 *
 * 日本語
 * ToolResult.newMessages から来る追加メッセージ。
 *
 * これらは会話履歴の中で独立したメッセージになる。ツール結果の一部である画像は
 * こちらではなく ToolResultConversationMessage に入れること。
 *
 */
export interface SupplementaryConversationMessage {
  readonly type: 'supplementary';
  readonly content: ToolResultContent;
}

/**
 * Hook/system requested stop — instructs the agent loop to cease
 * further LLM inference after processing the current batch.
 *
 * 日本語
 * フック／システムが要求した停止。現在のバッチを処理し終えたら、
 * それ以上の LLM 推論を行わないようエージェントループに指示する。
 *
 * 【補足】例: ツール結果に endsTurn: true がある場合、tools/streaming-tool-executor.ts が
 * ToolUseResultBuilder.addStop() でこれを積む。即座に中断せずバッチを処理し終えてから止まるのは、
 * 【推測】tool_use と tool_result の対応を壊さないため。
 *
 */
export interface StopConversationMessage {
  readonly type: 'stop';
  readonly reason: string;
}
