/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HookExecutionOwner } from '../hooks/hook-execution-context.js';

import type { MessageBus } from '../confirmation-bus/message-bus.js';
import { MessageBusType } from '../confirmation-bus/types.js';
import type {
  HookExecutionRequest,
  HookExecutionResponse,
} from '../confirmation-bus/types.js';
import {
  createHookOutput,
  type PreToolUseHookOutput,
  type PostToolUseHookOutput,
  type PostToolUseFailureHookOutput,
  type NotificationType,
  type PermissionRequestHookOutput,
  type PermissionSuggestion,
  type PostToolBatchToolCall,
} from '../hooks/types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { ToolArtifact } from '../tools/tools.js';
import type { Part, PartListUnion } from '@google/genai';

const debugLogger = createDebugLogger('TOOL_HOOKS');
const POST_TOOL_BATCH_HOOK_TIMEOUT_MS = 15_000;
const INVALID_UPDATED_INPUT_REASON =
  'PreToolUse hook returned an invalid updatedInput: expected a JSON object that replaces the tool input.';

/**
 * Generate a unique tool_use_id for tracking tool executions
 *
 * 日本語
 * ツールの実行を追跡する固有の tool_use_id を生成します。
 */
export function generateToolUseId(): string {
  return `toolu_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
}

/**
 * Result of PreToolUse hook execution
 *
 * 日本語
 * PreToolUse フックの実行結果です。
 */
export interface PreToolUseHookResult {
  /** Whether the tool execution should proceed （ツールの実行を続けるかどうかです。） */
  shouldProceed: boolean;
  /** If blocked, the reason for blocking （遮断した場合の理由です。） */
  blockReason?: string;
  /** If blocked, the error type （遮断した場合のエラー種別です。） */
  blockType?: 'denied' | 'ask' | 'stop';
  /** Additional context to add （付け足す追加コンテキストです。） */
  additionalContext?: string;
  /**
   * A hook's validated `updatedInput`, which replaces the whole tool input.
   * Present only on a proceeding or `ask` result.
   *
   * 日本語
   * フックが返した検証済みの updatedInput です。ツールの入力全体を置き換えます。処理を続ける結果または ask の場合だけ設定します。
   */
  updatedInput?: Record<string, unknown>;
  /**
   * Set when the hook helper caught and absorbed a transport / dispatch
   * error. The tool execution still proceeds (existing non-blocking
   * contract), but observers (telemetry spans, debug logs) can detect
   * that the hook itself failed instead of treating the safe-default
   * response as a successful "allow" decision (#4321 review).
   *
   * 日本語
   * フックの補助処理が通信や要求の送信のエラーを捕捉し、内部で処理した場合に設定します。既存の遮断しない仕様どおり、ツールの実行は続けます。観測側のトレース区間やデバッグログは、代替の応答を正常な許可とはみなさず、フック自身の失敗を検出できます（#4321 のレビュー）。
   */
  hookError?: string;
}

/**
 * Result of PostToolUse hook execution
 *
 * 日本語
 * PostToolUse フックの実行結果です。
 */
export interface PostToolUseHookResult {
  /**
   * A blocking output that also set `continue: false`: the result is replaced
   * by an error carrying `stopReason`, and the turn goes on.
   *
   * 日本語
   * 結果を遮断し、かつ continue: false を設定した出力です。結果を stopReason 付きのエラーに置き換え、ターンは続きます。
   */
  shouldStop: boolean;
  /** `continue: false` without a blocking decision: the turn ends. （遮断する判断を伴わず continue: false を返した場合は、ターンを終了します。） */
  endsTurn?: boolean;
  /** The reason of either stop （二種類の停止のいずれかの理由です。） */
  stopReason?: string;
  /** Additional context to append to tool response （ツールの応答へ追記するコンテキストです。） */
  additionalContext?: string;
  /** Structured artifacts returned by post-tool hooks. （ツール実行後のフックが返した構造化済みの成果物です。） */
  artifacts?: ToolArtifact[];
  /** See PreToolUseHookResult.hookError. （PreToolUseHookResult.hookError を参照してください。） */
  hookError?: string;
}

/**
 * Result of PostToolUseFailure hook execution
 *
 * 日本語
 * PostToolUseFailure フックの実行結果です。
 */
export interface PostToolUseFailureHookResult {
  /** `continue: false` without a blocking decision: the turn ends. （遮断する判断を伴わず continue: false を返した場合は、ターンを終了します。） */
  endsTurn?: boolean;
  stopReason?: string;
  /** Additional context about the failure （失敗に関する追加コンテキストです。） */
  additionalContext?: string;
  /** Structured artifacts returned by failure hooks. （失敗時のフックが返した構造化済みの成果物です。） */
  artifacts?: ToolArtifact[];
  /** See PreToolUseHookResult.hookError. （PreToolUseHookResult.hookError を参照してください。） */
  hookError?: string;
}

/**
 * Result of PostToolBatch hook execution
 *
 * 日本語
 * PostToolBatch フックの実行結果です。
 */
export interface PostToolBatchHookResult {
  /** A blocking output: the last result is replaced by an error. （遮断する出力です。最後の結果をエラーに置き換えます。） */
  shouldStop: boolean;
  /** `continue: false` without a blocking decision: the turn ends. （遮断する判断を伴わず continue: false を返した場合は、ターンを終了します。） */
  endsTurn?: boolean;
  /** The reason of either stop （二種類の停止のいずれかの理由です。） */
  stopReason?: string;
  /** Additional context to append once for the whole batch （一括処理全体で一度だけ追加するコンテキストです。） */
  additionalContext?: string;
  /** Structured artifacts returned by batch hooks. （一括処理のフックが返した構造化済みの成果物です。） */
  artifacts?: ToolArtifact[];
  /** See PreToolUseHookResult.hookError. （PreToolUseHookResult.hookError を参照してください。） */
  hookError?: string;
}

/**
 * Fire PreToolUse hook via MessageBus and process the result
 *
 *
 * 日本語
 * MessageBus 経由で PreToolUse を実行し、結果を処理します。
 * messageBus はメッセージバス、toolName は実行するツール名、toolInput はツールの入力パラメーター、toolUseId は内部形式（toolu_xxx など）の固有 ID です。permissionMode は現在の権限モードで、tool_call_id は LLM プロバイダーから受け取った元の API の ID です。OpenAI や Qwen では call_xxx などです。続行の可否と変更内容を返す PreToolUseHookResult を返します。
 * @param messageBus - The message bus instance
 * @param toolName - Name of the tool being executed
 * @param toolInput - Input parameters for the tool
 * @param toolUseId - Unique identifier for this tool use (internal format, e.g., toolu_xxx)
 * @param permissionMode - Current permission mode
 * @param tool_call_id - Original API call ID from the LLM provider (e.g., call_xxx for OpenAI/Qwen)
 * @returns PreToolUseHookResult indicating whether to proceed and any modifications
 */
export async function firePreToolUseHook(
  messageBus: MessageBus | undefined,
  toolName: string,
  toolInput: Record<string, unknown>,
  toolUseId: string,
  permissionMode: string,
  signal?: AbortSignal,
  tool_call_id?: string,
  owner?: HookExecutionOwner,
): Promise<PreToolUseHookResult> {
  if (!messageBus) {
    return { shouldProceed: true };
  }

  try {
    const response = await messageBus.request<
      HookExecutionRequest,
      HookExecutionResponse
    >(
      {
        type: MessageBusType.HOOK_EXECUTION_REQUEST,
        owner,
        eventName: 'PreToolUse',
        input: {
          permission_mode: permissionMode,
          tool_name: toolName,
          tool_input: toolInput,
          tool_use_id: toolUseId,
          ...(tool_call_id && { tool_call_id }),
        },
        signal,
      },
      MessageBusType.HOOK_EXECUTION_RESPONSE,
    );

    if (!response.success || !response.output) {
      // Hook runner reported failure (URL validation, fn exception,
      // prompt-runner crash, ...). The `response.error` from the runner
      // is the canonical cause — forward it so telemetry and operators
      // see the actual failure instead of a fake "allow" success
      // (#4321 review silent-failure-hunter HIGH).
      //
      // If runner returned `{ success: false }` (or missing output) with no
      // `error.message`, synthesize a sentinel so the contract violation is
      // still visible on the span instead of silently degrading to an allow
      // with empty telemetry (#4321 review-7 silent-failure-hunter HIGH-1).
      // `||` (revert from `??`): downstream consumers in
      // coreToolScheduler.ts gate on `r.hookError ? ...`, so an
      // empty-string message would be silently dropped — the previous
      // `??` change defeated its own intent. Empty-string error
      // messages carry no operator value; the sentinel is more
      // actionable. (#4321 review-9 wenshao Suggestion refines
      // review-8.)
      //
      // 日本語
      // URL の検証、関数の例外、プロンプトの実行のクラッシュなど、フック実行側が失敗を報告した場合は response.error を正式な原因として伝えます。テレメトリと運用者が、本来の失敗を許可の成功として取り違えないようにします（#4321、silent-failure-hunter の HIGH）。
      //
      // 実行側が { success: false } を返すか出力がなく、error.message もなければ代替のメッセージを作ります。空のテレメトリで許可の結果だけが残るのを防ぎ、仕様と異なる結果をトレース区間に記録します（#4321 レビュー 7、silent-failure-hunter の HIGH-1）。
      // || を使う理由です。coreToolScheduler.ts の後続処理は r.hookError の真偽で分岐します。?? では空文字列のメッセージが残り、後続処理で通知なしに除かれてしまいます。空のエラーメッセージからは運用者が何も分からないため、代替の文言を使います（#4321 レビュー 9 の wenshao の指摘。レビュー 8 の内容を補足しています）。
      const message =
        response.error?.message ||
        `hook runner returned ${response.success ? 'no output' : 'success: false'} without error detail`;
      return { shouldProceed: true, hookError: message };
    }

    const preToolOutput = createHookOutput(
      'PreToolUse',
      response.output,
    ) as PreToolUseHookOutput;
    // Read once so every decision branch carries the same sanitized value.
    //
    // 日本語
    // 一度だけ読み、すべての判断の分岐に同じ整形済みの値を渡します。
    const additionalContext = preToolOutput.getAdditionalContext();

    const denied = preToolOutput.isDenied();
    if (denied || preToolOutput.shouldStopExecution()) {
      return {
        shouldProceed: false,
        blockReason:
          (denied && preToolOutput.getPermissionDecisionReason()) ||
          preToolOutput.getEffectiveReason(),
        blockType:
          denied || preToolOutput.isBlockingDecision() ? 'denied' : 'stop',
        additionalContext,
      };
    }

    // An explicit but unusable replacement must not fall back to the original input.
    //
    // 日本語
    // 明示的に指定された置き換えが使えない場合は、元の入力に戻しません。
    const updatedInput = preToolOutput.getUpdatedInput();
    if (updatedInput === null) {
      return {
        shouldProceed: false,
        blockReason: INVALID_UPDATED_INPUT_REASON,
        blockType: 'denied',
        additionalContext,
      };
    }

    // Check if user confirmation is required
    //
    // 日本語
    // ユーザーの確認が必要かどうかを調べます。
    if (preToolOutput.isAsk()) {
      return {
        shouldProceed: false,
        blockReason:
          preToolOutput.getPermissionDecisionReason() ||
          'User confirmation required',
        blockType: 'ask',
        additionalContext,
        ...(updatedInput && { updatedInput }),
      };
    }

    return {
      shouldProceed: true,
      additionalContext,
      ...(updatedInput && { updatedInput }),
    };
  } catch (error) {
    // Hook errors should not block tool execution
    //
    // 日本語
    // フックのエラーがツールの実行を妨げないようにします。
    const message = error instanceof Error ? error.message : String(error);
    debugLogger.warn(`PreToolUse hook error for ${toolName}: ${message}`);
    return { shouldProceed: true, hookError: message };
  }
}

/**
 * Fire PostToolUse hook via MessageBus and process the result
 *
 *
 * 日本語
 * MessageBus 経由で PostToolUse を実行し、結果を処理します。
 * messageBus はメッセージバス、toolName は実行したツール名、toolInput は実行に使った入力パラメーター、toolResponse はツールの応答です。toolUseId は内部形式（toolu_xxx など）の固有 ID、permissionMode は現在の権限モード、tool_call_id は LLM プロバイダーから受け取った元の API の ID（OpenAI や Qwen の call_xxx など）です。追加コンテキストを含む場合がある PostToolUseHookResult を返します。
 * @param messageBus - The message bus instance
 * @param toolName - Name of the tool that was executed
 * @param toolInput - Input parameters that were used
 * @param toolResponse - Response from the tool execution
 * @param toolUseId - Unique identifier for this tool use (internal format, e.g., toolu_xxx)
 * @param permissionMode - Current permission mode
 * @param tool_call_id - Original API call ID from the LLM provider (e.g., call_xxx for OpenAI/Qwen)
 * @returns PostToolUseHookResult with any additional context
 */
export async function firePostToolUseHook(
  messageBus: MessageBus | undefined,
  toolName: string,
  toolInput: Record<string, unknown>,
  toolResponse: Record<string, unknown>,
  toolUseId: string,
  permissionMode: string,
  signal?: AbortSignal,
  tool_call_id?: string,
  durationMs?: number,
  owner?: HookExecutionOwner,
): Promise<PostToolUseHookResult> {
  if (!messageBus) {
    return { shouldStop: false };
  }

  try {
    const response = await messageBus.request<
      HookExecutionRequest,
      HookExecutionResponse
    >(
      {
        type: MessageBusType.HOOK_EXECUTION_REQUEST,
        owner,
        eventName: 'PostToolUse',
        input: {
          permission_mode: permissionMode,
          tool_name: toolName,
          tool_input: toolInput,
          tool_response: toolResponse,
          tool_use_id: toolUseId,
          ...(tool_call_id && { tool_call_id }),
          ...(durationMs === undefined ? {} : { duration_ms: durationMs }),
        },
        signal,
      },
      MessageBusType.HOOK_EXECUTION_RESPONSE,
    );

    if (!response.success || !response.output) {
      // See firePreToolUseHook for the rationale.
      // `||` (revert from `??`): downstream consumers in
      // coreToolScheduler.ts gate on `r.hookError ? ...`, so an
      // empty-string message would be silently dropped — the previous
      // `??` change defeated its own intent. Empty-string error
      // messages carry no operator value; the sentinel is more
      // actionable. (#4321 review-9 wenshao Suggestion refines
      // review-8.)
      //
      // 日本語
      // 理由は firePreToolUseHook を参照してください。
      // || を使う理由です。coreToolScheduler.ts の後続処理は r.hookError の真偽で分岐します。?? では空文字列のメッセージが残り、後続処理で通知なしに除かれてしまいます。空のエラーメッセージからは運用者が何も分からないため、代替の文言を使います（#4321 レビュー 9 の wenshao の指摘。レビュー 8 の内容を補足しています）。
      const message =
        response.error?.message ||
        `hook runner returned ${response.success ? 'no output' : 'success: false'} without error detail`;
      return { shouldStop: false, hookError: message };
    }

    const postToolOutput = createHookOutput(
      'PostToolUse',
      response.output,
    ) as PostToolUseHookOutput;

    const additionalContext = postToolOutput.getAdditionalContext();
    const artifacts = postToolOutput.getArtifacts();

    // A blocking output wins over `continue: false`, as on Stop: the prompt
    // and function runners write both when they block.
    //
    // 日本語
    // Stop と同様に、遮断する出力は continue: false より優先します。プロンプトと関数の実行側は、遮断時に両方を設定します。
    if (postToolOutput.shouldStopExecution()) {
      const blocking = postToolOutput.isBlockingDecision();
      return {
        shouldStop: blocking,
        ...(blocking ? {} : { endsTurn: true }),
        stopReason: postToolOutput.getEffectiveReason(),
        ...(additionalContext !== undefined ? { additionalContext } : {}),
        ...(artifacts.length > 0 ? { artifacts } : {}),
      };
    }

    return {
      shouldStop: false,
      ...(additionalContext !== undefined ? { additionalContext } : {}),
      ...(artifacts.length > 0 ? { artifacts } : {}),
    };
  } catch (error) {
    // Hook errors should not affect tool result
    //
    // 日本語
    // フックのエラーがツールの結果を変えないようにします。
    const message = error instanceof Error ? error.message : String(error);
    debugLogger.warn(`PostToolUse hook error for ${toolName}: ${message}`);
    return { shouldStop: false, hookError: message };
  }
}

/**
 * Fire PostToolUseFailure hook via MessageBus and process the result
 *
 *
 * 日本語
 * MessageBus 経由で PostToolUseFailure を実行し、結果を処理します。
 * messageBus はメッセージバス、toolUseId は内部形式（toolu_xxx など）の固有 ID、toolName は失敗したツール名、toolInput は実行に使った入力です。errorMessage は失敗の内容、errorType は任意のエラー種別です。isInterrupt はユーザーの中断が原因かどうかで、tool_call_id は LLM プロバイダーから受け取った元の API の ID（OpenAI や Qwen の call_xxx など）です。追加コンテキストを含む場合がある PostToolUseFailureHookResult を返します。
 * @param messageBus - The message bus instance
 * @param toolUseId - Unique identifier for this tool use (internal format, e.g., toolu_xxx)
 * @param toolName - Name of the tool that failed
 * @param toolInput - Input parameters that were used
 * @param errorMessage - Error message describing the failure
 * @param errorType - Optional error type classification
 * @param isInterrupt - Whether the failure was caused by user interruption
 * @param tool_call_id - Original API call ID from the LLM provider (e.g., call_xxx for OpenAI/Qwen)
 * @returns PostToolUseFailureHookResult with any additional context
 */
export async function firePostToolUseFailureHook(
  messageBus: MessageBus | undefined,
  toolUseId: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  errorMessage: string,
  isInterrupt?: boolean,
  permissionMode?: string,
  signal?: AbortSignal,
  tool_call_id?: string,
  durationMs?: number,
  owner?: HookExecutionOwner,
): Promise<PostToolUseFailureHookResult> {
  if (!messageBus) {
    return {};
  }

  try {
    const response = await messageBus.request<
      HookExecutionRequest,
      HookExecutionResponse
    >(
      {
        type: MessageBusType.HOOK_EXECUTION_REQUEST,
        owner,
        eventName: 'PostToolUseFailure',
        input: {
          permission_mode: permissionMode,
          tool_use_id: toolUseId,
          ...(tool_call_id && { tool_call_id }),
          tool_name: toolName,
          tool_input: toolInput,
          error: errorMessage,
          is_interrupt: isInterrupt,
          ...(durationMs === undefined ? {} : { duration_ms: durationMs }),
        },
        signal,
      },
      MessageBusType.HOOK_EXECUTION_RESPONSE,
    );

    if (!response.success || !response.output) {
      // See firePreToolUseHook for the rationale.
      // `||` (revert from `??`): downstream consumers in
      // coreToolScheduler.ts gate on `r.hookError ? ...`, so an
      // empty-string message would be silently dropped — the previous
      // `??` change defeated its own intent. Empty-string error
      // messages carry no operator value; the sentinel is more
      // actionable. (#4321 review-9 wenshao Suggestion refines
      // review-8.)
      //
      // 日本語
      // 理由は firePreToolUseHook を参照してください。
      // || を使う理由です。coreToolScheduler.ts の後続処理は r.hookError の真偽で分岐します。?? では空文字列のメッセージが残り、後続処理で通知なしに除かれてしまいます。空のエラーメッセージからは運用者が何も分からないため、代替の文言を使います（#4321 レビュー 9 の wenshao の指摘。レビュー 8 の内容を補足しています）。
      const message =
        response.error?.message ||
        `hook runner returned ${response.success ? 'no output' : 'success: false'} without error detail`;
      return { hookError: message };
    }

    const failureOutput = createHookOutput(
      'PostToolUseFailure',
      response.output,
    ) as PostToolUseFailureHookOutput;
    const additionalContext = failureOutput.getAdditionalContext();
    const artifacts = failureOutput.getArtifacts();
    const endsTurn =
      failureOutput.shouldStopExecution() &&
      !failureOutput.isBlockingDecision();

    return {
      ...(endsTurn
        ? { endsTurn, stopReason: failureOutput.getEffectiveReason() }
        : {}),
      ...(additionalContext !== undefined ? { additionalContext } : {}),
      ...(artifacts.length > 0 ? { artifacts } : {}),
    };
  } catch (error) {
    // Hook errors should not affect error handling
    //
    // 日本語
    // フックのエラーが元のエラー処理に影響しないようにします。
    const message = error instanceof Error ? error.message : String(error);
    debugLogger.warn(
      `PostToolUseFailure hook error for ${toolName}: ${message}`,
    );
    return { hookError: message };
  }
}

/**
 * Fire PostToolBatch hook via MessageBus and process the result
 *
 *
 * 日本語
 * MessageBus 経由で PostToolBatch を実行し、結果を処理します。messageBus はメッセージバス、toolCalls は一括処理内の解決済みツール呼び出しです。停止と追加コンテキストに関する判断を含む PostToolBatchHookResult を返します。
 * @param messageBus - The message bus instance
 * @param toolCalls - Resolved tool calls in the batch
 * @returns PostToolBatchHookResult with stop/additional-context decisions
 */
export async function firePostToolBatchHook(
  messageBus: MessageBus | undefined,
  toolCalls: PostToolBatchToolCall[],
  permissionMode = 'default',
  signal?: AbortSignal,
  owner?: HookExecutionOwner,
): Promise<PostToolBatchHookResult> {
  if (!messageBus) {
    return { shouldStop: false };
  }

  try {
    const response = await messageBus.request<
      HookExecutionRequest,
      HookExecutionResponse
    >(
      {
        type: MessageBusType.HOOK_EXECUTION_REQUEST,
        owner,
        eventName: 'PostToolBatch',
        input: {
          permission_mode: permissionMode,
          tool_calls: toolCalls,
        },
        signal,
      },
      MessageBusType.HOOK_EXECUTION_RESPONSE,
      POST_TOOL_BATCH_HOOK_TIMEOUT_MS,
      signal,
    );

    if (!response.success || !response.output) {
      const message =
        response.error?.message ||
        `hook runner returned ${response.success ? 'no output' : 'success: false'} without error detail`;
      debugLogger.warn(`PostToolBatch hook returned failure: ${message}`);
      return { shouldStop: false, hookError: message };
    }

    const batchOutput = createHookOutput('PostToolBatch', response.output);
    const shouldStop = batchOutput.isBlockingDecision();
    const endsTurn = !shouldStop && batchOutput.shouldStopExecution();
    const artifacts = batchOutput.getArtifacts();

    return {
      shouldStop,
      ...(endsTurn ? { endsTurn } : {}),
      stopReason:
        shouldStop || endsTurn ? batchOutput.getEffectiveReason() : undefined,
      additionalContext: batchOutput.getAdditionalContext(),
      ...(artifacts.length > 0 ? { artifacts } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    debugLogger.warn(`PostToolBatch hook error: ${message}`);
    return { shouldStop: false, hookError: message };
  }
}

/**
 * Result of Notification hook execution
 *
 * 日本語
 * Notification フックの実行結果です。
 */
export interface NotificationHookResult {
  /** Additional context from the hook （フックからの追加コンテキストです。） */
  additionalContext?: string;
  /** Terminal escape sequence requested by the hook （フックが要求した端末のエスケープシーケンスです。） */
  terminalSequence?: string;
}

/**
 * Fire Notification hook via MessageBus
 * Called when Qwen Code sends a notification
 *
 * 日本語
 * Qwen Code が通知を送る際、MessageBus 経由で Notification フックを実行します。
 */
export async function fireNotificationHook(
  messageBus: MessageBus | undefined,
  message: string,
  notificationType: NotificationType,
  title?: string,
  signal?: AbortSignal,
  owner?: HookExecutionOwner,
): Promise<NotificationHookResult> {
  if (!messageBus) {
    return {};
  }

  try {
    const response = await messageBus.request<
      HookExecutionRequest,
      HookExecutionResponse
    >(
      {
        type: MessageBusType.HOOK_EXECUTION_REQUEST,
        owner,
        eventName: 'Notification',
        input: {
          message,
          notification_type: notificationType,
          title,
        },
        signal,
      },
      MessageBusType.HOOK_EXECUTION_RESPONSE,
    );

    if (!response.success || !response.output) {
      return {};
    }

    const notificationOutput = createHookOutput(
      'Notification',
      response.output,
    );
    const result: NotificationHookResult = {};
    const additionalContext = notificationOutput.getAdditionalContext();
    if (additionalContext !== undefined) {
      result.additionalContext = additionalContext;
    }
    if (notificationOutput.terminalSequence !== undefined) {
      result.terminalSequence = notificationOutput.terminalSequence;
    }

    return result;
  } catch (error) {
    // Notification hook errors should not affect the notification flow
    //
    // 日本語
    // Notification フックのエラーが通知の処理に影響しないようにします。
    debugLogger.warn(
      `Notification hook error: ${error instanceof Error ? error.message : String(error)}`,
    );
    return {};
  }
}

/**
 * Result of PermissionRequest hook execution
 *
 * 日本語
 * PermissionRequest フックの実行結果です。
 */
export interface PermissionRequestHookResult {
  /** Whether the hook made a permission decision （フックが権限についての判断を返したかどうかです。） */
  hasDecision: boolean;
  /** If true, the tool execution should proceed （true ならツールの実行を続けます。） */
  shouldAllow?: boolean;
  /** Updated tool input to use if allowed （許可した場合に使う、更新後のツール入力です。） */
  updatedInput?: Record<string, unknown>;
  /** Permission updates to apply if allowed （許可した場合に適用する権限の更新です。） */
  updatedPermissions?: unknown[];
  /** Deny message to pass back to the AI if denied （拒否した場合に AI へ返すメッセージです。） */
  denyMessage?: string;
  /** Whether to interrupt the AI after denial （拒否した後に AI の実行を中断するかどうかです。） */
  shouldInterrupt?: boolean;
}

/**
 * Fire PermissionRequest hook via MessageBus
 * Called when a permission dialog is about to be shown to the user.
 * Returns a decision that can short-circuit the normal permission flow.
 *
 * 日本語
 * ユーザーに権限の確認を表示する直前に、MessageBus 経由で PermissionRequest を実行します。通常の権限判定をそこで完了できる判断を返します。
 */
export async function firePermissionRequestHook(
  messageBus: MessageBus | undefined,
  toolName: string,
  toolInput: Record<string, unknown>,
  permissionMode: string,
  permissionSuggestions?: PermissionSuggestion[],
  signal?: AbortSignal,
  owner?: HookExecutionOwner,
): Promise<PermissionRequestHookResult> {
  if (!messageBus) {
    return { hasDecision: false };
  }

  try {
    const response = await messageBus.request<
      HookExecutionRequest,
      HookExecutionResponse
    >(
      {
        type: MessageBusType.HOOK_EXECUTION_REQUEST,
        owner,
        eventName: 'PermissionRequest',
        input: {
          tool_name: toolName,
          tool_input: toolInput,
          permission_mode: permissionMode,
          permission_suggestions: permissionSuggestions,
        },
        signal,
      },
      MessageBusType.HOOK_EXECUTION_RESPONSE,
    );

    if (!response.success || !response.output) {
      return { hasDecision: false };
    }

    const permissionOutput = createHookOutput(
      'PermissionRequest',
      response.output,
    ) as PermissionRequestHookOutput;

    const decision = permissionOutput.getPermissionDecision();
    if (!decision) {
      return { hasDecision: false };
    }

    if (decision.behavior === 'allow') {
      // An explicit but unusable replacement must not let the current
      // input run instead.
      //
      // 日本語
      // 明示的な置き換えが使えない場合も、現在の入力を代わりに実行することはありません。
      const updatedInput = permissionOutput.getUpdatedToolInput();
      if (updatedInput === null) {
        return {
          hasDecision: true,
          shouldAllow: false,
          denyMessage:
            'PermissionRequest hook returned an invalid updatedInput: expected a JSON object that replaces the tool input.',
        };
      }
      const updatedPermissions = permissionOutput.getUpdatedPermissions();
      return {
        hasDecision: true,
        shouldAllow: true,
        ...(updatedInput && { updatedInput }),
        ...(updatedPermissions && { updatedPermissions }),
      };
    }

    return {
      hasDecision: true,
      shouldAllow: false,
      denyMessage: decision.message,
      shouldInterrupt: decision.interrupt,
    };
  } catch (error) {
    debugLogger.warn(
      `PermissionRequest hook error: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { hasDecision: false };
  }
}

