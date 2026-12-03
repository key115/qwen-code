/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール呼び出し（ToolCall）の状態機械（state machine）で使う型を定義する。
// モデルが要求したツール呼び出しは、おおむね次の状態を遷移する:
//   Validating（引数検証）→ AwaitingApproval（ユーザー承認待ち、必要な場合のみ）→ Scheduled（実行待ち）
//   → Executing（実行中）→ Success / Error / Cancelled（完了）
// 各状態は status フィールドで区別される「判別可能ユニオン（discriminated union）」の ToolCall 型で表す。
// Java なら状態ごとのサブクラス＋instanceof で書くところを、TypeScript では
// `if (call.status === CoreToolCallStatus.Success)` と比較するだけで型が絞り込まれる。
// 主な利用元: tool-executor/streaming/streaming-tool-executor.ts、tool-call-snapshot.ts（UI へ配信）。

import type { McpInfo } from '../mcp/tools/mcp-tool.js';
import type { Part } from '@google/genai';
import type {
  AnyDeclarativeTool,
  AnyToolInvocation,
  DiffStat,
  ToolConfirmationOutcome,
  ToolResultDisplay,
  ToolLiveOutput,
} from '../tools/tools.js';
import type { ToolErrorType } from '../tools/tool-error.js';
import type { SerializableConfirmationDetails } from '../tools/confirmation-details.js';
import type { ToolDenialKind } from '../protocol/schemas/common.js';
import type { ToolResultMessage } from '../tools/tool-result-message.js';
import type { ToolPermissionDecision } from '../protocol/schemas/common.js';


import type { McpResultMeta } from '../mcp/tools/mcp-result.js';
import type { ExtensionExecutionRawRecord } from '../extensions/extension-features.js';

// 【補足】メインエージェント（ルート）のツール呼び出しスコープ ID。サブエージェントは別の ID を持つ。
export const ROOT_TOOL_CALL_SCOPE_ID = 'root';

/** Execution evidence, independent of whether the tool returned an error. （実行されたかどうかの証拠。ツールがエラーを返したかとは無関係。completed=実行済み、not_started=未実行、unknown=不明（中断・refusal 等で確認できない）） */
export type ToolSettlement = 'completed' | 'not_started' | 'unknown';

/**
 * Internal core statuses for the tool call state machine.
 *
 * 日本語
 * ツール呼び出し状態機械の内部ステータス。
 * 【補足】TypeScript の enum は値に文字列を割り当てられる（Java の enum と違い、実体は単なる文字列）。
 */
export enum CoreToolCallStatus {
  Validating = 'validating',
  Scheduled = 'scheduled',
  Error = 'error',
  Success = 'success',
  Executing = 'executing',
  Cancelled = 'cancelled',
  AwaitingApproval = 'awaiting_approval',
}

// 【補足】モデルが要求したツール呼び出しの「入力側」情報（どのツールを、どの引数で、どの ID で呼ぶか）。
export interface ToolCallRequestInfo {
  /** Original MCP identity for display only. （表示専用の元の MCP 識別情報） */
  mcpInfo?: McpInfo;
  callId: string;
  name: string;
  args: Record<string, unknown>;
  /**
   * The original name and arguments of the tool requested by the model.
   * This is used for tail calls to ensure the final response and log retains
   * the original values.
   *
   * 日本語
   * モデルが要求したツールの元の名前と引数。テールコール（tail call: あるツールが別ツールへ
   * 処理を引き継ぐこと）の場合でも、最終応答とログに元の値を残すために使う。
   */
  originalRequestName?: string;
  originalRequestArgs?: Record<string, unknown>;
  // 【補足】inputModifiedByHook: PreToolUse フックが引数を書き換えた場合に true。
  prompt_id: string;
  requestId?: string;
  isWorkflowAgent?: boolean;
  message_id?: string;
  traceId?: string;
  parentCallId?: string;
  toolCallScopeId?: string;
  inputModifiedByHook?: boolean;
  /** A CodeMode image({path}) read: the host shows the image, so programmatic Read may return one. （CodeMode の image({path}) による読み取り。ホストが画像を表示するため、プログラムからの Read が画像を返してよい） */
  hostImageRead?: boolean;
  /** Host-only measured PreToolUse text queued for this invocation (not billed Tokens). （この呼び出しに積まれた PreToolUse フックのテキスト量。ホスト側の計測値で、課金トークン数ではない） */
  preHookContextChars?: number;
  forcedAsk?: boolean;
  /** Internal per-invocation facts; installed non-enumerably by the executor. （呼び出しごとの内部情報。実行器が列挙不可（non-enumerable）プロパティとして設定するため、JSON 化等には現れない） */
  extensionExecutionRawRecord?: Partial<ExtensionExecutionRawRecord>;
  extensionStartedAtMonotonicMs?: number;
}

