/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * エージェントのイベント型、エミッター、ライフサイクルのフックです。
 * エージェントランタイムの監視と通知の契約を定義します。
 * - 実行中に発行するイベント（ストリーミング、ツール呼び出しなど）の型
 * - EventEmitter を型付きで包む AgentEventEmitter
 * - 同期的なコールバック用のライフサイクルフック（ツール実行の前後と停止時）
 * @fileoverview Agent event types, emitter, and lifecycle hooks.
 *
 * Defines the observation/notification contracts for the agent runtime:
 * - Event types emitted during agent execution (streaming, tool calls, etc.)
 * - AgentEventEmitter — typed wrapper around EventEmitter
 * - Lifecycle hooks (pre/post tool use, stop) for synchronous callbacks
 */

import type { ToolLifecycleEvent } from '../../telemetry/tool-lifecycle.js';
import { EventEmitter } from 'events';
import type {
  ToolCallConfirmationDetails,
  ToolConfirmationOutcome,
  ToolResultBoundaryArtifact,
  ToolResultDisplay,
} from '../../tools/tools.js';
import type { Part, GenerateContentResponseUsageMetadata } from '@google/genai';
import type { AgentStatus } from './agent-types.js';
import type { RetryWaitEvent } from '../../utils/retry-wait.js';

type WithoutConfirmationCallback<T> = T extends unknown
  ? Omit<T, 'onConfirm'>
  : never;

export type AgentConfirmationDetails =
  WithoutConfirmationCallback<ToolCallConfirmationDetails>;

// ─── Event Types ────────────────────────────────────────────
//
// 日本語
// イベント型です。

export type AgentEvent =
  | 'start'
  | 'round_start'
  | 'round_end'
  | 'round_text'
  | 'stream_text'
  | 'tool_call'
  | 'tool_result'
  | 'tool_responses_finalized'
  | 'tool_output_update'
  | 'tool_waiting_approval'
  | 'tool_approval_resolved'
  | 'usage_metadata'
  | 'retry_wait'
  | 'external_message'
  | 'finish'
  | 'error'
  | 'status_change';

export enum AgentEventType {
  START = 'start',
  ROUND_START = 'round_start',
  ROUND_END = 'round_end',
  /** Complete round text, emitted once after streaming before tool calls. （ラウンドのテキスト全体です。ストリーム終了後、ツール呼び出しに先立って1回発行します。） */
  ROUND_TEXT = 'round_text',
  STREAM_TEXT = 'stream_text',
  TOOL_CALL = 'tool_call',
  TOOL_RESULT = 'tool_result',
  TOOL_RESPONSES_FINALIZED = 'tool_responses_finalized',
  TOOL_OUTPUT_UPDATE = 'tool_output_update',
  TOOL_WAITING_APPROVAL = 'tool_waiting_approval',
  TOOL_APPROVAL_RESOLVED = 'tool_approval_resolved',
  USAGE_METADATA = 'usage_metadata',
  /** Start/end of a retry-owned backoff sleep inside the round's request. （ラウンドの要求内で再試行が行うバックオフ待機の開始と終了です。） */
  RETRY_WAIT = 'retry_wait',
  /** External user message injected mid-run (e.g. via send_message). （実行中に send_message などで挿入された外部のユーザーメッセージです。） */
  EXTERNAL_MESSAGE = 'external_message',
  FINISH = 'finish',
  ERROR = 'error',
  STATUS_CHANGE = 'status_change',
}

// ─── Event Payloads ─────────────────────────────────────────
//
// 日本語
// イベントのペイロードです。

export interface AgentStartEvent {
  subagentId: string;
  name: string;
  model?: string;
  tools: string[];
  timestamp: number;
}

export interface AgentRoundEvent {
  subagentId: string;
  round: number;
  promptId: string;
  timestamp: number;
}

export interface AgentRoundTextEvent {
  subagentId: string;
  runId?: string;
  round: number;
  text: string;
  thoughtText: string;
  usageMetadata?: GenerateContentResponseUsageMetadata;
  timestamp: number;
}

export interface AgentStreamTextEvent {
  subagentId: string;
  runId?: string;
  round: number;
  text: string;
  /** Whether this text is reasoning/thinking content (as opposed to regular output) （通常の出力ではなく、推論や思考の内容を表すテキストかどうかを示します。） */
  thought?: boolean;
  timestamp: number;
}

export interface AgentUsageEvent {
  subagentId: string;
  round: number;
  usage: GenerateContentResponseUsageMetadata;
  durationMs?: number;
  timestamp: number;
}

