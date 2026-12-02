/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HookExecutionOwner } from '../hooks/hook-execution-context.js';
import type { FunctionCall } from '@google/genai';
import type {
  ToolConfirmationOutcome,
  ToolConfirmationPayload,
} from '../tools/tools.js';

export enum MessageBusType {
  TOOL_CONFIRMATION_REQUEST = 'tool-confirmation-request',
  TOOL_CONFIRMATION_RESPONSE = 'tool-confirmation-response',
  TOOL_EXECUTION_SUCCESS = 'tool-execution-success',
  TOOL_EXECUTION_FAILURE = 'tool-execution-failure',
  HOOK_EXECUTION_REQUEST = 'hook-execution-request',
  HOOK_EXECUTION_RESPONSE = 'hook-execution-response',
  HOOK_PROGRESS = 'hook-progress',
}

export interface ToolConfirmationRequest {
  type: MessageBusType.TOOL_CONFIRMATION_REQUEST;
  toolCall: FunctionCall;
  correlationId: string;
  serverName?: string;
  /**
   * Optional rich details for the confirmation UI (diffs, counts, etc.)
   *
   * 日本語
   * 差分や件数など、確認画面に表示する追加情報です。省略できます。
   */
  details?: SerializableConfirmationDetails;
}

export interface ToolConfirmationResponse {
  type: MessageBusType.TOOL_CONFIRMATION_RESPONSE;
  correlationId: string;
  confirmed: boolean;
  /**
   * The specific outcome selected by the user.
   *
   * TODO: Make required after migration.
   *
   * 日本語
   * ユーザーが選んだ具体的な結果です。
   * 移行後に必須にする予定です。
   */
  outcome?: ToolConfirmationOutcome;
  /**
   * Optional payload (e.g., modified content for 'modify_with_editor').
   *
   * 日本語
   * 省略可能なペイロードです。たとえば 'modify_with_editor' の編集済み内容が入ります。
   */
  payload?: ToolConfirmationPayload;
  /**
   * When true, indicates that policy decision was ASK_USER and the tool should
   * show its legacy confirmation UI instead of auto-proceeding.
   *
   * 日本語
   * true は、ポリシー判定が ASK_USER だったことを示します。
   * ツールは自動実行をせず、従来の確認画面を表示します。
   */
  requiresUserConfirmation?: boolean;
}

/**
 * Data-only versions of ToolCallConfirmationDetails for bus transmission.
 *
 * 日本語
 * バスで転送するために、ToolCallConfirmationDetails からデータだけを取り出した型です。
 */
export type SerializableConfirmationDetails =
  | {
      type: 'info';
      title: string;
      prompt: string;
      urls?: string[];
    }
  | {
      type: 'edit';
      title: string;
      fileName: string;
      filePath: string;
      fileDiff: string;
      originalContent: string | null;
      newContent: string;
      isModifying?: boolean;
    }
  | {
      type: 'exec';
      title: string;
      command: string;
      rootCommand: string;
      rootCommands: string[];
      commands?: string[];
    }
  | {
      type: 'mcp';
      title: string;
      serverName: string;
      toolName: string;
      toolDisplayName: string;
    }
  | {
      type: 'exit_plan_mode';
      title: string;
      planPath: string;
    };

export interface ToolExecutionSuccess<T = unknown> {
  type: MessageBusType.TOOL_EXECUTION_SUCCESS;
  toolCall: FunctionCall;
  result: T;
}

export interface ToolExecutionFailure<E = Error> {
  type: MessageBusType.TOOL_EXECUTION_FAILURE;
  toolCall: FunctionCall;
  error: E;
}

export interface HookExecutionRequest {
  owner: HookExecutionOwner | undefined;
  type: MessageBusType.HOOK_EXECUTION_REQUEST;
  eventName: string;
  input: Record<string, unknown>;
  correlationId: string;
  /** Optional AbortSignal to cancel hook execution （フックの実行をキャンセルする AbortSignal です。省略できます。） */
  signal?: AbortSignal;
}

export interface HookExecutionResponse {
  type: MessageBusType.HOOK_EXECUTION_RESPONSE;
  correlationId: string;
  success: boolean;
  output?: Record<string, unknown>;
  error?: Error;
  /** Number of stop hooks that were executed （実行された停止フックの数です。） */
  stopHookCount?: number;
}

/**
 * How a single hook finished, as reported on {@link HookProgress}.
 * `cancelled` means the user aborted; `timeout` means the hook ran past its
 * own timeout. They are reported separately because a UI tells them apart.
 *
 * 日本語
 * 個々のフックの終了結果です。HookProgress で通知します。
 * cancelled はユーザーによる中断を、timeout はフック自身の制限時間超過を表します。
 * UI で区別できるよう結果を分けています。
 */
