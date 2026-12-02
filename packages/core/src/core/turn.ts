/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Content,
  Part,
  PartListUnion,
  GenerateContentResponse,
  FunctionCall,
  FunctionDeclaration,
  GenerateContentConfig,
  GenerateContentResponseUsageMetadata,
} from '@google/genai';
import { FinishReason } from './genai-compat.js';
import type {
  ToolCallConfirmationDetails,
  ToolArtifact,
  ToolResultBoundaryArtifact,
  ToolResult,
  ToolResultDisplay,
} from '../tools/tools.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { getResponseText } from '../utils/partUtils.js';
import { reportError } from '../utils/errorReporting.js';
import { resolveApiErrorRequestId } from '../utils/errorParsing.js';
import {
  subscriptionQuotaFromError,
  type SubscriptionQuotaDisplay,
} from '../utils/subscription-quota.js';
import {
  getErrorMessage,
  getErrorStatus,
  UnauthorizedError,
  toFriendlyError,
} from '../utils/errors.js';
import {
  LlmRequestPreparationError,
  type LlmChat,
  type LlmPreparedRequest,
  type LlmPreparedRequestCallback,
} from './llm-chat.js';
import type { RetryInfo } from '../utils/rateLimit.js';
import type { RetryDiagnostics } from '../utils/retryErrorClassification.js';
import {
  getThoughtSummary,
  getThoughtText,
  type ThoughtSummary,
} from '../utils/thoughtUtils.js';
import type { LoopStopDetail, LoopType } from '../telemetry/types.js';
import type {
  GoalSnapshotV2,
  GoalStateCause,
  GoalTurnPermit,
} from '../goals/goal-protocol.js';
import { getProviderToolCallId } from './toolCallIdUtils.js';
import { toolCallArgumentsWereIncomplete } from './incomplete-tool-call-args.js';
import {
  getToolCallPreparations,
  type ToolCallPreparation,
} from './tool-call-preparation.js';

const ERROR_REPORT_HISTORY_TAIL_COUNT = 8;
const ERROR_REPORT_TEXT_PREVIEW_CHARS = 200;

// Define a structure for tools passed to the server
//
// 日本語
// サーバーへ渡すツールの構造を定義します。
export interface ServerTool {
  name: string;
  schema: FunctionDeclaration;
  // The execute method signature might differ slightly or be wrapped
  //
  // 日本語
  // execute メソッドのシグネチャは若干異なる場合や、ラッパーを経由する場合があります。
  execute(
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult>;
}

export enum LlmEventType {
  Content = 'content',
  ToolCallRequest = 'tool_call_request',
  ToolCallPreparation = 'tool_call_preparation',
  ToolCallResponse = 'tool_call_response',
  ToolCallConfirmation = 'tool_call_confirmation',
  UserCancelled = 'user_cancelled',
  Error = 'error',
  ChatCompressed = 'chat_compressed',
  Thought = 'thought',
  MaxSessionTurns = 'max_session_turns',
  SessionTokenLimitExceeded = 'session_token_limit_exceeded',
  Finished = 'finished',
  LoopDetected = 'loop_detected',
  Citation = 'citation',
  Retry = 'retry',
  HookSystemMessage = 'hook_system_message',
  GoalSettlementFailed = 'goal_settlement_failed',
  UserPromptSubmitBlocked = 'user_prompt_submit_blocked',
  StopHookLoop = 'stop_hook_loop',
  GoalState = 'goal_state',
  /** The system switched to a fallback model after the primary (or prior
   *
   * 日本語
   * 主モデルまたは直前の代替モデルが処理容量や可用性のエラーで再試行回数を使い切り、フォールバックモデルに切り替わりました。
   *  fallback) exhausted retries on a capacity/availability error. */
  ModelFallback = 'model_fallback',
}

/** @deprecated Use `LlmEventType`; retained until a future major release. （LlmEventType を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export { LlmEventType as GeminiEventType };

export type ServerLlmRetryEvent = {
  type: LlmEventType.Retry;
  retryInfo?: RetryInfo;
  /** Allowlisted scalar classification for headless/operator diagnostics.
   *
   * 日本語
   * ヘッドレスや運用時の診断に使う、許可リストにあるスカラーの分類値です。
   * ほかの方法では理由を表示しない再試行判定にだけ設定します。
   * Present only on retry decisions that otherwise surface no reason. */
  retryDiagnostics?: RetryDiagnostics;
  /** When true, the retry is a continuation (recovery) rather than a fresh
   *
   * 日本語
   * true の場合は先頭からやり直す再試行ではなく、途中からの続行です。UI は蓄積したテキストを残し、続きの出力をつなぎます。
   *  restart. The UI should keep accumulated text so the continuation appends. */
  isContinuation?: boolean;
  /** The output-token limit the retry raised to after a truncated attempt. （途中で打ち切られた試行を再試行する際に引き上げた出力トークン上限です。） */
  maxOutputTokensEscalated?: number;
};

export type ServerLlmModelFallbackEvent = {
  type: LlmEventType.ModelFallback;
  /** The model that exhausted its retry budget. （再試行の予算を使い切ったモデルです。） */
  fromModel: string;
  /** The model the system is switching to. （次に切り替えるモデルです。） */
  toModel: string;
  /** HTTP status code that triggered the fallback (e.g. 429, 503, 529). （フォールバックを引き起こした HTTP ステータスコードです。たとえば429、503、529です。） */
  statusCode?: number;
  /** 1-based index of the fallback in the configured chain. （設定されたフォールバック順で、1 から数えた代替モデルの位置です。） */
  fallbackIndex: number;
};

export interface StructuredError {
  message: string;
  subscriptionQuota?: SubscriptionQuotaDisplay;
  status?: number;
  /**
   * Provider request id (e.g. the `x-request-id` response header openai-node
   * stamps onto every APIError), resolved here while the original Error is
   * still whole. Downstream formatters only ever receive this structured
   * value, so an id not captured at this point is unrecoverable.
   *
   * 日本語
   * プロバイダーのリクエスト ID です。たとえば openai-node が APIError に付ける x-request-id レスポンスヘッダーが該当します。元の Error が残っているこの時点で解決します。後続の整形処理は構造化されたこの値だけを受け取るため、ここで取得しなければ ID は復元できません。
   */
  requestId?: string;
}

export interface LlmErrorEventValue {
  error: StructuredError;
}

const structuredErrorCauses = new WeakMap<StructuredError, unknown>();

/**
 * The error a `Turn`'s `Error` event was built from, as the provider threw
 * it, for a host that reports it the way a direct `LlmChat` send does.
 *
 * 日本語
 * プロバイダーが投げた、Turn の Error イベントの元になったエラーです。LlmChat に直接送信したときと同じようにエラーを報告するホストが使います。
 */
export function getStructuredErrorCause(error: StructuredError): unknown {
  return structuredErrorCauses.get(error);
}

export interface SessionTokenLimitExceededValue {
  currentTokens: number;
  limit: number;
  message: string;
}

