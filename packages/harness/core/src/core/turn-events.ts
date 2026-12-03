/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル応答ストリームのイベント型（ServerStreamEvent とその構成要素）と、
// 会話圧縮の結果情報（ChatCompressionInfo / CompressionStatus）の型を定義する。
// 型は Google の @google/genai SDK（Gemini API）の型を一部使っており、元になった Gemini CLI 由来の定義。
// 【推測】ModelEventType 系のイベント型は現在のエージェントループ（QueryEvent 系）ではほとんど使われておらず、
// 互換のために残っている。実際によく使われるのは CompressionStatus / ChatCompressionInfo で、
// compression-v2/（pipeline.ts、auto-compact.ts 等）や CLI の圧縮表示（CompressionMessage.tsx、compressCommand.ts）が参照する。
import type {
  FinishReason,
  FunctionDeclaration,
  GenerateContentResponseUsageMetadata,
} from '@google/genai';
import type { ToolResult } from '../tools/tools.js';
import type { SerializableConfirmationDetails } from '../tools/confirmation-details.js';
import type { ThoughtSummary } from '../utils/thoughtUtils.js';
import type {
  ToolCallRequestInfo,
  ToolCallResponseInfo,
} from '../tool-executor/types.js';

// 【補足】サーバー側（エージェント内部）で実行されるツールの最小インターフェース。
// name とスキーマ（FunctionDeclaration: モデルに見せる関数定義）を持ち、execute() で実行する。
export interface ServerTool {
  name: string;
  schema: FunctionDeclaration;
  execute(
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult>;
}

// 【補足】ストリームイベントの種類。TypeScript の enum は Java の enum に似ているが、ここでは
// 各メンバーに文字列値を割り当てた「文字列 enum」で、実行時にはその文字列として扱われる。
export enum ModelEventType {
  Content = 'content',
  ToolCallRequest = 'tool_call_request',
  ToolCallResponse = 'tool_call_response',
  ToolCallConfirmation = 'tool_call_confirmation',
  UserCancelled = 'user_cancelled',
  Error = 'error',
  ChatCompressed = 'chat_compressed',
  Thought = 'thought',
  MaxSessionTurns = 'max_session_turns',
  Finished = 'finished',
  Citation = 'citation',
  Retry = 'retry',
  ContextWindowWillOverflow = 'context_window_will_overflow',
  InvalidStream = 'invalid_stream',
  ModelInfo = 'model_info',
  AgentExecutionStopped = 'agent_execution_stopped',
  AgentExecutionBlocked = 'agent_execution_blocked',
}

// 【補足】以下 Server*Event 型はそれぞれ 1 種類のイベントを表す。`type` フィールドの値で種類を判別する
// （下の ServerStreamEvent ユニオン型で、`switch (event.type)` すると value の型が自動的に絞り込まれる）。
export type ServerRetryEvent = {
  type: ModelEventType.Retry;
};

// 【補足】エージェント実行が（フック等により）停止/ブロックされたことを表すイベント。
// contextCleared はコンテキストがクリアされたかどうか。
export type ServerAgentExecutionStoppedEvent = {
  type: ModelEventType.AgentExecutionStopped;
  value: {
    reason: string;
    systemMessage?: string;
    contextCleared?: boolean;
  };
};

export type ServerAgentExecutionBlockedEvent = {
  type: ModelEventType.AgentExecutionBlocked;
  value: {
    reason: string;
    systemMessage?: string;
    contextCleared?: boolean;
  };
};

// 【補足】次の要求がコンテキストウィンドウをあふれそうなときの警告イベント（推定トークン数と残り）。
export type ServerContextWindowWillOverflowEvent = {
  type: ModelEventType.ContextWindowWillOverflow;
  value: {
    estimatedRequestTokenCount: number;
    remainingTokenCount: number;
  };
};

export type ServerInvalidStreamEvent = {
  type: ModelEventType.InvalidStream;
};

export type ServerModelInfoEvent = {
  type: ModelEventType.ModelInfo;
  value: string;
};

export interface StructuredError {
  message: string;
  status?: number;
}

export interface ErrorEventValue {
  error: unknown;
}

// 【補足】応答終了時の情報。終了理由（FinishReason）とトークン使用量のメタデータ。
export interface FinishedEventValue {
  reason: FinishReason | undefined;
  usageMetadata: GenerateContentResponseUsageMetadata | undefined;
}

// 【補足】ツール実行前にユーザー確認が必要なときに送る詳細（どの呼び出しか + 確認ダイアログ用の情報）。
export interface ServerToolCallConfirmationDetails {
  request: ToolCallRequestInfo;
  details: SerializableConfirmationDetails;
}

export type ServerContentEvent = {
  type: ModelEventType.Content;
  value: string;
  traceId?: string;
};

export type ServerThoughtEvent = {
  type: ModelEventType.Thought;
  value: ThoughtSummary;
  traceId?: string;
};

export type ServerToolCallRequestEvent = {
  type: ModelEventType.ToolCallRequest;
  value: ToolCallRequestInfo;
};

export type ServerToolCallResponseEvent = {
  type: ModelEventType.ToolCallResponse;
  value: ToolCallResponseInfo;
};

export type ServerToolCallConfirmationEvent = {
  type: ModelEventType.ToolCallConfirmation;
  value: ServerToolCallConfirmationDetails;
};

export type ServerUserCancelledEvent = {
  type: ModelEventType.UserCancelled;
};

export type ServerErrorEvent = {
  type: ModelEventType.Error;
  value: ErrorEventValue;
};

// 【補足】会話圧縮の結果ステータス。数値 enum で、COMPRESSED = 1 から順に 2, 3, ... が振られる。
//   COMPRESSED: 成功 / COMPRESSION_FAILED_INFLATED_TOKEN_COUNT: 圧縮後の方がトークンが多くなり失敗
//   COMPRESSION_FAILED_TOKEN_COUNT_ERROR: トークン数計算の失敗 / COMPRESSION_FAILED_EMPTY_SUMMARY: 要約が空
//   NOOP: 圧縮不要で何もしなかった / CONTENT_TRUNCATED: 内容を切り詰めた
//   COMPRESSION_FAILED_PRECOMPACT_BLOCKED: PreCompact フックがブロック / COMPRESSION_FAILED_MODEL_REQUEST: 要約用モデル要求の失敗
// 【推測】数値のまま永続化・通信されている可能性があるため、途中にメンバーを挿入すると値がずれる点に注意。
export enum CompressionStatus {
  COMPRESSED = 1,
  COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,
  COMPRESSION_FAILED_TOKEN_COUNT_ERROR,
  COMPRESSION_FAILED_EMPTY_SUMMARY,
  NOOP,
  CONTENT_TRUNCATED,
  COMPRESSION_FAILED_PRECOMPACT_BLOCKED,
  COMPRESSION_FAILED_MODEL_REQUEST,
}

// 【補足】圧縮結果の詳細。圧縮前後のトークン数、ステータス、失敗時の理由やプロバイダーのエラー情報を持つ。
export interface ChatCompressionInfo {
  originalTokenCount: number;
  newTokenCount: number;
  compressionStatus: CompressionStatus;
  blockReason?: string;
  failureReason?: string;
  providerStatus?: number;
  providerCode?: string;
  providerSource?: string;
  /** Raw provider code, normalized ResultCode, or transport code. （プロバイダーの生のコード、正規化した ResultCode、または通信レベルのコード） */
  errorCode?: string;
  /** Dynamic error-code key used by the shared user-facing formatter. （ユーザー向けの共通フォーマッターが使う、動的なエラーコードのキー） */
  displayErrorCode?: string | number;
  /** Safe user-facing fallback when no dynamic text exists for the code. （そのコードに対応する動的な文言が無いときの、安全なユーザー向け代替メッセージ） */
  errorFallbackMessage?: string;
}

export type ServerChatCompressedEvent = {
  type: ModelEventType.ChatCompressed;
  value: ChatCompressionInfo | null;
};

export type ServerMaxSessionTurnsEvent = {
  type: ModelEventType.MaxSessionTurns;
};

export type ServerFinishedEvent = {
  type: ModelEventType.Finished;
  value: FinishedEventValue;
};

export type ServerCitationEvent = {
  type: ModelEventType.Citation;
  value: string;
};

// 【補足】ストリームイベント全種類のユニオン型（判別共用体）。受け取り側は type で分岐して処理する。
export type ServerStreamEvent =
  | ServerChatCompressedEvent
  | ServerCitationEvent
  | ServerContentEvent
  | ServerErrorEvent
  | ServerFinishedEvent
  | ServerMaxSessionTurnsEvent
  | ServerThoughtEvent
  | ServerToolCallConfirmationEvent
  | ServerToolCallRequestEvent
  | ServerToolCallResponseEvent
  | ServerUserCancelledEvent
  | ServerRetryEvent
  | ServerContextWindowWillOverflowEvent
  | ServerInvalidStreamEvent
  | ServerModelInfoEvent
  | ServerAgentExecutionStoppedEvent
  | ServerAgentExecutionBlockedEvent;