// 【補足】ツール実行の「出力側」情報。responseParts がモデルへ返す内容、resultDisplay が UI 表示用。
export interface ToolCallResponseInfo {
  /** Native result for CodeMode host observers, outside the model response. （CodeMode のホスト側監視者向けのネイティブ結果。モデル応答には含めない） */
  hostResult?: import('../protocol/schemas/sdk-message.js').SDKCodeModeHostResult;
  callId: string;
  responseParts: Part[];
  resultDisplay: ToolResultDisplay | undefined;
  error: Error | undefined;
  errorType: ToolErrorType | undefined;
  outputFile?: string | undefined;
  contentLength?: number;
  /**
   * Optional data payload for passing structured information back to the caller.
   * （呼び出し元へ構造化情報を返すための任意のデータ）
   */
  data?: Record<string, unknown>;
  /**
   * Structured tool output used by UI renderers and persisted in transcripts.
   * （UI 描画に使われ、トランスクリプト（会話記録）にも保存される構造化出力）
   */
  toolUseResult?: unknown;
  /** Host-only MCP result metadata, never projected into model content. （ホスト専用の MCP 結果メタデータ。モデルへ渡す内容には決して含めない） */
  mcpMeta?: McpResultMeta;
  /** Host-only actual Read path when a hook replaced its output. （フックが Read の出力を置き換えた場合の、実際に読んだパス。ホスト専用） */
  readOutputReplacement?: string;
  /** Propagated from `ToolResult.repeatNeutral`; set on success only. （`ToolResult.repeatNeutral` から伝播。成功時のみ設定。繰り返し呼び出し検知の対象外にする印） */
  repeatNeutral?: boolean;
  /**
   * File edit line/char deltas, carried separately from `resultDisplay`.
   *
   * `resultDisplay` is only populated for Agent tools (it drives UI rendering
   * and is projected into SDK events), so it cannot carry the diff stats of
   * Edit / Write / NotebookEdit. This field is display-neutral and is the
   * single source for `tool_invoked.lines_added` / `lines_removed`.
   *
   * 日本語
   * ファイル編集の追加/削除行数・文字数の差分。`resultDisplay` とは別に運ぶ。
   * `resultDisplay` は Agent ツールの場合しか設定されない（UI 描画を担い SDK イベントにも投影される）ため、
   * Edit / Write / NotebookEdit の差分統計は運べない。このフィールドは表示に影響せず、
   * `tool_invoked.lines_added` / `lines_removed`（テレメトリ）の唯一の情報源となる。
   */
  diffStat?: DiffStat;
  /**
   * Semantic-error flag propagated from `ToolResult.isError`. The tool
   * call still carries Success status (responseParts are real handler
   * content), but downstream consumers translate this into
   * `tool_result.is_error = true`.
   *
   * 日本語
   * `ToolResult.isError` から伝播する「意味上のエラー」フラグ。呼び出し自体は Success 状態のまま
   * （responseParts はハンドラが返した本物の内容）だが、下流ではこれを `tool_result.is_error = true` に変換する。
   */
  isError?: boolean;
  /** Stable permission denial status propagated from the execution gate. （実行ゲートから伝播する、安定した権限拒否の種別） */
  toolDenialKind?: ToolDenialKind;
  /** 原始用户拒绝反馈；仅由真实的人类确认界面设置。 （ユーザーが拒否したときの元のフィードバック文。実際の人間向け確認画面からのみ設定される） */
  userFeedback?: string;
  /** Structured permission reason metadata propagated from the execution gate. （実行ゲートから伝播する、権限判定理由の構造化メタデータ） */
  decisionReasonType?: ToolPermissionDecision['decisionReasonType'];
  decisionReason?: string;
}