export interface LlmFinishedEventValue {
  reason: FinishReason | undefined;
  usageMetadata: GenerateContentResponseUsageMetadata | undefined;
  finishMessage?: string;
}

/**
 * Provenance of a tool-call request. Set exclusively by in-process callers
 * when they construct the {@link ToolCallRequestInfo} — it is NEVER parsed
 * from tool parameters, wire protocols, or model output, and it is NEVER
 * inferred from `isClientInitiated`. A missing origin fails closed as
 * `{ kind: 'model' }` (the least-privileged origin).
 *
 * `fixed_policy` marks calls issued by the omni fixed-policy orchestrator:
 * they bypass the interactive permission flow (no confirmation dialog, no
 * plan/auto classification) but still honor PreToolUse hooks and the
 * PermissionManager tool-enablement check.
 *
 * 日本語
 * ツール呼び出し要求の発行元です。ToolCallRequestInfo を構築する同じプロセス内の呼び出し元だけが設定できます。外部から渡されるデータや isClientInitiated から発行元を決めることはありません。発行元がなければ、権限が最も小さい { kind: 'model' } として扱います。
 * fixed_policy は、マルチモーダルの固定ポリシーを実行する処理が発行した呼び出しを示します。この経路でも PreToolUse フックと PermissionManager のツール有効化判定を適用します。
 */
export type ToolExecutionOrigin =
  | { kind: 'model' }
  | { kind: 'client' }
  | {
      kind: 'fixed_policy';
      /** ID of the fixed policy that issued this call. （呼び出しを発行した固定ポリシーの ID です。） */
      policyId: string;
      /** Pipeline stage the policy ran in. （ポリシーを実行したパイプラインの段階です。） */
      stage: 'preprocessing' | 'transport_guard';
    };

/**
 * Raw, successful media-policy tool artifacts captured by the scheduler
 * BEFORE PostToolUse hook artifacts are merged in — hook-produced artifacts
 * must never impersonate policy outputs. Carried on
 * {@link ToolCallResponseInfo.policyArtifacts} for the fixed-policy
 * orchestrator (and the model-call artifact bridge) to consume.
 *
 * 日本語
 * スケジューラーが PostToolUse フックの成果物を結合する前に取得した、成功したメディアポリシーツール自身の成果物です。フック由来の成果物をポリシー出力として扱ってはいけません。ToolCallResponseInfo.policyArtifacts で渡し、固定ポリシーを実行する処理とモデル呼び出しへの成果物の受け渡しで使います。
 */
export interface PolicyArtifactBatch {
  /** Canonical tool name that produced the artifacts. （成果物を生成したツールの正式名です。） */
  toolName: string;
  /** The call id of the invocation (the orchestrator uses its staging
   *
   * 日本語
   * 実行の呼び出し ID です。ポリシー実行側が準備段階の実行 ID を呼び出し ID に使うため、準備用ディレクトリのキーになります。
   * invocation id as the call id, so this keys the staging directory). */
  invocationId: string;
  /** Origin the call executed under (missing origins fail closed to model
   *
   * 日本語
   * 呼び出しを実行した発行元です。この一括処理を組み立てる前に、発行元がない場合は model として扱うため、ここでは必ず具体的な値になります。
   * before this batch is built, so this is always concrete). */
  executionOrigin: ToolExecutionOrigin;
  /** The tool's own `ToolResult.artifacts`, unmerged and in order. （ツール自身の ToolResult.artifacts です。ほかの成果物と混ぜず、元の順に並びます。） */
  artifacts: ToolArtifact[];
}
/** @deprecated Use `LlmErrorEventValue`; retained until a future major release. （LlmErrorEventValue を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type GeminiErrorEventValue = LlmErrorEventValue;

/** @deprecated Use `LlmFinishedEventValue`; retained until a future major release. （LlmFinishedEventValue を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type GeminiFinishedEventValue = LlmFinishedEventValue;

export interface ToolCallRequestInfo {
  callId: string;
  /**
   * Original tool-call id emitted by the provider/model. When present, this is
   * the idempotency key for suppressing duplicate provider tool calls.
   *
   * 日本語
   * プロバイダーまたはモデルが発行した元のツール呼び出し ID です。値があれば、プロバイダーが送った重複呼び出しを抑止する冪等性キーとして使います。
   */
  providerCallId?: string;
  name: string;
  args: Record<string, unknown>;
  isClientInitiated: boolean;
  prompt_id: string;
  response_id?: string;
  /** Set to true when the LLM response was truncated due to max_tokens. （max_tokens に達して LLM の応答が途中で打ち切られた場合に true になります。） */
  wasOutputTruncated?: boolean;
  /**
   * The output-token budget at the moment a max_tokens cut truncated this
   * call's arguments; present only when `wasOutputTruncated` is true and both
   * numbers were knowable. Lets the scheduler's rejection name the budget so
   * the model can size each part of a split write (#16417).
   *
   * 日本語
   * max_tokens に達して呼び出しの引数が打ち切られた時点の出力トークン使用数と上限です。wasOutputTruncated が true で、両方の値が分かる場合にだけ含まれます。スケジューラーの拒否時に数値を示すことで、モデルは分割して書き込む各部分の大きさを調整できます（#16417）。
   */
  outputBudgetAtTruncation?: { usedTokens: number; limitTokens: number };
  /**
   * Set to true when this call's arguments arrived unterminated and were
   * repaired into shape, but the output token limit was *not* what cut them.
   * The data-loss guard needs this fact; the user-visible wording needs the
   * distinction. See `incomplete-tool-call-args.ts`.
   *
   * 日本語
   * 呼び出しの引数が途中で途切れ、復旧によって形を整えたものの、原因が出力トークン上限ではなかった場合に true になります。データ欠損を防ぐ処理がこの値を使い、ユーザー向けの文言も原因に合わせて変わります。incomplete-tool-call-args.ts を参照してください。
   */
  hadIncompleteArguments?: boolean;
  goalContext?: GoalTurnPermit;
  /**
   * Provenance of this request. Only set by in-process callers; absent on
   * every request materialized from model output or a wire protocol.
   * Consumers treat a missing value as `{ kind: 'model' }` (fail closed).
   *
   * 日本語
   * この要求の発行元です。同じプロセス内の呼び出し元だけが設定します。モデル出力や通信プロトコルから作った要求には含まれません。受信側では未設定の場合に最小権限の { kind: 'model' } として扱います。
   */
  executionOrigin?: ToolExecutionOrigin;
  /** Parent model tool call for a programmatically dispatched child call. （プログラムから実行した子の呼び出しに対応する、親モデルのツール呼び出しです。） */
  parentCallId?: string;
  source?: 'model' | 'code_mode';
  /** Exact tools an exec call may dispatch for a restricted agent. （制限付きエージェントに対して exec 呼び出しが実行できるツールの一覧です。） */
  codeModeAllowedToolNames?: readonly string[];
}

export type ToolExecutionStatus =
  | 'not_started'
  | 'success'
  | 'error'
  | 'cancelled';

