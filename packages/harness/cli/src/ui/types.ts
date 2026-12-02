/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CompressionStatus,
  type ThoughtSummary,
  type SubmitPromptActionReturn,
  type SerializableConfirmationDetails,
  type ToolResultDisplay,
  type Kind,
  type SystemSubtype,
  type Message,
  CoreToolCallStatus,
  checkExhaustive,
  type SubagentActivityItem,
} from '@qwen-code/core';
import type { PartListUnion } from '@google/genai';
import { type ReactNode } from 'react';

export { CoreToolCallStatus };
export type {
  ThoughtSummary,
  SerializableConfirmationDetails,
  ToolResultDisplay,
};

// Only defining the state enum needed by the UI
// UI が必要とする状態の列挙型だけを定義する。
export enum StreamingState {
  Idle = 'idle',
  Responding = 'responding',
  WaitingForConfirmation = 'waiting_for_confirmation',
}

export enum ToolCallStatus {
  Pending = 'Pending',
  Canceled = 'Canceled',
  Confirming = 'Confirming',
  Executing = 'Executing',
  Success = 'Success',
  Error = 'Error',
}

/**
 * Maps core tool call status to a simplified UI status.
 */
// コアのツール呼び出しの状態を、UI 用の簡略化した状態に対応付ける。
export function mapCoreStatusToDisplayStatus(
  coreStatus: CoreToolCallStatus,
): ToolCallStatus {
  switch (coreStatus) {
    case CoreToolCallStatus.Validating:
      return ToolCallStatus.Pending;
    case CoreToolCallStatus.AwaitingApproval:
      return ToolCallStatus.Confirming;
    case CoreToolCallStatus.Executing:
      return ToolCallStatus.Executing;
    case CoreToolCallStatus.Success:
      return ToolCallStatus.Success;
    case CoreToolCallStatus.Cancelled:
      return ToolCallStatus.Canceled;
    case CoreToolCallStatus.Error:
      return ToolCallStatus.Error;
    case CoreToolCallStatus.Scheduled:
      return ToolCallStatus.Pending;
    default:
      return checkExhaustive(coreStatus);
  }
}

/**
 * --- TYPE GUARDS ---
 */
// 型ガード。

export const isTodoList = (res: unknown): res is { todos: unknown[] } =>
  typeof res === 'object' &&
  res !== null &&
  'todos' in res &&
  Array.isArray((res as { todos?: unknown }).todos);

export interface ToolCallEvent {
  type: 'tool_call';
  status: CoreToolCallStatus;
  callId: string;
  name: string;
  args: Record<string, never>;
  resultDisplay: ToolResultDisplay | undefined;
  confirmationDetails: SerializableConfirmationDetails | undefined;
  correlationId?: string;
}

export interface IndividualToolCallDisplay {
  callId: string;
  parentCallId?: string;
  name: string;
  args?: Record<string, unknown>;
  description: string;
  /** Raw command or concise title (e.g. from getDisplayTitle()). Falls back to description. */
  // 元のコマンドまたは短い見出し（getDisplayTitle() の戻り値など）。
  // なければ説明を使う。
  displayTitle?: string;
  resultDisplay: ToolResultDisplay | undefined;
  status: CoreToolCallStatus;
  // True when the tool was initiated directly by the user (slash/@/shell flows).
  // スラッシュコマンド、@、シェルなどからユーザーが直接開始したツールなら true。
  isClientInitiated?: boolean;
  kind?: Kind;
  confirmationDetails: SerializableConfirmationDetails | undefined;
  renderOutputAsMarkdown?: boolean;
  /** Stable execution start time used to derive live shell elapsed time. */
  // 実行中のシェルの経過時間を計算するために保持する開始時刻。
  startedAt?: number;
  executionId?: number;
  outputFile?: string;
  correlationId?: string;
  planModeActive?: boolean;
  progressMessage?: string;
  originalRequestName?: string;
  progress?: number;
  progressTotal?: number;
  /** Live progress metadata for shell commands (totalLines / totalBytes). */
  // 実行中のシェルコマンドの進捗情報（totalLines と totalBytes）。
  shellProgress?: { totalLines?: number; totalBytes: number };
  subagentHistory?: SubagentActivityItem[];
}