// 【補足】以下 7 つの型が状態ごとの ToolCall。status の値で区別され、状態ごとに持つフィールドが違う
// （例: 完了系の Error/Success/Cancelled だけが response を持つ）。
export type ValidatingToolCall = {
  status: CoreToolCallStatus.Validating;
  request: ToolCallRequestInfo;
  tool: AnyDeclarativeTool;
  invocation?: AnyToolInvocation;
  startTime?: number;
  outcome?: ToolConfirmationOutcome;
  toolCallScopeId?: string;
  /**
   * Whether plan mode was active when this call was scheduled.
   *
   * This used to be `permissionMode`, compared against `'plan'` downstream — but
   * `plan` was never one of the permission modes (default/acceptEdits/auto/dontAsk/
   * yolo), so that comparison could not be true and the rule it guarded silently
   * stopped working. Plan mode is orthogonal state, so it is carried as its own
   * boolean.
   *
   * 日本語
   * この呼び出しがスケジュールされた時点でプランモード（plan mode）が有効だったか。
   * 以前は `permissionMode` として持ち、下流で `'plan'` と比較していた。しかし `plan` は
   * 権限モード（default/acceptEdits/auto/dontAsk/yolo）の一つではなかったため、その比較は
   * 決して真にならず、それで守っていたルールが黙って機能しなくなっていた。プランモードは
   * 権限モードとは独立した状態なので、専用の boolean として持つ。
   */
  planModeActive?: boolean;
};

export type ScheduledToolCall = {
  status: CoreToolCallStatus.Scheduled;
  request: ToolCallRequestInfo;
  tool: AnyDeclarativeTool;
  invocation: AnyToolInvocation;
  startTime?: number;
  outcome?: ToolConfirmationOutcome;
  toolCallScopeId?: string;
  /**
   * Whether plan mode was active when this call was scheduled.
   *
   * This used to be `permissionMode`, compared against `'plan'` downstream — but
   * `plan` was never one of the permission modes (default/acceptEdits/auto/dontAsk/
   * yolo), so that comparison could not be true and the rule it guarded silently
   * stopped working. Plan mode is orthogonal state, so it is carried as its own
   * boolean.
   *
   * 日本語
   * この呼び出しがスケジュールされた時点でプランモード（plan mode）が有効だったか。
   * 以前は `permissionMode` として持ち、下流で `'plan'` と比較していた。しかし `plan` は
   * 権限モード（default/acceptEdits/auto/dontAsk/yolo）の一つではなかったため、その比較は
   * 決して真にならず、それで守っていたルールが黙って機能しなくなっていた。プランモードは
   * 権限モードとは独立した状態なので、専用の boolean として持つ。
   */
  planModeActive?: boolean;
};