export interface ToolCallResponseInfo {
  callId: string;
  responseParts: Part[];
  resultDisplay: ToolResultDisplay | undefined;
  error: Error | undefined;
  errorType: ToolErrorType | undefined;
  executionStatus?: ToolExecutionStatus;
  contentLength?: number;
  persistedOutputFiles?: string[];
  modelOverride?: string;
  terminateTurn?: boolean;
  /**
   * A tool hook returned `continue: false` without blocking: the turn ends
   * after this batch, and this is the reason shown to the user.
   *
   * 日本語
   * ツールフックが処理を拒否せずに continue: false を返しました。この一括処理の後にターンを終了し、ユーザーにはこの理由を表示します。
   */
  hookStopReason?: string;
  /**
   * Set only when the call was denied because it needed user approval and the
   * session had no way to ask for it (non-interactive mode). Headless front
   * ends use it to suggest an approval mode; every other denial, such as a
   * hook block, a deny rule, or a hook or Mod ask that only a person can
   * answer, reports its own reason instead.
   *
   * 日本語
   * ユーザーの承認が必要で、非対話モードのセッションには承認を求める手段がなく、そのために拒否した場合だけ設定します。ヘッドレスのフロントエンドはこの値を承認モードの案内に使います。フックや拒否ルールによる遮断、人しか答えられないフックや Mod からの問い合わせなど、ほかの拒否はそれぞれの理由を報告します。
   */
  approvalRequired?: true;
  visionBridgeNotice?: string;
  artifacts?: ToolArtifact[];
  /**
   * Raw successful artifacts of a media-policy tool, captured before
   * PostToolUse hook artifact merging. Absent for non-media-policy tools,
   * failed calls, and calls that produced no artifacts.
   *
   * 日本語
   * 成功したメディアポリシーツール自身の成果物です。PostToolUse フックの成果物を結合する前に取得します。ほかのツール、失敗した呼び出し、成果物を生成しなかった呼び出しにはありません。
   */
  policyArtifacts?: PolicyArtifactBatch;
  boundaryArtifact?: ToolResultBoundaryArtifact;
}

function normalizeRequestParts(req: PartListUnion): Part[] {
  const parts = Array.isArray(req) ? req : [req];
  return parts.map((part) =>
    typeof part === 'string' ? { text: part } : (part as Part),
  );
}

function summarizeParts(parts: Part[]): {
  partCount: number;
  functionCalls: string[];
  functionResponses: string[];
  textPreview: string;
} {
  return {
    partCount: parts.length,
    functionCalls: parts
      .map((part) => part.functionCall?.name)
      .filter((name): name is string => typeof name === 'string'),
    functionResponses: parts
      .map((part) => part.functionResponse?.name)
      .filter((name): name is string => typeof name === 'string'),
    textPreview: (() => {
      let textPreview = '';
      for (const part of parts) {
        if (typeof part.text !== 'string' || part.thought) continue;
        const remaining = ERROR_REPORT_TEXT_PREVIEW_CHARS - textPreview.length;
        if (remaining <= 0) break;
        textPreview += part.text.slice(0, remaining);
      }
      return textPreview;
    })(),
  };
}

function summarizeHistoryEntry(content: Content) {
  return {
    role: content.role,
    ...summarizeParts(content.parts ?? []),
  };
}

function buildApiErrorReportContext(chat: LlmChat, req: PartListUnion) {
  const requestParts = normalizeRequestParts(req);
  return {
    history: {
      rawLength: chat.getHistoryLength(),
      tail: chat
        .getHistoryTailShallow(
          ERROR_REPORT_HISTORY_TAIL_COUNT,
          /* curated （選別済みの履歴） */ true,
        )
        .map(summarizeHistoryEntry),
    },
    request: summarizeParts(requestParts),
  };
}

function duplicateProviderToolCallMessage(providerCallId: string): string {
  return (
    `Duplicate provider tool call id "${providerCallId}" was already handled. ` +
    `The duplicate tool call was ignored and not executed again. If you ` +
    `intended to run this tool again, re-issue the call with a new unique ` +
    `tool-call id (or explicitly different arguments).`
  );
}

export function createDuplicateProviderToolCallResponse(
  request: ToolCallRequestInfo,
): ToolCallResponseInfo {
  const providerCallId = request.providerCallId ?? request.callId;
  const message = duplicateProviderToolCallMessage(providerCallId);
  return createNotStartedToolErrorResponse(request, message);
}

export const TOOL_LOOP_SKIPPED_METADATA = 'toolLoopSkipped';
export const TOOL_LOOP_SKIPPED_MESSAGE =
  'Tool skipped because the model repeated a tool-call id.';

export function createNotStartedToolErrorResponse(
  request: ToolCallRequestInfo,
  message: string,
  errorType: ToolErrorType = ToolErrorType.EXECUTION_FAILED,
): ToolCallResponseInfo {
  return {
    callId: request.callId,
    responseParts: [
      {
        functionResponse: {
          id: request.callId,
          name: request.name,
          response: { error: message },
        },
      },
    ],
    resultDisplay: message,
    error: new Error(message),
    errorType,
    executionStatus: 'not_started',
  };
}

export function markDuplicateProviderToolCallResponseSent(
  providerCallId: string,
  duplicateProviderToolCallResponseIds: Set<string>,
): void {
  duplicateProviderToolCallResponseIds.add(providerCallId);
}

/**
 * Finds the first tool call in `items` that must trip the repeated-duplicate
 * circuit breaker. `isReplayOfHandled` decides whether an item replays an
 * already-handled call (same provider id AND same (name, args) fingerprint
 * — see `isReplayOfHandledToolCall`); an id collision with different args is
 * not a replay and never trips the breaker. A replay trips it once a
 * synthetic duplicate response was already sent for its provider id, or when
 * the same handled id replays more than once within one batch.
 *
 * 日本語
 * items から、重複の繰り返しを検知する停止条件に該当した最初のツール呼び出しを見つけます。isReplayOfHandled は、同じプロバイダー ID に加え、名前と引数の組も同じ場合に処理済み呼び出しの再送と判定します。詳細は isReplayOfHandledToolCall を参照してください。ID が衝突しても引数が異なれば再送には当たらず、停止しません。同じプロバイダー ID に仮の重複応答をすでに送っていた場合、または同じ処理済み ID が一括処理の中で複数回再送された場合に停止します。
 */
export function findRepeatedDuplicateProviderToolCall<T>(
  items: readonly T[],
  getProviderCallId: (item: T) => string | undefined,
  isReplayOfHandled: (item: T) => boolean,
  duplicateProviderToolCallResponseIds: ReadonlySet<string>,
): T | undefined {
  const repeatedProviderIds = new Map<string, number>();
  for (const item of items) {
    const providerCallId = getProviderCallId(item);
    if (!providerCallId || !isReplayOfHandled(item)) {
      continue;
    }
    repeatedProviderIds.set(
      providerCallId,
      (repeatedProviderIds.get(providerCallId) ?? 0) + 1,
    );
  }

  return items.find((item) => {
    const providerCallId = getProviderCallId(item);
    return (
      providerCallId !== undefined &&
      isReplayOfHandled(item) &&
      (duplicateProviderToolCallResponseIds.has(providerCallId) ||
        (repeatedProviderIds.get(providerCallId) ?? 0) > 1)
    );
  });
}