export interface AgentToolCallEvent {
  subagentId: string;
  round: number;
  callId: string;
  name: string;
  args: Record<string, unknown>;
  modelFacingName?: string;
  modelFacingArgs?: Record<string, unknown>;
  description: string;
  /** Whether the tool's output should be rendered as markdown. （ツールの出力を Markdown として表示するかどうかを示します。） */
  isOutputMarkdown?: boolean;
  timestamp: number;
}

export interface AgentToolResultEvent {
  lifecycle?: ToolLifecycleEvent;
  subagentId: string;
  round: number;
  callId: string;
  name: string;
  success: boolean;
  error?: string;
  responseParts?: Part[];
  resultDisplay?: ToolResultDisplay;
  /** Path to the temp file where oversized output was saved. （大きすぎる出力を保存した一時ファイルのパスです。） */
  outputFile?: string;
  boundaryArtifact?: ToolResultBoundaryArtifact;
  durationMs?: number;
  timestamp: number;
}

export interface AgentToolResponsesFinalizedEvent {
  subagentId: string;
  round: number;
  responses: Array<{
    callId: string;
    responseParts: Part[];
    durationMs?: number;
  }>;
  timestamp: number;
}

export interface AgentToolOutputUpdateEvent {
  lifecycle?: ToolLifecycleEvent;
  subagentId: string;
  round: number;
  callId: string;
  /** Latest accumulated output for this tool call (replaces previous). （このツール呼び出しの、現時点までに蓄積した出力です。前回の値を置き換えます。） */
  outputChunk: ToolResultDisplay;
  /** PTY process PID — present when the tool runs in an interactive shell. （対話シェルで動くツールに設定する、PTY プロセスの PID です。） */
  pid?: number;
  /**
   * Wall-clock timestamp (ms since epoch) when the tool transitioned into
   * `executing` in the scheduler. Emitted once per call, from the first
   * scheduler update that sees the transition. Consumers should keep the
   * first value they see and ignore later events that re-carry it.
   *
   * 日本語
   * スケジューラーでツールが executing に移った時刻です。エポックからのミリ秒で表します。
   * 遷移を最初に検出したスケジューラー更新が、呼び出しごとに一度発行します。利用側は最初に受け取った値を使い、後続イベントに同じ値があっても無視します。
   */
  executionStartTime?: number;
  timestamp: number;
}

export interface AgentApprovalRequestEvent {
  subagentId: string;
  round: number;
  callId: string;
  name: string;
  description: string;
  /**
   * Original tool-call arguments. Use this — not `confirmationDetails`
   * — when forwarding to a permission policy, since
   * `confirmationDetails` is the UI-rendering shape (e.g. `fileDiff`,
   * `command`) which differs from the raw tool arguments.
   *
   * 日本語
   * ツール呼び出しの元の引数です。権限ポリシーに渡すときはこの値を使います。
   * confirmationDetails は fileDiff や command を持つ UI 描画用の形式であり、ツールの生の引数とは異なります。
   */
  args: Record<string, unknown>;
  confirmationDetails: AgentConfirmationDetails;
  respond: (
    outcome: ToolConfirmationOutcome,
    payload?: Parameters<ToolCallConfirmationDetails['onConfirm']>[1],
  ) => Promise<void>;
  timestamp: number;
}

/** The active approval was retired, before the tool batch returns results. （ツールのバッチが結果を返す前に、有効だった承認が取り下げられました。） */
export interface AgentApprovalResolvedEvent {
  subagentId: string;
  round: number;
  callId: string;
  timestamp: number;
}

export interface AgentExternalMessageEvent {
  subagentId: string;
  /** Source kind for observability; messages are parent send_message text. （監視用の送信元の種類です。メッセージは親の send_message から届いたテキストです。） */
  kind?: 'message' | 'notification';
  /** Raw message text (without any framing prefix). （接頭辞を付ける前のメッセージ本文です。） */
  text: string;
  timestamp: number;
}