export type ErroredToolCall = {
  status: CoreToolCallStatus.Error;
  request: ToolCallRequestInfo;
  response: ToolCallResponseInfo;
  tool?: AnyDeclarativeTool;
  durationMs?: number;
  startTime?: number;
  endTime?: number;
  outcome?: ToolConfirmationOutcome;
  toolCallScopeId?: string;
  /**
   * Whether plan mode was active when this call was scheduled.
   *
   * This used to be `permissionMode`, compared against `'plan'` downstream — but
   * `plan` was never one of the permission modes (default/acceptEdits/auto/dontAsk/
   * yolo), so that comparison could not be true and the rule it guarded silently
   * stopped working. Plan mode is orthogonal state, so it is carried as its own
   * boolean.
   *
   * 日本語
   * この呼び出しがスケジュールされた時点でプランモード（plan mode）が有効だったか。
   * 以前は `permissionMode` として持ち、下流で `'plan'` と比較していた。しかし `plan` は
   * 権限モード（default/acceptEdits/auto/dontAsk/yolo）の一つではなかったため、その比較は
   * 決して真にならず、それで守っていたルールが黙って機能しなくなっていた。プランモードは
   * 権限モードとは独立した状態なので、専用の boolean として持つ。
   */
  planModeActive?: boolean;
  settlement?: ToolSettlement;
  resultMessages?: ToolResultMessage[];
};

export type SuccessfulToolCall = {
  status: CoreToolCallStatus.Success;
  request: ToolCallRequestInfo;
  tool: AnyDeclarativeTool;
  response: ToolCallResponseInfo;
  invocation: AnyToolInvocation;
  durationMs?: number;
  startTime?: number;
  endTime?: number;
  outcome?: ToolConfirmationOutcome;
  toolCallScopeId?: string;
  /**
   * Whether plan mode was active when this call was scheduled.
   *
   * This used to be `permissionMode`, compared against `'plan'` downstream — but
   * `plan` was never one of the permission modes (default/acceptEdits/auto/dontAsk/
   * yolo), so that comparison could not be true and the rule it guarded silently
   * stopped working. Plan mode is orthogonal state, so it is carried as its own
   * boolean.
   *
   * 日本語
   * この呼び出しがスケジュールされた時点でプランモード（plan mode）が有効だったか。
   * 以前は `permissionMode` として持ち、下流で `'plan'` と比較していた。しかし `plan` は
   * 権限モード（default/acceptEdits/auto/dontAsk/yolo）の一つではなかったため、その比較は
   * 決して真にならず、それで守っていたルールが黙って機能しなくなっていた。プランモードは
   * 権限モードとは独立した状態なので、専用の boolean として持つ。
   */
  planModeActive?: boolean;
  settlement?: ToolSettlement;
  resultMessages?: ToolResultMessage[];
};

export type ExecutingToolCall = {
  status: CoreToolCallStatus.Executing;
  request: ToolCallRequestInfo;
  tool: AnyDeclarativeTool;
  invocation: AnyToolInvocation;
  liveOutput?: ToolLiveOutput;
  progressMessage?: string;
  progressPercent?: number;
  progress?: number;
  progressTotal?: number;
  startTime?: number;
  /** Timestamp when execution actually began, excluding validation/approval. （検証・承認待ちを除いた、実際に実行が始まった時刻） */
  executionStartedAt?: number;
  outcome?: ToolConfirmationOutcome;
  pid?: number;
  toolCallScopeId?: string;
  /**
   * Whether plan mode was active when this call was scheduled.
   *
   * This used to be `permissionMode`, compared against `'plan'` downstream — but
   * `plan` was never one of the permission modes (default/acceptEdits/auto/dontAsk/
   * yolo), so that comparison could not be true and the rule it guarded silently
   * stopped working. Plan mode is orthogonal state, so it is carried as its own
   * boolean.
   *
   * 日本語
   * この呼び出しがスケジュールされた時点でプランモード（plan mode）が有効だったか。
   * 以前は `permissionMode` として持ち、下流で `'plan'` と比較していた。しかし `plan` は
   * 権限モード（default/acceptEdits/auto/dontAsk/yolo）の一つではなかったため、その比較は
   * 決して真にならず、それで守っていたルールが黙って機能しなくなっていた。プランモードは
   * 権限モードとは独立した状態なので、専用の boolean として持つ。
   */
  planModeActive?: boolean;
};