export interface ServerToolCallConfirmationDetails {
  request: ToolCallRequestInfo;
  details: ToolCallConfirmationDetails;
}

export type ServerLlmContentPart =
  | { text: string }
  | {
      inlineData: {
        data: string;
        mimeType: string;
        displayName?: string;
      };
    };

export type ServerLlmContentEvent = {
  type: LlmEventType.Content;
  value: string;
  /** Ordered display parts, present only when the chunk contains an image. （表示要素を表示順に並べたものです。チャンクに画像がある場合だけ含まれます。） */
  parts?: ServerLlmContentPart[];
};

export type ServerLlmThoughtEvent = {
  type: LlmEventType.Thought;
  value: ThoughtSummary;
  /** The chunk's thought text as the model sent it. （モデルが送ったチャンクの思考テキストです。） */
  text?: string;
};

export type ServerLlmToolCallRequestEvent = {
  type: LlmEventType.ToolCallRequest;
  value: ToolCallRequestInfo;
  /** The function call the request was built from, as the stream sent it. （要求の元になった、ストリームが送ったままの関数呼び出しです。） */
  functionCall?: FunctionCall;
};

/** A tool call the model started streaming, before its arguments arrive. （モデルが送信を開始した、引数がまだ届いていないツール呼び出しです。） */
export type ServerLlmToolCallPreparationEvent = {
  type: LlmEventType.ToolCallPreparation;
  value: ToolCallPreparation;
};

export type ServerLlmToolCallResponseEvent = {
  type: LlmEventType.ToolCallResponse;
  value: ToolCallResponseInfo;
};

export type ServerLlmToolCallConfirmationEvent = {
  type: LlmEventType.ToolCallConfirmation;
  value: ServerToolCallConfirmationDetails;
};

export type ServerLlmUserCancelledEvent = {
  type: LlmEventType.UserCancelled;
};

export type ServerLlmErrorEvent = {
  type: LlmEventType.Error;
  value: LlmErrorEventValue;
};

export enum CompressionStatus {
  /** The compression was successful （圧縮に成功しました。） */
  COMPRESSED = 1,

  /** The compression failed due to the compression inflating the token count （圧縮によってトークン数が増えたため、失敗とみなしました。） */
  COMPRESSION_FAILED_INFLATED_TOKEN_COUNT,

  /** The compression failed due to an error counting tokens （トークン数の計算でエラーが発生し、圧縮に失敗しました。） */
  COMPRESSION_FAILED_TOKEN_COUNT_ERROR,

  /** The compression failed due to receiving an empty or null summary （要約が空か null だったため、圧縮に失敗しました。） */
  COMPRESSION_FAILED_EMPTY_SUMMARY,

  /** The compression was not necessary and no action was taken （圧縮は不要だったため、何も実行しませんでした。） */
  NOOP,

  /**
   * The compression call produced a summary, but the output reached the
   * requested output budget — the fixed COMPACT_MAX_OUTPUT_TOKENS ceiling
   * or the window-clamped budget below it (issue #7960) — indicating
   * likely truncation. The summary
   * is dropped (newHistory=null) and the attempt is treated as a failure:
   * `isCompressionFailureStatus` returns true so it counts toward the
   * per-chat circuit breaker. Kept distinct from
   * `COMPRESSION_FAILED_EMPTY_SUMMARY` so telemetry can separate
   * prompt-quality failures (empty / nonsensical summary) from capacity
   * failures (output cap hit, may need a higher cap or finer-grained
   * splitter). (R5.2)
   *
   * 日本語
   * 圧縮の呼び出しは要約を生成しましたが、出力が指定した上限に達し、途中で打ち切られた可能性があります。上限は固定の COMPACT_MAX_OUTPUT_TOKENS か、コンテキスト枠で調整したそれより小さい値です（#7960）。要約は破棄し（newHistory=null）、試行は失敗として扱います。isCompressionFailureStatus が true を返し、チャットごとの圧縮停止条件に失敗一回分として計上します。COMPRESSION_FAILED_EMPTY_SUMMARY と分けることで、空または意味の通らない要約というプロンプト品質の問題と、出力上限に達した容量の問題をテレメトリで区別できます。後者では上限の引き上げや、さらに細かな分割が必要になることがあります（R5.2）。
   */
  COMPRESSION_FAILED_OUTPUT_TRUNCATED,

  /**
   * The compression side-query failed before producing a summary. Kept
   * distinct from empty summaries so callers can tell API/provider failures
   * apart from model output quality failures.
   *
   * 日本語
   * 圧縮用の補助問い合わせが要約を生成する前に失敗しました。空の要約とは区別し、呼び出し元が API やプロバイダーの失敗とモデル出力の品質を判別できるようにします。
   */
  COMPRESSION_FAILED_API_ERROR,

  /**
   * The compression request could not leave the summary a usable output
   * budget in the receiving model's window, even after its text was
   * truncated (#9455).
   * Either it was refused before it was sent, or the provider rejected it for
   * context length and no smaller request could be built, or the one retry
   * was rejected for context length too.
   *
   * 日本語
   * テキストを切り詰めても、受信モデルのコンテキスト枠内で要約に使える出力枠を残せませんでした（#9455）。送信前に拒否されたか、コンテキスト長を理由にプロバイダーが拒否してリクエストをさらに小さくできなかったか、一度だけ行った再試行も同じ理由で拒否されました。
   */
  COMPRESSION_FAILED_INPUT_TOO_LARGE,
}

export function isCompressionFailureStatus(
  status: CompressionStatus | null | undefined,
): boolean {
  return (
    status === CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT ||
    status === CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR ||
    status === CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY ||
    status === CompressionStatus.COMPRESSION_FAILED_OUTPUT_TRUNCATED ||
    status === CompressionStatus.COMPRESSION_FAILED_API_ERROR ||
    status === CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE
  );
}

/**
 * Why an auto-compaction fired. Drives the user-facing notice so a
 * screenshot-overflow trigger isn't mislabeled as "approached the token
 * limit" and a 413-driven compaction isn't mislabeled as a token overflow
 * (#10380). Undefined on NOOP / failure paths and for callers that don't
 * set it.
 *
 * 日本語
 * 自動圧縮が発生した理由です。通知に反映し、スクリーンショットの上限超過をトークン上限への接近として、HTTP 413 による圧縮をトークン数の超過として誤表示しないようにします（#10380）。NOOP や失敗時、および設定しない呼び出し元では undefined です。
 */
export type CompactionTriggerReason =
  | 'token_limit'
  | 'image_overflow'
  | 'payload_overflow'
  | 'manual';

