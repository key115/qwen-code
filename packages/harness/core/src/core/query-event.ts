/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントループ query()（./agent-loop.ts）が yield するイベント型
// QueryEvent と、ループ終了時に返す Terminal（終了理由・使用量など）を定義する。
// QueryEvent は type フィールドで区別するユニオン型。request_start・stream_event などは一時的な
// 実行時イベントで、Message（user/assistant/system など）は会話履歴として永続化される。
// 利用側: SDK 出力への変換、TUI 表示、結果集計（./query-result-collector.ts）など。
import type { ModelMessage } from '../provider/event/modelCompleteEvent.js';
import type { ModelInferenceErrorKind } from '../provider/modelInferenceError.js';
import type { McpInfo } from '../mcp/tools/mcp-tool.js';
import type {
  ModelStopReason,
  ModelStreamEvent,
} from '../provider/event/modelStreamEvent.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';
import type { Message } from '../protocol/transcript/message.js';

// 【補足】プロバイダーのコンテンツフィルター（安全性フィルター）で応答がブロックされたときに表示する定型文。
export const CONTENT_FILTERED_MESSAGE =
  "Sorry, I'm unable to answer this question for now. Let's change the topic!";

export interface RequestStartEvent {
  type: 'request_start';
}

export interface AbandonedBlocksMetadata {
  readonly api_message_id: string;
  readonly from_block_index: number;
}

export interface StreamEvent {
  type: 'stream_event';
  event: ModelStreamEvent;
  /** 宿主请求身份，仅由最终协议出口投影。 （ホスト側のリクエスト識別子。最終的なプロトコル出力時にのみ反映される） */
  requestId?: string;
  parent_tool_use_id?: string | null;
  session_id?: string;
  /** Set on `message_stop` when trailing blocks were abandoned before completion. （完了前に末尾のブロックが破棄された場合に、`message_stop` イベントへ設定される） */
  abandoned_blocks?: AbandonedBlocksMetadata;
}

export interface AssistantBlockEvent {
  type: 'assistant_block';
  message: ModelMessage;
  index: number;
  requestId?: string;
  /** 执行前捕获的 MCP 原始身份，属于宿主，不进入模型块。 （実行前に記録した MCP ツールの元の識別情報。ホスト側の情報で、モデルのブロックには含めない） */
  mcpToolIdentities?: Record<string, McpInfo>;
}

export interface ErrorNotificationEvent {
  type: 'error_notification';
  error_type: string;
  message: string;
  status_code?: number;
  error_source?: string;
  error_code?: string;
  error_message?: string;
  error_details?: ErrorNotificationDetails;
  model?: string;
  timestamp: string;
}

export interface ErrorNotificationDetails {
  source?: string;
  name?: string;
  message?: string;
  code?: string;
  normalized_code?: ModelInferenceErrorKind;
  /** Present on new model errors. A null value represents an unknown source. （新しいモデルエラーにのみ存在する。null は発生源が不明であることを表す） */
  provider_source?: string | null;
  status_code?: number;
  transport?: string;
  retryable?: boolean;
}

// 【補足】壊れたツール呼び出しの再試行（malformed-tool-use.ts）を行う際、それまでに蓄積した
// 結果テキストを捨てるよう利用側に知らせるイベント。
export interface ResultTextResetEvent {
  type: 'result_text_reset';
  reason: 'malformed_tool_use_retry';
}

export type CommandLifecycleState =
  | 'queued'
  | 'started'
  | 'completed'
  | 'cancelled'
  | 'discarded';

/**
 * Runtime delivery state for a UUID-stamped queued command.
 *
 * `uuid` identifies the queued command. The SDK stream projection renames it
 * to `command_uuid` and adds a separate event UUID plus the session envelope.
 * This event is not persisted in the conversation transcript.
 *
 * 日本語
 * UUID が付いたキュー投入済みコマンドの、実行時の配送状態。
 *
 * `uuid` はキューに入ったコマンドを識別する。SDK ストリームへの変換時にこれは `command_uuid` に改名され、
 * 別途イベント自体の UUID とセッション情報の外枠（envelope）が追加される。
 * このイベントは会話のトランスクリプトには保存されない。
 */
export interface CommandLifecycleEvent {
  type: 'command_lifecycle';
  uuid: string;
  state: CommandLifecycleState;
}

export type QueryEvent =
  | RequestStartEvent
  | StreamEvent
  | AssistantBlockEvent
  | ErrorNotificationEvent
  | ResultTextResetEvent
  | CommandLifecycleEvent
  | Message;

// 【補足】永続化対象（＝会話履歴に残る Message）かどうかを判定する型ガード。
// 一時イベントの type を列挙して除外する方式なので、新しい一時イベント型を追加したらここにも足す必要がある。
export function isDurableQueryEvent(event: QueryEvent): event is Message {
  return (
    event.type !== 'request_start' &&
    event.type !== 'stream_event' &&
    event.type !== 'assistant_block' &&
    event.type !== 'error_notification' &&
    event.type !== 'result_text_reset' &&
    event.type !== 'command_lifecycle'
  );
}

// 【補足】Terminal.reason: end_turn = 正常終了、max_turns = ターン上限、abort = ユーザー中断、
// error = エラー、repeated_tool_call_denied = 拒否されたツール呼び出しの繰り返しで打ち切り。
export interface Terminal {
  reason:
    | 'end_turn'
    | 'max_turns'
    | 'abort'
    | 'error'
    | 'repeated_tool_call_denied';
  error?: Error;
  /** Model-level stop reason, distinct from the agent-loop execution result. （モデル側の停止理由。エージェントループとしての実行結果 reason とは別物） */
  modelStopReason?: ModelStopReason;
  requestId?: string;
  clientRequestId?: string;
  serverRequestId?: string;
  numTurns: number;
  usage: NonNullableUsage;
  durationMs: number;
  /** Correlation metadata populated by the Agent loop for downstream consumers. （後段の利用者のためにエージェントループが設定する、関連付け用のメタデータ） */
  requestSetId?: string;
  /** Detailed interrupt phase exposed as SDK result `terminal_reason`. （中断がどの段階で起きたかの詳細。SDK の結果では `terminal_reason` として公開される） */
  abortKind?: 'aborted_streaming' | 'aborted_tools';
  /** Hook 主动结束本轮的原因，同时暴露为 SDK result 的 terminal_reason。 （フックが自らこのターンを終了させた理由。SDK の結果では terminal_reason としても公開される） */
  terminalDetail?: 'hook_stopped';
  /** Hook 返回的 stopReason 原文，用于在 result 中保留阻断原因。 （フックが返した stopReason の原文。結果の中にブロック理由を残すために使う） */
  hookStopReason?: string;
}
