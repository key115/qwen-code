/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI Responses API（/v1/responses）の HTTP リクエスト・入出力アイテム・
// レスポンス・SSE（Server-Sent Events）イベントの形を表す TypeScript 型定義だけを集めたファイル。
// 実行時コードは無い（型は JS 出力時に消える）。同ディレクトリの responses-converter.ts
// （Gemini 形式 ⇔ Responses 形式の変換）、responses-pipeline.ts（HTTP 送受信・ストリーム処理）、
// responses-reasoning-rejection.ts（reasoning 再送拒否のリトライ）などが import して使う。
// フィールド名がスネークケース（call_id 等）なのは、API の JSON をそのまま型付けしているため。
// 【補足】TypeScript の文字列リテラルのユニオン型（'low' | 'medium' | ...）は Java の enum に近いが、
// 実体はただの文字列で、型チェック時にのみ値が制限される。
import type { ReasoningEffort } from '../reasoning-effort.js';

// ── Request types ──────────────────────────────────────────────────────
// （リクエスト側の型）

export type ResponsesApiVerbosity = 'low' | 'medium' | 'high';
// The Responses API reasoning.effort enum (none, minimal, low, medium, high,
// xhigh, max) is a superset of the unified ReasoningEffort ladder.
// （Responses API の reasoning.effort の列挙値（none, minimal, low, medium, high, xhigh, max）は、
// 統一された ReasoningEffort の段階のスーパーセットである）
export type ResponsesApiReasoningEffort = ReasoningEffort | 'none' | 'minimal';
export type ResponsesApiReasoningSummary = 'auto' | 'concise' | 'detailed';
export type ResponsesApiServiceTier = 'auto' | 'priority';

export interface ResponsesApiTextControls {
  format?: ResponsesApiTextFormat;
  verbosity?: ResponsesApiVerbosity;
}

export interface ResponsesApiTextFormat {
  type: 'text' | 'json_schema';
  strict?: boolean;
  schema?: Record<string, unknown>;
  name?: string;
}

export interface ResponsesApiReasoning {
  effort?: ResponsesApiReasoningEffort;
  summary?: ResponsesApiReasoningSummary;
}

export interface ResponsesApiToolFunction {
  type: 'function';
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  strict?: boolean;
}

export interface ResponsesApiToolCustom {
  type: 'custom';
  name: string;
  description?: string;
  format: { type: 'text' };
}

// 【補足】ツール定義は 2 種類: JSON Schema で引数を定義する通常の function ツールと、
// 自由形式テキストを入力に取る custom ツール。`|` で並べたユニオン型は type フィールドで判別する
// 「判別可能ユニオン（discriminated union）」で、switch (tool.type) で型が絞り込まれる。
export type ResponsesApiTool =
  | ResponsesApiToolFunction
  | ResponsesApiToolCustom;

export type ResponsesApiTruncation =
  | 'auto'
  | 'disabled'
  | { type: 'auto' | 'disabled' };

// 【補足】POST /responses に送るリクエストボディ全体。input が会話履歴（入力アイテムの配列）、
// instructions がシステムプロンプト相当。`?` 付きのプロパティは省略可能（undefined 可）。
// previous_response_id / store はサーバー側に会話状態を保持させる場合に使う。
export interface ResponsesApiRequest {
  model: string;
  input: ResponsesApiInputItem[];
  instructions?: string;
  tools?: ResponsesApiTool[];
  tool_choice?: string;
  parallel_tool_calls?: boolean;
  truncation?: ResponsesApiTruncation;
  previous_response_id?: string;
  prompt_cache_key?: string;
  prompt_cache_options?: {
    mode?: 'implicit' | 'explicit';
    ttl?: '30m' | '12h';
  };
  reasoning?: ResponsesApiReasoning;
  text?: ResponsesApiTextControls;
  service_tier?: ResponsesApiServiceTier;
  include?: string[];
  store?: boolean;
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  max_output_tokens?: number;
  metadata?: Record<string, string>;
}

// ── Input item types (what we send) ────────────────────────────────────
// （入力アイテムの型: こちらから送るもの）
// 【補足】Responses API では会話履歴を「メッセージ」「ツール呼び出し」「ツール出力」「推論（reasoning）」
// などの型付きアイテムの平坦な配列で表す。ツール呼び出しと出力は call_id で対応付けられる。

export type ResponsesApiInputItem =
  | ResponsesApiMessageItem
  | ResponsesApiFunctionCallItem
  | ResponsesApiFunctionCallOutputItem
  | ResponsesApiCustomToolCallItem
  | ResponsesApiCustomToolCallOutputItem
  | ResponsesApiItemReference
  | ResponsesApiReasoningItem;

export type ResponsesApiReasoningStatus =
  | 'completed'
  | 'in_progress'
  | 'incomplete';

export interface ResponsesApiReasoningContent {
  type: 'reasoning_text';
  text: string;
}

// 【補足】再送する reasoning アイテムは 2 形態: OpenAI の暗号化形式（encrypted_content + summary）と、
// 平文の推論テキストを持つ形式（content）。`content?: never` は「このプロパティは存在してはならない」
// という指定で、両形態が混ざらないよう型で排他にしている。
export interface ResponsesApiEncryptedReasoningItem {
  type: 'reasoning';
  id: string;
  status?: ResponsesApiReasoningStatus;
  encrypted_content: string;
  summary: Array<{ type: string; text: string }>;
  content?: never;
}

export interface ResponsesApiPlaintextReasoningItem {
  type: 'reasoning';
  id: string;
  status?: ResponsesApiReasoningStatus;
  summary?: Array<{ type: string; text: string }>;
  content: ResponsesApiReasoningContent[];
  encrypted_content?: never;
}