export interface CompressionProps {
  isPending: boolean;
  originalTokenCount: number | null;
  newTokenCount: number | null;
  compressionStatus: CompressionStatus | null;
  failureReason?: string;
  providerStatus?: number;
  providerCode?: string;
  providerSource?: string;
  displayErrorCode?: string | number;
  errorFallbackMessage?: string;
  trigger?: 'manual' | 'auto';
}

export interface ModelQueueProps {
  status: 'queued' | 'ready';
  requestId?: string;
  requestSetId?: string;
  modelKey?: string;
  queueType?: string;
  queueCount?: number;
  initialQueueCount?: number;
  waitTimeMs?: number;
  waitElapsedMs?: number;
  maxWaitMs?: number;
  serviceAvailable?: boolean;
  progress: number;
}

export interface HistoryItemBase {
  text?: string; // Text content for user/gemini/info/error messages（ユーザー、gemini、情報、エラーメッセージの本文。）
  /** Stable source identity used by transcript render windows and React keys. */
  // 履歴の描画範囲と React のキーで使う、元の項目を識別する固定の値。
  renderKey?: string;
  /** Visible in the current UI, but never written to the session transcript. */
  // 現在の UI には表示するが、セッションの記録には書き込まない。
  omitFromTranscript?: boolean;
  /** Visible in the TUI, but omitted from the context sent with future turns. */
  // TUI には表示するが、以降のターンで送信するコンテキストには含めない。
  excludedFromContext?: boolean;
  /** Associated tool call ID (maps to IndividualToolCallDisplay.callId). Used to reorder ancillary items next to their tool_group. */
  // 関連するツール呼び出しの ID。
  // IndividualToolCallDisplay.callId に対応し、付随項目をその tool_group の隣に並べるために使う。
  toolCallId?: string;
  /** Marks this item as ancillary to a tool execution (e.g. hook warning). Ancillary items can be absorbed by collapsed read-only groups. */
  // フックの警告など、項目がツール実行に付随することを示す。
  // 読み取り専用のグループを折りたたむ際には、付随項目もその中にまとめられる。
  isAncillary?: boolean;
}

export type HistoryItemUser = HistoryItemBase & {
  type: 'user';
  text: string;
};

export type HistoryItemGemini = HistoryItemBase & {
  type: 'gemini';
  text: string;
};

export type HistoryItemGeminiContent = HistoryItemBase & {
  type: 'gemini_content';
  text: string;
};

export type HistoryItemCustomContent = HistoryItemBase & {
  type: 'custom_content';
  content: ReactNode;
};

export interface HistoryItemInlineLink {
  text: string;
  href: string;
}

export type HistoryItemTranscriptSubtype = Extract<
  SystemSubtype,
  | 'hook_started'
  | 'hook_progress'
  | 'hook_response'
  | 'local_command_output'
>;

export type HistoryItemInfo = HistoryItemBase & {
  type: 'info';
  text: string;
  /** Render an animated activity marker while this pending item is live. */
  // この保留項目が進行中の間は、動作中を示すアニメーションを表示する。
  activity?: boolean;
  customContent?: ReactNode;
  links?: HistoryItemInlineLink[];
  secondaryText?: string;
  source?: string;
  transcriptSubtype?: HistoryItemTranscriptSubtype;
  icon?: string;
  color?: string;
};

export type HistoryItemError = HistoryItemBase & {
  type: 'error';
  text: string;
  transcriptSubtype?: Extract<SystemSubtype, 'local_command_output'>;
};