/**
 * Append additional context to tool response content
 *
 *
 * 日本語
 * ツールの応答内容へ追加コンテキストを追記します。content は元の文字列または PartListUnion、additionalContext は追記するコンテキストです。コンテキストを追記した内容を返します。
 * @param content - Original content (string or PartListUnion)
 * @param additionalContext - Context to append
 * @returns Modified content with context appended
 */
export function appendAdditionalContext(
  content: string | PartListUnion,
  additionalContext: string | undefined,
): string | PartListUnion {
  if (!additionalContext) {
    return content;
  }

  if (typeof content === 'string') {
    return content + '\n\n' + additionalContext;
  }

  const single =
    Array.isArray(content) && content.length === 1 ? content[0] : content;
  if (
    typeof single === 'object' &&
    !Array.isArray(single) &&
    single.functionResponse
  ) {
    const response = single.functionResponse;
    const updated: Part = {
      ...single,
      functionResponse: {
        ...response,
        response: {
          ...response.response,
          output: `${response.response?.['output'] ?? ''}\n\n${additionalContext}`,
        },
      },
    };
    return Array.isArray(content) ? [updated] : updated;
  }

  // For PartListUnion content, append as an additional text part
  //
  // 日本語
  // PartListUnion の場合は、テキストの要素を一つ加えます。
  if (Array.isArray(content)) {
    return [...content, { text: additionalContext } as Part];
  }

  // Single non-array Part (e.g. ReadFile returning `{ inlineData: {...} }`
  // for an image or PDF). Wrap in an array so the additional context still
  // reaches the model — the previous "return as-is" silently dropped
  // hook-injected reminders for any tool whose llmContent is a single Part.
  //
  // 日本語
  // 画像や PDF に対する ReadFile の { inlineData: {...} } のように、一つの Part だけを返す場合は配列で包み、モデルに追加コンテキストを届けます。そのまま返すと llmContent が単一の Part の全ツールで、フックが挿入したリマインダーが通知なしに失われていました。
  return [content, { text: additionalContext } as Part];
}