export interface ChatCompressionInfo {
  /** Synthetic prefix length; retained original operations follow it. （補った接頭部分の長さです。その後ろに元の操作のうち保持したものが続きます。） */
  summaryPrefixLength?: number;
  originalTokenCount: number;
  newTokenCount: number;
  /**
   * Whether originalTokenCount came from a local estimate rather than an
   * API-reported prompt count. The two compression paths measure on
   * different scales (see #9309): /compress-fast anchors on the last
   * API-reported prompt count (system prompt + tools + history) while a
   * later /compress re-estimates history-only once the stored count is
   * estimate-derived, so UIs must not present the numbers as one chain.
   *
   * 日本語
   * originalTokenCount が API のプロンプトトークン数ではなくローカルの推定値かどうかです。二つの圧縮経路が測る対象は異なります（#9309）。/compress-fast はシステムプロンプト、ツール、履歴を含む直近の API 報告値を基準にします。その後の /compress は保存済みの値が推定由来なら、履歴だけを推定し直します。UI は両者を同じ基準で連続した値として表示してはいけません。
   */
  originalTokenCountIsEstimated?: boolean;
  /** Whether newTokenCount ultimately came from a local estimate. （newTokenCount が最終的にローカルの推定値から得られたかどうかです。） */
  newTokenCountIsEstimated?: boolean;
  compressionStatus: CompressionStatus;
  triggerReason?: CompactionTriggerReason;
  hookBlockReason?: string;
  /** Set when the compaction model was swapped for the main model at runtime. （圧縮用モデルを実行時にメインモデルに置き換えた場合に設定します。） */
  warning?: string;
}

export type ServerLlmChatCompressedEvent = {
  type: LlmEventType.ChatCompressed;
  value: ChatCompressionInfo | null;
};

export type ServerLlmMaxSessionTurnsEvent = {
  type: LlmEventType.MaxSessionTurns;
};

export type ServerLlmSessionTokenLimitExceededEvent = {
  type: LlmEventType.SessionTokenLimitExceeded;
  value: SessionTokenLimitExceededValue;
};

export type ServerLlmFinishedEvent = {
  type: LlmEventType.Finished;
  value: LlmFinishedEventValue;
};

export type ServerLlmLoopDetectedEvent = {
  type: LlmEventType.LoopDetected;
  // The loop type is optional so historical call sites that don't produce one
  // (tests, fixtures) stay valid. Real emissions in client.ts always populate
  // it so downstream consumers can surface a concrete reason to the user.
  //
  // 日本語
  // ループ種別は任意です。従来のテストやフィクスチャなど、
  // 値を設定しない呼び出し元も使い続けられます。client.ts から実際に通知するときは常に設定し、
  // 後段で具体的な理由をユーザーへ伝えられるようにします。
  value?: {
    loopType: LoopType;
  } & LoopStopDetail;
};

export type ServerLlmCitationEvent = {
  type: LlmEventType.Citation;
  value: string;
};

export type ServerLlmHookSystemMessageEvent = {
  type: LlmEventType.HookSystemMessage;
  value: string;
  isStopReason?: true;
};

export type ServerLlmGoalSettlementFailedEvent = {
  type: LlmEventType.GoalSettlementFailed;
  value: string;
};

export type ServerLlmUserPromptSubmitBlockedEvent = {
  type: LlmEventType.UserPromptSubmitBlocked;
  value: {
    reason: string;
    originalPrompt: string;
  };
};

export type ServerLlmStopHookLoopEvent = {
  type: LlmEventType.StopHookLoop;
  value: {
    iterationCount: number;
    reasons: string[];
    stopHookCount: number;
  };
};

export type ServerLlmGoalStateEvent = {
  type: LlmEventType.GoalState;
  value: GoalSnapshotV2;
  cause?: GoalStateCause;
};

// The original union type, now composed of the individual types
//
// 日本語
// 個別の型を組み合わせて定義した、従来の共用体型です。
export type ServerLlmStreamEvent =
  | ServerLlmGoalStateEvent
  | ServerLlmChatCompressedEvent
  | ServerLlmCitationEvent
  | ServerLlmContentEvent
  | ServerLlmErrorEvent
  | ServerLlmFinishedEvent
  | ServerLlmGoalSettlementFailedEvent
  | ServerLlmHookSystemMessageEvent
  | ServerLlmUserPromptSubmitBlockedEvent
  | ServerLlmStopHookLoopEvent
  | ServerLlmLoopDetectedEvent
  | ServerLlmMaxSessionTurnsEvent
  | ServerLlmModelFallbackEvent
  | ServerLlmThoughtEvent
  | ServerLlmToolCallConfirmationEvent
  | ServerLlmToolCallPreparationEvent
  | ServerLlmToolCallRequestEvent
  | ServerLlmToolCallResponseEvent
  | ServerLlmUserCancelledEvent
  | ServerLlmSessionTokenLimitExceededEvent
  | ServerLlmRetryEvent;

/**
 * Whether a stream event restarts the current attempt from scratch: the
 * failed attempt's partial output is discarded and streamed again.
 *
 * 日本語
 * ストリームのイベントによって現在の試行を先頭からやり直すかどうかです。失敗した試行の途中出力を破棄し、もう一度ストリームで受け取ります。
 */
export function isAttemptRestartEvent(event: ServerLlmStreamEvent): boolean {
  return (
    event.type === LlmEventType.Retry ||
    event.type === LlmEventType.ModelFallback
  );
}