export type CancelledToolCall = {
  status: CoreToolCallStatus.Cancelled;
  request: ToolCallRequestInfo;
  response: ToolCallResponseInfo;
  tool?: AnyDeclarativeTool;
  invocation?: AnyToolInvocation;
  durationMs?: number;
  startTime?: number;
  endTime?: number;
  outcome?: ToolConfirmationOutcome;
  toolCallScopeId?: string;
  /**
   * Whether plan mode was active when this call was scheduled.
   *
   * This used to be `permissionMode`, compared against `'plan'` downstream — but
   * `plan` was never one of the permission modes (default/acceptEdits/auto/dontAsk/
   * yolo), so that comparison could not be true and the rule it guarded silently
   * stopped working. Plan mode is orthogonal state, so it is carried as its own
   * boolean.
   *
   * 日本語
   * この呼び出しがスケジュールされた時点でプランモード（plan mode）が有効だったか。
   * 以前は `permissionMode` として持ち、下流で `'plan'` と比較していた。しかし `plan` は
   * 権限モード（default/acceptEdits/auto/dontAsk/yolo）の一つではなかったため、その比較は
   * 決して真にならず、それで守っていたルールが黙って機能しなくなっていた。プランモードは
   * 権限モードとは独立した状態なので、専用の boolean として持つ。
   */
  planModeActive?: boolean;
  settlement?: ToolSettlement;
  resultMessages?: ToolResultMessage[];
};

export type WaitingToolCall = {
  status: CoreToolCallStatus.AwaitingApproval;
  request: ToolCallRequestInfo;
  tool: AnyDeclarativeTool;
  invocation: AnyToolInvocation;
  confirmationDetails: SerializableConfirmationDetails;
  correlationId: string;
  startTime?: number;
  outcome?: ToolConfirmationOutcome;
  toolCallScopeId?: string;
  /**
   * Whether plan mode was active when this call was scheduled.
   *
   * This used to be `permissionMode`, compared against `'plan'` downstream — but
   * `plan` was never one of the permission modes (default/acceptEdits/auto/dontAsk/
   * yolo), so that comparison could not be true and the rule it guarded silently
   * stopped working. Plan mode is orthogonal state, so it is carried as its own
   * boolean.
   *
   * 日本語
   * この呼び出しがスケジュールされた時点でプランモード（plan mode）が有効だったか。
   * 以前は `permissionMode` として持ち、下流で `'plan'` と比較していた。しかし `plan` は
   * 権限モード（default/acceptEdits/auto/dontAsk/yolo）の一つではなかったため、その比較は
   * 決して真にならず、それで守っていたルールが黙って機能しなくなっていた。プランモードは
   * 権限モードとは独立した状態なので、専用の boolean として持つ。
   */
  planModeActive?: boolean;
};

// 【補足】ToolCall['status'] は「ToolCall 型の status プロパティの型」を取り出すインデックスアクセス型。
export type Status = ToolCall['status'];

export type ToolCall =
  | ValidatingToolCall
  | ScheduledToolCall
  | ErroredToolCall
  | SuccessfulToolCall
  | ExecutingToolCall
  | CancelledToolCall
  | WaitingToolCall;

// 【補足】完了済み（これ以上遷移しない）状態だけを集めたユニオン。
export type CompletedToolCall =
  | SuccessfulToolCall
  | CancelledToolCall
  | ErroredToolCall;

// 【補足】以下はスケジューラ/UI 間で使うコールバック型: 承認確認、ライブ出力の逐次通知、全完了通知、状態一覧更新通知。
export type ConfirmHandler = (
  toolCall: WaitingToolCall,
) => Promise<ToolConfirmationOutcome>;

export type OutputUpdateHandler = (
  toolCallId: string,
  outputChunk: ToolLiveOutput,
) => void;

export type AllToolCallsCompleteHandler = (
  completedToolCalls: CompletedToolCall[],
) => Promise<void>;

export type ToolCallsUpdateHandler = (toolCalls: ToolCall[]) => void;
