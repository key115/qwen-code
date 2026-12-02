/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM が要求したツール呼び出し（function call）の実行を管理するスケジューラー
// CoreToolScheduler の実装。1 つのバッチ内の各呼び出しを次の状態機械で進める:
//   validating（引数検証・PreToolUse フック）→ awaiting_approval（権限確認・ユーザー承認）→ scheduled
//   → executing（実行・出力ストリーミング）→ success / error / cancelled
// 権限判定（permission flow / AUTO モード分類器）、フック（PreToolUse / PostToolUse / PostToolUseFailure /
// PostToolBatch / PermissionRequest）、出力の切り詰めとディスク退避、OpenTelemetry の span 記録、
// コードモードの入れ子呼び出しもここで扱う。全呼び出しが終端状態になると onAllToolCallsComplete で結果を返す。
// 主な生成元: packages/cli/src/services/interactive-mod-tool-scheduler.ts（対話 UI。useReactToolScheduler.ts から利用）、
// packages/core/src/core/agent-loop.ts（エージェントループ）、
// packages/core/src/core/nonInteractiveToolExecutor.ts（非対話実行）、packages/core/src/agents/runtime/agent-core.ts（サブエージェント）。
import {
  attachToolOutputRecovery,
  getToolOutputRecovery,
  type ToolOutputRecovery,
} from '../tools/tool-output-recovery.js';

import { logToolResultSize } from '../telemetry/loggers.js';
import { ToolResultSizeEvent } from '../telemetry/types.js';
import {
  attachToolOutputProvenance,
  getToolOutputProvenance,
  measureToolOutput,
  type ToolOutputBudgetSource,
} from '../tools/tool-output-size.js';
import {
  captureHookExecutionOwner,
  getHookExecutionOwner,
  runWithHookExecutionOwner,
  type HookExecutionOwner,
} from '../hooks/hook-execution-context.js';

import {
  isShellResultDisplay,
  shellResultText,
} from '../utils/shell-result.js';
import type {
  ToolCallRequestInfo,
  ToolCallResponseInfo,
  ToolExecutionStatus,
  PolicyArtifactBatch,
  ToolExecutionOrigin,
} from './turn.js';
import type {
  AutoModeFallbackConfirmation,
  ToolCallConfirmationDetails,
  ToolResult,
  ToolResultDisplay,
  ToolConfirmationPayload,
  AnyDeclarativeTool,
  AnyToolInvocation,
  ToolArtifact,
} from '../tools/tools.js';
import type { EditorType } from '../utils/editor.js';
import type { Config } from '../config/config.js';
import type { ModToolCheck } from '../mods/tool-events.js';
import type { ChatRecordingService } from '../services/chatRecordingService.js';
import { ManagedRuntimeOutcomeUnknownError } from '../services/execution-environment.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getSchemaValidationRetryMessage } from '../utils/schemaValidator.js';
import { evaluateMediaPolicyToolCall } from '../omni/policy/model-access.js';
import { withFixedPolicyHookStop } from '../omni/policy/fixed-policy-hook-stop.js';
import { sanitizeToolNameForProvider } from '../utils/tool-name-utils.js';
import { compactToolResultDisplayForHistory } from '../utils/toolResultDisplayCompaction.js';
import {
  generateToolUseId,
  firePreToolUseHook,
  firePostToolUseHook,
  firePostToolUseFailureHook,
  firePostToolBatchHook,
  fireNotificationHook,
  firePermissionRequestHook,
  appendAdditionalContext,
} from './toolHookTriggers.js';
import type {
  PermissionRequestHookResult,
  PostToolUseFailureHookResult,
  PostToolUseHookResult,
  PreToolUseHookResult,
} from './toolHookTriggers.js';
import {
  appendTextToFunctionResponse,
  appendToolHookContextToParts,
  boundToolHookContext,
} from './tool-hook-context.js';
import { HookEventName, NotificationType } from '../hooks/types.js';
import type { PostToolBatchToolCall } from '../hooks/types.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';
import {
  COMBINED_PASS_TOLERANCE_FACTOR,
  truncateLlmContent,
  truncateToolOutput,
  TOOL_OUTPUT_TRUNCATED_PREFIX,
} from '../tools/truncation.js';
import {
  finalizeToolResponses,
  toolResponseTextLength,
} from '../tools/tool-response-finalizer.js';
import { ToolConfirmationOutcome, Kind } from '../tools/tools.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { logToolCall } from '../telemetry/loggers.js';
import { ToolCallEvent } from '../telemetry/types.js';
import { InputFormat } from '../output/types.js';
import { ToolErrorType } from '../tools/tool-error.js';
import {
  DEFERRED_TOOL_CALL_REFUSAL_PREFIX,
  DEFERRED_TOOL_CALL_CANCELLATION_PREFIX,
  describeBridgedArgumentError,
  resolveDeferredToolCall,
} from '../tools/tool-call.js';
import type {
  FunctionResponse,
  FunctionResponsePart,
  Part,
  PartListUnion,
} from '@google/genai';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { ToolNames, canonicalToolName } from '../tools/tool-names.js';
import { AskUserQuestionTool } from '../tools/askUserQuestion.js';
import { resolveToolName } from '../permissions/rule-parser.js';
import { PLAN_EXIT_APPROVED_LLM_CONTENT_PREFIXES } from '../tools/exitPlanMode.js';
import { approvedPlanRedactionText } from './llm-chat.js';
import * as fsSync from 'node:fs';
import {
  collectAvailableSkillEntries,
  renderAvailableSkillsBlock,
  sessionSkillManager,
  SKILLS_ACTIVATED_OPENER,
  type AvailableSkillEntry,
} from '../tools/skill-utils.js';
import { escapeSystemReminderTags } from '../utils/xml.js';
import {
  promptIdContext,
  todoWorkChainContext,
} from '../utils/promptIdContext.js';
import {
  isToolResultBoundaryDiagnosticsEnabled,
  observeToolResultBoundary,
  toolResultBoundaryArtifact,
  toolResultPartDiagnosticValues,
  type ToolResultBoundaryValue,
} from '../tools/tool-result-boundary-diagnostics.js';
import { unescapePath, PATH_ARG_KEYS } from '../utils/paths.js';
import type { MemoryPressureMonitor } from '../services/memoryPressureMonitor.js';
import { CONCURRENCY_SAFE_KINDS, isShellProgressData } from '../tools/tools.js';
import { isShellCommandReadOnly } from '../utils/shellReadOnlyChecker.js';
import { parsePositiveIntegerEnv } from '../utils/env.js';
import {
  isAlreadyTruncated,
  persistAndTruncateToolResult,
} from '../tools/truncation.js';
import {
  applyPermissionRequestHookUpdates,
  injectPermissionRulesIfMissing,
  persistPermissionOutcome,
} from './permission-helpers.js';
import {
  evaluatePermissionFlow,
  getEffectivePermissionForConfirmation,
  needsConfirmation,
  isPlanModeBlocked,
  isAutoEditApproved,
} from './permissionFlow.js';
import {
  decoratePlanModeShellConfirmation,
  evaluatePlanModeShellPolicy,
  validatePlanModeShellApproval,
  validatePlanModeShellContext,
} from './plan-mode-shell-policy.js';
import {
  findPlanModeEntryBatchBoundaryIndex,
  PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE,
} from './plan-mode-entry-policy.js';
import {
  applyAutoModeDecision,
  decorateAutoModeFallbackConfirmation,
  evaluateAutoMode,
  getAutoModeActionFingerprint,
  getAutoModePermissionDeniedReason,
  prepareAutoModeFallback,
  confirmAutomaticReviewOnAllow,
  shouldRequireAutoModeReviewForAllow,
  shouldFirePermissionDeniedForAutoMode,
  shouldRunAutoModeForCall,
} from '../permissions/autoMode.js';
import { MAX_TRANSCRIPT_MESSAGES } from '../permissions/classifier-transcript.js';
import {
  formatDenialStateLog,
  isApproveOutcome,
  isDenialFallbackReason,
  recordAllow,
  recordFallbackApprove,
} from '../permissions/denialTracking.js';
import {
  getResponseTextFromParts,
  TOOL_SUCCEEDED_OUTPUT,
} from '../utils/generateContentResponseUtilities.js';
import type { ModifyContext } from '../tools/modifiable-tool.js';
import {
  isModifiableDeclarativeTool,
  modifyWithEditor,
} from '../tools/modifiable-tool.js';
import * as Diff from 'diff';
import levenshtein from 'fast-levenshtein';
import { ShellToolInvocation } from '../tools/shell.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import { IdeClient } from '../ide/ide-client.js';
import {
  getPlanRequiredTeammatePreApprovalMessage,
  isPlanRequiredTeammateAwaitingApproval,
  isPlanRequiredTeammatePreApprovalAllowedTool,
  shouldUsePlanOnlyReminderInSubagentContext,
} from '../agents/runtime/subagent-plan-tool-policy.js';
import { safeSetStatus } from '../telemetry/tracer.js';
import {
  TOOL_FAILURE_KIND_ATTRIBUTE,
  TOOL_FAILURE_KIND_BACKGROUND_AGENT_DENIED,
  TOOL_FAILURE_KIND_CANCELLED,
  TOOL_FAILURE_KIND_INVOCATION_GUARD_DENIED,
  TOOL_FAILURE_KIND_NON_INTERACTIVE_DENIED,
  TOOL_FAILURE_KIND_PERMISSION_DENIED,
  TOOL_FAILURE_KIND_PERMISSION_HOOK_DENIED,
  TOOL_FAILURE_KIND_PLAN_MODE_BLOCKED,
  TOOL_FAILURE_KIND_POST_HOOK_STOPPED,
  TOOL_FAILURE_KIND_PRE_HOOK_BLOCKED,
  TOOL_FAILURE_KIND_TIMEOUT,
  TOOL_FAILURE_KIND_TOOL_ERROR,
  TOOL_FAILURE_KIND_TOOL_EXCEPTION,
} from '../telemetry/constants.js';
import { SpanStatusCode, type Span } from '@opentelemetry/api';
import {
  startToolSpan,
  endToolSpan,
  runInToolSpanContext,
  startToolExecutionSpan,
  endToolExecutionSpan,
  startToolBlockedOnUserSpan,
  endToolBlockedOnUserSpan,
  startHookSpan,
  endHookSpan,
  addToolArgumentsAttributes,
  addToolCallResultAttributes,
  truncateSpanError,
  type ToolBlockedDecision,
  type ToolBlockedSource,
  type StartHookSpanOptions,
  type HookSpanMetadata,
} from '../telemetry/index.js';
import { acquireSleepInhibitor } from '../services/sleepInhibitor.js';
import {
  getRuntimeContentGenerator,
  runWithRuntimeContentGenerator,
  type RuntimeContentGeneratorView,
} from '../agents/runtime/agent-context.js';
import {
  isImagePart,
  normalizeParts,
} from '../services/visionBridge/image-part-utils.js';
import { bridgeToolResultImages } from '../services/visionBridge/tool-result-vision-bridge.js';
import {
  getChannelWorkflowOrigin,
  isBackgroundWorkflowBlocked,
  getInvocationContext,
  runWithInvocationContext,
} from '../utils/invocation-context.js';
import { evaluateToolInvocationGuard } from './tool-invocation-guard.js';
import { goalTurnContext } from '../goals/goal-turn-context.js';
import {
  codeModeToolResultStamp,
  goalToolResultProvenance,
} from '../goals/goal-tool-result-provenance.js';
import {
  extractCodeModeImageContent,
  runWithoutToolCallRuntime,
  runWithToolCallRuntime,
  runWithToolCallSource,
  type CodeModeToolResult,
} from '../code-mode/tool-call-runtime.js';
import { isCodeModeToolCallAllowed, ToolMode } from '../tools/code-mode.js';

const debugLogger = createDebugLogger('TOOL_SCHEDULER');

function dedupeRequestsByCallId(
  requests: ToolCallRequestInfo[],
): ToolCallRequestInfo[] {
  const seenCallIds = new Set<string>();
  const deduped: ToolCallRequestInfo[] = [];
  for (const request of requests) {
    if (request.callId) {
      if (seenCallIds.has(request.callId)) {
        debugLogger.debug(
          `dedupeRequestsByCallId: dropping duplicate callId=${request.callId} name=${request.name}`,
        );
        continue;
      }
      seenCallIds.add(request.callId);
    }
    deduped.push(request);
  }
  return deduped;
}

function runInRequestGoalContext<T>(
  request: ToolCallRequestInfo,
  callback: () => T,
): T {
  return request.goalContext
    ? goalTurnContext.run(request.goalContext, callback)
    : goalTurnContext.exit(callback);
}

// Gap between the persistence gate and per-tool truncation thresholds.
// Tools that self-truncate to ~25K add headers bringing output to ~25.4K;
// the headroom ensures the gate only fires for genuinely un-truncated output
// and must exceed the stub size (~2.3K) to avoid cascading re-persistence.
//
// 日本語
// ファイルへの保存判定とツールごとの出力上限の差です。約 25K に切り詰めるツールも見出しを加えると約 25.4K になります。実際に未切り詰めの結果だけを保存し、短縮した結果の再保存が連鎖しないよう、短縮時の表示（約 2.3K）より大きな余裕を確保します。
const GATE_HEADROOM = 3000;
// Tools whose output must bypass the persistence gate. read_file pages itself,
// and read_mcp_resource caps text in formatMcpResourceContents. enter_plan_mode
// returns lifecycle policy that must remain inline. This gate runs before
// per-tool limits, so each requires an explicit exemption here.
//
// 日本語
// 出力をファイルへ保存する判定の対象外にするツールです。read_file は自分でページ分割し、read_mcp_resource は formatMcpResourceContents で文字数を制限します。enter_plan_mode が返すライフサイクルの方針はインラインで残す必要があります。ツールごとの制限より前にこの判定が走るため、ここで個別に除外します。
const GATE_EXEMPT_TOOLS = new Set<string>([
  ToolNames.EXEC,
  ToolNames.READ_FILE,
  ToolNames.READ_MCP_RESOURCE,
  ToolNames.ENTER_PLAN_MODE,
  ToolNames.SEARCH_MEMORY,
  ToolNames.TOOL_SEARCH,
]);

// The tri-state persistedOutputFiles mapping every truncation pass reports
// through: a written spill file is reusable; a changed-but-fileless body
// decided "no reusable file"; an untouched body made no decision, so
// finalization may still persist it. Compare content identity rather than
// `outputFile` so a truncated-but-unsaved result (a disk-write failure
// returns a bounded preview with no file) still counts as bounded. One owner
// keeps the success, combined, and timeout passes in agreement.
//
// 日本語
// 各切り詰め処理が共有する persistedOutputFiles は三つの状態を区別します。書き出したファイルは再利用できます。本文が変わってファイルがなければ再利用できるファイルはありません。本文がそのままなら未判定なので、最終処理が引き続き保存できます。outputFile の有無ではなく本文が同じかで判定すると、ディスクへの書き込みに失敗してファイルのない短いプレビューを返しても、すでに切り詰めた扱いになります。一か所で判定し、成功時の切り詰め、メタデータ追記後の合算での切り詰め、タイムアウト時の切り詰めの扱いをそろえます。
function persistedOutputFilesForTruncation(
  beforeContent: PartListUnion,
  truncated: { content: PartListUnion; outputFile?: string },
): string[] | undefined {
  if (truncated.outputFile) {
    return [truncated.outputFile];
  }
  return truncated.content !== beforeContent ? [] : undefined;
}

const OPT_IN_TOOL_MESSAGES: Record<
  string,
  { setting: string; defaultUnavailableMessage: string }
> = {
  [ToolNames.LS]: {
    setting: 'tools.listDirectory.enabled',
    defaultUnavailableMessage:
      'is a built-in tool that is disabled by default because glob covers directory listing in most cases. Enable it with the tools.listDirectory.enabled setting. Use glob instead.',
  },
  [ToolNames.TODO_WRITE]: {
    setting: 'tools.todoWrite.enabled',
    defaultUnavailableMessage:
      'is a built-in tool that is disabled by default. Enable it with the tools.todoWrite.enabled setting and restart Qwen Code.',
  },
};

type OptInToolMessageConfig = Pick<
  Config,
  'getDisabledTools' | 'getPermissionManager' | 'isTodoWriteEnabled'
>;

export async function getOptInToolNotFoundMessage(
  config: OptInToolMessageConfig,
  unknownToolName: string,
  isCanonicalToolRegistered: (
    canonicalName: string,
  ) => boolean | Promise<boolean>,
): Promise<string | undefined> {
  const canonicalName = resolveToolName(unknownToolName);
  const definition = Object.hasOwn(OPT_IN_TOOL_MESSAGES, canonicalName)
    ? OPT_IN_TOOL_MESSAGES[canonicalName]
    : undefined;
  if (!definition || (await isCanonicalToolRegistered(canonicalName))) {
    return undefined;
  }

  const workspaceDisabled = config.getDisabledTools().has(canonicalName);
  if (canonicalName === ToolNames.LS) {
    if (workspaceDisabled) {
      return `Tool "${unknownToolName}" has been disabled for this workspace via the workspace tools toggle. Re-enable it there; the ${definition.setting} setting only controls whether the tool is registered by default.`;
    }
    return `Tool "${unknownToolName}" ${definition.defaultUnavailableMessage}`;
  }

  const settingEnabled = config.isTodoWriteEnabled();
  const permissionManager = config.getPermissionManager();
  const denyRule = permissionManager?.findMatchingDenyRule({
    toolName: canonicalName,
  });
  const omittedFromCoreTools =
    permissionManager?.isToolDisabledByCoreToolsAllowList(canonicalName) ===
    true;

  if (workspaceDisabled) {
    const settingAction = settingEnabled
      ? ''
      : ` Also enable ${definition.setting}.`;
    return `Tool "${unknownToolName}" has been disabled for this workspace via the workspace tools toggle. Re-enable it there.${settingAction} Restart Qwen Code after updating these controls.`;
  }

  if (denyRule) {
    const settingAction = settingEnabled
      ? ''
      : ` Enable ${definition.setting} as well.`;
    return `Tool "${unknownToolName}" is blocked by the permissions.deny or --exclude-tools rule "${denyRule}".${settingAction} Remove the deny rule and restart Qwen Code.`;
  }

  if (omittedFromCoreTools) {
    const settingAction = settingEnabled
      ? ''
      : ` Enable ${definition.setting} as well.`;
    return `Tool "${unknownToolName}" is not listed in the active core tools allowlist (--core-tools or settings tools.core).${settingAction} Add it to the allowlist and restart Qwen Code.`;
  }

  if (!settingEnabled) {
    return `Tool "${unknownToolName}" ${definition.defaultUnavailableMessage}`;
  }

  return `Tool "${unknownToolName}" is enabled by ${definition.setting} but is blocked by active tool registration rules. Check permissions.deny, --exclude-tools, and tools.core or --core-tools, then restart Qwen Code.`;
}

function extractTextFromPartListUnion(c: PartListUnion): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    const parts = toParts(c);
    return parts.map((p) => p.text ?? '').join('\n');
  }
  if (c && typeof c === 'object') {
    if ('text' in c) {
      const text = (c as { text?: string }).text;
      if (typeof text === 'string') return text;
    }
    if ('functionResponse' in c) {
      const fr = (
        c as {
          functionResponse?: { response?: Record<string, unknown> };
        }
      ).functionResponse;
      const resp = fr?.response;
      if (resp) {
        if (typeof resp['output'] === 'string') return resp['output'];
        if (typeof resp['error'] === 'string') return resp['error'];
        if (typeof resp['content'] === 'string') return resp['content'];
      }
    }
  }
  return '';
}

export function getToolResultErrorMessage(
  result: ToolResult,
): string | undefined {
  if (result.error) return result.error.message;
  if (result.isError !== true) return undefined;
  const body = extractTextFromPartListUnion(result.llmContent);
  return body.trim() ? body : 'Tool reported an error.';
}

function extractCodeModeToolOutput(parts: Part[]): string {
  return parts
    .map((part) => {
      if (typeof part.text === 'string') return part.text;
      const response = part.functionResponse?.response;
      if (!response) return '';
      const value =
        response['output'] ?? response['error'] ?? response['content'] ?? '';
      return typeof value === 'string' ? value : JSON.stringify(value);
    })
    .filter(Boolean)
    .join('\n');
}

const CODE_MODE_BATCH_WINDOW_MS = 5;

const TOOL_SPAN_STATUS_PRE_HOOK_BLOCKED = 'Tool execution blocked by hook';
const TOOL_SPAN_STATUS_INVOCATION_GUARD_DENIED =
  'Tool execution blocked by host policy';

const TOOL_SPAN_STATUS_POST_HOOK_STOPPED = 'Tool execution stopped by hook';
const TOOL_SPAN_STATUS_PERMISSION_DENIED = 'Permission denied for tool';
const TOOL_SPAN_STATUS_PERMISSION_HOOK_DENIED =
  'Permission denied by permission_request hook';
const TOOL_SPAN_STATUS_PLAN_MODE_BLOCKED =
  'Plan mode blocked a non-read-only tool call';
const TOOL_SPAN_STATUS_NON_INTERACTIVE_DENIED =
  'Non-interactive mode declined permission';
const TOOL_SPAN_STATUS_BACKGROUND_AGENT_DENIED =
  'Background agent cannot prompt for confirmation';
const TOOL_SPAN_STATUS_TOOL_ERROR = 'Tool execution failed';
const TOOL_SPAN_STATUS_TOOL_EXCEPTION = 'Tool execution failed with exception';
const TOOL_SPAN_STATUS_TOOL_CANCELLED = 'Tool execution cancelled by user';

const TOOL_SPAN_STATUS_TOOL_TIMEOUT = 'Tool execution timed out';

// The cancellation notice handed to the model depends on whether the tool's
// work actually finished. Claiming a tool "already completed" when it was
// interrupted mid-flight makes the model skip work that never happened; the
// converse makes it redo work whose side effects already landed. Both sites
// that can cancel after `execute()` was entered must pick the right one.
//
// Both messages include an explicit stop directive so the model does not
// misattribute the cancellation as a transient fault and retry (#10170).
//
// 日本語
// モデルへ伝えるキャンセル通知は、ツールの作業が実際に終わったかで選びます。途中で止まった作業を完了済みと伝えると、モデルは実行されていない作業を省いてしまいます。逆に、副作用が発生した作業を未完了と伝えると再実行します。execute() に入った後に中止できる両方の箇所で、実際の状態に合う通知を選びます。
//
// 一時的な障害だと誤認して再試行しないよう、どちらの通知にも停止の指示を含めます（#10170）。
const TOOL_CANCELLED_BEFORE_COMPLETION_MESSAGE =
  'User intentionally cancelled this tool call. Stop and await further instructions; do not retry or work around it.';
const TOOL_CANCELLED_AFTER_COMPLETION_MESSAGE =
  'The tool had already completed; its output was discarded. User intentionally cancelled. Stop and await further instructions; do not retry.';
/**
 * The abort reason of a turn the user ended to send a message. A tool it
 * interrupts is told to read that message, not to stop for good.
 *
 * 日本語
 * ユーザーがメッセージを送るためにターンを終了した場合の中止理由です。中断されたツールには、処理を完全に止める指示の代わりに、次のメッセージを読むよう伝えます。
 */
export const USER_MESSAGE_INTERRUPT_ABORT_REASON = 'qwen:mid-turn-send-now';
export const TOOL_INTERRUPTED_FOR_USER_MESSAGE =
  'The user interrupted this tool call to send you a message, which follows. Read it before deciding whether to run the tool again.';
export const TOOL_DISCARDED_FOR_USER_MESSAGE =
  'The tool had already completed, but its output was discarded when the user interrupted to send you a message, which follows. Read it before deciding whether to run the tool again.';

function interruptedForUserMessage(signal: AbortSignal): boolean {
  return signal.reason === USER_MESSAGE_INTERRUPT_ABORT_REASON;
}

function cancelledBeforeCompletionMessage(signal: AbortSignal): string {
  return interruptedForUserMessage(signal)
    ? TOOL_INTERRUPTED_FOR_USER_MESSAGE
    : TOOL_CANCELLED_BEFORE_COMPLETION_MESSAGE;
}

function cancelledAfterCompletionMessage(signal: AbortSignal): string {
  return interruptedForUserMessage(signal)
    ? TOOL_DISCARDED_FOR_USER_MESSAGE
    : TOOL_CANCELLED_AFTER_COMPLETION_MESSAGE;
}

type PostToolHookResult<T> = T & { waitInterrupted?: true };

async function waitForPostToolHook<T>(
  signal: AbortSignal,
  interruptedResult: T,
  runHook: (hookSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  const hookController = new AbortController();
  let finishWait!: () => void;
  const interrupted = new Promise<T>((resolve) => {
    finishWait = () => resolve(interruptedResult);
  });
  // Ordinary Stop still waits for the hook and keeps its output.
  //
  // 日本語
  // 通常の Stop は引き続きフックの完了を待ち、その出力を保持します。
  const onAbort = () => {
    if (!interruptedForUserMessage(signal)) return;
    finishWait();
    hookController.abort(signal.reason);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([interrupted, runHook(hookController.signal)]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Builds the failure ToolResult surfaced when a tool call exceeds the
 * execution timeout. Reported as a normal tool error so the model can adapt
 * (narrow scope, retry, etc.) instead of the session hanging.
 *
 * 日本語
 * ツール呼び出しが実行時間の上限を超えたときに返す、失敗の ToolResult を作ります。通常のツールエラーとして報告するため、セッションを待たせ続けず、モデルが範囲を狭めたり再試行したりできます。
 */
function createToolTimeoutResult(timeoutMs: number): ToolResult {
  const display =
    timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
  const message =
    `Tool execution timed out after ${display}. ` +
    `The tool may be stuck or operating on too large a scope.`;
  return {
    llmContent: message,
    returnDisplay: message,
    error: { message, type: ToolErrorType.EXECUTION_TIMEOUT },
  };
}

const TRUNCATION_PARAM_GUIDANCE =
  'Note: Your previous response was truncated due to max_tokens limit, ' +
  'which caused incomplete tool call parameters. ' +
  'Please retry the tool call with complete parameters. ' +
  'If the content is too large for a single response, ' +
  'you MUST split it into smaller parts: ' +
  'first write_file with a skeleton/partial content, ' +
  'then use edit to add the remaining sections incrementally.';

export const TRUNCATION_EDIT_REJECTION =
  'Your previous response was truncated due to max_tokens limit, ' +
  'which produced incomplete file content. ' +
  'The tool call has been rejected to prevent writing ' +
  'truncated content to the file. ' +
  'You MUST split the content into smaller parts: ' +
  'first write_file with a skeleton/partial content, ' +
  'then use edit to add the remaining sections incrementally. ' +
  'Do NOT retry with the same large content.';

// The two pairs below are deliberately split by *cause*, not just by tool
// kind. Blaming max_tokens for a response whose own usage disproves a
// token-limit cut sends the model into identical retries that burn turns
// (QwenLM/qwen-code#12970), so the malformed-generation case gets guidance
// that matches what actually went wrong. The data-loss guard itself stays
// armed for both: incomplete arguments mean incomplete file content either
// way, regardless of what cut them off.
//
// 日本語
// 下の二組の文言はツールの種類に加え、失敗の原因を区別します。応答自身の使用量からトークン上限での打ち切りではないと分かる場合に max_tokens のせいにすると、モデルが同じ再試行でターンを消費します（QwenLM/qwen-code#12970）。生成した引数自体が不完全な場合は、実際の原因に合う案内を返します。どちらの場合も不完全な引数は不完全なファイル内容を意味するため、データ欠損を防ぐ処理を適用します。
/** Validation-failure note when the output limit was *not* the cause. （出力上限が原因ではない場合の、検証失敗の通知です。） */
const INCOMPLETE_ARGS_PARAM_GUIDANCE =
  "Note: This tool call's arguments arrived incomplete, but the response did " +
  'not come close to the max_tokens limit, so this was malformed generation ' +
  'rather than truncation. Retrying the same call unchanged will fail the same ' +
  'way. Issue one tool call per turn and send schema-valid parameters — in ' +
  "particular, do not nest one call's argument object inside another's.";

/** Edit rejection when the output limit was *not* the cause. （出力上限が原因ではない場合に、Edit を拒否する通知です。） */
export const INCOMPLETE_ARGS_EDIT_REJECTION =
  "This tool call's arguments arrived incomplete, so the file content would " +
  'have been partial. The response did not come close to the max_tokens limit, ' +
  'so this was malformed generation rather than truncation. The tool call has ' +
  'been rejected to prevent writing incomplete content to the file. Re-issue ' +
  'it as the only tool call this turn with the full content, or write a ' +
  'skeleton first and add the rest with incremental edits. ' +
  'Do NOT retry unchanged.';

function setToolSpanFailure(
  span: Span,
  failureKind: string,
  message: string,
): void {
  try {
    span.setAttribute(TOOL_FAILURE_KIND_ATTRIBUTE, failureKind);
    span.setAttribute('error.type', failureKind);
    // Always write `success: false` so trace backends can filter tool
    // failures with the same query they use for llm_request spans —
    // mirrors the unconditional `success` attribute on llm_request.
    //
    // 日本語
    // llm_request と同じ検索条件でツールの失敗を抽出できるよう、成功の属性に必ず success: false を書きます。llm_request も success を常に設定します。
    span.setAttribute('success', false);
  } catch {
    // OTel errors must not block the failure status update.
    //
    // 日本語
    // OTel の処理で失敗しても、失敗状態を更新します。
  }
  // Bound the status message size at this single ingress point so every
  // setToolSpanFailure caller is protected — multiple call sites pass
  // raw error.message which can be unbounded (#4321 review-5 wenshao
  // Suggestion). Static-constant callers see no change since their
  // messages are well under 1024 chars.
  //
  // 日本語
  // setToolSpanFailure の呼び出し元をすべて保護できるよう、ここで状態メッセージの長さを制限します。複数の呼び出し元が長さの上限のない error.message をそのまま渡します（#4321、レビュー 5 の wenshao の指摘）。定数のメッセージは 1024 文字より十分短いため、影響を受けません。
  safeSetStatus(span, {
    code: SpanStatusCode.ERROR,
    message: truncateSpanError(message),
  });
}

function setToolSpanCancelled(span: Span): void {
  try {
    span.setAttribute(TOOL_FAILURE_KIND_ATTRIBUTE, TOOL_FAILURE_KIND_CANCELLED);
    span.setAttribute('success', false);
  } catch {
    // OTel errors must not block the cancellation status update.
    //
    // 日本語
    // OTel の処理で失敗しても、キャンセル状態を更新します。
  }
  safeSetStatus(span, {
    code: SpanStatusCode.UNSET,
  });
}

async function safelyFirePostToolUseFailureHook(
  messageBus: MessageBus | undefined,
  toolUseId: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  errorMessage: string,
  isInterrupt: boolean,
  turnSignal: AbortSignal,
  permissionMode?: string,
  tool_call_id?: string,
  durationMs?: number,
  owner?: HookExecutionOwner,
): Promise<PostToolHookResult<PostToolUseFailureHookResult>> {
  try {
    return await waitForPostToolHook<
      PostToolHookResult<PostToolUseFailureHookResult>
    >(turnSignal, { waitInterrupted: true }, (hookSignal) =>
      firePostToolUseFailureHook(
        messageBus,
        toolUseId,
        toolName,
        toolInput,
        errorMessage,
        isInterrupt,
        permissionMode,
        // An interrupt still emits the failure hook. Its result is no longer
        // needed by the ending turn.
        //
        // 日本語
        // 中断時も失敗のフックを実行します。終了するターンにはフックの結果が不要です。
        isInterrupt && hookSignal.aborted ? undefined : hookSignal,
        tool_call_id,
        durationMs,
        owner,
      ),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    debugLogger.warn(
      `PostToolUseFailure hook failed for ${toolName}: ${message}`,
    );
    return { hookError: message };
  }
}

export type ValidatingToolCall = {
  status: 'validating';
  request: ToolCallRequestInfo;
  tool: AnyDeclarativeTool;
  invocation: AnyToolInvocation;
  startTime?: number;
  outcome?: ToolConfirmationOutcome;
};

export type ScheduledToolCall = {
  status: 'scheduled';
  request: ToolCallRequestInfo;
  tool: AnyDeclarativeTool;
  invocation: AnyToolInvocation;
  startTime?: number;
  outcome?: ToolConfirmationOutcome;
};

type CoreToolCallResponseInfo = ToolCallResponseInfo & {
  executionStatus: ToolExecutionStatus;
};

export type ErroredToolCall = {
  status: 'error';
  invocation?: AnyToolInvocation;
  request: ToolCallRequestInfo;
  response: ToolCallResponseInfo;
  tool?: AnyDeclarativeTool;
  /**
   * When `durationMs` started counting (epoch ms). Absent on a call that never
   * reached scheduling, whose `durationMs` is a placeholder.
   *
   * 日本語
   * durationMs の計測を開始した時刻です。エポックからのミリ秒で表します。スケジューリングまで進まなかった呼び出しにはこの値がなく、durationMs は仮の値です。
   */
  startTime?: number;
  durationMs?: number;
  outcome?: ToolConfirmationOutcome;
};

export type SuccessfulToolCall = {
  status: 'success';
  request: ToolCallRequestInfo;
  tool: AnyDeclarativeTool;
  response: ToolCallResponseInfo;
  invocation: AnyToolInvocation;
  /**
   * When `durationMs` started counting (epoch ms). Absent on a call that never
   * reached scheduling, whose `durationMs` is a placeholder.
   *
   * 日本語
   * durationMs の計測を開始した時刻です。エポックからのミリ秒で表します。スケジューリングまで進まなかった呼び出しにはこの値がなく、durationMs は仮の値です。
   */
  startTime?: number;
  durationMs?: number;
  outcome?: ToolConfirmationOutcome;
};

export type ExecutingToolCall = {
  status: 'executing';
  request: ToolCallRequestInfo;
  tool: AnyDeclarativeTool;
  invocation: AnyToolInvocation;
  liveOutput?: ToolResultDisplay;
  /** Timestamp when the tool was first scheduled (validating). （ツールを最初にスケジュールし、検証を始めた時刻です。） */
  startTime?: number;
  /**
   * Timestamp when the tool actually began executing (after any
   * approval/scheduling wait). Use this for "how long has this been
   * running" displays; prefer it over startTime to exclude approval time.
   *
   * 日本語
   * 承認やスケジュールを待った後、実際にツールを実行し始めた時刻です。実行時間の表示には startTime よりこの値を優先し、承認を待った時間を除きます。
   */
  executionStartTime?: number;
  outcome?: ToolConfirmationOutcome;
  pid?: number;
  /**
   * Set during a foreground shell-tool invocation: the AbortController
   * the user/UI can fire (with `signal.reason = { kind: 'background' }`)
   * to promote the running command to a background entry. Set right
   * after `setPidCallback` fires (see ShellTool.execute), cleared
   * implicitly when the tool transitions to a terminal status. Only
   * meaningful for the shell tool's foreground path; absent on every
   * other tool kind.
   *
   * 日本語
   * 前景のシェルツールを呼び出している間に設定する AbortController です。ユーザーや UI が signal.reason = { kind: 'background' } を伴って発火させると、実行中のコマンドをバックグラウンドへ移せます。ShellTool.execute の setPidCallback の直後に設定し、ツールの終了状態への遷移で消えます。前景のシェルにだけ意味があり、ほかのツールにはありません。
   */
  promoteAbortController?: AbortController;
};

export type CancelledToolCall = {
  status: 'cancelled';
  request: ToolCallRequestInfo;
  response: ToolCallResponseInfo;
  tool?: AnyDeclarativeTool;
  invocation?: AnyToolInvocation;
  /**
   * When `durationMs` started counting (epoch ms). Absent on a call that never
   * reached scheduling, whose `durationMs` is a placeholder.
   *
   * 日本語
   * durationMs の計測を開始した時刻です。エポックからのミリ秒で表します。スケジューリングまで進まなかった呼び出しにはこの値がなく、durationMs は仮の値です。
   */
  startTime?: number;
  durationMs?: number;
  outcome?: ToolConfirmationOutcome;
};

export type WaitingToolCall = {
  status: 'awaiting_approval';
  request: ToolCallRequestInfo;
  tool: AnyDeclarativeTool;
  invocation: AnyToolInvocation;
  confirmationDetails: ToolCallConfirmationDetails;
  startTime?: number;
  outcome?: ToolConfirmationOutcome;
};

export type Status = ToolCall['status'];

export type ToolCall =
  | ValidatingToolCall
  | ScheduledToolCall
  | ErroredToolCall
  | SuccessfulToolCall
  | ExecutingToolCall
  | CancelledToolCall
  | WaitingToolCall;

export type CompletedToolCall =
  | SuccessfulToolCall
  | CancelledToolCall
  | ErroredToolCall;

/**
 * Closed allowlist of tool names whose inputs name actual filesystem
 * paths under the project root. Restricting `extractToolFilePaths` to
 * this set prevents MCP tools (where `Record<string, unknown>` input
 * conventions reuse `path` / `paths` for HTTP routes, JSON keys, search
 * queries, etc.) from feeding non-filesystem strings into
 * ConditionalRulesRegistry / SkillActivationRegistry — which would
 * resolve them under projectRoot, normalize, and false-match against
 * skill globs (e.g. `paths: ['**']` would activate on every MCP call).
 *
 * Custom FS tools added later need to opt in here. A future enhancement
 * could replace this with a per-tool `pathFields?: string[]` annotation
 * on tool declarations; the allowlist is the minimum-surface fix.
 *
 * 日本語
 * プロジェクトルート配下の実ファイルパスを入力に持つツール名を列挙した許可リストです。extractToolFilePaths をここにあるツールに限定します。MCP ツールの Record<string, unknown> にある path や paths は HTTP ルート、JSON のキー、検索語にも使われます。これらを ConditionalRulesRegistry や SkillActivationRegistry が projectRoot 配下のパスとして解決・正規化し、スキルの glob に誤って一致させないようにします。
 * 独自のファイル操作ツールを追加した場合は、この一覧へ明示的に加えます。いずれはツール宣言に pathFields?: string[] を付けて表現できますが、現時点では影響範囲を絞るため許可リストを使います。
 */
const FS_PATH_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  ToolNames.READ_FILE,
  ToolNames.ZOOM_IMAGE,
  ToolNames.EDIT,
  ToolNames.WRITE_FILE,
  ToolNames.GREP,
  ToolNames.GLOB,
  ToolNames.LS,
  ToolNames.LSP,
  ToolNames.NOTEBOOK_EDIT,
  ToolNames.DISPLAY_IMAGE,
]);

function isFilesystemPathTool(toolName: string): boolean {
  return FS_PATH_TOOL_NAMES.has(canonicalToolName(toolName));
}

/**
 * Trim trailing forward / back slashes from a path-shaped string without
 * a regex. The regex form `s.replace(/[\\/]+$/, '')` is functionally
 * equivalent but CodeQL #145 flags `+` on uncontrolled input as a
 * polynomial ReDoS candidate; the loop is O(n) on the trailing
 * separator run, no different from the regex engine, but quieter.
 *
 * 日本語
 * パス形式の文字列の末尾にあるスラッシュとバックスラッシュを、正規表現なしで除きます。CodeQL #145 は制御できない入力に対する正規表現を計算量の問題として報告します。ここでは末尾の区切り文字の個数に比例する O(n) のループを使います。
 */
function trimTrailingSlash(s: string): string {
  let trimmed = s;
  while (trimmed.endsWith('/') || trimmed.endsWith('\\')) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

/**
 * Combine a search-root path and a path-shaped glob into the effective
 * selector that the tool actually walks. Used by GLOB (`path` + `pattern`)
 * and GREP (`path` + `glob`). Plain string concat (rather than
 * `path.join`) so we don't (1) emit OS-specific backslashes on Windows
 * and silently diverge from the forward-slash form the activation
 * registry matches against, or (2) collapse `..` segments and lose
 * information about which directory the call escaped from.
 *
 * 日本語
 * 検索ルートとパス形式の glob を連結し、ツールが実際に走査するパターンを作ります。GLOB の path と pattern、GREP の path と glob に使います。path.join を使わず文字列としてつなぐので、Windows でもレジストリの照合と同じスラッシュ形式を維持でき、呼び出しが移動する元のディレクトリを示す .. の情報も失われません。
 */
function joinSearchRootAndGlob(
  searchRoot: string | undefined,
  globField: string,
): string {
  if (!searchRoot || searchRoot.length === 0) return globField;
  return `${trimTrailingSlash(searchRoot)}/${globField}`;
}

/**
 * For LSP-shaped inputs, normalize `filePath`-style strings into project
 * candidates. Accepts a plain absolute/relative path or a `file://` URI;
 * silently drops other URI schemes (`http://`, `git://`, etc.) so an
 * LSP call against a non-file resource cannot reach the activation
 * registry as if it had touched a project file.
 *
 * 日本語
 * LSP 形式の入力で、filePath などの文字列をプロジェクトのパス候補へ正規化します。通常の絶対パス、相対パス、file:// URI を受け付けます。http:// や git:// などの別のスキームは省き、ファイルを対象にしない LSP 呼び出しをプロジェクトファイルへの操作としてレジストリに渡さないようにします。
 */
function pushLspPathCandidate(out: string[], v: unknown): void {
  if (typeof v !== 'string' || v.length === 0) return;
  if (v.startsWith('file://')) {
    try {
      out.push(fileURLToPath(v));
    } catch {
      // Malformed file URI — drop silently rather than corrupt the
      // activation pipeline.
      //
      // 日本語
      // 形式が不正なファイル URI は除き、
      // ルールの有効化の処理を最後まで続けます。
    }
    return;
  }
  if (v.includes('://')) return; // non-file URI scheme: ignore（ファイル以外の URI スキームは無視します。）
  out.push(v);
}

/**
 * Pull the filesystem path-bearing fields out of a tool's input.
 * Per-tool dispatcher because the field name and shape differ:
 *
 *  - read_file / zoom_image / edit / write_file → `file_path`
 *  - notebook_edit → `notebook_path`
 *  - list_directory → `path` (search root)
 *  - glob → `path` (search root, optional) + `pattern` (path-shaped
 *    selector); `<path>/<pattern>` is the effective glob walked
 *  - grep_search → `path` (search root, optional) + `glob` (path-shaped
 *    file filter); `pattern` is a regex on contents, NOT a path
 *  - lsp → `filePath` (URI-aware: `file://` accepted, others dropped)
 *    plus `callHierarchyItem.uri` for incomingCalls / outgoingCalls
 *
 * Used by ConditionalRulesRegistry / SkillActivationRegistry hooks to
 * route every project-relative path the tool actually touched through
 * the same activation pipeline. Returns `[]` for tool names outside
 * `FS_PATH_TOOL_NAMES` — see that set's docstring for why this is gated.
 *
 * 日本語
 * ツール入力から、ファイルシステムのパスを持つフィールドを取り出します。入力形式がツールごとに異なるため、次のように振り分けます。
 * read_file、zoom_image、edit、write_file は file_path、notebook_edit は notebook_path、list_directory は検索ルートの path を使います。glob は任意の検索ルート path とパス形式の pattern を連結して走査する glob を作ります。grep_search は任意の path とパス形式の glob で対象ファイルを決めます。pattern は本文に対する正規表現です。lsp は filePath と、incomingCalls または outgoingCalls で callHierarchyItem.uri を使います。file:// 以外の URI は除きます。
 * ConditionalRulesRegistry と SkillActivationRegistry のフックが、ツールの触れたプロジェクト内のパスを同じ有効化処理に渡すために使います。FS_PATH_TOOL_NAMES にないツールには [] を返します。制限する理由はその集合の説明を参照してください。
 */
export function extractToolFilePaths(
  toolName: string,
  toolInput: unknown,
): string[] {
  // Canonicalize legacy aliases (e.g. `replace` → `edit`,
  // `search_file_content` → `grep_search`) before the allowlist check.
  // The tool registry resolves these at execution time, so a tool call
  // like `replace({ file_path: 'src/App.tsx' })` actually runs EditTool;
  // gating only on the canonical name closes the alias-bypass hole.
  //
  // 日本語
  // 許可リストを確認する前に、従来の別名（例: replace → edit、search_file_content → grep_search）を正式なツール名へ正規化します。レジストリは実行時に別名を解決するため、replace({ file_path: 'src/App.tsx' }) のような呼び出しも実際には EditTool が動きます。正式名だけで判定することで、別名を使って許可リストを回避される抜け穴を塞ぎます。
  const canonical = canonicalToolName(toolName);
  if (!FS_PATH_TOOL_NAMES.has(canonical)) {
    // Surface allowlist gaps at debug level when a non-FS tool's input
    // *looks* path-shaped: we silently skip path activation for it, but
    // the field naming suggests it might be a real FS tool that just
    // hasn't been added to FS_PATH_TOOL_NAMES yet (or an MCP tool whose
    // input convention legitimately reuses these field names — both are
    // worth the debug breadcrumb when chasing "why didn't my path-gated
    // skill activate?"). Cheap object-property reads, only fires when
    // the user has DEBUG=tool-scheduler enabled, no production noise.
    //
    // 日本語
    // ファイル操作以外のツールにもパスに見える入力があれば、許可リストの未登録を調べられるようデバッグレベルで記録します。この場合はパスによる有効化を省きます。実際のファイル操作ツールを FS_PATH_TOOL_NAMES に加えていない場合と、MCP ツールが別用途で同じフィールド名を使っている場合を見分ける手掛かりです。少数のプロパティを参照するだけで、DEBUG=tool-scheduler を有効にした場合だけ記録します。
    if (toolInput && typeof toolInput === 'object') {
      const obj = toolInput as Record<string, unknown>;
      if (
        typeof obj['file_path'] === 'string' ||
        typeof obj['filePath'] === 'string' ||
        typeof obj['path'] === 'string' ||
        Array.isArray(obj['paths'])
      ) {
        debugLogger.debug(
          `Tool "${toolName}" (canonical "${canonical}") has path-like input fields ` +
            `but is not in FS_PATH_TOOL_NAMES — path-gated skills / conditional rules ` +
            `will not see its paths. If this is a filesystem tool, add it to the allowlist.`,
        );
      }
    }
    return [];
  }
  if (!toolInput || typeof toolInput !== 'object') return [];
  const obj = toolInput as Record<string, unknown>;
  const out: string[] = [];
  const push = (v: unknown): void => {
    if (typeof v === 'string' && v.length > 0) out.push(v);
  };

  switch (canonical) {
    case ToolNames.LSP: {
      // `filePath` may be a plain path, a `file://` URI, or a non-file
      // URI (`http://`, `git://`, etc.). Only the first two correspond
      // to project files — everything else must be ignored, otherwise
      // an LSP call on a non-file resource could activate path-gated
      // skills without the model having touched the project.
      //
      // 日本語
      // filePath には通常のパス、file:// URI、http:// や git:// などファイル以外の URI が入る場合があります。前者二つだけがプロジェクト内のファイルを表すので、それ以外は無視します。ファイルに触れない操作で、パスを条件とするスキルが誤って有効になるのを防ぎます。
      pushLspPathCandidate(out, obj['filePath']);
      // incomingCalls / outgoingCalls operate on `callHierarchyItem.uri`,
      // not the top-level `filePath`. Without this, the model can follow
      // a call hierarchy through a project file and never trigger
      // activation for a skill scoped to that file.
      //
      // 日本語
      // incomingCalls と outgoingCalls が扱うのは最上位の filePath ではなく callHierarchyItem.uri です。この値も取得し、プロジェクトファイルを呼び出し階層でたどった場合も、そのファイルを対象にするスキルを有効にします。
      const item = obj['callHierarchyItem'];
      if (item && typeof item === 'object') {
        pushLspPathCandidate(out, (item as Record<string, unknown>)['uri']);
      }
      return out;
    }

    case ToolNames.GLOB: {
      const pathField = obj['path'];
      const patternField = obj['pattern'];
      // The standalone search-root candidate (so a broad skill keyed on
      // `paths: ['src/**']` still activates from `glob({ path: 'src' })`).
      //
      // 日本語
      // 検索ルート単体も候補にするので、paths: ['src/**'] を指定した広い範囲のスキルは glob({ path: 'src' }) でも有効になります。
      push(pathField);
      // `pattern` is the actual selector. Combine with `path` to form
      // the effective walked glob.
      //
      // 日本語
      // pattern は実際に対象を選ぶパターンです。path とつなぎ、実際に走査する glob を作ります。
      if (typeof patternField === 'string' && patternField.length > 0) {
        push(
          joinSearchRootAndGlob(
            typeof pathField === 'string' ? pathField : undefined,
            patternField,
          ),
        );
      }
      return out;
    }

    case ToolNames.GREP: {
      const pathField = obj['path'];
      const globField = obj['glob'];
      push(pathField);
      // `glob` is the path-shaped file filter (NOT `pattern`, which is a
      // regex on contents). Combine with `path` for the effective
      // filter selector.
      //
      // 日本語
      // glob はパス形式でファイルを絞り込みます。pattern は本文に対する正規表現です。glob を path とつなぎ、実際に使う絞り込みパターンを作ります。
      if (typeof globField === 'string' && globField.length > 0) {
        push(
          joinSearchRootAndGlob(
            typeof pathField === 'string' ? pathField : undefined,
            globField,
          ),
        );
      }
      return out;
    }

    case ToolNames.LS:
      push(obj['path']);
      return out;

    case ToolNames.READ_FILE:
    case ToolNames.ZOOM_IMAGE:
    case ToolNames.EDIT:
    case ToolNames.WRITE_FILE:
    case ToolNames.DISPLAY_IMAGE:
      push(obj['file_path']);
      return out;

    case ToolNames.NOTEBOOK_EDIT:
      push(obj['notebook_path']);
      return out;

    default:
      push(obj['file_path']);
      return out;
  }
}

export type ConfirmHandler = (
  toolCall: WaitingToolCall,
) => Promise<ToolConfirmationOutcome>;

export type OutputUpdateHandler = (
  toolCallId: string,
  outputChunk: ToolResultDisplay,
) => void;

export type AllToolCallsCompleteHandler = (
  completedToolCalls: CompletedToolCall[],
) => Promise<void>;

export type ToolCallsUpdateHandler = (toolCalls: ToolCall[]) => void;

/**
 * Formats tool output for a Gemini FunctionResponse.
 *
 * 日本語
 * ツールの出力を Gemini の FunctionResponse に整形します。
 */
function createFunctionResponsePart(
  callId: string,
  toolName: string,
  output: string,
  mediaParts?: FunctionResponsePart[],
): Part {
  const functionResponse: FunctionResponse = {
    id: callId,
    name: toolName,
    response: { output },
    ...(mediaParts && mediaParts.length > 0 ? { parts: mediaParts } : {}),
  };

  return {
    functionResponse,
  };
}

export function convertToFunctionResponse(
  toolName: string,
  callId: string,
  llmContent: PartListUnion,
  producerResult?: Pick<
    ToolResult,
    | 'rawOutputSize'
    | 'truncatedByProducer'
    | 'recoveryText'
    | 'persistedOutputFiles'
  >,
  config?: Pick<Config, 'getChatCompression'>,
): Part[] {
  const processed = measureToolOutput(llmContent, config);
  let rawSize: ReturnType<typeof measureToolOutput> | undefined;
  let recovery: ToolOutputRecovery = {};
  try {
    if (producerResult) {
      // A producer that bounds its own render declares null, so its raw size
      // is unknown. Anything undeclared is an ordinary producer whose body is
      // complete, and `processed` already measured it.
      //
      // 日本語
      // 出力の整形時に自ら上限をかける生成元は null を宣言するので、元のサイズは不明です。宣言がなければ通常の生成元で、本文は完全であり processed がすでに測定しています。
      rawSize =
        producerResult.rawOutputSize === null
          ? undefined
          : (producerResult.rawOutputSize ?? processed);
      recovery = {
        text: producerResult.recoveryText,
        persistedOutputFiles: producerResult.persistedOutputFiles,
      };
    }
  } catch {
    // Optional observation metadata must not change a tool's outcome.
    //
    // 日本語
    // 任意の観測用メタデータがツールの結果を変えてはいけません。
  }
  return attachToolOutputRecovery(
    attachToolOutputProvenance(
      convertToFunctionResponseParts(toolName, callId, llmContent),
      {
        callId,
        toolName,
        promptId: '',
        toolType: toolName.startsWith('mcp__') ? 'mcp' : 'native',
        rawSize,
        truncated:
          producerResult?.truncatedByProducer === true
            ? true
            : rawSize === undefined
              ? undefined
              : rawSize.chars > processed.chars,
      },
    ),
    recovery,
  );
}

function convertToFunctionResponseParts(
  toolName: string,
  callId: string,
  llmContent: PartListUnion,
): Part[] {
  const contentToProcess =
    Array.isArray(llmContent) && llmContent.length === 1
      ? llmContent[0]
      : llmContent;

  if (typeof contentToProcess === 'string') {
    return [createFunctionResponsePart(callId, toolName, contentToProcess)];
  }

  if (Array.isArray(contentToProcess)) {
    // Extract text and media from all parts so that EVERYTHING is inside
    // the FunctionResponse.
    //
    // 日本語
    // テキストとメディアをすべての要素から取り出し、全体を FunctionResponse 内に収めます。
    const textParts: string[] = [];
    const mediaParts: FunctionResponsePart[] = [];

    for (const part of toParts(contentToProcess)) {
      if (part.text !== undefined) {
        textParts.push(part.text);
      } else if (part.inlineData) {
        mediaParts.push({ inlineData: part.inlineData });
      } else if (part.fileData) {
        mediaParts.push({ fileData: part.fileData });
      }
      // Other exotic part types (e.g. functionCall) are intentionally
      // dropped here – they should not appear inside tool results.
      //
      // 日本語
      // functionCall などの特殊な要素はツール結果に含まれる想定がないため、ここで除きます。
    }

    const output =
      textParts.length > 0 ? textParts.join('\n') : TOOL_SUCCEEDED_OUTPUT;
    return [createFunctionResponsePart(callId, toolName, output, mediaParts)];
  }

  // After this point, contentToProcess is a single Part object.
  //
  // 日本語
  // ここからは contentToProcess が一つの Part オブジェクトになります。
  if (contentToProcess.functionResponse) {
    if (contentToProcess.functionResponse.response?.['content']) {
      const stringifiedOutput =
        getResponseTextFromParts(
          contentToProcess.functionResponse.response['content'] as Part[],
        ) || '';
      return [createFunctionResponsePart(callId, toolName, stringifiedOutput)];
    }
    // It's a functionResponse that we should pass through as is.
    //
    // 日本語
    // functionResponse なので、そのまま渡します。
    return [contentToProcess];
  }

  if (contentToProcess.inlineData || contentToProcess.fileData) {
    const mediaParts: FunctionResponsePart[] = [];
    if (contentToProcess.inlineData) {
      mediaParts.push({ inlineData: contentToProcess.inlineData });
    }
    if (contentToProcess.fileData) {
      mediaParts.push({ fileData: contentToProcess.fileData });
    }

    const functionResponse = createFunctionResponsePart(
      callId,
      toolName,
      '',
      mediaParts,
    );
    return [functionResponse];
  }

  if (contentToProcess.text !== undefined) {
    return [
      createFunctionResponsePart(callId, toolName, contentToProcess.text),
    ];
  }

  // Default case for other kinds of parts.
  //
  // 日本語
  // ほかの種類の要素に対する既定の処理です。
  return [createFunctionResponsePart(callId, toolName, TOOL_SUCCEEDED_OUTPUT)];
}

export function convertToFunctionErrorResponse(
  toolName: string,
  callId: string,
  llmContent: PartListUnion,
  fallbackError: string,
  config?: Pick<Config, 'getChatCompression'>,
): Part[] {
  // No producerResult: the body those parts are built from is replaced by
  // `error` below, so a size measured on it would describe a body that was
  // never submitted (#13652 R4-1). The error path reports an unknown raw size,
  // matching observeProducerOutput's settled-error path.
  //
  // 日本語
  // producerResult がありません。後続の error で本文を置き換えるため、元の本文を測っても実際に送ったデータのサイズにはなりません（#13652 R4-1）。ここでは元のサイズを不明として報告します。observeProducerOutput の、エラーで確定した場合と同じです。
  return convertToFunctionResponse(
    toolName,
    callId,
    llmContent,
    undefined,
    config,
  ).map((part) => {
    const functionResponse = part.functionResponse;
    if (!functionResponse) return part;

    const response = functionResponse.response ?? {};
    const existingError = response['error'];
    const output = response['output'];
    const error =
      typeof existingError === 'string' && existingError.trim()
        ? existingError
        : typeof output === 'string' &&
            output.trim() &&
            output !== TOOL_SUCCEEDED_OUTPUT
          ? output
          : fallbackError;
    const { output: _output, ...responseWithoutOutput } = response;

    return {
      ...part,
      functionResponse: {
        ...functionResponse,
        response: { ...responseWithoutOutput, error },
      },
    };
  });
}

function toParts(input: PartListUnion): Part[] {
  const parts: Part[] = [];
  for (const part of Array.isArray(input) ? input : [input]) {
    if (typeof part === 'string') {
      parts.push({ text: part });
    } else if (part) {
      parts.push(part);
    }
  }
  return parts;
}

const VALIDATION_RETRY_LOOP_THRESHOLD = 3;

type SchedulerToolCallRequestInfo = ToolCallRequestInfo & {
  modelFacingName?: string;
  modelFacingArgs?: Record<string, unknown>;
  bridgeResolutionError?: {
    error: Error;
    type: ToolErrorType;
  };
};

function getModelFacingToolName(request: ToolCallRequestInfo): string {
  return (
    (request as SchedulerToolCallRequestInfo).modelFacingName ?? request.name
  );
}

// NOTE: the `⚠` in this and the other RETRY LOOP directives below is part of
// an LLM-facing prompt directive (injected into the model prompt, not rendered
// in the TUI). The width-1 glyph rationale used elsewhere in this change does
// not apply here — these are not terminal strings to "fix" for column width.
//
// 日本語
// ここおよび後続の RETRY LOOP の指示にある ⚠ は、TUI に表示する文字ではなくモデルのプロンプトに挿入する指示の一部です。変更箇所のほかの部分で表示幅 1 の文字を使う理由は、端末に表示しないこれらの文字列には当てはまりません。
/** Directive injected when a tool call repeatedly fails validation. （ツール呼び出しが繰り返し検証に失敗した場合に挿入する指示です。） */
const RETRY_LOOP_STOP_DIRECTIVE =
  '\n\n⚠ RETRY LOOP DETECTED: This tool call has failed validation multiple times with the same error. ' +
  'STOP retrying the same approach. Re-examine the tool schema and parameter requirements, then try a ' +
  'fundamentally different approach. If you cannot resolve the validation error, explain the issue to the user ' +
  'instead of retrying.';

/** Directive injected when a truncated file-modifying call repeats. （ファイルを変更する呼び出しの打ち切りが繰り返された場合に挿入する指示です。） */
export const TRUNCATION_RETRY_LOOP_DIRECTIVE =
  '\n\n⚠ RETRY LOOP DETECTED: The same truncated file write has been rejected multiple times. ' +
  'STOP resending the same large content. Either split it into smaller write_file + incremental edit calls, ' +
  'or explain to the user that the content is too large to write safely in one call.';

/** Directive injected when an incomplete-args file-modifying call repeats. （ファイルを変更する呼び出しで不完全な引数が繰り返された場合に挿入する指示です。） */
export const INCOMPLETE_ARGS_RETRY_LOOP_DIRECTIVE =
  '\n\n⚠ RETRY LOOP DETECTED: The same incomplete file write has been rejected multiple times. ' +
  'STOP resending the entire content in a single call. Write a skeleton first and fill in the rest with ' +
  'incremental edit calls, or explain to the user why the content cannot be written safely.';

const createErrorResponse = (
  request: ToolCallRequestInfo,
  error: Error,
  errorType: ToolErrorType,
  executionStatus: ToolExecutionStatus,
  artifacts?: ToolArtifact[],
  resultDisplay?: ToolResultDisplay,
): CoreToolCallResponseInfo => {
  const errorMessage =
    getModelFacingToolName(request) === ToolNames.TOOL_CALL &&
    executionStatus === 'not_started' &&
    !error.message.startsWith(DEFERRED_TOOL_CALL_REFUSAL_PREFIX)
      ? `${DEFERRED_TOOL_CALL_REFUSAL_PREFIX}${error.message}`
      : error.message;
  return {
    callId: request.callId,
    error,
    responseParts: [
      {
        functionResponse: {
          id: request.callId,
          name: getModelFacingToolName(request),
          response: { error: errorMessage },
        },
      },
    ],
    resultDisplay: resultDisplay ?? error.message,
    errorType,
    executionStatus,
    contentLength: errorMessage.length,
    ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
  };
};

export const createCancelledResponse = (
  request: ToolCallRequestInfo,
  reason: string,
  executionStatus: ToolExecutionStatus,
  artifacts?: ToolArtifact[],
  // Disk references and bridge notices survive cancellation: dropping the
  // model-visible output must not orphan files already persisted to disk.
  //
  // 日本語
  // キャンセルしてもディスク上のファイルへの参照と取り次ぎの通知を保持します。モデルに見せる出力を除くとき、すでに保存したファイルへの参照を失わないようにします。
  persistedOutputFiles?: string[],
  visionBridgeNotice?: string,
  // A producer that reported its own interrupted work by returning (the shell
  // tool on user cancel) already described what ran before the kill. Keep that
  // text: the cancellation notice says the call never finished, the detail says
  // how far it got.
  //
  // 日本語
  // ユーザーがキャンセルしたときのシェルツールなど、自身が中断前に行った作業を戻り値で報告する生成元もあります。そのテキストは保持します。キャンセル通知は呼び出しが終わらなかったことを示し、詳細はどこまで進んだかを示します。
  detail?: string,
): CoreToolCallResponseInfo => {
  const cancellationPrefix =
    getModelFacingToolName(request) === ToolNames.TOOL_CALL &&
    executionStatus === 'not_started'
      ? DEFERRED_TOOL_CALL_CANCELLATION_PREFIX
      : '';
  const errorDetail = detail?.trim() ? `\n\n${detail}` : '';
  const errorMessage = `${cancellationPrefix}[Operation Cancelled] Reason: ${reason}${errorDetail}`;
  return {
    callId: request.callId,
    responseParts: [
      {
        functionResponse: {
          id: request.callId,
          name: getModelFacingToolName(request),
          response: { error: errorMessage },
        },
      },
    ],
    resultDisplay: undefined,
    error: undefined,
    errorType: undefined,
    executionStatus,
    contentLength: errorMessage.length,
    ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
    ...(persistedOutputFiles !== undefined ? { persistedOutputFiles } : {}),
    ...(visionBridgeNotice !== undefined ? { visionBridgeNotice } : {}),
  };
};

function isToolCallResponseInfo(value: unknown): value is ToolCallResponseInfo {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<ToolCallResponseInfo>;
  return (
    typeof candidate.callId === 'string' &&
    Array.isArray(candidate.responseParts)
  );
}

function serializeToolResponse(
  response: ToolCallResponseInfo,
): Record<string, unknown> {
  // Keep this payload aligned with the persisted ToolCallResponseInfo fields
  // hook authors need for batch-level auditing.
  //
  // 日本語
  // 一括処理を監査するフックが必要とする、永続化した ToolCallResponseInfo のフィールドとデータの形をそろえます。
  return {
    response_parts: response.responseParts.map(summarizeBatchResponsePart),
    result_display: response.resultDisplay,
    error: response.error?.message,
    error_type: response.errorType,
    execution_status: response.executionStatus,
    content_length: response.contentLength,
    ...(response.visionBridgeNotice !== undefined
      ? { vision_bridge_notice: response.visionBridgeNotice }
      : {}),
  };
}

function summarizeBatchResponsePart(part: Part): Part {
  const summarized = part.inlineData
    ? {
        ...part,
        inlineData: {
          mimeType: part.inlineData.mimeType,
          data: '<binary omitted>',
        },
      }
    : part;

  if (!summarized.functionResponse?.parts) {
    return summarized;
  }

  return {
    ...summarized,
    functionResponse: {
      ...summarized.functionResponse,
      parts: summarized.functionResponse.parts.map(summarizeBatchResponsePart),
    },
  };
}

function toPostToolBatchToolCall(
  call: CompletedToolCall,
): PostToolBatchToolCall {
  return {
    tool_name: call.request.name,
    tool_input: call.request.args,
    tool_use_id: call.request.callId,
    tool_call_id: call.request.callId,
    // Note: tool_use_id here is also populated from call.request.callId, so
    // tool_call_id duplicates the same value under a different name. The
    // semantics of tool_use_id are inconsistent across hook events (synthetic
    // in Pre/Post/Failure, API ID in PostToolBatch).
    //
    // 日本語
    // ここでは tool_use_id も call.request.callId から設定するため、tool_call_id は同じ値を別名で保持します。tool_use_id の意味はフックによって異なります。Pre、Post、Failure では合成 ID、PostToolBatch では API の ID です。
    status: call.status,
    tool_response: serializeToolResponse(call.response),
  };
}

function appendContextToResponsePart(
  part: Part,
  additionalContext: string,
): Part {
  if (!part.functionResponse) {
    debugLogger.warn(
      'appendContextToResponsePart: no functionResponse on part, additionalContext dropped',
    );
    return part;
  }
  return appendTextToFunctionResponse(part, additionalContext);
}

function appendContextToToolResponse(
  response: ToolCallResponseInfo,
  additionalContext: string | undefined,
): ToolCallResponseInfo {
  if (!additionalContext || response.responseParts.length === 0) {
    return response;
  }

  const responseParts = [...response.responseParts];
  const lastIndex = responseParts.length - 1;
  const appendedPart = appendContextToResponsePart(
    responseParts[lastIndex],
    additionalContext,
  );
  if (appendedPart === responseParts[lastIndex]) {
    return response;
  }
  responseParts[lastIndex] = appendedPart;

  return {
    ...response,
    responseParts,
    contentLength:
      response.contentLength !== undefined
        ? response.contentLength + additionalContext.length + 2
        : undefined,
  };
}

function withPostToolBatchAdditionalContext(
  completedCalls: CompletedToolCall[],
  additionalContext: string | undefined,
): CompletedToolCall[] {
  if (!additionalContext || completedCalls.length === 0) {
    return completedCalls;
  }

  const calls = [...completedCalls];
  const lastIndex = calls.length - 1;
  calls[lastIndex] = {
    ...calls[lastIndex],
    response: appendContextToToolResponse(
      calls[lastIndex].response,
      additionalContext,
    ),
  } as CompletedToolCall;
  return calls;
}

function withPostToolBatchArtifacts(
  completedCalls: CompletedToolCall[],
  artifacts: ToolArtifact[] | undefined,
): CompletedToolCall[] {
  if (!artifacts || artifacts.length === 0 || completedCalls.length === 0) {
    return completedCalls;
  }

  const calls = [...completedCalls];
  const lastIndex = calls.length - 1;
  const lastCall = calls[lastIndex];
  if (!lastCall) {
    return completedCalls;
  }

  // PostToolBatch hook output is batch-level and carries no per-call target.
  // Attach it to the last completed call so the bridge receives it once.
  //
  // 日本語
  // PostToolBatch の出力は一括処理全体に対するもので、個別の呼び出しを宛先にしません。最後に完了した呼び出しへ付け、取り次ぎへ一度だけ届くようにします。
  const existingArtifacts = lastCall.response.artifacts ?? [];
  calls[lastIndex] = {
    ...lastCall,
    response: {
      ...lastCall.response,
      artifacts: [...existingArtifacts, ...artifacts],
    },
  };
  return calls;
}

/**
 * Appends each call's hook context to its functionResponse. The text is
 * joined with a blank line and carries no marker, so every consumer of
 * responseParts — including display and transcript projections — sees it as
 * part of the tool output, as with PostToolUse/PostToolBatch context.
 *
 * 日本語
 * 各呼び出しのフックのコンテキストを functionResponse に追記します。空行でつなぎ、専用の印は付けません。表示や会話記録への変換も含め、responseParts を読む全ての処理が、PostToolUse や PostToolBatch のコンテキストと同様にツール出力の一部として扱います。
 */
function appendHookContexts(
  completedCalls: CompletedToolCall[],
  contexts: ReadonlyMap<string, string>,
): CompletedToolCall[] {
  if (contexts.size === 0) return completedCalls;
  return completedCalls.map((call) => {
    const callId = call.request.callId;
    const responseParts = appendToolHookContextToParts(
      call.response.responseParts,
      callId,
      contexts.get(callId),
    );
    if (responseParts === call.response.responseParts) return call;
    return {
      ...call,
      response: {
        ...call.response,
        responseParts,
        contentLength:
          call.response.contentLength !== undefined
            ? call.response.contentLength +
              toolResponseTextLength(responseParts) -
              toolResponseTextLength(call.response.responseParts)
            : undefined,
      },
    } as CompletedToolCall;
  });
}

function withPostToolBatchStop(
  completedCalls: CompletedToolCall[],
  stopReason: string,
): CompletedToolCall[] {
  if (completedCalls.length === 0) {
    return completedCalls;
  }

  const calls = [...completedCalls];
  const lastCall = calls[calls.length - 1];
  const executionStatus = lastCall.response.executionStatus;
  // A batch stop must not invent an outcome the tool never produced:
  // when the replaced response had no executionStatus, omit it here too.
  //
  // 日本語
  // 一括処理の停止時に、ツールが返していない結果を作らないようにします。置き換え前の応答に executionStatus がなければ、ここでも省略します。
  const { executionStatus: _es, ...baseResponse } = createErrorResponse(
    lastCall.request,
    new Error(stopReason),
    ToolErrorType.EXECUTION_DENIED,
    executionStatus ?? 'not_started',
  );
  const response: ToolCallResponseInfo =
    executionStatus !== undefined
      ? { ...baseResponse, executionStatus }
      : baseResponse;
  calls[calls.length - 1] = {
    status: 'error',
    request: lastCall.request,
    tool: lastCall.tool,
    response,
    startTime: lastCall.startTime,
    durationMs: lastCall.durationMs,
    outcome: undefined,
  } as ErroredToolCall;
  return calls;
}

interface CoreToolSchedulerOptions {
  onManagedRuntimeOutcomeUnknown?: (
    error: ManagedRuntimeOutcomeUnknownError,
    callId: string,
  ) => void;
  onManagedRuntimeBatchFailed?: (
    error: ManagedRuntimeOutcomeUnknownError,
  ) => void;
  onToolExecutionStarted?: (callId: string, startedAt: number) => void;
  onToolExecutionSettled?: (
    callId: string,
    status: ToolExecutionStatus,
    durationMs: number,
  ) => void;
  onManagedToolExecutionSettled?: (callId: string) => void;
  config: Config;
  outputUpdateHandler?: OutputUpdateHandler;
  onAllToolCallsComplete?: AllToolCallsCompleteHandler;
  onToolCallsUpdate?: ToolCallsUpdateHandler;
  getPreferredEditor: () => EditorType | undefined;
  onEditorClose: () => void;
  /**
   * Optional recording service for direct scheduler consumers.
   * Aggregating runtimes record at their outer boundary instead.
   *
   * 日本語
   * スケジューラーを直接使う呼び出し元向けの、任意の記録サービスです。結果を集約するランタイムは自身の外側の境界で記録します。
   */
  chatRecordingService?: ChatRecordingService;
  onToolResultFullTurnModel?: (model: string) => boolean;
  /**
   * Runs serially, in request order, before each scheduled call is launched,
   * so an owner can count or stop launches exactly. A concurrent batch asks
   * for every call that fits in flight before launching any of them. Calls
   * an `exec` script makes are not asked. Returning false cancels the call
   * as `not_started`.
   *
   * 日本語
   * スケジュール済みの呼び出しを起動する前に、要求の順で一件ずつ実行します。所有元は起動数を正確に数えたり、起動を止めたりできます。一括処理で並行に起動するときは、実行枠に収まる全呼び出しについて、どれも起動する前に確認します。exec のスクリプトによる呼び出しは対象外です。false を返した場合は not_started としてキャンセルします。
   */
  beforeToolLaunch?: (call: ScheduledToolCall) => boolean | Promise<boolean>;
  /** Whether the owning agent loop has already settled. （この処理を所有するエージェントのループの結果がすでに確定したかどうかです。） */
  isFinished?: () => boolean;
  /** Keep cancelled Code Mode batches open for the owning loop's deadline. （コードモードの一括処理をキャンセルした場合も、所有元のループの期限まで処理を閉じずに待ちます。） */
  waitForNestedToolSettlement?: boolean;
  /** Lets an outer owner suppress a scheduler result it already emitted. （外側の所有元がすでに送ったスケジューラーの結果を、改めて送らないよう指定できます。） */
  shouldObserveProducer?: (callId: string) => boolean;
  /**
   * Whether the model this scheduler serves was DECLARED the Skill tool.
   *
   * The skill-activation reminder must not announce a skill to a model that
   * cannot invoke one, and the registry cannot answer that: `SKILL` stays
   * registered while a `tools.eager` allowlist defers its schema, and a
   * subagent running an explicit `tools` list may never have it declared —
   * nor is being declared sufficient, since a fork can keep a declaration it
   * is forbidden to execute. An owner that filters either passes its own
   * predicate here.
   *
   * It is NOT the predicate behind the startup `<available_skills>` snapshot,
   * and the two are independent rather than ordered. The snapshot is decided
   * before any declarations exist, so it answers from configuration; this
   * answers from the declarations that were sent. Either can say yes where
   * the other says no: a string list carrying an inline `skill` declaration
   * is declared here but invisible to the snapshot, and a `skill` the
   * permission layer kept unregistered is the reverse. Do not reason from one
   * to the other.
   *
   * Omitted, the scheduler falls back to the registry, which is correct for
   * an owner that declares whatever it registers.
   *
   * 日本語
   * このスケジューラーが使うモデルに Skill を宣言したかどうかです。
   * モデルが呼び出せないスキルを通知しないようにします。tools.eager がスキーマの公開を遅らせても Skill はレジストリに残り、明示的な tools のリストで動くサブエージェントには宣言しないことがあります。分岐では宣言されていても実行が禁止される場合があります。どちらかを制限する所有元はここへ独自の判定を渡します。
   * 起動時の <available_skills> の一覧とは独立します。起動時は宣言がまだないので設定から判定し、ここでは実際に送った宣言を確認します。インラインの Skill 宣言があるときや、権限の条件で Skill を登録しなかったときなどに結果が異なります。一方の結果から他方を推測できません。
   * この判定を省略した場合はレジストリを参照します。登録したツールをすべて宣言する所有元では正しい動作です。
   */
  hasSkillTool?: () => boolean;
  /**
   * Whether the resolved TARGET of a tool_call bridge request may execute.
   *
   * The outer owner's execution allowlist gates the model-emitted name, but
   * for bridge requests that name is always `tool_call` — the allowlist must
   * be re-checked against the resolved target, or a fork whose declarations
   * include `tool_call` could reach any registered deferred tool through the
   * bridge regardless of its allowlist. Return false to reject the target
   * with an execution-denied error. Omitted, targets are unrestricted here
   * (owners without an execution allowlist).
   *
   * 日本語
   * tool_call の取り次ぎで解決した対象ツールを実行できるか判定します。
   * 実行の許可リストは、外側で呼び出し名に適用するだけでなく、解決後の対象ツールにも適用します。false を返すと対象の実行を拒否します。実行の許可リストを持たず、この判定を省略した所有元には、ここで追加の制限を適用しません。
   */
  isToolExecutionAllowed?: (toolName: string) => boolean;
  modToolCheck?: ModToolCheck;
  /**
   * The owner's own refusal of a call, checked with the input the PreToolUse
   * hook and the media-policy gate left, before the call is built. A message
   * fails the call as execution-denied.
   *
   * 日本語
   * 所有元自身が呼び出しを拒否するための判定です。PreToolUse フックとメディアポリシーの処理後の入力を、呼び出しを組み立てる前に確認します。メッセージを返すと、実行を拒否したエラーになります。
   */
  refuseToolCall?: (request: ToolCallRequestInfo) => string | undefined;
  /** Whether a resolved tool instance is trusted by the host without permission checks. （解決済みのツールインスタンスを、権限の検査を行わずホストが信頼できるかどうかです。） */
  isTrustedTool?: (tool: AnyDeclarativeTool) => boolean;
  /**
   * Refuses any call that reaches interactive approval with this message
   * (`__name__` is replaced with the request's tool name) instead of entering
   * `awaiting_approval`.
   *
   * 日本語
   * 対話の承認が必要になった場合は、awaiting_approval に進まず、このメッセージで拒否します。__name__ は要求のツール名に置き換えます。
   */
  readOnlyRefusalMessage?: string;
  /** The terminal sequence a permission prompt's Notification hook returned. （権限の確認を開始する際に実行した Notification フックが返した端末用のシーケンスです。） */
  onPermissionPromptTerminalSequence?: (terminalSequence: string) => void;
}

// ─── Tool Concurrency Helpers ────────────────────────────────
//
// 日本語
// ツールの並行実行の補助

/**
 * A batch of items grouped by concurrency safety: `concurrent` batches may run
 * their `calls` in parallel; non-concurrent batches run one at a time.
 *
 * 日本語
 * 並行に実行できるかどうかでまとめた一括処理です。concurrent なら calls を並行に実行し、そうでなければ一件ずつ実行します。
 */
export interface ConcurrencyBatch<T> {
  concurrent: boolean;
  calls: T[];
}

type ToolBatch = ConcurrencyBatch<ScheduledToolCall>;

/**
 * State for the per-batch signal.abort listener registered in
 * `_schedule`. Shared by every callId in the batch so finalize hooks
 * can remove the listener once the last live entry drains, regardless
 * of whether finalization happens synchronously inside `_schedule`,
 * later via `handleConfirmationResponse`, or via `executeSingleToolCall`.
 *
 * 日本語
 * _schedule が登録する、一括処理ごとの signal.abort リスナーの状態です。同じ一括処理のすべての callId が共有します。最後の項目が終了したときに解除します。_schedule 内で同期的に終わる場合も、後から handleConfirmationResponse や executeSingleToolCall で終わる場合も同じです。
 */
interface BatchAbortState {
  signal: AbortSignal;
  onAbort: () => void;
  callIds: Set<string>;
  /**
   * Set while `_schedule` still adds calls to the batch: a call ending then
   * must not drop the listener its later siblings rely on.
   *
   * 日本語
   * _schedule が一括処理に呼び出しを追加している間は true です。その間に一件が終わっても、後から追加する呼び出しが使うリスナーは残します。
   */
  preparing: boolean;
}

/**
 * Returns true if a tool call can safely execute concurrently with other
 * safe tools (no side effects, no shared mutable state). Code Mode Bash
 * calls use a separate source-aware rule because the model explicitly
 * batches independent calls. Shared by the interactive scheduler's batch
 * partitioning and the headless runner (`runNonInteractive`) so both
 * runtimes parallelize exactly the same set of tools.
 *
 * `kind` is the resolved tool's {@link Kind}; pass `undefined` when the tool
 * cannot be resolved from the registry, which is treated as unsafe (the call
 * runs sequentially).
 *
 * 日本語
 * 安全なほかのツールと並行に実行できる呼び出しなら true を返します。副作用や共有する可変状態を持たないことが条件です。コードモードの Bash は、モデルが独立した呼び出しを明示的にまとめるため、呼び出し元を区別する別の規則を使います。対話のスケジューラーでの一括処理の分割と、ヘッドレスの runNonInteractive がこの処理を共有し、どちらも同じツールを並行に実行します。
 * kind には解決済みのツールの Kind を渡します。レジストリで解決できない場合は undefined を渡し、安全性が確認できないので順に実行します。
 */
export function isToolCallConcurrencySafe(
  name: string,
  kind: Kind | undefined,
  args: unknown,
  source?: ToolCallRequestInfo['source'],
): boolean {
  const canonicalName = canonicalToolName(name);
  // Skills register hooks and change session permissions.
  //
  // 日本語
  // スキルはフックを登録し、セッションの権限を変更します。
  if (canonicalName === ToolNames.SKILL) return false;
  // Agent tools spawn independent sub-agents with no shared state.
  //
  // 日本語
  // Agent ツールは状態を共有しない、独立したサブエージェントを起動します。
  if (canonicalName === ToolNames.AGENT) return true;
  // Code Mode lets the model batch independent shell calls explicitly.
  //
  // 日本語
  // コードモードでは、モデルが独立したシェル呼び出しを明示的にまとめられます。
  if (
    source === 'code_mode' &&
    canonicalName === ToolNames.SHELL &&
    kind === Kind.Execute
  ) {
    return true;
  }
  // Shell commands: check if the command is read-only (e.g., git log, cat).
  // Uses the synchronous regex+shell-quote checker (not the async AST-based
  // one) because partitioning runs synchronously. It is deliberately more
  // conservative than the AST version used for permission decisions.
  //
  // 日本語
  // git log や cat など、シェルコマンドが読み取り専用か確認します。一括処理の分割は同期的に行うため、正規表現とシェルの引用符を使う同期判定を用います。権限の判断に使う非同期の AST 版より安全側に判定します。
  if (kind === Kind.Execute) {
    const command = (args as { command?: string } | undefined)?.command;
    if (typeof command !== 'string') return false;
    try {
      return isShellCommandReadOnly(command);
    } catch {
      return false; // fail-closed（判定できなければ拒否します。）
    }
  }
  if (kind === undefined) return false;
  return CONCURRENCY_SAFE_KINDS.has(kind);
}

/**
 * Show a PreToolUse 'ask' reason, as literal text, in the confirmation. An
 * edit cannot be modified there or in the IDE diff: the hook reviewed the
 * content it was asked about.
 *
 * 日本語
 * PreToolUse の ask の理由を、確認画面のプレーンテキストとして表示します。フックが確認した内容を使うため、確認画面や IDE の差分では編集内容を変更できません。
 */
function withPreToolUseAskReason(
  details: ToolCallConfirmationDetails,
  reason: string,
): ToolCallConfirmationDetails {
  switch (details.type) {
    case 'edit':
      return {
        ...details,
        hideModify: true,
        skipIdeDiff: true,
        warnings: [reason, ...(details.warnings ?? [])],
      };
    case 'exec':
      return { ...details, warnings: [reason, ...(details.warnings ?? [])] };
    case 'info':
      return {
        ...details,
        prompt: `${reason}\n\n${details.prompt}`,
        renderPromptAsPlainText: true,
      };
    case 'mcp':
      // MCP details have no body that can carry the reason, so the ask falls
      // back to a literal-text info confirmation, as the pre-merge bounce did.
      // The `info` shape has no server field and its `title` is not rendered in
      // the TUI, so the destination is named in the body: the hook's reason
      // alone need not identify which server receives the write.
      //
      // 日本語
      // MCP の詳細表示には理由を載せる本文がないため、従来の取り次ぎと同じように、プレーンテキストの情報確認に切り替えます。
      // info の構造にはサーバーのフィールドがなく、TUI は title を表示しません。フックが返す理由だけでは書き込み先が分からないため、本文にサーバー名を含めます。
      return {
        type: 'info',
        title: `Hook requested confirmation to run ${details.toolName}`,
        prompt: `${reason}\n\nMCP Server: ${details.serverName}\nTool: ${details.toolName}`,
        renderPromptAsPlainText: true,
        hideAlwaysAllow: true,
        onConfirm: details.onConfirm,
      };
    default:
      return details;
  }
}

/**
 * Returns true if a scheduled tool call can safely execute concurrently
 * with other safe tools (no side effects, no shared mutable state). A call
 * whose input a hook replaced is judged by that input alone: the Code Mode
 * exemption assumes the model's own commands.
 *
 * 日本語
 * スケジュール済みのツール呼び出しが、安全なほかのツールと並行できるなら true を返します。副作用や共有する可変状態がないことが条件です。フックが入力を置き換えた呼び出しは、その入力から判定します。コードモードの例外はモデル自身が作ったコマンドを前提とするためです。
 */
function isConcurrencySafe(
  call: ScheduledToolCall,
  hookReplacedInput: boolean,
): boolean {
  return isToolCallConcurrencySafe(
    call.request.name,
    call.tool.kind,
    call.request.args,
    hookReplacedInput ? undefined : call.request.source,
  );
}

/**
 * Partition items into consecutive batches by concurrency safety: consecutive
 * safe items are merged into a single parallel batch, and each unsafe item
 * forms its own sequential batch. Order is preserved.
 *
 * Shared by the interactive scheduler ({@link partitionToolCalls}) and the
 * headless runner (`partitionHeadlessToolCalls` in nonInteractiveCli) via the
 * {@link isToolCallConcurrencySafe} predicate, so the two runtimes partition
 * using one algorithm and can't silently diverge.
 *
 * Example: [Read, Read, Edit, Read] → [[Read,Read](parallel), [Edit](seq), [Read](seq)]
 *
 * 日本語
 * 元の順序を維持し、並行実行の可否が同じ連続した項目を一括処理へ分けます。安全な項目が続く場合は一つの並行処理にまとめ、並行できない項目はそれぞれ個別に実行します。
 * 対話用の partitionToolCalls と、nonInteractiveCli の partitionHeadlessToolCalls が isToolCallConcurrencySafe を共有するため、二つのランタイムで分割の方法がずれません。
 * たとえば [Read, Read, Edit, Read] は、最初の二つの Read を並行に実行し、Edit と最後の Read は順に実行します。
 */
export function partitionByConcurrencySafety<T>(
  items: T[],
  isSafe: (item: T) => boolean,
): Array<ConcurrencyBatch<T>> {
  return items.reduce<Array<ConcurrencyBatch<T>>>((batches, item) => {
    const safe = isSafe(item);
    const lastBatch = batches[batches.length - 1];
    if (safe && lastBatch?.concurrent) {
      lastBatch.calls.push(item);
    } else {
      batches.push({ concurrent: safe, calls: [item] });
    }
    return batches;
  }, []);
}

function partitionToolCalls(
  calls: ScheduledToolCall[],
  hookReplacedInputCallIds: ReadonlySet<string>,
): ToolBatch[] {
  return partitionByConcurrencySafety(calls, (call) =>
    isConcurrencySafe(call, hookReplacedInputCallIds.has(call.request.callId)),
  );
}

function getToolConcurrencyLimit(): number {
  return parsePositiveIntegerEnv(
    process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'],
    10,
  );
}

function producerInputDropsStructuredContent(
  input: PartListUnion | null | undefined,
): boolean {
  if (input === null || input === undefined || typeof input === 'string') {
    return false;
  }

  const contentToProcess =
    Array.isArray(input) && input.length === 1 ? input[0] : input;
  if (typeof contentToProcess === 'string') return false;

  const hasOnlyKeys = (part: Part, ...keys: string[]) =>
    Object.entries(part).every(
      ([key, value]) => value === undefined || keys.includes(key),
    );
  if (Array.isArray(contentToProcess)) {
    return contentToProcess.some((part) => {
      if (typeof part === 'string') return false;
      if (part.text !== undefined) return !hasOnlyKeys(part, 'text');
      if (part.inlineData !== undefined) {
        return !hasOnlyKeys(part, 'inlineData');
      }
      if (part.fileData !== undefined) return !hasOnlyKeys(part, 'fileData');
      return true;
    });
  }

  if (contentToProcess.functionResponse !== undefined) {
    return Boolean(contentToProcess.functionResponse.response?.['content']);
  }
  if (
    contentToProcess.inlineData !== undefined ||
    contentToProcess.fileData !== undefined
  ) {
    return !hasOnlyKeys(contentToProcess, 'inlineData', 'fileData');
  }
  if (contentToProcess.text !== undefined) {
    return !hasOnlyKeys(contentToProcess, 'text');
  }
  return true;
}

function producerContentEqual(
  toolName: string,
  callId: string,
  input: PartListUnion | null | undefined,
  output: PartListUnion,
): boolean {
  if (producerInputDropsStructuredContent(input)) return false;
  return isDeepStrictEqual(
    convertToFunctionResponseParts(toolName, callId, input ?? ''),
    Array.isArray(output)
      ? output.map((part) =>
          typeof part === 'string'
            ? part
            : Object.fromEntries(Object.entries(part)),
        )
      : output,
  );
}

export class CoreToolScheduler {
  private readonly schedulerOptions: CoreToolSchedulerOptions;
  private get toolRegistry() {
    return this.config.getToolRegistry();
  }
  private toolCalls: ToolCall[] = [];
  private outputUpdateHandler?: OutputUpdateHandler;
  private onAllToolCallsComplete?: AllToolCallsCompleteHandler;
  private readonly invocationReleases = new Map<string, Promise<void>>();
  private onToolCallsUpdate?: ToolCallsUpdateHandler;
  private getPreferredEditor: () => EditorType | undefined;
  private config: Config;
  private onEditorClose: () => void;
  private chatRecordingService?: ChatRecordingService;
  private readonly launchRefusedCallIds = new Set<string>();
  private onToolResultFullTurnModel?: (model: string) => boolean;
  private shouldObserveProducer: (callId: string) => boolean;
  private hasSkillToolOverride?: () => boolean;
  private isToolExecutionAllowed?: (toolName: string) => boolean;
  private isFinalizingToolCalls = false;
  private postToolBatchEnabledForBatch = false;
  private postToolBatchSpanCallId: string | undefined;
  private postToolBatchConfigWarned = false;
  private isScheduling = false;
  private validationRetryCounts = new Map<string, number>();
  private autoModeFallbackCallIds = new Set<string>();
  // Tool span lifecycle now spans validating → awaiting_approval → executing
  // → terminal, so we hold the span across method boundaries by callId.
  // Decoupling from ToolCall identity is intentional — setStatusInternal
  // rebuilds the ToolCall on every status change, so a field on the
  // discriminated union would require threading on every transition.
  //
  // 日本語
  // ツールのトレース区間は validating、awaiting_approval、executing、終了状態まで続くため、メソッドをまたいで callId ごとに保持します。
  // ToolCall 自体とは結び付けません。setStatusInternal は状態が変わるたびに ToolCall を組み立て直すので、判別可能な共用体のフィールドに持たせると、すべての状態遷移で値を渡し直す必要があります。
  private toolSpans = new Map<string, Span>();
  // blocked_on_user span — child of the corresponding tool span — covers the
  // awaiting_approval phase. ModifyWithEditor stays inside one span until
  // the user makes a final decision (#3731 Phase 2).
  //
  // Map drain on signal.abort: see drainSpansForBatch — without it,
  // entries leaked across awaiting-approval-then-abort would persist for
  // the scheduler's lifetime (the 30-min TTL ends the underlying spans
  // but cannot reach these scheduler-local Maps; #4321 review).
  //
  // 日本語
  // 対応するツールのトレース区間の子である blocked_on_user が、awaiting_approval の段階を計測します。ModifyWithEditor では、ユーザーの最終判断まで同じ区間を使います（#3731 フェーズ 2）。
  //
  // signal.abort でマップの項目を終了させます。drainSpansForBatch を参照してください。これがなければ承認待ちのまま中止した項目が、スケジューラーの寿命の間ずっと残ります。30 分の TTL はトレース区間自体を終わらせますが、スケジューラー内のマップまでは更新しません（#4321 のレビュー）。
  private blockedSpans = new Map<string, Span>();
  // Per-batch abort-listener state. callIdToBatch maps each callId added
  // during a `_schedule` invocation to its shared BatchAbortState; when
  // `finalize{Tool,Blocked}Span` removes the last live callId of a
  // batch, we strip the abort listener off the signal so long-lived
  // sessions reusing the same AbortSignal don't accumulate listeners
  // and trip Node's MaxListenersExceededWarning (#4321 review-3).
  //
  // 日本語
  // 一括処理ごとの中止リスナーの状態です。callIdToBatch は一回の _schedule で追加した各 callId を、共通の BatchAbortState に対応付けます。finalizeToolSpan または finalizeBlockedSpan が一括処理の最後の進行中の callId を取り除いたら、シグナルから中止リスナーを解除します。同じ AbortSignal を再利用する長時間のセッションでリスナーがたまり、Node の MaxListenersExceededWarning が出るのを防ぎます（#4321 レビュー 3）。
  private callIdToBatch = new Map<string, BatchAbortState>();
  // Keep the scheduling signal until the all-calls-complete hook fires.
  // callIdToBatch is drained earlier when spans end, so it cannot be used
  // to recover the PostToolBatch AbortSignal reliably.
  //
  // 日本語
  // 全呼び出しの完了フックが実行されるまで、スケジューリング時のシグナルを保持します。トレース区間が終わった時点で callIdToBatch は消去するため、PostToolBatch の AbortSignal はそこから確実に復元できません。
  private callIdToPostToolBatchSignal = new Map<string, AbortSignal>();
  // The tool_use_id each call's PreToolUse hook fired with, so PostToolUse
  // pairs with it. Cleared on terminal state via finalizeToolSpan.
  //
  // 日本語
  // 各呼び出しの PreToolUse フックに渡した tool_use_id を保持し、PostToolUse でも同じ ID を使います。終了状態になったら finalizeToolSpan で消去します。
  private readonly preToolUseIds = new Map<string, string>();
  // Reason of a PreToolUse 'ask', keyed by callId: the call must be confirmed
  // by the user, never auto-approved. Cleared via finalizeToolSpan.
  //
  // 日本語
  // PreToolUse の ask の理由を callId ごとに保持します。呼び出しは自動承認できず、ユーザーが確認する必要があります。finalizeToolSpan で消去します。
  private readonly preToolUseAsks = new Map<string, string>();
  // Session PreToolUse hooks that applied to a call when its hook ran; one
  // registered later (by a skill in the same batch) stops the call.
  //
  // 日本語
  // 呼び出しのフックを実行した時点で適用された、セッションの PreToolUse フックです。同じ一括処理内でスキルが後からフックを登録した場合は、呼び出しを停止します。
  private readonly preToolUseSessionHookIds = new Map<string, Set<string>>();
  private readonly approvedHookPermissionUpdates = new Map<string, unknown[]>();
  // Calls whose input a hook replaced; they lose the Code Mode Bash
  // concurrency exemption, which assumes the model's own commands.
  //
  // 日本語
  // フックが入力を置き換えた呼び出しです。コードモードにおける Bash の並行実行の例外はモデル自身のコマンドを前提とするため、この場合は適用しません。
  private readonly hookReplacedInputCallIds = new Set<string>();
  // Sanitized PreToolUse additionalContext keyed by callId. Held until the
  // batch's terminal assembly and cleared with the batch's hook owners.
  //
  // 日本語
  // PreToolUse の整形済み additionalContext を callId ごとに保持します。一括処理の最終応答を組み立てるまで保持し、その処理のフックの管理情報とともに消去します。
  private readonly preToolUseContexts = new Map<string, string>();
  // Calls whose tool hook returned `continue: false` without blocking, with
  // the reason; set on their final responses when the batch completes.
  //
  // 日本語
  // ツールのフックが実行を拒否せず continue: false を返した呼び出しを、理由とともに保持します。一括処理が終了したら最終応答に設定します。
  private readonly hookStopReasons = new Map<string, string>();
  // Hook context of code-mode nested calls, keyed by the parent exec callId.
  // A nested result is a value for the script, not for the model, so its
  // context is delivered with the parent's result instead.
  //
  // 日本語
  // コードモードの入れ子の呼び出しのフックのコンテキストを、親の exec の callId ごとに保持します。子の結果はスクリプトに渡す値なので、コンテキストはモデルが読む親の結果と一緒に届けます。
  private readonly nestedHookContexts = new Map<string, string[]>();
  // PostToolUseFailure context a nested scheduler keeps for its parent
  // instead of appending it to the script-visible error, keyed by callId.
  //
  // 日本語
  // 入れ子のスケジューラーが親へ渡すために保持する PostToolUseFailure のコンテキストです。スクリプトが読むエラーへ付けず、callId ごとに保持します。
  private readonly failureContextsForParent = new Map<string, string>();
  // Set on a nested scheduler: receives the context of its calls instead of
  // appending it to their (program-visible) results.
  //
  // 日本語
  // 入れ子のスケジューラーに設定し、プログラムが読む結果へ追記する代わりに、各呼び出しのコンテキストを受け取ります。
  private hookContextSink?: (
    request: ToolCallRequestInfo,
    context: string,
  ) => void;
  private readonly askUserQuestionResponseClaims = new Set<string>();
  private readonly runtimeContentGeneratorViews = new Map<
    string,
    RuntimeContentGeneratorView
  >();
  private readonly hookOwners = new Map<
    string,
    HookExecutionOwner | undefined
  >();
  private requestQueue: Array<{
    request: ToolCallRequestInfo | ToolCallRequestInfo[];
    signal: AbortSignal;
    runtimeView?: RuntimeContentGeneratorView;
    owner?: HookExecutionOwner;
    sessionId: string;
    resolve: () => void;
    reject: (reason?: Error) => void;
  }> = [];
  private activeRequest?: ToolCallRequestInfo | ToolCallRequestInfo[];
  private activeSessionId?: string;
  private retired = false;
  private nestedToolScheduler?: CoreToolScheduler;
  private nestedToolCalls: ToolCall[] = [];
  private nestedSequence = 0;
  private nestedFlushScheduled = false;
  private readonly pendingNestedTools = new Map<
    Promise<CodeModeToolResult>,
    NonNullable<CoreToolScheduler['activeRequest']>
  >();
  private nestedQueue: Array<{
    request: ToolCallRequestInfo;
    signal: AbortSignal;
    resolve: (result: CodeModeToolResult) => void;
    reject: (reason: unknown) => void;
    onResult?: (response: ToolCallResponseInfo) => void;
  }> = [];
  private nestedResolvers = new Map<
    string,
    {
      resolve: (result: CodeModeToolResult) => void;
      reject: (reason: unknown) => void;
      onResult?: (response: ToolCallResponseInfo) => void;
    }
  >();

  constructor(options: CoreToolSchedulerOptions) {
    this.schedulerOptions = options;
    this.config = options.config;
    this.outputUpdateHandler = options.outputUpdateHandler;
    this.onAllToolCallsComplete = options.onAllToolCallsComplete;
    this.onToolCallsUpdate = options.onToolCallsUpdate;
    this.getPreferredEditor = options.getPreferredEditor;
    this.onEditorClose = options.onEditorClose;
    this.chatRecordingService = options.chatRecordingService;
    this.onToolResultFullTurnModel = options.onToolResultFullTurnModel;
    this.shouldObserveProducer = options.shouldObserveProducer ?? (() => true);
    this.hasSkillToolOverride = options.hasSkillTool;
    this.isToolExecutionAllowed = options.isToolExecutionAllowed;
  }

  private getOrCreateNestedToolScheduler(): CoreToolScheduler {
    if (this.nestedToolScheduler) return this.nestedToolScheduler;
    const isFinished = (): boolean =>
      this.nestedToolScheduler !== scheduler ||
      this.schedulerOptions.isFinished?.() === true;
    const scheduler: CoreToolScheduler = new CoreToolScheduler({
      ...this.schedulerOptions,
      isFinished,
      modToolCheck: undefined,
      beforeToolLaunch: undefined,
      outputUpdateHandler: this.outputUpdateHandler
        ? (callId, output) => {
            if (!isFinished()) this.outputUpdateHandler?.(callId, output);
          }
        : undefined,
      onEditorClose: () => {
        if (!isFinished()) this.onEditorClose();
      },
      onToolResultFullTurnModel: this.onToolResultFullTurnModel
        ? (model) =>
            !isFinished() && this.onToolResultFullTurnModel?.(model) === true
        : undefined,
      onAllToolCallsComplete: async (calls) => {
        for (const call of calls) {
          const resolver = this.nestedResolvers.get(call.request.callId);
          if (!resolver) continue;
          this.nestedResolvers.delete(call.request.callId);
          try {
            if (!isFinished()) resolver.onResult?.(call.response);
          } catch (error) {
            resolver.reject(error);
            continue;
          }
          if (call.status === 'success') {
            const content = extractCodeModeImageContent(
              call.response.responseParts,
            );
            resolver.resolve({
              callId: call.request.callId,
              name: call.request.name,
              status: 'success',
              output: extractCodeModeToolOutput(call.response.responseParts),
              ...(content ? { content } : {}),
            });
          } else {
            resolver.reject(
              call.response.error ??
                new Error(
                  extractCodeModeToolOutput(call.response.responseParts) ||
                    `Tool ${call.request.name} failed.`,
                ),
            );
          }
        }
      },
      onToolCallsUpdate: (calls) => {
        if (isFinished()) return;
        this.nestedToolCalls = calls;
        this.notifyToolCallsUpdate();
      },
    });
    this.nestedToolScheduler = scheduler;
    scheduler.hookContextSink = (request, context) => {
      const parentCallId = request.parentCallId;
      // Only a parent still executing can deliver it; a late nested call
      // must not leave an entry nothing will consume.
      //
      // 日本語
      // 親がまだ実行中の場合だけ届けられます。子の呼び出しの結果が遅れた場合は、読み取る処理がない項目を残しません。
      if (
        isFinished() ||
        !parentCallId ||
        !this.toolCalls.some(
          (call) =>
            call.request.callId === parentCallId && call.status === 'executing',
        )
      ) {
        return;
      }
      const contexts = this.nestedHookContexts.get(parentCallId) ?? [];
      contexts.push(context);
      this.nestedHookContexts.set(parentCallId, contexts);
    };
    return scheduler;
  }

  private dispatchCodeModeTool(
    name: string,
    args: Record<string, unknown>,
    parent: ToolCallRequestInfo,
    owner: CoreToolScheduler['activeRequest'],
    signal: AbortSignal,
    onResult?: (response: ToolCallResponseInfo) => void,
  ): Promise<CodeModeToolResult> {
    const allowedNames = parent.codeModeAllowedToolNames
      ? new Set(parent.codeModeAllowedToolNames)
      : undefined;
    if (!isCodeModeToolCallAllowed(name, 'code_mode', allowedNames)) {
      return Promise.reject(
        new Error(`Tool "${name}" is not callable from exec.`),
      );
    }
    const callId = `${parent.callId}:code:${++this.nestedSequence}`;
    const request: ToolCallRequestInfo = {
      callId,
      name,
      args,
      isClientInitiated: true,
      prompt_id: parent.prompt_id,
      response_id: parent.response_id,
      parentCallId: parent.callId,
      source: 'code_mode',
      goalContext: parent.goalContext,
    };
    const settled = new Promise<CodeModeToolResult>((resolve, reject) => {
      this.nestedQueue.push({ request, signal, resolve, reject, onResult });
      if (this.nestedFlushScheduled) return;
      this.nestedFlushScheduled = true;
      setTimeout(() => this.flushNestedQueue(), CODE_MODE_BATCH_WINDOW_MS);
    });
    if (this.schedulerOptions.waitForNestedToolSettlement && owner) {
      this.pendingNestedTools.set(settled, owner);
      const remove = () => this.pendingNestedTools.delete(settled);
      void settled.then(remove, remove);
    }
    return settled;
  }

  private flushNestedQueue(): void {
    this.nestedFlushScheduled = false;
    const entries = this.nestedQueue.splice(0);
    if (entries.length === 0) return;
    const active = entries.filter((entry) => !entry.signal.aborted);
    for (const entry of entries) {
      if (entry.signal.aborted) entry.reject(entry.signal.reason);
    }
    if (active.length === 0) return;

    const batchController = new AbortController();
    const abortBatch = (event: Event) => {
      const aborted = event.currentTarget as AbortSignal;
      batchController.abort(aborted.reason);
    };
    for (const entry of active) {
      entry.signal.addEventListener('abort', abortBatch, { once: true });
      const stopForwardingAbort = () =>
        entry.signal.removeEventListener('abort', abortBatch);
      this.nestedResolvers.set(entry.request.callId, {
        resolve: (result) => {
          stopForwardingAbort();
          entry.resolve(result);
        },
        reject: (error) => {
          stopForwardingAbort();
          entry.reject(error);
        },
        onResult: entry.onResult,
      });
    }
    void runWithoutToolCallRuntime(() =>
      this.getOrCreateNestedToolScheduler().schedule(
        active.map((entry) => entry.request),
        batchController.signal,
      ),
    ).catch((error) => {
      for (const { request } of active) {
        const resolver = this.nestedResolvers.get(request.callId);
        this.nestedResolvers.delete(request.callId);
        resolver?.reject(error);
      }
    });
  }

  private get memoryMonitor(): MemoryPressureMonitor | undefined {
    return this.config.getMemoryPressureMonitor?.();
  }

  private compactResultDisplayForInteractiveHistory<
    T extends ToolResultDisplay | undefined,
  >(resultDisplay: T): T {
    return typeof this.config.isInteractive === 'function' &&
      this.config.isInteractive()
      ? compactToolResultDisplayForHistory(resultDisplay)
      : resultDisplay;
  }

  private async processToolResultImages(
    responseParts: Part[],
    signal: AbortSignal,
    executionOrigin?: ToolExecutionOrigin,
  ): Promise<{
    responseParts: Part[];
    modelOverride?: string;
    visionBridgeNotice?: string;
  }> {
    // A fixed_policy invocation's result never feeds the model — the
    // orchestrator consumes `policyArtifacts` directly — so the image
    // funnel (omni re-delivery + vision bridge) must not run on it: it
    // would re-enter media processing from inside a policy run, wasting
    // work and re-acquiring the per-root resource gate this very run may
    // already hold (self-deadlock at concurrency 1). Applies to every
    // call site (success, timeout, tool error) via this single check.
    //
    // 日本語
    // fixed_policy による呼び出しの結果はモデルへ渡さず、起動管理が policyArtifacts を直接読みます。そのためマルチモーダルへの再配信と Vision Bridge による画像処理は実行しません。ポリシーの実行中にメディア処理へ再入すると処理が重複し、同じ実行がすでに保持しているルート単位のリソース枠を取り直す場合があります。同時実行数が 1 なら自分自身を待って進めません。成功、タイムアウト、ツールエラーの全経路がこの共通の判定を使います。
    if (executionOrigin?.kind === 'fixed_policy') {
      return { responseParts };
    }
    let modelOverride: string | undefined;
    const notices: string[] = [];
    // Omni second normalization trigger point: convert inline tool-result
    // media into oss:// fileData BEFORE the vision bridge runs — converted
    // parts are invisible to isImagePart, so the bridge skips them. Sibling
    // step by design (§8.2): never mixed into bridge logic. Preserves the
    // identity-equality contract: unchanged input returns the same array.
    // Dynamic import keeps the omni module graph out of the ACP/serve
    // fast-path static bundle closure (mirrors fileUtils' pattern; the
    // serve bundle-closure CI check forbids iconv-scale chunks on the
    // acpAgent static path).
    //
    // 日本語
    // マルチモーダルの正規化を行う二つ目の箇所です。ツール結果内のメディアを Vision Bridge の前に oss:// の fileData へ変換します。変換後は isImagePart に該当せず、Bridge は処理を省きます。設計 §8.2 に従い、Bridge の処理には組み込みません。入力を変えなければ同じ配列を返します。
    // fileUtils と同じように動的にインポートし、ACP と serve の高速経路の静的バンドルにマルチモーダルのモジュールが入るのを防ぎます。serve の CI は acpAgent の静的な依存関係に iconv 規模のチャンクを許しません。
    let omniProcessed = responseParts;
    if (this.config.isOmniEnabled?.()) {
      const { processToolResultOmniMedia } = await import(
        '../omni/tool-result-media.js'
      );
      omniProcessed = await processToolResultOmniMedia(
        responseParts,
        this.config,
        signal,
      );
    }
    const processedParts = await bridgeToolResultImages({
      config: this.config,
      responseParts: omniProcessed,
      signal,
      onFullTurnModel: (model) => {
        if (!this.onToolResultFullTurnModel?.(model)) return false;
        modelOverride = model;
        return true;
      },
      onVisionBridgeNotice: (notice) => notices.push(notice),
    });
    return {
      responseParts: processedParts,
      ...(modelOverride !== undefined ? { modelOverride } : {}),
      ...(notices.length > 0 ? { visionBridgeNotice: notices.join('\n') } : {}),
    };
  }

  private setStatusInternal(
    targetCallId: string,
    status: 'success',
    response: CoreToolCallResponseInfo,
  ): void;
  private setStatusInternal(
    targetCallId: string,
    status: 'awaiting_approval',
    confirmationDetails: ToolCallConfirmationDetails,
  ): void;
  private setStatusInternal(
    targetCallId: string,
    status: 'error',
    response: CoreToolCallResponseInfo,
  ): void;
  private setStatusInternal(
    targetCallId: string,
    status: 'cancelled',
    reason: string,
    executionStatus: ToolExecutionStatus,
  ): void;
  private setStatusInternal(
    targetCallId: string,
    status: 'cancelled',
    response: CoreToolCallResponseInfo,
  ): void;
  private setStatusInternal(
    targetCallId: string,
    status: 'executing' | 'scheduled' | 'validating',
  ): void;
  private setStatusInternal(
    targetCallId: string,
    newStatus: Status,
    auxiliaryData?: unknown,
    executionStatus?: ToolExecutionStatus,
  ): void {
    this.toolCalls = this.toolCalls.map((currentCall) => {
      if (
        currentCall.request.callId !== targetCallId ||
        currentCall.status === 'success' ||
        currentCall.status === 'error' ||
        currentCall.status === 'cancelled'
      ) {
        return currentCall;
      }

      // currentCall is a non-terminal state here and should have startTime and tool.
      //
      // 日本語
      // この地点の currentCall は終了前の状態で、startTime と tool を持つはずです。
      const existingStartTime = currentCall.startTime;
      const toolInstance = currentCall.tool;
      const invocation = currentCall.invocation;

      if (
        invocation?.release &&
        (newStatus === 'success' ||
          newStatus === 'error' ||
          newStatus === 'cancelled')
      ) {
        this.invocationReleases.set(
          targetCallId,
          Promise.resolve()
            .then(() => invocation.release!())
            .catch((error: unknown) => {
              debugLogger.warn(
                'Tool invocation resource cleanup failed:',
                error,
              );
            }),
        );
      }

      const outcome = currentCall.outcome;

      switch (newStatus) {
        case 'success': {
          // Successful execution only resets retry state for this tool
          //
          // 日本語
          // 実行に成功した場合は、このツールの再試行の状態だけをリセットします。
          this.clearRetryCountsForTool(currentCall.request.name);
          const durationMs = existingStartTime
            ? Date.now() - existingStartTime
            : undefined;
          return {
            request: currentCall.request,
            tool: toolInstance,
            invocation,
            status: 'success',
            response: auxiliaryData as CoreToolCallResponseInfo,
            durationMs,
            ...(durationMs !== undefined
              ? { startTime: existingStartTime }
              : {}),
            outcome,
          } as SuccessfulToolCall;
        }
        case 'error': {
          const durationMs = existingStartTime
            ? Date.now() - existingStartTime
            : undefined;
          return {
            request: currentCall.request,
            status: 'error',
            tool: toolInstance,
            invocation,
            response: auxiliaryData as CoreToolCallResponseInfo,
            durationMs,
            ...(durationMs !== undefined
              ? { startTime: existingStartTime }
              : {}),
            outcome,
          } as ErroredToolCall;
        }
        case 'awaiting_approval':
          return {
            request: currentCall.request,
            tool: toolInstance,
            status: 'awaiting_approval',
            confirmationDetails: auxiliaryData as ToolCallConfirmationDetails,
            startTime: existingStartTime,
            outcome,
            invocation,
          } as WaitingToolCall;
        case 'scheduled':
          return {
            request: currentCall.request,
            tool: toolInstance,
            status: 'scheduled',
            startTime: existingStartTime,
            outcome,
            invocation,
          } as ScheduledToolCall;
        case 'cancelled': {
          const durationMs = existingStartTime
            ? Date.now() - existingStartTime
            : undefined;

          // Preserve diff for cancelled edit operations
          // Preserve plan content for cancelled plan operations
          //
          // 日本語
          // キャンセルした編集操作の差分を保持します。
          // キャンセルした計画操作の内容を保持します。
          let resultDisplay: ToolResultDisplay | undefined = undefined;
          if (currentCall.status === 'awaiting_approval') {
            const waitingCall = currentCall as WaitingToolCall;
            if (waitingCall.confirmationDetails.type === 'edit') {
              resultDisplay = {
                fileDiff: waitingCall.confirmationDetails.fileDiff,
                fileName: waitingCall.confirmationDetails.fileName,
                filePath: waitingCall.confirmationDetails.filePath,
                originalContent:
                  waitingCall.confirmationDetails.originalContent,
                newContent: waitingCall.confirmationDetails.newContent,
              };
            } else if (waitingCall.confirmationDetails.type === 'plan') {
              resultDisplay = {
                type: 'plan_summary',
                message: 'Plan was rejected. Remaining in plan mode.',
                plan: waitingCall.confirmationDetails.plan,
                rejected: true,
              };
            }
          } else if (currentCall.status === 'executing') {
            // If the tool was streaming live output, preserve the latest
            // output so the UI can continue to show it after cancellation.
            //
            // 日本語
            // 実行中に出力を配信していた場合は最新の出力を残し、キャンセル後も UI で表示できるようにします。
            const executingCall = currentCall as ExecutingToolCall;
            if (executingCall.liveOutput !== undefined) {
              resultDisplay = executingCall.liveOutput;
            }
          }

          const preservedResultDisplay =
            this.compactResultDisplayForInteractiveHistory(resultDisplay);
          const response: CoreToolCallResponseInfo = isToolCallResponseInfo(
            auxiliaryData,
          )
            ? {
                ...auxiliaryData,
                executionStatus:
                  auxiliaryData.executionStatus ??
                  executionStatus ??
                  'not_started',
                resultDisplay:
                  auxiliaryData.resultDisplay ?? preservedResultDisplay,
              }
            : {
                ...createCancelledResponse(
                  currentCall.request,
                  String(auxiliaryData),
                  executionStatus ?? 'not_started',
                ),
                resultDisplay: preservedResultDisplay,
              };
          return {
            request: currentCall.request,
            tool: toolInstance,
            invocation,
            status: 'cancelled',
            response,
            durationMs,
            ...(durationMs !== undefined
              ? { startTime: existingStartTime }
              : {}),
            outcome,
          } as CancelledToolCall;
        }
        case 'validating':
          return {
            request: currentCall.request,
            tool: toolInstance,
            status: 'validating',
            startTime: existingStartTime,
            outcome,
            invocation,
          } as ValidatingToolCall;
        case 'executing':
          return {
            request: currentCall.request,
            tool: toolInstance,
            status: 'executing',
            startTime: existingStartTime,
            executionStartTime: Date.now(),
            outcome,
            invocation,
          } as ExecutingToolCall;
        default: {
          const exhaustiveCheck: never = newStatus;
          return exhaustiveCheck;
        }
      }
    });
    this.notifyToolCallsUpdate();
    void this.checkAndNotifyCompletion().catch((error: unknown) => {
      debugLogger.warn(
        `setStatusInternal completion notification failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  private setArgsInternal(targetCallId: string, args: unknown): boolean {
    let invocationError: Error | undefined;
    let argsUpdated = false;
    this.toolCalls = this.toolCalls.map((call) => {
      if (
        call.request.callId !== targetCallId ||
        call.status === 'success' ||
        call.status === 'error' ||
        call.status === 'cancelled'
      ) {
        return call;
      }

      const invocationOrError = runInRequestGoalContext(call.request, () =>
        this.buildInvocation(
          call.tool,
          args as Record<string, unknown>,
          targetCallId,
          call.request.prompt_id,
          call.request.executionOrigin?.kind === 'client',
        ),
      );
      if (invocationOrError instanceof Error) {
        invocationError = invocationOrError;
        const response = createErrorResponse(
          call.request,
          invocationOrError,
          ToolErrorType.INVALID_TOOL_PARAMS,
          'not_started',
        );
        return {
          request: { ...call.request, args: args as Record<string, unknown> },
          status: 'error',
          tool: call.tool,
          response,
        } as ErroredToolCall;
      }

      argsUpdated = true;
      return {
        ...call,
        request: { ...call.request, args: args as Record<string, unknown> },
        invocation: invocationOrError,
      };
    });

    if (invocationError) {
      this.finalizeBlockedSpan(targetCallId, 'error', 'system');
      const toolSpan = this.toolSpans.get(targetCallId);
      if (toolSpan) {
        setToolSpanFailure(
          toolSpan,
          TOOL_FAILURE_KIND_TOOL_EXCEPTION,
          invocationError.message,
        );
      }
      this.finalizeToolSpan(targetCallId);
      this.notifyToolCallsUpdate();
      void this.checkAndNotifyCompletion().catch((error: unknown) => {
        debugLogger.warn(
          `setArgsInternal completion notification failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
      return false;
    }
    return argsUpdated;
  }

  private isRunning(): boolean {
    return (
      this.isFinalizingToolCalls ||
      this.toolCalls.some(
        (call) =>
          call.status === 'executing' || call.status === 'awaiting_approval',
      )
    );
  }

  private cancelPreExecutionIfAborted(
    callId: string,
    signal: AbortSignal,
    toolSpan = this.toolSpans.get(callId),
  ): boolean {
    if (!signal.aborted) return false;
    this.setStatusInternal(
      callId,
      'cancelled',
      'Tool call cancelled by user.',
      'not_started',
    );
    this.finalizeBlockedSpan(callId, 'aborted', 'system');
    if (toolSpan) {
      setToolSpanCancelled(toolSpan);
    }
    this.finalizeToolSpan(callId);
    return true;
  }

  /**
   * End the tool span for `callId` (if any) and remove it from the map.
   * Centralizes terminal-state cleanup so every cancel/error/success path
   * goes through one place — easier to audit for leaks. Idempotent:
   * second call for the same callId is a no-op.
   *
   * No `metadata` parameter: every caller pre-sets span status via
   * `setToolSpan{Failure,Cancelled}` or the success path before this call
   * (#4321 review).
   *
   * 日本語
   * callId のツールのトレース区間があれば終了し、マップから除きます。キャンセル、失敗、成功の全ての経路で終了時の片付けをまとめるため、解放漏れがないか追いやすくなります。処理は冪等で、同じ callId の二度目の呼び出しは何もしません。
   * metadata は受け取りません。呼び出し元が、この処理の前に失敗、キャンセル、成功のいずれかの経路でトレース区間の状態を設定します（#4321 のレビュー）。
   */
  private finalizeToolSpan(callId: string, force = false): void {
    // Terminal-state cleanup: drop the PreToolUse markers so they never leak
    // past the tool call's lifetime. Done unconditionally (before the span
    // guard) so they are cleared even on the defensive no-span path.
    //
    // 日本語
    // 終了時に PreToolUse の印を取り除き、呼び出しの終了後に残さないようにします。トレース区間の有無を確認するより前に常に消すので、区間がない場合も保持されません。
    this.preToolUseIds.delete(callId);
    this.preToolUseAsks.delete(callId);
    this.preToolUseSessionHookIds.delete(callId);
    this.approvedHookPermissionUpdates.delete(callId);
    this.hookReplacedInputCallIds.delete(callId);
    this.autoModeFallbackCallIds.delete(callId);
    this.runtimeContentGeneratorViews.delete(callId);
    // PostToolBatch can replace the response at the last position in request
    // order, which is not necessarily the call that settles last. Keep that
    // specific span open until the hook has produced the terminal result.
    // Known window: if a batch never reaches completion for a non-abort
    // reason (e.g. a sibling parked in awaiting_approval when the session
    // tears down), this span stays open until process exit. Force-finalize
    // on session dispose would close this gap.
    //
    // 日本語
    // PostToolBatch は要求順で最後の位置の応答を置き換える場合があります。最後に完了する呼び出しとは限りません。その区間は、フックが最終結果を出すまで開いておきます。
    // 中止以外の理由で一括処理が完了しない場合は、プロセスの終了までこの区間が開いたままになります。たとえば一件が awaiting_approval のままセッションが終了する場合です。セッションの破棄時に強制的に終了すれば、この状態を解消できます。
    if (callId === this.postToolBatchSpanCallId && !force) return;
    const span = this.toolSpans.get(callId);
    if (!span) return;
    this.toolSpans.delete(callId);
    endToolSpan(span);
    this.releaseBatchListenerIfDrained(callId);
  }

  /**
   * End the blocked_on_user span for `callId` (if any) and remove it from
   * the map. Idempotent. ModifyWithEditor must NOT call this — the same
   * blocked span covers the entire awaiting period including editor side
   * trips.
   *
   * 日本語
   * callId の blocked_on_user のトレース区間があれば終了し、マップから除きます。処理は冪等です。ModifyWithEditor はこのメソッドを呼びません。エディターでの操作も含め、承認を待つ間は同じ区間を使います。
   */
  private finalizeBlockedSpan(
    callId: string,
    decision: ToolBlockedDecision,
    source: ToolBlockedSource,
  ): void {
    const span = this.blockedSpans.get(callId);
    if (!span) return;
    this.blockedSpans.delete(callId);
    endToolBlockedOnUserSpan(span, { decision, source });
    // Don't release the batch listener here — the tool span often
    // outlives the blocked span (proceed → execute), so finalizeToolSpan
    // is the canonical drain point. The blocked span's release runs
    // through the same path on terminal states (cancel/error finalize
    // both spans together).
    //
    // 日本語
    // ここでは一括処理のリスナーを解除しません。承認後に処理が進み、ツールの区間が待機の区間より長く続くことがあるため、finalizeToolSpan で解除します。キャンセルや失敗の終了時には同じ経路で両方の区間を終了します。
  }

  /**
   * Hook called by finalizeToolSpan when a callId drains from the
   * scheduler-local maps. If this was the last live callId of its batch,
   * remove the abort listener so the AbortSignal doesn't accumulate
   * listeners across many `_schedule` calls in a long-lived session
   * (#4321 review-3 wenshao Critical).
   *
   * 日本語
   * callId をスケジューラー内のマップから除くときに finalizeToolSpan が呼びます。一括処理で有効な最後の callId なら、中止リスナーを解除します。長いセッションで何度も _schedule を呼んでも AbortSignal にリスナーがたまらないようにします（#4321 レビュー 3、wenshao の Critical）。
   */
  private releaseBatchListenerIfDrained(callId: string): void {
    const batch = this.callIdToBatch.get(callId);
    if (!batch) return;
    this.callIdToBatch.delete(callId);
    batch.callIds.delete(callId);
    this.releaseIdleBatchListener(batch);
  }

  /**
   * Drop the batch's abort listener once preparation is over and no callId
   * of the batch is still in toolSpans/blockedSpans.
   *
   * 日本語
   * 準備が終わり、その一括処理の callId が toolSpans と blockedSpans のどちらにもなくなったら、中止リスナーを解除します。
   */
  private releaseIdleBatchListener(batch: BatchAbortState): void {
    if (batch.preparing) return;
    for (const id of batch.callIds) {
      if (this.toolSpans.has(id) || this.blockedSpans.has(id)) return;
    }
    batch.signal.removeEventListener('abort', batch.onAbort);
  }

  /**
   * Best-effort attribution of the surface that resolved the blocked
   * decision. When IDE mode is on, confirmations are most often resolved
   * via the IDE diff flow (`openIdeDiffIfEnabled`) — but a CLI-fallback
   * confirmation in IDE mode is also reported as 'ide' here. Operators
   * can drill into the trace if they need finer-grained attribution.
   *
   * 日本語
   * 承認待ちを解消した操作画面を、取得できる範囲で記録します。IDE モードでは通常、openIdeDiffIfEnabled の差分画面で確認します。CLI の確認へ移った場合も、IDE モード中ならここでは 'ide' として記録します。運用者は個別のトレースを確認して細かい経路を特定できます。
   */
  private getBlockedSource(): ToolBlockedSource {
    return this.config.getIdeMode?.() ? 'ide' : 'cli';
  }

  /**
   * Drain any tool/blocked spans associated with `callIds` that are still
   * live in the scheduler-local maps. Called on signal.abort for spans
   * that no other code path will finalize (e.g. user walks away from
   * awaiting_approval and the session aborts).
   *
   * Deferred to a macrotask so existing finalize paths that await on the
   * SAME aborted signal — explicit user Cancel via
   * `handleConfirmationResponse`, mid-execution `setToolSpanCancelled`
   * inside `_executeToolCallBody` — win the race and set the canonical
   * decision/status before this safety-net drain runs. By the time the
   * timer fires, those paths have removed the entries from the Maps and
   * the drain is a no-op for the common cases. Only the genuine
   * walk-away-then-abort case survives to be drained here.
   *
   * Idempotent for callIds whose spans were already finalized by a normal
   * path — `finalizeBlockedSpan` / `finalizeToolSpan` are no-ops on
   * missing entries.
   *
   * 日本語
   * スケジューラー内のマップに残る、callIds に関連するツールと承認待ちのトレース区間を終了させます。signal.abort の際に、別の処理が終了させない区間を対象にします。たとえばユーザーが承認に答えず離れた後に、セッションを中止した場合です。
   * マクロタスクへ回し、同じ中止シグナルを待つ既存の終了処理が先に動いて、正しい判断と状態を設定できるようにします。対象は handleConfirmationResponse からの明示的なキャンセル、実行途中で _executeToolCallBody が呼ぶ setToolSpanCancelled などです。それらがマップから項目を除いた後にタイマーが動くため、通常のケースでは何もしません。実際に承認を残したまま中止した場合だけ、ここで終了させます。
   * 通常の経路ですでに終わった callId に対しては冪等です。finalizeBlockedSpan と finalizeToolSpan は、項目がなければ何もしません。
   */
  private drainSpansForBatch(callIds: Iterable<string>): void {
    const ids = Array.from(callIds);
    setTimeout(() => {
      for (const callId of ids) {
        // Per-callId try/catch so one bad finalize doesn't silently skip
        // remaining entries — the timer callback would otherwise surface
        // an unhandled exception (#4321 review-3 wenshao Suggestion).
        //
        // 日本語
        // callId ごとに例外を処理し、一件の終了に失敗しても残りを処理します。そうしないとタイマーのコールバックが未処理の例外を出します（#4321 レビュー 3、wenshao の指摘）。
        try {
          const call = this.toolCalls.find((c) => c.request.callId === callId);
          if (
            call?.status !== 'awaiting_approval' &&
            call?.status !== 'scheduled'
          ) {
            continue;
          }
          // Safety-net for a tool stuck awaiting approval, or still scheduled
          // behind such a tool, at abort time. Do not force-terminalize
          // executing siblings; their own abort path owns live output, failure
          // hooks, and final status.
          //
          // 日本語
          // 中止時、承認を待つツールと、その後ろでスケジュールされているツールを終了させる予備の処理です。実行中の呼び出しの出力、失敗フック、最終状態は、その呼び出し自身の中止経路に任せます。
          this.setStatusInternal(
            callId,
            'cancelled',
            'Tool call cancelled by user.',
            'not_started',
          );
          if (this.blockedSpans.has(callId)) {
            this.finalizeBlockedSpan(callId, 'aborted', 'system');
          }
          const span = this.toolSpans.get(callId);
          if (span) {
            setToolSpanCancelled(span);
            // Abort drain is terminal: force-finalize even when this is the
            // deferred PostToolBatch parent span, which otherwise stays open
            // for a batch hook that will no longer run on an aborted batch.
            //
            // 日本語
            // 中止時の終了処理は、PostToolBatch の親のトレース区間を強制的に終了します。中止した一括処理ではフックが動かず、通常どおり待つと区間が開いたままになります。
            this.finalizeToolSpan(callId, true);
          }
          this.callIdToPostToolBatchSignal.delete(callId);
          this.autoModeFallbackCallIds.delete(callId);
        } catch (e) {
          debugLogger.warn(
            `drainSpansForBatch: failed to drain ${callId}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
    }, 0);
  }

  /**
   * Shared toEndMeta callback for the 4 PostToolUseFailure hook fire
   * sites. Each was previously inlined as a byte-identical lambda; the
   * helper avoids drift between cancel-vs-error and abort-vs-non-abort
   * branches and keeps protocol changes (e.g. new metadata fields) in
   * one place (#4321 review-3 wenshao Suggestion).
   *
   * 日本語
   * PostToolUseFailure の四つの呼び出し箇所が共有する toEndMeta のコールバックです。以前はすべて同じラムダを直接置いていました。キャンセルとエラー、中止ありとなしの経路で食い違いを防ぎ、メタデータのフィールド追加などの変更を一か所で行えます（#4321 レビュー 3、wenshao の指摘）。
   */
  private postToolUseFailureEndMeta = (
    r: Awaited<ReturnType<typeof safelyFirePostToolUseFailureHook>>,
  ): HookSpanMetadata => {
    if (r.waitInterrupted) return { waitInterrupted: true };
    return r.hookError
      ? { success: false, error: r.hookError }
      : {
          success: true,
          hasAdditionalContext: !!r.additionalContext,
          ...(r.endsTurn && { shouldStop: true, blockType: 'stop' }),
        };
  };

  /**
   * Open the call's tool span, or return the one already open for it. It is
   * opened before the PreToolUse hook (or, without one, once the call is
   * validated) and covers awaiting_approval → executing (#3731 Phase 2).
   * Every cancel/error path — and the success path in executeSingleToolCall
   * — must call finalizeToolSpan(callId, ...) to avoid leaking spans.
   * `gen_ai.tool.name` is set automatically by startToolSpan from the first
   * arg; only call-id aliases go in attrs. `call_id` (non-namespaced) is
   * dual-emitted for one release as a backwards-compat shim for
   * pre-Phase-2 dashboards/alerts that grep the old key — drop after
   * operators migrate (#4321 review). `tool_name` is dual-emitted on the
   * same migration window (review-2 DeepSeek Suggestion) so pre-Phase-2
   * dashboards filtering on it don't silently stop matching during the
   * rollout.
   *
   * 日本語
   * 呼び出しのツールのトレース区間を開始し、開始済みならそれを返します。PreToolUse フックより前に開き、フックがなければ呼び出しを検証した時点で開きます。awaiting_approval から executing までを計測します（#3731 フェーズ 2）。キャンセルとエラーの全経路、および executeSingleToolCall の成功経路で finalizeToolSpan(callId, ...) を呼び、区間が残るのを防ぎます。
   * gen_ai.tool.name は startToolSpan が最初の引数から設定するので、attrs には呼び出し ID の別名だけを渡します。フェーズ 2 より前のダッシュボードやアラートとの互換性のため、一回のリリースの間は名前空間のない call_id も同時に送ります。運用者の移行後に除きます（#4321 のレビュー）。tool_name も同じ移行期間に送信し、古いダッシュボードのフィルターが移行中に結果を返さなくなるのを防ぎます（レビュー 2、DeepSeek の指摘）。
   */
  private openToolSpan(
    reqInfo: ToolCallRequestInfo,
    tool: AnyDeclarativeTool,
    batchState: BatchAbortState,
  ): Span {
    const existing = this.toolSpans.get(reqInfo.callId);
    if (existing) return existing;
    const canonicalName = canonicalToolName(reqInfo.name);
    const toolSpan = startToolSpan(
      canonicalName,
      {
        'tool.call_id': reqInfo.callId,
        'gen_ai.tool.call.id': reqInfo.providerCallId ?? reqInfo.callId,
        call_id: reqInfo.callId,
        tool_name: canonicalName,
        ...(reqInfo.parentCallId
          ? { 'tool.parent_call_id': reqInfo.parentCallId }
          : {}),
        ...(reqInfo.source ? { 'tool.source': reqInfo.source } : {}),
      },
      tool.description,
      reqInfo.prompt_id,
    );
    this.toolSpans.set(reqInfo.callId, toolSpan);
    batchState.callIds.add(reqInfo.callId);
    this.callIdToBatch.set(reqInfo.callId, batchState);
    return toolSpan;
  }

  /**
   * Wrap a hook fire site with span lifecycle management. Centralizes the
   * try/finally pattern across the 6 hook fire sites (PreToolUse,
   * PostToolUse, 4× PostToolUseFailure) so future protocol changes
   * (e.g. new metadata fields) can be made in one place instead of in
   * lockstep across each site (#4321 review wenshao Suggestion).
   *
   * On the happy path `toEndMeta(result)` builds the metadata recorded on
   * the span. On a throw, the default `endMeta = { success: false }`
   * survives — today's hook helpers in `toolHookTriggers.ts` swallow
   * throws internally so this branch is unreachable, but the pattern
   * future-proofs the lifecycle if that contract changes.
   *
   * 日本語
   * フックの実行箇所でトレース区間のライフサイクルを管理します。PreToolUse、PostToolUse、四か所の PostToolUseFailure に共通の try と finally の形を一か所へまとめ、メタデータのフィールド追加などの変更を各箇所でそろえる必要をなくします（#4321、wenshao の指摘）。
   * 正常時は toEndMeta(result) が区間へ記録するメタデータを作ります。例外の場合は既定の endMeta = { success: false } が残ります。現在は toolHookTriggers.ts の補助関数が内部で例外を処理し、この分岐には到達しません。将来仕様が変わった場合もライフサイクルを保つための処理です。
   */
  private async withHookSpan<T>(
    opts: StartHookSpanOptions,
    fn: () => Promise<T>,
    toEndMeta: (result: T) => HookSpanMetadata,
  ): Promise<T> {
    const hookSpan = startHookSpan(opts);
    // Default endMeta carries an `error` so OTel maps the span to ERROR
    // status if `fn()` ever throws (today unreachable — hook helpers
    // catch internally — but kept as a defensive contract). Without
    // an `error` field, the span would record `success: false` as an
    // attribute but `code: UNSET` as status, which trace backends
    // filtering on ERROR would miss (#4321 review code-reviewer).
    //
    // 日本語
    // 既定の endMeta に error を含め、fn() が例外を投げた場合に OTel が区間の状態を ERROR にします。現在の補助関数は内部で例外を処理しますが、仕様の変更に備えて残します。error がなければ属性は success: false でも状態は code: UNSET になり、ERROR で絞り込むトレースの記録先で見つかりません（#4321、code-reviewer の指摘）。
    let endMeta: HookSpanMetadata = { success: false };
    try {
      const result = await fn();
      endMeta = toEndMeta(result);
      return result;
    } catch (err) {
      // Capture the actual thrown message instead of a hardcoded
      // sentinel so the hook span surfaces the real failure for
      // operators (#4321 review DeepSeek Suggestion). This branch is
      // unreachable on the current hook-helper contract (each fire*
      // helper catches internally) but kept defensively in case the
      // contract evolves.
      //
      // 日本語
      // 定数の代替メッセージではなく、実際に投げられたメッセージを記録し、運用者がフックのトレース区間から実際の失敗を確認できるようにします（#4321、DeepSeek の指摘）。現在は fire 系の補助関数が例外を内部で処理するため到達しませんが、仕様が変わる場合に備えて残します。
      endMeta = {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
      throw err;
    } finally {
      endHookSpan(hookSpan, endMeta);
    }
  }

  /**
   * Builds a tool invocation and threads optional context (callId,
   * promptId, completion delivery) through the setters it exposes.
   * Client tools need completion delivery because they do not continue
   * the model's tool-result turn; code-mode calls return to their parent.
   * The setters are intentionally optional:
   * - Existing tools whose invocations do not implement these setters
   *   stay compatible without any change.
   * - Future contexts (subagent / direct buildAndExecute / non-scheduler
   *   callers) may invoke this with fewer arguments and still get a
   *   valid invocation back.
   * Scheduling and argument rebuilds pass the request's client provenance;
   * a missing origin (including nested code-mode calls) does not opt in.
   *
   * 日本語
   * ツール呼び出しを組み立て、対応するセッターがあれば callId、promptId、完了の通知先などの任意のコンテキストを渡します。クライアントのツールはモデルのツール結果のターンを進めないので、完了の送信先が必要です。コードモードの呼び出しは親に結果を返します。
   * セッターは任意です。実装していない既存のツールも使えます。将来サブエージェントや直接の buildAndExecute、スケジューラー外の呼び出し元が引数の一部を省略しても、有効な呼び出しを作れます。スケジューリングと引数の再構築では、要求のクライアント由来の情報を渡します。入れ子のコードモードなど、発行元がない場合は対象にしません。
   */
  private buildInvocation(
    tool: AnyDeclarativeTool,
    args: object,
    callId?: string,
    promptId?: string,
    notifyOnCompletion = false,
  ): AnyToolInvocation | Error {
    try {
      const invocation = tool.build(structuredClone(args));
      const notificationAware = invocation as {
        setCompletionNotificationEnabled?: (enabled: boolean) => void;
      };
      notificationAware.setCompletionNotificationEnabled?.(notifyOnCompletion);
      if (callId) {
        const maybeAware = invocation as { setCallId?: (id: string) => void };
        if (typeof maybeAware.setCallId === 'function') {
          maybeAware.setCallId(callId);
        }
      }
      if (promptId) {
        const maybeAware = invocation as {
          setPromptId?: (id: string) => void;
        };
        if (typeof maybeAware.setPromptId === 'function') {
          maybeAware.setPromptId(promptId);
        }
      }
      return invocation;
    } catch (e) {
      if (e instanceof Error) {
        return e;
      }
      return new Error(String(e));
    }
  }

  /**
   * Generates error message for unknown tool. Returns early with skill-specific
   * message if the name matches a skill, otherwise uses Levenshtein suggestions.
   *
   * 日本語
   * 不明なツールのエラーメッセージを生成します。名前がスキルと一致する場合はスキル用の案内を返し、それ以外はレーベンシュタイン距離に基づく候補を使います。
   */
  private async getToolNotFoundMessage(
    unknownToolName: string,
    topN = 3,
  ): Promise<string> {
    // Check if the unknown tool name matches an available skill name.
    // This handles the case where the model tries to invoke a skill as a tool
    // (e.g., Tool: "pdf" instead of Tool: "Skill" with skill: "pdf")
    //
    // 日本語
    // 不明なツール名が利用可能なスキル名と一致するか確認します。モデルが skill: "pdf" を持つ Tool: "Skill" ではなく Tool: "pdf" を使うなど、スキルをツールとして直接呼ぼうとした場合に対応します。
    const skillTool = await this.toolRegistry.ensureTool(ToolNames.SKILL);
    if (skillTool && 'getAvailableSkillNames' in skillTool) {
      const availableSkillNames = (
        skillTool as { getAvailableSkillNames(): string[] }
      ).getAvailableSkillNames();
      if (availableSkillNames.includes(unknownToolName)) {
        return `"${unknownToolName}" is a skill name, not a tool name. To use this skill, invoke the "${ToolNames.SKILL}" tool with parameter: skill: "${unknownToolName}"`;
      }
    }

    // MCP tool whose server is gone / unconfigured: explain in MCP terms
    // instead of falling through to a Levenshtein suggestion that would surface
    // unrelated tools (e.g. "did you mean read_file?").
    //
    // 日本語
    // MCP サーバーがなくなったか未設定の場合は、MCP の状態に即して説明します。汎用の候補を使うと read_file などの関係ないツールを案内する場合があります。
    const mcpMessage = this.getMcpToolUnavailableMessage(unknownToolName);
    if (mcpMessage) {
      return mcpMessage;
    }

    // Resolve aliases before checking registration so enabled canonical tools
    // keep the generic "Did you mean" correction for an alias-only miss.
    //
    // 日本語
    // 登録の確認前に別名を解決します。正式名のツールが有効で別名だけが見つからない場合は、従来の候補案内を使います。
    const optInToolMessage = await getOptInToolNotFoundMessage(
      this.config,
      unknownToolName,
      async (canonicalName) =>
        Boolean(await this.toolRegistry.ensureTool(canonicalName)),
    );
    if (optInToolMessage) {
      return optInToolMessage;
    }

    // Standard "not found" message with Levenshtein suggestions
    //
    // 日本語
    // レーベンシュタイン距離に基づく候補を含む、標準の「見つからない」メッセージです。
    const suggestion = this.getToolSuggestion(unknownToolName, topN);
    return `Tool "${unknownToolName}" not found in registry. Tools must use the exact names that are registered.${suggestion}`;
  }

  /**
   * For an `mcp__<server>__<tool>` name whose tool is not registered, explains
   * *why* in MCP terms — the server was removed this session, is not (or no
   * longer) configured, or is configured but lacks that tool — instead of
   * letting the generic Levenshtein path suggest unrelated tools. Returns null
   * for non-MCP names so they keep the existing suggestion behaviour unchanged.
   *
   * Detection is by prefix-membership against known server names (each
   * sanitized the way `generateValidName` builds the registered tool name),
   * never by parsing the server back out of the unknown name: the `__`
   * separator is ambiguous and long names are truncated, so extraction is
   * unreliable. A name we cannot classify falls through to the generic message.
   *
   * 日本語
   * mcp__<server>__<tool> の形式でツールが未登録の場合に、MCP の状態に即した理由を説明します。今のセッションでサーバーを削除した、設定されていないか設定を解除した、設定はあるが対象ツールがない、のいずれかです。汎用のレーベンシュタイン距離による無関係なツールの案内を避けます。MCP 以外の名前には null を返し、既存の候補提示を使います。
   * 既知のサーバー名を generateValidName と同じ方法で正規化し、接頭辞に一致するかを判定します。不明な名前からサーバー名を切り出すと、__ の区切りが曖昧で長い名前は切り詰められるため、正確に復元できません。分類できない名前は汎用のメッセージになります。
   */
  private getMcpToolUnavailableMessage(unknownToolName: string): string | null {
    if (!unknownToolName.startsWith('mcp__')) {
      return null;
    }
    // Rebuild the provider-safe server prefix without the full-name hash. The
    // trailing `__` keeps matching exact at the server boundary; truncation
    // (>63-char names) remains the rare case that falls through.
    //
    // 日本語
    // 全体の名前のハッシュを使わず、プロバイダーで利用できるサーバーの接頭辞を作ります。末尾の __ によりサーバー部分の境界を照合します。63 文字を超える名前が切り詰められるまれな場合は、引き続き汎用の処理に進みます。
    const prefixOf = (server: string): string =>
      sanitizeToolNameForProvider(`mcp__${server}__`);
    // When one server name is a prefix of another after sanitization (e.g.
    // `foo` vs `foo__bar`), a tool of the longer server also startsWith the
    // shorter one's prefix. Match longest-first so the most specific server
    // wins, instead of relying on iteration order.
    //
    // 日本語
    // 正規化後のサーバー名が別のサーバー名の先頭に含まれる場合は、長い方のツール名も短い方の接頭辞に一致します。反復順には頼らず、最も具体的なサーバーが選ばれるよう長い一致から確認します。
    const byPrefixLengthDesc = (a: string, b: string) =>
      prefixOf(b).length - prefixOf(a).length;

    // Candidate servers: everything still configured (regardless of admission
    // state) plus servers removed this session. Longest-prefix-first so the most
    // specific server wins when one name is a prefix of another.
    //
    // 日本語
    // 候補は、受け付けの状態を問わず現在も設定されている全サーバーと、このセッションで削除したサーバーです。一方の名前が他方の接頭辞である場合は、長い方を優先します。
    const candidates = Array.from(
      new Set([
        ...(this.config.getMcpServerNames?.() ?? []),
        ...(this.config.getRecentlyRemovedMcpServers?.() ?? []),
      ]),
    ).sort(byPrefixLengthDesc);
    const serverHit = candidates.find((s) =>
      unknownToolName.startsWith(prefixOf(s)),
    );

    if (!serverHit) {
      // No known server owns this prefix → never configured.
      //
      // 日本語
      // 接頭辞に一致する既知のサーバーがなければ、一度も設定されていません。
      return `Tool "${unknownToolName}" not found: no MCP server providing it is currently configured. If you recently removed or renamed an MCP server, its tools are no longer available.`;
    }

    // Explain WHY the owning server's tools aren't loaded, with the matching
    // recovery action for each admission gate.
    //
    // 日本語
    // サーバーのツールが読み込まれていない理由を示し、受け付け時の判定に応じた復旧手順を案内します。
    switch (this.config.getMcpServerUnavailableReason?.(serverHit)) {
      case 'removed':
        return `Tool "${unknownToolName}" is unavailable: the MCP server "${serverHit}" was removed during this session, so its tools were unloaded. Re-add it to your settings to use this tool again.`;
      case 'not_allowed':
        return `Tool "${unknownToolName}" is unavailable: the MCP server "${serverHit}" is not in the allow-list (mcp.allowed / --allowed-mcp-server-names), so its tools are not loaded. Add it to mcp.allowed to use this tool.`;
      case 'excluded':
        return `Tool "${unknownToolName}" is unavailable: the MCP server "${serverHit}" is excluded (mcp.excluded), so its tools are not loaded. Remove it from mcp.excluded to use this tool.`;
      case 'pending_approval':
        return `Tool "${unknownToolName}" is unavailable: the MCP server "${serverHit}" is awaiting approval, so its tools are not loaded. Approve it (run /mcp) to use this tool.`;
      default:
        // Configured and admitted — a genuine "tool not found".
        //
        // 日本語
        // サーバーが設定され受け付け済みなら、該当するツールが本当に見つからない状態です。
        return `Tool "${unknownToolName}" not found on MCP server "${serverHit}". The server may be disconnected, still starting up, or the tool was renamed.`;
    }
  }

  /** Suggests similar tool names using Levenshtein distance. （レーベンシュタイン距離で類似するツール名を提示します。） */
  private getToolSuggestion(unknownToolName: string, topN = 3): string {
    const allToolNames = this.toolRegistry
      .getAllToolNames()
      .filter((name) => this.toolRegistry.isToolDeclared?.(name) ?? true);

    const matches = allToolNames.map((toolName) => ({
      name: toolName,
      distance: levenshtein.get(unknownToolName, toolName),
    }));

    matches.sort((a, b) => {
      const aIsPrefix = unknownToolName.startsWith(a.name);
      const bIsPrefix = unknownToolName.startsWith(b.name);
      if (aIsPrefix !== bIsPrefix) {
        return aIsPrefix ? -1 : 1;
      }
      return a.distance - b.distance;
    });

    const topNResults = matches.slice(0, topN);

    if (topNResults.length === 0) {
      return '';
    }

    const suggestedNames = topNResults
      .map((match) => `"${match.name}"`)
      .join(', ');

    if (topNResults.length > 1) {
      return ` Did you mean one of: ${suggestedNames}?`;
    } else {
      return ` Did you mean ${suggestedNames}?`;
    }
  }

  private async resolveToolCallBridgeRequest(
    request: ToolCallRequestInfo,
    signal: AbortSignal,
  ): Promise<SchedulerToolCallRequestInfo> {
    if (
      signal.aborted ||
      canonicalToolName(request.name) !== ToolNames.TOOL_CALL
    ) {
      return request;
    }

    const permissionManager = this.config.getPermissionManager?.();
    if (permissionManager) {
      let bridgeEnabled: boolean;
      try {
        bridgeEnabled = await permissionManager.isToolEnabled(
          ToolNames.TOOL_CALL,
        );
      } catch (error) {
        if (signal.aborted) {
          return request;
        }
        const message = error instanceof Error ? error.message : String(error);
        return {
          ...request,
          bridgeResolutionError: {
            error: new Error(`${DEFERRED_TOOL_CALL_REFUSAL_PREFIX}${message}`),
            type: ToolErrorType.UNHANDLED_EXCEPTION,
          },
        };
      }
      if (signal.aborted || !bridgeEnabled) {
        return request;
      }
    } else if (
      (this.config.getPermissionsDeny?.() ?? []).some(
        (name) =>
          canonicalToolName(name).toLowerCase().trim() === ToolNames.TOOL_CALL,
      )
    ) {
      // Leave the wrapper intact so the legacy pre-registry deny check sees
      // the same normalized tool_call name as a direct invocation.
      //
      // 日本語
      // 従来のレジストリ参照前の拒否判定が、直接の呼び出しと同じ正規化済みの tool_call を見られるように、外側の呼び出しを保持します。
      return request;
    }

    const resolution = await runInRequestGoalContext(request, () =>
      resolveDeferredToolCall(this.toolRegistry, request.args, {
        // Match prepareTools's depth-gated AgentTool policy.
        //
        // 日本語
        // prepareTools と同じ、入れ子の深さに応じた AgentTool のポリシーを使います。
        maxSubagentDepth: this.config.getMaxSubagentDepth(),
      }),
    );
    if ('error' in resolution) {
      return {
        ...request,
        bridgeResolutionError: {
          error: resolution.error,
          type: resolution.errorType,
        },
      };
    }

    // The pre-schedule gates saw the wrapper, so apply the owner's policy to
    // the resolved target before execution.
    //
    // 日本語
    // スケジュール前の判定では外側の呼び出しを確認したため、実行前に解決した対象ツールにも所有元のポリシーを適用します。
    if (
      this.isToolExecutionAllowed &&
      !this.isToolExecutionAllowed(resolution.tool.name)
    ) {
      return {
        ...request,
        bridgeResolutionError: {
          error: new Error(
            `Tool "${resolution.tool.name}" is not permitted by this agent's tool policy (execution allowlist or disallowedTools blocklist).`,
          ),
          type: ToolErrorType.EXECUTION_DENIED,
        },
      };
    }

    return {
      ...request,
      name: resolution.tool.name,
      args: resolution.arguments,
      modelFacingName: request.name,
      modelFacingArgs: request.args,
    };
  }

  schedule(
    request: ToolCallRequestInfo | ToolCallRequestInfo[],
    signal: AbortSignal,
    runtimeView?: RuntimeContentGeneratorView,
  ): Promise<void> {
    const owner = captureHookExecutionOwner(this.config);
    const sessionId = this.config.getSessionId();
    if (this.isRunning() || this.isScheduling) {
      if (signal.aborted) {
        return Promise.reject(new Error('Tool call cancelled while in queue.'));
      }
      return new Promise((resolve, reject) => {
        const abortHandler = () => {
          // Find and remove the request from the queue
          //
          // 日本語
          // 待ち行列から要求を探して取り除きます。
          const index = this.requestQueue.findIndex(
            (item) => item.request === request,
          );
          if (index > -1) {
            this.requestQueue.splice(index, 1);
            reject(new Error('Tool call cancelled while in queue.'));
          }
        };

        signal.addEventListener('abort', abortHandler, { once: true });

        this.requestQueue.push({
          request,
          signal,
          runtimeView,
          owner,
          sessionId,
          resolve: () => {
            signal.removeEventListener('abort', abortHandler);
            resolve();
          },
          reject: (reason?: Error) => {
            signal.removeEventListener('abort', abortHandler);
            reject(reason);
          },
        });
      });
    }
    return this.scheduleWithOwner(
      request,
      signal,
      runtimeView,
      owner,
      sessionId,
    );
  }

  /**
   * Leave an abandoned batch on this instance and move its queue to a fresh
   * scheduler. The queue keeps its identity for queued abort listeners.
   *
   * 日本語
   * 処理を途中で断念した一括処理はこのインスタンスに残し、待ち行列だけを新しいスケジューラーへ移します。待機中の中止リスナーが参照できるよう、待ち行列のオブジェクトは同じものを使います。
   */
  handoffAfterAbandonment(
    request: ToolCallRequestInfo | ToolCallRequestInfo[],
    createReplacement: (
      nestedCallIds: ReadonlySet<string>,
    ) => CoreToolScheduler,
  ): void {
    if (
      this.retired ||
      this.activeRequest !== request ||
      (!this.isScheduling && !this.isRunning())
    ) {
      return;
    }
    const replacement = createReplacement(
      new Set(this.nestedToolCalls.map(({ request }) => request.callId)),
    );
    this.retired = true;
    this.activeRequest = undefined;
    replacement.requestQueue = this.requestQueue;
    replacement.validationRetryCounts = new Map(this.validationRetryCounts);
    replacement.drainRequestQueueIfIdle();
  }

  private scheduleWithOwner(
    request: ToolCallRequestInfo | ToolCallRequestInfo[],
    signal: AbortSignal,
    runtimeView: RuntimeContentGeneratorView | undefined,
    owner: HookExecutionOwner | undefined,
    sessionId: string,
  ): Promise<void> {
    this.activeRequest = request;
    this.activeSessionId = sessionId;
    const items = Array.isArray(request) ? request : [request];
    for (const item of items) this.hookOwners.set(item.callId, owner);
    return runWithHookExecutionOwner(owner, () =>
      this._schedule(request, signal, runtimeView),
    ).catch((error: unknown) => {
      for (const item of items) {
        this.hookOwners.delete(item.callId);
        this.preToolUseContexts.delete(item.callId);
        this.nestedHookContexts.delete(item.callId);
        this.failureContextsForParent.delete(item.callId);
      }
      throw error;
    });
  }

  private drainRequestQueueIfIdle(): void {
    if (this.retired || this.isScheduling || this.isRunning()) {
      return;
    }
    this.activeRequest = undefined;
    this.activeSessionId = undefined;
    if (this.requestQueue.length === 0) return;
    const next = this.requestQueue.shift()!;
    this.scheduleWithOwner(
      next.request,
      next.signal,
      next.runtimeView,
      next.owner,
      next.sessionId,
    )
      .then(next.resolve)
      .catch(next.reject);
  }

  /**
   * Removes all validation retry counters for the given tool. Keys are
   * "<toolName>:<errorMessage>", so a plain `Map.delete(toolName)` would not
   * match anything.
   *
   * 日本語
   * 指定のツールの検証の再試行カウンターをすべて削除します。キーは "<toolName>:<errorMessage>" のため、Map.delete(toolName) だけでは一致しません。
   */
  private clearRetryCountsForTool(toolName: string): void {
    const prefix = `${toolName}:`;
    for (const key of this.validationRetryCounts.keys()) {
      if (key.startsWith(prefix)) {
        this.validationRetryCounts.delete(key);
      }
    }
  }

  /**
   * Increments the retry counter for a (tool, errorMessage) pair and prunes any
   * other error counters for the same tool, so a different failure on the same
   * tool restarts the count rather than tripping the loop threshold. Shared by
   * the truncated-Edit rejection path and the schema-validation failure path so
   * both feed the same RETRY LOOP DETECTED detector.
   *
   * 日本語
   * ツールと errorMessage の組の再試行回数を増やし、同じツールのほかのエラーのカウンターを除きます。同じツールでも失敗の種類が変われば数え直すので、誤ってループの閾値に達しません。打ち切られた Edit を拒否する経路と、スキーマ検証が失敗する経路が共有し、同じ RETRY LOOP DETECTED の判定に渡します。
   */
  private recordRetryableToolError(
    toolName: string,
    errorMessage: string,
  ): number {
    const errorKey = `${toolName}:${errorMessage}`;
    const count = (this.validationRetryCounts.get(errorKey) ?? 0) + 1;
    for (const key of this.validationRetryCounts.keys()) {
      if (key.startsWith(`${toolName}:`) && key !== errorKey) {
        this.validationRetryCounts.delete(key);
      }
    }
    this.validationRetryCounts.set(errorKey, count);
    return count;
  }

  private async _schedule(
    request: ToolCallRequestInfo | ToolCallRequestInfo[],
    signal: AbortSignal,
    runtimeView?: RuntimeContentGeneratorView,
  ): Promise<void> {
    if (runtimeView) {
      const items = Array.isArray(request) ? request : [request];
      for (const item of items) {
        this.runtimeContentGeneratorViews.set(item.callId, runtimeView);
      }
      try {
        return await runWithRuntimeContentGenerator(runtimeView, () =>
          this._schedule(request, signal),
        );
      } catch (error) {
        for (const item of items) {
          this.runtimeContentGeneratorViews.delete(item.callId);
        }
        throw error;
      }
    }
    this.isScheduling = true;
    let preparedBatch: BatchAbortState | undefined;
    try {
      if (this.isRunning()) {
        throw new Error(
          'Cannot schedule new tool calls while other tool calls are actively running (executing or awaiting approval).',
        );
      }
      const requestsToProcess = await Promise.all(
        dedupeRequestsByCallId(
          Array.isArray(request) ? request : [request],
        ).map((item) =>
          this.resolveToolCallBridgeRequest(
            {
              ...item,
              args: structuredClone(item.args),
            },
            signal,
          ),
        ),
      );
      // args are cloned at intake: callers pass args that may alias the
      // model-emitted functionCall part stored in chat history, and
      // _executeToolCallBody later rewrites PATH_ARG_KEYS on request.args in
      // place. Without the clone those rewrites would leak into history and skew
      // the (name, args) fingerprints that duplicate-replay detection
      // derives from it.
      //
      // 日本語
      // 受け付け時に args を複製します。呼び出し元が渡した args は、チャット履歴に保存したモデルの functionCall の要素と同じオブジェクトの場合があります。後続の _executeToolCallBody は request.args の PATH_ARG_KEYS をその場で書き換えるため、複製しないと履歴まで変わり、再送の重複検出が取り出す名前と引数の指紋がずれます。
      const planModeEntryBoundaryIndex = findPlanModeEntryBatchBoundaryIndex(
        requestsToProcess.map((item) => canonicalToolName(item.name)),
      );

      // Prune validation retry state per-tool, not wholesale. Keys are
      // "<toolName>:<errorMessage>"; retain counters only for tools actually
      // present in the current batch. Keeping every tracked tool's counters
      // whenever any current request matched caused stale counts for
      // unrelated tools to survive and fire RETRY LOOP DETECTED prematurely
      // the next time those tools were used.
      //
      // 日本語
      // 検証の再試行状態は、現在の一括処理にあるツールの "<toolName>:<errorMessage>" のカウンターだけを保持します。どれか一つが現在の要求に一致するたび全ツールのカウンターを残すと、無関係なツールに古い回数が残り、次に使った際に RETRY LOOP DETECTED を早く出しすぎます。
      if (this.validationRetryCounts.size > 0) {
        const currentToolNames = new Set(requestsToProcess.map((r) => r.name));
        for (const key of [...this.validationRetryCounts.keys()]) {
          const sep = key.indexOf(':');
          const toolName = sep === -1 ? key : key.slice(0, sep);
          if (!currentToolNames.has(toolName)) {
            this.validationRetryCounts.delete(key);
          }
        }
      }

      const newToolCalls: ToolCall[] = [];
      const retryErrorsRecordedInBatch = new Map<string, number>();
      const recordBatchRetryableToolError = (
        toolName: string,
        errorMessage: string,
      ): number => {
        const key = `${toolName}:${errorMessage}`;
        const existingCount = retryErrorsRecordedInBatch.get(key);
        if (existingCount !== undefined) {
          for (const trackedKey of this.validationRetryCounts.keys()) {
            if (trackedKey.startsWith(`${toolName}:`)) {
              this.validationRetryCounts.delete(trackedKey);
            }
          }
          this.validationRetryCounts.set(key, existingCount);
          return existingCount;
        }
        const count = this.recordRetryableToolError(toolName, errorMessage);
        retryErrorsRecordedInBatch.set(key, count);
        return count;
      };
      // Per-batch abort-listener state. Shared by every callId added in
      // this `_schedule` invocation. The listener drains scheduler-local
      // Maps on a real abort (walk-away-during-awaiting_approval), and is
      // automatically released by `releaseBatchListenerIfDrained` from
      // inside `finalizeToolSpan` when the batch's last live callId
      // drains — keeping listener growth bounded across long sessions
      // even when batches mix synchronous and awaiting_approval flows
      // (#4321 review-3 wenshao Critical).
      //
      // 日本語
      // 一括処理の中止リスナーは、この _schedule で追加したすべての callId が共有します。承認を待ったまま離れた場合など、実際に中止した際にスケジューラー内のマップを片付けます。一括処理の最後の callId が終わると、finalizeToolSpan 内の releaseBatchListenerIfDrained が自動で解除します。同期的に終わる処理と awaiting_approval になる処理が混在する長時間のセッションでも、リスナーの数が増え続けません（#4321 レビュー 3、wenshao の Critical）。
      const batchState: BatchAbortState = {
        signal,
        onAbort: () => this.drainSpansForBatch(batchState.callIds),
        callIds: new Set<string>(),
        preparing: true,
      };
      preparedBatch = batchState;
      signal.addEventListener('abort', batchState.onAbort, { once: true });

      type PreparedCall = {
        request: SchedulerToolCallRequestInfo;
        tool: AnyDeclarativeTool;
      };
      const cancelCall = (
        request: ToolCallRequestInfo,
        tool?: AnyDeclarativeTool,
      ): ToolCall => ({
        status: 'cancelled',
        request,
        response: createCancelledResponse(
          request,
          'Tool call cancelled before execution.',
          'not_started',
        ),
        ...(tool ? { tool } : {}),
        durationMs: 0,
      });
      const preparationError = (
        request: ToolCallRequestInfo,
        error: unknown,
        tool?: AnyDeclarativeTool,
      ): ToolCall => {
        if (signal.aborted) return cancelCall(request, tool);
        const normalizedError =
          error instanceof Error ? error : new Error(String(error));
        return {
          status: 'error',
          request,
          response: createErrorResponse(
            request,
            normalizedError,
            (error as { errorType?: ToolErrorType } | undefined)?.errorType ??
              ToolErrorType.UNHANDLED_EXCEPTION,
            'not_started',
          ),
          ...(tool ? { tool } : {}),
          durationMs: 0,
        };
      };
      const prepareToolCall = async (
        requestIndex: number,
        reqInfo: SchedulerToolCallRequestInfo,
      ): Promise<ToolCall | PreparedCall> => {
        let resolvedTool: AnyDeclarativeTool | undefined;
        try {
          if (signal.aborted) return cancelCall(reqInfo);
          if (
            planModeEntryBoundaryIndex !== undefined &&
            requestIndex !== planModeEntryBoundaryIndex
          ) {
            return {
              status: 'error',
              request: reqInfo,
              response: createErrorResponse(
                reqInfo,
                new Error(PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE),
                ToolErrorType.EXECUTION_DENIED,
                'not_started',
              ),
              durationMs: 0,
            };
          }

          if (reqInfo.bridgeResolutionError) {
            let bridgeError = reqInfo.bridgeResolutionError.error;
            // Route invalid-envelope bridge errors through the same
            // validation-retry tracking as build() failures so a persistent
            // malformed tool_call loop still receives the early stop
            // directive instead of riding to the coarser guards.
            //
            // 日本語
            // 取り次ぎの外側の形式が不正な場合も、build() の失敗と同じ検証の再試行を追跡します。不正な tool_call が繰り返されたら、より大きな範囲を扱う判定まで放置せず、早期に停止する指示を返します。
            if (
              reqInfo.bridgeResolutionError.type ===
              ToolErrorType.INVALID_TOOL_PARAMS
            ) {
              const count = recordBatchRetryableToolError(
                reqInfo.name,
                bridgeError.message,
              );
              if (count >= VALIDATION_RETRY_LOOP_THRESHOLD) {
                bridgeError = new Error(
                  `${bridgeError.message}${RETRY_LOOP_STOP_DIRECTIVE}`,
                );
              }
            }
            return {
              status: 'error',
              request: reqInfo,
              response: createErrorResponse(
                reqInfo,
                bridgeError,
                reqInfo.bridgeResolutionError.type,
                'not_started',
              ),
              durationMs: 0,
            };
          }

          const canonicalName = canonicalToolName(reqInfo.name);
          if (
            this.config.getToolMode?.() === ToolMode.CodeModeOnly &&
            reqInfo.executionOrigin?.kind !== 'fixed_policy' &&
            !isCodeModeToolCallAllowed(canonicalName, reqInfo.source ?? 'model')
          ) {
            return {
              status: 'error',
              request: reqInfo,
              response: createErrorResponse(
                reqInfo,
                new Error(
                  `Tool "${reqInfo.name}" is unavailable on this CodeModeOnly call surface.`,
                ),
                ToolErrorType.EXECUTION_DENIED,
                'not_started',
              ),
              durationMs: 0,
            };
          }

          // Check if the tool is excluded due to permissions/environment restrictions
          // This check should happen before registry lookup to provide a clear permission error
          //
          // 日本語
          // 権限や環境の制限でツールを除外していないか調べます。分かりやすい権限エラーを返すため、レジストリを調べる前に判定します。
          const eagerTool = this.toolRegistry.getTool?.(canonicalName);
          const isTrustedEagerTool =
            eagerTool !== undefined &&
            this.schedulerOptions.isTrustedTool?.(eagerTool) === true;
          const pm = this.config.getPermissionManager?.();
          const toolAliases = this.config
            .getToolRegistry?.()
            ?.getPermissionAliases?.(canonicalName);
          const mcpIdentity = this.config
            .getToolRegistry?.()
            ?.getMcpToolIdentity?.(canonicalName);
          const permissionEnabled =
            pm && !isTrustedEagerTool
              ? await pm.isToolEnabled(canonicalName, toolAliases, mcpIdentity)
              : true;
          if (signal.aborted) return cancelCall(reqInfo, resolvedTool);
          if (pm && !permissionEnabled) {
            const matchingRule = pm.findMatchingDenyRule({
              toolName: canonicalName,
              toolAliases,
              mcpIdentity,
            });
            let permissionErrorMessage: string;
            if (matchingRule) {
              permissionErrorMessage = `Qwen Code requires permission to use "${reqInfo.name}", but that permission was declined. Matching deny rule: "${matchingRule}".`;
            } else if (
              // The legacy `coreTools` allowlist (`--core-tools` / settings
              // `tools.core`) keeps its hard-disable semantic: an unlisted
              // core tool is never registered (#9827). Attribute the miss
              // to the real knob — neither `permissions.allow` (pure
              // auto-approval since #10075) nor `tools.eager` (which only
              // defers) can reject a call here, so a rejection without a
              // deny rule points at the coreTools list. The optional call
              // keeps scoped PermissionManager shims (installed via `as
              // unknown as PermissionManager`, e.g.
              // memory-scoped-agent-config.ts) from throwing until they
              // grow the delegation.
              //
              // 日本語
              // 従来の coreTools 許可リスト（--core-tools または設定の tools.core）は、一覧にない組み込みツールを登録せず無効にします（#9827）。permissions.allow は #10075 以降、自動承認のみを扱い、tools.eager は公開を遅らせるだけです。ここで拒否ルールなしに拒否したなら、実際の原因として coreTools を示します。呼び出しを任意にし、memory-scoped-agent-config.ts などの範囲付き PermissionManager の代替実装が、この処理の委譲を実装するまでも例外にならないようにします。
              typeof pm.isToolDisabledByCoreToolsAllowList === 'function' &&
              pm.isToolDisabledByCoreToolsAllowList(canonicalName)
            ) {
              permissionErrorMessage = `"${reqInfo.name}" is not listed in the active core tools allowlist (--core-tools or settings tools.core), so the tool is not available. Add it to the core tools list to re-enable it.`;
            } else {
              permissionErrorMessage = `Qwen Code requires permission to use "${reqInfo.name}", but that permission was declined.`;
            }
            return {
              status: 'error',
              request: reqInfo,
              response: createErrorResponse(
                reqInfo,
                new Error(
                  canonicalName === ToolNames.TOOL_CALL
                    ? `${DEFERRED_TOOL_CALL_REFUSAL_PREFIX}${permissionErrorMessage}`
                    : permissionErrorMessage,
                ),
                ToolErrorType.EXECUTION_DENIED,
                'not_started',
              ),
              durationMs: 0,
            };
          }

          // Legacy fallback: check getPermissionsDeny() when PM is not available
          //
          // 日本語
          // PermissionManager がない場合に使う従来の代替処理です。getPermissionsDeny() を確認します。
          if (!pm && !isTrustedEagerTool) {
            const excludeTools =
              this.config.getPermissionsDeny?.() ?? undefined;
            if (excludeTools && excludeTools.length > 0) {
              const normalizedToolName = canonicalName.toLowerCase().trim();
              const excludedMatch = excludeTools.find(
                (excludedTool) =>
                  excludedTool.toLowerCase().trim() === normalizedToolName,
              );
              if (excludedMatch) {
                const permissionErrorMessage = `Qwen Code requires permission to use ${excludedMatch}, but that permission was declined.`;
                return {
                  status: 'error',
                  request: reqInfo,
                  response: createErrorResponse(
                    reqInfo,
                    new Error(
                      canonicalName === ToolNames.TOOL_CALL
                        ? `${DEFERRED_TOOL_CALL_REFUSAL_PREFIX}${permissionErrorMessage}`
                        : permissionErrorMessage,
                    ),
                    ToolErrorType.EXECUTION_DENIED,
                    'not_started',
                  ),
                  durationMs: 0,
                };
              }
            }
          }

          const toolInstance = await runInRequestGoalContext(reqInfo, () =>
            this.toolRegistry.ensureTool(canonicalName),
          );
          resolvedTool = toolInstance;
          if (signal.aborted) return cancelCall(reqInfo, resolvedTool);
          if (!toolInstance) {
            // Tool is not in registry and not excluded - likely hallucinated or typo
            //
            // 日本語
            // レジストリになく除外もしていないツールです。存在しないツールをモデルが生成したか、名前の入力違いが考えられます。
            const errorMessage = await runInRequestGoalContext(reqInfo, () =>
              this.getToolNotFoundMessage(reqInfo.name),
            );
            if (signal.aborted) return cancelCall(reqInfo, resolvedTool);
            return {
              status: 'error',
              request: reqInfo,
              response: createErrorResponse(
                reqInfo,
                new Error(errorMessage),
                ToolErrorType.TOOL_NOT_REGISTERED,
                'not_started',
              ),
              durationMs: 0,
            };
          }

          // Reject file-modifying calls whose arguments arrived incomplete, to
          // prevent writing partial content even when repair made the params
          // schema-valid. Keyed on the fact rather than on the diagnosis: a
          // correct "this was not a max_tokens cut" verdict must withdraw the
          // misleading note without disarming this guard (#12970).
          //
          // 日本語
          // ファイルを変更する呼び出しの引数が不完全なら拒否します。補修した引数がスキーマを満たしても、途中までの内容を書き込まないためです。拒否する条件は引数の不完全さです。max_tokens で打ち切られたわけではない場合は誤った案内だけを除き、この保護は維持します（#12970）。
          if (
            (reqInfo.wasOutputTruncated || reqInfo.hadIncompleteArguments) &&
            toolInstance.kind === Kind.Edit
          ) {
            const truncated = reqInfo.wasOutputTruncated === true;
            const rejectionMessage = truncated
              ? TRUNCATION_EDIT_REJECTION
              : INCOMPLETE_ARGS_EDIT_REJECTION;
            const count = recordBatchRetryableToolError(
              reqInfo.name,
              rejectionMessage,
            );
            // The budget note is appended after the rejectionMessage key was
            // recorded, for the same reason as the directive below: the
            // numbers vary call-to-call, so folding them into the key would
            // reset the retry count at every truncation (#16417).
            // The "size each part" guidance is emitted only when the usage
            // corroborates the cut (used ≥ half the limit) — a provider can
            // cut far below the configured ceiling (#16417's own DeepSeek
            // case: cut near 3K against a 64K ceiling), and telling the
            // model to size parts "well under 64K" when 95% of that budget
            // was never spent licenses a retry an order of magnitude too
            // large (#16417 R1-2).
            //
            // 日本語
            // 使用量と上限の案内は rejectionMessage のキーを記録した後で付け足します。数値は呼び出しごとに異なるので、キーに含めると打ち切られるたびに再試行回数がリセットされます（#16417）。
            // 各部分の大きさの目安は、使用量が上限の半分以上で、打ち切りの原因を裏付ける場合だけ示します。プロバイダーによっては設定上限を大きく下回る段階で打ち切ります。#16417 の DeepSeek の例は、上限 64K に対し約 3K です。この場合に 64K を十分に下回る大きさと案内しても、予算の 95% を使う前に切れているので、再試行が桁違いに大きくなります（#16417 R1-2）。
            const budget = reqInfo.outputBudgetAtTruncation;
            const usageCorroboratesCut =
              budget !== undefined &&
              budget.usedTokens >= budget.limitTokens / 2;
            const budgetNote =
              truncated && budget
                ? ` This response used ${budget.usedTokens} of the ` +
                  `${budget.limitTokens}-token output limit.` +
                  (usageCorroboratesCut
                    ? ` No single response can carry the whole file — size ` +
                      `each part well under that limit.`
                    : '')
                : '';
            // The directive is appended after the rejectionMessage key was
            // recorded: recordRetryableToolError prunes the tool's other keys,
            // so folding the directive into the key would reset the count at
            // the threshold. And the incomplete-args arm must not reuse
            // RETRY_LOOP_STOP_DIRECTIVE: this guard rejects before
            // buildInvocation, so validation never ran and "failed validation
            // ... re-examine the tool schema" would misdiagnose the cause.
            //
            // 日本語
            // 停止の指示は rejectionMessage のキーを記録した後に追記します。recordRetryableToolError は同じツールのほかのキーを除くため、指示をキーに混ぜると閾値に達した時点で回数をリセットしてしまいます。引数が不完全な場合には RETRY_LOOP_STOP_DIRECTIVE を再利用しません。buildInvocation より前に拒否しておりスキーマ検証を行っていないため、検証失敗としてスキーマの確認を求めると原因を誤って伝えます。
            const truncationError = new Error(
              count >= VALIDATION_RETRY_LOOP_THRESHOLD
                ? `${rejectionMessage}${
                    truncated
                      ? TRUNCATION_RETRY_LOOP_DIRECTIVE
                      : INCOMPLETE_ARGS_RETRY_LOOP_DIRECTIVE
                  }`
                : `${rejectionMessage}${budgetNote}`,
            );
            return {
              status: 'error',
              request: reqInfo,
              tool: toolInstance,
              response: createErrorResponse(
                reqInfo,
                truncationError,
                truncated
                  ? ToolErrorType.OUTPUT_TRUNCATED
                  : ToolErrorType.INVALID_TOOL_PARAMS,
                'not_started',
              ),
              durationMs: 0,
            };
          }
          return { request: reqInfo, tool: toolInstance };
        } catch (error) {
          return preparationError(reqInfo, error, resolvedTool);
        }
      };
      const finishToolCall = (
        { request: reqInfo, tool: toolInstance }: PreparedCall,
        hook: Awaited<ReturnType<CoreToolScheduler['requestPreToolUse']>>,
      ): ToolCall => {
        if (signal.aborted) return cancelCall(reqInfo, toolInstance);
        if (hook) {
          const terminal = this.applyPreToolUse(reqInfo, toolInstance, hook);
          if (terminal) return terminal;
        }

        // Omni media-policy protocol gate (before buildInvocation, so the
        // merged arguments still go through the tool's native schema and
        // business validation):
        // - model/client-origin calls of a media-policy tool require
        //   modelAccess.enabled, are rejected when they explicitly name a
        //   lockedArguments key, and get defaultArguments/lockedArguments
        //   merged in;
        // - a fixed_policy origin on a NON-media-policy tool is rejected
        //   (defense in depth: a forged origin must not become a
        //   permission bypass for Shell/Edit/MCP tools);
        // - a missing origin fails closed as model.
        //
        // 日本語
        // マルチモーダルのメディアポリシーの判定です。buildInvocation より前に適用し、統合後の引数をツール自身のスキーマと処理上の条件で検証します。
        // モデルやクライアントが発行したメディアポリシーツールの呼び出しには、modelAccess.enabled が必要です。lockedArguments のキーを明示的に指定した場合は拒否し、defaultArguments と lockedArguments を統合します。
        // メディアポリシーの対象外のツールで fixed_policy の発行元を受け付けず、ツールの権限を維持します。発行元がなければ、安全側に倒してモデルからの呼び出しとして扱います。
        const policyGate = evaluateMediaPolicyToolCall({
          config: this.config,
          tool: toolInstance,
          args: reqInfo.args,
          executionOrigin: reqInfo.executionOrigin,
        });
        if (policyGate.outcome === 'reject') {
          return {
            status: 'error',
            request: reqInfo,
            tool: toolInstance,
            response: createErrorResponse(
              reqInfo,
              new Error(policyGate.message),
              policyGate.reason === 'invalid_params'
                ? ToolErrorType.INVALID_TOOL_PARAMS
                : ToolErrorType.EXECUTION_DENIED,
              'not_started',
            ),
            durationMs: 0,
          };
        }

        const refusal = this.schedulerOptions.refuseToolCall?.({
          ...reqInfo,
          args: policyGate.args,
        });
        if (refusal !== undefined) {
          return {
            status: 'error',
            request: reqInfo,
            tool: toolInstance,
            response: createErrorResponse(
              reqInfo,
              new Error(refusal),
              ToolErrorType.EXECUTION_DENIED,
              'not_started',
            ),
            durationMs: 0,
          };
        }

        const invocationOrError = runInRequestGoalContext(reqInfo, () =>
          this.buildInvocation(
            toolInstance,
            policyGate.args,
            reqInfo.callId,
            reqInfo.prompt_id,
            reqInfo.executionOrigin?.kind === 'client',
          ),
        );
        if (signal.aborted) return cancelCall(reqInfo, toolInstance);
        if (invocationOrError instanceof Error) {
          // A target reached through tool_call reports its own validation
          // error; name it so the model does not blame the envelope.
          //
          // 日本語
          // tool_call が解決した対象ツールは自身の検証エラーを返します。モデルが取り次ぎ自体の失敗と誤解しないよう、対象の名前を示します。
          const targetMessage =
            reqInfo.modelFacingName !== undefined
              ? describeBridgedArgumentError(
                  reqInfo.name,
                  invocationOrError.message,
                )
              : invocationOrError.message;
          // Attach guidance that matches the actual cause. Both flags mean
          // the arguments arrived incomplete; only the first means the
          // output token limit did it, and claiming max_tokens when the
          // response's own usage disproves a cut is what drove the futile
          // identical retries in #12970.
          //
          // 日本語
          // 実際の原因に合う案内を追加します。どちらのフラグも引数が不完全なことを示しますが、最初のフラグだけが出力トークン上限を原因とします。応答自身の使用量から打ち切りではないと分かる場合に max_tokens と案内すると、#12970 のように同じ無駄な再試行を繰り返します。
          const paramGuidance = reqInfo.wasOutputTruncated
            ? TRUNCATION_PARAM_GUIDANCE
            : reqInfo.hadIncompleteArguments
              ? INCOMPLETE_ARGS_PARAM_GUIDANCE
              : undefined;
          const displayError = paramGuidance
            ? new Error(`${targetMessage} ${paramGuidance}`)
            : reqInfo.modelFacingName !== undefined
              ? new Error(targetMessage)
              : invocationOrError;

          // Track validation retry for loop detection. Counts accumulate per
          // (tool, error message) pair so a different validation mistake on
          // the same tool starts fresh rather than tripping the threshold.
          //
          // 日本語
          // 検証の再試行を、ツールとエラーメッセージの組ごとに数えて、ループを検出します。同じツールでも検証の失敗が変わったら最初から数え、誤って閾値に達しないようにします。
          const count = recordBatchRetryableToolError(
            reqInfo.name,
            getSchemaValidationRetryMessage(invocationOrError.message),
          );

          const finalError =
            count >= VALIDATION_RETRY_LOOP_THRESHOLD
              ? new Error(`${targetMessage}${RETRY_LOOP_STOP_DIRECTIVE}`)
              : displayError;

          return {
            status: 'error',
            request: reqInfo,
            tool: toolInstance,
            response: createErrorResponse(
              reqInfo,
              finalError,
              ToolErrorType.INVALID_TOOL_PARAMS,
              'not_started',
            ),
            durationMs: 0,
          };
        }
        // Reset all validation retry counters for this tool since it passed validation
        //
        // 日本語
        // 検証を通過したので、このツールの検証の再試行カウンターをすべてリセットします。
        this.clearRetryCountsForTool(reqInfo.name);

        return {
          status: 'validating',
          request: reqInfo,
          tool: toolInstance,
          invocation: invocationOrError,
          startTime: Date.now(),
        };
      };

      const canParallelizePreToolUse = (
        request: ToolCallRequestInfo,
        tool: AnyDeclarativeTool,
      ) =>
        tool.kind !== Kind.Execute &&
        isToolCallConcurrencySafe(
          request.name,
          tool.kind,
          request.args,
          request.source,
        );
      const groups = partitionByConcurrencySafety(
        [...requestsToProcess.entries()],
        ([, request]) => {
          if (
            planModeEntryBoundaryIndex !== undefined ||
            request.bridgeResolutionError
          ) {
            return false;
          }
          const tool = this.toolRegistry.getTool?.(
            canonicalToolName(request.name),
          );
          return tool !== undefined && canParallelizePreToolUse(request, tool);
        },
      );
      const maxConcurrency = getToolConcurrencyLimit();
      const requestHook = ({ request, tool }: PreparedCall) =>
        this.requestPreToolUse(request, tool, batchState, signal);
      for (const group of groups) {
        for (
          let offset = 0;
          offset < group.calls.length;
          offset += maxConcurrency
        ) {
          const prepared: Array<ToolCall | PreparedCall> = [];
          for (const [index, request] of group.calls.slice(
            offset,
            offset + maxConcurrency,
          )) {
            prepared.push(await prepareToolCall(index, request));
          }
          // Dispatch only after the group's identity checks. Keep validation and
          // verdict application in request order, independent of hook latency.
          //
          // 日本語
          // グループ全体の識別情報を確認した後にだけ起動します。フックにかかった時間にかかわらず、検証と判定結果の適用を要求順に行います。
          const hooks =
            prepared.length > 1 &&
            prepared.every(
              (call) =>
                'status' in call ||
                canParallelizePreToolUse(call.request, call.tool),
            )
              ? await Promise.allSettled(
                  prepared.map((call) =>
                    'status' in call ? undefined : requestHook(call),
                  ),
                )
              : undefined;
          for (const [index, call] of prepared.entries()) {
            if ('status' in call) {
              newToolCalls.push(call);
              continue;
            }
            const hook = hooks?.[index];
            try {
              if (hook?.status === 'rejected') throw hook.reason;
              newToolCalls.push(
                finishToolCall(
                  call,
                  hook ? hook.value : await requestHook(call),
                ),
              );
            } catch (error) {
              newToolCalls.push(
                preparationError(call.request, error, call.tool),
              );
            }
          }
        }
      }

      // A call that failed validation after its PreToolUse hook already has
      // a tool span; end it with the outcome.
      //
      // 日本語
      // PreToolUse フックの後で検証に失敗した呼び出しには、ツールのトレース区間がすでにあります。結果を設定して終了します。
      for (const toolCall of newToolCalls) {
        const span = this.toolSpans.get(toolCall.request.callId);
        if (!span || toolCall.status === 'validating') continue;
        if (toolCall.status === 'cancelled') {
          setToolSpanCancelled(span);
        } else if (toolCall.status === 'error') {
          setToolSpanFailure(
            span,
            TOOL_FAILURE_KIND_TOOL_EXCEPTION,
            toolCall.response.error?.message ?? 'Tool call failed validation.',
          );
        }
        this.finalizeToolSpan(toolCall.request.callId);
      }

      this.toolCalls = this.toolCalls.concat(newToolCalls);
      for (const toolCall of newToolCalls) {
        this.callIdToPostToolBatchSignal.set(toolCall.request.callId, signal);
      }
      const postToolBatchParentCallId = newToolCalls.findLast(
        (toolCall) => toolCall.status === 'validating',
      )?.request.callId;
      this.postToolBatchEnabledForBatch = false;
      this.postToolBatchSpanCallId = undefined;
      try {
        this.postToolBatchEnabledForBatch =
          !this.config.getDisableAllHooks() &&
          (this.config.hasHooksForEvent?.('PostToolBatch') ?? false);
        if (this.postToolBatchEnabledForBatch) {
          this.postToolBatchSpanCallId = postToolBatchParentCallId;
        }
      } catch (configError) {
        // Fail safe: completion will attempt the hook once. Preserve the
        // potential parent so a transient configuration failure cannot let
        // its span end early.
        //
        // 日本語
        // 構成の取得が一時的に失敗しても、完了時に一度フックを試すため、親になる可能性があるトレース区間を早く閉じないようにします。
        this.postToolBatchEnabledForBatch = true;
        this.postToolBatchSpanCallId = postToolBatchParentCallId;
        if (!this.postToolBatchConfigWarned) {
          this.postToolBatchConfigWarned = true;
          debugLogger.warn(
            'PostToolBatch hook detection failed; deferring span as a precaution:',
            configError,
          );
        }
      }
      this.notifyToolCallsUpdate();

      // A PermissionRequest hook's replacement input re-enters this loop as
      // a rebuilt call that carries that hook's one-time allow; it is not
      // fired again, so a call takes at most two rounds.
      //
      // 日本語
      // PermissionRequest フックが入力を置き換えた場合は、そのフックによる一回限りの許可を引き継いで呼び出しを再構築し、ループへ戻ります。フックは再実行しないので、一つの呼び出しは最大二周です。
      const permissionRequestGrants = new Map<string, unknown[]>();
      for (const toolCall of newToolCalls) {
        if (toolCall.status !== 'validating') {
          continue;
        }

        const { request: reqInfo, invocation } = toolCall;
        const canonicalName = canonicalToolName(reqInfo.name);
        const toolSpan = this.openToolSpan(reqInfo, toolCall.tool, batchState);
        // The user must confirm a PreToolUse 'ask' or a Mod's own ask; no
        // permission rule, approval mode or PermissionRequest hook may approve
        // it instead.
        //
        // 日本語
        // PreToolUse の ask や Mod 自身の確認要求には、ユーザーの回答が必要です。権限ルール、承認モード、PermissionRequest フックで代わりに承認してはいけません。
        let preToolUseAsk = this.preToolUseAsks.get(reqInfo.callId);
        let modAsk: string | undefined;

        try {
          if (
            this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
          ) {
            continue;
          }

          // =================================================================
          // L3→L4→L5 Permission Flow
          // =================================================================
          //
          // 日本語
          // L3 → L4 → L5 の権限判定

          // Fixed-policy orchestrator calls skip the interactive permission
          // flow entirely: no PermissionManager ask/deny evaluation, no
          // confirmation dialog, no plan/auto classification. The remaining
          // guards still hold — PM tool-enablement ran at schedule time,
          // origin/descriptor pairing was enforced before buildInvocation,
          // and PreToolUse hooks fired (a hook deny or ask failed the call
          // closed) before validation.
          //
          // A host-trusted tool instance takes the same bypass, except when a
          // PreToolUse hook asked for confirmation: that ask is the user's and
          // still needs an answer.
          //
          // 日本語
          // 固定ポリシーが実行する呼び出しは、対話の承認経路を通りません。スケジュール時の PermissionManager によるツールの有効化、buildInvocation より前の発行元とツール記述の照合、検証前の PreToolUse は適用します。フックが拒否した場合や確認を求めた場合は、安全側に倒して失敗にします。
          //
          // ホストが信頼したツールのインスタンスにも同じ扱いを適用します。PreToolUse が確認を求めた場合は、ユーザーの回答が必要です。
          if (
            reqInfo.executionOrigin?.kind === 'fixed_policy' ||
            (this.schedulerOptions.isTrustedTool?.(toolCall.tool) === true &&
              !preToolUseAsk)
          ) {
            this.setToolCallOutcome(
              reqInfo.callId,
              ToolConfirmationOutcome.ProceedAlways,
            );
            this.setStatusInternal(reqInfo.callId, 'scheduled');
            continue;
          }

          // ---- L3→L4: Shared permission flow ----
          //
          // 日本語
          // L3 から L4 までの共通の権限判定
          let toolParams = invocation.params as Record<string, unknown>;
          const flowResult = await runInRequestGoalContext(reqInfo, () =>
            evaluatePermissionFlow(
              this.config,
              invocation,
              canonicalName,
              toolParams,
              signal,
            ),
          );
          if (
            this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
          ) {
            continue;
          }
          const modToolCheck = this.schedulerOptions.modToolCheck;
          if (modToolCheck) {
            const isReadOnly =
              canonicalName === ToolNames.SHELL
                ? flowResult.defaultPermission === 'allow'
                : CONCURRENCY_SAFE_KINDS.has(toolCall.tool.kind);
            const approver = !this.canPromptForPreToolUseAsk()
              ? undefined
              : this.config.isInteractive() ||
                  this.config.getExperimentalZedIntegration()
                ? 'person'
                : 'host';
            const decision = await runInRequestGoalContext(reqInfo, () =>
              modToolCheck(
                {
                  tool: canonicalName,
                  input: structuredClone(toolParams),
                  tool_use_id: reqInfo.callId,
                  ...(approver && { approver }),
                  ...(isReadOnly && { isReadOnly: true as const }),
                },
                {
                  decision:
                    flowResult.finalPermission === 'default'
                      ? 'ask'
                      : flowResult.finalPermission,
                  ...(flowResult.denyMessage
                    ? { reason: flowResult.denyMessage }
                    : {}),
                },
                signal,
              ),
            );
            if (
              this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
            ) {
              continue;
            }
            if (!['allow', 'ask', 'deny'].includes(decision.decision)) {
              throw new Error('Invalid Mod tool.check decision.');
            }
            if (flowResult.finalPermission !== 'deny') {
              if (decision.decision === 'deny') {
                flowResult.finalPermission = 'deny';
                flowResult.denyMessage =
                  decision.reason?.trim() ||
                  `Tool "${reqInfo.name}" is denied by a Mod.`;
              } else if (decision.decision === 'ask') {
                if (flowResult.finalPermission === 'allow')
                  flowResult.finalPermission = 'ask';
                if (decision.plugin !== undefined && !preToolUseAsk) {
                  modAsk = preToolUseAsk = decision.reason?.trim()
                    ? `Mod ${decision.plugin}: ${decision.reason.trim()}`
                    : `Mod ${decision.plugin} requested confirmation before running ${reqInfo.name}.`;
                  this.preToolUseAsks.set(reqInfo.callId, preToolUseAsk);
                }
              }
            }
          }
          const {
            defaultPermission,
            finalPermission,
            pmForcedAsk,
            pmCtx,
            denyMessage,
            requiresUserInteraction,
          } = flowResult;

          // ---- L5: Final decision based on permission + ApprovalMode ----
          //
          // 日本語
          // 権限と ApprovalMode に基づく L5 の最終判定
          const approvalMode = this.config.getApprovalMode();
          const isPlanMode = approvalMode === ApprovalMode.PLAN;
          const isPlanShellCall =
            isPlanMode &&
            (canonicalName === ToolNames.SHELL ||
              canonicalName === ToolNames.MONITOR);
          const isExitPlanModeTool = canonicalName === ToolNames.EXIT_PLAN_MODE;
          const isEnterPlanModeTool =
            canonicalName === ToolNames.ENTER_PLAN_MODE;

          const forceAutoReviewForAllow =
            approvalMode === ApprovalMode.AUTO &&
            shouldRequireAutoModeReviewForAllow(
              invocation,
              pmCtx,
              canonicalName,
              this.config,
            );
          const confirmationPermission = getEffectivePermissionForConfirmation(
            finalPermission,
            forceAutoReviewForAllow,
          );

          if (finalPermission === 'allow' && forceAutoReviewForAllow) {
            debugLogger.info(
              `Auto mode: L4 allow overridden by protected-write guard for ${canonicalName}`,
            );
          }

          if (
            isPlanRequiredTeammateAwaitingApproval(this.config) &&
            finalPermission !== 'deny'
          ) {
            const isExplicitPreApprovalTool =
              isPlanRequiredTeammatePreApprovalAllowedTool(
                canonicalName,
                toolParams,
              );
            const canRunBeforeLeaderApproval =
              !preToolUseAsk &&
              isExplicitPreApprovalTool &&
              (canonicalName === ToolNames.EXIT_PLAN_MODE ||
                canonicalName === ToolNames.TASK_UPDATE ||
                (defaultPermission === 'allow' &&
                  finalPermission === 'allow' &&
                  !forceAutoReviewForAllow));

            if (canRunBeforeLeaderApproval) {
              this.setToolCallOutcome(
                reqInfo.callId,
                ToolConfirmationOutcome.ProceedAlways,
              );
              this.setStatusInternal(reqInfo.callId, 'scheduled');
              continue;
            }

            const message =
              getPlanRequiredTeammatePreApprovalMessage(canonicalName);
            this.setStatusInternal(
              reqInfo.callId,
              'error',
              createErrorResponse(
                reqInfo,
                new Error(message),
                ToolErrorType.EXECUTION_DENIED,
                'not_started',
              ),
            );
            setToolSpanFailure(
              toolSpan,
              TOOL_FAILURE_KIND_PLAN_MODE_BLOCKED,
              TOOL_SPAN_STATUS_PLAN_MODE_BLOCKED,
            );
            this.finalizeToolSpan(reqInfo.callId);
            continue;
          }

          if (finalPermission === 'deny') {
            // Hard deny: security violation or PM explicit deny
            //
            // 日本語
            // セキュリティ違反または PermissionManager の明示的な拒否は、必ず拒否します。
            this.setStatusInternal(
              reqInfo.callId,
              'error',
              createErrorResponse(
                reqInfo,
                new Error(denyMessage ?? `Tool "${reqInfo.name}" is denied.`),
                ToolErrorType.EXECUTION_DENIED,
                'not_started',
              ),
            );
            setToolSpanFailure(
              toolSpan,
              TOOL_FAILURE_KIND_PERMISSION_DENIED,
              TOOL_SPAN_STATUS_PERMISSION_DENIED,
            );
            this.finalizeToolSpan(reqInfo.callId);
            continue;
          }

          let planShellAmbientWorkingDirectory: string | undefined;
          if (isPlanShellCall) {
            const directory = toolParams['directory'];
            planShellAmbientWorkingDirectory =
              typeof directory === 'string' && directory.length > 0
                ? undefined
                : this.config.getTargetDir();
            invocation.params = {
              ...structuredClone(invocation.params),
              directory:
                typeof directory === 'string' && directory.length > 0
                  ? directory
                  : planShellAmbientWorkingDirectory,
            };
            toolParams = invocation.params as Record<string, unknown>;
          }

          const planShellDecision = isPlanShellCall
            ? await runInRequestGoalContext(reqInfo, () =>
                evaluatePlanModeShellPolicy({
                  config: this.config,
                  toolName: canonicalName,
                  requestArgs: reqInfo.args,
                  invocationParams: toolParams,
                  permissionContext: pmCtx,
                  ambientWorkingDirectory: planShellAmbientWorkingDirectory,
                  signal,
                }),
              )
            : ({ classification: 'not-applicable' } as const);
          if (
            this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
          ) {
            continue;
          }
          const rejectPlanShell = (message: string) => {
            this.setStatusInternal(reqInfo.callId, 'error', {
              ...createErrorResponse(
                reqInfo,
                new Error(message),
                ToolErrorType.EXECUTION_DENIED,
                'not_started',
              ),
              resultDisplay: message,
            });
            setToolSpanFailure(
              toolSpan,
              TOOL_FAILURE_KIND_PLAN_MODE_BLOCKED,
              TOOL_SPAN_STATUS_PLAN_MODE_BLOCKED,
            );
            this.finalizeToolSpan(reqInfo.callId);
          };

          if (planShellDecision.classification !== 'not-applicable') {
            const initialPlanShellError = await runInRequestGoalContext(
              reqInfo,
              () =>
                validatePlanModeShellContext({
                  config: this.config,
                  decision: planShellDecision,
                  requestArgs: reqInfo.args,
                  invocationParams: invocation.params as Record<
                    string,
                    unknown
                  >,
                  signal,
                }),
            );
            if (
              this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
            ) {
              continue;
            }
            if (initialPlanShellError) {
              rejectPlanShell(initialPlanShellError);
              continue;
            }
          }
          if (planShellDecision.classification === 'write') {
            rejectPlanShell(planShellDecision.writeBlockMessage);
            continue;
          }
          const planShellRequiresConfirmation =
            planShellDecision.classification === 'unknown';

          if (
            finalPermission === 'allow' &&
            !forceAutoReviewForAllow &&
            !planShellRequiresConfirmation &&
            !preToolUseAsk
          ) {
            // Auto-approve: tool is inherently safe (read-only) or PM allows.
            // In AUTO mode, also reset denialTracking so an L4 allow-rule
            // match counts as a successful call and clears any in-flight
            // block streak. Without this, a session sitting at
            // consecutiveBlock=3 would keep auto-approving the allow-ruled
            // call (correct), but the very next call that needed the
            // classifier would still see shouldFallback==='true' and force
            // manual approval — confusing UX given the previous allow-rule
            // call just worked silently.
            //
            // 日本語
            // ツール自体が読み取り専用で安全な場合や PermissionManager が許可した場合は、自動で承認します。
            // AUTO モードでは、L4 の許可ルールに一致した呼び出しも成功として denialTracking をリセットし、連続した拒否の回数を消去します。これがなければ、consecutiveBlock=3 の状態で許可ルールにより承認された直後の呼び出しでも、分類器側は shouldFallback==='true' を見て手動確認を求めるため、ユーザーには挙動が分かりにくくなります。
            if (approvalMode === ApprovalMode.AUTO) {
              const actionFingerprint = getAutoModeActionFingerprint(
                canonicalName,
                toolParams,
                this.config.getCwd(),
              );
              this.config.setAutoModeDenialState(
                recordAllow(
                  this.config.getAutoModeDenialState(),
                  actionFingerprint,
                ),
              );
            }
            this.setToolCallOutcome(
              reqInfo.callId,
              ToolConfirmationOutcome.ProceedAlways,
            );
            this.setStatusInternal(reqInfo.callId, 'scheduled');
            continue;
          }

          // ── L5: AUTO mode three-layer filter ──────────────────────────
          // Fast-paths run BEFORE the fallback check so safe tools (Read,
          // Grep, LS, in-cwd Edit, …) short-circuit even in a denial-streak
          // fallback state — otherwise every trivially safe tool would
          // force manual approval until the user toggles modes.
          //
          // 日本語
          // L5 の AUTO モードの三段階の絞り込み
          // 安全なツール向けの簡略判定は、連続拒否による手動承認への切り替えより前に行います。Read、Grep、LS、作業ディレクトリ内の Edit などは先に判定しないと、ユーザーがモードを切り替えるまで明らかに安全な操作にも手動承認を求めます。
          let autoModeFallback: AutoModeFallbackConfirmation | undefined;
          // Set when the fallback came from the deterministic destructive
          // guard rather than the classifier. Tracked separately from
          // `autoModeFallback` because that record is only built when the
          // outcome carries a message, and because its `reason` is shared with
          // the classifier escalation.
          //
          // 日本語
          // 分類器ではなく、決められた条件で破壊的操作を止める判定が手動確認へ切り替えた場合の印です。autoModeFallback は結果にメッセージがある場合にだけ作り、reason は分類器による手動確認への切り替えにも使うので、別に追跡します。
          let autoModeFallbackRequiresHuman = false;
          if (
            !requiresUserInteraction &&
            !preToolUseAsk &&
            shouldRunAutoModeForCall(approvalMode, canonicalName)
          ) {
            const actionFingerprint = getAutoModeActionFingerprint(
              canonicalName,
              toolParams,
              this.config.getCwd(),
            );
            const { denialState, fallback } = prepareAutoModeFallback(
              this.config,
              actionFingerprint,
            );
            // `buildClassifierContents` retains only the most recent
            // MAX_TRANSCRIPT_MESSAGES messages; ask the chat client for
            // exactly that tail rather than triggering a
            // `structuredClone` of the whole session on every non-
            // fast-path AUTO call.
            //
            // 日本語
            // buildClassifierContents が保持するのは直近の MAX_TRANSCRIPT_MESSAGES 件です。その件数だけをチャットクライアントに要求し、簡略化できない AUTO の呼び出しのたびに全セッションを structuredClone しないようにします。
            const llmClient = this.config.getLlmClient?.();
            const messages =
              llmClient?.getHistoryTail(MAX_TRANSCRIPT_MESSAGES, false) ?? [];
            const trustedUserAnswers =
              llmClient?.getTrustedUserAnswers?.() ?? [];
            const decision = await runInRequestGoalContext(reqInfo, () =>
              evaluateAutoMode({
                ctx: pmCtx,
                pmForcedAsk,
                toolParams,
                messages,
                trustedUserAnswers,
                config: this.config,
                signal,
                skipClassifierReason: fallback.fallback
                  ? fallback.reason
                  : undefined,
              }),
            );
            if (
              this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
            ) {
              continue;
            }

            const outcome = applyAutoModeDecision(
              decision,
              this.config,
              denialState,
              actionFingerprint,
            );
            if (
              !this.config.getDisableAllHooks() &&
              shouldFirePermissionDeniedForAutoMode(decision, outcome)
            ) {
              try {
                await runInRequestGoalContext(reqInfo, () =>
                  this.config
                    .getHookSystem?.()
                    ?.firePermissionDeniedEvent(
                      canonicalName,
                      toolParams,
                      reqInfo.callId,
                      getAutoModePermissionDeniedReason(decision),
                      signal,
                      reqInfo.callId,
                    ),
                );
              } catch (hookError) {
                debugLogger.warn(
                  `PermissionDenied hook failed for tool ${reqInfo.callId}: ${hookError instanceof Error ? hookError.message : String(hookError)}`,
                );
              }
            }
            if (
              this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
            ) {
              continue;
            }
            switch (outcome.kind) {
              case 'approved': {
                const automaticApproval = await confirmAutomaticReviewOnAllow(
                  this.config,
                  invocation,
                  signal,
                );
                if (
                  automaticApproval === 'mode-changed' ||
                  automaticApproval === 'requires-human'
                ) {
                  this.setStatusInternal(
                    reqInfo.callId,
                    'error',
                    createErrorResponse(
                      reqInfo,
                      new Error(
                        automaticApproval === 'mode-changed'
                          ? 'Approval mode changed before confirmation. Please retry.'
                          : 'This tool call requires one-time human approval under the current permission rules. Please retry.',
                      ),
                      ToolErrorType.EXECUTION_DENIED,
                      'not_started',
                    ),
                  );
                  setToolSpanFailure(
                    toolSpan,
                    TOOL_FAILURE_KIND_PERMISSION_DENIED,
                    TOOL_SPAN_STATUS_PERMISSION_DENIED,
                  );
                  this.finalizeToolSpan(reqInfo.callId);
                  continue;
                }
                if (automaticApproval === 'cancelled') {
                  this.cancelPreExecutionIfAborted(
                    reqInfo.callId,
                    signal,
                    toolSpan,
                  );
                  continue;
                }
                this.setToolCallOutcome(
                  reqInfo.callId,
                  ToolConfirmationOutcome.ProceedAlways,
                );
                this.setStatusInternal(reqInfo.callId, 'scheduled');
                continue;
              }
              case 'blocked':
                debugLogger.warn(
                  `Auto mode blocked (${outcome.reason}): tool=${canonicalName}, ` +
                    formatDenialStateLog(denialState),
                );
                this.setStatusInternal(
                  reqInfo.callId,
                  'error',
                  createErrorResponse(
                    reqInfo,
                    new Error(outcome.errorMessage),
                    ToolErrorType.EXECUTION_DENIED,
                    'not_started',
                  ),
                );
                setToolSpanFailure(
                  toolSpan,
                  TOOL_FAILURE_KIND_PERMISSION_DENIED,
                  outcome.errorMessage,
                );
                this.finalizeToolSpan(reqInfo.callId);
                continue;
              case 'fallback':
                // Drop through to the manual-approval flow below. The
                // pending dialog tells the user what's being asked;
                // operators see recovery fallbacks in the debug log. A
                // pmForcedAsk fallback isn't an audit-worthy event.
                //
                // 日本語
                // 後続の手動承認へ進みます。保留中のダイアログが確認内容をユーザーに示し、障害からの代替経路はデバッグログで運用者に伝わります。pmForcedAsk による手動承認への移行は監査イベントに記録する対象ではありません。
                autoModeFallbackRequiresHuman =
                  outcome.requiresHumanDecision === true;
                if (
                  outcome.message &&
                  (isDenialFallbackReason(outcome.reason) ||
                    outcome.reason === 'classifier_unavailable')
                ) {
                  this.autoModeFallbackCallIds.add(reqInfo.callId);
                  autoModeFallback = {
                    reason: outcome.reason,
                    message: outcome.message,
                  };
                  debugLogger.warn(
                    `Auto mode fallback to manual approval (${outcome.reason}): ` +
                      formatDenialStateLog(denialState),
                  );
                } else if (
                  (outcome.reason === 'external_write' ||
                    outcome.reason === 'external_directory') &&
                  outcome.message
                ) {
                  this.autoModeFallbackCallIds.add(reqInfo.callId);
                  autoModeFallback = {
                    reason: outcome.reason,
                    message: outcome.message,
                  };
                  debugLogger.warn(
                    `Auto mode fallback to manual approval (${outcome.reason}): target outside workspace.`,
                  );
                } else if (
                  outcome.reason === 'safety_check' &&
                  outcome.requiresHumanDecision === true &&
                  outcome.message
                ) {
                  // A deterministic floor, not a recovery prompt: the dialog
                  // needs the explanation and the hidden always-allow, but the
                  // callId must NOT be armed for a counter reset — approving
                  // one amend is not evidence that the denial streak is over.
                  // The pending-tool sweep and the ACP host already treat it
                  // this way; arming it here reset the counters on this path
                  // only.
                  //
                  // 日本語
                  // 常に適用する決められた制約です。ダイアログには理由を載せ、常に許可する選択肢を隠します。
                  // 一度の修正を承認しただけでは連続拒否が解消したとは判断できないため、この callId ではカウンターをリセットしません。承認待ちのツールをまとめて処理する経路と ACP ホストも同じ扱いです。ここでリセットを有効にすると、この経路だけでカウンターが変わります。
                  autoModeFallback = {
                    reason: outcome.reason,
                    message: outcome.message,
                  };
                }
                break;
              default: {
                const _exhaustive: never = outcome;
                void _exhaustive;
              }
            }
          }

          // finalPermission === 'ask' (or 'default' from PM → treat as ask)
          // apply ApprovalMode overrides.
          // ask_user_question always needs confirmation so the user can answer;
          // it must bypass both YOLO auto-approve and plan-mode blocking.
          //
          // 日本語
          // finalPermission が 'ask' か、PermissionManager の 'default' を ask として扱う場合は、ApprovalMode の上書きを適用します。
          // ask_user_question ではユーザーが答えられるよう、YOLO の自動承認も計画モードの遮断も適用せず、必ず確認します。
          const isAskUserQuestionTool =
            canonicalName === ToolNames.ASK_USER_QUESTION;
          let confirmationDetails: ToolCallConfirmationDetails | undefined;

          if (
            !preToolUseAsk &&
            !needsConfirmation(
              planShellRequiresConfirmation ? 'ask' : confirmationPermission,
              approvalMode,
              canonicalName,
              requiresUserInteraction,
            )
          ) {
            this.setToolCallOutcome(
              reqInfo.callId,
              ToolConfirmationOutcome.ProceedAlways,
            );
            this.setStatusInternal(reqInfo.callId, 'scheduled');
          } else {
            confirmationDetails = await runInRequestGoalContext(reqInfo, () =>
              invocation.getConfirmationDetails(signal),
            );
            if (
              this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
            ) {
              continue;
            }

            if (autoModeFallback) {
              confirmationDetails = decorateAutoModeFallbackConfirmation(
                confirmationDetails,
                autoModeFallback.reason,
                autoModeFallback.message,
              );
            }

            if (planShellDecision.classification !== 'not-applicable') {
              const preDisplayPlanShellError = await runInRequestGoalContext(
                reqInfo,
                () =>
                  validatePlanModeShellContext({
                    config: this.config,
                    decision: planShellDecision,
                    requestArgs: reqInfo.args,
                    invocationParams: invocation.params as Record<
                      string,
                      unknown
                    >,
                    signal,
                  }),
              );
              if (
                this.cancelPreExecutionIfAborted(
                  reqInfo.callId,
                  signal,
                  toolSpan,
                )
              ) {
                continue;
              }
              if (preDisplayPlanShellError) {
                rejectPlanShell(preDisplayPlanShellError);
                continue;
              }
            }

            try {
              confirmationDetails = decoratePlanModeShellConfirmation(
                planShellDecision,
                confirmationDetails,
              );
            } catch {
              if (planShellDecision.classification === 'unknown') {
                rejectPlanShell(planShellDecision.noApprovalMessage);
                continue;
              }
              throw new Error('Unable to prepare shell confirmation.');
            }

            // Plan mode judges the tool's own confirmation shape: the ask
            // rewrite must not turn a blocked MCP call into an approvable
            // `info` dialog.
            //
            // 日本語
            // 計画モードはツール自身が用意した確認の形式で判断します。理由を表示するために形式を書き換える場合も、計画モードの拒否を維持します。
            const planModeDetails = confirmationDetails;
            if (preToolUseAsk) {
              confirmationDetails = withPreToolUseAskReason(
                confirmationDetails,
                preToolUseAsk,
              );
            }

            // ── Centralised rule injection ──────────────────────────────────
            //
            // 日本語
            // ルールの挿入を一か所で行う処理
            injectPermissionRulesIfMissing(confirmationDetails, pmCtx);

            if (
              planShellDecision.classification === 'not-applicable' &&
              isPlanModeBlocked(
                isPlanMode,
                isExitPlanModeTool,
                isAskUserQuestionTool,
                planModeDetails,
                isEnterPlanModeTool,
              )
            ) {
              // SDK and ordinary subagent-like callers should return plans
              // directly; they do not have exit_plan_mode available. Plan-required
              // teammates have a dedicated exit_plan_mode approval path.
              //
              // 日本語
              // SDK や通常のサブエージェントに相当する呼び出し元は exit_plan_mode を使えないため、計画を直接返します。計画の承認が必要なチームメンバーには exit_plan_mode 専用の確認経路があります。
              const isPlanRequiredTeammate =
                !shouldUsePlanOnlyReminderInSubagentContext() &&
                !this.config.getSdkMode();
              const planModeError = new Error(
                `Tool blocked by plan mode: "${reqInfo.name}" is not a read-only tool. ` +
                  `Only read-only tools (read_file, grep_search, glob, ` +
                  `web_fetch, etc.) are allowed in plan mode.` +
                  ` Do NOT retry this tool. ` +
                  (isPlanRequiredTeammate
                    ? `Pivot to read-only alternatives to gather the information you need, then call exit_plan_mode with a plan that covers this tool's purpose.`
                    : `Pivot to read-only alternatives to gather equivalent information, then present your plan directly to the caller.`),
              );
              this.setStatusInternal(reqInfo.callId, 'error', {
                ...createErrorResponse(
                  reqInfo,
                  planModeError,
                  ToolErrorType.EXECUTION_DENIED,
                  'not_started',
                ),
                resultDisplay: 'Plan mode blocked a non-read-only tool call.',
              });
              setToolSpanFailure(
                toolSpan,
                TOOL_FAILURE_KIND_PLAN_MODE_BLOCKED,
                TOOL_SPAN_STATUS_PLAN_MODE_BLOCKED,
              );
              this.finalizeToolSpan(reqInfo.callId);
              continue;
            }

            // AUTO_EDIT mode: auto-approve edit-like and info tools — except
            // a call matching a user `permissions.ask` rule (`pmForcedAsk`),
            // which always asks. Keyed on the rule, not on `ask` in general,
            // so tools whose own default is `ask` (edits) stay auto-approved.
            //
            // 日本語
            // AUTO_EDIT モードは編集系と情報表示のツールを自動承認します。ユーザーの permissions.ask に一致した呼び出し（pmForcedAsk）は常に確認します。ルールの一致を使うので、ツール自身の既定が ask の編集も、通常は引き続き自動承認します。
            if (
              !requiresUserInteraction &&
              !preToolUseAsk &&
              !pmForcedAsk &&
              isAutoEditApproved(approvalMode, confirmationDetails)
            ) {
              this.setToolCallOutcome(
                reqInfo.callId,
                ToolConfirmationOutcome.ProceedAlways,
              );
              this.setStatusInternal(reqInfo.callId, 'scheduled');
              continue;
            }

            /**
             * In non-interactive mode, automatically deny.
             *
             * 日本語
             * 非対話モードでは自動で拒否します。
             */
            const isNonInteractiveDeny =
              !this.config.isInteractive() &&
              !this.config.getExperimentalZedIntegration() &&
              // STREAM_JSON is exempt because a host can answer
              // `can_use_tool` — but that host is programmatic, so it cannot
              // give the human-only confirmation the destructive guard
              // escalated to. Deny here rather than hand it a dialog it is
              // allowed to approve.
              //
              // 日本語
              // STREAM_JSON のホストは can_use_tool に回答できますが、プログラムなので、破壊的操作の判定によって人だけに求めた確認には答えられません。この場合は、ホストが承認できる確認を渡さず拒否します。
              (this.config.getInputFormat() !== InputFormat.STREAM_JSON ||
                autoModeFallbackRequiresHuman);

            if (isNonInteractiveDeny) {
              const errorMessage =
                planShellDecision.classification === 'unknown'
                  ? planShellDecision.noApprovalMessage
                  : modAsk
                    ? `Qwen Code could not ask the user to confirm "${reqInfo.name}" in non-interactive mode, so it was not run. ${modAsk}`
                    : `Qwen Code requires permission to use "${reqInfo.name}", but that permission was declined (non-interactive mode cannot prompt for confirmation).`;
              if (planShellDecision.classification === 'unknown') {
                rejectPlanShell(errorMessage);
                continue;
              }
              this.setStatusInternal(reqInfo.callId, 'error', {
                ...createErrorResponse(
                  reqInfo,
                  new Error(errorMessage),
                  ToolErrorType.EXECUTION_DENIED,
                  'not_started',
                ),
                // No approval mode answers for a hook or Mod that asked a person.
                //
                // 日本語
                // フックや Mod がユーザー本人に確認を求めた場合は、どの承認モードでも本人の回答が必要です。
                ...(!preToolUseAsk && { approvalRequired: true as const }),
              });
              setToolSpanFailure(
                toolSpan,
                TOOL_FAILURE_KIND_NON_INTERACTIVE_DENIED,
                TOOL_SPAN_STATUS_NON_INTERACTIVE_DENIED,
              );
              this.finalizeToolSpan(reqInfo.callId);
              continue;
            }

            const preparedConfirmationDetails = confirmationDetails;

            // Fire PermissionRequest hook before showing the permission dialog.
            // Hooks run before the background-agent auto-deny so they can
            // override the denial with policy-based decisions.
            //
            // 日本語
            // 権限の確認を表示する前に PermissionRequest フックを実行します。バックグラウンドエージェントを自動拒否する前にフックに判断の機会を与え、方針に基づく結果を反映できるようにします。
            const messageBus = this.config.getMessageBus() as
              | MessageBus
              | undefined;
            const hooksEnabled = !this.config.getDisableAllHooks();

            const permissionRequestGrant = permissionRequestGrants.get(
              reqInfo.callId,
            );
            if ((hooksEnabled && messageBus) || permissionRequestGrant) {
              const permissionMode = String(this.config.getApprovalMode());
              const hookResult: PermissionRequestHookResult =
                permissionRequestGrant
                  ? {
                      hasDecision: true,
                      shouldAllow: true,
                      updatedPermissions: permissionRequestGrant,
                    }
                  : await runInRequestGoalContext(reqInfo, () =>
                      firePermissionRequestHook(
                        messageBus,
                        canonicalName,
                        (reqInfo.args as Record<string, unknown>) || {},
                        permissionMode,
                        undefined,
                        signal,
                        this.hookOwners.get(reqInfo.callId),
                      ),
                    );
              if (
                this.cancelPreExecutionIfAborted(
                  reqInfo.callId,
                  signal,
                  toolSpan,
                )
              ) {
                continue;
              }

              // A deny always applies. An allow never replaces a confirmation
              // the user must give (an interactive tool, a PreToolUse 'ask', or
              // an escalation from the deterministic destructive guard); under
              // an 'ask' it only has a replacement checked, which the user then
              // confirms.
              //
              // 日本語
              // 拒否は常に適用します。対話型ツール、PreToolUse の ask、破壊的操作の判定での手動確認など、ユーザーの回答が必要な場合は、フックによる許可で代替できません。ask のときにフックが入力を置き換えた場合は、その入力を検査してからユーザーへ確認します。
              const allowApplies =
                hookResult.shouldAllow === true &&
                !requiresUserInteraction &&
                !autoModeFallbackRequiresHuman &&
                (!preToolUseAsk ||
                  (hookResult.updatedInput !== undefined &&
                    planShellDecision.classification === 'not-applicable'));
              if (
                hookResult.hasDecision &&
                (!hookResult.shouldAllow || allowApplies)
              ) {
                if (hookResult.shouldAllow) {
                  if (planShellDecision.classification !== 'not-applicable') {
                    const approval = await runInRequestGoalContext(
                      reqInfo,
                      () =>
                        validatePlanModeShellApproval({
                          config: this.config,
                          decision: planShellDecision,
                          requestArgs: reqInfo.args,
                          invocationParams: invocation.params as Record<
                            string,
                            unknown
                          >,
                          signal,
                          outcome: ToolConfirmationOutcome.ProceedOnce,
                          payload: hookResult.updatedInput
                            ? { updatedInput: hookResult.updatedInput }
                            : undefined,
                        }),
                    );
                    if (
                      this.cancelPreExecutionIfAborted(
                        reqInfo.callId,
                        signal,
                        toolSpan,
                      )
                    ) {
                      continue;
                    }
                    if (approval.outcome === ToolConfirmationOutcome.Cancel) {
                      await runInRequestGoalContext(reqInfo, () =>
                        preparedConfirmationDetails.onConfirm(
                          approval.outcome,
                          approval.payload,
                        ),
                      );
                      if (
                        this.cancelPreExecutionIfAborted(
                          reqInfo.callId,
                          signal,
                          toolSpan,
                        )
                      ) {
                        continue;
                      }
                      rejectPlanShell(
                        approval.payload?.cancelMessage ??
                          planShellDecision.noApprovalMessage,
                      );
                      continue;
                    }
                    await runInRequestGoalContext(reqInfo, () =>
                      preparedConfirmationDetails.onConfirm(
                        approval.outcome,
                        approval.payload,
                      ),
                    );
                    if (
                      this.cancelPreExecutionIfAborted(
                        reqInfo.callId,
                        signal,
                        toolSpan,
                      )
                    ) {
                      continue;
                    }
                    this.recordAutoModeFallbackResolution(
                      reqInfo.callId,
                      approval.outcome,
                    );
                    this.setToolCallOutcome(reqInfo.callId, approval.outcome);
                    if (hookResult.updatedPermissions?.length) {
                      this.approvedHookPermissionUpdates.set(
                        reqInfo.callId,
                        hookResult.updatedPermissions,
                      );
                    }
                    this.setStatusInternal(reqInfo.callId, 'scheduled');
                    continue;
                  }
                  // A replacement input is checked from the start of the
                  // permission flow; the original confirmation is dropped.
                  //
                  // 日本語
                  // 入力を置き換えた場合は権限の判定を最初から行い、元の確認は破棄します。
                  if (hookResult.updatedInput) {
                    const rebuilt = this.rebuildWithPermissionRequestInput(
                      reqInfo,
                      toolCall.tool,
                      hookResult.updatedInput,
                      toolSpan,
                    );
                    if (rebuilt) {
                      permissionRequestGrants.set(
                        reqInfo.callId,
                        hookResult.updatedPermissions ?? [],
                      );
                      newToolCalls.push(rebuilt);
                    }
                    continue;
                  }
                  if (
                    invocation.requiresUserInteraction?.() === true ||
                    (invocation.requiresAutoReviewOnAllow?.() === true &&
                      this.config.getApprovalMode() !== approvalMode &&
                      !(
                        approvalMode === ApprovalMode.AUTO &&
                        this.config.getApprovalMode() === ApprovalMode.YOLO
                      ))
                  ) {
                    this.setStatusInternal(
                      reqInfo.callId,
                      'error',
                      createErrorResponse(
                        reqInfo,
                        new Error(
                          invocation.requiresUserInteraction?.()
                            ? 'This tool call requires one-time human approval under the current permission rules. Please retry.'
                            : 'Approval mode changed before confirmation. Please retry.',
                        ),
                        ToolErrorType.EXECUTION_DENIED,
                        'not_started',
                      ),
                    );
                    setToolSpanFailure(
                      toolSpan,
                      TOOL_FAILURE_KIND_PERMISSION_DENIED,
                      TOOL_SPAN_STATUS_PERMISSION_DENIED,
                    );
                    this.finalizeToolSpan(reqInfo.callId);
                    continue;
                  }
                  await runInRequestGoalContext(reqInfo, async () => {
                    if (preparedConfirmationDetails.onAutoConfirm) {
                      await preparedConfirmationDetails.onAutoConfirm(
                        this.config.getApprovalMode(),
                      );
                    } else {
                      await preparedConfirmationDetails.onConfirm(
                        ToolConfirmationOutcome.ProceedOnce,
                      );
                    }
                  });
                  if (
                    this.cancelPreExecutionIfAborted(
                      reqInfo.callId,
                      signal,
                      toolSpan,
                    )
                  ) {
                    continue;
                  }
                  this.recordAutoModeFallbackResolution(
                    reqInfo.callId,
                    ToolConfirmationOutcome.ProceedOnce,
                  );
                  this.setToolCallOutcome(
                    reqInfo.callId,
                    ToolConfirmationOutcome.ProceedOnce,
                  );
                  if (hookResult.updatedPermissions?.length) {
                    this.approvedHookPermissionUpdates.set(
                      reqInfo.callId,
                      hookResult.updatedPermissions,
                    );
                  }
                  this.setStatusInternal(reqInfo.callId, 'scheduled');
                } else {
                  // Hook denied permission - cancel with optional message
                  //
                  // 日本語
                  // フックが権限を拒否したため、任意のメッセージとともにキャンセルします。
                  const cancelPayload = hookResult.denyMessage
                    ? { cancelMessage: hookResult.denyMessage }
                    : undefined;
                  await runInRequestGoalContext(reqInfo, () =>
                    preparedConfirmationDetails.onConfirm(
                      ToolConfirmationOutcome.Cancel,
                      cancelPayload,
                    ),
                  );
                  if (
                    this.cancelPreExecutionIfAborted(
                      reqInfo.callId,
                      signal,
                      toolSpan,
                    )
                  ) {
                    continue;
                  }
                  this.recordAutoModeFallbackResolution(
                    reqInfo.callId,
                    ToolConfirmationOutcome.Cancel,
                  );
                  this.setToolCallOutcome(
                    reqInfo.callId,
                    ToolConfirmationOutcome.Cancel,
                  );
                  this.setStatusInternal(
                    reqInfo.callId,
                    'error',
                    createErrorResponse(
                      reqInfo,
                      new Error(
                        hookResult.denyMessage ||
                          `Permission denied by hook for "${reqInfo.name}"`,
                      ),
                      ToolErrorType.EXECUTION_DENIED,
                      'not_started',
                    ),
                  );
                  setToolSpanFailure(
                    toolSpan,
                    TOOL_FAILURE_KIND_PERMISSION_HOOK_DENIED,
                    TOOL_SPAN_STATUS_PERMISSION_HOOK_DENIED,
                  );
                  this.finalizeToolSpan(reqInfo.callId);
                }
                continue;
              }
            }

            // Background agents can't show interactive prompts.
            // Auto-deny after hooks have had a chance to decide.
            //
            // 日本語
            // バックグラウンドエージェントは対話の確認を表示できません。フックに判断の機会を与えた後で自動拒否します。
            if (this.config.getShouldAvoidPermissionPrompts?.()) {
              const errorMessage =
                planShellDecision.classification === 'unknown'
                  ? planShellDecision.noApprovalMessage
                  : `Tool "${reqInfo.name}" requires permission, but background agents cannot prompt for confirmation. The tool call was denied.`;
              if (planShellDecision.classification === 'unknown') {
                rejectPlanShell(errorMessage);
                continue;
              }
              this.setStatusInternal(
                reqInfo.callId,
                'error',
                createErrorResponse(
                  reqInfo,
                  new Error(errorMessage),
                  ToolErrorType.EXECUTION_DENIED,
                  'not_started',
                ),
              );
              setToolSpanFailure(
                toolSpan,
                TOOL_FAILURE_KIND_BACKGROUND_AGENT_DENIED,
                TOOL_SPAN_STATUS_BACKGROUND_AGENT_DENIED,
              );
              this.finalizeToolSpan(reqInfo.callId);
              continue;
            }

            if (this.schedulerOptions.readOnlyRefusalMessage !== undefined) {
              const refusalMessage =
                this.schedulerOptions.readOnlyRefusalMessage.replaceAll(
                  '__name__',
                  reqInfo.name,
                );
              this.setStatusInternal(
                reqInfo.callId,
                'error',
                createErrorResponse(
                  reqInfo,
                  new Error(refusalMessage),
                  ToolErrorType.EXECUTION_DENIED,
                  'not_started',
                ),
              );
              setToolSpanFailure(
                toolSpan,
                TOOL_FAILURE_KIND_PERMISSION_DENIED,
                TOOL_SPAN_STATUS_PERMISSION_DENIED,
              );
              this.finalizeToolSpan(reqInfo.callId);
              continue;
            }

            // Re-check signal.aborted between the for-loop entry guard and
            // here: `evaluatePermissionFlow`, `getConfirmationDetails`, and
            // `firePermissionRequestHook` are all `await` points that can
            // resolve normally even after the signal aborted. Without this
            // re-check we'd open `awaiting_approval` + a blocked span on
            // an already-aborted signal — drainSpansForBatch (deferred via
            // setTimeout(0)) may have already fired by then, so the new
            // entries would never be drained (#4321 review-3 wenshao
            // Critical).
            //
            // 日本語
            // ループ入口の検査と現在の地点の間で signal.aborted を再度確認します。evaluatePermissionFlow、getConfirmationDetails、firePermissionRequestHook の await は、シグナルが中止した後も普通に完了する場合があります。再検査しないと中止済みのシグナルで awaiting_approval と承認待ちのトレース区間を開きます。setTimeout(0) で遅らせた drainSpansForBatch がすでに動いた後なら、新しい項目は片付きません（#4321 レビュー 3、wenshao の Critical）。
            if (
              this.cancelPreExecutionIfAborted(reqInfo.callId, signal, toolSpan)
            ) {
              continue;
            }

            if (planShellDecision.classification !== 'not-applicable') {
              const finalPreDisplayPlanShellError =
                await runInRequestGoalContext(reqInfo, () =>
                  validatePlanModeShellContext({
                    config: this.config,
                    decision: planShellDecision,
                    requestArgs: reqInfo.args,
                    invocationParams: invocation.params as Record<
                      string,
                      unknown
                    >,
                    signal,
                  }),
                );
              if (
                this.cancelPreExecutionIfAborted(
                  reqInfo.callId,
                  signal,
                  toolSpan,
                )
              ) {
                continue;
              }
              if (finalPreDisplayPlanShellError) {
                rejectPlanShell(finalPreDisplayPlanShellError);
                continue;
              }
            }

            // Allow IDE to resolve confirmation
            //
            // 日本語
            // IDE で確認に回答できるようにします。
            if (
              confirmationDetails.type !== 'edit' ||
              !confirmationDetails.skipIdeDiff
            ) {
              this.openIdeDiffIfEnabled(
                confirmationDetails,
                reqInfo.callId,
                signal,
              );
            }

            const originalOnConfirm = confirmationDetails.onConfirm;
            const invocationContext = getInvocationContext();
            const channelWorkflowOrigin = getChannelWorkflowOrigin();
            const backgroundWorkflowBlocked = isBackgroundWorkflowBlocked();
            let planShellResponseClaimed = false;
            const wrappedConfirmationDetails: ToolCallConfirmationDetails = {
              ...confirmationDetails,
              // When PM has an explicit 'ask' rule, 'always allow' would be
              // ineffective because ask takes priority over allow.
              // Hide the option so users aren't misled.
              //
              // 日本語
              // PermissionManager に明示的な ask のルールがある場合、ask が allow に優先するため、常に許可する操作は効果がありません。ユーザーの誤解を防ぐため、この選択肢を隠します。
              ...(pmForcedAsk || requiresUserInteraction || preToolUseAsk
                ? { hideAlwaysAllow: true }
                : {}),
              onConfirm: async (
                outcome: ToolConfirmationOutcome,
                payload?: ToolConfirmationPayload,
              ) =>
                runWithInvocationContext(
                  invocationContext,
                  async () => {
                    await runInRequestGoalContext(reqInfo, async () => {
                      if (
                        planShellDecision.classification !== 'not-applicable'
                      ) {
                        if (planShellResponseClaimed) return;
                        planShellResponseClaimed = true;
                        const currentCall = this.toolCalls.find(
                          (call) =>
                            call.request.callId === reqInfo.callId &&
                            call.status === 'awaiting_approval',
                        ) as WaitingToolCall | undefined;
                        if (!currentCall) return;
                        const approval = await validatePlanModeShellApproval({
                          config: this.config,
                          decision: planShellDecision,
                          requestArgs: currentCall.request.args,
                          invocationParams: currentCall.invocation
                            .params as Record<string, unknown>,
                          signal,
                          outcome,
                          payload,
                        });
                        await this.handleConfirmationResponse(
                          reqInfo.callId,
                          originalOnConfirm,
                          approval.outcome,
                          signal,
                          approval.payload,
                        );
                        return;
                      }
                      await this.handleConfirmationResponse(
                        reqInfo.callId,
                        originalOnConfirm,
                        outcome,
                        signal,
                        payload,
                      );
                    });
                  },
                  channelWorkflowOrigin,
                  backgroundWorkflowBlocked,
                ),
            };
            this.setStatusInternal(
              reqInfo.callId,
              'awaiting_approval',
              wrappedConfirmationDetails,
            );

            // Open blocked_on_user span as a child of the tool span — covers
            // the entire awaiting_approval phase, including any
            // ModifyWithEditor side trip (#3731 Phase 2). Finalized in
            // handleConfirmationResponse / autoApproveCompatiblePendingTools
            // / the global-abort catch block above.
            //
            // 日本語
            // ツールのトレース区間の子として blocked_on_user の区間を開始します。ModifyWithEditor で一時的にエディターへ移る場合も含め、awaiting_approval の全体を計測します（#3731 フェーズ 2）。handleConfirmationResponse、autoApproveCompatiblePendingTools、または前段の全体中止の catch で終了します。
            const blockedSpan = startToolBlockedOnUserSpan(toolSpan, {
              tool_name: canonicalName,
              call_id: reqInfo.callId,
            });
            this.blockedSpans.set(reqInfo.callId, blockedSpan);

            // Fire permission_prompt notification hook
            //
            // 日本語
            // permission_prompt の通知フックを実行します。
            if (hooksEnabled && messageBus) {
              fireNotificationHook(
                messageBus,
                `Qwen Code needs your permission to use ${reqInfo.name}`,
                NotificationType.PermissionPrompt,
                'Permission needed',
                undefined,
                this.hookOwners.get(reqInfo.callId),
              )
                .then(({ terminalSequence }) => {
                  if (terminalSequence) {
                    this.schedulerOptions.onPermissionPromptTerminalSequence?.(
                      terminalSequence,
                    );
                  }
                })
                .catch((error) => {
                  debugLogger.warn(
                    `Permission prompt notification hook failed: ${error instanceof Error ? error.message : String(error)}`,
                  );
                });
            }
          }
        } catch (error) {
          if (signal.aborted) {
            this.setStatusInternal(
              reqInfo.callId,
              'cancelled',
              'Tool call cancelled by user.',
              'not_started',
            );
            // If this tool was waiting on the user, end the blocked span
            // as aborted before the tool span itself.
            //
            // 日本語
            // このツールがユーザーを待っていた場合は、ツール自身の区間より先に承認待ちのトレース区間を中止として閉じます。
            this.finalizeBlockedSpan(reqInfo.callId, 'aborted', 'system');
            setToolSpanCancelled(toolSpan);
            this.finalizeToolSpan(reqInfo.callId);
            continue;
          }

          // Errors thrown from getConfirmationDetails() may carry a
          // structured ToolErrorType via an `errorType` instance
          // field (see StructuredToolError in
          // tools/priorReadEnforcement.ts). When present, surface
          // that code instead of collapsing every confirmation-time
          // failure into UNHANDLED_EXCEPTION.
          //
          // 日本語
          // getConfirmationDetails() が投げたエラーには、インスタンスの errorType に構造化した ToolErrorType がある場合があります。tools/priorReadEnforcement.ts の StructuredToolError を参照してください。このコードがあればその値を報告し、確認時のすべての失敗を UNHANDLED_EXCEPTION にまとめないようにします。
          const explicitErrorType = (
            error as { errorType?: ToolErrorType } | undefined
          )?.errorType;
          this.setStatusInternal(
            reqInfo.callId,
            'error',
            createErrorResponse(
              reqInfo,
              error instanceof Error ? error : new Error(String(error)),
              explicitErrorType ?? ToolErrorType.UNHANDLED_EXCEPTION,
              'not_started',
            ),
          );
          // Non-aborted catch is a system error (e.g. getConfirmationDetails
          // threw). 'error' decision keeps it distinct from user 'cancel'
          // counts in dashboards.
          //
          // 日本語
          // シグナルが中止していない場合に catch へ到達したら、getConfirmationDetails の例外など、システムのエラーです。判断を 'error' にし、ダッシュボードでユーザーの 'cancel' と区別します。
          this.finalizeBlockedSpan(reqInfo.callId, 'error', 'system');
          setToolSpanFailure(
            toolSpan,
            TOOL_FAILURE_KIND_TOOL_EXCEPTION,
            error instanceof Error ? error.message : String(error),
          );
          this.finalizeToolSpan(reqInfo.callId);
        }
      }
      batchState.preparing = false;
      await this.attemptExecutionOfScheduledCalls(signal);
      void this.checkAndNotifyCompletion().catch((error: unknown) => {
        debugLogger.warn(
          `_schedule completion notification failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    } finally {
      // Listener removal otherwise happens inside `finalizeToolSpan` →
      // `releaseBatchListenerIfDrained` for every callId. Releasing here as
      // well covers a batch whose calls never opened a span, and a throw
      // during preparation, which must not leave the listener pinned.
      //
      // 日本語
      // 通常は finalizeToolSpan から callId ごとに releaseBatchListenerIfDrained を呼び、リスナーを解除します。ここでも解除することで、各呼び出しがトレース区間を開かなかった場合や、準備中に例外を投げた場合にもリスナーが残りません。
      if (preparedBatch) {
        preparedBatch.preparing = false;
        this.releaseIdleBatchListener(preparedBatch);
      }
      this.isScheduling = false;
      this.drainRequestQueueIfIdle();
    }
  }

  async handleConfirmationResponse(
    callId: string,
    originalOnConfirm: (
      outcome: ToolConfirmationOutcome,
      payload?: ToolConfirmationPayload,
    ) => Promise<void>,
    outcome: ToolConfirmationOutcome,
    signal: AbortSignal,
    payload?: ToolConfirmationPayload,
  ): Promise<void> {
    const owner = this.hookOwners.get(callId);
    if (getHookExecutionOwner() !== owner) {
      return runWithHookExecutionOwner(owner, () =>
        this.handleConfirmationResponse(
          callId,
          originalOnConfirm,
          outcome,
          signal,
          payload,
        ),
      );
    }
    const runtimeView = this.runtimeContentGeneratorViews.get(callId);
    if (runtimeView && getRuntimeContentGenerator() !== runtimeView) {
      return runWithRuntimeContentGenerator(runtimeView, () =>
        this.handleConfirmationResponse(
          callId,
          originalOnConfirm,
          outcome,
          signal,
          payload,
        ),
      );
    }
    const toolCall = this.toolCalls.find(
      (c) => c.request.callId === callId && c.status === 'awaiting_approval',
    );

    // Guard: if the tool is no longer awaiting approval (already handled by
    // another confirmation path, e.g. IDE vs CLI race), skip to avoid double
    // processing and potential re-execution.
    //
    // 日本語
    // ツールがすでに承認待ちでなければ処理を飛ばします。IDE と CLI の競合など、別の経路で確認に回答済みの場合に、二重に処理または再実行しないためです。
    if (!toolCall) {
      if (
        this.nestedToolScheduler?.toolCalls.some(
          (call) => call.request.callId === callId,
        )
      ) {
        return this.nestedToolScheduler.handleConfirmationResponse(
          callId,
          originalOnConfirm,
          outcome,
          signal,
          payload,
        );
      }
      return;
    }

    if (goalTurnContext.getStore() !== toolCall.request.goalContext) {
      return runInRequestGoalContext(toolCall.request, () =>
        this.handleConfirmationResponse(
          callId,
          originalOnConfirm,
          outcome,
          signal,
          payload,
        ),
      );
    }

    const claimsAskUserQuestionResponse =
      toolCall.tool instanceof AskUserQuestionTool &&
      (toolCall as WaitingToolCall).confirmationDetails.type ===
        'ask_user_question';
    if (
      claimsAskUserQuestionResponse &&
      this.askUserQuestionResponseClaims.has(callId)
    ) {
      return;
    }
    if (claimsAskUserQuestionResponse) {
      this.askUserQuestionResponseClaims.add(callId);
    }

    try {
      await this._handleConfirmationResponseInner(
        callId,
        toolCall,
        originalOnConfirm,
        outcome,
        signal,
        payload,
      );
    } catch (error) {
      // Defensive: a throw from the confirmation flow (originalOnConfirm,
      // persistPermissionOutcome, autoApproveCompatiblePendingTools,
      // modifyWithEditor, _applyInlineModify, status transitions) would
      // otherwise leave A's blocked + tool spans open until the 30-min
      // TTL fires. Finalize both so the trace shows a deterministic
      // close. finalizeXSpan are idempotent — if the success/cancel
      // path already closed them, these are no-ops.
      //
      // attemptExecutionOfScheduledCalls is NOT covered by this catch
      // (see below). Each sister tool owns and terminalizes failures in
      // executeSingleToolCall, so none can be mis-attributed to A's span.
      //
      // Branch on signal.aborted so a throw caused by the abort signal
      // (e.g. ModifyWithEditor child interrupted by Ctrl+C) lands as
      // 'aborted'/'system' + UNSET status — matching the sister catch
      // in `_schedule:1797` and the dashboard intent of separating
      // user/system aborts from real exceptions (#4321 review-2 wenshao).
      //
      // 日本語
      // 確認の処理で例外を投げる場合に備えます。originalOnConfirm、persistPermissionOutcome、autoApproveCompatiblePendingTools、modifyWithEditor、_applyInlineModify、状態遷移などが失敗すると、対象 A の承認待ちとツールの区間が 30 分の TTL まで開いたままになります。両方を閉じ、トレースの終了を記録します。
      // finalize 系の処理は冪等です。成功やキャンセルの経路ですでに区間を閉じていれば、何もしません。
      //
      // 後続の attemptExecutionOfScheduledCalls はこの catch の外です。同じ一括処理の各ツールは、executeSingleToolCall で自身の失敗を確定し、呼び出し A の区間に誤って記録されません。
      //
      // signal.aborted によって分岐し、Ctrl+C で ModifyWithEditor の子処理を中断した場合など、シグナルによる例外を 'aborted' と 'system'、状態 UNSET として記録します。_schedule:1797 の対応する catch と同じで、ダッシュボードでもユーザーやシステムによる中止を実際の例外と区別します（#4321 レビュー 2、wenshao の指摘）。
      const aborted = signal.aborted;
      if (aborted) {
        this.setStatusInternal(
          callId,
          'cancelled',
          'Tool call cancelled by user.',
          'not_started',
        );
      } else {
        this.setStatusInternal(
          callId,
          'error',
          createErrorResponse(
            toolCall.request,
            error instanceof Error ? error : new Error(String(error)),
            ToolErrorType.UNHANDLED_EXCEPTION,
            'not_started',
          ),
        );
      }
      this.finalizeBlockedSpan(callId, aborted ? 'aborted' : 'error', 'system');
      const toolSpan = this.toolSpans.get(callId);
      if (toolSpan) {
        if (aborted) {
          setToolSpanCancelled(toolSpan);
        } else {
          setToolSpanFailure(
            toolSpan,
            TOOL_FAILURE_KIND_TOOL_EXCEPTION,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      this.finalizeToolSpan(callId);
      // Surface the failure in application logs even though we re-throw.
      // The trace backend captures it via the span, but operators
      // grepping logs by callId would otherwise see nothing if the
      // caller doesn't log the rejection itself (#4321 review-5
      // wenshao Suggestion).
      //
      // 日本語
      // 例外を投げ直す場合も、失敗をアプリケーションのログに残します。トレースの記録先には区間から届きますが、呼び出し側が拒否を記録しなければ、運用者が callId でログを探しても見つかりません（#4321 レビュー 5、wenshao の指摘）。
      debugLogger.warn(
        `handleConfirmationResponse failed for ${callId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    } finally {
      if (claimsAskUserQuestionResponse) {
        this.askUserQuestionResponseClaims.delete(callId);
      }
    }

    // Execution runs outside the confirmation catch so each sister tool's
    // executeSingleToolCall owns its own terminal response and span.
    //
    // 日本語
    // 実行は確認の catch の外で行います。同じ一括処理の各ツールが executeSingleToolCall で、自身の最終応答とトレース区間を管理するためです。
    await this.attemptExecutionOfScheduledCalls(signal);
  }

  private async _handleConfirmationResponseInner(
    callId: string,
    toolCall: ToolCall,
    originalOnConfirm: (
      outcome: ToolConfirmationOutcome,
      payload?: ToolConfirmationPayload,
    ) => Promise<void>,
    outcome: ToolConfirmationOutcome,
    signal: AbortSignal,
    payload?: ToolConfirmationPayload,
  ): Promise<void> {
    const shouldSwitchToDefault =
      outcome === ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault;
    const normalizedOutcome = shouldSwitchToDefault
      ? ToolConfirmationOutcome.ProceedOnce
      : outcome;

    const isCurrentApproval = () =>
      !signal.aborted &&
      this.toolCalls.includes(toolCall) &&
      toolCall.status === 'awaiting_approval';
    const isCurrentCancellation = () =>
      outcome === ToolConfirmationOutcome.Cancel &&
      this.toolCalls.includes(toolCall) &&
      toolCall.status === 'awaiting_approval';
    if (!isCurrentApproval() && !isCurrentCancellation()) return;
    if (!signal.aborted) await originalOnConfirm(normalizedOutcome, payload);
    if (!isCurrentApproval() && !isCurrentCancellation()) return;
    if (shouldSwitchToDefault) {
      this.config.setApprovalMode(ApprovalMode.DEFAULT);
    }
    outcome = normalizedOutcome;

    if (
      outcome === ToolConfirmationOutcome.ProceedAlways ||
      outcome === ToolConfirmationOutcome.ProceedAlwaysProject ||
      outcome === ToolConfirmationOutcome.ProceedAlwaysUser
    ) {
      // Persist permission rules for Project/User scope outcomes
      //
      // 日本語
      // プロジェクトまたはユーザーを対象とする権限の判定結果をルールとして永続化します。
      await persistPermissionOutcome(
        outcome,
        (toolCall as WaitingToolCall).confirmationDetails,
        this.config.getOnPersistPermissionRule?.(),
        this.config.getPermissionManager?.(),
        payload,
        isCurrentApproval,
      );
      if (!isCurrentApproval()) return;
      await this.autoApproveCompatiblePendingTools(
        signal,
        callId,
        isCurrentApproval,
      );
      if (!isCurrentApproval()) return;
    }

    this.setToolCallOutcome(callId, outcome);

    this.recordAutoModeFallbackResolution(callId, outcome);

    if (outcome === ToolConfirmationOutcome.Cancel || signal.aborted) {
      // Use custom cancel message from payload if provided, otherwise use default
      //
      // 日本語
      // payload にカスタムのキャンセルメッセージがあれば使い、なければ既定のメッセージを使います。
      const cancelMessage =
        payload?.cancelMessage || 'User did not allow tool call';
      this.setStatusInternal(callId, 'cancelled', cancelMessage, 'not_started');
      // Tool span is cancelled too — finalize it via setToolSpanCancelled
      // before pulling it out of the map so the status survives end().
      //
      // 日本語
      // ツールのトレース区間もキャンセルします。マップから取り除く前に setToolSpanCancelled を適用し、end() した後も状態が記録に残るようにします。
      const toolSpan = this.toolSpans.get(callId);
      if (toolSpan) {
        setToolSpanCancelled(toolSpan);
      }
      // Explicit user Cancel takes precedence over a concurrent global
      // abort: when both are true, treat it as an explicit cancel so
      // dashboards counting `decision: 'aborted'` aren't polluted by
      // benign user actions that race with shutdown.
      //
      // 日本語
      // グローバルな中止とユーザーの明示的なキャンセルが同時に届く場合は、ユーザーのキャンセルを優先します。シャットダウンと競合した通常のユーザー操作を、ダッシュボードの decision: 'aborted' の集計に混ぜないためです。
      const explicitCancel = outcome === ToolConfirmationOutcome.Cancel;
      this.finalizeBlockedSpan(
        callId,
        explicitCancel ? 'cancel' : 'aborted',
        explicitCancel ? this.getBlockedSource() : 'system',
      );
      this.finalizeToolSpan(callId);
    } else if (outcome === ToolConfirmationOutcome.ModifyWithEditor) {
      const waitingToolCall = toolCall as WaitingToolCall;
      if (
        waitingToolCall.confirmationDetails.type === 'edit' &&
        isModifiableDeclarativeTool(waitingToolCall.tool)
      ) {
        const modifyContext = waitingToolCall.tool.getModifyContext(
          signal,
          callId,
        );
        const editorType = this.getPreferredEditor();
        if (!editorType) {
          // No editor configured: ModifyWithEditor cannot proceed. Log so
          // the silent failure is at least visible in debug telemetry.
          // Do NOT finalize spans here — the tool stays in awaiting_approval
          // and the user can still recover with Cancel or Proceed; their
          // eventual decision closes the spans correctly. Closing them
          // here would make the user's eventual finalize a no-op (Map
          // already cleared) and lose the actual decision/source — same
          // pattern as the autoApprove catch (#4321 review codex P3).
          // The 30-min TTL is the safety net if the user walks away.
          //
          // 日本語
          // エディターが未設定の場合は ModifyWithEditor を続けられません。ユーザーに表示されない失敗を、少なくともデバッグのテレメトリから確認できるようにします。
          // ツールは awaiting_approval のままで、ユーザーが Cancel または Proceed を選べるため、ここでトレース区間を終了しません。先に閉じてマップから項目を取り除くと、ユーザーの最終判断時の終了処理が何もせず、実際の判断とその発生元が記録されません。自動承認の catch と同じ扱いです（#4321、codex のレビュー P3）。ユーザーが回答せず離れた場合は、30 分の TTL が区間を終了します。
          debugLogger.warn(
            `ModifyWithEditor requested for ${callId} but no editor available — tool stays in awaiting_approval; user can recover via Cancel/Proceed`,
          );
          // Tag the tool span so operators can detect this state in
          // production traces without enabling debug logging
          // (#4321 review-2 DeepSeek Critical).
          //
          // 日本語
          // デバッグログを有効にしていなくても、運用者が実運用のトレースでこの状態を見つけられるよう、ツールのトレース区間にタグを付けます（#4321 レビュー 2、DeepSeek の Critical）。
          const toolSpan = this.toolSpans.get(callId);
          if (toolSpan) {
            try {
              toolSpan.setAttributes({
                'qwen-code.tool.modify_with_editor_unavailable': true,
              });
            } catch {
              // OTel errors must not block API behavior.
              //
              // 日本語
              // OTel のエラーで API の処理を妨げてはいけません。
            }
          }
          return;
        }

        this.setStatusInternal(callId, 'awaiting_approval', {
          ...waitingToolCall.confirmationDetails,
          isModifying: true,
        } as ToolCallConfirmationDetails);

        // Normalize shell-escaped paths so the editor receives actual
        // filesystem paths (request.args still holds escaped values since
        // buildInvocation normalizes a structuredClone).
        //
        // 日本語
        // シェル用にエスケープされたパスを正規化し、エディターへ実際のファイルシステムのパスを渡します。buildInvocation は structuredClone した値を正規化するため、request.args にはエスケープされた値が残っています。
        const normalizedArgs = {
          ...waitingToolCall.request.args,
        } as typeof waitingToolCall.request.args;
        for (const key of PATH_ARG_KEYS) {
          if (typeof normalizedArgs[key] === 'string') {
            (normalizedArgs as Record<string, unknown>)[key] = unescapePath(
              String(normalizedArgs[key]).trim(),
            );
          }
        }
        const { updatedParams, updatedDiff } = await modifyWithEditor<
          typeof waitingToolCall.request.args
        >(
          normalizedArgs,
          modifyContext as ModifyContext<typeof waitingToolCall.request.args>,
          editorType,
          signal,
          this.onEditorClose,
        );
        if (!this.setArgsInternal(callId, updatedParams)) return;
        this.setStatusInternal(callId, 'awaiting_approval', {
          ...waitingToolCall.confirmationDetails,
          fileDiff: updatedDiff,
          isModifying: false,
        } as ToolCallConfirmationDetails);
      }
    } else {
      const waitingToolCall = toolCall as WaitingToolCall;
      if (
        isApproveOutcome(outcome) &&
        waitingToolCall.tool instanceof AskUserQuestionTool &&
        waitingToolCall.confirmationDetails.type === 'ask_user_question'
      ) {
        this.config
          .getLlmClient?.()
          ?.recordTrustedUserAnswers(
            callId,
            waitingToolCall.confirmationDetails.questions,
            payload?.answers,
          );
      }
      // If the client provided new content, apply it before scheduling.
      //
      // 日本語
      // クライアントが新しい内容を指定した場合は、スケジュールする前に適用します。
      if (payload?.newContent && toolCall) {
        if (
          !(await this._applyInlineModify(
            toolCall as WaitingToolCall,
            payload,
            signal,
          ))
        ) {
          return;
        }
      }
      this.setStatusInternal(callId, 'scheduled');
      // Proceed: end the blocked span before execution begins. ProceedOnce
      // and the three ProceedAlways* variants all close the awaiting phase.
      // The tool span itself stays open and is finalized in
      // executeSingleToolCall.
      //
      // 日本語
      // 承認された場合は実行開始より前に、ユーザー待ちの区間を閉じます。ProceedOnce と三種類の ProceedAlways 系のいずれも承認待ちを終了します。ツール自身の区間は開いたままにし、executeSingleToolCall で終了します。
      const decision: ToolBlockedDecision =
        outcome === ToolConfirmationOutcome.ProceedOnce
          ? 'proceed_once'
          : 'proceed_always';
      this.finalizeBlockedSpan(callId, decision, this.getBlockedSource());
    }
    // attemptExecutionOfScheduledCalls is invoked by the caller
    // (handleConfirmationResponse, outside its catch) so a sister
    // tool's prelude throw can't be mis-attributed to this callId
    // (#4321 review-9 wenshao Critical).
    //
    // 日本語
    // 呼び出し元の handleConfirmationResponse が、自身の catch の外から attemptExecutionOfScheduledCalls を呼びます。これにより、同じ一括処理の別ツールが前処理で投げた例外を、この callId の失敗として記録しません（#4321 レビュー 9、wenshao の Critical）。
  }

  private recordAutoModeFallbackResolution(
    callId: string,
    outcome: ToolConfirmationOutcome,
  ): void {
    const wasAutoModeFallback = this.autoModeFallbackCallIds.delete(callId);

    // AUTO-mode recovery: when the user manually approves a call that fell
    // back because denialTracking was armed or the classifier was unavailable,
    // clear the counters so subsequent calls return to classifier flow.
    // Ordinary AUTO approvals for ask rules must not clear cumulative totals.
    // Cancel / abort do not reset because the user declined the action.
    //
    // 日本語
    // AUTO モードで denialTracking の連続拒否や分類器の利用不可によって手動承認に切り替わった呼び出しをユーザーが承認したら、カウンターを消して後続の呼び出しを分類器の経路へ戻します。
    // ask のルールを使う通常の AUTO の承認では累積件数を消しません。キャンセルや中止も、ユーザーが操作を断ったためリセットしません。
    if (
      this.config.getApprovalMode() === ApprovalMode.AUTO &&
      wasAutoModeFallback &&
      isApproveOutcome(outcome)
    ) {
      const before = this.config.getAutoModeDenialState();
      const after = recordFallbackApprove(before);
      if (after === before) {
        debugLogger.warn(
          `Auto mode denial counters already clear after fallback approval: ` +
            formatDenialStateLog(before),
        );
        return;
      }
      debugLogger.warn(
        `Auto mode denial counters reset after fallback approval: ` +
          `${formatDenialStateLog(before)} -> ${formatDenialStateLog(after)}`,
      );
      this.config.setAutoModeDenialState(after);
    }
  }

  /**
   * Opens an IDE diff view for edit-type tools when IDE mode is active.
   * The IDE resolution is handled asynchronously — if the user accepts or
   * rejects from the IDE, it triggers handleConfirmationResponse.
   *
   * Uses confirmationDetails.filePath / newContent (the same data shown in
   * CLI diff) rather than ModifyContext so that the IDE diff is always
   * consistent with the CLI and with resolveDiffFromCli.
   *
   * 日本語
   * IDE モードが有効な場合に、編集系ツールの IDE の差分画面を開きます。ユーザーが IDE から承認または拒否した際は、非同期に handleConfirmationResponse を呼び出します。
   * ModifyContext の代わりに、CLI の差分に使う confirmationDetails.filePath と newContent を参照します。IDE の差分を CLI や resolveDiffFromCli と一致させるためです。
   */
  private async openIdeDiffIfEnabled(
    confirmationDetails: ToolCallConfirmationDetails,
    callId: string,
    signal: AbortSignal,
  ) {
    if (
      confirmationDetails.type !== 'edit' ||
      !this.config.getIdeMode() ||
      this.config.getExecutionEnvironment?.()
    ) {
      return;
    }

    let resolution: Awaited<ReturnType<IdeClient['openDiff']>>;
    try {
      const ideClient = await IdeClient.getInstance();
      if (!ideClient.isDiffingEnabled()) return;

      resolution = await ideClient.openDiff(
        confirmationDetails.filePath,
        confirmationDetails.newContent,
      );
    } catch (error) {
      if (!signal.aborted) {
        debugLogger.warn(
          `IDE diff open failed for ${callId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return;
    }

    // Guard: skip if the tool was already handled (e.g. by CLI
    // confirmation).  Without this check, resolveDiffFromCli
    // triggers this handler AND the CLI's onConfirm, causing a
    // race where ProceedOnce overwrites ProceedAlways.
    //
    // 日本語
    // CLI などがすでにツールの確認を処理した場合は飛ばします。この確認がなければ resolveDiffFromCli がこのハンドラーと CLI の onConfirm の両方を実行し、競合で ProceedOnce が ProceedAlways を上書きします。
    const still = this.toolCalls.find(
      (c) => c.request.callId === callId && c.status === 'awaiting_approval',
    );
    if (!still) return;

    if (resolution.status === 'accepted') {
      // When content is unchanged, skip the inline modify path so that
      // the original tool params (e.g. partial old_string for edit tool)
      // are preserved. Mitigate the multi-edit-on-same-file issue (#2702)
      // for the common accept-without-edit case.
      //
      // 日本語
      // 内容に変更がない場合は、元のツール引数（Edit の部分的な old_string など）を保つためにインライン変更を省きます。変更せず承認する一般的なケースで、同じファイルを複数回編集する際の問題（#2702）を緩和します。
      const userEdited =
        resolution.content != null &&
        resolution.content !== confirmationDetails.newContent;
      await this.handleConfirmationResponse(
        callId,
        confirmationDetails.onConfirm,
        ToolConfirmationOutcome.ProceedOnce,
        signal,
        userEdited ? { newContent: resolution.content } : undefined,
      );
    } else {
      await this.handleConfirmationResponse(
        callId,
        confirmationDetails.onConfirm,
        ToolConfirmationOutcome.Cancel,
        signal,
      );
    }
  }

  /**
   * Applies user-provided content changes to a tool call that is awaiting confirmation.
   * This method updates the tool's arguments and refreshes the confirmation prompt with a new diff
   * before the tool is scheduled for execution.
   *
   * 日本語
   * 確認待ちのツール呼び出しへ、ユーザーが指定した内容の変更を適用します。実行をスケジュールする前に、ツールの引数を更新し、新たな差分で確認画面を更新します。
   * @private
   */
  private async _applyInlineModify(
    toolCall: WaitingToolCall,
    payload: ToolConfirmationPayload,
    signal: AbortSignal,
  ): Promise<boolean> {
    const confirmDetails = toolCall.confirmationDetails;
    if (
      confirmDetails.type !== 'edit' ||
      !isModifiableDeclarativeTool(toolCall.tool) ||
      !payload.newContent
    ) {
      return true;
    }

    const currentContent = confirmDetails.originalContent ?? '';
    const modifyContext = toolCall.tool.getModifyContext(
      signal,
      toolCall.request.callId,
    );

    const updatedParams = modifyContext.createUpdatedParams(
      currentContent,
      payload.newContent,
      toolCall.request.args,
    );
    const updatedDiff = Diff.createPatch(
      confirmDetails.filePath,
      currentContent,
      payload.newContent,
      'Current',
      'Proposed',
    );

    if (!this.setArgsInternal(toolCall.request.callId, updatedParams)) {
      return false;
    }
    this.setStatusInternal(toolCall.request.callId, 'awaiting_approval', {
      ...confirmDetails,
      fileDiff: updatedDiff,
    });
    return true;
  }

  private async attemptExecutionOfScheduledCalls(
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await this.executeScheduledCalls(signal);
    } catch (error) {
      if (
        error instanceof ManagedRuntimeOutcomeUnknownError &&
        this.schedulerOptions.onManagedRuntimeOutcomeUnknown
      ) {
        if (this.postToolBatchSpanCallId !== undefined) {
          this.finalizeToolSpan(this.postToolBatchSpanCallId, true);
        }
        this.schedulerOptions.onManagedRuntimeBatchFailed?.(error);
      }
      throw error;
    }
  }

  private async executeScheduledCalls(signal: AbortSignal): Promise<void> {
    // Re-check after each pass for a call that became 'scheduled' meanwhile.
    // Each iteration either drains ≥1 'scheduled' call or returns, so this
    // cannot spin.
    //
    // 日本語
    // 各周回の後に、その間に 'scheduled' になった呼び出しがないか確認します。一周ごとに少なくとも一件の 'scheduled' を処理するか戻るので、空回りはしません。
    while (true) {
      const allCallsFinalOrScheduled = this.toolCalls.every(
        (call) =>
          call.status === 'scheduled' ||
          call.status === 'cancelled' ||
          call.status === 'success' ||
          call.status === 'error',
      );
      if (!allCallsFinalOrScheduled) {
        // Something is still executing or awaiting approval; its own
        // completion path (or handleConfirmationResponse) re-enters here.
        //
        // 日本語
        // 実行中か承認待ちの処理が残っています。その処理の完了経路か handleConfirmationResponse が、再びここを呼びます。
        return;
      }

      const callsToExecute = this.toolCalls.filter(
        (call): call is ScheduledToolCall => call.status === 'scheduled',
      );
      if (callsToExecute.length === 0) {
        return;
      }

      // Partition tool calls into consecutive batches by concurrency safety.
      // Consecutive safe tools are grouped into parallel batches; unsafe
      // tools each form their own sequential batch. Code Mode Bash calls are
      // safe because the model explicitly groups independent calls in code.
      //
      // 日本語
      // 元の順序のまま、並行実行の可否が同じ連続したツール呼び出しをまとめます。安全なツールが続く場合は並行で実行し、そうでないツールは一件ずつ順に実行します。コードモードの Bash は、モデルが独立した呼び出しをコードで明示的にまとめるため並行にできます。
      const batches = partitionToolCalls(
        callsToExecute,
        this.hookReplacedInputCallIds,
      );

      for (const batch of batches) {
        if (batch.concurrent && batch.calls.length > 1) {
          await this.runConcurrently(batch.calls, signal);
          if (this.hasExecutingOrAwaitingApprovalCall()) {
            return;
          }
        } else {
          for (const call of batch.calls) {
            if (
              this.schedulerOptions.beforeToolLaunch &&
              (await this.launchRefused(call))
            ) {
              continue;
            }
            await this.executeSingleToolCall(call, signal);
            if (this.hasExecutingOrAwaitingApprovalCall()) {
              return;
            }
          }
        }
      }
    }
  }

  private async launchRefused(call: ScheduledToolCall): Promise<boolean> {
    const beforeToolLaunch = this.schedulerOptions.beforeToolLaunch;
    if (!beforeToolLaunch || (await beforeToolLaunch(call))) return false;
    const { callId } = call.request;
    this.launchRefusedCallIds.add(callId);
    this.setStatusInternal(
      callId,
      'cancelled',
      'Tool call was not started.',
      'not_started',
    );
    this.finalizeBlockedSpan(callId, 'aborted', 'system');
    const toolSpan = this.toolSpans.get(callId);
    if (toolSpan) {
      setToolSpanCancelled(toolSpan);
    }
    this.finalizeToolSpan(callId);
    return true;
  }

  private hasExecutingOrAwaitingApprovalCall(): boolean {
    return this.toolCalls.some(
      (call) =>
        call.status === 'executing' || call.status === 'awaiting_approval',
    );
  }

  /**
   * Execute multiple tool calls concurrently with a concurrency cap.
   *
   * 日本語
   * 同時実行数の上限を設け、複数のツール呼び出しを並行に実行します。
   */
  private async runConcurrently(
    calls: ScheduledToolCall[],
    signal: AbortSignal,
  ): Promise<void> {
    const maxConcurrency = getToolConcurrencyLimit();
    const executing = new Set<Promise<void>>();
    const admitted: ScheduledToolCall[] = [];
    let failure: { error: unknown } | undefined;
    const launchAdmitted = () => {
      for (const call of admitted.splice(0)) {
        const execution = this.executeSingleToolCall(call, signal)
          .catch((error: unknown) => {
            failure ??= { error };
          })
          .finally(() => {
            executing.delete(execution);
          });
        executing.add(execution);
      }
    };

    for (const call of calls) {
      if (failure) break;
      const refused =
        this.schedulerOptions.beforeToolLaunch &&
        (await this.launchRefused(call));
      if (failure) break;
      if (refused) continue;
      admitted.push(call);
      if (executing.size + admitted.length >= maxConcurrency) {
        launchAdmitted();
        await Promise.race(executing);
      }
    }
    if (!failure) launchAdmitted();
    await Promise.all(executing);
    if (failure) throw failure.error;
  }

  private async executeSingleToolCall(
    toolCall: ToolCall,
    signal: AbortSignal,
  ): Promise<void> {
    if (toolCall.status !== 'scheduled') return;

    if (goalTurnContext.getStore() !== toolCall.request.goalContext) {
      return runInRequestGoalContext(toolCall.request, () =>
        this.executeSingleToolCall(toolCall, signal),
      );
    }

    const scheduledCall = toolCall;
    const { callId, name: toolName } = scheduledCall.request;
    const owner = this.hookOwners.get(callId);
    if (getHookExecutionOwner() !== owner) {
      return runWithHookExecutionOwner(owner, () =>
        this.executeSingleToolCall(toolCall, signal),
      );
    }
    const runtimeView = this.runtimeContentGeneratorViews.get(callId);
    if (runtimeView && getRuntimeContentGenerator() !== runtimeView) {
      return runWithRuntimeContentGenerator(runtimeView, () =>
        this.executeSingleToolCall(toolCall, signal),
      );
    }

    // The tool span is opened in `_schedule` so it covers validating →
    // awaiting_approval → executing in one span. Reuse it here. If it's
    // missing (defensive — shouldn't happen on the happy path), create one
    // so the success path still produces telemetry.
    //
    // 日本語
    // _schedule で開いたツールのトレース区間は、validating から awaiting_approval、executing までをまとめて計測するため、ここで使い続けます。通常の成功経路では存在しますが、ない場合は新しく作り、成功もテレメトリに記録します。
    let toolSpan = this.toolSpans.get(callId);
    if (!toolSpan) {
      // canonicalToolName matches the _schedule path so dashboards
      // grouping by span name don't see two entries for migrated/MCP tools
      // when this defensive fallback fires (#4321 review).
      //
      // 日本語
      // canonicalToolName は _schedule と同じ値を使います。この代替処理が発生しても、名前が移行したツールや MCP ツールを、トレース区間名で集計するダッシュボードが二件に分けないようにします（#4321 のレビュー）。
      const canonical = canonicalToolName(toolName);
      toolSpan = startToolSpan(
        canonical,
        {
          'tool.call_id': callId,
          'gen_ai.tool.call.id': scheduledCall.request.providerCallId ?? callId,
          call_id: callId, // legacy alias — see _schedule for context （旧名の別名。経緯は _schedule を参照）
          tool_name: canonical, // legacy alias — see _schedule for context （旧名の別名。経緯は _schedule を参照）
          ...(scheduledCall.request.parentCallId
            ? {
                'tool.parent_call_id': scheduledCall.request.parentCallId,
              }
            : {}),
          ...(scheduledCall.request.source
            ? { 'tool.source': scheduledCall.request.source }
            : {}),
        },
        scheduledCall.tool.description,
        scheduledCall.request.prompt_id,
      );
      this.toolSpans.set(callId, toolSpan);
    }
    try {
      await withFixedPolicyHookStop(
        (reason) => {
          if (
            signal.aborted ||
            !this.toolCalls.some(
              (call) =>
                call.request === scheduledCall.request &&
                call.status === 'executing',
            )
          ) {
            return false;
          }
          if (!this.hookStopReasons.has(callId)) {
            this.hookStopReasons.set(callId, reason);
          }
          return true;
        },
        () =>
          runInToolSpanContext(toolSpan, () =>
            this._executeToolCallBody(scheduledCall, signal, toolSpan),
          ),
      );
    } catch (error) {
      // _executeToolCallBody records the span outcome only AFTER its main
      // try/catch is entered: ERROR or CANCELLED, while success remains
      // UNSET. Throws from the prelude — for example getMessageBus — happen
      // BEFORE the `scheduled → executing` transition, so the span would end
      // UNSET with no failure_kind AND the tool call would stay in
      // `scheduled` forever (checkAndNotifyCompletion never sees a
      // terminal state). Set failure status + error response here so
      // the finalizeToolSpan in `finally` produces meaningful
      // telemetry and the scheduler can complete (#4321 review-7
      // silent-failure-hunter HIGH-2; review-8 wenshao Critical
      // dropped the `status === 'executing'` guard the previous
      // attempt used — `setStatusInternal` already no-ops on
      // terminal states, so the unconditional call covers both
      // `scheduled` and `executing` prelude-throw paths).
      //
      // 日本語
      // _executeToolCallBody がトレース区間（span）の結果を記録するのは、本体の try/catch に入った後だけです
      // （ERROR または CANCELLED。成功時は UNSET のまま）。前処理（例: getMessageBus）での例外は
      // `scheduled → executing` への遷移より前に起きるため、そのままでは span が failure_kind なしの UNSET で終わり、
      // しかもツール呼び出しが永遠に `scheduled` に留まります（checkAndNotifyCompletion が終端状態を検出できない）。
      // そこでここで失敗ステータスとエラー応答を設定し、`finally` の finalizeToolSpan が意味のあるテレメトリを出し、
      // スケジューラーが完了できるようにします（#4321 review-7 silent-failure-hunter HIGH-2。review-8 の wenshao
      // Critical 指摘で、前回の試みにあった `status === 'executing'` ガードは削除された。`setStatusInternal` は
      // 終端状態では何もしないので、無条件呼び出しで `scheduled` と `executing` 両方の前処理例外経路をカバーできる）。
      // 【補足】例外が ManagedRuntimeOutcomeUnknownError（管理ランタイムで結果が不明）で、かつ所有元が
      // onManagedRuntimeOutcomeUnknown を指定している場合だけは、span を失敗として強制確定し、呼び出しを
      // error 状態にせずコールバックへ通知したうえで例外を再送出し、上位（呼び出し元）に判断を委ねる。
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      setToolSpanFailure(
        toolSpan,
        TOOL_FAILURE_KIND_TOOL_EXCEPTION,
        errorMessage,
      );
      if (
        error instanceof ManagedRuntimeOutcomeUnknownError &&
        this.schedulerOptions.onManagedRuntimeOutcomeUnknown
      ) {
        this.finalizeToolSpan(callId, true);
        this.schedulerOptions.onManagedRuntimeOutcomeUnknown(error, callId);
        throw error;
      }
      this.setStatusInternal(
        callId,
        'error',
        createErrorResponse(
          scheduledCall.request,
          error instanceof Error ? error : new Error(errorMessage),
          ToolErrorType.UNHANDLED_EXCEPTION,
          this.toolCalls.find((call) => call.request.callId === callId)
            ?.status === 'executing'
            ? 'error'
            : 'not_started',
        ),
      );
    } finally {
      // _executeToolCallBody records the outcome via setToolSpan*; finalize
      // without metadata to preserve ERROR / UNSET status semantics.
      // 日本語: _executeToolCallBody は setToolSpan* で結果を記録済みなので、ERROR / UNSET の意味を保つため
      // メタデータなしで span を確定する。
      this.finalizeToolSpan(callId);
      this.memoryMonitor?.scheduleCheck();
    }
  }

  // 【補足】PreToolUse フック（ツール実行前フック）を発火し、その判定結果とツール span を返す。
  // フック無効・MessageBus なし・中断済みなら undefined（フック不要）を返す。
  // ここで生成した toolUseId は preToolUseIds に保存され、後で PostToolUse と対応付けられる。
  // 判定結果の適用は applyPreToolUse() が担当する。_schedule() は並行実行できるグループのフックを
  // Promise.allSettled でまとめて発火し、その後で検証と判定の適用を要求順に行うため、取得と適用を分けている。
  private async requestPreToolUse(
    reqInfo: ToolCallRequestInfo,
    tool: AnyDeclarativeTool,
    batchState: BatchAbortState,
    signal: AbortSignal,
  ): Promise<{ result: PreToolUseHookResult; toolSpan: Span } | undefined> {
    if (signal.aborted) return undefined;
    const messageBus = this.config.getMessageBus() as MessageBus | undefined;
    if (this.config.getDisableAllHooks() || !messageBus) return undefined;
    const { callId } = reqInfo;
    const canonicalName = canonicalToolName(reqInfo.name);
    // Hooks see actual filesystem paths, as tool validation does; the tool
    // is still built from the unmodified arguments and normalizes them once.
    // 日本語: フックにはツール検証時と同じく実際のファイルシステムパス（シェルエスケープ解除済み）を見せる。
    // ツール本体は未加工の引数から構築され、正規化は一度だけ行われる。
    // 【補足】structuredClone でディープコピーするので、ここでの書き換えは reqInfo.args に影響しない。
    const toolInput = structuredClone(reqInfo.args);
    for (const key of PATH_ARG_KEYS) {
      if (typeof toolInput[key] === 'string') {
        toolInput[key] = unescapePath(String(toolInput[key]).trim());
      }
    }
    const toolUseId = generateToolUseId();
    this.preToolUseIds.set(callId, toolUseId);
    this.preToolUseSessionHookIds.set(
      callId,
      this.sessionPreToolUseHookIds(callId, canonicalName),
    );
    const toolSpan = this.openToolSpan(reqInfo, tool, batchState);
    const result = await runInToolSpanContext(toolSpan, () =>
      runInRequestGoalContext(reqInfo, () =>
        this.withHookSpan(
          { hookEvent: 'PreToolUse', toolName: canonicalName, toolUseId },
          () =>
            firePreToolUseHook(
              messageBus,
              canonicalName,
              toolInput,
              toolUseId,
              this.config.getApprovalMode(),
              signal,
              callId, // Original API call ID (e.g., call_xxx) （元の API 呼び出し ID。例: call_xxx）
              this.hookOwners.get(callId),
            ),
          (r) =>
            r.hookError
              ? {
                  success: false,
                  error: r.hookError,
                  // Hook transport failures do NOT block tool execution
                  // (firePreToolUseHook returns shouldProceed:true with a
                  // hookError). Surface that on the span too so operators
                  // see the same allow-on-failure semantics the runtime
                  // applies (#4321 review-2 DeepSeek Suggestion).
                  // 日本語: フックの通信失敗はツール実行をブロックしない（firePreToolUseHook は hookError 付きで
                  // shouldProceed:true を返す）。運用者がランタイムと同じ「失敗時は許可」の意味を確認できるよう、
                  // span にも同じ値を出す（#4321 review-2 DeepSeek の提案）。
                  shouldProceed: true,
                }
              : {
                  success: true,
                  shouldProceed: r.shouldProceed,
                  // Propagate the actual blockType ('denied' / 'ask' / 'stop')
                  // instead of collapsing every block to 'denied'.
                  // 日本語: すべてのブロックを 'denied' にまとめず、実際の blockType（'denied' / 'ask' / 'stop'）を伝える。
                  blockType: r.shouldProceed ? undefined : r.blockType,
                  hasAdditionalContext: !!r.additionalContext,
                },
        ),
      ),
    );
    return { result, toolSpan };
  }

  /** Apply the verdict before any argument-dependent validation or approval. （引数に依存する検証や承認より前に、フックの判定を適用する） */
  // 【補足】戻り値: ブロックされた場合はエラー状態の ToolCall（呼び出し元はそれで確定させる）、続行可能なら undefined。
  // 続行時の副作用: additionalContext の保存、'ask' の場合は preToolUseAsks に理由を登録（後の承認フローで確認を出す）、
  // updatedInput があれば reqInfo.args を差し替えて hookReplacedInputCallIds に記録する。
  private applyPreToolUse(
    reqInfo: ToolCallRequestInfo,
    tool: AnyDeclarativeTool,
    { result, toolSpan }: { result: PreToolUseHookResult; toolSpan: Span },
  ): ToolCall | undefined {
    const { callId } = reqInfo;
    if (result.additionalContext) {
      this.preToolUseContexts.set(callId, result.additionalContext);
    }
    const fixedPolicy = reqInfo.executionOrigin?.kind === 'fixed_policy';
    let blockReason: string | undefined;
    if (
      !result.shouldProceed &&
      (result.blockType !== 'ask' ||
        fixedPolicy ||
        !this.canPromptForPreToolUseAsk())
    ) {
      // An 'ask' needs a confirmation surface. A non-interactive or
      // background caller cannot prompt, and a fixed_policy invocation is
      // awaited headlessly behind the scheduler (its confirmation belongs to
      // the outer tool call), so there an 'ask' fails closed as a deny.
      // 日本語: 'ask' には確認を表示する場所が必要。非対話・バックグラウンドの呼び出し元は確認を出せず、
      // fixed_policy の呼び出しはスケジューラーの裏でヘッドレスに待たれる（確認は外側のツール呼び出しに属する）ため、
      // そうした場合の 'ask' は安全側に倒して（fail closed）拒否として扱う。
      blockReason = result.blockReason || 'Tool execution blocked by hook';
      if (result.blockType === 'stop') {
        this.hookStopReasons.set(callId, blockReason);
      }
    } else if (fixedPolicy && result.updatedInput) {
      blockReason =
        'PreToolUse updatedInput is not supported for policy-owned tool calls, which skip the permission flow; the tool was not run.';
    }
    if (blockReason) {
      setToolSpanFailure(
        toolSpan,
        TOOL_FAILURE_KIND_PRE_HOOK_BLOCKED,
        TOOL_SPAN_STATUS_PRE_HOOK_BLOCKED,
      );
      this.finalizeToolSpan(callId);
      return {
        status: 'error',
        request: reqInfo,
        tool,
        response: createErrorResponse(
          reqInfo,
          new Error(blockReason),
          ToolErrorType.EXECUTION_DENIED,
          'not_started',
        ),
        durationMs: 0,
      };
    }
    if (!result.shouldProceed) {
      this.preToolUseAsks.set(
        callId,
        result.blockReason ||
          `A PreToolUse hook requested confirmation before running ${reqInfo.name}.`,
      );
    }
    if (result.updatedInput) {
      reqInfo.args = result.updatedInput;
      this.hookReplacedInputCallIds.add(callId);
    }
    return undefined;
  }

  /**
   * Rebuild a call from a PermissionRequest hook's replacement input so the
   * permission flow checks it from the start, as it did the input before.
   * Returns undefined when the input is rejected; the call is then terminal.
   *
   * 日本語
   * PermissionRequest フックが返した差し替え入力で呼び出しを作り直し、以前の入力と同様に
   * 権限フローの最初から検査させる。入力が拒否された場合は undefined を返し、その呼び出しは終端状態になる。
   * 【補足】メディアポリシー（evaluateMediaPolicyToolCall）で再評価し、通れば setArgsInternal で引数を更新して
   * validating 状態の呼び出しを返す。
   */
  private rebuildWithPermissionRequestInput(
    reqInfo: ToolCallRequestInfo,
    tool: AnyDeclarativeTool,
    args: Record<string, unknown>,
    toolSpan: Span,
  ): ValidatingToolCall | undefined {
    const { callId } = reqInfo;
    const policyGate = evaluateMediaPolicyToolCall({
      config: this.config,
      tool,
      args,
      executionOrigin: reqInfo.executionOrigin,
    });
    if (policyGate.outcome === 'reject') {
      this.setStatusInternal(
        callId,
        'error',
        createErrorResponse(
          reqInfo,
          new Error(policyGate.message),
          policyGate.reason === 'invalid_params'
            ? ToolErrorType.INVALID_TOOL_PARAMS
            : ToolErrorType.EXECUTION_DENIED,
          'not_started',
        ),
      );
      setToolSpanFailure(
        toolSpan,
        TOOL_FAILURE_KIND_TOOL_EXCEPTION,
        policyGate.message,
      );
      this.finalizeToolSpan(callId);
      return undefined;
    }
    if (!this.setArgsInternal(callId, policyGate.args)) return undefined;
    this.hookReplacedInputCallIds.add(callId);
    return this.toolCalls.find(
      (call): call is ValidatingToolCall =>
        call.request.callId === callId && call.status === 'validating',
    );
  }

  /** Ids of the session PreToolUse hooks that match the call now. （現時点でこの呼び出しに一致するセッション PreToolUse フックの ID 集合） */
  private sessionPreToolUseHookIds(
    callId: string,
    toolName: string,
  ): Set<string> {
    const sessionId =
      this.hookOwners.get(callId)?.sessionId ?? this.config.getSessionId();
    return new Set(
      this.config
        .getHookSystem?.()
        ?.getSessionHooksManager?.()
        .getMatchingHooks(sessionId, HookEventName.PreToolUse, toolName)
        .map((entry) => entry.hookId) ?? [],
    );
  }

  /**
   * Whether a PreToolUse 'ask' decision can be surfaced as an interactive
   * confirmation. Mirrors the confirmation-phase guards: a non-interactive
   * CLI (unless STREAM_JSON, which can answer control requests) and
   * background agents cannot prompt, so an 'ask' there must fall back to
   * deny rather than hang forever in awaiting_approval.
   *
   * 日本語
   * PreToolUse の 'ask' 判定を対話的な確認として表示できるかどうか。確認フェーズのガードと同じ条件で、
   * 非対話 CLI（制御リクエストに応答できる STREAM_JSON は除く）とバックグラウンドエージェントは確認を出せないため、
   * そこでの 'ask' は awaiting_approval で永遠に待つのではなく拒否にフォールバックする。
   */
  private canPromptForPreToolUseAsk(): boolean {
    const isNonInteractive =
      !this.config.isInteractive() &&
      !this.config.getExperimentalZedIntegration() &&
      this.config.getInputFormat() !== InputFormat.STREAM_JSON;
    if (isNonInteractive) {
      return false;
    }
    if (this.config.getShouldAvoidPermissionPrompts?.()) {
      return false;
    }
    return true;
  }

  private safelyAddToolArgumentsAttributes(
    span: Span,
    argumentsValue: unknown,
  ): void {
    try {
      addToolArgumentsAttributes(this.config, span, argumentsValue);
    } catch (error) {
      debugLogger.warn('Failed to add tool arguments span attribute:', error);
    }
  }

  private safelyAddToolCallResultAttributes(span: Span, result: unknown): void {
    try {
      addToolCallResultAttributes(this.config, span, result);
    } catch (error) {
      debugLogger.warn('Failed to add tool result span attribute:', error);
    }
  }

  // 【補足】ツール実行の本体。executeSingleToolCall() から span コンテキスト内で呼ばれる。大まかな流れ:
  // 1. パス引数の正規化と PreToolUse 後に登録されたセッションフックの検出（あれば実行せず拒否）
  // 2. config.getToolInvocationGuard() が返す実行ガード（設定されている場合のみ）による許可判定
  // 3. executing 状態へ遷移し、ツールを実行（出力ストリーミング、中断シグナル対応）
  // 4. PostToolUse / PostToolUseFailure フックの発火、結果の加工と success / error / cancelled への遷移
  private async _executeToolCallBody(
    scheduledCall: ScheduledToolCall,
    signal: AbortSignal,
    span: Span,
  ): Promise<void> {
    const { callId, name: toolName } = scheduledCall.request;
    const batch = this.activeRequest;
    const canonicalName = canonicalToolName(toolName);
    const invocation = scheduledCall.invocation;
    const toolInput = scheduledCall.request.args as Record<string, unknown>;

    // Normalize shell-escaped path params so Post hooks see actual
    // filesystem paths, matching the normalization done in tool validation.
    // 日本語: シェルエスケープされたパス引数を正規化し、Post フックが実際のファイルシステムパスを見られるようにする
    // （ツール検証時の正規化と同じ）。
    // 【補足】requestPreToolUse と違いここではコピーせず、request.args を直接書き換えている。
    for (const key of PATH_ARG_KEYS) {
      if (typeof toolInput[key] === 'string') {
        toolInput[key] = unescapePath(String(toolInput[key]).trim());
      }
    }

    // The id PreToolUse fired with when the call was scheduled, so the
    // PostToolUse event pairs with it for consumers that correlate Pre/Post
    // by tool_use_id (audit trails, metrics).
    // 日本語: スケジュール時に PreToolUse が発火した際の ID。tool_use_id で Pre/Post を対応付ける利用者
    // （監査ログ、メトリクス）のために、PostToolUse イベントでも同じ ID を使う。
    const toolUseId = this.preToolUseIds.get(callId) ?? generateToolUseId();

    // Get MessageBus for hook execution
    // 日本語: フック実行用の MessageBus を取得する
    // 【補足】observeSyntheticProducer は、ツールを実際には実行せずに合成した応答（拒否・キャンセル等）を
    // 診断用の「ツール結果境界」観測に一度だけ記録するヘルパー。
    const messageBus = this.config.getMessageBus() as MessageBus | undefined;
    const hooksEnabled = !this.config.getDisableAllHooks();
    let producerObserved = false;
    const observeSyntheticProducer = (
      response: CoreToolCallResponseInfo,
    ): void => {
      try {
        if (producerObserved || !this.shouldObserveProducer(callId)) return;
        producerObserved = true;
        observeToolResultBoundary({
          stage: 'producer',
          sessionId: this.config.getSessionId(),
          promptId: scheduledCall.request.prompt_id,
          toolCallId: callId,
          toolName: canonicalName,
          artifacts: [
            toolResultBoundaryArtifact(
              response.persistedOutputFiles ?? [],
              response.artifacts ?? [],
            ),
          ],
          values: () => [
            ...toolResultPartDiagnosticValues(response.responseParts),
            ...(shellResultText(response.resultDisplay) !== undefined
              ? [
                  {
                    representation: 'display' as const,
                    value: shellResultText(response.resultDisplay)!,
                  },
                ]
              : []),
          ],
        });
      } catch {
        // Diagnostics must not affect tool execution.
        // 日本語: 診断処理がツール実行に影響してはならない（例外は握りつぶす）。
      }
    };

    // PreToolUse ran once, when the call was scheduled. A session hook
    // registered since then (by a skill earlier in this batch) never saw
    // the call, so it is not run rather than run unchecked.
    // 日本語: PreToolUse はスケジュール時に一度だけ実行された。その後に（同じバッチ内の前のスキルなどで）
    // 登録されたセッションフックはこの呼び出しを見ていないため、未検査のまま実行するのではなく実行しない。
    const checkedHookIds = this.preToolUseSessionHookIds.get(callId);
    if (
      checkedHookIds &&
      [...this.sessionPreToolUseHookIds(callId, canonicalName)].some(
        (hookId) => !checkedHookIds.has(hookId),
      )
    ) {
      const errorResponse = createErrorResponse(
        scheduledCall.request,
        new Error(
          `A PreToolUse hook was registered after "${toolName}" was checked, so the call was not run. Call the tool again.`,
        ),
        ToolErrorType.EXECUTION_DENIED,
        'not_started',
      );
      observeSyntheticProducer(errorResponse);
      this.setStatusInternal(callId, 'error', errorResponse);
      setToolSpanFailure(
        span,
        TOOL_FAILURE_KIND_PRE_HOOK_BLOCKED,
        TOOL_SPAN_STATUS_PRE_HOOK_BLOCKED,
      );
      return;
    }

    const toolInvocationGuard = this.config.getToolInvocationGuard?.();
    if (toolInvocationGuard) {
      const invocationContext = getInvocationContext();
      const guardDecision = await evaluateToolInvocationGuard(
        toolInvocationGuard,
        {
          callId,
          toolName: canonicalName,
          args: invocation.params as Record<string, unknown>,
          signal,
          permissionChecked:
            scheduledCall.request.executionOrigin?.kind !== 'fixed_policy',
          sessionId: this.config.getSessionId(),
          cwd: this.config.getTargetDir(),
          ...(invocationContext ? { invocationContext } : {}),
        },
      );
      if (signal.aborted) {
        const cancelledResponse = createCancelledResponse(
          scheduledCall.request,
          'Tool call cancelled before execution.',
          'not_started',
        );
        observeSyntheticProducer(cancelledResponse);
        this.setStatusInternal(callId, 'cancelled', cancelledResponse);
        if (this.toolSpans.has(callId)) {
          setToolSpanCancelled(span);
        }
        return;
      }
      if (!guardDecision.allowed) {
        const errorResponse = createErrorResponse(
          scheduledCall.request,
          new Error(guardDecision.reason),
          ToolErrorType.EXECUTION_DENIED,
          'not_started',
        );
        observeSyntheticProducer(errorResponse);
        this.setStatusInternal(callId, 'error', errorResponse);
        setToolSpanFailure(
          span,
          TOOL_FAILURE_KIND_INVOCATION_GUARD_DENIED,
          TOOL_SPAN_STATUS_INVOCATION_GUARD_DENIED,
        );
        return;
      }
    }

    // 【補足】PermissionRequest フックが承認時に返した権限ルール更新（「今後も許可」等）を、実行直前に一度だけ反映する。
    const hookPermissionUpdates =
      this.approvedHookPermissionUpdates.get(callId);
    if (hookPermissionUpdates) {
      this.approvedHookPermissionUpdates.delete(callId);
      await applyPermissionRequestHookUpdates(
        hookPermissionUpdates,
        this.config,
        signal,
      );
    }

    if (signal.aborted) {
      const currentCall = this.toolCalls.find(
        (call) => call.request.callId === callId,
      );
      if (
        currentCall &&
        currentCall.status !== 'success' &&
        currentCall.status !== 'error' &&
        currentCall.status !== 'cancelled'
      ) {
        const cancelledResponse = createCancelledResponse(
          scheduledCall.request,
          'Tool call cancelled before execution.',
          'not_started',
        );
        observeSyntheticProducer(cancelledResponse);
        this.setStatusInternal(callId, 'cancelled', cancelledResponse);
        if (this.toolSpans.has(callId)) {
          setToolSpanCancelled(span);
        }
      }
      return;
    }

    const liveOutputCallback = scheduledCall.tool.canUpdateOutput
      ? (outputChunk: ToolResultDisplay) => {
          if (isShellProgressData(outputChunk)) {
            // Liveness heartbeat, not display content: forward to the
            // outputUpdateHandler (stream-json progress events) but keep it
            // out of liveOutput — replacing the accumulated command output
            // with a stats object would blank the live view.
            // 日本語: これは表示内容ではなく生存確認（ハートビート）。outputUpdateHandler（stream-json の進捗イベント）
            // には転送するが、liveOutput には入れない。蓄積済みのコマンド出力を統計オブジェクトで置き換えると
            // ライブ表示が空になってしまうため。
            if (this.outputUpdateHandler) {
              this.outputUpdateHandler(callId, outputChunk);
            }
            return;
          }
          const compactOutput =
            this.compactResultDisplayForInteractiveHistory(outputChunk);
          if (this.outputUpdateHandler) {
            this.outputUpdateHandler(callId, outputChunk);
          }
          this.toolCalls = this.toolCalls.map((tc) =>
            tc.request.callId === callId && tc.status === 'executing'
              ? { ...tc, liveOutput: compactOutput }
              : tc,
          );
          this.notifyToolCallsUpdate();
        }
      : undefined;

    const shellExecutionConfig = this.config.getShellExecutionConfig();

    // TODO: Refactor to remove special casing for ShellToolInvocation.
    // Introduce a generic callbacks object for the execute method to handle
    // things like `onPid` and `onLiveOutput`. This will make the scheduler
    // agnostic to the invocation type.
    //
    // 日本語
    // TODO: ShellToolInvocation の特別扱いを取り除くようリファクタリングする。execute メソッドに汎用の
    // コールバックオブジェクトを導入し、`onPid` や `onLiveOutput` などを扱えるようにすれば、
    // スケジューラーは呼び出しの種類に依存しなくなる。
    // 【補足】acquireSleepInhibitor はツール実行中に OS のスリープを抑止するハンドルを取得する（finally で解放）。
    // スリープ抑止の設定（getPreventSystemSleepEnabled）が無効なら何もしないハンドルが返る。
    const sleepInhibitorHandle = acquireSleepInhibitor(
      this.config,
      `Qwen Code is executing tool ${canonicalName}`,
    );
    let removeParentAbortForward: (() => void) | undefined;
    let executionStatus: ToolExecutionStatus = 'not_started';
    let executionSettled = false;
    let execSpan: Span | undefined;
    const cancelIfFinished = (
      message = cancelledAfterCompletionMessage(signal),
    ): boolean => {
      if (!this.schedulerOptions.isFinished?.()) return false;
      this.setStatusInternal(callId, 'cancelled', message, executionStatus);
      setToolSpanCancelled(span);
      return true;
    };
    // Set when the tool actually starts executing, so hook durations exclude
    // validation and approval time. Read from the monotonic clock so a system
    // clock adjustment during a long tool cannot skew the duration.
    // 日本語: ツールが実際に実行を開始した時点で設定し、フックの所要時間に検証・承認の時間を含めないようにする。
    // 単調増加クロック（performance.now()）で測るため、長時間ツールの実行中にシステム時計が調整されても
    // 所要時間がずれない。
    // 【補足】Java の System.nanoTime() と System.currentTimeMillis() の使い分けと同じ考え方。
    let executionStartedAt: number | undefined;
    const elapsedExecutionMs = (): number | undefined =>
      executionStartedAt === undefined
        ? undefined
        : Math.round(performance.now() - executionStartedAt);
    // 【補足】producerToolResult: ツールが返した生の結果（加工前）。appliedOutputBudget: 出力の切り詰め（予算）が
    // 実際に文字数を減らした場合に、その上限値と出所（explicit / global など）を記録する。
    // これらは observeProducerOutput で出力の来歴（provenance）情報として応答に付与される。
    let producerToolResult: ToolResult | null | undefined;
    let appliedOutputBudget:
      | { value: number; source: ToolOutputBudgetSource }
      | undefined;
    const recordBudgetReduction = (
      before: PartListUnion,
      after: PartListUnion,
      value: number,
      source: ToolOutputBudgetSource,
    ) => {
      if (
        before !== after &&
        measureToolOutput(after, this.config).chars <
          measureToolOutput(before, this.config).chars
      )
        appliedOutputBudget = { value, source };
    };
    const globalBudgetSource: ToolOutputBudgetSource =
      this.config.isTruncateToolOutputThresholdExplicit?.()
        ? 'explicit'
        : 'global';

    let observeProducerOutput: (
      response: CoreToolCallResponseInfo,
      replacement?: boolean,
    ) => void = observeSyntheticProducer;
    try {
      let promise: Promise<ToolResult>;

      // Per-tool-call execution timeout. Disabled by default (experimental):
      // set QWEN_CODE_TOOL_EXECUTION_TIMEOUT_MS to a positive number of
      // milliseconds to cap how long a single tool call may run.
      // Cap at 2^31-1 to avoid setTimeout integer overflow (Node truncates
      // larger values to 1ms with TimeoutOverflowWarning).
      // 日本語: ツール呼び出しごとの実行タイムアウト。既定では無効（実験的機能）。
      // QWEN_CODE_TOOL_EXECUTION_TIMEOUT_MS に正のミリ秒数を設定すると、1 回のツール呼び出しの実行時間に上限を設ける。
      // setTimeout の整数オーバーフローを避けるため 2^31-1 で頭打ちにする（Node はそれより大きい値を
      // TimeoutOverflowWarning を出して 1ms に切り詰めてしまう）。
      const toolExecutionTimeoutMs = Math.min(
        parsePositiveIntegerEnv(
          process.env['QWEN_CODE_TOOL_EXECUTION_TIMEOUT_MS'],
          0,
        ),
        2_147_483_647,
      );

      // When a timeout is active, run the tool under a derived AbortSignal so
      // that on timeout we actually cancel the in-flight work (cooperative
      // tools stop; the shell kills its subprocess) instead of abandoning it
      // to run on unobserved. A user abort on the parent signal is forwarded
      // to the derived signal. The forwarding listener is torn down once the
      // tool settles (see finally below) so it never accumulates on the
      // long-lived parent (turn) signal across tool calls.
      // 日本語: タイムアウトが有効なときは、派生した中断シグナル（AbortSignal）でツールを実行する。これにより
      // タイムアウト時に処理を放置して裏で走らせ続けるのではなく、実際にキャンセルできる（協調的なツールは停止し、
      // シェルはサブプロセスを kill する）。親シグナルへのユーザー中断は派生シグナルへ転送される。転送用リスナーは
      // ツール完了後に解除する（下の finally を参照）ので、ツール呼び出しをまたいで長寿命の親（ターン）シグナルに
      // リスナーが溜まり続けることはない。
      let execSignal = signal;
      let timeoutController: AbortController | undefined;

      if (toolExecutionTimeoutMs > 0) {
        timeoutController = new AbortController();
        execSignal = timeoutController.signal;
        if (signal.aborted) {
          timeoutController.abort(signal.reason);
        } else {
          const controller = timeoutController;
          const forwardAbort = () => controller.abort(signal.reason);
          signal.addEventListener('abort', forwardAbort, { once: true });
          removeParentAbortForward = () =>
            signal.removeEventListener('abort', forwardAbort);
        }
      }

      // 【補足】todoWorkChainContext / promptIdContext は AsyncLocalStorage（Java の ThreadLocal に近いが、
      // async 呼び出しの連鎖に沿って値が伝播する）で、ツール内部から現在の TODO 作業チェーンやプロンプト ID を参照できるようにする。
      const inheritedTodoWorkChainId = todoWorkChainContext.getStore();
      const todoWorkChainId =
        this.config.getActiveTodoWorkChainOwner?.(
          scheduledCall.request.prompt_id,
          inheritedTodoWorkChainId,
        ) ??
        inheritedTodoWorkChainId ??
        scheduledCall.request.prompt_id;

      if (invocation instanceof ShellToolInvocation) {
        const setPidCallback = (pid: number) => {
          this.toolCalls = this.toolCalls.map((tc) =>
            tc.request.callId === callId && tc.status === 'executing'
              ? { ...tc, pid }
              : tc,
          );
          this.notifyToolCallsUpdate();
        };
        // Stash the promote AbortController on the executing tool call so
        // a UI surface (Ctrl+B keybind) can find the foreground shell's
        // promote trigger by callId.
        // 日本語: 昇格（promote）用の AbortController を実行中のツール呼び出しに保持しておき、UI（Ctrl+B キー）が
        // callId からフォアグラウンドのシェルの昇格トリガーを見つけられるようにする。
        // 【補足】「昇格」はフォアグラウンドで実行中のシェルコマンドをバックグラウンド実行に切り替える操作。
        const setPromoteAbortControllerCallback = (
          ac: AbortController | undefined,
        ) => {
          this.toolCalls = this.toolCalls.map((tc) =>
            tc.request.callId === callId && tc.status === 'executing'
              ? {
                  ...tc,
                  promoteAbortController: ac,
                  ...(ac === undefined && { pid: undefined }),
                }
              : tc,
          );
          this.notifyToolCallsUpdate();
        };
        // 【補足】昇格可能な実行中シェルがこの呼び出しただ 1 つの場合だけ true（【推測】複数あるとどれを昇格するか曖昧になるため）。
        const canPromoteForegroundShell = () => {
          const promotableShells = this.toolCalls.filter(
            (tc) =>
              tc.status === 'executing' &&
              tc.request.name === ToolNames.SHELL &&
              tc.promoteAbortController !== undefined,
          );
          return (
            promotableShells.length === 1 &&
            promotableShells[0]?.request.callId === callId
          );
        };
        this.safelyAddToolArgumentsAttributes(span, invocation.params);
        promise = todoWorkChainContext.run(todoWorkChainId, () =>
          promptIdContext.run(scheduledCall.request.prompt_id, () => {
            // Keep this transition and execution span at the invocation
            // boundary so setup failures remain not_started.
            // 日本語: executing への遷移と実行 span の開始は呼び出し境界の直前に置き、準備段階の失敗は
            // not_started のままにする。
            executionStartedAt = performance.now();
            this.setStatusInternal(callId, 'executing');
            execSpan = startToolExecutionSpan({
              toolName: canonicalName,
              callId,
            });
            executionStatus = 'error';
            const execute = () => {
              executionStartedAt = performance.now();
              try {
                this.schedulerOptions.onToolExecutionStarted?.(
                  callId,
                  Date.now(),
                );
              } catch (error) {
                debugLogger.warn(
                  'Tool lifecycle start observer failed:',
                  error,
                );
              }
              return invocation.execute(
                execSignal,
                liveOutputCallback,
                shellExecutionConfig,
                setPidCallback,
                setPromoteAbortControllerCallback,
                canPromoteForegroundShell,
              );
            };
            // 【補足】EXEC / TOOL_SEARCH（コードモード）のツールは内部から他のツールを入れ子で呼び出せるため、
            // runWithToolCallRuntime で dispatchCodeModeTool を提供する。code_mode 由来の呼び出しはその出所を
            // runWithToolCallSource で伝える。それ以外はそのまま execute() する。
            return scheduledCall.request.name === ToolNames.EXEC ||
              scheduledCall.request.name === ToolNames.TOOL_SEARCH
              ? runWithToolCallRuntime(
                  {
                    parentCallId: callId,
                    allowedToolNames:
                      scheduledCall.request.codeModeAllowedToolNames,
                    dispatch: (name, args, nestedSignal, onResult) =>
                      this.dispatchCodeModeTool(
                        name,
                        args,
                        scheduledCall.request,
                        batch,
                        nestedSignal,
                        onResult,
                      ),
                  },
                  execute,
                )
              : scheduledCall.request.source === 'code_mode'
                ? runWithToolCallSource({ kind: 'code_mode', signal }, execute)
                : execute();
          }),
        );
      } else {
        this.safelyAddToolArgumentsAttributes(span, invocation.params);
        promise = todoWorkChainContext.run(todoWorkChainId, () =>
          promptIdContext.run(scheduledCall.request.prompt_id, () => {
            // Keep this transition and execution span at the invocation
            // boundary so setup failures remain not_started.
            // 日本語: executing への遷移と実行 span の開始は呼び出し境界の直前に置き、準備段階の失敗は
            // not_started のままにする。
            executionStartedAt = performance.now();
            this.setStatusInternal(callId, 'executing');
            execSpan = startToolExecutionSpan({
              toolName: canonicalName,
              callId,
            });
            executionStatus = 'error';
            const execute = () => {
              executionStartedAt = performance.now();
              try {
                this.schedulerOptions.onToolExecutionStarted?.(
                  callId,
                  Date.now(),
                );
              } catch (error) {
                debugLogger.warn(
                  'Tool lifecycle start observer failed:',
                  error,
                );
              }
              return invocation.execute(
                execSignal,
                liveOutputCallback,
                shellExecutionConfig,
              );
            };
            return scheduledCall.request.name === ToolNames.EXEC ||
              scheduledCall.request.name === ToolNames.TOOL_SEARCH
              ? runWithToolCallRuntime(
                  {
                    parentCallId: callId,
                    allowedToolNames:
                      scheduledCall.request.codeModeAllowedToolNames,
                    dispatch: (name, args, nestedSignal, onResult) =>
                      this.dispatchCodeModeTool(
                        name,
                        args,
                        scheduledCall.request,
                        batch,
                        nestedSignal,
                        onResult,
                      ),
                  },
                  execute,
                )
              : scheduledCall.request.source === 'code_mode'
                ? runWithToolCallSource({ kind: 'code_mode', signal }, execute)
                : execute();
          }),
        );
      }

      let toolResult: ToolResult;
      let schedulerTimeoutResultSelected = false;
      let schedulerTimeoutWon = false;
      // 【補足】タイムアウト有効時は、ツールの Promise とタイマーを競争（race）させる。
      // 管理ランタイム（Managed runtime）のツールは実際の結果を待つ必要があるため（waitForManagedSettlement）、
      // タイムアウトしても合成結果では解決せず、中断だけ送って本来の決着を待つ。
      if (timeoutController) {
        const waitForManagedSettlement =
          this.schedulerOptions.onManagedRuntimeOutcomeUnknown !== undefined &&
          this.config
            .getManagedRuntimeEnvironment?.()
            ?.toolNames?.has(canonicalName) === true;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          toolResult = await new Promise<ToolResult>((resolve, reject) => {
            timeoutTimer = setTimeout(() => {
              schedulerTimeoutResultSelected = !waitForManagedSettlement;
              schedulerTimeoutWon =
                schedulerTimeoutResultSelected && !signal.aborted;
              debugLogger.warn(
                `Tool ${canonicalName} (${callId}) timed out after ` +
                  `${toolExecutionTimeoutMs}ms — aborting`,
              );
              // Cancel via the derived signal. Only non-Managed tools may
              // resolve with a synthetic timeout before their actual outcome.
              // 日本語: 派生シグナル経由でキャンセルする。実際の結果より先に合成のタイムアウト結果で解決してよいのは、
              // Managed 以外のツールだけ。
              timeoutController?.abort(
                new DOMException(
                  `Tool execution timed out after ${toolExecutionTimeoutMs}ms`,
                  'TimeoutError',
                ),
              );
              if (!waitForManagedSettlement) {
                resolve(createToolTimeoutResult(toolExecutionTimeoutMs));
              }
            }, toolExecutionTimeoutMs);
            timeoutTimer.unref?.();
            promise.then(resolve, reject);
          });
        } finally {
          if (timeoutTimer) clearTimeout(timeoutTimer);
          // Tear down the parent-abort forwarding listener now that the tool
          // has settled (no-op if a user abort already removed it via `once`).
          // 日本語: ツールが決着したので親シグナルからの中断転送リスナーを解除する
          // （ユーザー中断で `once` により既に外れていれば何もしない）。
          removeParentAbortForward?.();
        }
      } else {
        toolResult = await promise;
      }
      producerToolResult = toolResult;
      if (toolResult.hookStopReason !== undefined) {
        this.hookStopReasons.set(callId, toolResult.hookStopReason);
      }
      // 【補足】ツールの生結果が得られた後の observeProducerOutput。応答の responseParts に
      // 出力の来歴（呼び出し ID・ツール名・生サイズ・切り詰めの有無・予算）と復元用情報を付与し、
      // 診断用に「加工前（producer_input）」と「加工後（producer_output）」の境界を一度だけ記録する。
      // replacement=true は、応答がツール本来の結果ではなく、キャンセル応答やエラー応答（フックによる停止、
      // 決着後の例外など）に置き換えられた場合で、生サイズや切り詰め情報は付けない。
      observeProducerOutput = (
        response: CoreToolCallResponseInfo,
        replacement = false,
      ) => {
        const rawSize =
          replacement ||
          producerToolResult?.rawOutputSize === null ||
          producerToolResult?.error !== undefined
            ? undefined
            : (producerToolResult?.rawOutputSize ??
              measureToolOutput(
                producerToolResult?.llmContent ?? '',
                this.config,
              ));
        const processedChars = measureToolOutput(
          response.responseParts,
          this.config,
        ).chars;
        const budgetReduced = !replacement && appliedOutputBudget !== undefined;
        response.responseParts = attachToolOutputRecovery(
          attachToolOutputProvenance(response.responseParts, {
            callId,
            toolName: getModelFacingToolName(scheduledCall.request),
            promptId: scheduledCall.request.prompt_id,
            toolType:
              scheduledCall.tool instanceof DiscoveredMCPTool
                ? 'mcp'
                : 'native',
            rawSize,
            truncated:
              !replacement && producerToolResult?.truncatedByProducer === true
                ? true
                : budgetReduced
                  ? true
                  : rawSize === undefined
                    ? undefined
                    : processedChars < rawSize.chars,
            budget: budgetReduced ? appliedOutputBudget?.value : undefined,
            budgetSource: budgetReduced
              ? appliedOutputBudget?.source
              : undefined,
          }),
          {
            text: replacement ? undefined : producerToolResult?.recoveryText,
            persistedOutputFiles: response.persistedOutputFiles,
          },
        );
        try {
          if (producerObserved || !this.shouldObserveProducer(callId)) return;
          producerObserved = true;
          let producerInputValues: ToolResultBoundaryValue[] | undefined;
          const getProducerInputValues = () =>
            (producerInputValues ??= [
              ...toolResultPartDiagnosticValues(producerToolResult?.llmContent),
              ...(shellResultText(producerToolResult?.returnDisplay) !==
              undefined
                ? [
                    {
                      representation: 'display' as const,
                      value: shellResultText(
                        producerToolResult?.returnDisplay,
                      )!,
                    },
                  ]
                : []),
            ]);
          let producerOutputValues: ToolResultBoundaryValue[] | undefined;
          const getProducerOutputValues = () =>
            (producerOutputValues ??= [
              ...toolResultPartDiagnosticValues(response.responseParts),
              ...(shellResultText(response.resultDisplay) !== undefined
                ? [
                    {
                      representation: 'display' as const,
                      value: shellResultText(response.resultDisplay)!,
                    },
                  ]
                : []),
              ...(typeof response.visionBridgeNotice === 'string'
                ? [
                    {
                      representation: 'display' as const,
                      value: response.visionBridgeNotice,
                    },
                  ]
                : []),
            ]);
          const inputArtifact = toolResultBoundaryArtifact(
            producerToolResult?.persistedOutputFiles,
            producerToolResult?.artifacts,
          );
          const outputArtifact = toolResultBoundaryArtifact(
            response.persistedOutputFiles,
            response.artifacts,
          );
          let mutated: boolean | undefined;
          const isMutated = () =>
            (mutated ??=
              producerToolResult == null ||
              !producerContentEqual(
                getModelFacingToolName(scheduledCall.request),
                callId,
                producerToolResult.llmContent,
                response.responseParts,
              ) ||
              !isDeepStrictEqual(
                producerToolResult.returnDisplay,
                response.resultDisplay,
              ) ||
              !isDeepStrictEqual(inputArtifact, outputArtifact) ||
              typeof response.visionBridgeNotice === 'string');
          const observation = {
            sessionId: this.config.getSessionId(),
            promptId: scheduledCall.request.prompt_id,
            toolCallId: callId,
            toolName: canonicalName,
            mutated: isMutated,
          };
          observeToolResultBoundary({
            ...observation,
            stage: 'producer_input',
            artifacts: [inputArtifact],
            values: getProducerInputValues,
          });
          observeToolResultBoundary({
            ...observation,
            stage: 'producer_output',
            artifacts: [outputArtifact],
            values: getProducerOutputValues,
          });
        } catch {
          // Diagnostics must not affect tool execution.
          // 日本語: 診断処理がツール実行に影響してはならない。
        }
      };
      // A tool that observes signal.aborted and resolves with a normal
      // ToolResult (no .error field) would otherwise close the execution
      // sub-span as success while the parent tool span ends as cancelled.
      // Mirror the abort signal here — and pass `cancelled: true` so the
      // exec sub-span ends UNSET, matching setToolSpanCancelled on the
      // parent (#4212, #4302 review).
      //
      // 日本語
      // signal.aborted を検知して通常の ToolResult（.error なし）で解決するツールの場合、そのままでは実行サブ span が
      // 成功で閉じられ、親のツール span はキャンセルで終わるという食い違いが起きる。ここで中断シグナルを反映し、
      // `cancelled: true` を渡して実行サブ span を UNSET で終わらせ、親の setToolSpanCancelled と揃える
      // （#4212, #4302 のレビュー）。
      // 【補足】executionStatus は aborted → 'cancelled'、エラーメッセージあり → 'error'、それ以外 → 'success'。
      const isTimeout =
        toolResult.error?.type === ToolErrorType.EXECUTION_TIMEOUT &&
        (!schedulerTimeoutResultSelected || schedulerTimeoutWon);
      const parentAbortedAtExecutionSettle = signal.aborted;
      const aborted = parentAbortedAtExecutionSettle && !isTimeout;
      const failureMessage = getToolResultErrorMessage(toolResult);
      const failed = failureMessage !== undefined;
      const executionErrorType = failed
        ? (toolResult.error?.type ??
          (scheduledCall.tool instanceof DiscoveredMCPTool
            ? ToolErrorType.MCP_TOOL_ERROR
            : ToolErrorType.UNKNOWN))
        : undefined;
      executionStatus = aborted ? 'cancelled' : failed ? 'error' : 'success';
      executionSettled = true;
      try {
        this.schedulerOptions.onToolExecutionSettled?.(
          callId,
          executionStatus,
          elapsedExecutionMs() ?? 0,
        );
      } catch (error) {
        debugLogger.warn('Tool lifecycle end observer failed:', error);
      }
      this.schedulerOptions.onManagedToolExecutionSettled?.(callId);
      if (execSpan) {
        const completedExecSpan = execSpan;
        execSpan = undefined;
        endToolExecutionSpan(completedExecSpan, {
          success: executionStatus === 'success',
          error: aborted
            ? TOOL_SPAN_STATUS_TOOL_CANCELLED
            : isTimeout
              ? TOOL_SPAN_STATUS_TOOL_TIMEOUT
              : failed
                ? TOOL_SPAN_STATUS_TOOL_ERROR
                : undefined,
          cancelled: aborted,
          executionStatus,
          errorType: executionErrorType,
        });
      }
      if (aborted) {
        // PostToolUseFailure Hook
        // `execute()` returned a result, but that alone does not mean the work
        // finished: producers that signal interruption by returning (the shell
        // tool on user cancel) set `interruptedBeforeCompletion`.
        //
        // 日本語
        // PostToolUseFailure フック（ツール失敗後フック）
        // `execute()` が結果を返しても、それだけで処理が完了したとは限らない。結果を返すことで中断を伝える
        // ツール（ユーザーがキャンセルしたときのシェルツールなど）は `interruptedBeforeCompletion` を設定する。
        // 【補足】これにより「完了前にキャンセル」と「完了後にキャンセル」のメッセージを使い分ける。
        let cancelMessage = toolResult.interruptedBeforeCompletion
          ? cancelledBeforeCompletionMessage(signal)
          : cancelledAfterCompletionMessage(signal);
        if (cancelIfFinished(cancelMessage)) return;
        let failureHookArtifacts: ToolArtifact[] | undefined;
        if (hooksEnabled && messageBus) {
          const failureHookResult = await this.withHookSpan(
            {
              hookEvent: 'PostToolUseFailure',
              toolName: canonicalName,
              toolUseId,
              isInterrupt: true,
            },
            () =>
              safelyFirePostToolUseFailureHook(
                messageBus,
                toolUseId,
                canonicalName,
                toolInput,
                cancelMessage,
                true,
                signal,
                this.config.getApprovalMode(),
                callId,
                elapsedExecutionMs(),
                this.hookOwners.get(callId),
              ),
            this.postToolUseFailureEndMeta,
          );
          if (cancelIfFinished(cancelMessage)) return;

          // Append additional context from hook if provided
          // 日本語: フックが追加コンテキストを返した場合はキャンセルメッセージに追記する
          // （親エージェントに回すべき文脈なら keepFailureContextForParent が保持し、ここでは追記しない）。
          if (
            failureHookResult.additionalContext &&
            !this.keepFailureContextForParent(
              callId,
              failureHookResult.additionalContext,
            )
          ) {
            cancelMessage += `\n\n${failureHookResult.additionalContext}`;
          }
          failureHookArtifacts = failureHookResult.artifacts;
        }
        const cancelledResponse = createCancelledResponse(
          scheduledCall.request,
          cancelMessage,
          executionStatus,
          failureHookArtifacts,
          toolResult.persistedOutputFiles,
          undefined,
          typeof toolResult.llmContent === 'string' &&
            toolResult.interruptedBeforeCompletion
            ? toolResult.llmContent
            : undefined,
        );
        if (toolResult.keptWhenCancelled) {
          cancelledResponse.responseParts = convertToFunctionResponse(
            getModelFacingToolName(scheduledCall.request),
            callId,
            toolResult.llmContent,
          );
          cancelledResponse.contentLength =
            typeof toolResult.llmContent === 'string'
              ? toolResult.llmContent.length
              : undefined;
        }
        observeProducerOutput(cancelledResponse, !toolResult.keptWhenCancelled);
        this.setStatusInternal(callId, 'cancelled', cancelledResponse);
        setToolSpanCancelled(span);
        return; // Both code paths should return here （どちらのコード経路もここで return する）
      }

      if (cancelIfFinished()) return;
      // 【補足】後処理（フック・永続化・切り詰め等）の途中で中断された場合に、キャンセル応答で確定させるヘルパー。
      // 中断されていない場合と、タイムアウト結果で決着した時点ですでに親シグナルも中断していた場合は false を返し、
      // 呼び出し元はそのまま通常の後処理を続ける。
      const cancelAfterPostProcessing = (
        artifacts?: ToolArtifact[],
        preserved?: {
          persistedOutputFiles?: string[];
          visionBridgeNotice?: string;
        },
        result?: CoreToolCallResponseInfo,
      ): boolean => {
        if (!signal.aborted || (isTimeout && parentAbortedAtExecutionSettle)) {
          return false;
        }
        const cancelledResponse =
          result && toolResult.keptWhenCancelled
            ? result
            : createCancelledResponse(
                scheduledCall.request,
                // Reached only after `execute()` settled with a result.
                // 日本語: ここに来るのは `execute()` が結果を返して決着した後だけ。
                cancelledAfterCompletionMessage(signal),
                executionStatus,
                artifacts,
                preserved?.persistedOutputFiles,
                preserved?.visionBridgeNotice,
              );
        observeProducerOutput(cancelledResponse, cancelledResponse !== result);
        this.setStatusInternal(callId, 'cancelled', cancelledResponse);
        setToolSpanCancelled(span);
        return true;
      };

      // 【補足】ここから成功時の後処理。順番は
      // PostToolUse フック → 大きな結果のディスク退避 → 条件付きルール/スキル有効化のリマインダー収集
      // → モデル向け切り詰め → 遅延メタデータの追記 → 合算後の 2 回目の切り詰め → 結果の確定。
      if (!failed) {
        let content = toolResult.llmContent ?? '';
        let persistedOutputFiles = toolResult.persistedOutputFiles
          ? [...toolResult.persistedOutputFiles]
          : toolResult.persistedOutputFiles;
        const mergePersistedOutputFiles = (
          outputFiles: string[] | undefined,
        ) => {
          if (outputFiles === undefined) return;
          persistedOutputFiles = Array.from(
            new Set([...(persistedOutputFiles ?? []), ...outputFiles]),
          );
        };
        let contentLength: number | undefined =
          typeof content === 'string' ? content.length : undefined;

        // Deferred metadata: PostToolUse hook context and skill/rule reminders
        // are captured here and appended AFTER the model-facing truncation
        // below, so the head/tail truncator never bisects a <system-reminder>
        // envelope or hook-injected context.
        // 日本語: 遅延メタデータ。PostToolUse フックのコンテキストとスキル/ルールのリマインダーはここで受け取っておき、
        // 下のモデル向け切り詰めの「後」に追記する。こうすると先頭/末尾を残す切り詰め処理が
        // <system-reminder> の囲みやフックが挿入したコンテキストを途中で分断しない。
        let postToolUseAdditionalContext: string | undefined;
        let postToolUseArtifacts: ToolArtifact[] | undefined;
        let reminderEnvelope: string | undefined;

        // PostToolUse Hook
        // 日本語: PostToolUse フック（ツール成功後フック）
        // 【補足】waitForPostToolHook は中断シグナルと競争させてフックを待つ。中断されたら waitInterrupted を返す。
        if (hooksEnabled && messageBus) {
          const toolResponse = {
            llmContent: content,
            returnDisplay: toolResult.returnDisplay,
          };
          const permissionMode = this.config.getApprovalMode();
          const postHookResult = await this.withHookSpan(
            { hookEvent: 'PostToolUse', toolName: canonicalName, toolUseId },
            () =>
              waitForPostToolHook<PostToolHookResult<PostToolUseHookResult>>(
                signal,
                {
                  shouldStop: false,
                  waitInterrupted: true,
                },
                (hookSignal) =>
                  firePostToolUseHook(
                    messageBus,
                    canonicalName,
                    toolInput,
                    toolResponse,
                    toolUseId,
                    permissionMode,
                    hookSignal,
                    callId,
                    elapsedExecutionMs(),
                    this.hookOwners.get(callId),
                  ),
              ),
            (r) => {
              if (r.waitInterrupted) return { waitInterrupted: true };
              return r.hookError
                ? {
                    success: false,
                    error: r.hookError,
                    // Hook transport failures do NOT halt the post-execution
                    // flow (firePostToolUseHook returns shouldStop:false with
                    // a hookError). Mirror the PreToolUse fix so the span
                    // matches runtime semantics (#4321 review-2 DeepSeek
                    // Suggestion).
                    // 日本語: フックの通信失敗は実行後の処理フローを止めない（firePostToolUseHook は hookError 付きで
                    // shouldStop:false を返す）。PreToolUse 側の修正に合わせ、span もランタイムの意味と一致させる
                    // （#4321 review-2 DeepSeek の提案）。
                    shouldStop: false,
                  }
                : {
                    success: true,
                    shouldStop: r.shouldStop || r.endsTurn === true,
                    hasAdditionalContext: !!r.additionalContext,
                    blockType: r.shouldStop || r.endsTurn ? 'stop' : undefined,
                  };
            },
          );
          if (cancelIfFinished()) return;
          if (postHookResult.endsTurn) {
            this.hookStopReasons.set(
              callId,
              postHookResult.stopReason || 'No reason provided',
            );
          }

          // Capture additional context from hook; appended after the
          // model-facing truncation below.
          // 日本語: フックの追加コンテキストを受け取る。追記は下のモデル向け切り詰めの後で行う。
          if (postHookResult.additionalContext) {
            postToolUseAdditionalContext = postHookResult.additionalContext;
          }
          if (postHookResult.artifacts && postHookResult.artifacts.length > 0) {
            postToolUseArtifacts = postHookResult.artifacts;
          }

          // Check if hook requested to stop execution
          // 日本語: フックが実行停止を要求したか確認する（要求されたら結果を EXECUTION_DENIED のエラーにする）
          if (postHookResult.shouldStop) {
            if (
              cancelAfterPostProcessing(postHookResult.artifacts, {
                persistedOutputFiles,
              })
            ) {
              return;
            }
            const stopMessage =
              postHookResult.stopReason || 'Execution stopped by hook';
            const errorResponse = createErrorResponse(
              scheduledCall.request,
              new Error(stopMessage),
              ToolErrorType.EXECUTION_DENIED,
              executionStatus,
            );
            if (persistedOutputFiles !== undefined) {
              errorResponse.persistedOutputFiles = persistedOutputFiles;
            }
            observeProducerOutput(errorResponse, true);
            this.setStatusInternal(callId, 'error', errorResponse);
            setToolSpanFailure(
              span,
              TOOL_FAILURE_KIND_POST_HOOK_STOPPED,
              TOOL_SPAN_STATUS_POST_HOOK_STOPPED,
            );
            return;
          }
        }

        // Universal post-execution truncation gate — persists oversized
        // tool results to disk before system-reminders are appended.
        // 日本語: 全ツール共通の実行後切り詰めゲート。system-reminder を追記する前に、大きすぎるツール結果を
        // ディスクに退避する。
        const persisted = await this.maybePersistLargeToolResult(
          callId,
          toolName,
          content,
          toolResult.outputBudgetApplied === true,
          scheduledCall.request.prompt_id,
        );
        if (cancelIfFinished()) return;
        recordBudgetReduction(
          content,
          persisted.content,
          this.config.getTruncateToolOutputThreshold() + GATE_HEADROOM,
          globalBudgetSource,
        );
        content = persisted.content;
        mergePersistedOutputFiles(persisted.persistedOutputFiles);

        // Collect filesystem paths the tool just touched. Different tools
        // use different parameter names: `file_path` (read/edit/write),
        // `path` (ls, glob), `filePath` (grep, lsp), and `paths`
        // (ripGrep array form). Conditional rules and skill activation
        // both key off the same path set, so inspect the union — and
        // gate the inspection on a tool-name allowlist (see
        // FS_PATH_TOOL_NAMES) so MCP / non-FS tools that reuse those
        // parameter names with different semantics never enter the
        // activation pipeline.
        //
        // 日本語
        // ツールが直前に触ったファイルシステムパスを集める。ツールによって引数名が異なる:
        // `file_path`（read/edit/write）、`path`（ls, glob）、`filePath`（grep, lsp）、`paths`（ripGrep の配列形式）。
        // 条件付きルールとスキル有効化はどちらも同じパス集合を基準にするので、和集合を調べる。さらに調査対象を
        // ツール名の許可リスト（FS_PATH_TOOL_NAMES を参照）で絞り、同じ引数名を別の意味で使う MCP ツールや
        // ファイルシステム以外のツールが有効化処理に入らないようにする。
        // 【注意: 実装との差異】extractToolFilePaths の実装では grep_search は `path` と `glob` を使い（`filePath` は
        // lsp のみ）、`paths` 配列は扱っていない。
        const inputPaths = extractToolFilePaths(toolName, toolInput);
        const resultPaths =
          isFilesystemPathTool(toolName) &&
          Array.isArray(toolResult.resultFilePaths)
            ? toolResult.resultFilePaths
            : [];
        const candidatePaths = Array.from(
          new Set([...inputPaths.map((p) => unescapePath(p)), ...resultPaths]),
        );

        if (
          candidatePaths.length > 0 &&
          !this.config.getExecutionEnvironment?.()
        ) {
          const rulesRegistry = this.config.getConditionalRulesRegistry();
          // Activation, unlike every other skill surface, is session-shared
          // state: a subagent whose tool policy withholds the Skill tool must
          // still feed it, or its file reads stop activating path-gated skills
          // for a parent that can invoke them, and the one-shot rule is never
          // consumed by anyone. The announcement below stays gated on
          // `hasSkillTool`, and the bundled-reference route still reads
          // `getSkillManager()`, so a withheld agent still gets no listing.
          // 日本語: 有効化は、他のスキル関連の仕組みと違いセッション共有の状態である。ツールポリシーで Skill ツールを
          // 持たないサブエージェントでも有効化には関与させる必要がある。そうしないと、そのサブエージェントのファイル
          // 読み込みで、スキルを呼び出せる親向けのパス条件付きスキルが有効化されなくなり、一度きりのルールも誰にも
          // 消費されない。下の告知は引き続き `hasSkillTool` で制御し、同梱リファレンスの経路も `getSkillManager()` を
          // 読むので、Skill ツールを持たないエージェントには一覧が表示されない。
          const skillManager = sessionSkillManager(this.config);

          // Collect every reminder block produced by this tool call, then
          // emit them as a single `<system-reminder>` envelope at the end.
          // The previous version emitted one envelope per matching rule
          // PLUS one for skill activation — a multi-path tool could
          // produce N+1 envelopes, diluting the model's attention. One
          // wrapper / one append also lets us share the breakout-prevention
          // sanitization step (closing-tag scrub) in one place.
          // 日本語: このツール呼び出しで生じたリマインダーをすべて集め、最後に 1 つの `<system-reminder>` にまとめて出す。
          // 以前は一致したルールごとに 1 つ、さらにスキル有効化で 1 つ出していたため、複数パスを扱うツールでは
          // N+1 個の囲みができ、モデルの注意が分散していた。囲みと追記を 1 回にすることで、脱出防止の
          // サニタイズ（閉じタグの除去）も 1 か所で済む。
          const reminderBlocks: string[] = [];

          for (const candidatePath of candidatePaths) {
            // Inject conditional rules at most once per session per rule
            // file. The registry tracks dedup internally.
            // 日本語: 条件付きルールは、ルールファイルごとにセッション中最大 1 回だけ注入する。重複排除はレジストリが内部で管理する。
            const rulesCtx =
              await rulesRegistry?.matchAndConsume(candidatePath);
            if (cancelIfFinished()) return;
            if (rulesCtx) reminderBlocks.push(rulesCtx);
          }

          // Skill activation runs in a single batch over all candidate paths so
          // the SkillManager change listener (`SkillTool.refreshSkills`) fires
          // once for this tool call. The await is load-bearing:
          // matchAndActivateByPaths resolves only after the listener chain
          // settles, so by the time we append the reminder below the runtime sets
          // already accept the newly activated skill (validateToolParams).
          // Visibility comes from THIS tail reminder (and the startup snapshot),
          // NOT from the tool description — which is now static and never
          // re-rendered. refreshSkills no longer calls setTools(), so activation
          // does not mutate the prompt-cache prefix.
          // 日本語: スキル有効化は候補パス全体に対して一括で行い、SkillManager の変更リスナー（`SkillTool.refreshSkills`）が
          // このツール呼び出しにつき 1 回だけ発火するようにする。この await は重要で、matchAndActivateByPaths は
          // リスナーの連鎖が終わってから解決するため、下でリマインダーを追記する時点ではランタイム側が新しく
          // 有効化されたスキルを受け付ける状態になっている（validateToolParams）。スキルがモデルに見えるのは
          // この末尾のリマインダー（と起動時のスナップショット）経由であり、ツール説明経由ではない（ツール説明は
          // 静的で再描画されない）。refreshSkills はもう setTools() を呼ばないので、有効化がプロンプトキャッシュの
          // 先頭部分（prefix）を変えることもない。
          const activatedSkills =
            await skillManager?.matchAndActivateByPaths(candidatePaths);
          if (cancelIfFinished()) return;
          if (activatedSkills && activatedSkills.length > 0 && skillManager) {
            // Gate on whether SkillTool was DECLARED to the model — the
            // registry cannot answer that. See `hasSkillTool` in
            // `CoreToolSchedulerOptions` for the mechanism and the reason.
            // 日本語: SkillTool がモデルに「宣言」されているかで制御する（レジストリからはそれが分からない）。
            // 仕組みと理由は `CoreToolSchedulerOptions` の `hasSkillTool` を参照。
            const hasSkillTool = this.hasSkillToolOverride
              ? this.hasSkillToolOverride()
              : !!this.toolRegistry.getTool(ToolNames.SKILL);
            if (hasSkillTool) {
              // Render the just-activated skills with their description/whenToUse
              // (the full listing is no longer in the tool description, so the
              // model needs enough here to decide whether to invoke them). Source
              // entries from the shared collector — which applies the same
              // disabled / disable-model-invocation filtering — and keep only the
              // file-based ones that were just activated.
              // renderAvailableSkillsBlock XML-escapes every untrusted field, so
              // a crafted extension name cannot break out of the reminder.
              // 日本語: 新たに有効化されたスキルを description / whenToUse 付きで表示する（全一覧はもうツール説明に
              // ないため、呼び出すべきか判断できる情報をここで渡す必要がある）。エントリは共通の収集処理から取得し
              // （無効化やモデル呼び出し禁止の除外も同じく適用される）、今回有効化されたファイルベースのものだけを残す。
              // renderAvailableSkillsBlock は信頼できない全フィールドを XML エスケープするので、細工された拡張名で
              // リマインダーの外に抜け出すことはできない。
              let activatedEntries: AvailableSkillEntry[] = [];
              try {
                const collected = await collectAvailableSkillEntries(
                  skillManager,
                  this.config,
                );
                const activatedSet = new Set(activatedSkills);
                activatedEntries = collected.entries.filter(
                  (e) => e.level !== undefined && activatedSet.has(e.name),
                );
              } catch (error) {
                debugLogger.warn(
                  'coreToolScheduler: collectAvailableSkillEntries failed in activation path',
                  error,
                );
                activatedEntries = activatedSkills.map((name) => ({
                  name,
                  description: '',
                  level: 'project' as const,
                }));
              }
              if (cancelIfFinished()) return;
              if (activatedEntries.length > 0) {
                reminderBlocks.push(
                  `${SKILLS_ACTIVATED_OPENER}; invoke a skill by passing its name to the Skill tool:\n<available_skills>\n${renderAvailableSkillsBlock(
                    activatedEntries,
                  )}\n</available_skills>`,
                );
                // Record the announced keys so the client's per-turn drain
                // (drainSkillAndCommandReminders) marks them as announced and
                // does not re-announce them in the same turn's tail reminder.
                // Without this, a subagent activation on a shared SkillManager
                // would land in the subagent's discarded transcript while the
                // parent's drain sees a genuinely-new key and duplicates.
                // 日本語: 告知したキーを記録し、クライアントのターンごとの回収処理（drainSkillAndCommandReminders）が
                // 告知済みとみなして同じターンの末尾リマインダーで再告知しないようにする。これがないと、共有
                // SkillManager 上のサブエージェントでの有効化は破棄されるサブエージェントの履歴に入り、親の回収処理は
                // 新しいキーとみなして重複告知してしまう。
                this.config.addInlineAnnouncedSkillKeys(
                  activatedEntries.map((e) => `skill:${e.name}`),
                );
              }
            }
          }

          if (reminderBlocks.length > 0) {
            const body = escapeSystemReminderTags(reminderBlocks.join('\n\n'));
            // Capture; appended after the model-facing truncation below.
            // 日本語: ここでは保持のみ。追記は下のモデル向け切り詰めの後。
            reminderEnvelope = `<system-reminder>\n${body}\n</system-reminder>`;
          }
        }

        // --- Model-facing output truncation ---
        // 1) Truncate the raw tool output FIRST (per-tool budget if the tool
        //    declares one, else the global threshold), so the head/tail
        //    truncator never bisects the hook/skill metadata appended below.
        // Read the per-tool budget from the already-resolved tool instance.
        // schedule() resolved scheduledCall.tool from the CANONICAL name, so
        // this also covers legacy aliases (e.g. 'task' → agent) that
        // getTool(toolName) — keyed by the raw request name — would miss,
        // silently dropping maxOutputChars / truncateKeep.
        //
        // 日本語
        // --- モデル向け出力の切り詰め ---
        // 1) まず生のツール出力を切り詰める（ツールが独自の予算を宣言していればそれ、なければ全体の閾値）。
        //    こうすると先頭/末尾を残す切り詰め処理が、下で追記するフック/スキルのメタデータを分断しない。
        // ツールごとの予算は解決済みのツールインスタンスから読む。schedule() は scheduledCall.tool を正規名で
        // 解決しているので、旧名の別名（例: 'task' → agent）もカバーできる。生のリクエスト名で引く
        // getTool(toolName) だとこれを取りこぼし、maxOutputChars / truncateKeep が黙って無視されてしまう。
        const limitsTool = scheduledCall.tool;
        const perToolMax = limitsTool.maxOutputChars;
        const perToolKeep = limitsTool.truncateKeep;
        const staticBudgetSource: ToolOutputBudgetSource =
          perToolMax !== undefined ? 'per_tool' : globalBudgetSource;
        // Per-tool budgets are char-only (mirror CC's maxResultSizeChars): when
        // a tool declares its own char budget, the global LINE cap must not
        // undercut it — otherwise read-file's Infinity exemption (self-managed
        // paging) and grep's char budget get silently capped at 1000 lines.
        // 日本語: ツールごとの予算は文字数のみ（CC の maxResultSizeChars と同様）。ツールが独自の文字数予算を宣言した
        // 場合、全体の「行数」上限がそれを下回ってはならない。さもないと read-file の Infinity 免除（自前でページング
        // する）や grep の文字数予算が、黙って 1000 行に制限されてしまう。
        const perToolLines =
          perToolMax !== undefined ? Number.POSITIVE_INFINITY : undefined;
        const promptIdForTruncation = scheduledCall.request.prompt_id;
        try {
          const contentBeforeTruncation = content;
          const truncated = await truncateLlmContent(
            this.config,
            toolName,
            content,
            { threshold: perToolMax, lines: perToolLines, keep: perToolKeep },
            promptIdForTruncation,
            scheduledCall.request.callId,
          );
          recordBudgetReduction(
            contentBeforeTruncation,
            truncated.content,
            perToolMax ?? this.config.getTruncateToolOutputThreshold(),
            staticBudgetSource,
          );
          content = truncated.content;
          mergePersistedOutputFiles(
            persistedOutputFilesForTruncation(
              contentBeforeTruncation,
              truncated,
            ),
          );
        } catch (truncErr) {
          // A truncation/IO failure must never demote a successful tool call
          // to an error — keep the content and warn.
          // 日本語: 切り詰めや I/O の失敗で成功したツール呼び出しをエラーに格下げしてはならない。内容はそのまま残し警告だけ出す。
          debugLogger.warn(
            `TRUNCATION failed for ${toolName}: ${
              truncErr instanceof Error ? truncErr.message : String(truncErr)
            }`,
          );
        }

        if (cancelIfFinished()) return;
        // 2) Append the deferred metadata now that the body is bounded.
        // 日本語: 2) 本文のサイズが確定したので、遅延していたメタデータを追記する。
        if (postToolUseAdditionalContext) {
          content = appendAdditionalContext(
            content,
            postToolUseAdditionalContext,
          );
        }
        if (reminderEnvelope) {
          content = appendAdditionalContext(content, reminderEnvelope);
        }

        // 3) Combined second pass: if metadata was appended and the assembled
        //    string blew past a doubled budget, bound it once more. Skip when
        //    the body was already persisted (contains the sentinel) to avoid
        //    nesting truncation headers. Only the string path is bounded here;
        //    Part[] outputs (e.g. MCP) rely on the per-message batch budget as
        //    their second-level bound — re-truncating a Part[] would mean
        //    re-merging text parts, not worth it for the rare large-metadata case.
        // 日本語:
        // 3) 合算後の 2 回目のパス: メタデータを追記した結果、組み立てた文字列が予算の 2 倍（許容係数）を超えたら
        //    もう一度だけ制限する。本文が既に退避済み（番兵文字列で始まる）の場合は、切り詰めヘッダーの入れ子を避けるため
        //    スキップする。ここで制限するのは文字列の場合だけで、Part[] 出力（MCP など）は 1 メッセージ単位のバッチ予算を
        //    2 段目の上限として頼る。Part[] を再度切り詰めるにはテキスト部分の再結合が必要で、メタデータが大きい
        //    まれなケースのためにそこまでする価値はない。
        if (
          (postToolUseAdditionalContext || reminderEnvelope) &&
          typeof content === 'string' &&
          !content.startsWith(TOOL_OUTPUT_TRUNCATED_PREFIX)
        ) {
          const baseThreshold =
            perToolMax ?? this.config.getTruncateToolOutputThreshold();
          // Match the first pass's char-only semantics for per-tool budgets;
          // only the global path keeps a (doubled) line cap.
          // 日本語: ツールごとの予算では 1 回目と同じく文字数のみとし、行数上限（2 倍）を持つのは全体閾値の経路だけ。
          const combinedLines =
            perToolMax !== undefined
              ? Number.POSITIVE_INFINITY
              : this.config.getTruncateToolOutputLines() * 2;
          if (content.length > baseThreshold * COMBINED_PASS_TOLERANCE_FACTOR) {
            try {
              const contentBeforeRecombination = content;
              const recombined = await truncateToolOutput(
                this.config,
                toolName,
                content,
                {
                  layer: 'combined',
                  source:
                    scheduledCall.tool.maxOutputChars !== undefined
                      ? 'per_tool'
                      : this.config.isTruncateToolOutputThresholdExplicit?.()
                        ? 'explicit'
                        : 'global',
                  threshold: baseThreshold * COMBINED_PASS_TOLERANCE_FACTOR,
                  lines: combinedLines,
                  keep: perToolKeep,
                },
                promptIdForTruncation,
                scheduledCall.request.callId,
              );
              recordBudgetReduction(
                contentBeforeRecombination,
                recombined.content,
                baseThreshold * COMBINED_PASS_TOLERANCE_FACTOR,
                staticBudgetSource,
              );
              content = recombined.content;
              mergePersistedOutputFiles(
                persistedOutputFilesForTruncation(
                  contentBeforeRecombination,
                  recombined,
                ),
              );
            } catch (truncErr) {
              debugLogger.warn(
                `TRUNCATION (combined) failed for ${toolName}: ${
                  truncErr instanceof Error
                    ? truncErr.message
                    : String(truncErr)
                }`,
              );
            }
          }
        }

        if (cancelIfFinished()) return;
        // Recompute AFTER truncation so it reflects the model-facing length;
        // the final batch pass recomputes it again after aggregate reduction.
        // 日本語: 切り詰めの「後」に再計算し、モデルが実際に見る長さを反映する。最後のバッチ処理で、全体の削減後にもう一度再計算される。
        contentLength =
          typeof content === 'string' ? content.length : undefined;

        const convertedResponse = convertToFunctionResponse(
          getModelFacingToolName(scheduledCall.request),
          callId,
          content,
          { recoveryText: toolResult.recoveryText, persistedOutputFiles },
        );
        // 【補足】convertToFunctionResponse で LLM へ返す functionResponse の Part 配列に変換し、
        // processToolResultImages で画像を処理する（モデルが画像を扱えない場合のビジョンブリッジ等）。
        const processedImages = await this.processToolResultImages(
          convertedResponse,
          signal,
          scheduledCall.request.executionOrigin,
        );
        if (cancelIfFinished()) return;
        const response = processedImages.responseParts;
        if (response !== convertedResponse) {
          contentLength = response.reduce(
            (total, part) => total + extractTextFromPartListUnion(part).length,
            0,
          );
        }
        const artifacts = [
          ...(toolResult.artifacts ?? []),
          ...(postToolUseArtifacts ?? []),
        ];
        // Raw media-policy artifacts, captured from the tool's OWN result —
        // deliberately excluding the PostToolUse hook artifacts merged into
        // `artifacts` above, which must never impersonate policy outputs.
        // 日本語: メディアポリシー用の生の成果物（artifact）。ツール「自身」の結果から取得し、上で `artifacts` に
        // マージした PostToolUse フックの成果物は意図的に除外する（フックの成果物がポリシー出力になりすましてはならない）。
        const policyArtifacts: PolicyArtifactBatch | undefined =
          scheduledCall.tool.mediaPolicyDescriptor &&
          toolResult.artifacts &&
          toolResult.artifacts.length > 0
            ? {
                toolName: canonicalName,
                invocationId: callId,
                executionOrigin: scheduledCall.request.executionOrigin ?? {
                  kind: 'model',
                },
                artifacts: toolResult.artifacts,
              }
            : undefined;
        // Model/client-origin successes enter the SAME OmniPolicySucceeded
        // boundary the fixed-policy orchestrator uses (memory design M
        // §7.1/§17): without this, an evidence-gathering call the advisor
        // suggested succeeds but is never recorded, so the next recall
        // reports the identical gap and the work is re-paid every session.
        // Awaited (the commit must not race the next turn's recall) and
        // internally never-throwing — collection failure cannot affect the
        // tool result (D12).
        // 日本語: モデル/クライアント由来の成功も、fixed-policy のオーケストレーターが使うのと同じ OmniPolicySucceeded の
        // 境界に入れる（memory design M §7.1/§17）。これがないと、アドバイザーが提案した証拠収集の呼び出しが成功しても
        // 記録されず、次の想起で同じ欠落が報告され、セッションのたびに同じ作業をやり直すことになる。
        // await する（コミットが次ターンの想起と競合してはならない）が、内部で例外を投げないので、収集の失敗が
        // ツール結果に影響することはない（D12）。
        // 【補足】`await import(...)` は動的 import。必要になったときだけモジュールを読み込む（循環依存や起動コストの回避）。
        if (
          policyArtifacts &&
          policyArtifacts.executionOrigin.kind !== 'fixed_policy' &&
          scheduledCall.tool.mediaPolicyDescriptor
        ) {
          const { collectModelPolicyCall } = await import(
            '../omni/policy/model-call-collection.js'
          );
          if (cancelIfFinished()) return;
          await collectModelPolicyCall({
            config: this.config,
            batch: policyArtifacts,
            descriptor: scheduledCall.tool.mediaPolicyDescriptor,
            args: scheduledCall.invocation.params as Record<string, unknown>,
            // The REAL execution window (approval wait excluded). Without
            // it the record would hold the collection window instead, and
            // a 98-minute audio extraction reads as 0.6s.
            // 日本語: 「実際の」実行時間帯（承認待ちは除く）。これがないと記録には収集処理の時間帯が入ってしまい、
            // 98 分かかった音声抽出が 0.6 秒と記録される。
            ...('executionStartTime' in scheduledCall &&
            typeof scheduledCall.executionStartTime === 'number'
              ? { startedAt: scheduledCall.executionStartTime }
              : {}),
            signal,
          });
          if (cancelIfFinished()) return;
        }
        const successResponse: CoreToolCallResponseInfo = {
          callId,
          responseParts: response,
          resultDisplay: this.compactResultDisplayForInteractiveHistory(
            toolResult.returnDisplay,
          ),
          error: undefined,
          errorType: undefined,
          executionStatus,
          contentLength,
          ...(persistedOutputFiles !== undefined
            ? { persistedOutputFiles }
            : {}),
          // Propagate modelOverride from skill tools. Use `in` to distinguish
          // "skill returned undefined (inherit)" from "non-skill tool (no field)".
          // 日本語: スキルツールの modelOverride を伝える。`in` 演算子で「スキルが undefined を返した（継承する）」と
          // 「スキル以外のツール（フィールド自体がない）」を区別する。
          ...(processedImages.modelOverride !== undefined
            ? { modelOverride: processedImages.modelOverride }
            : 'modelOverride' in toolResult
              ? { modelOverride: toolResult.modelOverride }
              : {}),
          ...(toolResult.terminateTurn ? { terminateTurn: true } : {}),
          ...(processedImages.visionBridgeNotice !== undefined
            ? { visionBridgeNotice: processedImages.visionBridgeNotice }
            : {}),
          ...(artifacts.length > 0 ? { artifacts } : {}),
          ...(policyArtifacts ? { policyArtifacts } : {}),
        };
        // After an APPROVED exit_plan_mode, swap the large `plan` argument
        // still sitting in the model turn's functionCall for a pointer to the
        // saved plan file. The blob otherwise stays in the model's attention
        // window and gets regurgitated into later responses (#6237). Keyed off
        // the approval llmContent prefixes (not just tool success) so
        // rejected/no-action results keep their plan text for revision. Must
        // run BEFORE setStatusInternal: completion callbacks may submit the
        // continuation turn synchronously, and it should already see the
        // sanitized history.
        // 日本語: exit_plan_mode が「承認」された後、モデルのターンの functionCall に残っている大きな `plan` 引数を、
        // 保存済みプランファイルへの参照に置き換える。そうしないとこの大きなテキストがモデルの注意範囲に残り、
        // 後の応答で繰り返し出力されてしまう（#6237）。判定はツールの成功だけでなく承認時の llmContent の接頭辞で行い、
        // 却下・アクションなしの結果では修正用にプラン本文を残す。setStatusInternal より「前」に実行する必要がある。
        // 完了コールバックが続きのターンを同期的に送信することがあり、その時点で整理済みの履歴が見えていなければならないため。
        if (
          canonicalName === ToolNames.EXIT_PLAN_MODE &&
          typeof toolResult.llmContent === 'string' &&
          PLAN_EXIT_APPROVED_LLM_CONTENT_PREFIXES.some((prefix) =>
            (toolResult.llmContent as string).startsWith(prefix),
          )
        ) {
          try {
            const planPath = this.config.getPlanFilePath();
            // Gate on the on-disk plan actually matching the in-history
            // text: savePlanBestEffort swallows filesystem errors, and the
            // pointer must never claim a save that failed or reference a
            // file holding a different plan. A missing/unreadable file
            // throws here and skips the redaction entirely.
            // 日本語: ディスク上のプランが履歴内のテキストと実際に一致する場合だけ置き換える。savePlanBestEffort は
            // ファイルシステムエラーを握りつぶすため、参照が失敗した保存を指したり、別のプランを含むファイルを
            // 指したりしてはならない。ファイルがない・読めない場合はここで例外となり、置き換え自体をスキップする。
            const savedPlan = fsSync.readFileSync(planPath, 'utf-8');
            const redacted = this.config
              .getLlmClient?.()
              ?.getChat()
              .redactApprovedPlanFromHistory(
                callId,
                approvedPlanRedactionText(planPath),
                savedPlan,
              );
            // The rewrite declines silently on a no-match call id, a
            // non-string plan argument, or in-history text differing from
            // the saved file — trace those so a "plan still in history"
            // report can tell a skipped rewrite from a run one.
            // 日本語: 書き換えは、call id が一致しない、plan 引数が文字列でない、履歴内テキストが保存ファイルと異なる、
            // のいずれかで黙って見送られる。「プランがまだ履歴に残っている」という報告があったとき、書き換えが
            // スキップされたのか実行されたのかを区別できるようトレースを残す。
            if (redacted === false) {
              debugLogger.debug(
                `Approved-plan redaction left history unchanged for ` +
                  `${callId}: no matching exit_plan_mode call, or its ` +
                  `plan text does not match ${planPath}.`,
              );
            }
          } catch (redactErr) {
            debugLogger.warn(
              `Skipping approved-plan redaction for ${callId} (plan file ` +
                `unavailable?): ${
                  redactErr instanceof Error
                    ? redactErr.message
                    : String(redactErr)
                }`,
            );
          }
        }
        if (
          cancelAfterPostProcessing(
            artifacts,
            {
              persistedOutputFiles: successResponse.persistedOutputFiles,
              visionBridgeNotice: successResponse.visionBridgeNotice,
            },
            successResponse,
          )
        ) {
          return;
        }
        observeProducerOutput(successResponse);
        this.setStatusInternal(callId, 'success', successResponse);
        // Mirrors setToolSpanFailure/setToolSpanCancelled — every tool span
        // ends with an explicit `success` attribute so backends can filter
        // failures the same way they filter llm_request failures.
        // 日本語: setToolSpanFailure / setToolSpanCancelled と対になる処理。すべてのツール span が明示的な `success`
        // 属性を持って終わるので、バックエンドは llm_request の失敗と同じ方法でツールの失敗を絞り込める。
        try {
          span.setAttribute('success', true);
        } catch {
          // OTel errors must not block API behavior.
          //
          // 日本語
          // OTel のエラーで API の処理を妨げてはいけません。
        }
        const result = response.find(
          (part) => part.functionResponse !== undefined,
        )?.functionResponse?.response;
        if (result !== undefined) {
          this.safelyAddToolCallResultAttributes(span, result);
        }
      } else {
        // It is a failure
        // PostToolUseFailure Hook
        // 日本語: ここからは失敗時の処理。PostToolUseFailure フックを発火する。
        // 【補足】preserveErrorBody: タイムアウト、または「isError=true だが error 未設定」（本文自体がエラー詳細）の場合は
        // エラー本文（llmContent）をそのまま残す経路を使う。それ以外はエラーメッセージのみを返す経路。
        const preserveErrorBody =
          isTimeout ||
          (toolResult.isError === true && toolResult.error === undefined);
        let errorMessage = failureMessage;
        let errorPersistedOutputFiles = toolResult.persistedOutputFiles
          ? [...toolResult.persistedOutputFiles]
          : toolResult.persistedOutputFiles;
        let failureHookAdditionalContext: string | undefined;
        let failureHookArtifacts: ToolArtifact[] | undefined;
        if (hooksEnabled && messageBus) {
          const failureHookResult = await this.withHookSpan(
            {
              hookEvent: 'PostToolUseFailure',
              toolName: canonicalName,
              toolUseId,
              isInterrupt: false,
            },
            () =>
              safelyFirePostToolUseFailureHook(
                messageBus,
                toolUseId,
                canonicalName,
                toolInput,
                failureMessage,
                false,
                signal,
                this.config.getApprovalMode(),
                callId,
                elapsedExecutionMs(),
                this.hookOwners.get(callId),
              ),
            this.postToolUseFailureEndMeta,
          );
          if (cancelIfFinished()) return;
          if (failureHookResult.endsTurn) {
            this.hookStopReasons.set(
              callId,
              failureHookResult.stopReason || 'No reason provided',
            );
          }

          // Append additional context from hook if provided
          // 日本語: フックが追加コンテキストを返した場合は追記する（本文を残す経路では最後の Part に、それ以外はエラーメッセージに）。
          if (
            failureHookResult.additionalContext &&
            !this.keepFailureContextForParent(
              callId,
              failureHookResult.additionalContext,
            )
          ) {
            if (preserveErrorBody) {
              failureHookAdditionalContext =
                failureHookResult.additionalContext;
            } else {
              errorMessage += `\n\n${failureHookResult.additionalContext}`;
            }
          }
          failureHookArtifacts = failureHookResult.artifacts;
        }

        if (preserveErrorBody) {
          // The generic gate stands down for a marked body; bound the failure
          // detail at the producer's own declared budget instead — char-only,
          // mirroring the success path's per-tool pass. An honest producer is
          // a no-op under its own budget; anything appended after the mark
          // stays bounded. A marked producer with no declared budget keeps
          // the stand-down (it claims the sizing decision for itself).
          // 日本語: 予算適用済みの印（outputBudgetApplied）が付いた本文には汎用ゲートが手を出さない。その代わり、
          // 失敗の詳細はツール自身が宣言した予算で制限する（成功経路のツール別パスと同じく文字数のみ）。正直なツールなら
          // 自分の予算内なので何も起きず、印の後に追記されたものも制限内に収まる。印付きで予算を宣言していないツールは
          // 汎用ゲートを見送ったまま（サイズの判断を自分で引き受けたとみなす）。
          const markedProducerBudget =
            toolResult.outputBudgetApplied === true
              ? scheduledCall.tool.maxOutputChars
              : undefined;
          let errorContent: {
            content: PartListUnion;
            persistedOutputFiles?: string[];
          };
          if (markedProducerBudget !== undefined) {
            try {
              const truncated = await truncateLlmContent(
                this.config,
                toolName,
                toolResult.llmContent,
                {
                  threshold: markedProducerBudget,
                  lines: Number.POSITIVE_INFINITY,
                  keep: scheduledCall.tool.truncateKeep,
                },
                scheduledCall.request.prompt_id,
                scheduledCall.request.callId,
              );
              recordBudgetReduction(
                toolResult.llmContent,
                truncated.content,
                markedProducerBudget,
                'per_tool',
              );
              errorContent = {
                content: truncated.content,
                persistedOutputFiles: persistedOutputFilesForTruncation(
                  toolResult.llmContent,
                  truncated,
                ),
              };
            } catch (truncErr) {
              // A truncation/IO failure must never demote the result — keep
              // the detail and warn, same as the success-path pass.
              // 日本語: 切り詰めや I/O の失敗で結果を格下げしてはならない。成功経路と同じく詳細を残して警告だけ出す。
              debugLogger.warn(
                `TRUNCATION (failure detail) failed for ${toolName}: ${
                  truncErr instanceof Error
                    ? truncErr.message
                    : String(truncErr)
                }`,
              );
              errorContent = { content: toolResult.llmContent };
            }
          } else {
            errorContent = await this.maybePersistLargeToolResult(
              callId,
              toolName,
              toolResult.llmContent,
              toolResult.outputBudgetApplied === true,
              scheduledCall.request.prompt_id,
            );
          }
          if (cancelIfFinished()) return;
          if (markedProducerBudget === undefined)
            recordBudgetReduction(
              toolResult.llmContent,
              errorContent.content,
              this.config.getTruncateToolOutputThreshold() + GATE_HEADROOM,
              globalBudgetSource,
            );
          let responseParts = convertToFunctionErrorResponse(
            getModelFacingToolName(scheduledCall.request),
            callId,
            errorContent.content,
            failureMessage,
          );
          const bodyError =
            responseParts[0]?.functionResponse?.response?.['error'];
          if (failureHookAdditionalContext && responseParts.length > 0) {
            const lastIndex = responseParts.length - 1;
            responseParts = [...responseParts];
            responseParts[lastIndex] = appendContextToResponsePart(
              responseParts[lastIndex],
              failureHookAdditionalContext,
            );
          }
          const processedImages = await this.processToolResultImages(
            responseParts,
            signal,
            scheduledCall.request.executionOrigin,
          );
          if (cancelIfFinished()) return;
          responseParts = processedImages.responseParts;

          const contentLength = responseParts.reduce((total, part) => {
            const error = part.functionResponse?.response?.['error'];
            return total + (typeof error === 'string' ? error.length : 0);
          }, 0);
          const artifacts = [
            ...(toolResult.artifacts ?? []),
            ...(failureHookArtifacts ?? []),
          ];
          const persistedOutputFiles =
            errorPersistedOutputFiles === undefined &&
            errorContent.persistedOutputFiles === undefined
              ? undefined
              : Array.from(
                  new Set([
                    ...(errorPersistedOutputFiles ?? []),
                    ...(errorContent.persistedOutputFiles ?? []),
                  ]),
                );
          if (
            cancelAfterPostProcessing(artifacts, {
              persistedOutputFiles,
              visionBridgeNotice: processedImages.visionBridgeNotice,
            })
          ) {
            return;
          }
          const settledErrorMessage =
            !isTimeout && typeof bodyError === 'string'
              ? bodyError
              : failureMessage;
          let resultDisplay = toolResult.returnDisplay;
          if (
            !isTimeout &&
            typeof resultDisplay === 'string' &&
            !resultDisplay.trim()
          ) {
            resultDisplay = settledErrorMessage;
          }
          const errorResponse: CoreToolCallResponseInfo = {
            callId,
            responseParts,
            resultDisplay:
              this.compactResultDisplayForInteractiveHistory(resultDisplay),
            error: new Error(settledErrorMessage),
            errorType: executionErrorType ?? ToolErrorType.UNKNOWN,
            executionStatus,
            contentLength,
            ...(persistedOutputFiles !== undefined
              ? { persistedOutputFiles }
              : {}),
            ...(processedImages.modelOverride !== undefined
              ? { modelOverride: processedImages.modelOverride }
              : {}),
            ...(processedImages.visionBridgeNotice !== undefined
              ? { visionBridgeNotice: processedImages.visionBridgeNotice }
              : {}),
            ...(artifacts.length > 0 ? { artifacts } : {}),
          };
          observeProducerOutput(errorResponse);
          this.setStatusInternal(callId, 'error', errorResponse);
          setToolSpanFailure(
            span,
            isTimeout
              ? TOOL_FAILURE_KIND_TIMEOUT
              : TOOL_FAILURE_KIND_TOOL_ERROR,
            isTimeout
              ? TOOL_SPAN_STATUS_TOOL_TIMEOUT
              : TOOL_SPAN_STATUS_TOOL_ERROR,
          );
          return;
        }

        // Truncate oversized error messages (e.g., large stderr)
        // 日本語: 大きすぎるエラーメッセージ（例: 巨大な stderr）を切り詰める
        const errorGateThreshold =
          this.config.getTruncateToolOutputThreshold() + GATE_HEADROOM;
        // Only skip when the message still IS the body the producer sized.
        // Producers that build `error.message` separately (spawn/setup
        // failures) and any failure-hook context appended above both change the
        // string, so those keep the gate.
        // 日本語: スキップするのは、メッセージがツール自身でサイズ調整した本文そのものである場合だけ。`error.message` を
        // 別に組み立てるツール（起動・準備の失敗）や、上で失敗フックのコンテキストを追記した場合は文字列が変わるので、
        // ゲートを通す。
        const errorBodyAlreadyBounded =
          toolResult.outputBudgetApplied === true &&
          errorMessage === toolResult.llmContent;
        if (
          canonicalName !== ToolNames.EXEC &&
          errorMessage.length > errorGateThreshold &&
          !errorBodyAlreadyBounded &&
          !isAlreadyTruncated(errorMessage) &&
          !this.schedulerOptions.isFinished?.()
        ) {
          const persistResult = await persistAndTruncateToolResult(
            callId,
            toolName,
            errorMessage,
            this.config,
            scheduledCall.request.prompt_id,
          );
          if (cancelIfFinished()) return;
          recordBudgetReduction(
            errorMessage,
            persistResult.content,
            errorGateThreshold,
            globalBudgetSource,
          );
          errorMessage = persistResult.content;
          errorPersistedOutputFiles = Array.from(
            new Set([
              ...(errorPersistedOutputFiles ?? []),
              ...(persistResult.outputFile ? [persistResult.outputFile] : []),
            ]),
          );
        }

        const error = new Error(errorMessage);
        // Match createErrorResponse's legacy string fallback, including failure-hook context.
        // 日本語: createErrorResponse の旧来の文字列フォールバック（失敗フックのコンテキストを含む）に合わせる。
        // 【補足】returnDisplay が文字列なら undefined を渡してエラーメッセージを表示に使わせ、シェル結果の表示なら
        // text だけを（切り詰め後の）エラーメッセージに差し替える。
        let errorResponse = createErrorResponse(
          scheduledCall.request,
          error,
          executionErrorType ?? ToolErrorType.UNKNOWN,
          executionStatus,
          failureHookArtifacts,
          typeof toolResult.returnDisplay === 'string'
            ? undefined
            : this.compactResultDisplayForInteractiveHistory(
                isShellResultDisplay(toolResult.returnDisplay)
                  ? { ...toolResult.returnDisplay, text: errorMessage }
                  : toolResult.returnDisplay,
              ),
        );
        if (errorPersistedOutputFiles !== undefined) {
          errorResponse.persistedOutputFiles = Array.from(
            new Set(errorPersistedOutputFiles),
          );
        }
        // 【補足】エラー結果にも画像（トップレベル、または functionResponse.parts 内に入れ子）が含まれていれば、
        // 画像処理（ビジョンブリッジ等）を通したうえでエラー応答に添付する。EXEC ツールの場合は音声 Part も添付する。
        const imageParts = normalizeParts(toolResult.llmContent).flatMap(
          (part) => {
            const nestedImages = (part.functionResponse?.parts ?? [])
              .filter((nested) => isImagePart(nested as Part))
              .map((nested) => nested as Part);
            return isImagePart(part) ? [part, ...nestedImages] : nestedImages;
          },
        );
        if (imageParts.length > 0) {
          const basePart = errorResponse.responseParts[0];
          const functionResponse = basePart?.functionResponse;
          const imageErrorParts = functionResponse
            ? [
                {
                  ...basePart,
                  functionResponse: {
                    ...functionResponse,
                    parts: imageParts,
                  },
                },
              ]
            : errorResponse.responseParts;
          const processedImages = await this.processToolResultImages(
            imageErrorParts,
            signal,
            scheduledCall.request.executionOrigin,
          );
          if (cancelIfFinished()) return;
          const bridgedErrorParts = processedImages.responseParts;
          if (
            bridgedErrorParts !== imageErrorParts ||
            this.config.getEffectiveInputModalities?.()?.image === true
          ) {
            errorResponse = {
              ...errorResponse,
              responseParts: bridgedErrorParts,
              contentLength: bridgedErrorParts.reduce((total, part) => {
                const response = part.functionResponse?.response;
                const text = response?.['error'] ?? response?.['output'];
                return total + (typeof text === 'string' ? text.length : 0);
              }, 0),
              ...(processedImages.modelOverride !== undefined
                ? { modelOverride: processedImages.modelOverride }
                : {}),
              ...(processedImages.visionBridgeNotice !== undefined
                ? { visionBridgeNotice: processedImages.visionBridgeNotice }
                : {}),
            };
          }
        }
        if (canonicalName === ToolNames.EXEC) {
          const audioParts = normalizeParts(toolResult.llmContent).filter(
            (part) => part.inlineData?.mimeType?.startsWith('audio/'),
          );
          const response = errorResponse.responseParts[0]?.functionResponse;
          if (response && audioParts.length > 0) {
            response.parts = [...(response.parts ?? []), ...audioParts];
          }
        }
        if (
          cancelAfterPostProcessing(
            [...(toolResult.artifacts ?? []), ...(failureHookArtifacts ?? [])],
            {
              persistedOutputFiles: errorResponse.persistedOutputFiles,
              visionBridgeNotice: errorResponse.visionBridgeNotice,
            },
          )
        ) {
          return;
        }
        observeProducerOutput(errorResponse);
        this.setStatusInternal(callId, 'error', errorResponse);
        setToolSpanFailure(
          span,
          TOOL_FAILURE_KIND_TOOL_ERROR,
          TOOL_SPAN_STATUS_TOOL_ERROR,
        );
      }
    } catch (executionError: unknown) {
      const errorMessage =
        executionError instanceof Error
          ? executionError.message
          : String(executionError);
      // Distinguish user cancellation from real tool exceptions on the
      // execution sub-span so trace backends filtering for errors do not
      // see false positives. Both are still success: false; only the
      // sanitized error message and (for cancellation) the UNSET status
      // differ.
      // 日本語: 実行サブ span 上で、ユーザーによるキャンセルと本物のツール例外を区別し、エラーで絞り込むトレース
      // バックエンドに誤検知を見せないようにする。どちらも success: false だが、サニタイズ済みエラーメッセージと
      // （キャンセル時の）UNSET ステータスだけが異なる。
      // 【補足】executionThrew: execute() の決着前（実行中）に例外が出たか。false なら決着後の後処理での例外か、
      // 実行開始前（not_started）の例外。
      const executionThrew =
        !executionSettled && executionStatus !== 'not_started';
      const explicitErrorType = (
        executionError as { errorType?: ToolErrorType } | undefined
      )?.errorType;
      const executionTimedOut =
        executionThrew && explicitErrorType === ToolErrorType.EXECUTION_TIMEOUT;
      const aborted = signal.aborted && !executionTimedOut;
      if (executionThrew) {
        executionStatus = aborted ? 'cancelled' : 'error';
        executionSettled = true;
        try {
          this.schedulerOptions.onToolExecutionSettled?.(
            callId,
            executionStatus,
            elapsedExecutionMs() ?? 0,
          );
        } catch (error) {
          debugLogger.warn('Tool lifecycle end observer failed:', error);
        }
      }
      const exceptionErrorType =
        explicitErrorType ??
        (executionThrew && scheduledCall.tool instanceof DiscoveredMCPTool
          ? ToolErrorType.MCP_TOOL_ERROR
          : ToolErrorType.UNHANDLED_EXCEPTION);
      if (execSpan) {
        const failedExecSpan = execSpan;
        execSpan = undefined;
        endToolExecutionSpan(failedExecSpan, {
          success: false,
          error: aborted
            ? TOOL_SPAN_STATUS_TOOL_CANCELLED
            : executionTimedOut
              ? TOOL_SPAN_STATUS_TOOL_TIMEOUT
              : TOOL_SPAN_STATUS_TOOL_EXCEPTION,
          cancelled: aborted,
          executionStatus,
          errorType:
            executionStatus === 'error' ? exceptionErrorType : undefined,
        });
      }

      if (
        executionError instanceof ManagedRuntimeOutcomeUnknownError &&
        this.schedulerOptions.onManagedRuntimeOutcomeUnknown
      ) {
        throw executionError;
      }
      if (executionThrew) {
        this.schedulerOptions.onManagedToolExecutionSettled?.(callId);
      }

      const cancelMessage = executionThrew
        ? cancelledBeforeCompletionMessage(signal)
        : cancelledAfterCompletionMessage(signal);
      if (cancelIfFinished(cancelMessage)) return;
      if (aborted) {
        // PostToolUseFailure Hook (user interrupt)
        // `executionThrew` distinguishes a tool interrupted mid-flight (its
        // work did NOT finish) from a throw raised after `execute()` already
        // settled — e.g. by a post-processing transform.
        // 日本語: PostToolUseFailure フック（ユーザーによる中断）。`executionThrew` により、実行途中で中断された
        // ツール（処理は完了していない）と、`execute()` の決着後に（例えば後処理の変換で）投げられた例外を区別する。
        let failureMessage = cancelMessage;
        let failureHookArtifacts: ToolArtifact[] | undefined;
        if (hooksEnabled && messageBus) {
          const failureHookResult = await this.withHookSpan(
            {
              hookEvent: 'PostToolUseFailure',
              toolName: canonicalName,
              toolUseId,
              isInterrupt: true,
            },
            () =>
              safelyFirePostToolUseFailureHook(
                messageBus,
                toolUseId,
                canonicalName,
                toolInput,
                failureMessage,
                true,
                signal,
                this.config.getApprovalMode(),
                callId,
                elapsedExecutionMs(),
                this.hookOwners.get(callId),
              ),
            this.postToolUseFailureEndMeta,
          );
          if (cancelIfFinished(cancelMessage)) return;

          // Append additional context from hook if provided
          // 日本語: フックが追加コンテキストを返した場合は失敗メッセージに追記する。
          if (
            failureHookResult.additionalContext &&
            !this.keepFailureContextForParent(
              callId,
              failureHookResult.additionalContext,
            )
          ) {
            failureMessage += `\n\n${failureHookResult.additionalContext}`;
          }
          failureHookArtifacts = failureHookResult.artifacts;
        }
        const cancelledResponse = createCancelledResponse(
          scheduledCall.request,
          failureMessage,
          executionStatus,
          failureHookArtifacts,
        );
        observeProducerOutput(cancelledResponse, true);
        this.setStatusInternal(callId, 'cancelled', cancelledResponse);
        setToolSpanCancelled(span);
        return;
      } else {
        // PostToolUseFailure Hook
        // 日本語: PostToolUseFailure フック（中断ではない本物の例外の場合）
        let exceptionErrorMessage = errorMessage;
        let failureHookArtifacts: ToolArtifact[] | undefined;
        if (hooksEnabled && messageBus) {
          const failureHookResult = await this.withHookSpan(
            {
              hookEvent: 'PostToolUseFailure',
              toolName: canonicalName,
              toolUseId,
              isInterrupt: false,
            },
            () =>
              safelyFirePostToolUseFailureHook(
                messageBus,
                toolUseId,
                canonicalName,
                toolInput,
                errorMessage,
                false,
                signal,
                this.config.getApprovalMode(),
                callId,
                elapsedExecutionMs(),
                this.hookOwners.get(callId),
              ),
            this.postToolUseFailureEndMeta,
          );
          if (cancelIfFinished(cancelMessage)) return;
          if (failureHookResult.endsTurn) {
            this.hookStopReasons.set(
              callId,
              failureHookResult.stopReason || 'No reason provided',
            );
          }

          // Append additional context from hook if provided
          // 日本語: フックが追加コンテキストを返した場合は例外のエラーメッセージに追記する。
          if (
            failureHookResult.additionalContext &&
            !this.keepFailureContextForParent(
              callId,
              failureHookResult.additionalContext,
            )
          ) {
            exceptionErrorMessage += `\n\n${failureHookResult.additionalContext}`;
          }
          failureHookArtifacts = failureHookResult.artifacts;
        }
        if (signal.aborted && !executionTimedOut) {
          const cancelledResponse = createCancelledResponse(
            scheduledCall.request,
            // The abort landed while the failure hook was running; the
            // tool's own outcome is still what `executionThrew` says.
            // 日本語: 中断は失敗フックの実行中に届いた。ツール自体の結果は依然として `executionThrew` が示すとおり。
            executionThrew
              ? cancelledBeforeCompletionMessage(signal)
              : cancelledAfterCompletionMessage(signal),
            executionStatus,
            failureHookArtifacts,
          );
          observeProducerOutput(cancelledResponse, true);
          this.setStatusInternal(callId, 'cancelled', cancelledResponse);
          setToolSpanCancelled(span);
          return;
        }
        const errorResponse = createErrorResponse(
          scheduledCall.request,
          executionError instanceof Error
            ? new Error(exceptionErrorMessage)
            : new Error(String(executionError)),
          exceptionErrorType,
          executionStatus,
          failureHookArtifacts,
        );
        // A throw raised after the producer already settled replaces its
        // outcome: the error body is not a derivation of the tool output, so
        // it must not inherit the producer's raw size or budget attribution.
        // 日本語: ツールが決着した後に投げられた例外は、その結果を置き換える。エラー本文はツール出力から派生したもの
        // ではないので、ツールの生サイズや予算の帰属を引き継いではならない（replacement=true で渡す）。
        observeProducerOutput(errorResponse, true);
        this.setStatusInternal(callId, 'error', errorResponse);
        setToolSpanFailure(
          span,
          TOOL_FAILURE_KIND_TOOL_EXCEPTION,
          TOOL_SPAN_STATUS_TOOL_EXCEPTION,
        );
      }
    } finally {
      // 【補足】成功・失敗・例外のいずれでも、中断転送リスナーとスリープ抑止を必ず解放する。
      removeParentAbortForward?.();
      sleepInhibitorHandle.release();
    }
  }

  // 【補足】バッチ内の全ツール呼び出しが終端状態（success / error / cancelled）になったかを確認し、
  // そうなら完了処理を行う。setStatusInternal の状態遷移後などから呼ばれる。主な手順:
  // 1. toolCalls を空にして完了済み呼び出しを取り出す（isFinalizingToolCalls で再入を抑止）
  // 2. 呼び出しのリソース解放を待ち、バッチ出力予算を適用
  // 3. PostToolBatch フックを発火し、停止・追加コンテキスト・成果物を反映
  // 4. PreToolUse 等のフックコンテキストを追記して最終予算を再適用
  // 5. span の確定、テレメトリ記録（logToolCall）、結果の記録
  // 6. onAllToolCallsComplete コールバック（設定元は packages/cli/src/services/interactive-mod-tool-scheduler.ts
  //    （useReactToolScheduler.ts から利用）、packages/core/src/core/agent-loop.ts、
  //    packages/core/src/core/nonInteractiveToolExecutor.ts、packages/core/src/agents/runtime/agent-core.ts など）で結果を受け渡す
  // 7. finally で呼び出しごとの状態マップを掃除し、待機中のリクエストキューを処理する
  private async checkAndNotifyCompletion(): Promise<void> {
    const allCallsAreTerminal = this.toolCalls.every(
      (call) =>
        call.status === 'success' ||
        call.status === 'error' ||
        call.status === 'cancelled',
    );

    if (this.toolCalls.length > 0 && allCallsAreTerminal) {
      let completedCalls = [...this.toolCalls] as CompletedToolCall[];
      const provenanceByCall = new Map(
        completedCalls.map((call) => [
          call.request.callId,
          call.response.responseParts
            .map(getToolOutputProvenance)
            .find(Boolean),
        ]),
      );
      this.toolCalls = [];
      this.isFinalizingToolCalls = true;
      const batch = this.activeRequest;
      // Captured before PostToolBatch, which can rewrite a cancelled call
      // into an error; a cancelled call never delivers PreToolUse context.
      // 日本語: PostToolBatch はキャンセルされた呼び出しをエラーに書き換えることがあるので、その前に取得しておく。
      // キャンセルされた呼び出しが PreToolUse のコンテキストを届けることはない。
      const preToolUseContextCallIds = new Set(
        completedCalls
          .filter((call) => call.status !== 'cancelled')
          .map((call) => call.request.callId),
      );
      const callSignals = new Map(
        completedCalls.map((call) => [
          call.request.callId,
          this.callIdToPostToolBatchSignal.get(call.request.callId),
        ]),
      );
      const batchSignal = completedCalls
        .map((call) =>
          this.callIdToPostToolBatchSignal.get(call.request.callId),
        )
        .find((candidate): candidate is AbortSignal => !!candidate);
      for (const call of completedCalls) {
        this.callIdToPostToolBatchSignal.delete(call.request.callId);
      }

      let messageBus: MessageBus | undefined;
      try {
        messageBus = this.postToolBatchEnabledForBatch
          ? this.config.getMessageBus()
          : undefined;
      } catch (error) {
        debugLogger.warn(
          `PostToolBatch hook setup failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      try {
        const releases = completedCalls.flatMap((call) => {
          const pending = this.invocationReleases.get(call.request.callId);
          this.invocationReleases.delete(call.request.callId);
          return pending ? [pending] : [];
        });
        if (releases.length > 0) await Promise.all(releases);
        const batchBudget = this.config.getToolOutputBatchBudget?.();
        if (
          messageBus &&
          batchBudget !== undefined &&
          Number.isFinite(batchBudget)
        ) {
          completedCalls = await this.applyBatchOutputBudget(completedCalls);
        }

        if (messageBus && !this.schedulerOptions.isFinished?.()) {
          const batchToolCalls = completedCalls.map(toPostToolBatchToolCall);
          const permissionMode = this.config.getApprovalMode();
          const fireBatchHook = () =>
            this.withHookSpan(
              { hookEvent: 'PostToolBatch', toolName: 'batch' },
              () =>
                firePostToolBatchHook(
                  messageBus,
                  batchToolCalls,
                  permissionMode,
                  batchSignal,
                  this.hookOwners.get(completedCalls[0]?.request.callId),
                ),
              (r) =>
                r.hookError
                  ? {
                      success: false,
                      error: r.hookError,
                      shouldStop: false,
                      postBatchStop: false,
                    }
                  : {
                      success: true,
                      shouldStop: r.shouldStop || r.endsTurn === true,
                      hasAdditionalContext: !!r.additionalContext,
                      hasArtifacts: !!r.artifacts?.length,
                      blockType:
                        r.shouldStop || r.endsTurn ? 'stop' : undefined,
                      postBatchStop: r.shouldStop || r.endsTurn === true,
                      postBatchStopReason:
                        r.shouldStop || r.endsTurn
                          ? r.stopReason || 'no reason given'
                          : undefined,
                    },
            );
          const batchParentSpan = this.postToolBatchSpanCallId
            ? this.toolSpans.get(this.postToolBatchSpanCallId)
            : undefined;
          const batchHookResult = await (batchParentSpan
            ? runInToolSpanContext(batchParentSpan, fireBatchHook)
            : fireBatchHook());

          // Order matters: stop replaces the last response, so append
          // additionalContext only after the stop decision is applied.
          // 日本語: 順序が重要。停止は最後の応答を置き換えるので、additionalContext の追記は停止判定を適用した後に行う。
          if (batchHookResult.shouldStop) {
            const stopMessage =
              batchHookResult.stopReason ||
              'Execution stopped by PostToolBatch hook';
            debugLogger.info(
              `PostToolBatch hook stopped batch (${completedCalls.length} calls): ${
                batchHookResult.stopReason || 'no reason given'
              }`,
            );
            completedCalls = withPostToolBatchStop(completedCalls, stopMessage);
            const stoppedCall = completedCalls.at(-1);
            if (stoppedCall)
              provenanceByCall.delete(stoppedCall.request.callId);
            const stoppedSpan = stoppedCall
              ? this.toolSpans.get(stoppedCall.request.callId)
              : undefined;
            if (stoppedSpan) {
              setToolSpanFailure(
                stoppedSpan,
                TOOL_FAILURE_KIND_POST_HOOK_STOPPED,
                stopMessage,
              );
            } else {
              // Known gap: on a mixed batch the stopped call (last completed)
              // can differ from the deferred-span call (last validating), so
              // post_hook_stopped has no span to attach to.
              // 日本語: 既知の欠落: 種類が混在するバッチでは、停止された呼び出し（最後に完了したもの）と span の確定を
              // 遅らせた呼び出し（最後に validating だったもの）が異なることがあり、post_hook_stopped を付ける span がない。
              debugLogger.debug(
                `PostToolBatch stop: no tool span for stopped call ${stoppedCall?.request.callId}; post_hook_stopped not recorded`,
              );
            }
          }

          const lastCallId = completedCalls.at(-1)?.request.callId;
          if (
            batchHookResult.endsTurn &&
            lastCallId !== undefined &&
            !completedCalls.some(({ request }) =>
              this.hookStopReasons.has(request.callId),
            )
          ) {
            this.hookStopReasons.set(
              lastCallId,
              batchHookResult.stopReason || 'No reason provided',
            );
          }

          completedCalls = withPostToolBatchAdditionalContext(
            completedCalls,
            batchHookResult.additionalContext,
          );
          completedCalls = withPostToolBatchArtifacts(
            completedCalls,
            batchHookResult.artifacts,
          );
        }
        completedCalls = completedCalls.map((call) => {
          const hookStopReason = this.hookStopReasons.get(call.request.callId);
          return hookStopReason === undefined
            ? call
            : { ...call, response: { ...call.response, hookStopReason } };
        });

        // After PostToolBatch so a batch stop cannot erase it, and before the
        // final budget so the batch/send caps still bound it. A call whose
        // turn is aborted before its result is recorded keeps its output but
        // not the context.
        // 日本語: PostToolBatch の後に行うのはバッチ停止で消されないようにするため、最終予算の前に行うのは
        // バッチ/送信の上限で引き続き制限されるようにするため。結果が記録される前にターンが中断された呼び出しは、
        // 出力は保持するがコンテキストは付けない。
        const isAborted = (callId: string) =>
          callSignals.get(callId)?.aborted === true;
        const hookContexts = this.takeHookContexts(
          completedCalls,
          (callId) =>
            preToolUseContextCallIds.has(callId) && !isAborted(callId),
        );
        completedCalls = completedCalls.map((call) => {
          const provenance = provenanceByCall.get(call.request.callId);
          return provenance
            ? {
                ...call,
                response: {
                  ...call.response,
                  // The provenance stamp spreads each part, which drops the
                  // non-enumerable recovery handle, so re-attach it last.
                  // 日本語: 来歴スタンプは各 Part をスプレッドでコピーするため、列挙不可（non-enumerable）の
                  // 復元ハンドルが落ちる。そのため最後に付け直す。
                  responseParts: attachToolOutputRecovery(
                    attachToolOutputProvenance(
                      call.response.responseParts,
                      provenance,
                    ),
                    call.response.responseParts
                      .map(getToolOutputRecovery)
                      .find(Boolean) ?? {},
                  ),
                },
              }
            : call;
        });
        const withoutHookContext = completedCalls;

        // Hooks may replace responses or append context, so enforce the same
        // final invariant again after PostToolBatch.
        // 日本語: フックは応答を置き換えたりコンテキストを追記したりできるので、PostToolBatch の後に同じ最終不変条件
        // （バッチ出力予算）を再び適用する。
        completedCalls = await this.applyBatchOutputBudget(
          appendHookContexts(withoutHookContext, hookContexts),
        );
        // The budget can await persistence. If a call's turn was aborted
        // meanwhile, redo the budget without that call's context rather than
        // cutting it out of already-budgeted text.
        // 日本語: 予算適用は永続化を await することがある。その間に呼び出しのターンが中断された場合は、予算適用済みの
        // テキストから切り取るのではなく、その呼び出しのコンテキストを除いて予算適用をやり直す。
        while ([...hookContexts.keys()].some(isAborted)) {
          for (const callId of [...hookContexts.keys()]) {
            if (isAborted(callId)) hookContexts.delete(callId);
          }
          completedCalls = await this.applyBatchOutputBudget(
            appendHookContexts(withoutHookContext, hookContexts),
          );
        }

        if (batchSignal?.aborted && this.pendingNestedTools.size > 0) {
          const ownPending = [...this.pendingNestedTools]
            .filter(([, owner]) => owner === batch)
            .map(([pending]) => pending);
          if (ownPending.length > 0) await Promise.allSettled(ownPending);
          // An earlier exec can leave an aborted child in a hook. Detach
          // those children so they can't hold this batch's completed results
          // or block the next batch's nested calls.
          // 日本語: 以前の exec が中断済みの子をフック内に残していることがある。その子を切り離し、このバッチの
          // 完了結果を保持し続けたり、次のバッチの入れ子呼び出しをブロックしたりしないようにする。
          if (this.pendingNestedTools.size > 0) {
            this.pendingNestedTools.clear();
            this.nestedToolScheduler = undefined;
            this.nestedToolCalls = [];
          }
        }

        for (const call of completedCalls) {
          this.finalizeToolSpan(call.request.callId, true);
        }

        // A cancelled batch can settle after /clear rotates this Config.
        // 日本語: キャンセルされたバッチは、/clear でこの Config のセッションが切り替わった後に決着することがある
        // （その場合は別セッションのテレメトリとして記録しない）。
        const ownsTelemetry =
          this.activeSessionId === this.config.getSessionId();
        for (const call of completedCalls) {
          const provenance =
            call.response.responseParts
              .map(getToolOutputProvenance)
              .find(Boolean) ?? provenanceByCall.get(call.request.callId);
          // Read the recovery handle before the provenance spread drops it.
          // 日本語: 来歴のスプレッドで失われる前に復元ハンドルを読み取っておく。
          const recovery =
            call.response.responseParts
              .map(getToolOutputRecovery)
              .find(Boolean) ?? {};
          call.response.responseParts = attachToolOutputRecovery(
            attachToolOutputProvenance(
              call.response.responseParts,
              provenance ?? {
                callId: call.request.callId,
                toolName: getModelFacingToolName(call.request),
                promptId: call.request.prompt_id,
                toolType:
                  call.tool instanceof DiscoveredMCPTool ? 'mcp' : 'native',
              },
            ),
            recovery,
          );
          this.runtimeContentGeneratorViews.delete(call.request.callId);
          // A call its owner refused to launch never ran.
          // 日本語: 所有者が起動を拒否した呼び出しは実行されていないので、ツール呼び出しとしてログに残さない。
          if (
            !this.launchRefusedCallIds.delete(call.request.callId) &&
            ownsTelemetry
          ) {
            logToolCall(this.config, new ToolCallEvent(call, this.config));
          }
        }

        if (!this.schedulerOptions.isFinished?.()) {
          this.recordToolResults(completedCalls);
        }

        // Notify observers that the display list is empty before awaiting the
        // completion callback: the TUI commits the finalized tool_group to
        // history inside that callback, which may await the entire next model
        // turn (#9121). Deferring this notify to the finally block pinned the
        // completed group at the bottom of the virtualized list until the
        // next tool call arrived (#9420). Placed immediately before the
        // callback (no await in between) so the clear and the history commit
        // land in the same React render.
        // 日本語: 完了コールバックを await する前に、表示リストが空になったことをオブザーバーに通知する。TUI はその
        // コールバック内で確定した tool_group を履歴にコミットし、そのコールバックは次のモデルターン全体を await する
        // ことがある（#9121）。この通知を finally まで遅らせると、次のツール呼び出しが来るまで完了したグループが
        // 仮想化リストの最下部に残り続けた（#9420）。コールバックの直前（間に await なし）に置くことで、
        // クリアと履歴へのコミットが同じ React レンダーで反映される。
        this.notifyToolCallsUpdate();
        if (this.onAllToolCallsComplete) {
          await this.onAllToolCallsComplete(completedCalls);
        }
      } finally {
        try {
          // Completion callbacks and output-budget transforms are external
          // failure points. Never leave the one span deliberately deferred
          // for PostToolBatch open when one of them throws.
          // 日本語: 完了コールバックと出力予算の変換は外部要因で失敗しうる箇所。そのどれかが例外を投げても、
          // PostToolBatch のために意図的に確定を遅らせた span を開いたままにしない。
          for (const call of completedCalls) {
            this.hookOwners.delete(call.request.callId);
            this.preToolUseContexts.delete(call.request.callId);
            this.hookStopReasons.delete(call.request.callId);
            this.nestedHookContexts.delete(call.request.callId);
            this.failureContextsForParent.delete(call.request.callId);
            this.finalizeToolSpan(call.request.callId, true);
          }
          this.postToolBatchEnabledForBatch = false;
          this.postToolBatchSpanCallId = undefined;
          this.notifyToolCallsUpdate();
        } finally {
          this.isFinalizingToolCalls = false;
          this.drainRequestQueueIfIdle();
        }
      }
    }
  }

  private async maybePersistLargeToolResult(
    callId: string,
    toolName: string,
    content: PartListUnion,
    outputBudgetApplied: boolean,
    promptId?: string,
  ): Promise<{
    content: PartListUnion;
    persistedOutputFiles?: string[];
  }> {
    // The producer already sized this body. This gate sits below some per-tool
    // budgets, so applying it too would decide that window under a second
    // policy.
    // 日本語: ツール自身が既にこの本文のサイズを調整済み。このゲートは一部のツール別予算より小さいので、
    // ここでも適用すると、その範囲を別のポリシーで二重に決めてしまう。
    // 【補足】このメソッドは、閾値（全体閾値 + GATE_HEADROOM）を超えるテキスト結果をディスクに保存し、
    // 切り詰めた本文と保存先ファイルを返す。対象外ツール（GATE_EXEMPT_TOOLS）や切り詰め済みのものはそのまま返す。
    if (outputBudgetApplied || this.schedulerOptions.isFinished?.()) {
      return { content };
    }
    if (GATE_EXEMPT_TOOLS.has(canonicalToolName(toolName))) return { content };

    const text = extractTextFromPartListUnion(content);
    if (
      !text ||
      (canonicalToolName(toolName) !== ToolNames.WEB_FETCH &&
        isAlreadyTruncated(text))
    )
      return { content };

    const gateThreshold =
      this.config.getTruncateToolOutputThreshold() + GATE_HEADROOM;
    if (text.length <= gateThreshold) return { content };

    const result = await persistAndTruncateToolResult(
      callId,
      toolName,
      text,
      this.config,
      promptId,
    );

    const returnedContent: PartListUnion = Array.isArray(content)
      ? [
          { text: result.content },
          ...content.filter(
            (part) =>
              typeof part !== 'string' && (part.inlineData || part.fileData),
          ),
        ]
      : result.content;
    const before = measureToolOutput(content, this.config);
    const after = measureToolOutput(returnedContent, this.config);
    logToolResultSize(
      this.config,
      new ToolResultSizeEvent(
        toolName,
        toolName.startsWith('mcp__') ? 'mcp' : 'native',
        'persistence',
        before.chars,
        after.chars,
        before.estimatedTokens,
        after.estimatedTokens,
        result.content !== text,
        gateThreshold,
        this.config.isTruncateToolOutputThresholdExplicit?.()
          ? 'explicit'
          : 'global',
        callId,
        promptId,
      ),
    );

    if (result.outputFile) {
      debugLogger.debug(
        `Persisted ${toolName} result (${result.bytesWritten} bytes) to ${result.outputFile}`,
      );
    }

    return {
      content: returnedContent,
      persistedOutputFiles: result.outputFile ? [result.outputFile] : [],
    };
  }

  /**
   * On a code-mode nested scheduler, keeps PostToolUseFailure context for the
   * parent exec result instead of the error handed to the script. Returns
   * false on a top-level scheduler, which keeps appending it to the error.
   *
   * 日本語
   * コードモードの入れ子スケジューラーでは、PostToolUseFailure のコンテキストをスクリプトに渡すエラーではなく
   * 親の exec 結果のために保持する。トップレベルのスケジューラーでは false を返し、呼び出し元は従来どおり
   * エラーに追記する。
   * 【補足】入れ子かどうかは hookContextSink（親へコンテキストを渡すコールバック）の有無で判定している。
   */
  private keepFailureContextForParent(
    callId: string,
    context: string,
  ): boolean {
    if (!this.hookContextSink) return false;
    this.failureContextsForParent.set(callId, context);
    return true;
  }

  /**
   * Takes (and clears) each call's stored hook context — PreToolUse, plus
   * nested exec calls' context — and returns the bounded text for the
   * deliverable ones. A nested scheduler hands it to its parent instead.
   *
   * 日本語
   * 各呼び出しに保存されたフックコンテキスト（PreToolUse と、入れ子の exec 呼び出しのコンテキスト）を取り出して
   * 消去し、届けるべきものについて上限内に収めたテキストを返す。入れ子のスケジューラーでは代わりに親へ渡す。
   * 【補足】checkAndNotifyCompletion() から呼ばれ、戻り値は appendHookContexts() で応答に追記される。
   */
  private takeHookContexts(
    completedCalls: CompletedToolCall[],
    isDeliverable: (callId: string) => boolean,
  ): Map<string, string> {
    const contexts = new Map<string, string>();
    if (
      this.preToolUseContexts.size === 0 &&
      this.nestedHookContexts.size === 0 &&
      this.failureContextsForParent.size === 0
    ) {
      return contexts;
    }
    const maxChars = this.config.getTruncateToolOutputThreshold();
    for (const call of completedCalls) {
      const callId = call.request.callId;
      const segments = [
        this.preToolUseContexts.get(callId),
        this.failureContextsForParent.get(callId),
        ...(this.nestedHookContexts.get(callId) ?? []),
      ];
      this.preToolUseContexts.delete(callId);
      this.failureContextsForParent.delete(callId);
      this.nestedHookContexts.delete(callId);
      if (!segments.some(Boolean) || !isDeliverable(callId)) continue;
      const context = boundToolHookContext(segments, maxChars);
      if (!context) continue;
      if (this.hookContextSink) {
        this.hookContextSink(call.request, context);
      } else {
        contexts.set(callId, context);
      }
    }
    return contexts;
  }

  // 【補足】バッチ全体の出力予算（getToolOutputBatchBudget）を適用し、1 回の応答で LLM に返すツール出力の
  // 合計サイズを制限する（コンテキストウィンドウの保護）。実処理は finalizeToolResponses に委譲し、
  // 結果の responseParts / persistedOutputFiles / contentLength を各呼び出しに反映した新しい配列を返す。
  // 所有元のループが確定済み（isFinished）の場合や、予算が無限または 0 以下で診断も無効の場合はそのまま返す。
  private async applyBatchOutputBudget(
    completedCalls: CompletedToolCall[],
  ): Promise<CompletedToolCall[]> {
    const { isFinished } = this.schedulerOptions;
    if (isFinished?.()) return completedCalls;
    const budget =
      this.config.getToolOutputBatchBudget?.() ?? Number.POSITIVE_INFINITY;
    const observeFinalizerBoundary = isToolResultBoundaryDiagnosticsEnabled();
    if (
      (!Number.isFinite(budget) || budget <= 0) &&
      !observeFinalizerBoundary
    ) {
      return completedCalls;
    }
    const finalized = await finalizeToolResponses(
      this.config,
      completedCalls.map((call) => ({
        callId: call.request.callId,
        toolName: call.request.name,
        responseParts: call.response.responseParts,
        persistedOutputFiles: call.response.persistedOutputFiles,
        artifacts: call.response.artifacts,
      })),
      new Map(
        completedCalls.map((call) => [
          call.request.callId,
          call.request.prompt_id,
        ]),
      ),
      observeFinalizerBoundary,
      observeFinalizerBoundary,
      undefined,
      undefined,
      undefined,
      undefined,
      isFinished,
    );
    if (isFinished?.()) return completedCalls;

    return completedCalls.map((call, index) => ({
      ...call,
      response: {
        ...call.response,
        responseParts: finalized[index].responseParts,
        persistedOutputFiles: finalized[index].persistedOutputFiles,
        contentLength: toolResponseTextLength(finalized[index].responseParts),
      },
    }));
  }

  private recordToolResults(completedCalls: CompletedToolCall[]): void {
    for (const call of completedCalls) {
      const nested = call.request.source === 'code_mode';
      // Aggregate owners record the outer exec only. Its script can discard
      // or rewrite nested output, so Goal facts need their original records.
      // 日本語: 集約側の所有者は外側の exec だけを記録する。そのスクリプトは入れ子の出力を捨てたり書き換えたり
      // できるため、Goal の事実には元の記録が必要になる（そのため Goal 文脈付きの入れ子呼び出しは
      // Config のチャット記録サービスにも記録する）。
      // 【補足】recordToolResults はツール結果をチャット記録（セッション履歴の永続化）に書き込む。
      const recorder =
        this.chatRecordingService ??
        (nested && call.request.goalContext
          ? this.config.getChatRecordingService()
          : undefined);
      if (!recorder) continue;
      const result = {
        callId: call.request.callId,
        status: call.status,
        executionStatus: call.response.executionStatus,
        resultDisplay: call.response.resultDisplay,
        persistedOutputFiles: call.response.persistedOutputFiles,
        artifacts: call.response.artifacts,
        ...(call.response.visionBridgeNotice !== undefined
          ? { visionBridgeNotice: call.response.visionBridgeNotice }
          : {}),
        error: call.response.error,
        errorType: call.response.errorType,
      };
      const goalProvenance = goalToolResultProvenance(
        call.request,
        call.response.responseParts,
      );
      const options = nested
        ? { ...goalProvenance, ...codeModeToolResultStamp() }
        : goalProvenance;
      recorder.recordToolResult(
        call.response.responseParts,
        result,
        ...(options ? ([options] as const) : ([] as const)),
      );
    }
  }

  // 【補足】現在のツール呼び出し一覧（入れ子含む）を onToolCallsUpdate オブザーバー（UI など）に通知する。
  // オブザーバーの例外はログに出すだけでスケジューラーには伝播させない。
  private notifyToolCallsUpdate(): void {
    if (!this.onToolCallsUpdate) {
      return;
    }
    try {
      this.onToolCallsUpdate([...this.toolCalls, ...this.nestedToolCalls]);
    } catch (error) {
      debugLogger.error(
        `Tool call update observer failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private setToolCallOutcome(callId: string, outcome: ToolConfirmationOutcome) {
    this.toolCalls = this.toolCalls.map((call) => {
      if (call.request.callId !== callId) return call;
      return {
        ...call,
        outcome,
      };
    });
  }

  // 【補足】ユーザーがある呼び出しを「常に許可（ProceedAlways*）」で承認した後に呼ばれ、承認待ちの他の呼び出しを
  // 権限フロー（evaluatePermissionFlow）で再評価して、新しいルールで許可されるものを自動承認する。
  // AUTO モードで追加審査が必要なものは evaluateAutoMode（分類器）で判定し、approved / blocked / fallback に振り分ける。
  // isActive() が false になったら（バッチが入れ替わった等）途中で打ち切る。各 await の後で呼び出しがまだ存在し、
  // 中断されていないかを確認しているのは、待機中に状態が変わりうるため。
  private async autoApproveCompatiblePendingTools(
    signal: AbortSignal,
    triggeringCallId: string,
    isActive: () => boolean,
  ): Promise<void> {
    const pendingTools = this.toolCalls.filter(
      (call) =>
        call.status === 'awaiting_approval' &&
        call.request.callId !== triggeringCallId &&
        (!('hideAlwaysAllow' in call.confirmationDetails) ||
          call.confirmationDetails.hideAlwaysAllow !== true) &&
        // A PreToolUse 'ask' must NOT be auto-approved as a side effect of
        // approving a sibling: the hook explicitly requested confirmation of
        // this call.
        // 日本語: PreToolUse の 'ask' は、兄弟の呼び出しを承認した副作用として自動承認してはならない。
        // フックがこの呼び出しの確認を明示的に要求しているため。
        !this.preToolUseAsks.has(call.request.callId),
    ) as WaitingToolCall[];

    for (const pendingTool of pendingTools) {
      try {
        if (!isActive()) return;
        if (!this.toolCalls.includes(pendingTool)) continue;
        if (
          this.cancelPreExecutionIfAborted(pendingTool.request.callId, signal)
        ) {
          continue;
        }
        // Re-run L3→L4 to see if the tool can now be auto-approved
        // 日本語: 権限判定の L3→L4 を再実行し、このツールが今なら自動承認できるか確認する
        const toolParams = pendingTool.invocation.params as Record<
          string,
          unknown
        >;
        const flowResult = await runInRequestGoalContext(
          pendingTool.request,
          () =>
            evaluatePermissionFlow(
              this.config,
              pendingTool.invocation,
              pendingTool.request.name,
              toolParams,
              signal,
            ),
        );
        if (!isActive()) return;
        if (!this.toolCalls.includes(pendingTool)) continue;
        if (
          this.cancelPreExecutionIfAborted(pendingTool.request.callId, signal)
        ) {
          continue;
        }
        const { finalPermission, pmForcedAsk, pmCtx, requiresUserInteraction } =
          flowResult;

        if (requiresUserInteraction) {
          continue;
        }

        // Preserve this contract for future invocation implementations.
        // Named-workspace confirmations are excluded by hideAlwaysAllow above.
        // 日本語: 将来の呼び出し実装のためにもこの契約を守る。名前付きワークスペースの確認は、上の hideAlwaysAllow で除外済み。
        const forceAutoReviewForAllow =
          this.config.getApprovalMode() === ApprovalMode.AUTO &&
          shouldRequireAutoModeReviewForAllow(
            pendingTool.invocation,
            pmCtx,
            pendingTool.request.name,
            this.config,
          );

        if (finalPermission === 'allow' && forceAutoReviewForAllow) {
          debugLogger.info(
            `Auto mode: pending L4 allow requires AUTO review for ${pendingTool.request.name}`,
          );
          const actionFingerprint = getAutoModeActionFingerprint(
            pendingTool.request.name,
            toolParams,
            this.config.getCwd(),
          );
          const { denialState, fallback } = prepareAutoModeFallback(
            this.config,
            actionFingerprint,
          );
          const llmClient = this.config.getLlmClient?.();
          const messages =
            llmClient?.getHistoryTail(MAX_TRANSCRIPT_MESSAGES, false) ?? [];
          const trustedUserAnswers = llmClient?.getTrustedUserAnswers?.() ?? [];
          const decision = await runInRequestGoalContext(
            pendingTool.request,
            () =>
              evaluateAutoMode({
                ctx: pmCtx,
                pmForcedAsk,
                toolParams,
                messages,
                trustedUserAnswers,
                config: this.config,
                signal,
                skipClassifierReason: fallback.fallback
                  ? fallback.reason
                  : undefined,
              }),
          );
          if (!isActive()) return;
          if (!this.toolCalls.includes(pendingTool)) continue;
          if (
            this.cancelPreExecutionIfAborted(pendingTool.request.callId, signal)
          ) {
            continue;
          }

          const outcome = applyAutoModeDecision(
            decision,
            this.config,
            denialState,
            actionFingerprint,
          );
          if (
            !this.config.getDisableAllHooks() &&
            shouldFirePermissionDeniedForAutoMode(decision, outcome)
          ) {
            try {
              await runInRequestGoalContext(pendingTool.request, () =>
                runWithHookExecutionOwner(
                  this.hookOwners.get(pendingTool.request.callId),
                  () =>
                    this.config
                      .getHookSystem?.()
                      ?.firePermissionDeniedEvent(
                        pendingTool.request.name,
                        toolParams,
                        pendingTool.request.callId,
                        getAutoModePermissionDeniedReason(decision),
                        signal,
                        pendingTool.request.callId,
                      ),
                ),
              );
            } catch (hookError) {
              debugLogger.warn(
                `PermissionDenied hook failed for pending tool ${pendingTool.request.callId}: ${hookError instanceof Error ? hookError.message : String(hookError)}`,
              );
            }
          }
          if (!isActive()) return;
          if (!this.toolCalls.includes(pendingTool)) continue;
          if (
            this.cancelPreExecutionIfAborted(pendingTool.request.callId, signal)
          ) {
            continue;
          }
          switch (outcome.kind) {
            case 'approved':
              this.setToolCallOutcome(
                pendingTool.request.callId,
                ToolConfirmationOutcome.ProceedAlways,
              );
              this.setStatusInternal(pendingTool.request.callId, 'scheduled');
              this.finalizeBlockedSpan(
                pendingTool.request.callId,
                'auto_approved',
                'auto',
              );
              break;
            case 'blocked': {
              this.setStatusInternal(
                pendingTool.request.callId,
                'error',
                createErrorResponse(
                  pendingTool.request,
                  new Error(outcome.errorMessage),
                  ToolErrorType.EXECUTION_DENIED,
                  'not_started',
                ),
              );
              this.finalizeBlockedSpan(
                pendingTool.request.callId,
                'error',
                'auto',
              );
              const toolSpan = this.toolSpans.get(pendingTool.request.callId);
              if (toolSpan) {
                setToolSpanFailure(
                  toolSpan,
                  TOOL_FAILURE_KIND_PERMISSION_DENIED,
                  TOOL_SPAN_STATUS_PERMISSION_DENIED,
                );
                this.finalizeToolSpan(pendingTool.request.callId);
              }
              break;
            }
            case 'fallback':
              if (
                isDenialFallbackReason(outcome.reason) ||
                outcome.reason === 'classifier_unavailable'
              ) {
                this.autoModeFallbackCallIds.add(pendingTool.request.callId);
                debugLogger.warn(
                  `Auto mode fallback for pending tool (${outcome.reason}): consecutiveBlock=${denialState.consecutiveBlock}, consecutiveUnavailable=${denialState.consecutiveUnavailable}`,
                );
              } else if (
                outcome.reason === 'external_write' ||
                outcome.reason === 'external_directory'
              ) {
                debugLogger.warn(
                  `Auto mode fallback to manual approval (${outcome.reason}): target outside workspace.`,
                );
              }

              if (
                outcome.message &&
                (isDenialFallbackReason(outcome.reason) ||
                  outcome.reason === 'classifier_unavailable' ||
                  outcome.reason === 'external_write' ||
                  outcome.reason === 'external_directory' ||
                  (outcome.requiresHumanDecision === true &&
                    outcome.reason === 'safety_check'))
              ) {
                const autoModeFallback: AutoModeFallbackConfirmation = {
                  reason: outcome.reason,
                  message: outcome.message,
                };
                this.setStatusInternal(
                  pendingTool.request.callId,
                  'awaiting_approval',
                  decorateAutoModeFallbackConfirmation(
                    pendingTool.confirmationDetails,
                    autoModeFallback.reason,
                    autoModeFallback.message,
                  ),
                );
              }
              break;
            default: {
              const _exhaustive: never = outcome;
              void _exhaustive;
            }
          }
          if (
            outcome.kind === 'approved' ||
            outcome.kind === 'blocked' ||
            outcome.kind === 'fallback'
          ) {
            continue;
          }
        }

        if (finalPermission === 'allow') {
          this.setToolCallOutcome(
            pendingTool.request.callId,
            ToolConfirmationOutcome.ProceedAlways,
          );
          this.setStatusInternal(pendingTool.request.callId, 'scheduled');
          // Sister tool was waiting on the user but a sibling's
          // ProceedAlways* outcome auto-approved it. Close the blocked span
          // with auto_approved so the trace explains why this branch
          // skipped a manual decision (#3731 Phase 2).
          // 日本語: このツールはユーザーの判断待ちだったが、兄弟の ProceedAlways* の結果により自動承認された。
          // ブロック中の span を auto_approved で閉じ、なぜ手動判断を経なかったかをトレースで説明できるようにする
          // （#3731 Phase 2）。
          this.finalizeBlockedSpan(
            pendingTool.request.callId,
            'auto_approved',
            'auto',
          );
        }
      } catch (error) {
        if (!isActive()) return;
        if (!this.toolCalls.includes(pendingTool)) continue;
        if (
          this.cancelPreExecutionIfAborted(pendingTool.request.callId, signal)
        ) {
          continue;
        }
        debugLogger.error(
          `Error checking confirmation for tool ${pendingTool.request.callId}:`,
          error,
        );
        // Intentionally do NOT finalize the blocked span here: the tool
        // remains in `awaiting_approval` and the user can still respond.
        // Closing the span on a transient permission-flow error would
        // make the user's eventual decision a no-op (Map already cleared)
        // and the actual decision/source would be lost. If the user
        // never responds, the 30-min TTL in session-tracing.ts cleans
        // up the span (#4321 codex P3 review).
        // 日本語: ここでは意図的にブロック中の span を確定しない。ツールは `awaiting_approval` のままで、ユーザーは
        // まだ応答できる。一時的な権限フローのエラーで span を閉じると、後のユーザーの判断が無効化され（Map は消去済み）、
        // 実際の判断と出所が失われる。ユーザーが応答しなければ、session-tracing.ts の 30 分の TTL が span を掃除する
        // （#4321 codex P3 レビュー）。
      }
    }
  }
}