/** @deprecated Use `ServerLlmRetryEvent`; retained until a future major release. （ServerLlmRetryEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiRetryEvent = ServerLlmRetryEvent;
/** @deprecated Use `ServerLlmModelFallbackEvent`; retained until a future major release. （ServerLlmModelFallbackEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiModelFallbackEvent = ServerLlmModelFallbackEvent;
/** @deprecated Use `ServerLlmContentPart`; retained until a future major release. （ServerLlmContentPart を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiContentPart = ServerLlmContentPart;
/** @deprecated Use `ServerLlmContentEvent`; retained until a future major release. （ServerLlmContentEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiContentEvent = ServerLlmContentEvent;
/** @deprecated Use `ServerLlmThoughtEvent`; retained until a future major release. （ServerLlmThoughtEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiThoughtEvent = ServerLlmThoughtEvent;
/** @deprecated Use `ServerLlmToolCallRequestEvent`; retained until a future major release. （ServerLlmToolCallRequestEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiToolCallRequestEvent = ServerLlmToolCallRequestEvent;
/** @deprecated Use `ServerLlmToolCallResponseEvent`; retained until a future major release. （ServerLlmToolCallResponseEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiToolCallResponseEvent = ServerLlmToolCallResponseEvent;
/** @deprecated Use `ServerLlmToolCallConfirmationEvent`; retained until a future major release. （ServerLlmToolCallConfirmationEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiToolCallConfirmationEvent =
  ServerLlmToolCallConfirmationEvent;
/** @deprecated Use `ServerLlmUserCancelledEvent`; retained until a future major release. （ServerLlmUserCancelledEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiUserCancelledEvent = ServerLlmUserCancelledEvent;
/** @deprecated Use `ServerLlmErrorEvent`; retained until a future major release. （ServerLlmErrorEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiErrorEvent = ServerLlmErrorEvent;
/** @deprecated Use `ServerLlmChatCompressedEvent`; retained until a future major release. （ServerLlmChatCompressedEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiChatCompressedEvent = ServerLlmChatCompressedEvent;
/** @deprecated Use `ServerLlmMaxSessionTurnsEvent`; retained until a future major release. （ServerLlmMaxSessionTurnsEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiMaxSessionTurnsEvent = ServerLlmMaxSessionTurnsEvent;
/** @deprecated Use `ServerLlmSessionTokenLimitExceededEvent`; retained until a future major release. （ServerLlmSessionTokenLimitExceededEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiSessionTokenLimitExceededEvent =
  ServerLlmSessionTokenLimitExceededEvent;
/** @deprecated Use `ServerLlmFinishedEvent`; retained until a future major release. （ServerLlmFinishedEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiFinishedEvent = ServerLlmFinishedEvent;
/** @deprecated Use `ServerLlmLoopDetectedEvent`; retained until a future major release. （ServerLlmLoopDetectedEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiLoopDetectedEvent = ServerLlmLoopDetectedEvent;
/** @deprecated Use `ServerLlmCitationEvent`; retained until a future major release. （ServerLlmCitationEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiCitationEvent = ServerLlmCitationEvent;
/** @deprecated Use `ServerLlmHookSystemMessageEvent`; retained until a future major release. （ServerLlmHookSystemMessageEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiHookSystemMessageEvent =
  ServerLlmHookSystemMessageEvent;
/** @deprecated Use `ServerLlmUserPromptSubmitBlockedEvent`; retained until a future major release. （ServerLlmUserPromptSubmitBlockedEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiUserPromptSubmitBlockedEvent =
  ServerLlmUserPromptSubmitBlockedEvent;
/** @deprecated Use `ServerLlmStopHookLoopEvent`; retained until a future major release. （ServerLlmStopHookLoopEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiStopHookLoopEvent = ServerLlmStopHookLoopEvent;
/** @deprecated Use `ServerLlmGoalStateEvent`; retained until a future major release. （ServerLlmGoalStateEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiGoalStateEvent = ServerLlmGoalStateEvent;
/** @deprecated Use `ServerLlmStreamEvent`; retained until a future major release. （ServerLlmStreamEvent を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export type ServerGeminiStreamEvent = ServerLlmStreamEvent;

function getDisplayContentParts(
  response: GenerateContentResponse,
): ServerLlmContentPart[] {
  const parts = response.candidates?.[0]?.content?.parts ?? [];
  const displayParts: ServerLlmContentPart[] = [];

  for (const part of parts) {
    if (part.thought) {
      continue;
    }
    if (typeof part.text === 'string' && part.text.length > 0) {
      displayParts.push({ text: part.text });
    }
    const inlineData = part.inlineData;
    if (
      inlineData?.mimeType?.trim().toLowerCase().startsWith('image/') &&
      typeof inlineData.data === 'string' &&
      inlineData.data.length > 0
    ) {
      displayParts.push({
        inlineData: {
          data: inlineData.data,
          mimeType: inlineData.mimeType,
          ...(typeof inlineData.displayName === 'string'
            ? { displayName: inlineData.displayName }
            : {}),
        },
      });
    }
  }

  return displayParts;
}

// A turn manages the agentic loop turn within the server context.
//
// 日本語
// サーバー内のエージェントループを一ターンずつ管理します。
/** Options for one {@link Turn.run} a surface sends on its own `LlmChat`. （フロントエンドが自身の LlmChat に送信する、一回の Turn.run のオプションです。） */
export interface TurnRunOptions {
  /** Request fields the round sends, such as its tools. （ツールなど、この一回の呼び出しで送るリクエストのフィールドです。） */
  requestConfig?: Pick<GenerateContentConfig, 'tools' | 'maxOutputTokens'>;
  /**
   * Propagate request and stream errors unchanged, including rejections
   * caused by cancellation. If a stream event arrives with an aborted signal,
   * the turn yields `UserCancelled`.
   *
   * 日本語
   * キャンセルによる拒否も含め、リクエストとストリームのエラーをそのまま伝えます。中止済みのシグナルでストリームイベントが届いた場合、ターンは UserCancelled を送ります。
   */
  throwErrors?: boolean;
  /** The stream is ready to iterate after send-time preparation. （送信時の準備が済み、ストリームを読み始められる状態です。） */
  onStreamReady?: () => void;
  /** Each chunk's parsed text and metadata, before yielding its events. （各チャンクから解析したテキストとメタデータです。イベントを送る前に渡します。） */
  onChunk?: (chunk: {
    text: string;
    thoughtText: string;
    responseId?: string;
    usageMetadata?: GenerateContentResponseUsageMetadata;
  }) => void;
}

export class Turn {
  readonly pendingToolCalls: ToolCallRequestInfo[] = [];
  private pendingCitations = new Set<string>();
  finishReason: FinishReason | undefined = undefined;
  private currentResponseId?: string;
  private readonly goalContext?: GoalTurnPermit;