export type HistoryItemWarning = HistoryItemBase & {
  type: 'warning';
  text: string;
  transcriptSubtype?: SystemSubtype;
};

export type HistoryItemAbout = HistoryItemBase & {
  type: 'about';
  cliVersion: string;
  osVersion: string;
  modelVersion: string;
  selectedAuthType: string;
  userEmail?: string;
};

export type HistoryItemHelp = HistoryItemBase & {
  type: 'help';
  timestamp: Date;
};

export interface HistoryItemStatsBase extends HistoryItemBase {
  selectedAuthType?: string;
  userEmail?: string;
  currentModel?: string;
}

export type HistoryItemStats = HistoryItemStatsBase & {
  type: 'stats';
  duration: string;
};

export type HistoryItemModelStats = HistoryItemStatsBase & {
  type: 'model_stats';
};

export type HistoryItemToolStats = HistoryItemBase & {
  type: 'tool_stats';
};

export type HistoryItemModel = HistoryItemBase & {
  type: 'model';
  model: string;
};

export type HistoryItemQuit = HistoryItemBase & {
  type: 'quit';
  duration: string;
};

export type HistoryItemToolGroup = HistoryItemBase & {
  type: 'tool_group';
  tools: IndividualToolCallDisplay[];
  borderTop?: boolean;
  borderBottom?: boolean;
  borderColor?: string;
  borderDimColor?: boolean;
};

export type HistoryItemUserShell = HistoryItemBase & {
  type: 'user_shell';
  text: string;
};

export type HistoryItemCompression = HistoryItemBase & {
  type: 'compression';
  compression: CompressionProps;
};

export type HistoryItemModelQueue = HistoryItemBase & {
  type: 'model_queue';
  modelQueue: ModelQueueProps;
};

export type HistoryItemThinking = HistoryItemBase & {
  type: 'thinking';
  thought: ThoughtSummary;
};

export type HistoryItemHint = HistoryItemBase & {
  type: 'hint';
  text: string;
};

export type HistoryItemSubagent = HistoryItemBase & {
  type: 'subagent';
  agentName: string;
  messages: Message[];
  parentToolUseId?: string;
};

export interface ToolDefinition {
  name: string;
  displayName: string;
  description?: string;
  serverName?: string;
}

// Individually exported types extending HistoryItemBase
// HistoryItemBase を拡張し、個別にエクスポートする型。
export type HistoryItemWithoutId =
  | HistoryItemUser
  | HistoryItemUserShell
  | HistoryItemGemini
  | HistoryItemGeminiContent
  | HistoryItemCustomContent
  | HistoryItemInfo
  | HistoryItemError
  | HistoryItemWarning
  | HistoryItemAbout
  | HistoryItemHelp
  | HistoryItemToolGroup
  | HistoryItemStats
  | HistoryItemModelStats
  | HistoryItemToolStats
  | HistoryItemModel
  | HistoryItemQuit
  | HistoryItemCompression
  | HistoryItemModelQueue
  | HistoryItemThinking
  | HistoryItemHint
  | HistoryItemSubagent;

export type HistoryItem = HistoryItemWithoutId & { id: number };

// Message types used by internal command feedback (subset of HistoryItem types)
// 内部コマンドの結果通知に使うメッセージ型。
// HistoryItem の型の一部。
export enum MessageType {
  INFO = 'info',
  ERROR = 'error',
  WARNING = 'warning',
  USER = 'user',
  ABOUT = 'about',
  HELP = 'help',
  STATS = 'stats',
  MODEL_STATS = 'model_stats',
  TOOL_STATS = 'tool_stats',
  QUIT = 'quit',
  GEMINI = 'gemini',
  COMPRESSION = 'compression',
  MODEL_QUEUE = 'model_queue',
  HINT = 'hint',
}