export type ResponsesApiReasoningItem =
  | ResponsesApiEncryptedReasoningItem
  | ResponsesApiPlaintextReasoningItem;

export interface ResponsesApiMessageItem {
  type: 'message';
  role: 'user' | 'assistant' | 'system' | 'developer';
  content: string | ResponsesApiContentPart[];
  phase?: 'commentary' | 'final_answer';
}

export type ResponsesApiContentPart =
  | ResponsesApiTextPart
  | ResponsesApiImagePart
  | ResponsesApiAudioPart
  | ResponsesApiVideoPart;

export interface ResponsesApiTextPart {
  type: 'input_text';
  text: string;
  prompt_cache_breakpoint?: { mode: 'explicit'; ttl?: '30m' | '12h' };
}

export interface ResponsesApiImagePart {
  type: 'input_image';
  image_url: string;
  detail?: 'auto' | 'low' | 'high';
}

// 【補足】`&` は交差型（intersection）。音声は data（インラインのデータ）か audio_url の
// どちらか一方だけを持つ、という排他条件を never を使って表現している。
export type ResponsesApiAudioPart = {
  type: 'input_audio';
  format: string;
} & ({ data: string; audio_url?: never } | { audio_url: string; data?: never });

export interface ResponsesApiVideoPart {
  type: 'input_video';
  video_url: string;
}

export interface ResponsesApiFunctionCallItem {
  type: 'function_call';
  call_id: string;
  name: string;
  arguments: string;
}

export interface ResponsesApiFunctionCallOutputItem {
  type: 'function_call_output';
  call_id: string;
  output: string | ResponsesApiContentPart[];
}

export interface ResponsesApiCustomToolCallItem {
  type: 'custom_tool_call';
  call_id: string;
  name: string;
  input: string;
}

export interface ResponsesApiCustomToolCallOutputItem {
  type: 'custom_tool_call_output';
  call_id: string;
  output: string;
}

export interface ResponsesApiItemReference {
  type: 'item_reference';
  item_id: string;
}

// ── Output item types (what we receive) ────────────────────────────────
// （出力アイテムの型: API から受け取るもの）

export interface ResponsesApiOutputMessage {
  type: 'message';
  id: string;
  role: 'assistant';
  content: ResponsesApiOutputContentPart[];
  phase?: 'commentary' | 'final_answer';
}

export interface ResponsesApiOutputTextPart {
  type: 'output_text';
  text: string;
}

export interface ResponsesApiOutputRefusalPart {
  type: 'refusal';
  refusal: string;
}

export type ResponsesApiOutputContentPart =
  | ResponsesApiOutputTextPart
  | ResponsesApiOutputRefusalPart;

export interface ResponsesApiOutputFunctionCall {
  type: 'function_call';
  id: string;
  call_id: string;
  name: string;
  arguments: string;
}

export interface ResponsesApiOutputReasoningSummary {
  type: 'reasoning';
  id: string;
  status?: ResponsesApiReasoningStatus;
  summary?: ResponsesApiReasoningSummaryContent[];
  content?: ResponsesApiReasoningContent[];
  encrypted_content?: string;
}

export interface ResponsesApiReasoningSummaryContent {
  type: 'summary_text';
  text: string;
}

export type ResponsesApiOutputItem =
  | ResponsesApiOutputMessage
  | ResponsesApiOutputFunctionCall
  | (ResponsesApiCustomToolCallItem & { id: string })
  | ResponsesApiOutputReasoningSummary;

// ── Response envelope ──────────────────────────────────────────────────
// （レスポンス全体の封筒（envelope）型。usage はトークン使用量で、キャッシュヒット数や
// 推論トークン数の内訳も含む）

export interface ResponsesApiUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  input_tokens_details?: {
    cached_tokens?: number;
  };
  output_tokens_details?: {
    reasoning_tokens?: number;
  };
}

export interface ResponsesApiResponse {
  id: string;
  object: 'response';
  status: 'completed' | 'failed' | 'incomplete' | 'in_progress';
  output: ResponsesApiOutputItem[];
  usage?: ResponsesApiUsage;
  model?: string;
  error?: {
    code: string;
    message: string;
  };
}

// ── SSE event types ────────────────────────────────────────────────────
// （SSE イベントの型）
// 【補足】stream: true のとき、API は "event: <種別>\ndata: <JSON>" の SSE を逐次送ってくる。
// *.delta が差分（テキストやツール引数の断片）、*.done が確定、response.completed/failed/incomplete が
// ストリーム終了を表す。responses-pipeline.ts がこれらを Gemini 形式のチャンクに変換する。

export type ResponsesSSEEventType =
  | 'response.created'
  | 'response.in_progress'
  | 'response.output_item.added'
  | 'response.output_item.done'
  | 'response.content_part.added'
  | 'response.content_part.done'
  | 'response.output_text.delta'
  | 'response.output_text.done'
  | 'response.refusal.delta'
  | 'response.refusal.done'
  | 'response.function_call_arguments.delta'
  | 'response.function_call_arguments.done'
  | 'response.custom_tool_call_input.delta'
  | 'response.custom_tool_call_input.done'
  | 'response.reasoning_text.delta'
  | 'response.reasoning_text.done'
  | 'response.reasoning_summary_part.added'
  | 'response.reasoning_summary_part.done'
  | 'response.reasoning_summary_text.delta'
  | 'response.reasoning_summary_text.done'
  | 'response.completed'
  | 'response.failed'
  | 'response.incomplete'
  | 'error';

export interface ResponsesSSEEvent {
  event: ResponsesSSEEventType;
  data: Record<string, unknown>;
}