  constructor(
    private readonly chat: LlmChat,
    private readonly prompt_id: string,
    goalContext?: GoalTurnPermit,
    private readonly promptIdentity?: string,
    private readonly retractDeliveredOutputOnRetry?: boolean,
    private readonly onPreparedRequest?: LlmPreparedRequestCallback,
    private readonly yieldsToolCallPreparations?: boolean,
    private readonly suppressedHookContext?: string,
    private readonly onModelRequestDispatched?: () => void,
    private readonly isExplicitRetry?: boolean,
    private readonly isSessionTurn?: boolean,
    private readonly ledgerTurnKey?: string,
    private readonly retractToolCallsOnRetry?: boolean,
  ) {
    this.goalContext = goalContext ? { ...goalContext } : undefined;
  }
  // The run method yields simpler events suitable for server logic
  //
  // 日本語
  // run メソッドは、サーバー側の処理で扱いやすい単純なイベントを送ります。
  async *run(
    model: string,
    req: PartListUnion,
    signal: AbortSignal,
    prepared?: LlmPreparedRequest,
    runOptions?: TurnRunOptions,
  ): AsyncGenerator<ServerLlmStreamEvent> {
    try {
      // Note: This assumes `sendMessageStream` yields events like
      // { type: StreamEventType.RETRY } or { type: StreamEventType.CHUNK, value: GenerateContentResponse }
      // Membership in the model-availability ledger is decided by the sender
      // (LlmClient sets isSessionTurn for the live turn's own sends), not
      // inferred from "went through Turn": background rounds built on Turn
      // (turnModelRound) leave it unset. The remaining fields stay conditional.
      //
      // 日本語
      // sendMessageStream が下記のような RETRY または応答付きの CHUNK のイベントを送る前提です。
      // モデルの可用性台帳の対象かどうかは送信側が決めます。
      // LlmClient は進行中のターン自身の送信に isSessionTurn を設定します。
      // Turn を経由しても、それだけでは台帳の対象とは限りません。
      // Turn を使うバックグラウンドの処理（turnModelRound）はこの値を設定せず、ほかのフィールドも条件を満たすときだけ設定します。
      const sendOptions = {
        ...(this.isSessionTurn ? { isSessionTurn: true } : {}),
        ...(this.onPreparedRequest
          ? { onPreparedRequest: this.onPreparedRequest }
          : {}),
        ...(this.onModelRequestDispatched
          ? { onModelRequestDispatched: this.onModelRequestDispatched }
          : {}),
        ...(this.suppressedHookContext
          ? { suppressedHookContext: this.suppressedHookContext }
          : {}),
        ...(this.promptIdentity ? { promptId: this.promptIdentity } : {}),
        ...(this.retractDeliveredOutputOnRetry
          ? { retractDeliveredOutputOnRetry: true }
          : {}),
        ...(this.retractToolCallsOnRetry
          ? { retractToolCallsOnRetry: true }
          : {}),
        ...(this.isExplicitRetry ? { isExplicitRetry: true } : {}),
        ...(this.ledgerTurnKey ? { ledgerTurnKey: this.ledgerTurnKey } : {}),
      };
      const responseStream = prepared
        ? await this.chat.sendPreparedMessageStream(
            prepared,
            this.prompt_id,
            signal,
            this.onPreparedRequest,
          )
        : await this.chat.sendMessageStream(
            model,
            {
              message: req,
              config: {
                abortSignal: signal,
                ...runOptions?.requestConfig,
              },
            },
            this.prompt_id,
            this.goalContext,
            sendOptions,
          );

      runOptions?.onStreamReady?.();
      for await (const streamEvent of responseStream) {
        if (signal?.aborted) {
          yield { type: LlmEventType.UserCancelled };
          return;
        }

        // Handle the new RETRY event: clear accumulated state from the
        // previous attempt to avoid duplicate tool calls and stale metadata.
        //
        // 日本語
        // 新しい RETRY イベントを処理し、前の試行から蓄積した状態を消します。
        // ツール呼び出しの重複や古いメタデータの残存を防ぐためです。
        if (streamEvent.type === 'retry') {
          this.pendingToolCalls.length = 0;
          this.pendingCitations.clear();
          this.finishReason = undefined;
          yield {
            type: LlmEventType.Retry,
            retryInfo: streamEvent.retryInfo,
            retryDiagnostics: streamEvent.retryDiagnostics,
            isContinuation: streamEvent.isContinuation,
            ...(streamEvent.maxOutputTokensEscalated !== undefined
              ? {
                  maxOutputTokensEscalated:
                    streamEvent.maxOutputTokensEscalated,
                }
              : {}),
          };
          continue; // Skip to the next event in the stream（ストリームの次のイベントへ進みます。）
        }

        // Surface model fallback transitions from the chat stream as the
        // top-level ModelFallback event. The UI uses this to notify the user
        // that the system switched to a different model due to capacity issues.
        //
        // 日本語
        // チャットストリームでモデルが切り替わったことを
        // 最上位の ModelFallback イベントとして通知します。
        // UI はこのイベントで、処理容量の問題によるモデルの切り替えをユーザーへ伝えます。
        if (streamEvent.type === 'model_fallback') {
          // Clear accumulated state from the failed model's partial response
          //
          // 日本語
          // 失敗したモデルの途中応答から蓄積した状態を消去します。
          this.pendingToolCalls.length = 0;
          this.pendingCitations.clear();
          this.finishReason = undefined;
          this.currentResponseId = undefined;
          yield {
            type: LlmEventType.ModelFallback,
            fromModel: streamEvent.info.fromModel,
            toModel: streamEvent.info.toModel,
            statusCode: streamEvent.info.statusCode,
            fallbackIndex: streamEvent.info.fallbackIndex,
          };
          continue;
        }

        // Surface auto-compaction that fired inside chat.sendMessageStream
        // as the top-level ChatCompressed event so existing UI handlers stay
        // connected. This bridge is the primary path for auto-compaction
        // events; manual /compress emits its own ChatCompressed in
        // LlmClient.tryCompressChat.
        //
        // 日本語
        // chat.sendMessageStream 内の自動圧縮を
        // 最上位の ChatCompressed イベントとして通知し、既存の UI ハンドラーに届けます。
        // この受け渡しが自動圧縮イベントの主経路です。
        // 手動の /compress は LlmClient.tryCompressChat から
        // 独自に ChatCompressed を通知します。
        if (streamEvent.type === 'compressed') {
          yield {
            type: LlmEventType.ChatCompressed,
            value: streamEvent.info,
          };
          continue;
        }

        // Assuming other events are chunks with a `value` property
        //
        // 日本語
        // それ以外のイベントは value プロパティを持つチャンクとして扱います。
        const resp = streamEvent.value as GenerateContentResponse;
        if (!resp) continue; // Skip if there's no response body（応答本文がない場合は飛ばします。）

        // Track the current response ID for tool call correlation
        //
        // 日本語
        // ツール呼び出しとの対応付けに使う現在の応答 ID を記録します。
        if (resp.responseId) {
          this.currentResponseId = resp.responseId;
        }
        const thoughtText = getThoughtText(resp);
        const thoughtSummary = getThoughtSummary(resp, thoughtText);
        const text = getResponseText(resp) ?? '';
        runOptions?.onChunk?.({
          text,
          thoughtText,
          responseId: resp.responseId,
          usageMetadata: resp.usageMetadata,
        });
        if (thoughtSummary) {
          yield {
            type: LlmEventType.Thought,
            value: thoughtSummary,
            text: thoughtText,
          };
        }

        const displayParts = getDisplayContentParts(resp);
        const hasImage = displayParts.some((part) => 'inlineData' in part);
        if (text || hasImage) {
          yield {
            type: LlmEventType.Content,
            value: text,
            ...(hasImage ? { parts: displayParts } : {}),
          };
        }

        if (this.yieldsToolCallPreparations) {
          for (const preparation of getToolCallPreparations(resp)) {
            yield {
              type: LlmEventType.ToolCallPreparation,
              value: preparation,
            };
          }
        }

        // Handle function calls (requesting tool execution)
        //
        // 日本語
        // ツールの実行を要求する関数呼び出しを処理します。
        const functionCalls = resp.functionCalls ?? [];
        for (const fnCall of functionCalls) {
          const event = this.handlePendingFunctionCall(fnCall);
          if (event) {
            yield event;
          }
        }

        for (const citation of getCitations(resp)) {
          this.pendingCitations.add(citation);
        }

        // Check if response was truncated or stopped for various reasons
        //
        // 日本語
        // 応答が打ち切られたか、ほかの理由で停止したか確認します。
        const finishReason = resp.candidates?.[0]?.finishReason;
        const finishMessage = resp.candidates?.[0]?.finishMessage;

        // This is the key change: Only yield 'Finished' if there is a finishReason.
        //
        // 日本語
        // finishReason がある場合にだけ Finished を送ります。
        if (finishReason) {
          // Mark pending tool calls so downstream can distinguish
          // truncation from real parameter errors.
          //
          // 日本語
          // 保留中のツール呼び出しに印を付け、後続の処理が
          // 打ち切りと実際の引数エラーを区別できるようにします。
          if (finishReason === FinishReason.MAX_TOKENS) {
            for (const tc of this.pendingToolCalls) {
              tc.wasOutputTruncated = true;
              // Record the budget numbers alongside the truncation mark so
              // the rejection can tell the model how large each part of a
              // split write should be (#16417). The limit is whatever the
              // send layer actually used — clamp, escalation, or user
              // override.
              // Prefer total − prompt: Gemini-family providers report
              // reasoning tokens separately in thoughtsTokenCount, and the
              // output-limit consumption includes them. A bare
              // candidatesTokenCount under-reports there and the model would
              // size its retry too large. Fall back to candidatesTokenCount
              // when total or prompt is missing, zero-coerced (OpenAI
              // converters stamp totalTokenCount unconditionally with
              // `|| 0`), or non-finite. A MAX_TOKENS cut always consumed
              // output tokens, so both arms refuse to certify a budget
              // nothing was taken from — a zero or non-finite count is a
              // coerced/missing value, not a measurement (#16417 R1-1/R4-1).
              //
              // 日本語
              // 打ち切りの印と一緒に使用トークン数と上限を記録します。
              // 拒否時に、分割して書き込む各部分の大きさの目安を
              // モデルへ伝えるためです（#16417）。
              // コンテキスト枠による調整、引き上げ、ユーザー指定のいずれであっても、
              // 上限は送信側が実際に使った値です。
              // 合計からプロンプトのトークン数を引いた値を優先します。
              // Gemini 系列のプロバイダーは思考のトークンを thoughtsTokenCount に分けて報告し、
              // 出力上限を消費した量には思考も含まれます。
              // candidatesTokenCount だけでは使用量が少なく見え、
              // モデルが次の試行で大きすぎるリクエストを組み立てます。
              // 合計またはプロンプトの値が欠損、0 への変換、あるいは有限値でない場合は
              // candidatesTokenCount を代わりに使います。OpenAI の変換処理は
              // totalTokenCount に常に || 0 を適用します。
              // MAX_TOKENS に達したときは出力トークンを消費しているため、
              // どちらの経路でも、計測がないまま使用量を 0 と確定しません。
              // 0 または有限値でないカウントは変換または欠損に由来する値です（#16417 R1-1、R4-1）。
              const usage = resp.usageMetadata;
              const total = usage?.totalTokenCount;
              const prompt = usage?.promptTokenCount;
              const candidates = usage?.candidatesTokenCount;
              const usedTokens =
                total !== undefined &&
                prompt !== undefined &&
                Number.isFinite(total) &&
                Number.isFinite(prompt) &&
                total > prompt
                  ? total - prompt
                  : candidates !== undefined &&
                      Number.isFinite(candidates) &&
                      candidates > 0
                    ? candidates
                    : undefined;
              const limitTokens = this.chat.getLastRequestMaxOutputTokens?.();
              if (usedTokens !== undefined && limitTokens !== undefined) {
                tc.outputBudgetAtTruncation = { usedTokens, limitTokens };
              }
            }
          }

          if (this.pendingCitations.size > 0) {
            yield {
              type: LlmEventType.Citation,
              value: `Citations:\n${[...this.pendingCitations].sort().join('\n')}`,
            };
            this.pendingCitations.clear();
          }

          this.finishReason = finishReason;
          yield {
            type: LlmEventType.Finished,
            value: {
              reason: finishReason,
              usageMetadata: resp.usageMetadata,
              ...(finishMessage ? { finishMessage } : {}),
            },
          };
        }
      }
    } catch (e) {
      if (e instanceof LlmRequestPreparationError) throw e;
      if (runOptions?.throwErrors) throw e;
      if (signal.aborted) {
        yield { type: LlmEventType.UserCancelled };
        // Regular cancellation error, fail gracefully.
        //
        // 日本語
        // 通常のキャンセルエラーなので、そのまま終了します。
        return;
      }

      const originalStatus = getErrorStatus(e);
      // Resolve against the raw caught error: toFriendlyError() below can
      // return a different Error that no longer carries the SDK's `.headers`,
      // and this is the last point where the request id is still reachable.
      //
      // 日本語
      // 捕捉した元のエラーからリクエスト ID を解決します。後続の toFriendlyError() は
      // SDK の .headers を持たない別の Error を返す場合があり、
      // ID を取得できるのはここまでです。
      const requestId = resolveApiErrorRequestId(e);
      const error = toFriendlyError(e);
      if (error instanceof UnauthorizedError) {
        throw error;
      }

      let contextForReport: Record<string, unknown>;
      try {
        contextForReport = buildApiErrorReportContext(this.chat, req);
      } catch (diagError) {
        contextForReport = {
          history: {
            error: 'failed to build diagnostic summary',
            cause:
              diagError instanceof Error
                ? { message: diagError.message, stack: diagError.stack }
                : String(diagError),
          },
          request: summarizeParts(normalizeRequestParts(req)),
        };
      }
      await reportError(
        error,
        'Error when talking to API',
        contextForReport,
        'Turn.run-sendMessageStream',
        { contextAlreadySummarized: true },
      );
      const subscriptionQuota = subscriptionQuotaFromError(e);
      const structuredError: StructuredError = {
        message: getErrorMessage(error),
        ...(subscriptionQuota ? { subscriptionQuota } : {}),
        status: getErrorStatus(error) ?? originalStatus,
        ...(requestId ? { requestId } : {}),
      };
      await this.chat.maybeIncludeSchemaDepthContext(structuredError);
      structuredErrorCauses.set(structuredError, e);
      yield { type: LlmEventType.Error, value: { error: structuredError } };
      return;
    }
  }