export interface AgentFinishEvent {
  subagentId: string;
  terminateReason: string;
  /**
   * Which loop detector fired when terminateReason is LOOP_DETECTED
   * (issue #9450), so stops are attributable in journals/telemetry instead
   * of collapsing into one generic label.
   *
   * 日本語
   * terminateReason が LOOP_DETECTED の場合、どのループ検出器が作動したかを示します（issue #9450）。
   * ジャーナルやテレメトリーでは、単一の汎用ラベルにまとめず停止条件を識別できます。
   */
  loopType?: string;
  timestamp: number;
  rounds?: number;
  totalDurationMs?: number;
  totalToolCalls?: number;
  successfulToolCalls?: number;
  failedToolCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface AgentErrorEvent {
  subagentId: string;
  error: string;
  timestamp: number;
}

export type AgentRetryWaitEvent = RetryWaitEvent & {
  subagentId: string;
  round: number;
  promptId: string;
  timestamp: number;
};

export interface AgentStatusChangeEvent {
  agentId: string;
  previousStatus: AgentStatus;
  newStatus: AgentStatus;
  /** True when the transition to IDLE was caused by user cancelling the round. （ユーザーのラウンドのキャンセルで IDLE に遷移した場合は true です。） */
  roundCancelledByUser?: boolean;
  timestamp: number;
}

// ─── Event Map ──────────────────────────────────────────────
//
// 日本語
// イベントと型の対応表です。

/**
 * Maps each event type to its payload type for type-safe emit/on.
 *
 * 日本語
 * 各イベント型をペイロード型に対応づけ、emit や on を型安全にします。
 */
export interface AgentEventMap {
  [AgentEventType.START]: AgentStartEvent;
  [AgentEventType.ROUND_START]: AgentRoundEvent;
  [AgentEventType.ROUND_END]: AgentRoundEvent;
  [AgentEventType.ROUND_TEXT]: AgentRoundTextEvent;
  [AgentEventType.STREAM_TEXT]: AgentStreamTextEvent;
  [AgentEventType.TOOL_CALL]: AgentToolCallEvent;
  [AgentEventType.TOOL_RESULT]: AgentToolResultEvent;
  [AgentEventType.TOOL_RESPONSES_FINALIZED]: AgentToolResponsesFinalizedEvent;
  [AgentEventType.TOOL_OUTPUT_UPDATE]: AgentToolOutputUpdateEvent;
  [AgentEventType.TOOL_WAITING_APPROVAL]: AgentApprovalRequestEvent;
  [AgentEventType.TOOL_APPROVAL_RESOLVED]: AgentApprovalResolvedEvent;
  [AgentEventType.USAGE_METADATA]: AgentUsageEvent;
  [AgentEventType.RETRY_WAIT]: AgentRetryWaitEvent;
  [AgentEventType.EXTERNAL_MESSAGE]: AgentExternalMessageEvent;
  [AgentEventType.FINISH]: AgentFinishEvent;
  [AgentEventType.ERROR]: AgentErrorEvent;
  [AgentEventType.STATUS_CHANGE]: AgentStatusChangeEvent;
}

export type AgentEventListener<E extends keyof AgentEventMap> = (
  payload: AgentEventMap[E],
) => void;

// ─── Event Emitter ──────────────────────────────────────────
//
// 日本語
// イベントエミッターです。

export class AgentEventEmitter {
  private ee = new EventEmitter();

  on<E extends keyof AgentEventMap>(
    event: E,
    listener: AgentEventListener<E>,
  ): void {
    this.ee.on(event, listener as (...args: unknown[]) => void);
  }

  off<E extends keyof AgentEventMap>(
    event: E,
    listener: AgentEventListener<E>,
  ): void {
    this.ee.off(event, listener as (...args: unknown[]) => void);
  }

  rawListeners<E extends keyof AgentEventMap>(
    event: E,
  ): Array<AgentEventListener<E>> {
    return this.ee.rawListeners(event) as Array<AgentEventListener<E>>;
  }

  emit<E extends keyof AgentEventMap>(
    event: E,
    payload: AgentEventMap[E],
  ): void {
    this.ee.emit(event, payload);
  }
}

// ─── Lifecycle Hooks ────────────────────────────────────────
//
// 日本語
// ライフサイクルのフックです。

export interface PreToolUsePayload {
  subagentId: string;
  name: string; // subagent name（サブエージェントの名前です。）
  toolName: string;
  args: Record<string, unknown>;
  timestamp: number;
}

export interface PostToolUsePayload extends PreToolUsePayload {
  success: boolean;
  durationMs: number;
  errorMessage?: string;
}

export interface AgentStopPayload {
  subagentId: string;
  name: string; // subagent name（サブエージェントの名前です。）
  terminateReason: string;
  summary: Record<string, unknown>;
  timestamp: number;
}

export interface AgentHooks {
  preToolUse?(payload: PreToolUsePayload): Promise<void> | void;
  postToolUse?(payload: PostToolUsePayload): Promise<void> | void;
  onStop?(payload: AgentStopPayload): Promise<void> | void;
}