// Simplified message structure for internal feedback
// 内部の結果通知用に簡略化したメッセージの構造。
export type FeedbackMessage =
  | {
      type: MessageType.INFO | MessageType.ERROR | MessageType.USER;
      content: string; // Renamed from text for clarity in this context（この文脈で用途が分かるよう、text から改名した。）
      timestamp: Date;
    }
  | {
      type: MessageType.ABOUT;
      timestamp: Date;
      cliVersion: string;
      osVersion: string;
      modelVersion: string;
      selectedAuthType: string;
      userEmail?: string;
      content?: string; // Optional content, not really used for ABOUT（任意の内容。ABOUT ではほとんど使わない。）
    }
  | {
      type: MessageType.HELP;
      timestamp: Date;
      content?: string; // Optional content, not really used for HELP（任意の内容。HELP ではほとんど使わない。）
    }
  | {
      type: MessageType.STATS;
      timestamp: Date;
      duration: string;
      content?: string;
    }
  | {
      type: MessageType.MODEL_STATS;
      timestamp: Date;
      content?: string;
    }
  | {
      type: MessageType.TOOL_STATS;
      timestamp: Date;
      content?: string;
    }
  | {
      type: MessageType.QUIT;
      timestamp: Date;
      duration: string;
      content?: string;
    }
  | {
      type: MessageType.COMPRESSION;
      compression: CompressionProps;
      timestamp: Date;
    };

export interface ConsoleMessageItem {
  type: 'log' | 'warn' | 'error' | 'debug' | 'info';
  content: string;
  count: number;
}

/**
 * Result type for a slash command that should immediately result in a prompt
 * being submitted to the model.
 */
// 直ちにモデルへプロンプトを送るスラッシュコマンドの結果型。
export type SubmitPromptResult = SubmitPromptActionReturn & {
  /** Prompt slash-command invocation that produced this model query. */
  // このモデル問い合わせの元になったプロンプト用スラッシュコマンドの呼び出し。
  commandInvocationId?: string;
};

/**
 * Defines the result of the slash command processor for its consumer in the
 * local TUI session-owner path.
 */
// ローカル TUI がセッションを所有する経路で、スラッシュコマンドの処理側が利用側に返す結果を定義する。
export type SlashCommandProcessorResult =
  | {
      type: 'schedule_tool';
      toolName: string;
      toolArgs: Record<string, unknown>;
      postSubmitPrompt?: PartListUnion;
    }
  | {
      type: 'handled'; // Indicates the command was processed and no further action is needed.（コマンドの処理が済み、追加操作が不要であることを示す。）
    }
  | SubmitPromptResult;

export interface ConfirmationRequest {
  prompt: ReactNode;
  onConfirm: (confirm: boolean) => void;
  onCancel?: () => void;
  showCancelOption?: boolean;
  hideTitle?: boolean;
  confirmLabel?: string;
  cancelLabel?: string;
}

/** One hook of the batch currently shown in the status row. */
// 現在、状態行に表示しているバッチ内のフックの一つ。
export interface ActiveHook {
  eventName: string;
  /** First actual start in this batch, before display debounce. */
  // 表示の遅延処理が入る前に記録した、このバッチで最初の実際の開始時刻。
  batchStartedAt?: number;
  /** Last actual end in this batch, frozen through UI hold and linger. */
  // このバッチで最後に実際に終了した時刻。
  // UI が表示を保持して余韻を残す間もこの値を固定する。
  batchEndedAt?: number;
  /** 1-based position among the batch's user-visible hooks. */
  // バッチ内のユーザーに表示するフックの中での位置。
  // 1 から数える。
  index: number;
  /** Number of user-visible hooks in the batch. */
  // バッチ内でユーザーに表示するフックの数。
  total: number;
  /** Custom status message from hook config, displayed as spinner text */
  // フックの設定で指定した状態メッセージ。
  // スピナーのテキストに使う。
  statusMessage?: string;
  /** True once this hook has finished. */
  // このフックの終了後は true。
  settled: boolean;
}