  private handlePendingFunctionCall(
    fnCall: FunctionCall,
  ): ServerLlmStreamEvent | null {
    const callId =
      fnCall.id ??
      `${fnCall.name}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const providerCallId = getProviderToolCallId(fnCall) ?? fnCall.id;
    const name = fnCall.name || 'undefined_tool_name';
    const args = (fnCall.args || {}) as Record<string, unknown>;

    const toolCallRequest: ToolCallRequestInfo = {
      callId,
      ...(providerCallId ? { providerCallId } : {}),
      name,
      args,
      isClientInitiated: false,
      prompt_id: this.prompt_id,
      response_id: this.currentResponseId,
      ...(toolCallArgumentsWereIncomplete(fnCall)
        ? { hadIncompleteArguments: true }
        : {}),
      ...(this.goalContext ? { goalContext: { ...this.goalContext } } : {}),
    };

    this.pendingToolCalls.push(toolCallRequest);

    // Yield a request for the tool call, not the pending/confirming status
    //
    // 日本語
    // 保留や確認中といった状態ではなく、ツール呼び出しの要求を送ります。
    return {
      type: LlmEventType.ToolCallRequest,
      value: toolCallRequest,
      functionCall: fnCall,
    };
  }
}

function getCitations(resp: GenerateContentResponse): string[] {
  return (resp.candidates?.[0]?.citationMetadata?.citations ?? [])
    .filter((citation) => citation.uri !== undefined)
    .map((citation) => {
      if (citation.title) {
        return `(${citation.title}) ${citation.uri}`;
      }
      return citation.uri!;
    });
}