export type HookProgressOutcome =
  | 'success'
  | 'blocked'
  | 'error'
  | 'timeout'
  | 'cancelled';

/**
 * Published once when each hook starts and once when it ends, for every hook
 * event, whether the event was fired directly or through the bus. Purely
 * observational: nothing waits for a subscriber.
 *
 * 日本語
 * イベントが直接発火したかバス経由かにかかわらず、各フックの開始時と終了時に1回ずつ発行されます。
 * 状況の通知に使うため、購読側の処理完了は待ちません。
 */
export interface HookProgress {
  hookLifecycle?: import('../telemetry/hook-lifecycle-contract.js').HookLifecycleEvent;
  type: MessageBusType.HOOK_PROGRESS;
  phase: 'start' | 'end';
  /** HookEventName value, e.g. 'PreToolUse'. （'PreToolUse' などの HookEventName の値です。） */
  eventName: string;
  /** Display name: the hook's name, else its command, url, id or prompt. （表示名はフックの名前です。名前がない場合はコマンド、URL、ID、プロンプトのいずれかを使います。） */
  hookName: string;
  hookType: 'command' | 'http' | 'function' | 'prompt';
  /**
   * Opaque id for ONE hook execution: the same value on this hook's `start`
   * and its `end`, unique within the process. Consumers pair the two by it and
   * must never render it: it carries no meaning for a reader.
   *
   * 日本語
   * フック1回分の実行を表す、内部用の不透明な ID です。start と end で同じ値を使い、プロセス内で一意です。
   * 利用側は開始と終了の対応づけに使います。読者にとって意味を持たない値なので、表示には使いません。
   */
  invocationId: string;
  /**
   * The subagent whose turn ran this hook, when one did. A subagent's hooks
   * live in the parent registry and publish on the parent bus, so a consumer
   * that writes to a transcript needs this to pick the right one.
   *
   * 日本語
   * サブエージェントのターンで実行したフックの場合、そのサブエージェントを示します。
   * サブエージェントのフックは親のレジストリにあり、親のバスへ発行されます。
   * トランスクリプトに書き込む処理ではこの値を見て、どの記録に書くか決めます。
   */
  agentId?: string;
  /** 0-based position of this hook inside the event's batch. （イベント内のバッチにおけるフックの位置です。0から数えます。） */
  index: number;
  /** Number of hooks in the event's batch. （イベントのバッチに含まれるフック数です。） */
  total: number;
  /** The hook's configured statusMessage, when set. Both phases carry it. （設定されている場合はフックの statusMessage を示します。開始と終了の両方に含まれます。） */
  statusMessage?: string;
  /** end only. （end の場合だけ設定されます。） */
  durationMs?: number;
  /** end only. （end の場合だけ設定されます。） */
  outcome?: HookProgressOutcome;
  /** end only: the error message when the hook failed to run cleanly. （end の場合だけ設定される、フックが正常に動作しなかったときのエラーメッセージです。） */
  error?: string;
  /** end only: a command hook's exit code when its process ran to completion. （end の場合だけ設定されます。コマンドフックのプロセスが完了したときの終了コードです。） */
  exitCode?: number;
  /** end only: this hook's own systemMessage, not the aggregated one. （end の場合だけ、このフック固有の systemMessage を設定します。集約したメッセージは入りません。） */
  systemMessage?: string;
  /** end only: the reason given when outcome is 'blocked'. （end の場合だけ設定される、outcome が 'blocked' になった理由です。） */
  blockedReason?: string;
  /** end only: true when the hook was handed to the async registry. （end の場合だけ設定されます。フックが非同期レジストリに渡されたときは true です。） */
  async?: boolean;
  /**
   * end only: display level that overrides whatever a consumer would derive
   * from `outcome`. Not set by hook execution itself; reserved for replaying
   * async hook output, whose stderr is a warning rather than an error.
   *
   * 日本語
   * end の場合だけ設定される、outcome から利用側が求める表示レベルの上書き値です。
   * フックの実行処理では設定せず、非同期フックの出力を再生する場合に使います。このとき stderr は警告として表示します。
   */
  level?: 'info' | 'warning' | 'error';
}

export type Message =
  | ToolConfirmationRequest
  | ToolConfirmationResponse
  | ToolExecutionSuccess
  | ToolExecutionFailure
  | HookExecutionRequest
  | HookExecutionResponse
  | HookProgress;
