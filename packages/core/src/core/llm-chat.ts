/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  attachToolOutputProvenance,
  getToolOutputProvenance,
  measureToolOutput,
  type ToolOutputProvenance,
} from '../tools/tool-output-size.js';
import { logToolResultSize } from '../telemetry/loggers.js';
import { ToolResultSizeEvent } from '../telemetry/types.js';
import { createHash } from 'node:crypto';
import { AuthType } from '../utils/auth-type.js';
import { isResponsesReasoningSignature } from '../utils/thoughtUtils.js';
import { QwenSubscriptionSession } from '../qwen/subscription-session.js';
import { SUBSCRIPTION_SIGN_IN_REQUIRED_MESSAGE } from '../qwen/subscription-errors.js';

// DISCLAIMER: This is a copied version of https://github.com/googleapis/js-genai/blob/main/src/chats.ts with the intention of working around a key bug
// where function responses are not treated as "valid" responses: https://b.corp.google.com/issues/420354090
//
// 日本語
// googleapis/js-genai の src/chats.ts をもとに複製した実装です。
// 関数応答が有効な応答として扱われない問題（420354090）に対処するためです。

import type {
  GenerateContentResponse,
  Content,
  GenerateContentConfig,
  FunctionCall,
  SendMessageParameters,
  Part,
  Tool,
  GenerateContentResponseUsageMetadata,
} from '@google/genai';
import { isDeepStrictEqual } from 'node:util';
import { createUserContent, FinishReason } from './genai-compat.js';
import {
  finalizeToolResponses,
  enforceFunctionResponseBudget,
  minimumFunctionResponseContent,
  isBudgetShrinkablePart,
} from '../tools/tool-response-finalizer.js';
import {
  retryWithBackoff,
  isUnattendedMode,
  type HeartbeatInfo,
} from '../utils/retry.js';
import { beginRetryWait } from '../utils/retry-wait.js';
import { movePromptContextAheadOfUserText } from './prompt-context-order.js';
import {
  appendPermissionContext,
  findLatestPermissionContext,
  getPermissionContextSnapshot,
  PERMISSION_CONTEXT_METADATA,
} from './permission-context.js';
import {
  isQuotaExhaustedError,
  formatQuotaExhaustedMessage,
} from '../utils/quotaErrorDetection.js';
import { getErrorStatus, isAbortError } from '../utils/errors.js';
import { unescapePath } from '../utils/paths.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  containsXmlToolCalls,
  tryRecoverXmlToolCalls,
} from './xml-tool-call-fallback.js';
import { parseAndFormatApiError } from '../utils/errorParsing.js';
import {
  getRateLimitErrorDetails,
  getRateLimitRetryDelayMs,
  isRateLimitError,
  type RetryInfo,
} from '../utils/rateLimit.js';
import { ResponsesHttpError } from '../utils/responses-http-error.js';
import {
  getResponsesMessage,
  sameResponsesMessage,
} from '../utils/responses-message.js';
import {
  classifyRetryError,
  isFallbackEligible,
  isRetryableUpstreamError,
  toRetryDiagnostics,
  type RetryDiagnostics,
  type RetryErrorClassificationContext,
} from '../utils/retryErrorClassification.js';
import type { Config } from '../config/config.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
  InputModalities,
  PromptCacheSharingParameters,
} from './contentGenerator.js';
import { getSystemPromptModel } from './request-model.js';
import type { RuntimeContentGeneratorView } from '../agents/runtime/agent-context.js';
import {
  clampOutputTokensToWindow,
  defaultOutputCeiling,
  DEFAULT_TOKEN_LIMIT,
  OUTPUT_TOKEN_CEILING,
  parsePositiveIntegerEnvValue,
} from './tokenLimits.js';
import { hasCycleInSchema } from '../tools/tools.js';
import { ToolNames, canonicalToolName } from '../tools/tool-names.js';
import { clearLoadedSkillTracking } from '../tools/skill-utils.js';
import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';
import { PLAN_EXIT_APPROVED_LLM_CONTENT_PREFIXES } from '../tools/exitPlanMode.js';
import { isManagedMemoryPath } from '../memory/paths.js';
import {
  AUTO_MEMORY_SNAPSHOT_METADATA,
  appendAutoMemoryContext,
  appendAutoMemorySnapshot,
  findLatestAutoMemorySnapshot,
  getAutoMemorySnapshot,
  withoutAutoMemorySnapshots,
} from '../memory/request-context.js';
import {
  completedToolCallBoundary,
  recoveryHistoryBoundary,
  effectiveHistoryEnd,
} from './turn-interruption.js';
import { STRUCTURED_OUTPUT_REDACTED_ARGS } from '../tools/syntheticOutput.js';
import {
  getToolOutputRecovery,
  setToolOutputRecovery,
} from '../tools/tool-output-recovery.js';
import type { StructuredError } from './turn.js';
import {
  logContentRetry,
  logContentRetryFailure,
  logApiRetry,
  logChatCompression,
} from '../telemetry/loggers.js';
import { subagentNameContext } from '../utils/subagentNameContext.js';
import {
  type ChatRecordingService,
  type ChatCompressionRecordPayload,
} from '../services/chatRecordingService.js';
import { withoutCompactionTranscriptHint } from '../services/compaction-transcript-hint.js';
import {
  ChatCompressionService,
  computeThresholds,
  MAX_CONSECUTIVE_FAILURES,
  type CompactTrigger,
} from '../services/chatCompressionService.js';
import { acquireSleepInhibitor } from '../services/sleepInhibitor.js';
import {
  getFunctionResponseParts,
  resolveCompactionTuning,
  resolveSlimmingConfig,
  slimCompactionInput,
  TOKEN_TO_CHAR_RATIO,
} from '../services/compactionInputSlimming.js';
import {
  InMemoryImagePayloadStore,
  buildReattachParts,
  countAllInlineImages,
  hasImagePayloadReferences,
  replaceImagePayloadsInPlace,
} from '../services/image-payload-references.js';
import {
  CONSERVATIVE_NEW_CONTENT_SAFETY_FACTOR,
  estimateContentTokens,
  estimatePromptTokens,
  getUsageOutputTokenCountForPromptEstimate,
} from '../services/tokenEstimation.js';
import {
  microcompactHistory,
  getFunctionCallIdentity,
  FILE_PATH_TOOLS,
  type MicrocompactMeta,
} from '../services/microcompaction/microcompact.js';
import {
  ContentRetryEvent,
  ContentRetryFailureEvent,
  ApiRetryEvent,
  makeChatCompressionEvent,
} from '../telemetry/types.js';
import type { UiTelemetryService } from '../telemetry/uiTelemetry.js';
import {
  createUserPromptSubmitContextPart,
  hasUserPromptSubmitContext,
} from '../hooks/user-prompt-submit-context.js';
import {
  type ChatCompressionInfo,
  CompressionStatus,
  isCompressionFailureStatus,
  TOOL_LOOP_SKIPPED_MESSAGE,
  TOOL_LOOP_SKIPPED_METADATA,
} from './turn.js';
import { getContextLengthExceededInfo } from '../utils/contextLengthError.js';
import {
  getRequestPayloadTooLargeInfo,
  REQUEST_PAYLOAD_TOO_LARGE_NOOP_MESSAGE,
  REQUEST_PAYLOAD_TOO_LARGE_RECOVERY_MESSAGE,
} from '../utils/request-payload-error.js';
import {
  getStartupContextLength,
  markCompressedHistory,
  isSystemReminderContent,
} from './environmentContext.js';
import type { SessionStartSource } from '../hooks/types.js';
import {
  getCustomSystemPrompt,
  getManualPlanExitSystemReminder,
} from './prompts.js';
import {
  isFlushedToolCallPark,
  isRetryableStatuslessUpstreamError,
  isRetryableStreamTransportError,
} from './stream-transport-retry.js';
import { StreamInactivityTimeoutError } from './stream-guards.js';
import {
  collectToolCallIdsFromHistory,
  getFunctionCallFingerprint,
  normalizeModelToolCallIds,
  PROVIDER_TOOL_CALL_ID_METADATA,
  reserveModelToolCallId,
} from './toolCallIdUtils.js';
import {
  getToolCallPreparations,
  setToolCallPreparations,
} from './tool-call-preparation.js';
import { InvalidStreamError } from './invalid-stream-error.js';
import type { GoalTurnPermit } from '../goals/goal-protocol.js';
import {
  markApiHistoryPrompt,
  getApiHistoryPromptId,
  cloneApiHistory,
} from '../services/session-api-history.js';
import { isAgentEnvelopeContent } from '../agents/session-agents/envelope.js';
import {
  clearApiHistoryDirectoryContext,
  isApiHistoryDirectoryContext,
} from '../utils/api-history-metadata.js';

export { InvalidStreamError };

const debugLogger = createDebugLogger('QWEN_CODE_CHAT');
// Gemini can emit this filler after tool results; filtering and validation
// must stay in sync.
//
// 日本語
// Gemini はツール結果の後にこの埋め草を返すことがあります。
// フィルターと検証で扱いを揃える必要があります。
const GEMINI_EMPTY_CONTENT_PLACEHOLDER = '(empty content)';

/**
 * Finish reasons that positively mean the model's answer is closed: a
 * completed or definitively blocked response leaves nothing a continuation
 * could resume. Deliberately a deny-list, never an allow-list — values that
 * carry no completeness information (converter fall-throughs such as
 * FINISH_REASON_UNSPECIFIED, or enum members a future @google/genai version
 * adds) must fail open to continuable.
 *
 * 日本語
 * モデルの応答が確実に終了したことを表す終了理由です。回答が完了したか、最終的にブロックされた場合は、継続して再開する内容がありません。
 * 終了が確実なものだけを拒否リストにします。変換処理の既定値である FINISH_REASON_UNSPECIFIED や、将来の @google/genai が追加する列挙値など、完了の確証がない理由は継続可能として扱います。
 */
const CLOSED_FINISH_REASONS: ReadonlySet<string> = new Set([
  FinishReason.STOP,
  FinishReason.SAFETY,
  FinishReason.RECITATION,
  FinishReason.BLOCKLIST,
  FinishReason.PROHIBITED_CONTENT,
  FinishReason.SPII,
]);

function hasCandidateOutput(response: GenerateContentResponse): boolean {
  return Boolean(
    response.candidates?.some(
      (candidate) =>
        Boolean(candidate.finishReason) ||
        (candidate.content?.parts?.length ?? 0) > 0,
    ),
  );
}

/**
 * True when the chunk carries model output beyond ephemeral reasoning:
 * any candidate part without the `thought` flag (text, functionCall,
 * inlineData, …). What makes a replay after thinking-only output safe
 * is NOT that thought parts stay out of history — the successful
 * attempt's thoughts are recorded there. It is that a failed attempt
 * that produced only thought parts persists nothing: error-path
 * persistence requires a delivered functionCall, which the replay
 * gate excludes. `popPendingPartialAssistantTurn()` before the retry
 * is defense in depth — it has nothing to pop on this path today, but
 * keeps the replay safe if that persistence policy ever widens. The
 * transport stream retry gate relies on this distinction (#7832).
 *
 * 日本語
 * 一時的な推論以外のモデル出力がチャンクに含まれる場合に true です。thought フラグのない候補 part（テキスト、functionCall、inlineData など）が対象です。
 * 思考だけを配信した後で再試行しても安全なのは、失敗した試行からは何も保存しないためです。成功した試行の思考は履歴に保存します。エラー時の永続化には配信済みの functionCall が必要ですが、再試行の判定はその場合を除外します。
 * 再試行の前の popPendingPartialAssistantTurn() は追加の保護です。現在この経路で取り除く内容はありませんが、将来保存条件を広げても安全に再試行できます。通信ストリームの再試行判定は、この違いに依存します（#7832）。
 */
function hasNonThoughtCandidateParts(
  response: GenerateContentResponse,
): boolean {
  return Boolean(
    response.candidates?.some((candidate) =>
      candidate.content?.parts?.some((part) => !part.thought),
    ),
  );
}

function hasVisibleNonToolCandidateParts(
  response: GenerateContentResponse,
): boolean {
  return Boolean(
    response.candidates?.some((candidate) =>
      candidate.content?.parts?.some((part) => {
        if (part.thought || part.functionCall) return false;
        return Boolean(
          (typeof part.text === 'string' && part.text.length > 0) ||
            part.inlineData ||
            part.fileData ||
            part.executableCode ||
            part.codeExecutionResult,
        );
      }),
    ),
  );
}

function syncFunctionCallsField(
  response: GenerateContentResponse,
  parts: readonly Part[],
): void {
  const functionCalls = parts
    .map((part) => part.functionCall)
    .filter((call): call is FunctionCall => Boolean(call));
  const value = functionCalls.length > 0 ? functionCalls : undefined;

  let owner: object | null = response;
  let descriptor: PropertyDescriptor | undefined;
  while (owner && !descriptor) {
    descriptor = Object.getOwnPropertyDescriptor(owner, 'functionCalls');
    owner = Object.getPrototypeOf(owner);
  }

  if (descriptor?.set) {
    (
      response as GenerateContentResponse & { functionCalls?: FunctionCall[] }
    ).functionCalls = value;
    return;
  }

  if (!descriptor || descriptor.writable || descriptor.get) {
    Object.defineProperty(response, 'functionCalls', {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
}

/**
 * Resolves legacy tool-name aliases via the shared `canonicalToolName` so
 * the load-side plan redaction keeps matching sessions recorded under a
 * pre-migration name, in lockstep with the write-side scheduler.
 *
 * 日本語
 * 共有の canonicalToolName で以前のツール名の別名を解決します。
 * 保存時のスケジューラーと同じように、移行前の名前で記録したセッションでも読み込み時に計画内容を取り除けます。
 */
function canonicalPlanToolName(toolName: string | undefined): string {
  if (!toolName) return '';
  return canonicalToolName(toolName);
}

/**
 * Single source of the pointer text that replaces an approved plan's
 * `functionCall.args.plan` (#6237). Shared by the tool scheduler's
 * post-approval rewrite and the load-side pass below so the two surfaces
 * cannot drift.
 *
 * 日本語
 * 承認済みの計画の functionCall.args.plan を置き換える参照文です（#6237）。
 * 承認後にツールスケジューラーが書き換える処理と、下の読み込み時の処理で共有し、文言が食い違わないようにします。
 */
export function approvedPlanRedactionText(planPath: string): string {
  return (
    `[Plan approved and saved to ${planPath}. The plan text was ` +
    `removed from the conversation after approval; read that ` +
    `file if you need to consult it again.]`
  );
}

/**
 * Pure history-wide variant of the approved-plan redaction: rewrites the
 * `plan` argument of every `exit_plan_mode` `functionCall` whose paired
 * `functionResponse` carries an approval `llmContent` AND whose plan text
 * equals `savedPlanContent` (the current on-disk plan file). Returns a new
 * array when anything changed, or null when the history is untouched.
 *
 * Exported for tests; production callers go through
 * `LlmChat.setHistory` / the constructor.
 *
 * 日本語
 * 承認済みの計画の内容を除去する処理を、履歴全体に適用する副作用のない関数です。
 * exit_plan_mode の functionCall のうち、対応する functionResponse に承認の llmContent があり、計画テキストが現在のディスク上の計画ファイル savedPlanContent と一致する場合に、plan 引数を書き換えます。変更した場合は新しい配列を返し、変更がなければ null を返します。
 * テストのため公開しています。実際の利用側は LlmChat.setHistory またはコンストラクター経由で呼びます。
 */
export function redactApprovedPlansInHistory(
  history: Content[],
  savedPlanContent: string,
  planPath: string,
): Content[] | null {
  const approved = new Set<string>();
  for (const entry of history) {
    if (!entry?.parts) continue;
    for (const part of entry.parts) {
      const fr = part.functionResponse;
      if (
        !fr?.id ||
        canonicalPlanToolName(fr.name) !== ToolNames.EXIT_PLAN_MODE
      )
        continue;
      const output = (fr.response as { output?: unknown } | undefined)?.[
        'output'
      ];
      if (
        typeof output === 'string' &&
        PLAN_EXIT_APPROVED_LLM_CONTENT_PREFIXES.some((prefix) =>
          output.startsWith(prefix),
        )
      ) {
        approved.add(fr.id);
      }
    }
  }
  if (approved.size === 0) return null;

  let changed = false;
  const out = history.map((entry) => {
    if (entry?.role !== 'model' || !entry.parts) return entry;
    let entryChanged = false;
    const parts = entry.parts.map((part) => {
      const fc = part.functionCall;
      if (
        !fc?.id ||
        canonicalPlanToolName(fc.name) !== ToolNames.EXIT_PLAN_MODE
      )
        return part;
      if (!approved.has(fc.id)) return part;
      if ((fc.args ?? {})['plan'] !== savedPlanContent) return part;
      entryChanged = true;
      return {
        ...part,
        functionCall: {
          ...fc,
          args: { ...fc.args, plan: approvedPlanRedactionText(planPath) },
        },
      };
    });
    if (!entryChanged) return entry;
    changed = true;
    return { ...entry, parts };
  });
  return changed ? out : null;
}

/**
 * Replaces the args on a `structured_output` `functionCall` with the
 * same `__redacted` placeholder used by `ToolCallEvent` telemetry
 * (`packages/core/src/telemetry/types.ts`).
 *
 * The chat-recording JSONL (`<projectDir>/chats/<sessionId>.jsonl`)
 * persists assistant turns to disk and re-feeds them on
 * `--continue` / `--resume`. For `--json-schema` runs the tool args
 * ARE the user's structured payload — already emitted on stdout via
 * `result` / `structured_result`. Recording them verbatim here would
 * mean the same payload (and every validation-failure retry along the
 * way) sits on disk indefinitely, contradicting the privacy contract
 * documented next to the telemetry redaction. Mirror the placeholder
 * here so the chat-recording surface matches.
 *
 * Non-`structured_output` `functionCall`s pass through untouched.
 *
 * Exported for tests; callers should prefer the inline use inside
 * `recordAssistantTurn` invocation below.
 *
 * 日本語
 * structured_output の functionCall の args を、ToolCallEvent のテレメトリーで使う __redacted と同じプレースホルダーに置き換えます。packages/core/src/telemetry/types.ts を参照してください。
 * チャット記録の JSONL（<projectDir>/chats/<sessionId>.jsonl）はアシスタントのターンをディスクへ保存し、--continue や --resume で再入力します。--json-schema の実行では、ツール引数はユーザーの構造化データで、すでに result または structured_result で標準出力へ渡しています。ここでそのまま保存すると、途中の検証失敗の再試行を含むデータがディスクに残り続け、テレメトリーの伏字処理に記載のプライバシー上の契約に反します。チャット記録も同じ扱いになるよう、ここでもプレースホルダーを使います。
 * structured_output 以外の functionCall はそのまま通します。
 * テストのため公開しています。利用側は下の recordAssistantTurn の呼び出しでの使用を参照してください。
 */
export function redactStructuredOutputArgsForRecording(part: Part): {
  functionCall: NonNullable<Part['functionCall']>;
  thoughtSignature?: string;
  partMetadata?: Part['partMetadata'];
} | null {
  if (!part.functionCall) return null;
  const functionCall =
    part.functionCall.name === ToolNames.STRUCTURED_OUTPUT
      ? { ...part.functionCall, args: { ...STRUCTURED_OUTPUT_REDACTED_ARGS } }
      : part.functionCall;
  const providerId = part.partMetadata?.[PROVIDER_TOOL_CALL_ID_METADATA];
  return {
    functionCall,
    ...(part.thoughtSignature !== undefined
      ? { thoughtSignature: part.thoughtSignature }
      : {}),
    ...(typeof providerId === 'string'
      ? { partMetadata: { [PROVIDER_TOOL_CALL_ID_METADATA]: providerId } }
      : {}),
  };
}

function consolidateModelResponseParts(allModelParts: Part[]): Part[] {
  // A turn can legitimately contain multiple distinct reasoning episodes
  // separated by tool calls (Anthropic interleaved thinking, OpenAI
  // Responses reasoning items on parallel function calls). Each episode
  // must keep its own signature and its own position relative to the
  // tool calls it preceded -- merging every thought-flagged part into one
  // blob and keeping only the first signature silently discards every
  // other episode's replayable payload and destroys the interleaving.
  //
  // Both wires terminate an episode with a text-less, signature-only
  // chunk (anthropicContentGenerator.ts's signature_delta handling;
  // responses-converter.ts's output_item.done for a reasoning item), so a
  // thought part carrying fresh non-empty text while the open episode
  // already has both accumulated text and a signature can only be the
  // start of a new episode -- no legitimate continuation of the same
  // episode reintroduces text after its signature is set. The
  // `openEpisodeText.length > 0` guard additionally protects against a
  // non-compliant proxy emitting a signature before any thinking text for
  // its episode. Signature fragments are concatenated (not "first seen")
  // because a long signature can legitimately arrive split across
  // multiple signature_delta events.
  //
  // Known limitation: two back-to-back thought parts with NO signature at
  // all and no intervening non-thought part still merge into one episode
  // -- neither boundary condition above can fire without a signature to
  // test. This is consistent with both wires' documented invariant that
  // every episode ends in a signature-only chunk; it is not reachable via
  // Anthropic interleaved thinking or OpenAI Responses reasoning items as
  // implemented, but would misattribute text across episodes if a
  // non-compliant proxy ever dropped a signature entirely.
  //
  // Responses emits one complete JSON {id, encrypted_content} payload at
  // output_item.done. Close that episode immediately, even without summary
  // text; unlike Anthropic signature_delta fragments, it must never be
  // concatenated with the next reasoning item's payload.
  //
  // 日本語
  // 1ターンに、ツール呼び出しで区切られた複数の推論区間が含まれることがあります。
  // Anthropic の交互に入る思考や、並行した関数呼び出しに対する
  // OpenAI Responses の推論項目などです。
  // 各区間の署名と、その次に続くツール呼び出しに対する位置を
  // 個別に維持する必要があります。thought の各 part を1つにまとめて
  // 最初の署名だけを残すと、他の区間を再生するためのデータが
  // 知らないうちに失われ、交互に並ぶ順序も崩れます。
  //
  // どちらの送信方式でも、テキストを持たず署名だけのチャンクで区間が終わります。
  // Anthropic は anthropicContentGenerator.ts の signature_delta、
  // Responses は responses-converter.ts の推論項目の output_item.done です。
  // 開いている区間に累積テキストと署名が両方揃った後で、
  // 新しい空でない思考テキストが届いた場合は、
  // 新しい区間が始まったと判断できます。
  // 同じ区間の継続では、署名を設定した後にテキストが再び来ることはありません。
  // openEpisodeText.length > 0 の判定は、
  // 規約に従わないプロキシが区間の思考テキストより先に
  // 署名を送る場合にも対処します。署名の断片は連結します。
  // 長い署名は複数の signature_delta イベントに分割されて届く場合があるため、
  // 最初の断片だけでは足りません。
  //
  // 既知の制限です。署名のない thought の part が、
  // 思考以外の part を挟まず連続すると、1つの区間にまとまります。
  // 判定するための署名がなければ、上の境界条件は
  // どちらも成立しません。各区間を署名だけのチャンクで閉じるという
  // 2つの送信方式の仕様に沿った挙動です。
  // 実装されている Anthropic の交互の思考と OpenAI Responses の推論項目では起こりません。
  // 規約に合わないプロキシが署名を丸ごと失うと、
  // 別の区間のテキストとして誤って扱う場合があります。
  //
  // Responses は output_item.done で、{id, encrypted_content} を含む完全な JSON を1件発行します。
  // 要約のテキストがなくても、その場で区間を閉じます。
  // Anthropic の signature_delta の断片とは異なるため、
  // 次の推論項目のペイロードとは連結しません。
  const consolidatedHistoryParts: Part[] = [];
  let openEpisodeText = '';
  let openEpisodeSignature = '';
  let hasOpenEpisode = false;

  const flushThoughtEpisode = () => {
    if (!hasOpenEpisode) return;
    const text = openEpisodeText;
    // A signature-only episode (no text) is kept, not dropped: it is
    // still potentially replayable per Anthropic's spec, and this is
    // the ACTIVE (latest) turn's thinking, which must replay byte-exact
    // -- unlike converter.ts's dropEmptyTextThinkingBlocks, which drops
    // this same empty-text shape but only from non-latest turns, where
    // the rationale is that prior-turn thinking is disposable, not that
    // an empty-text signed block is inherently invalid.
    //
    // 日本語
    // テキストがなく署名だけの区間も保持します。
    // Anthropic の仕様では再生できる場合があり、
    // 最新のターンの思考はバイト単位で正確に再生する必要があります。
    // converter.ts の dropEmptyTextThinkingBlocks は、
    // 最新以外のターンでだけ、このような空のテキストを取り除きます。
    // 過去のターンの思考は破棄できるためで、
    // 空のテキストと署名を持つブロック自体が無効という意味ではありません。
    if (text.trim() !== '' || openEpisodeSignature !== '') {
      const episodePart: Part = { text, thought: true };
      if (openEpisodeSignature) {
        episodePart.thoughtSignature = openEpisodeSignature;
      }
      consolidatedHistoryParts.push(episodePart);
    }
    openEpisodeText = '';
    openEpisodeSignature = '';
    hasOpenEpisode = false;
  };

  for (const part of allModelParts) {
    if (part.thought) {
      const partText = typeof part.text === 'string' ? part.text : '';
      if (
        hasOpenEpisode &&
        partText !== '' &&
        openEpisodeText.length > 0 &&
        openEpisodeSignature !== ''
      ) {
        flushThoughtEpisode();
      }
      hasOpenEpisode = true;
      openEpisodeText += partText;
      if (part.thoughtSignature) {
        openEpisodeSignature += part.thoughtSignature;
        if (isResponsesReasoningSignature(part.thoughtSignature)) {
          flushThoughtEpisode();
        }
      }
      continue;
    }
    flushThoughtEpisode();
    const lastPart =
      consolidatedHistoryParts[consolidatedHistoryParts.length - 1];
    if (
      lastPart?.text &&
      isValidNonThoughtTextPart(lastPart) &&
      sameResponsesMessage(lastPart, part) &&
      isValidNonThoughtTextPart(part)
    ) {
      lastPart.text += part.text;
    } else if (isValidContentPart(part)) {
      consolidatedHistoryParts.push(part);
    }
  }
  flushThoughtEpisode();

  return consolidatedHistoryParts;
}

function shouldStopAfterHardRescue(
  shouldForceFromHard: boolean,
  hardLimit: number,
  localPromptTokensAfterCompression: number,
): boolean {
  return shouldForceFromHard && localPromptTokensAfterCompression >= hardLimit;
}

function getHardRescueFailureMessage(
  effectiveTokens: number,
  hardLimit: number,
  compressionInfo: ChatCompressionInfo,
  localPromptTokensAfterCompression: number,
): string {
  const compressionStatus =
    CompressionStatus[compressionInfo.compressionStatus] ??
    String(compressionInfo.compressionStatus);
  const tokenCount =
    compressionInfo.compressionStatus === CompressionStatus.COMPRESSED
      ? Math.max(
          compressionInfo.newTokenCount,
          localPromptTokensAfterCompression,
        )
      : Math.max(effectiveTokens, localPromptTokensAfterCompression);
  return (
    `Context is too large to send safely after automatic compression. ` +
    `Estimated prompt tokens: ${tokenCount}; hard limit: ${hardLimit}; ` +
    `compression status: ${compressionStatus}. ` +
    `Start a new session or reduce the resumed history before continuing.`
  );
}

/**
 * Defensive coercion for API-reported token counts.
 *
 * Hostile providers (broken upstream, OpenAI-compat proxy returning
 * `null`/`NaN`, misconfigured override) can yield non-finite or negative
 * token counts on `usageMetadata`. This function coerces the four fields that
 * feed the compaction gate, its cache-hit telemetry, or OTel spans —
 * `promptTokenCount`, `totalTokenCount`, `candidatesTokenCount`, and
 * `cachedContentTokenCount`. Letting hostile values
 * flow into the compaction gate arithmetic is catastrophic:
 *
 * - `lastPromptTokenCount + NaN >= hard` is always false → hard-rescue is
 *   silently disabled, eventually OOMing the V8 heap.
 * - `Infinity >= hard` is always true → hard-rescue fires on every send.
 *
 * Coercing unknown / negative / non-finite to `0` keeps the gate well-defined
 * and is a no-op for any provider returning sane values.
 *
 * `Number.isFinite(-1)` is `true`, so the explicit `>= 0` check is required
 * in addition to `isFinite`.
 *
 * 日本語
 * API が報告したトークン数を検証して正規化します。
 * usageMetadata の promptTokenCount、totalTokenCount、candidatesTokenCount、cachedContentTokenCount は、圧縮の判定、キャッシュヒットのテレメトリー、または OTel のスパンに使います。プロバイダーが返した値が不正なら、圧縮の判定が正しく動きません。
 * 不明、負数、有限でない値は0に変換し、正常な値はそのまま保持します。Number.isFinite(-1) は true なので、isFinite に加えて0以上であることも確認します。
 */
function coerceUsageCount(value: unknown, field?: string): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (value != null && field) {
    debugLogger.warn(
      `coerceUsageCount: hostile ${field}=${String(value)}, coercing to 0`,
    );
  }
  return 0;
}

export enum StreamEventType {
  /** A regular content chunk from the API. （API からの通常の内容チャンクです。） */
  CHUNK = 'chunk',
  /** A signal that a retry is about to happen. The UI should discard any partial
   *
   * 日本語
   * まもなく再試行することを知らせます。
   * UI は直前に失敗した試行の途中の内容を破棄します。
   * content from the attempt that just failed. */
  RETRY = 'retry',
  /** Emitted once at the start of the stream when an automatic compression
   * pass succeeded. Carries the compression result so callers (the main
   * agent UI, subagent loop) can surface it without each call site running
   *
   * 日本語
   * 自動圧縮が成功した場合、ストリームの冒頭で一度だけ発行します。
   * 圧縮結果を渡すため、メインエージェントの UI やサブエージェントのループから個別に圧縮を呼ばずに表示できます。
   * its own compaction step. */
  COMPRESSED = 'compressed',
  /** Emitted when the primary model (or a prior fallback) exhausted its retry
   * budget on a capacity/availability error and the system is switching to the
   * next fallback model. The UI should discard partial content and display a
   *
   * 日本語
   * プライマリーモデルまたは先に選んだフォールバックが、容量や可用性のエラーで再試行回数を使い切り、次のフォールバックに切り替える場合に発行します。
   * UI は途中の内容を破棄し、モデルの切り替えを通知します。
   * notification about the model switch. */
  MODEL_FALLBACK = 'model_fallback',
}

/** Information about a model fallback transition. （フォールバックモデルへの切り替えに関する情報です。） */
export interface ModelFallbackInfo {
  /** The model that exhausted its retry budget. （再試行の予算を使い切ったモデルです。） */
  fromModel: string;
  /** The model the system is switching to. （次に切り替えるモデルです。） */
  toModel: string;
  /** HTTP status code that triggered the fallback (e.g. 429, 503, 529). （フォールバックを引き起こした HTTP ステータスコードです。たとえば429、503、529です。） */
  statusCode?: number;
  /** 1-based index of the fallback in the configured fallback chain. （設定済みのフォールバック順における、1始まりの番号です。） */
  fallbackIndex: number;
}

export type StreamEvent =
  | { type: StreamEventType.CHUNK; value: GenerateContentResponse }
  | {
      type: StreamEventType.RETRY;
      retryInfo?: RetryInfo;
      /** Allowlisted scalar classification for headless/operator diagnostics.
       *
       * 日本語
       * ヘッドレスや運用時の診断に使う、許可リストにあるスカラーの分類値です。
       * ほかの方法では理由を表示しない再試行判定にだけ設定します。
       * Present only on retry decisions that otherwise surface no reason. */
      retryDiagnostics?: RetryDiagnostics;
      /** When true, the retry is a continuation (recovery) rather than a
       *  fresh restart (escalation). The UI should keep the accumulated text
       *
       * 日本語
       * true の場合、再試行は最初からやり直す昇格ではなく、途中から再開する復旧です。
       * UI は蓄積したテキストを維持し、継続結果が末尾に追加されるようにします。
       *  buffer so the continuation appends to it. */
      isContinuation?: boolean;
      /** Set when the retry raised the automatic max output token limit. （再試行で自動の最大出力トークン数を引き上げた場合に設定します。） */
      maxOutputTokensEscalated?: number;
    }
  | { type: StreamEventType.COMPRESSED; info: ChatCompressionInfo }
  | { type: StreamEventType.MODEL_FALLBACK; info: ModelFallbackInfo };

export interface LlmPreparedRequest {
  request: {
    model: string;
    contents: Content[];
    config: Omit<GenerateContentConfig, 'abortSignal' | 'httpOptions'>;
  };
  history: Content[];
  contextPrefixLength?: number;
  completedToolCallIds: string[];
  routeSelector: string;
  providerPin: string;
  promptTokensForClamp: number;
  allowPersistentRetry?: boolean;
}
export type LlmPreparedRequestCallback = ((
  prepared: LlmPreparedRequest,
  captureUnsupported?: boolean,
) => Promise<void>) & {
  /** Over-budget requests are borrowed views and must not be retained. （予算を超えた要求のデータは借りて参照するだけなので、保持してはいけません。） */
  maxSnapshotBytes?: number;
};
export class LlmRequestPreparationError extends Error {
  constructor(cause: unknown) {
    super('Model request durability preparation failed.', { cause });
  }
}
export function llmPreparedProviderPin(
  config: ContentGeneratorConfig | undefined,
): string {
  const fields = [
    'model',
    'baseUrl',
    'customHeaders',
    'proxy',
    'vertexai',
    'authType',
    'samplingParams',
    'reasoning',
    'reasoningSnapshot',
    'reasoningRouteBaseUrl',
    'thinkingMandatory',
    'extra_body',
    'modalities',
    'imageDetail',
    'schemaCompliance',
    'contextWindowSize',
    'splitToolMedia',
    'toolResultContentFormat',
    'enableCacheControl',
    'enableRequestMetadata',
    'forceGlobalCacheScope',
    'cacheRetention',
    'cacheRetentionByBlock',
  ] satisfies Array<keyof ContentGeneratorConfig>;
  const pin = Object.fromEntries(fields.map((key) => [key, config?.[key]]));
  const stable = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(stable)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, child]) => [key, stable(child)]),
          )
        : value;
  return createHash('sha256')
    .update(
      JSON.stringify(stable({ adapter: 'qwen-code-generator/1', ...pin })),
    )
    .digest('hex');
}

export interface LlmChatSendOptions {
  onPreparedRequest?: LlmPreparedRequestCallback;
  onModelRequestDispatched?: () => void;
  preparedRequest?: LlmPreparedRequest;
  /** Skip only the configured model fallback chain for this request. （この要求では、設定済みのモデルフォールバックの連鎖だけを省きます。） */
  disableModelFallbacks?: boolean;
  /**
   * This send is an explicit user Retry. The model-availability ledger treats
   * it as a turn boundary so a retry re-probes fallbacks the failed attempt
   * consumed, instead of inheriting their skipped state.
   *
   * 日本語
   * ユーザーが明示的に実行した Retry です。
   * モデルの可用性台帳はターンの境界として扱い、失敗した試行が使い切ったフォールバックをスキップせず、再試行で調べ直します。
   */
  isExplicitRetry?: boolean;
  /**
   * This send belongs to the session's interactive turn flow (a user question,
   * an explicit Retry, or a continuation driven by `LlmClient`/`Turn`). Only
   * such sends participate in the model-availability ledger. Background
   * operations (subagents, forked queries, speculation, side queries,
   * suggestions) share the session `Config` but leave this unset, so they
   * neither rotate the live turn's key nor read or write its marks.
   *
   * 日本語
   * この送信はセッションの対話の流れに属します。ユーザーの質問、明示的な Retry、LlmClient または Turn による継続が該当します。
   * モデル可用性の台帳に入るのは、この種類の送信だけです。サブエージェント、分岐したクエリ、先行実行、補助クエリ、候補生成といったバックグラウンド処理はセッションの Config を共有しても、この値は設定しません。現在のターンのキーを切り替えず、その記録も読み書きしません。
   */
  isSessionTurn?: boolean;
  /**
   * Stable turn key for the model-availability ledger, for surfaces whose
   * per-send `prompt_id` is a continuation rewrite of the turn's identity
   * (ACP mid-turn automatic-continuation suffixes). Defaults to the send's
   * `prompt_id`. Only the ledger key is normalized; `prompt_id` keeps its
   * load-bearing prompt identity.
   *
   * 日本語
   * 送信ごとの prompt_id が、ACP のターン途中で自動継続の接尾辞を付ける場合などに書き換わるとき、モデルの可用性台帳に使う安定したターンキーです。
   * 既定は送信の prompt_id です。正規化するのは台帳のキーだけで、prompt_id はプロンプトを識別する値をそのまま保持します。
   */
  ledgerTurnKey?: string;
  /** Internal identity for the user prompt added to model history. （モデルの履歴に追加するユーザープロンプトの内部識別情報です。） */
  promptId?: string;
  /**
   * The consumer retracts already-delivered output when a retry restarts, so
   * a cut that already delivered content replays the original request instead
   * of asking the model to continue from it. The Hosted Harness sets this:
   * its deltas are published durably, and a continuation answered with a
   * fresh full answer would glue the retracted attempt's prefix onto the
   * public transcript (#13319).
   *
   * 日本語
   * 利用側が最初からの再試行で配信済みの出力を取り下げる場合、内容をすでに配信した後に切断されても、途中からの継続ではなく元の要求を再送します。
   * ホスト型 Harness は差分を永続的に公開するので、これを設定します。継続の要求にモデルが新しい回答全体を返すと、取り下げた試行の接頭辞が公開トランスクリプトに連結されてしまうためです（#13319）。
   */
  retractDeliveredOutputOnRetry?: boolean;
  /**
   * The consumer buffers streamed `functionCall` parts until end-of-stream and
   * discards them on `StreamEventType.RETRY`, so a cut that yielded only
   * thinking and unexecuted tool calls (no visible output) can replay cleanly.
   *
   * 日本語
   * 利用側はストリーム中の functionCall の parts を終了まで保留し、StreamEventType.RETRY で破棄します。
   * 可視出力を配信せず、思考と未実行のツール呼び出しだけを返した後で切断された場合も、安全に再送できます。
   */
  retractToolCallsOnRetry?: boolean;
  /**
   * A `UserPromptSubmit` block suppressed as already delivered. Compression
   * can drop the history entry holding its only copy inside this same send,
   * so it is re-appended when the send compacts.
   *
   * 日本語
   * 配信済みと判定して省いた UserPromptSubmit のブロックです。
   * 今回の送信中の圧縮で唯一のコピーを持つ履歴項目がなくなる場合があるため、圧縮したときはブロックを再添付します。
   */
  suppressedHookContext?: string;
}

export interface DispatchedLlmRequest {
  readonly model: string;
  readonly generationConfig: GenerateContentConfig;
  readonly runtimeView?: RuntimeContentGeneratorView;
}

export type ChatCompressionObserver = (
  payload: ChatCompressionRecordPayload,
) => Promise<void>;
export interface ChatCompressionObserverOptions {
  restoreRecentFiles?: boolean;
}

/** @deprecated Use `LlmChatSendOptions`; retained until a future major release. */
export type GeminiChatSendOptions = LlmChatSendOptions;

/**
 * Symbol key under which `sendMessageStream` publishes this send's
 * acceptance snapshot on the caller's request-parts array immediately
 * before pushing it into history (array requests only; string requests
 * cannot carry it — and cannot carry a steer/teammate settlement carrier
 * either). A caller settling an attached carrier compares the global
 * user-content push counter against THIS snapshot so the comparison
 * window around the push is empty: a snapshot taken on the caller side
 * would still cover the send-lock and `tryCompress` awaits ahead of the
 * push, where a concurrently admitted send can push and supply the
 * observed counter growth for a send that then exits before its own
 * push. Absence of a published snapshot means this send never reached
 * its push site.
 *
 * 日本語
 * sendMessageStream が、今回の送信の受け入れ確認用のスナップショットを公開する Symbol のキーです。呼び出し側の parts の配列に、履歴への追加の直前に設定します。文字列の要求には、この値も追加指示やチームメイトの入力を確定するための情報も添付できません。
 * 添付した入力を確定する側は、ユーザーの内容を履歴に追加したカウンターを、このスナップショットと比較します。取得から追加の間に待機しないため、別の送信の追加は入りません。呼び出し側で取得すると、追加前の送信ロックや tryCompress の待機を含みます。その間に並行の送信が追加すると、今回の送信が自分の追加に到達しなくてもカウンターの増加が見えます。スナップショットが公開されていなければ、今回の送信は追加処理に到達していません。
 */
export const userContentPushSnapshotKey = Symbol(
  'LlmChat.userContentPushSnapshot',
);

interface TryCompressOptions {
  /**
   * Explicit original token count for this attempt, with its provenance.
   * Only a provider-reported count (e.g. `actualTokens` parsed from a
   * context-overflow error) may claim `isEstimated: false`; limit/config/
   * default fallbacks must carry `isEstimated: true` so UIs mark them
   * instead of presenting them as API-reported counts.
   *
   * 日本語
   * この試行の元のトークン数と、その根拠です。
   * コンテキスト超過エラーから取得した actualTokens など、プロバイダーが報告した数だけが isEstimated: false を指定できます。上限、設定、既定値から求めた場合は isEstimated: true とし、UI で API による計測値とは区別できるようにします。
   */
  originalTokenCountOverride?: {
    count: number;
    isEstimated: boolean;
  };
  trigger?: CompactTrigger;
  /**
   * Pending user message about to be sent. Threaded through to the
   * compression service's cheap-gate so it can see the real prompt size
   * even when `lastPromptTokenCount === 0` (first send after inherited
   * history). See `estimatePromptTokens` for the fallback math.
   *
   * 日本語
   * これから送る、保留中のユーザーメッセージです。
   * 圧縮サービスの簡易判定に渡し、継承した履歴での最初の送信など、lastPromptTokenCount === 0 の場合でも実際の入力の大きさを確認できるようにします。推定方法は estimatePromptTokens を参照してください。
   */
  pendingUserMessage?: Content;
  /**
   * Pre-computed all-inclusive effective prompt count from the caller. When
   * set, the cheap-gate uses this instead of recomputing — avoids a second
   * `getHistory(true)` clone per send and prevents provider-reported overflow
   * counts from double-counting the previous model output.
   *
   * 日本語
   * 呼び出し側が計算した、すべての項目を含む実質的な入力のトークン数です。
   * 指定した場合、簡易判定は再計算せずこの値を使います。送信ごとに getHistory(true) を2回複製するのを避け、プロバイダーが報告した超過の数に前回の出力を二重計上しないようにします。
   */
  precomputedEffectiveTokens?: number;
  /**
   * Context ceiling the server itself reported when it rejected the request
   * with a context-overflow error (#13432). Forwarded to the compression
   * service so reactive sizing runs against that ceiling instead of the
   * window inferred from the model id, which the error just contradicted.
   * Deliberately not read back through `getObservedServerInputLimit`: that
   * map is informational and is only recorded on the omni-media degrade path,
   * so a plain text session never populates it.
   *
   * 日本語
   * コンテキスト超過で要求が拒否されたとき、サーバー自身が報告した上限です（#13432）。
   * 圧縮サービスに渡し、エラーの報告と合わないモデル ID のウィンドウではなく、サーバーの上限を使ってサイズを決められるようにします。getObservedServerInputLimit はメディアを簡略化する経路だけで設定する参考情報で、テキストだけのセッションでは値が入りません。そのため、このマップからは取得しません。
   */
  observedServerCeiling?: number;
  /**
   * Whether `observedServerCeiling` bounds the window (`'total'`) or only the
   * prompt/input allowance (`'input'`), from the wording that reported it.
   * Forwarded so the service can refuse to size an output budget against a
   * bound the server never stated on the window (#13876).
   *
   * 日本語
   * observedServerCeiling がウィンドウ全体の上限（'total'）か、プロンプト入力だけの上限（'input'）かを、サーバーの文言から判定します。
   * サーバーがウィンドウ全体に適用すると述べていない上限で、圧縮サービスが出力予算を計算しないよう渡します（#13876）。
   */
  observedServerCeilingKind?: 'input' | 'total';
  /** Per-request overrides needed to preserve the main request cache prefix. （メインの要求のキャッシュ接頭辞を維持するために必要な、リクエストごとの上書きです。） */
  requestGenerationConfig?: GenerateContentConfig;
  /**
   * Route the enclosing send targets. The entry adoption compares against
   * this instead of the active route, so an in-send compression never
   * re-adopts counts the active route retained while the request targets
   * another one (#9506). Omitted by between-sends callers (manual
   * `/compress`), which compress the active route's state. Forwarded to the
   * compression service with `observedServerCeiling` so the ceiling only
   * bounds a side-query that resolves to the route that reported it (#13876).
   *
   * 日本語
   * この処理を呼んだ送信の対象経路です。
   * 圧縮開始時にカウントを引き継ぐかは、現在のアクティブな経路ではなくこの値と比較します。送信が別の経路を対象とする場合、送信中の圧縮がアクティブな経路に残った値を再び引き継がないようにします（#9506）。手動の /compress のように送信と送信の間で呼ぶ場合は省略し、アクティブな経路の状態を圧縮します。observedServerCeiling とともに圧縮サービスへ渡し、その上限を報告した経路に解決された補助クエリにだけ適用します（#13876）。
   */
  requestRouteKey?: string;
  /**
   * Delay writing the compression checkpoint until the caller has run any
   * post-compression guards that may roll the in-memory chat state back.
   *
   * 日本語
   * 呼び出し元が圧縮後の確認を終えるまで、圧縮のチェックポイントの書き込みを遅らせます。
   * 確認の結果、メモリー内のチャット状態をロールバックする場合があります。
   */
  deferChatCompressionRecord?: boolean;
  /**
   * Forwarded to the compression side-query system prompt. Sourced from
   * `/compress <text>` invocation arg; appended after the base prompt as
   * an `Additional Instructions:` block so the summary model can focus
   * on the user's stated concern.
   *
   * 日本語
   * 圧縮の補助クエリのシステムプロンプトに渡します。
   * /compress <text> の引数から取得し、基本のプロンプトの後に Additional Instructions: のブロックとして追加します。要約モデルがユーザーの指定した関心事に集中できるようにします。
   */
  customInstructions?: string;
  /**
   * Set when this compression is triggered by an HTTP 413 request-body
   * overflow instead of a token-count overflow (#10380). The compaction
   * side-query then slims oversized tool-result text so it can itself fit
   * under the same gateway body limit.
   *
   * 日本語
   * トークン数の超過ではなく HTTP 413 のリクエスト本文超過で圧縮が始まった場合に設定します（#10380）。
   * 圧縮用の補助クエリは大きすぎるツール結果のテキストを縮め、同じゲートウェイの本文の上限に収まるようにします。
   */
  requestPayloadTooLarge?: boolean;
}

// Model-output validation errors (protocol tag leaks, malformed tool calls)
// and transient stream anomalies (empty streams, no usable text, missing
// finish reason) use an independent retry budget so they do not consume each
// other's or HTTP retries' budgets.
//
// 日本語
// プロトコル用タグが出力に現れたり、不正なツール呼び出しが出たりするモデル出力の検証エラーと、
// 空のストリーム、使用できるテキストの欠落、終了理由の欠落などの一時的なストリーム異常は、
// 独立した再試行予算を使います。
// 互いの予算や HTTP の再試行を消費しないようにします。
const INVALID_STREAM_RETRY_CONFIG = {
  transientMaxRetries: 4,
  protocolTagLeakMaxRetries: 2,
  initialDelayMs: 2000,
};

const STREAM_RETRY_CONFIG = {
  maxRetries: 2,
  initialDelayMs: 1000,
  /**
   * Budget for *continuation* recovery after a mid-stream cut that already
   * delivered output (issue #7832) — a socket-level failure, or a status-less
   * upstream failure the provider traced with its own request id. This is a
   * different mechanism from the `maxRetries` replay above and therefore has
   * its own budget: a replay re-sends the request from scratch and is only
   * legal before any chunk reached callers, while a continuation keeps the
   * delivered output and asks the model to resume from it. A single long
   * generation can be cut more than once by the same gateway idle timeout, so
   * this is sized like {@link MAX_OUTPUT_RECOVERY_ATTEMPTS} rather than like
   * the replay budget.
   *
   * 日本語
   * 出力をすでに配信したストリームが途中で切れた後、続きから復旧するための再試行予算です（#7832）。ソケットの失敗や、プロバイダーが独自のリクエスト ID で追跡するステータスのない障害が対象です。
   * 上の maxRetries は、まだ利用側にチャンクを配信していない場合に最初のリクエストを再送する方式です。継続では配信済みの内容を保持し、モデルに続きを求めるため、別の予算を使います。長い生成は同じゲートウェイの待機タイムアウトで複数回切れる場合があるため、再送の予算より MAX_OUTPUT_RECOVERY_ATTEMPTS に合わせた回数にしています。
   */
  maxContinuationRetries: 3,
  /**
   * Shared budget for replays and continuations after an inactivity timeout
   * that hit while a tool call's arguments were still open. Providers that
   * withhold arguments until they are complete go silent for exactly that
   * stretch, so the same request tends to stall the same way again; one retry
   * covers a transient cut without spending every budget on a repeat.
   *
   * 日本語
   * ツール呼び出しの引数がまだ完結していない間に無通信タイムアウトになった後の、再送と継続で共有する予算です。
   * 引数がすべて揃うまで送らないプロバイダーはその間に通信がなく、同じ要求が同じように止まりがちです。1回再試行すれば一時的な切断には対応でき、同じ問題の繰り返しに全予算を使わずに済みます。
   */
  maxToolArgumentStallRetries: 1,
};

function getToolArgumentStallRetryError(error: unknown) {
  // Classify the local timeout code so the diagnostic tool name cannot be
  // mistaken for a provider error.
  //
  // 日本語
  // ローカルで発生したタイムアウトのコードを分類します。
  // 診断用のツール名が、プロバイダーのエラーと誤認されないようにします。
  return error instanceof StreamInactivityTimeoutError &&
    error.openToolCallName !== undefined
    ? { code: error.code }
    : undefined;
}

/**
 * Pad added when sizing the output clamp from an estimate-derived prompt
 * count. This includes a fresh session (`lastPromptTokenCount === 0`) and
 * counts propagated through compression or resume before provider usage is
 * available. A history-derived count can miss the system prompt, tool
 * definitions, and skill content — estimatePromptTokens documents this as
 * "typically ~15-20K of under-estimate" — so pad conservatively until
 * provider usage arrives. Counts derived from an API baseline may already
 * preserve some non-visible overhead; double-counting it is accepted because
 * the error direction is safe and provider usage self-corrects it. An
 * under-counted prompt is the one way `prompt + max_tokens` can overflow the
 * window (issue #5950). Sized to the documented worst case; costs nothing on
 * large windows (the output ceiling binds long before the pad matters).
 *
 * 日本語
 * 推定した入力トークン数から出力の上限を計算するときに加える余裕です。新規セッションの lastPromptTokenCount === 0 や、プロバイダーから使用量が届く前に圧縮や再開から引き継いだ件数が対象です。
 * 履歴からの推定値はシステムプロンプト、ツール定義、スキルの内容が抜ける場合があります。estimatePromptTokens は通常15〜20Kほど少なく見積もるとしています。プロバイダーの使用量が届くまでは余裕を多めに取り、API を基準にした値に一部の見えない追加分がすでに含まれる場合も、安全側に倒して重複を許容します。プロバイダーの使用量が届けば補正されます。入力を少なく見積もると、prompt + max_tokens がウィンドウを超える場合があります（#5950）。文書化された最大の不足に合わせます。大きなウィンドウでは出力上限の方が先に制約になるので、この余裕は影響しません。
 */
const ESTIMATE_CLAMP_OVERHEAD_PAD = 20_000;

/**
 * Cap on how many routes' token counts are retained while their route is
 * not the one owning the chat's count slots (#9506). Route identities are
 * bounded by the session's model routes, so this only guards pathological
 * selector churn; eviction is FIFO.
 *
 * 日本語
 * チャットのカウントを現在所有していない経路の、トークン数を何件保持するかの上限です（#9506）。
 * 経路の識別子はセッションのモデル経路に限られるため、過度にモデル指定が切り替わる場合のために設けています。登録の古い順に追い出します。
 */
const MAX_RETAINED_ROUTE_COUNTS = 8;

/**
 * Max recovery attempts when the escalated response is also truncated.
 * Each attempt keeps the partial response in history and injects a recovery
 * message so the model can continue from where it left off.
 *
 * 日本語
 * 上限を引き上げた応答も打ち切られた場合の、復旧の最大試行回数です。
 * 各試行では途中までの応答を履歴に保持し、復旧メッセージを追加してモデルに続きを求めます。
 */
const MAX_OUTPUT_RECOVERY_ATTEMPTS = 3;

/**
 * The resume instruction shared by every recovery user-turn, whatever cut the
 * response short. Only the lead-in sentence naming the cause differs between
 * the paths below, so the instruction itself lives here: tuning it (say, to
 * curb recap behaviour) has to apply to both, and duplicating it invites one
 * path to be updated while the other silently keeps the old wording.
 *
 * 日本語
 * 応答を打ち切った原因にかかわらず、すべての復旧用のユーザーターンで共有する再開指示です。
 * 下の各経路で異なるのは、原因を伝える最初の文だけです。要約の繰り返しを抑えるなど指示を調整するときに両方へ反映できるよう、指示本文はここで定義します。
 */
const RECOVERY_RESUME_INSTRUCTION =
  'Resume directly — no apology, no recap of what you were doing. Pick up ' +
  'mid-thought if that is where the cut happened. Break remaining work into ' +
  'smaller pieces.';

/**
 * Recovery message injected as a user turn when the model's output is
 * truncated even after token escalation. Instructs the model to resume
 * without repeating itself and to break remaining work into smaller steps.
 *
 * 日本語
 * トークン上限を引き上げても出力が打ち切られた場合、ユーザーターンとして挿入する復旧メッセージです。
 * すでに出力した内容を繰り返さず、残りの作業を小さな段階に分けて続けるように指示します。
 */
const OUTPUT_RECOVERY_MESSAGE = `Output token limit hit. ${RECOVERY_RESUME_INSTRUCTION}`;

/**
 * Lead-in for the same recovery user-turn when the cause was a socket-level
 * cut mid-stream rather than the output token limit (issue #7832). Gateways
 * that cap SSE connection lifetime close long generations after a few
 * minutes; the response so far is already on the caller's screen, so the only
 * safe recovery is to resume from it. Deliberately shares
 * {@link RECOVERY_RESUME_INSTRUCTION} with {@link OUTPUT_RECOVERY_MESSAGE} —
 * the model does not need to know which limit it hit, only that it was cut
 * off and must not restart.
 *
 * 日本語
 * 出力トークン上限ではなくソケット切断でストリームが途中終了した場合の、同じ復旧ターンの冒頭文です（#7832）。
 * SSE 接続の有効時間を制限するゲートウェイは、長い生成を数分で閉じることがあります。途中までの応答がすでに画面に表示されているので、そこから再開します。OUTPUT_RECOVERY_MESSAGE と同じ RECOVERY_RESUME_INSTRUCTION を使います。モデルに必要なのは細かな理由ではなく、途中で切れたため最初からやり直さないことです。
 */
const TRANSPORT_CONTINUATION_MESSAGE = `The connection dropped mid-response. ${RECOVERY_RESUME_INSTRUCTION}`;

/**
 * Maximum length of the previous-response tail embedded inside the
 * `<previous_response_suffix>` block of the recovery user-turn. Chosen as a
 * pragmatic balance: large enough to give the model enough trailing context to
 * resume coherently (covers ~200–400 tokens of prose, or a multi-row Markdown
 * table), and small enough to keep the recovery prompt well under any
 * provider's input budget even when combined with the rest of history.
 *
 * 日本語
 * 復旧用のユーザーターンの <previous_response_suffix> に入れる、前の応答の末尾の長さの上限です。
 * 文章なら約200〜400トークン、または Markdown の表の複数行を入れられ、モデルが文脈を維持して再開できます。同時に、履歴の残りと合わせても各プロバイダーの入力予算を圧迫しない長さです。
 */
const OUTPUT_RECOVERY_TAIL_CHARS = 1200;

/**
 * Hard cap on the inner overlap/contained-prefix scan loops. Bounds both the
 * suffix-anchored overlap search in {@link getRecoveryContinuationSuffix} and
 * the contained-prefix scan in {@link findContainedRecoveryPrefixReplayLength}
 * so recovery dedup stays O(min(previous, continuation, 4000)) in iteration
 * count instead of unbounded against pathologically large continuations.
 *
 * 日本語
 * 重複や内部の接頭辞を調べる内側のループに適用する上限です。
 * getRecoveryContinuationSuffix の末尾に揃えた一致検索と、findContainedRecoveryPrefixReplayLength の内部に含まれる接頭辞の走査を制限します。復旧時の重複排除の繰り返し回数は O(min(previous, continuation, 4000)) で、非常に長い続きでも無制限に増えません。
 */
const RECOVERY_OVERLAP_MAX_SCAN_CHARS = 4000;

/**
 * Minimum byte-length before a plain-text overlap (between previous tail and
 * continuation prefix) is considered "significant" enough to dedup. Short
 * coincidental matches like `". "`, `"the "`, or `", and "` happen routinely
 * across unrelated turns; requiring ≥6 bytes makes accidental matches on
 * common short suffixes vanishingly unlikely while still catching meaningful
 * replayed phrases.
 *
 * 日本語
 * 前の末尾と続きの先頭のプレーンテキストの重複を、除去する価値があると判断するまでの最小バイト長です。
 * ". " や "the "、", and " など短い断片は、無関係なターン同士でもたまたま一致します。6バイト以上にすることで、ありふれた短い末尾の偶然の一致を抑えつつ、実際に再送された句は検出します。
 */
const RECOVERY_OVERLAP_MIN_BYTES = 6;

/**
 * Companion floor in *code points* for prose overlaps. The byte floor alone is
 * too permissive for CJK: a single Chinese character is 3 UTF-8 bytes, so
 * `RECOVERY_OVERLAP_MIN_BYTES = 6` would accept a coincidental 2-character
 * overlap like `"我们"` / `"但是"` that is extremely common across unrelated
 * Chinese turns. Requiring at least 4 code points in addition to the byte
 * floor makes CJK collisions need a 4-character coincidence (~10⁻⁵ when
 * each character is independent), without raising the bar for ASCII (4 ASCII
 * chars is only 4 bytes — still gated by the 6-byte floor, so ASCII effectively
 * needs ≥6 chars). Structural anchors (`#|`\n) are exempted because the
 * structural floor already governs them and structural collisions are far
 * rarer than prose.
 *
 * 日本語
 * 文章の重複に対する、コードポイント数の下限です。
 * 中国語の1文字は UTF-8 で3バイトなので、RECOVERY_OVERLAP_MIN_BYTES = 6 だけでは、無関係な中国語のターン同士でも頻繁に現れる「我们」や「但是」のような2文字の偶然の一致を受け入れます。4コードポイント以上も条件に加えると、CJK では4文字の偶然の一致が必要になります。各文字が独立と仮定すると、確率は約10⁻⁵です。ASCII は4文字で4バイトなので、引き続き6バイト以上、つまり実質6文字以上の条件になります。
 * #、|、バッククォート、改行などの構造を示す記号は対象外です。構造用の下限を適用し、通常の文章より偶然の一致が少ないためです。
 */
const RECOVERY_OVERLAP_MIN_CHARS = 4;

/**
 * Lower floor for overlaps that contain Markdown structural characters
 * (`#`, `|`, backtick, newline). Structural anchors are far less likely to
 * collide coincidentally than prose — a 4-byte overlap like `"| a "` or
 * `"## "` is almost certainly a replayed block-level marker, so we accept a
 * smaller match to catch table/heading replays that the 6-byte prose floor
 * would otherwise miss.
 *
 * 日本語
 * #、|、バッククォート、改行など Markdown の構造を示す文字を含む重複に適用する、小さい下限です。
 * 構造を示す記号は普通の文章より偶然の一致が少なく、"| a " や "## " のような4バイトの重複は、ブロックの記号が再送された可能性が高いです。文章用の6バイトでは見落とす表や見出しの再送を検出するため、短い一致も許容します。
 */
const RECOVERY_STRUCTURAL_OVERLAP_MIN_BYTES = 4;
// Plain-prose substring matches outside the suffix-anchored path are very
// prone to false positives on common opener phrases ("In summary, …", "Here is
// the …"). The contained-prefix replay path is reserved for replayed Markdown
// blocks (tables, headings, fenced code), so we require both a structural
// anchor at the start of the prefix and a substantially larger byte floor than
// the suffix path uses. This intentionally errs on the side of leaving rare
// duplicates in history rather than silently dropping legitimate continuation.
//
// 日本語
// 末尾に揃えた検索以外では、普通の文章の部分一致は誤検出しやすくなります。
// たとえば "In summary, …" や "Here is the …" のような、
// よくある書き出しです。内部に含まれる接頭辞を探す処理は、
// 表、見出し、コードフェンスなど、再送された Markdown のブロックだけを対象とします。
// 接頭辞の先頭に構造を示す記号があり、
// 末尾の検索よりも長い最小バイト数を満たす必要があります。
// まれな重複を残す方を選び、正当な続きが通知なく失われないようにしています。
const RECOVERY_CONTAINED_PREFIX_MIN_BYTES = 12;
// Limit the substring search to the immediate truncation tail so a coincidental
// match thousands of characters earlier in the previous turn cannot win.
//
// 日本語
// 部分一致を探す範囲を、打ち切り直前の末尾に限ります。
// 以前のターンの数千文字も前にある、偶然一致した文字列を選ばないためです。
const RECOVERY_CONTAINED_TAIL_LOOKBACK_CHARS = 400;

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function isSignificantRecoveryOverlap(overlap: string): boolean {
  const overlapBytes = byteLength(overlap);
  // This is intentionally a loose "contains any of these chars" check rather
  // than a strict Markdown-block-anchor parse: an overlap that picks up `#`,
  // `` ` ``, `|`, or `\n` is *probably* a replayed structural marker, and
  // the 4-byte structural floor only differs from the 6-byte prose floor by
  // a 2-byte window. The worst realistic over-classification (4–5 byte prose
  // fragments like `"C#dev"` or `"a|b|c"` slipping through the structural
  // path instead of the prose path) still requires that fragment to be
  // identical at the truncation boundary on both sides, which is far rarer
  // than the structural-replay scenarios this lower floor exists to catch.
  //
  // 日本語
  // 厳密な Markdown ブロックの解析は行わず、該当する文字のどれかを含むかだけを確認します。
  // 重複部分に #、
  // バッククォート、|、改行のいずれかがあれば、構造を示す記号の再送と見なせる可能性が高いためです。
  // 構造用の4バイトと、文章用の6バイトの下限の差は、
  // 2バイトだけです。誤分類の現実的な例として、4〜5バイトの
  // "C#dev" や "a|b|c" が文章ではなく構造の経路を通っても、
  // その断片が打ち切りの境界の両側で同じである必要があります。
  // そのような偶然の一致は、
  // この短い下限で検出したい構造の再送よりずっとまれです。
  const hasMarkdownStructure = /[#|`\n]/.test(overlap);
  if (
    hasMarkdownStructure &&
    overlapBytes >= RECOVERY_STRUCTURAL_OVERLAP_MIN_BYTES
  ) {
    return true;
  }
  // Prose overlaps must clear *both* the byte floor (covers ASCII) and the
  // code-point floor (covers CJK). Counting code points via the spread
  // iterator handles surrogate pairs correctly so emoji do not double-count.
  //
  // 日本語
  // 文章の重複は、ASCII を対象にしたバイト数の下限と、
  // CJK を対象にしたコードポイント数の下限の両方を満たす必要があります。
  // スプレッドのイテレーターはサロゲートペアを正しく扱い、絵文字を二重に数えません。
  const overlapChars = [...overlap].length;
  return (
    overlapBytes >= RECOVERY_OVERLAP_MIN_BYTES &&
    overlapChars >= RECOVERY_OVERLAP_MIN_CHARS
  );
}

/**
 * Returns true if `text` opens with a Markdown block-level structural marker
 * (table row, fenced code, ATX heading, blockquote, list item). Leading
 * whitespace/newline chars are skipped because providers often prepend them
 * when restarting a block — some completion APIs re-emit the suffix with
 * leading spaces or tabs, not just newlines. The marker must appear at the
 * start of a line and be followed by the syntactic gap the spec requires
 * (e.g. `# ` not `#abc`), so incidental `#` or `|` characters in prose do
 * not count.
 *
 * The table-row alternation requires either ≥3 pipes (GFM tables need at
 * least 2 cells, i.e. 3 separator pipes) *or* a separator row (`|---|`,
 * `|:---:|`, etc.). A bare `|expression|` in technical prose has only 2
 * pipes and no separator syntax, so it is intentionally rejected — that
 * pattern is not a valid GFM table row anyway.
 *
 * 日本語
 * text が表の行、コードフェンス、ATX 見出し、引用、リスト項目など Markdown のブロック構造を示す記号から始まる場合に true を返します。
 * プロバイダーは再開したブロックの前に改行や空白、タブを加える場合があるため、先頭の空白は読み飛ばします。記号は行頭にあり、# の後に空白があるように、構文上必要な区切りが続くことが条件です。文章内で偶然現れる # や | は対象外です。
 * 表の行には3本以上の | が必要です。GFM の表は最低2セルで、その区切りが3本あるためです。|---| や |:---:| などの区切り行は別に認識します。技術文書に出てくる |expression| は | が2本だけで区切り行でもないため、GFM の表の行として認めません。
 */
function startsWithMarkdownStructuralAnchor(text: string): boolean {
  const trimmed = text.replace(/^\s+/, '');
  return /^(\|[^\n]*\|[^\n]*\||\|[\s\-:]+\||#{1,6} |```|>\s|[-*+] |\d+\. )/.test(
    trimmed,
  );
}

function findContainedRecoveryPrefixReplayLength(
  previousText: string,
  continuationText: string,
): number {
  // Only consider replaying the *immediate* tail of the previous response.
  // Earlier matches would let a coincidental substring far above the
  // truncation point silently delete legitimate continuation text.
  //
  // 日本語
  // 前の応答のうち、打ち切り直前の末尾だけを再送の候補にします。
  // それより前も照合すると、打ち切り箇所から離れた偶然の一致で、
  // 正当な続きのテキストが通知なく削除される場合があります。
  const previousTail =
    previousText.length > RECOVERY_CONTAINED_TAIL_LOOKBACK_CHARS
      ? previousText.slice(-RECOVERY_CONTAINED_TAIL_LOOKBACK_CHARS)
      : previousText;

  // The contained-prefix path is intended *only* for replayed Markdown blocks
  // (tables, headings, fenced code) that providers re-emit when resuming after
  // MAX_TOKENS. Prose replays — even ones that briefly coincide with the
  // previous tail — are out of scope: dropping them would silently lose user-
  // visible content. Require a structural anchor at the very start of the
  // continuation before considering any contained-prefix match at all.
  //
  // 日本語
  // 内部に含まれる接頭辞を探す経路は、
  // MAX_TOKENS の後で再開するときにプロバイダーが再送する
  // Markdown の表、見出し、コードフェンスなどのブロックだけを対象にします。
  // 文章は前の末尾と短く一致しても取り除くと、ユーザーに表示すべき内容が失われます。
  // 続きの最初に構造を示す記号があることを確認してから、
  // 内部に含まれる接頭辞を探します。
  if (!startsWithMarkdownStructuralAnchor(continuationText)) {
    return 0;
  }

  // The anchor check above tolerates leading whitespace because some providers
  // re-emit the replayed block with extra leading spaces/tabs. The actual
  // substring match must use the *trimmed* continuation, otherwise a
  // continuation like `"  ### Heading"` would never match a previous tail
  // containing `"### Heading"` (no leading whitespace). Track the offset so
  // the returned length consumes the leading whitespace too — keeping the
  // caller's `continuationText.slice(replayedLength)` invariant intact.
  //
  // 日本語
  // 上の構造判定は先頭の空白を許容します。
  // プロバイダーが再送するブロックの前に空白やタブを加える場合があるためです。
  // 実際の部分一致では、続きの先頭の空白を取り除いてから比較します。
  // そうしないと "  ### Heading" は
  // 前の末尾にある先頭の空白なしの "### Heading" に一致しません。
  // 空白の長さを保持し、返す重複長には先頭の空白も含めます。
  // 呼び出し側の continuationText.slice(replayedLength) が正しい位置から始まります。
  const leadingMatch = continuationText.match(/^\s+/);
  const leadingWhitespaceLength = leadingMatch?.[0].length ?? 0;
  const trimmedContinuation = continuationText.slice(leadingWhitespaceLength);

  const maxPrefix = Math.min(
    previousTail.length,
    trimmedContinuation.length,
    RECOVERY_OVERLAP_MAX_SCAN_CHARS,
  );

  for (let length = maxPrefix; length > 0; length -= 1) {
    const prefix = trimmedContinuation.slice(0, length);
    if (
      byteLength(prefix) >= RECOVERY_CONTAINED_PREFIX_MIN_BYTES &&
      previousTailContainsAtLineBoundary(previousTail, prefix)
    ) {
      return leadingWhitespaceLength + length;
    }
  }

  return 0;
}

/**
 * Symmetric line-boundary check for the contained-prefix scan: returns true
 * iff `prefix` occurs in `previousTail` starting at index 0 or immediately
 * after a newline. The structural-anchor check on the continuation side only
 * enforces that the *continuation* starts at a Markdown block boundary;
 * without this guard, a plain substring match could land mid-paragraph in
 * `previousTail` (e.g. inside a code block that contains the literal string
 * `"### Heading\nfoo"`) and silently strip legitimate continuation text. All
 * occurrences are checked so a benign mid-paragraph hit doesn't shadow a real
 * line-anchored replay later in the tail.
 *
 * 日本語
 * 内部に含まれる接頭辞の検索で、前後両方の行境界を揃えるための判定です。
 * prefix が previousTail の先頭か改行の直後に現れる場合だけ true を返します。続き側の構造判定は、続きが Markdown ブロックの境界で始まることだけを確認します。この判定がなければ、previousTail の段落の途中、たとえば "### Heading\nfoo" を例示するコードブロック内で偶然一致し、正当な続きを除去する場合があります。すべての出現箇所を確認し、段落途中の一致で行頭の本当の再送を見落とさないようにします。
 */
function previousTailContainsAtLineBoundary(
  previousTail: string,
  prefix: string,
): boolean {
  let searchFrom = 0;
  while (searchFrom <= previousTail.length) {
    const matchIndex = previousTail.indexOf(prefix, searchFrom);
    if (matchIndex === -1) {
      return false;
    }
    if (matchIndex === 0 || previousTail.charAt(matchIndex - 1) === '\n') {
      return true;
    }
    searchFrom = matchIndex + 1;
  }
  return false;
}

/**
 * Compute the portion of `continuationText` that should be appended to
 * `previousText` after a MAX_TOKENS recovery, stripping any overlap that the
 * provider replayed at the boundary.
 *
 * The empty-input guard (`previousText.length === 0 ||
 * continuationText.length === 0`) is *defensive only*. The sole production
 * caller is {@link appendRecoveryContinuationParts}, which already short-
 * circuits when either side has no plain-text part — neither branch of the
 * guard can fire from production code. It exists so that anyone reusing this
 * helper directly (e.g. a future unit test, a refactor that bypasses the
 * caller's filter) cannot crash or read out of bounds. We deliberately leave
 * the guard in place rather than rely on the caller's invariant alone.
 *
 * 日本語
 * MAX_TOKENS から復旧した後、continuationText のうち previousText に追加する部分を計算します。プロバイダーが境界で再送した重複は取り除きます。
 * previousText.length === 0 または continuationText.length === 0 の判定は防御的な確認です。実装の唯一の呼び出し元 appendRecoveryContinuationParts は、どちらかにプレーンテキストの part がなければ先に戻るので、その経路では空文字列を渡しません。今後テストから直接使ったり、リファクタリングで呼び出し側の判定を通らなくなったりしても、例外や範囲外の参照が起きないよう、この確認を残します。
 */
function getRecoveryContinuationSuffix(
  previousText: string,
  continuationText: string,
): string {
  if (previousText.length === 0 || continuationText.length === 0) {
    return continuationText;
  }

  if (
    previousText.endsWith(continuationText) &&
    isSignificantRecoveryOverlap(continuationText)
  ) {
    return '';
  }

  const maxOverlap = Math.min(
    previousText.length,
    continuationText.length,
    RECOVERY_OVERLAP_MAX_SCAN_CHARS,
  );

  // Worst-case complexity here is O(n²): up to RECOVERY_OVERLAP_MAX_SCAN_CHARS
  // iterations, each calling `previousText.endsWith(overlap)` plus
  // `byteLength(overlap)` (both O(m)). At the current 4000-char scan cap that
  // is ~16M char-ops per recovery event, which is fine because recovery is
  // rare and the cap is small. If the cap ever grows materially, this can be
  // rewritten with a precomputed Z-array / failure function on
  // `continuationText` to scan once instead of repeatedly slicing/comparing.
  //
  // 日本語
  // 最悪計算量は O(n²) です。最大 RECOVERY_OVERLAP_MAX_SCAN_CHARS 回繰り返し、
  // 各回で previousText.endsWith(overlap) と
  // byteLength(overlap) を呼びます。どちらも O(m) です。
  // 現在の上限4000文字では復旧イベントあたり約1600万文字分の処理ですが、
  // 復旧はまれで上限も小さいため許容しています。
  // 上限が大きく増える場合は、Z 配列や失敗関数を continuationText に対して事前計算し、
  // 切り出しと比較を繰り返さず、1回で走査できます。
  for (let length = maxOverlap; length > 0; length -= 1) {
    const overlap = continuationText.slice(0, length);
    if (
      isSignificantRecoveryOverlap(overlap) &&
      previousText.endsWith(overlap)
    ) {
      return continuationText.slice(length);
    }
  }

  // Providers/models frequently resume a MAX_TOKENS recovery from an anchor
  // that appears near the tail of the previous response, rather than from the
  // exact last byte. Drop that replayed leading prefix before coalescing the
  // recovery model turn into durable history; otherwise later turns inherit
  // duplicated Markdown tables/prose even if the live UI suppresses them.
  //
  // 日本語
  // プロバイダーやモデルは MAX_TOKENS からの復旧時、
  // 最後のバイトの直後よりも、前の応答の末尾近くの目印から再開することがよくあります。
  // 復旧したモデルターンを永続的な履歴に統合する前に、
  // 先頭で再送された重複部分を除きます。
  // UI が表示時に除去しても、履歴では Markdown の表や文章が重複し、後続ターンに引き継がれるためです。
  const containedPrefixLength = findContainedRecoveryPrefixReplayLength(
    previousText,
    continuationText,
  );
  if (containedPrefixLength > 0) {
    const replayedPrefix = continuationText.slice(0, containedPrefixLength);
    let suffix = continuationText.slice(containedPrefixLength);
    if (
      suffix.length > 0 &&
      replayedPrefix.endsWith('\n') &&
      !previousText.endsWith('\n') &&
      !suffix.startsWith('\n')
    ) {
      suffix = `\n${suffix}`;
    }
    return suffix;
  }

  return continuationText;
}

/**
 * Join already-delivered text to the continuation that resumes it, dropping
 * any tail the model replayed.
 *
 * The single definition of "merged turn text" for the transport-continuation
 * path. Both the durable JSONL record and in-memory history are built from one
 * call to this (see `processStreamResponse`), so the two storage layers cannot
 * drift apart if the dedup rule ever changes — the same reason the
 * `willPersistToHistory` gate is a shared binding rather than two copies of
 * one expression.
 *
 * 日本語
 * 配信済みのテキストと、そこから再開した続きを結合し、モデルが再送した末尾を除きます。
 * 通信の継続経路で、ターンのテキストを統合する共通の処理です。永続的な JSONL の記録とメモリー内の履歴は、この関数の1回の呼び出しから作ります。processStreamResponse を参照してください。重複除去の規則が変わっても2つの保存先で食い違いません。willPersistToHistory で同じ式を2回書かず、同じ値を参照するのと同じ理由です。
 */
function mergeDeliveredPrefix(
  deliveredText: string,
  continuationText: string,
): string {
  return (
    deliveredText +
    getRecoveryContinuationSuffix(deliveredText, continuationText)
  );
}

function mergeDeliveredParts(prefix: Part[], remainder: Part[]): Part[] {
  if (prefix.length === 0) return remainder;
  if ([...prefix, ...remainder].some((part) => getResponsesMessage(part))) {
    return appendRecoveryContinuationParts(prefix, remainder);
  }
  const parts = [...remainder];
  const textIndex = parts.findIndex(isPlainTextPart);
  const text = getPlainTextFromParts(prefix);
  if (textIndex < 0) {
    // Keep the prefix after completed thoughts and before tool calls, without
    // burying a dangling unsigned thought that the trailing-only check needs.
    //
    // 日本語
    // 完了した思考の後、ツール呼び出しの前に接頭辞を保持します。
    // 末尾だけを調べる判定が参照する、未完了で署名のない思考を隠さないようにします。
    dropDanglingUnsignedTrailingThought(parts, true);
    const insertAt = parts.findIndex((part) => !part.thought);
    parts.splice(insertAt < 0 ? parts.length : insertAt, 0, { text });
  } else {
    parts[textIndex] = {
      ...parts[textIndex],
      text: mergeDeliveredPrefix(text, parts[textIndex]!.text!),
    };
  }
  return parts;
}

function isPlainTextPart(part: Part | undefined): part is Part & {
  text: string;
} {
  // Delegate to the shared predicate used by normal history consolidation
  // (see `isValidNonThoughtTextPart` below) so the recovery-merge path and
  // the consolidated-history path agree on what counts as "plain text".
  // Keeping the type predicate here gives callers `part.text: string`
  // narrowing; the underlying checks (thought, thoughtSignature, function*,
  // inlineData, fileData) live in one place.
  //
  // 日本語
  // 通常の履歴統合で使う共通の判定に委ねます。
  // 下の isValidNonThoughtTextPart を参照してください。
  // 復旧時の統合と履歴の統合で、どの part がプレーンテキストかを揃えます。
  // この型ガードにより、呼び出し側で part.text: string まで絞り込めます。
  // thought、thoughtSignature、function*、inlineData、fileData の条件は
  // 1か所で管理します。
  return part !== undefined && isValidNonThoughtTextPart(part);
}

function getPlainTextFromParts(parts: Part[] | undefined): string {
  return (parts ?? [])
    .filter(isPlainTextPart)
    .map((part) => part.text)
    .join('');
}

/**
 * Sanitize the previous-response tail before embedding it inside the
 * `<previous_response_suffix>...</previous_response_suffix>` block.
 *
 * If the model's own truncated output happened to contain the literal
 * closing delimiter (e.g. while generating XML/HTML examples), the
 * recovery prompt's structure would break — the model would see a
 * prematurely closed tag and misinterpret the suffix boundary. We
 * neutralize any literal opening/closing delimiter occurrences by
 * inserting a zero-width space between the angle bracket and the rest
 * of the tag. The text remains visually identical to the model and
 * preserves the recovery instruction's intent, but no longer collides
 * with our delimiter scan.
 *
 * 日本語
 * 前の応答の末尾を <previous_response_suffix> のブロックに入れる前に整形します。
 * XML や HTML の例を生成した場合など、途中までの出力に区切りタグが文字どおり含まれていても、埋め込むテキストとして扱います。復旧プロンプトの区切りと混同されない形に変換し、復旧の指示の意味は保ちます。
 */
function sanitizeRecoverySuffixTail(tail: string): string {
  if (
    !tail.includes('</previous_response_suffix>') &&
    !tail.includes('<previous_response_suffix>')
  ) {
    return tail;
  }
  return tail
    .replace(/<\/previous_response_suffix>/g, '<​/previous_response_suffix>')
    .replace(/<previous_response_suffix>/g, '<​previous_response_suffix>');
}

/**
 * Build a recovery user-turn from the text the model already produced.
 *
 * Shared by both continuation paths: output-token truncation (which reads the
 * partial turn back out of history) and mid-stream transport cuts (which
 * cannot, because a text-only partial is deliberately never persisted — see
 * `processStreamResponse`). `lead` states the cause; everything after it is
 * identical so the two paths cannot drift in how they fence the suffix.
 *
 * 日本語
 * モデルがすでに生成したテキストから、復旧用のユーザーターンを組み立てます。
 * 出力トークン上限による打ち切りでは、履歴から途中のターンを読み戻します。通信がストリーミング途中で切れた場合は、テキストだけの途中経過を意図的に永続化しないため、履歴からは読み戻せません。processStreamResponse を参照してください。この2つの継続経路で処理を共有します。lead が原因を伝え、その後のテキストを囲む方法は同じです。
 */
function buildRecoveryMessageFromText(lead: string, previousText: string) {
  if (previousText.trim().length === 0) {
    return lead;
  }

  const rawTail =
    previousText.length > OUTPUT_RECOVERY_TAIL_CHARS
      ? previousText.slice(-OUTPUT_RECOVERY_TAIL_CHARS)
      : previousText;
  const tail = sanitizeRecoverySuffixTail(rawTail);

  return (
    `${lead}\n\n` +
    'The previous assistant response ended with this exact suffix. ' +
    'Do not repeat any line, table row, code line, or prose that already ' +
    'appears in it; output only text that comes after this suffix:\n\n' +
    '<previous_response_suffix>\n' +
    tail +
    '\n</previous_response_suffix>'
  );
}

function buildOutputRecoveryMessage(previousModelTurn: Content | undefined) {
  return buildRecoveryMessageFromText(
    OUTPUT_RECOVERY_MESSAGE,
    previousModelTurn?.role === 'model'
      ? getPlainTextFromParts(previousModelTurn.parts)
      : '',
  );
}

/**
 * Coalesce a recovery continuation turn into the preceding (truncated) model
 * turn, dropping any replayed overlap.
 *
 * Coupling with `processStreamResponse`. This function assumes the parts
 * arrays it receives were produced by {@link LlmChat.processStreamResponse}
 * — i.e. all plain-text streaming chunks from a given turn have been
 * consolidated in place into a single text part via `lastPart.text +=
 * part.text`. The dedup logic only inspects the *last* plain-text part of
 * `previousParts` and the *first* plain-text part of `continuationParts`, so
 * if a future refactor of `processStreamResponse` ever emits multiple adjacent
 * unconsolidated text parts per turn, this function would compare the
 * continuation against only the trailing fragment and miss real overlaps with
 * earlier fragments. Both functions live in this file precisely so the
 * coupling is reviewable in a single window.
 *
 * Return-value shape. The returned array preserves whatever ordering
 * `processStreamResponse` produced: zero or more thought episodes (each its
 * own `Part`) freely interleaved with functionCall/text parts in original
 * stream order -- not just a single leading thought ahead of everything
 * else. {@link LlmChat.coalesceRecoveryPairs} relies on this by feeding
 * the merged result back as `previousParts` on the next recovery iteration;
 * the mechanics below scan for the plain-text anchor rather than assuming a
 * fixed shape, so they tolerate any number and arrangement of non-text
 * parts (thought episodes, tool calls, or both) ahead of that anchor.
 *
 * 日本語
 * 復旧で続行したターンを直前の打ち切られたモデルターンに統合し、再送の重複を取り除きます。
 * この関数が受け取る parts の配列は、LlmChat.processStreamResponse が作ったものです。同じターン内の連続したプレーンテキストのチャンクは lastPart.text += part.text で1つのテキスト part にまとめられています。重複判定は previousParts の最後と continuationParts の最初のプレーンテキスト part だけを調べます。processStreamResponse の将来の変更で連続するテキストを分割したまま出力すると、末尾の断片としか比較せず、手前の断片との重複を見落とします。同じファイルに置くことで、この依存関係を一緒に確認できます。
 * 結果の配列は processStreamResponse が作ったストリーム順を維持します。思考の区間は0件以上あり、それぞれの Part が functionCall やテキストと交互に並びます。LlmChat.coalesceRecoveryPairs は、統合した結果を次の復旧で previousParts として使用します。下の処理は固定の配列形状を前提にせず、プレーンテキストの位置を探すので、その前にある思考やツール呼び出しの個数・並び順に関係なく動作します。
 */
function appendRecoveryContinuationParts(
  previousParts: Part[] | undefined,
  continuationParts: Part[] | undefined,
): Part[] {
  const mergedParts = [...(previousParts ?? [])];
  const nextParts = [...(continuationParts ?? [])];

  // `processStreamResponse` can place one or more thought episodes (and/or
  // tool calls) ahead of a turn's plain-text continuation, so for thinking
  // models the first element of `nextParts` is not reliably the recovery
  // turn's plain-text continuation. Similarly the previous truncated turn
  // may end with a non-text part. Scan both sides for the dedup-relevant
  // plain-text anchor instead of locking onto the boundary indices,
  // otherwise thinking models leak duplicated text into durable history
  // because the dedup block gets skipped wholesale.
  //
  // 日本語
  // processStreamResponse は、プレーンテキストの続きより前に
  // 1つ以上の思考区間やツール呼び出しを置く場合があります。
  // 思考するモデルでは nextParts の最初の項目が
  // 復旧ターンのプレーンテキストとは限りません。
  // 打ち切られた前のターンの末尾もテキストとは限りません。
  // 境界のインデックスを固定せず、重複判定に必要なプレーンテキストを両側で探します。
  // 固定すると、思考するモデルでは重複判定が行われず、
  // 永続的な履歴に重複したテキストが残ります。
  const previousTextIndex = findLastPlainTextPartIndex(mergedParts);
  const continuationTextIndex = nextParts.findIndex(isPlainTextPart);

  if (previousTextIndex >= 0 && continuationTextIndex >= 0) {
    const previousTextPart = mergedParts[previousTextIndex] as Part & {
      text: string;
    };
    const continuationTextPart = nextParts[continuationTextIndex] as Part & {
      text: string;
    };
    // Distinct Responses messages carry their own meaning, even when their
    // text overlaps (for example commentary repeated as the final answer).
    //
    // 日本語
    // Responses の異なるメッセージは、テキストが重複してもそれぞれ意味があります。
    // たとえば途中の説明を最終回答で繰り返す場合です。
    if (!sameResponsesMessage(previousTextPart, continuationTextPart)) {
      return [...mergedParts, ...nextParts];
    }
    const suffix = getRecoveryContinuationSuffix(
      previousTextPart.text,
      continuationTextPart.text,
    );
    if (suffix.length > 0) {
      // Allocate a fresh part rather than mutating in place: `mergedParts`
      // shares element references with the caller's history slot, and any
      // downstream caller that cached a `part` reference would observe the
      // mutation. Cheap allocation; eliminates a fragile invariant.
      //
      // 日本語
      // その場で書き換えず、新しい part を作ります。
      // mergedParts は呼び出し側の履歴と要素の参照を共有します。
      // 下流の処理が part の参照を保存していると、
      // 意図しない変更が見えてしまいます。低いコストでこの前提への依存をなくします。
      mergedParts[previousTextIndex] = {
        ...previousTextPart,
        text: previousTextPart.text + suffix,
      };
    }
    // Drop the matched continuation text part: a non-empty suffix has already
    // been appended above, and an empty suffix means the part was a pure
    // replay of the previous tail and should be discarded so it does not
    // duplicate into history. Hoist any non-text parts that preceded the
    // matched text on the continuation side (typically the recovery turn's
    // thought) so they land *before* the merged text part — thinking-model
    // providers (Gemini 2.5+, Anthropic, OpenAI o-series) validate
    // thought-signature provenance and expect a thought to precede the
    // content it generated. Trailing non-text parts (tool calls etc.) keep
    // their position via the final `[...mergedParts, ...nextParts]` concat.
    //
    // 日本語
    // 一致した続きのテキスト part は取り除きます。空でない末尾はすでに結合しています。
    // 末尾が空の場合、part は前の応答の末尾を再送しただけです。
    // 履歴に重複して追加しないよう取り除きます。
    // 続き側で一致したテキストより先にある非テキストの parts は、先頭側へ移します。
    // 多くの場合は復旧ターンの思考です。
    // 結合したテキスト part より前に置きます。Gemini 2.5 以降、Anthropic、OpenAI の o 系列など、
    // 思考を扱うプロバイダーは思考の署名の由来を検証し、
    // 思考が、それによって生成した内容に先立っていることを期待します。
    // ツール呼び出しなど、末尾にある非テキストの parts は、
    // 最後の [...mergedParts, ...nextParts] による結合で位置を維持します。
    const leadingNonTextParts = nextParts.splice(0, continuationTextIndex);
    nextParts.shift();
    if (leadingNonTextParts.length > 0) {
      mergedParts.splice(previousTextIndex, 0, ...leadingNonTextParts);
    }
  }

  return [...mergedParts, ...nextParts];
}

/**
 * Drop the TRAILING thought part from `parts` if it's unsigned (has real
 * text but no `thoughtSignature`) and `hasToolCall` is true. An unsigned
 * trailing episode is a dangling reasoning episode that never received
 * its terminating signature-only chunk (stream cut off mid-episode) --
 * pairing it with a `tool_use` in the same turn permanently wedges the
 * session once the tool result comes back:
 * `dropUnsignedThinkingFromAssistantMessages` throws on every subsequent
 * request on proxy-hosted adaptive Claude, or native Anthropic rejects
 * the request outright.
 *
 * Deliberately TRAILING-ONLY, not a whole-array scan: an unsigned thought
 * part earlier in the array (e.g. immediately preceding a `functionCall`
 * in an otherwise complete, untruncated turn) is not a corruption
 * signal -- it's DeepSeek's and other non-Anthropic providers' normal,
 * complete wire shape (DeepSeek doesn't validate thinking signatures the
 * way Anthropic does; `injectThinkingOnToolUseTurns` even synthesizes an
 * empty-signature placeholder when none exists). A stream's own
 * truncation can only ever leave the DANGLING episode as the trailing
 * element -- any part that follows it in the same stream would have
 * already flushed it via `flushThoughtEpisode()` -- so "trailing" is the
 * only signal available at this layer, where no provider-specific context
 * exists.
 *
 * Two accepted false-result directions, neither safely fixable here:
 *
 *  - FALSE NEGATIVE: a wire-protocol violation that drops a NON-trailing
 *    episode's signature without truncating the connection is not caught.
 *    See the "Known limitation" note above the episode consolidation loop.
 *  - FALSE POSITIVE: a non-signing provider (DeepSeek) whose stream is
 *    truncated mid-reasoning after a tool call also ends in an unsigned
 *    trailing thought, and its legitimate reasoning text is dropped from
 *    both history and the JSONL record. Trailing-only scope does NOT
 *    distinguish that from a truncated signing-provider episode; the shape
 *    is genuinely identical. Gating the pop on "this turn contains at least
 *    one signature" was evaluated and rejected: it is wrong at the
 *    recovery-coalescing call site below, where a truncated turn legitimately
 *    has no signature anywhere yet. Losing a trailing reasoning fragment for
 *    a provider that never validates signatures is the cheaper failure than
 *    permanently wedging a session that does.
 *
 * Applied at FOUR call sites: at the end of a single stream's
 * consolidation; inside the XML tool-call recovery branch, immediately
 * before the recovered `functionCall` parts are appended (the per-stream
 * call has already early-returned there, because recovery's own gate
 * requires `hasToolCall === false`, and once the calls are appended the
 * episode is no longer trailing) -- gated there on whether the episode was
 * ALREADY trailing before that branch's own text-removal loop runs, since
 * splicing out non-thought text parts would otherwise manufacture a
 * trailing position for an episode that was never trailing in the actual
 * stream; on the truncated turn's OWN parts (with `hasToolCall`
 * reinterpreted as "the recovery continuation is about to introduce a
 * functionCall") immediately before `coalesceRecoveryPairs` merges it with
 * a recovery continuation; and immediately before a transport-continuation
 * prefix is inserted into a parts array holding only thought parts --
 * inserting first would bury the episode mid-array (past the "trailing"
 * position) before the coalescing-site check ever runs. The
 * `coalesceRecoveryPairs` call site exists because the per-stream trailing
 * check can't see a functionCall that hasn't arrived yet: the MAX_TOKENS
 * recovery loop only proceeds when the truncated turn has NO functionCall
 * of its own, so the first call site's `hasToolCall` is false and it never
 * fires -- exactly the precondition under which the merge is about to
 * attach one from a different attempt.
 *
 * Scope limit: the coalescing call site mutates in-memory history only.
 * `recordAssistantTurn` has already written the truncated turn to the
 * session JSONL by then, so `--resume` rehydrates the dangling episode and
 * can re-create the wedge this function prevents in-session. That is
 * inherited drift in the recovery-coalescing mechanism as a whole (the
 * dropped recovery pair is likewise already on disk), not something this
 * check introduces, and closing it belongs at the persistence layer.
 *
 * 日本語
 * hasToolCall が true で、parts の末尾に実際のテキストを持つものの thoughtSignature のない思考がある場合、その part を取り除きます。ストリームが途中で切れて署名だけの終了チャンクを受け取れなかった未完了の思考です。同じターンの tool_use と一緒にすると、ツール結果が戻った後、署名の検証で後続の要求が通らなくなります。
 * 調べるのは末尾だけです。配列の途中、たとえば正常に完了したターンの functionCall の直前にある署名なしの思考には、DeepSeek など Anthropic 以外の正常な出力も含まれます。DeepSeek では署名の検証が異なり、injectThinkingOnToolUseTurns は必要に応じて空の署名を補います。ストリーム自体が途中で切れて未完了の思考が残るなら、その後に part はありません。後続の part があれば flushThoughtEpisode() がすでに実行されています。プロバイダー固有の情報を持たないこの層では、末尾にあることを判定の根拠にします。
 * 2方向の誤判定を許容しています。途中の思考の署名だけが失われ、ストリームが続いた場合は検出できません。上の区間の統合に関する既知の制限を参照してください。また、署名しないプロバイダーでツール呼び出し後の思考が途中で切れた場合は、正当な思考のテキストが履歴と JSONL の両方から除かれます。この層では署名するプロバイダーの打ち切りと同じ形です。ターンに署名が一つでもあることを条件にすると、下の復旧の結合で、まだ署名のない正当な打ち切りターンを扱えません。署名を検証しないプロバイダーで末尾の一部を失うことより、署名を検証するセッションが以降も動作できることを優先します。
 * 適用箇所は4つです。1つ目は個々のストリームの統合の最後です。2つ目は XML のツール呼び出しの補修で、復旧した functionCall を追加する直前です。XML の復旧は hasToolCall === false の場合に実行するので、ストリーム側の1つ目の確認は先に戻っています。XML の処理がプレーンテキストを取り除いた結果を誤判定しないよう、取り除く前から末尾にあった区間だけに適用します。3つ目は coalesceRecoveryPairs が打ち切りターンと復旧の続きを結合する直前です。ここでは復旧の続きが functionCall を追加する場合を hasToolCall として扱います。MAX_TOKENS の復旧は元の打ち切りターンに functionCall がない場合にだけ進むので、最初の確認は後から付く呼び出しを検知できません。4つ目は思考だけの parts に通信復旧の接頭辞を挿入する直前です。最初に挿入すると、結合時の確認の前にその思考が配列の途中へ移ります。
 * 結合時の処理はメモリー内の履歴だけを変更します。その時点で recordAssistantTurn はすでに打ち切りターンをセッションの JSONL へ書き込んでいるため、--resume で未完了の思考が復元され、同じ問題が起きる場合があります。取り除く復旧の組もすでにディスクに書き込まれています。この差は従来から復旧の結合にあり、永続化の層で対処する必要があります。
 */
function dropDanglingUnsignedTrailingThought(
  parts: Part[],
  hasToolCall: boolean,
): void {
  if (!hasToolCall) return;
  const lastPart = parts[parts.length - 1];
  if (lastPart?.thought && lastPart.text && !lastPart.thoughtSignature) {
    parts.pop();
  }
}

function findLastPlainTextPartIndex(parts: Part[]): number {
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (isPlainTextPart(parts[i])) {
      return i;
    }
  }
  return -1;
}

/**
 * Options for retrying on rate-limit throttling errors returned as stream content.
 * Starts at 60s to match DashScope's per-minute quota window, then backs off
 * across repeated stream-side throttling errors.
 * 10 retries aligns with Claude Code's retry behavior.
 *
 * 日本語
 * ストリームの内容として返るレート制限のエラーを再試行するオプションです。
 * DashScope の1分単位のクォータに合わせて60秒から始め、ストリーム側の制限が繰り返されると待機時間を延ばします。再試行10回は Claude Code の挙動に合わせています。
 */
const RATE_LIMIT_RETRY_OPTIONS = {
  maxRetries: 10,
  initialDelayMs: 60000,
  maxDelayMs: 5 * 60 * 1000,
};

/**
 * Creates a promise that resolves after the specified delay, but can be
 * resolved early by calling the returned `skip` function.
 *
 * If an `AbortSignal` is provided and it fires before the delay completes,
 * the promise rejects so the caller's `await` throws and normal error
 * propagation takes over (e.g. the retry loop breaks and the generator exits).
 *
 * 日本語
 * 指定した遅延後に解決する Promise を作ります。返した skip を呼ぶと先に解決できます。
 * AbortSignal を渡して、遅延の完了前に発火した場合は Promise を拒否します。呼び出し側の await が例外になり、再試行ループから抜けてジェネレーターを終了するなど、通常のエラー処理に移ります。
 */
function delay(
  delayMs: number,
  signal?: AbortSignal,
): {
  promise: Promise<void>;
  skip: () => void;
} {
  let resolveRef: () => void;
  let timeoutId: ReturnType<typeof setTimeout>;
  // Every settle path ends the announced retry wait synchronously — a skip or
  // abort must not keep shielding the request until the generator resumes.
  //
  // 日本語
  // どの確定経路でも、通知済みの再試行待機を同期的に終えます。
  // スキップまたは中断した場合に、ジェネレーターが再開するまで要求を保護し続けないようにします。
  let endWait = () => {};

  const promise = new Promise<void>((resolve, reject) => {
    resolveRef = () => {
      endWait();
      resolve();
    };

    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }

    timeoutId = setTimeout(resolveRef, delayMs);

    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timeoutId);
        endWait();
        reject(signal.reason);
      },
      { once: true },
    );
    endWait = beginRetryWait(delayMs);
  });

  return {
    promise,
    skip: () => {
      clearTimeout(timeoutId);
      resolveRef();
    },
  };
}

/**
 * Returns true if the response is valid, false otherwise.
 *
 * The DashScope provider may return the last 2 chunks as:
 * 1. A choice(candidate) with finishReason and empty content
 * 2. Empty choices with usage metadata
 * We'll check separately for both of these cases.
 *
 * 日本語
 * 応答が有効なら true、そうでなければ false を返します。
 * DashScope は最後の2チャンクを、1. finishReason と空の内容を持つ候補、2. 候補がなく使用量だけを持つ応答、の順に返す場合があります。この2つのケースは個別に確認します。
 */
function isValidResponse(response: GenerateContentResponse): boolean {
  if (response.usageMetadata) {
    return true;
  }

  if (response.candidates === undefined || response.candidates.length === 0) {
    return false;
  }

  if (response.candidates.some((candidate) => candidate.finishReason)) {
    return true;
  }

  const content = response.candidates[0]?.content;
  return content !== undefined && isValidContent(content);
}

export function isValidNonThoughtTextPart(part: Part): boolean {
  return (
    typeof part.text === 'string' &&
    !part.thought &&
    !part.thoughtSignature &&
    // Technically, the model should never generate parts that have text and
    //  any of these but we don't trust them so check anyways.
    //
    // 日本語
    // モデルは仕様上、テキストとこれらのフィールドの両方を持つ part を生成しませんが、
    // 応答をそのまま信頼せず確認します。
    !part.functionCall &&
    !part.functionResponse &&
    !part.inlineData &&
    !part.fileData
  );
}

function isValidContent(content: Content): boolean {
  if (content.parts === undefined || content.parts.length === 0) {
    return false;
  }
  for (const part of content.parts) {
    if (part === undefined || Object.keys(part).length === 0) {
      return false;
    }
    if (!isValidContentPart(part)) {
      return false;
    }
  }
  return true;
}

function isValidContentPart(part: Part): boolean {
  const isInvalid =
    !part.thought &&
    !part.thoughtSignature &&
    part.text !== undefined &&
    part.text === '' &&
    part.functionCall === undefined;

  return !isInvalid;
}

const UPSTREAM_DEGRADED_PLACEHOLDER = '(request timeout)';

function degradedPlaceholderError(): InvalidStreamError {
  return new InvalidStreamError(
    'Model response is an upstream fail-fast placeholder.',
    'UPSTREAM_DEGRADED_RESPONSE',
  );
}

function isDegradedPlaceholderTurn(content: Content): boolean {
  const parts = content.parts ?? [];
  return (
    parts.length > 0 &&
    parts.every(
      (part) =>
        part.functionCall === undefined &&
        (part.thought || part.text !== undefined),
    ) &&
    parts
      .filter((part) => !part.thought)
      .map((part) => part.text ?? '')
      .join('')
      .trim() === UPSTREAM_DEGRADED_PLACEHOLDER
  );
}

async function abortableProviderStream(
  pending: Promise<AsyncGenerator<GenerateContentResponse>>,
  signal?: AbortSignal,
): Promise<AsyncGenerator<GenerateContentResponse>> {
  if (!signal) return pending;

  const wait = async <T>(operation: Promise<T>): Promise<T> => {
    let onAbort!: () => void;
    let abortImmediate: ReturnType<typeof setImmediate> | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        // Let a cooperative provider report its original error this turn.
        //
        // 日本語
        // このターンでは、応答に協力的なプロバイダーが元のエラーを報告できるようにします。
        abortImmediate = setImmediate(() => reject(signal.reason));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    try {
      const result = await Promise.race([operation, aborted]);
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener('abort', onAbort);
      clearImmediate(abortImmediate);
    }
  };

  let stream: AsyncGenerator<GenerateContentResponse>;
  try {
    stream = await wait(pending);
  } catch (error) {
    if (signal.aborted) {
      void pending.then((late) => late.return(undefined)).catch(() => {});
    }
    throw error;
  }

  return (async function* () {
    let finished = false;
    try {
      for (;;) {
        let next: IteratorResult<GenerateContentResponse>;
        try {
          next = await wait(stream.next());
        } catch (error) {
          // Iterator failures already own their cleanup; preserve their error.
          //
          // 日本語
          // イテレーターの失敗は自身で後片付けを行うため、元のエラーを保持します。
          finished = !signal.aborted;
          throw error;
        }
        if (next.done) {
          finished = true;
          return;
        }
        yield next.value;
      }
    } finally {
      if (!finished) {
        // A provider's return can queue behind the next() that ignored abort.
        // Let the chat unwind and release its send lock without waiting for it.
        //
        // 日本語
        // プロバイダーの return が、中断を無視した next() の後ろで待機することがあります。
        // その終了を待たずチャットの処理を終了し、送信ロックを解放します。
        const closing = Promise.resolve().then(() => stream.return(undefined));
        if (signal.aborted) void closing.catch(() => {});
        else await wait(closing);
      }
    }
  })();
}

async function* rejectDegradedPlaceholderResponse(
  stream: AsyncGenerator<GenerateContentResponse>,
): AsyncGenerator<GenerateContentResponse> {
  const pending: GenerateContentResponse[] = [];
  let text = '';
  let passthrough = false;

  for await (const chunk of stream) {
    if (passthrough) {
      yield chunk;
      continue;
    }

    const parts = chunk.candidates?.[0]?.content?.parts ?? [];
    if (
      parts.some(
        (part) =>
          part.functionCall !== undefined ||
          (!part.thought && part.text === undefined),
      )
    ) {
      yield* pending;
      pending.length = 0;
      yield chunk;
      passthrough = true;
      continue;
    }

    const chunkText = parts
      .filter((part) => !part.thought)
      .map((part) => part.text ?? '')
      .join('');
    if (pending.length === 0 && chunkText === '') {
      yield chunk;
      continue;
    }

    pending.push(chunk);
    text += chunkText;
    const trimmed = text.trim();
    if (trimmed && !UPSTREAM_DEGRADED_PLACEHOLDER.startsWith(trimmed)) {
      yield* pending;
      pending.length = 0;
      passthrough = true;
    }
  }

  if (passthrough) return;
  if (text.trim() === UPSTREAM_DEGRADED_PLACEHOLDER) {
    throw degradedPlaceholderError();
  }
  yield* pending;
}

/**
 * Validates the history contains the correct roles.
 *
 *
 * 日本語
 * 履歴に適切なロールが含まれるか確認します。
 * @throws Error if the history does not start with a user turn.
 *
 * 履歴がユーザーのターンで始まらない場合は Error を投げます。
 * @throws Error if the history contains an invalid role.
 *
 * 履歴に無効なロールがある場合は Error を投げます。
 */
function validateHistory(history: Content[]) {
  for (const content of history) {
    if (content.role !== 'user' && content.role !== 'model') {
      throw new Error(`Role must be user or model, but got ${content.role}.`);
    }
  }
}

/**
 * Extracts the curated (valid) history from a comprehensive history.
 *
 *
 * 日本語
 * 全体の履歴から、有効な項目を選んで取り出します。
 * @remarks
 * The model may sometimes generate invalid or empty contents(e.g., due to safety
 * filters or recitation). Extracting valid turns from the history
 * ensures that subsequent requests could be accepted by the model.
 *
 * 安全性のフィルターや既存の文言との一致判定などで、モデルが無効または空の内容を返すことがあります。履歴から有効なターンを取り出し、後続の要求をモデルが受け入れられるようにします。
 */
function extractCuratedHistory(comprehensiveHistory: Content[]): Content[] {
  if (comprehensiveHistory === undefined || comprehensiveHistory.length === 0) {
    return [];
  }
  const curatedHistory: Content[] = [];
  const length = comprehensiveHistory.length;
  let i = 0;
  while (i < length) {
    if (comprehensiveHistory[i].role === 'user') {
      appendCuratedContent(curatedHistory, comprehensiveHistory[i]);
      i++;
    } else {
      const modelOutput: Content[] = [];
      let isValid = true;
      while (i < length && comprehensiveHistory[i].role === 'model') {
        modelOutput.push(comprehensiveHistory[i]);
        if (isValid && !isValidContent(comprehensiveHistory[i])) {
          isValid = false;
        }
        i++;
      }
      if (isValid) {
        curatedHistory.push(
          ...modelOutput.filter((turn) => !isDegradedPlaceholderTurn(turn)),
        );
      }
    }
  }
  return curatedHistory;
}

function appendCuratedContent(
  curatedHistory: Content[],
  content: Content,
): void {
  const lastIndex = curatedHistory.length - 1;
  const lastContent = lastIndex >= 0 ? curatedHistory[lastIndex] : undefined;

  if (content.role === 'user' && lastContent?.role === 'user') {
    curatedHistory[lastIndex] = {
      ...lastContent,
      parts: [...(lastContent.parts ?? []), ...(content.parts ?? [])],
    };
    if (
      isApiHistoryDirectoryContext(lastContent) &&
      !isApiHistoryDirectoryContext(content)
    ) {
      // Object spread copies the Symbol; real input must not inherit it.
      //
      // 日本語
      // オブジェクトのスプレッドは Symbol の項目も複製しますが、実際の入力には引き継がないようにします。
      clearApiHistoryDirectoryContext(curatedHistory[lastIndex]!);
    }
    return;
  }

  curatedHistory.push(content);
}

function copyContentContainer(content: Content): Content {
  return {
    ...content,
    ...(content.parts ? { parts: content.parts.map(copyPartContainer) } : {}),
  };
}

function copyPartContainer(part: Part): Part {
  const nested = getFunctionResponseParts(part);
  const copy = nested
    ? {
        ...part,
        functionResponse: {
          ...part.functionResponse,
          parts: nested.map((inner) => ({ ...inner })),
        },
      }
    : { ...part };
  const recovery = getToolOutputRecovery(part);
  if (recovery) {
    setToolOutputRecovery(copy, recovery);
  }
  return copy;
}

function stripThoughtPartsFromContent(content: Content): Content | null {
  if (!content.parts) {
    return content;
  }

  const parts = content.parts.filter((part) => !(part as Part).thought);
  if (parts.length === 0) {
    return null;
  }

  return {
    ...content,
    parts,
  };
}

const PROTOCOL_TAG_PREFIXES = [
  '<analysis',
  '</analysis',
  '<summary',
  '</summary',
] as const;
const LEAKED_TOOL_CALL_TAGS = /[}\]]\s*<\/parameter>\s*<\/function>/iy;

function hasLeakedToolCallTags(text: string): boolean {
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === '}' || char === ']') {
      LEAKED_TOOL_CALL_TAGS.lastIndex = i;
      if (LEAKED_TOOL_CALL_TAGS.test(text)) return true;
    }
  }
  return false;
}

class LeadingProtocolTagLeakDetector {
  private state: 'detecting' | 'json' | 'clean' | 'leaked' = 'detecting';
  private buffer = '';

  accept(text: string): string {
    if (this.state === 'clean') return text;
    if (this.state === 'leaked') return '';

    this.buffer += text;
    if (this.state === 'json') return '';
    const candidate = this.buffer.trimStart().toLowerCase();
    if (!candidate) return '';
    if (PROTOCOL_TAG_PREFIXES.some((prefix) => prefix.startsWith(candidate))) {
      return '';
    }

    for (const prefix of PROTOCOL_TAG_PREFIXES) {
      if (
        candidate.startsWith(prefix) &&
        /[\s/>]/.test(candidate[prefix.length] ?? '')
      ) {
        this.state = 'leaked';
        this.buffer = '';
        return '';
      }
    }
    if (candidate.startsWith('{')) {
      this.state = 'json';
      return '';
    }
    if (candidate.startsWith('[')) {
      const normalized = candidate.replace(/\s/g, '');
      if (normalized === '[') return '';
      if (normalized.startsWith('[{')) {
        this.state = 'json';
        return '';
      }
    }

    return this.release();
  }

  finish(): string {
    if (this.state === 'json') {
      if (hasLeakedToolCallTags(this.buffer)) {
        this.state = 'leaked';
        this.buffer = '';
        return '';
      }
      return this.release();
    }
    if (this.state !== 'detecting') return '';
    const candidate = this.buffer.trimStart().toLowerCase();
    if (
      candidate &&
      PROTOCOL_TAG_PREFIXES.some((prefix) => prefix.startsWith(candidate))
    ) {
      this.state = 'leaked';
      this.buffer = '';
      return '';
    }
    return this.release();
  }

  private release(): string {
    const output = this.buffer;
    this.state = 'clean';
    this.buffer = '';
    return output;
  }

  get leaked(): boolean {
    return this.state === 'leaked';
  }

  get blockingOutput(): boolean {
    return this.state !== 'clean';
  }
}

/**
 * Default error text used when a synthesized `functionResponse` has to stand
 * in for a real tool result that never made it back into history (e.g. the
 * process crashed between the partial-tool_use push and tool completion, or
 * the user hit Ctrl+Y before the in-flight tool finished and the scheduler's
 * `onAllToolCallsComplete` was a single-shot that already fired into an
 * `isResponding` early-return).
 *
 * 日本語
 * 実際のツール結果が履歴に戻らなかったとき、代わりに生成する functionResponse に使う既定のエラー文です。
 * 一部の tool_use の追加とツールの完了の間にプロセスがクラッシュした場合や、実行中のツールが終わる前にユーザーが Ctrl+Y で再試行し、スケジューラーの一度だけの onAllToolCallsComplete が isResponding の早期リターンに入った場合などです。
 */
export const ORPHAN_TOOL_USE_REPAIR_REASON =
  'Tool execution result was not recorded — likely interrupted by network ' +
  'failure, abort, or process exit. Treat as failure and retry if needed.';

/*
 * ============================================================================
 * Partial-tool_use repair subsystem — canonical design note.
 * ============================================================================
 *
 * Every comment block elsewhere in this file that mentions one of the
 * concepts below points back here. Per-site comments should be one or two
 * lines stating WHAT the local code does; the WHY lives here.
 *
 * --- The wedge ----------------------------------------------------------
 *
 * Anthropic-compatible backends (Anthropic, DeepSeek, …) reject a request
 * whose `user[tool_result]` blocks are not at the HEAD of the user message
 * immediately following the `model[tool_use]` they answer:
 *
 *     "tool_use_id ... must have a corresponding tool_use block in the
 *      previous message"
 *
 * Without a matching pair the session is unrecoverable — `stripOrphanedUser
 * EntriesFromHistory` only strips trailing user entries, so a lost tool_use
 * cannot be resurrected and the next send 400s repeatedly.
 *
 * --- The race classes that produce dangling tool_uses --------------------
 *
 *   Race A (Ctrl+Y mid-flight): user retries before the in-flight tool
 *     finishes. The scheduler's `onAllToolCallsComplete` is single-shot
 *     per batch and would otherwise leave the tool stuck in
 *     `completed-but-not-submitted` forever.
 *   Race B (process crash / OOM mid-flight): the JSONL transcript captures
 *     the dangling `model[fc]` and `--resume` rehydrates it.
 *   Race C (network drop between `content_block_stop` of a tool_use and
 *     the terminal `message_stop`): `processStreamResponse` re-throws
 *     after we have already yielded a `functionCall` chunk, so the React
 *     scheduler is on its way to submit a real `functionResponse` while
 *     in-memory history has no matching `model[fc]`.
 *
 * --- The two-layer fix ---------------------------------------------------
 *
 *   (1) Persist the partial assistant turn at the failure point in
 *       `processStreamResponse` (`this.history.push({role: 'model', parts:
 *       [...]})` plus the `pendingPartialAssistantTurnIndex` /
 *       `pendingPartialAssistantRecord` markers) so the matching
 *       `model[fc]` is on disk and in memory when the late `user[fr]`
 *       arrives.
 *   (2) Repair any remaining dangling `model[fc]` whose
 *       `user[fr]` never landed (`repairOrphanedToolUseTurns`):
 *         - SYNTHESIZE an `error` fr for ids with no matching response;
 *         - HOIST the real fr into the immediately-adjacent user turn
 *           when it landed in a non-adjacent later turn;
 *         - DROP duplicate fr copies for the same id.
 *       Then `useLlmStream.handleCompletedTools` dedupes the
 *       scheduler's late real result against `chat.history`: when the
 *       existing response is one of these synthesized placeholders the
 *       real result REPLACES it in place (`replaceSynthesizedToolResponse`,
 *       detected via `isSynthesizedRepairPart`) so a tool that actually
 *       finished is not reported to the model as "not recorded" (issue
 *       #15297); only a genuine duplicate — a real response already
 *       present for the same id — is still dropped on the wire.
 *
 * --- Partial-push marker lifecycle ---------------------------------------
 *
 * Set together on (streamError + hasToolCall + hasContent) inside
 * `processStreamResponse`. Cleared together by `popPendingPartialAssistantTurn` on a
 * retryable error rollback, or flushed together to JSONL by the outer
 * `finally` after the retry loop exits. Defense-in-depth: every
 * history-mutation method (clearHistory / addHistory / setHistory /
 * truncateHistory / stripThoughtsFromHistory /
 * stripOrphanedUserEntriesFromHistory) resets both markers in lockstep so
 * a stale index can't shift onto an unrelated model turn and cause
 * `popPendingPartialAssistantTurn` to splice the wrong entry. Any single-field reset
 * is a bug.
 * ============================================================================
 *
 * 日本語
 * 一部だけ届いた tool_use を補修する仕組みの設計です。
 * このファイル内で以下の概念に触れるコメントは、各箇所の処理を短く記載し、理由はここにまとめます。
 * Anthropic や DeepSeek などの Anthropic 互換バックエンドでは、user[tool_result] が、対応する model[tool_use] の直後のユーザーメッセージの先頭にある必要があります。対応がなければ、前のメッセージに対応する tool_use がないというエラーになります。stripOrphanedUserEntriesFromHistory が取り除くのは末尾のユーザー項目だけなので、失われた tool_use は復元されず、以後の送信も400を繰り返します。
 * 対応が失われる競合は3種類あります。A はツールの完了前に Ctrl+Y で再試行する場合です。スケジューラーの onAllToolCallsComplete はバッチごとに一度しか呼ばれないので、完了したツールが未送信のまま残ります。B は処理中のクラッシュやメモリー不足です。JSONL が対になる応答のない model[fc] を記録し、--resume がそれを復元します。C は tool_use の content_block_stop と最後の message_stop の間で通信が切れる場合です。processStreamResponse が functionCall のチャンクを返した後で例外を再送出し、React のスケジューラーが実際の functionResponse を送ろうとしても、メモリー内の履歴に対応する model[fc] がありません。
 * 対処は2段階です。1. processStreamResponse の失敗時点で、一部だけ届いたアシスタントのターンを履歴に追加し、pendingPartialAssistantTurnIndex と pendingPartialAssistantRecord を設定します。遅れて届く user[fr] に対応する model[fc] が、ディスクとメモリーの両方に残ります。2. user[fr] が届かない model[fc] を repairOrphanedToolUseTurns で補修します。一致する応答のない ID には error の functionResponse を補い、離れたユーザーターンに届いた実際の応答は直後のターンへ移します。同じ ID の重複は除去します。
 * useLlmStream.handleCompletedTools は chat.history と照合し、遅れて届いた実際の結果を重複と区別します。isSynthesizedRepairPart で仮の応答だと分かれば、replaceSynthesizedToolResponse でその位置に実際の結果を上書きします。完了したツールをモデルに未記録と報告しないためです（#15297）。同じ ID の実際の応答がすでにある場合だけ、送信時に重複として除外します。
 * 部分追加の2つの印は、processStreamResponse で streamError、hasToolCall、hasContent が揃ったとき一緒に設定します。再試行可能なエラーのロールバックでは popPendingPartialAssistantTurn が一緒に解除し、再試行の終了後は外側の finally が一緒に JSONL へ書き出します。さらに、clearHistory、addHistory、setHistory、truncateHistory、stripThoughtsFromHistory、stripOrphanedUserEntriesFromHistory の各履歴更新ですべて解除します。古いインデックスが無関係なモデルターンを指すと、popPendingPartialAssistantTurn が誤った履歴項目を取り除くためです。片方だけをリセットすると正しく動きません。
 */

/**
 * Detect the synthesized `functionResponse` the repair subsystem plants
 * for a dangling `functionCall` (`applyRepair` here and
 * `buildSyntheticToolResponseParts` in turn-interruption.ts share this
 * exact shape). The discriminator is the sentinel text AND the
 * single-key `response` object, so a genuine tool failure whose error
 * merely quotes the sentinel inside a richer response is never
 * misidentified as a placeholder.
 *
 * 日本語
 * 対応する応答のない functionCall を補修するために作った functionResponse か判定します。
 * ここの applyRepair と、turn-interruption.ts の buildSyntheticToolResponseParts が同じ形式を使います。
 * 専用の文言と、キーが1つだけの response オブジェクトの両方を確認します。内容が豊富な実際のツールエラーの中で、文言を引用しただけの場合は仮の応答に分類しません。
 */
export function isSynthesizedRepairPart(part: Part): boolean {
  const fr = part.functionResponse;
  if (!fr?.id) return false;
  const response: unknown = fr.response;
  if (
    response === null ||
    typeof response !== 'object' ||
    Array.isArray(response)
  ) {
    return false;
  }
  const keys = Object.keys(response);
  return (
    keys.length === 1 &&
    (response as { error?: unknown }).error === ORPHAN_TOOL_USE_REPAIR_REASON
  );
}

function isLegacyLoopSkippedResponse(part: Part | undefined): boolean {
  const response = part?.functionResponse?.response;
  return (
    response?.['error'] === TOOL_LOOP_SKIPPED_MESSAGE &&
    Object.keys(response).length === 1
  );
}

/**
 * Walk `history` left-to-right and close every dangling
 * tool_use ↔ tool_result pair. For each `model[functionCall]`:
 *  - SYNTHESIZE an `error` `functionResponse` for ids with no match;
 *  - HOIST a real fr from a non-adjacent later user turn into the
 *    adjacent one;
 *  - drop duplicate fr copies for the same id.
 *
 * Mutates `history` in place. Returns the synthesized (callId, name)
 * pairs so the React scheduler's dedup can drop late real results for
 * those ids; hoisted ids are NOT returned (the real fr is still in
 * history, scheduler dedup handles them naturally). See the canonical
 * note above `ORPHAN_TOOL_USE_REPAIR_REASON`. qwen-code analogue of
 * upstream Claude Code's `yieldMissingToolResultBlocks`.
 *
 * 日本語
 * history を先頭から走査し、対応の欠けた tool_use と tool_result の組をすべて揃えます。model[functionCall] ごとに次の処理を行います。
 * - 一致する応答がない ID には error の functionResponse を作ります。
 * - 直後以外のユーザーターンにある実際の応答を、直後のターンへ移します。
 * - 同じ ID の重複した応答を除きます。
 * history はその場で変更します。作成した応答の (callId, name) の組を返し、React のスケジューラーの重複照合に使います。移した応答の ID は返しません。実際の応答が履歴にあり、既存の照合で扱えるためです。ORPHAN_TOOL_USE_REPAIR_REASON の上にある設計を参照してください。Claude Code の yieldMissingToolResultBlocks に相当します。
 */
/** Location of a `functionResponse` part within `history`. （history 内の functionResponse の part の位置です。） */
interface FrLocation {
  turnIdx: number;
  partIdx: number;
  part: Part;
}

/**
 * Output of the scan phase for a single `model[functionCall]` turn at
 * `modelIdx`. `expected` maps each `functionCall.id` to its tool name,
 * `matched` maps that same id to ALL locations of matching
 * `functionResponse` parts across the consecutive user turns that
 * follow, and `scanEnd` is one past the last user turn visited.
 *
 * 日本語
 * modelIdx にある model[functionCall] について、走査の結果を返します。
 * expected は functionCall.id をツール名に対応づけます。matched は、後続の連続したユーザーターン内で同じ ID に一致したすべての functionResponse の位置を保持します。scanEnd は最後に調べたユーザーターンの次を指します。
 */
interface ScanResult {
  modelIdx: number;
  expected: Map<string, string>;
  matched: Map<string, FrLocation[]>;
  scanEnd: number;
  adjacentIdx: number;
}

/** Decision-phase output: exact mutations the next phase will apply. （判断段階の出力です。次の段階で適用する変更を記述します。） */
interface RepairPlan {
  modelIdx: number;
  scanEnd: number;
  adjacentIdx: number;
  synthesizeIds: Array<[string, string]>;
  hoistedParts: Part[];
  removalTargets: Array<{ turnIdx: number; partIdx: number }>;
  droppedDuplicates: Array<{ callId: string; name: string }>;
}

/**
 * SCAN — collect every `functionCall.id → name` from the model turn at
 * `modelIdx` and EVERY `functionResponse.id → location` from the
 * consecutive user turns that follow. Pure read. Storing all locations
 * (not just the first) is what lets the decision phase drop duplicates.
 *
 * 日本語
 * 走査段階です。modelIdx のモデルターンで functionCall.id を名前に対応づけ、後続の連続したユーザーターンから、すべての functionResponse.id とその位置を集めます。
 * 読み取りだけを行います。最初の1件に限らずすべての位置を記録するので、判断段階で重複を取り除けます。
 */
function scanModelTurn(history: Content[], modelIdx: number): ScanResult {
  const expected = new Map<string, string>();
  for (const part of history[modelIdx]?.parts ?? []) {
    const fc = part.functionCall;
    if (fc?.id) expected.set(fc.id, fc.name ?? 'unknown');
  }

  const matched = new Map<string, FrLocation[]>();
  let scanIdx = modelIdx + 1;
  while (
    scanIdx < history.length &&
    history[scanIdx]?.role === 'model' &&
    isDegradedPlaceholderTurn(history[scanIdx])
  ) {
    scanIdx++;
  }
  const adjacentIdx = scanIdx;
  while (scanIdx < history.length && history[scanIdx]?.role === 'user') {
    const parts = history[scanIdx].parts ?? [];
    for (let pIdx = 0; pIdx < parts.length; pIdx++) {
      const part = parts[pIdx];
      const id = part.functionResponse?.id;
      if (id) {
        const list = matched.get(id);
        if (list) list.push({ turnIdx: scanIdx, partIdx: pIdx, part });
        else matched.set(id, [{ turnIdx: scanIdx, partIdx: pIdx, part }]);
      }
    }
    scanIdx++;
  }

  return { modelIdx, expected, matched, scanEnd: scanIdx, adjacentIdx };
}

/**
 * DECISION — classify each expected id: no match → SYNTHESIZE; first
 * match adjacent → SKIP relocation; first match non-adjacent → HOIST.
 * Every duplicate beyond the first is always dropped. Pure compute.
 *
 * 日本語
 * 判断段階です。期待する ID に一致がなければ応答を作り、最初の一致が直後なら移動せず、離れていれば直後へ移します。
 * 2件目以降の重複はすべて除きます。この段階は計算だけを行います。
 */
function planRepair(scan: ScanResult): RepairPlan {
  const synthesizeIds: Array<[string, string]> = [];
  const hoistedParts: Part[] = [];
  const removalTargets: Array<{ turnIdx: number; partIdx: number }> = [];
  const droppedDuplicates: Array<{ callId: string; name: string }> = [];

  const adjacentIdx = scan.adjacentIdx;
  for (const [id, name] of scan.expected) {
    const locations = scan.matched.get(id);
    if (!locations || locations.length === 0) {
      synthesizeIds.push([id, name]);
      continue;
    }
    // First copy is the canonical survivor — payloads should be
    // identical for the same callId; if they differ, the wire is
    // already corrupt and the backend rejects regardless.
    //
    // 日本語
    // 最初の応答を正式な結果として残します。
    // 同じ callId のペイロードは一致するはずです。異なる場合は応答がすでに壊れているため、
    // いずれにせよバックエンドが拒否します。
    const survivor = locations[0]!;
    if (survivor.turnIdx !== adjacentIdx) {
      hoistedParts.push(survivor.part);
      removalTargets.push({
        turnIdx: survivor.turnIdx,
        partIdx: survivor.partIdx,
      });
    }
    for (let k = 1; k < locations.length; k++) {
      removalTargets.push({
        turnIdx: locations[k]!.turnIdx,
        partIdx: locations[k]!.partIdx,
      });
      droppedDuplicates.push({ callId: id, name });
    }
  }

  return {
    modelIdx: scan.modelIdx,
    scanEnd: scan.scanEnd,
    adjacentIdx: scan.adjacentIdx,
    synthesizeIds,
    hoistedParts,
    removalTargets,
    droppedDuplicates,
  };
}

/**
 * MUTATION — apply the plan to `history` in place. Returns the count
 * of new user turns inserted (0 or 1) so the outer loop can advance its
 * cursor.
 *
 * Order: (1) splice removal targets desc-by-desc, (2) drop empty user
 * turns after the resolved adjacent turn, (3) HEAD-insert at that user
 * turn OR splice a new user turn there. The HEAD insert is
 * load-bearing (mirrors upstream `hoistToolResults`) — see the
 * canonical note for why tail-append re-triggers the wedge.
 *
 * 日本語
 * 更新段階です。計画を history に直接適用します。外側のループが位置を進められるよう、新しく挿入したユーザーターンの件数（0または1）を返します。
 * まず削除対象を位置の降順で取り除き、次に対応先の直後のユーザーターンより後にある空のターンを除きます。最後に、対応先の先頭へ入れるか、その位置に新しいユーザーターンを挿入します。先頭への挿入は hoistToolResults と同じ重要な条件です。末尾への追加で再び不整合になる理由は、上の設計を参照してください。
 */
function applyRepair(
  history: Content[],
  plan: RepairPlan,
  reason: string,
): { insertedBefore: number } {
  if (plan.synthesizeIds.length === 0 && plan.removalTargets.length === 0) {
    return { insertedBefore: 0 };
  }

  const syntheticParts: Part[] = plan.synthesizeIds.map(([callId, name]) => ({
    functionResponse: { id: callId, name, response: { error: reason } },
  }));
  const partsToInject: Part[] = [...syntheticParts, ...plan.hoistedParts];

  // (1) Splice removal targets, descending so indices stay valid.
  //
  // 日本語
  // 1. インデックスの有効性を保つため、削除対象を降順で取り除きます。
  const removals = [...plan.removalTargets].sort((a, b) => {
    if (a.turnIdx !== b.turnIdx) return b.turnIdx - a.turnIdx;
    return b.partIdx - a.partIdx;
  });
  for (const loc of removals) {
    const turnParts = history[loc.turnIdx].parts;
    if (turnParts) turnParts.splice(loc.partIdx, 1);
  }

  // (2) Drop now-empty user turns after the resolved adjacent turn.
  // Preserve the adjacent turn even if empty — we'll rewrite it
  // below.
  //
  // 日本語
  // 2. 対応先の直後のターンより後にある、空になったユーザーターンを除去します。
  // 対応先のターン自体は空でも保持します。
  // 下で書き直すためです。
  const adjacentIdx = plan.adjacentIdx;
  for (let j = plan.scanEnd - 1; j > adjacentIdx; j--) {
    if (history[j]?.role === 'user' && (history[j].parts?.length ?? 0) === 0) {
      history.splice(j, 1);
    }
  }

  if (partsToInject.length === 0) return { insertedBefore: 0 };

  // (3) Place new parts at the head of the adjacent user turn, OR
  // insert a fresh user turn at the resolved adjacency.
  //
  // 日本語
  // 3. 対応先のユーザーターンの先頭に新しい parts を置きます。
  // 対応先がなければ、その位置に新しいユーザーターンを挿入します。
  const next = history[adjacentIdx];
  if (next?.role === 'user') {
    const existing = next.parts ?? [];
    const firstNonFr = existing.findIndex((part) => !part.functionResponse);
    const insertAt = firstNonFr === -1 ? existing.length : firstNonFr;
    next.parts = [
      ...existing.slice(0, insertAt),
      ...partsToInject,
      ...existing.slice(insertAt),
    ];
    return { insertedBefore: 0 };
  }
  history.splice(adjacentIdx, 0, { role: 'user', parts: partsToInject });
  return { insertedBefore: 1 };
}

export interface RepairOrphanedToolUseOptions {
  preserveCallIds?: ReadonlySet<string>;
}

/**
 * Forward-walk `history`, planning and applying the repair for each
 * `model[functionCall]` turn in turn. Iteration is index-based and the
 * cursor advances by the count of user turns inserted ahead of it so
 * a freshly-injected turn isn't re-visited.
 *
 * Splitting scan / decision / mutation into separate functions keeps
 * each phase auditable in isolation — index drift can only happen in
 * `applyRepair`, the only function that mutates `history`.
 *
 * 日本語
 * history を先頭からたどり、model[functionCall] のターンごとに補修を計画して適用します。
 * インデックスで反復し、現在位置の手前に追加したユーザーターンの数だけ位置を進めます。挿入したばかりのターンを再び調べません。
 * 走査、判断、更新を別の関数にすることで、それぞれを単独で確認できます。history を変更するのは applyRepair だけなので、インデックスが動くのもその段階だけです。
 */
export function repairOrphanedToolUseTurns(
  history: Content[],
  reason: string = ORPHAN_TOOL_USE_REPAIR_REASON,
  options?: RepairOrphanedToolUseOptions,
): {
  injected: Array<{ callId: string; name: string }>;
  droppedDuplicates: Array<{ callId: string; name: string }>;
} {
  const injected: Array<{ callId: string; name: string }> = [];
  const droppedDuplicates: Array<{ callId: string; name: string }> = [];
  const preserveCallIds = options?.preserveCallIds;

  for (let i = 0; i < history.length; i++) {
    if (history[i].role !== 'model') continue;

    const scan = scanModelTurn(history, i);
    if (scan.expected.size === 0) continue;

    const plan = planRepair(scan);
    if (preserveCallIds && preserveCallIds.size > 0) {
      plan.synthesizeIds = plan.synthesizeIds.filter(
        ([id]) => !preserveCallIds.has(id),
      );
    }
    if (plan.synthesizeIds.length === 0 && plan.removalTargets.length === 0) {
      continue;
    }

    const { insertedBefore } = applyRepair(history, plan, reason);
    // Only synthesized ids feed `injected` — hoisted ids reference real
    // frs that were ALREADY in history before this pass (just
    // relocated), so the scheduler's dedup naturally handles them.
    //
    // 日本語
    // injected は、仮の応答を作った ID だけを受け取ります。
    // 移動したものは、処理前の履歴に実際の応答があったので、
    // スケジューラーの重複照合でそのまま扱えます。
    for (const [callId, name] of plan.synthesizeIds) {
      injected.push({ callId, name });
    }
    droppedDuplicates.push(...plan.droppedDuplicates);
    // Advance past any freshly-inserted user turn so the outer loop
    // doesn't revisit it. Keeps the walk linear-time.
    //
    // 日本語
    // 新しく挿入したユーザーターンを飛ばし、
    // 外側のループで再訪しないようにします。走査時間は履歴の長さに比例します。
    i += insertedBefore;
  }

  return { injected, droppedDuplicates };
}

/**
 * Chat session that enables sending messages to the model with previous
 * conversation context.
 *
 *
 * 日本語
 * 以前の会話のコンテキストを使い、モデルへメッセージを送るチャットセッションです。
 * @remarks
 * The session maintains all the turns between user and model.
 *
 * ユーザーとモデルの間のすべてのターンを保持します。
 */
const SESSION_START_CONTEXT_SENTINEL_START =
  '<qwen:session-start-context hidden="true">';
const SESSION_START_CONTEXT_SENTINEL_END = '</qwen:session-start-context>';
const SESSION_START_CONTEXT_HEADER = 'SessionStart additional context';

function buildSessionStartContextBlock(extraInstruction: string): string {
  return `\n\n${SESSION_START_CONTEXT_SENTINEL_START}\n${SESSION_START_CONTEXT_HEADER}:\n${extraInstruction}\n${SESSION_START_CONTEXT_SENTINEL_END}`;
}

function stripTrailingSessionStartContextBlock(
  systemInstruction: string,
): string {
  const startIndex = systemInstruction.lastIndexOf(
    `\n\n${SESSION_START_CONTEXT_SENTINEL_START}\n${SESSION_START_CONTEXT_HEADER}:\n`,
  );
  if (startIndex === -1) {
    return systemInstruction;
  }

  const endIndex = systemInstruction.indexOf(
    `\n${SESSION_START_CONTEXT_SENTINEL_END}`,
    startIndex,
  );
  if (endIndex === -1) {
    return systemInstruction;
  }

  return systemInstruction.slice(0, startIndex);
}

export class LlmChat {
  private historyReplacementRevision = 0;

  getHistoryReplacementRevision(): number {
    return this.historyReplacementRevision;
  }

  /**
   * The per-response output-token limit the send layer last used — clamp,
   * escalation, or user override. `Turn` reads it when a `MAX_TOKENS` cut
   * truncates a tool call so the scheduler's rejection can name the budget
   * (#16417). One send stale is fine: the value is refreshed at every clamp
   * and every escalation before the retry goes out.
   *
   * 日本語
   * 送信処理が最後に適用した、1応答あたりの出力トークン上限です。通常の切り詰め、上限の引き上げ、ユーザーの指定を含みます。
   * MAX_TOKENS でツール呼び出しが途中で切れたとき、Turn はこの値を読み、スケジューラーの拒否理由に予算を含めます（#16417）。前の送信の値でも問題ありません。上限を適用したり、再試行前に引き上げたりするたびに更新します。
   */
  private lastRequestMaxOutputTokens: number | undefined;

  getLastRequestMaxOutputTokens(): number | undefined {
    return this.lastRequestMaxOutputTokens;
  }

  // A promise to represent the current state of the message being sent to the
  // model.
  //
  // 日本語
  // 現在モデルへ送信しているメッセージの状態を表す
  // Promise です。
  private sendPromise: Promise<void> = Promise.resolve();

  /**
   * Per-chat last-prompt-token-count, populated from `usageMetadata` on each
   * model response. Used by the compaction threshold check so that subagents
   * (which intentionally don't write to the global telemetry singleton) can
   * still make compaction decisions based on their *own* context size.
   *
   * 日本語
   * チャットごとの直近の入力トークン数です。モデルの応答ごとに usageMetadata から更新します。
   * 圧縮のしきい値を確認する際に使います。グローバルなテレメトリーのシングルトンに書き込まないサブエージェントも、自身のコンテキストの大きさで圧縮を判断できます。
   */
  private memorySnapshotsVisible: boolean | undefined;
  private unaccountedContextSnapshots = new WeakSet<Part>();
  private permissionContextEnabled = false;
  private lastPromptTokenCount = 0;
  private lastPromptTokenCountIsEstimated = false;
  /**
   * This chat's last successful usage report, kept only to size the next
   * send's tool results (#2566): the route it came from, its prompt+output
   * tokens and the exact history it covered, and consumed by every dispatch.
   * The route key and the history length/identity-prefix predicate reject an
   * anchor whose history moved out from under it; the clears at
   * `setLastPromptTokenCount` and at dispatch are load-bearing instead, because
   * neither touches the history that predicate compares. An identity-preserving
   * rewrite of covered history is not rejected by it either.
   *
   * 日本語
   * このチャットで最後に成功した使用量の報告です。次の送信のツール結果に使えるサイズを求めるためだけに保持します（#2566）。報告した経路、入力と出力のトークン数、測定対象の履歴を持ち、送信するたびに消費します。
   * 経路キーと、履歴の長さおよび先頭からの項目の同一性を判定し、基準時点と履歴が異なる場合は使いません。setLastPromptTokenCount と送信時の消去は、この判定が比較する履歴を変更しないため必要です。対象履歴を項目の同一性を保ったまま書き換えた場合も、判定では検出しません。
   */
  private toolBudgetUsageAnchor?: {
    routeKey: string;
    tokens: number;
    history: Content[];
  };
  private toolBudgetFixedInputVersion = 0;
  private systemInstructionResolver?: (model: string) => string;
  private sessionStartContext?: string;
  private requestSystemInstruction?: GenerateContentConfig['systemInstruction'];
  private dispatchedRequest?: DispatchedLlmRequest;
  /** Provenances already reported at dispatch, so a retry is not recounted. （送信時にすでに報告した来歴の集合です。再試行で重複して数えないために使います。） */
  private readonly injectedToolResults = new WeakSet<ToolOutputProvenance>();

  /**
   * Per-chat output-token count from the previous model response. The
   * previous response is appended to local history after `promptTokenCount`
   * was reported, so steady-state prompt estimates add this value to avoid
   * under-counting the next request near the hard compaction threshold.
   *
   * 日本語
   * 前のモデル応答の、チャットごとの出力トークン数です。
   * 前の応答をローカル履歴に追加するのは promptTokenCount の報告より後なので、通常の入力の推定にこの値を足します。自動圧縮の上限近くで、次のリクエストを少なく見積もらないようにします。
   */
  private lastOutputTokenCount = 0;

  /**
   * Per-chat last cached-content token count from usageMetadata. Mirrors
   * UiTelemetryService for the main session so /context in a `serve`
   * daemon does not subtract another session's cache from this chat's
   * total (#12047).
   *
   * 日本語
   * usageMetadata から得た、チャットごとの直近のキャッシュ済みコンテンツのトークン数です。
   * メインセッションでは UiTelemetryService にも同じ値を反映します。serve デーモンの /context が、別のセッションのキャッシュをこのチャットの合計から差し引かないためです（#12047）。
   */
  private lastCachedContentTokenCount = 0;

  /**
   * Route identity (model + auth type + endpoint; see
   * Config.getModelRouteIdentity) of the content generator that produced
   * the counts above. API-reported sizes are wire-specific: one route's
   * count cannot size another route's serialization (#9454). Undefined
   * until the first count is recorded.
   *
   * 日本語
   * 上のトークン数を生成した ContentGenerator の経路の識別情報です。モデル、認証種別、エンドポイントで構成します。Config.getModelRouteIdentity を参照してください。
   * API の報告値は送信形式ごとに異なり、別経路のシリアライズ後のサイズは求められません（#9454）。最初の件数を記録するまでは undefined です。
   */
  private tokenCountsRouteKey: string | undefined = undefined;

  /**
   * Token counts retained for routes other than the one currently owning
   * the slots above, keyed by route identity (#9506). Crossing routes
   * retains the current slots here and adopts the target's entry back
   * instead of destroying the value: API-reported sizes are per-route
   * state that a later turn on the same route still needs — most
   * critically the session-token-limit gate, whose keyed read would
   * otherwise see 0 after any foreign-route touch between turns.
   * Invariant: never holds an entry for {@link tokenCountsRouteKey}.
   *
   * 日本語
   * 上の現在のカウント欄を所有していない経路について、件数を経路の識別情報で保持します（#9506）。
   * 経路を切り替えるとき、現在の件数をここに退避し、切り替え先の記録があれば取り出してカウント欄へ戻します。API の報告値は経路ごとの状態で、同じ経路に戻ったターンでも必要です。特にセッションのトークン上限の判定はこの経路キーで読み取るため、他の経路がターン間に使われても0に戻さないようにします。
   * tokenCountsRouteKey が表す経路の項目はここに持ちません。
   */
  private readonly tokenCountsByRouteKey = new Map<
    string,
    {
      promptTokenCount: number;
      promptTokenCountIsEstimated: boolean;
      outputTokenCount: number;
      cachedContentTokenCount: number;
    }
  >();

  /**
   * Number of consecutive auto-compaction failures for this chat. The
   * cheap-gate NOOPs once this reaches MAX_CONSECUTIVE_FAILURES (default 3)
   * until a successful compress (forced or not) resets it to 0. Replaces the
   * single-shot hasFailedCompressionAttempt lock that previously disabled
   * auto-compaction for the rest of the session on any failure.
   *
   * SEMANTICS (R5.3): this counter tracks "non-force, non-hard-rescue
   * consecutive failures", NOT every failure literally.
   *   - Auto-compaction failures (cheap-gate path): increment by 1.
   *   - Manual `/compress` failures: skipped (`force=true` → `!force`
   *     guard in the failure branch).
   *   - Hard-tier rescue failures: skipped here because force=true bypasses
   *     this breaker; bounded separately by hardRescueFailureCount.
   *   - Reactive overflow failures: explicitly incremented in the overflow
   *     handler so N repeated reactive failures still trip this breaker.
   *
   * If you're debugging "why is hard-rescue firing but the counter is 0",
   * that's by design.
   *
   * 日本語
   * このチャットの、自動圧縮の連続失敗数です。MAX_CONSECUTIVE_FAILURES（既定3）に達すると、簡易判定が何もしなくなります。強制かどうかにかかわらず、圧縮が成功すれば0に戻ります。従来は hasFailedCompressionAttempt によって、失敗が1回でも起きるとセッションの残りで自動圧縮が無効になっていました。
   * R5.3 の定義では、強制圧縮と上限超過からの救済を除く連続失敗を扱います。
   * - 簡易判定からの自動圧縮の失敗は1増やします。
   * - 手動の /compress の失敗は、force=true で失敗時の !force の判定を通らないため数えません。
   * - 上限超過からの救済も force=true によりこの停止判定を通らず、hardRescueFailureCount で別に制限します。
   * - 実際の超過の後で行う圧縮は、超過のハンドラーが失敗数を明示的に増やします。繰り返し失敗するとこの停止判定が働きます。
   * 上限超過の救済を実行している間でも、このカウンターが0のままであることがあります。
   */
  private consecutiveFailures = 0;

  /**
   * Number of failed hard-tier rescue attempts for this chat. Hard rescue is
   * forced and therefore bypasses the cheap-gate breaker, so it needs its own
   * bound to avoid spending one compression side-query on every send when
   * history repeatedly cannot shrink. NOOP counts toward this bound because
   * it leaves the prompt oversized and would otherwise spend one compression
   * side-query on every send. COMPRESSED resets this unless the
   * post-compression hard-limit guard still rejects the send.
   *
   * 日本語
   * このチャットで上限超過からの救済を試みて失敗した回数です。
   * 強制のため簡易判定の上限を通らず、履歴が何度も縮まらないときに毎回圧縮の補助クエリを送らないよう、独自の上限が必要です。NOOP でも入力が大きいままなので、失敗数に含めます。COMPRESSED の後に同じ上限の判定が送信を拒否しなければ、失敗数をリセットします。
   */
  private hardRescueFailureCount = 0;

  /**
   * Partial-push markers — index of the in-memory `model[partial fc]`
   * and the matching deferred JSONL record. See the canonical note
   * above `ORPHAN_TOOL_USE_REPAIR_REASON` for the lifecycle and the
   * wedge they prevent.
   *
   * 日本語
   * 履歴への部分追加を示す2つの印です。メモリー内の model[partial fc] の位置と、後で書き込む対応する JSONL のレコードを保持します。
   * ライフサイクルと防ぐ問題は、ORPHAN_TOOL_USE_REPAIR_REASON の上の設計を参照してください。
   */
  private pendingPartialAssistantTurnIndex: number | null = null;
  private pendingPartialAssistantRecord:
    | Parameters<ChatRecordingService['recordAssistantTurn']>[0]
    | null = null;

  /**
   * The first closed finish reason the in-flight `processStreamResponse`
   * observed, if any. On a tool-result continuation the finish reason is
   * deferred off the yielded chunks and re-emitted only on success, so on
   * a failed attempt the send loop's `lastFinishReason` never sees the
   * close; this side channel is what the continuation veto consults
   * instead. Reset per attempt alongside `lastFinishReason`.
   *
   * 日本語
   * 実行中の processStreamResponse が、応答が閉じたと最初に判断した終了理由です。存在する場合に保持します。
   * ツール結果の継続では、チャンクに含める終了理由を保留し、成功した場合だけ再発行します。試行が失敗すると送信ループの lastFinishReason からは終了を観測できないため、継続を拒否する判定はこの値を参照します。試行ごとに lastFinishReason と一緒にリセットします。
   */
  private lastObservedClosedFinishReason: string | undefined;

  private readonly imagePayloadStore = new InMemoryImagePayloadStore();

  /**
   * Monotonically counts user-content pushes that survived into history.
   * Incremented when `sendMessageStream` pushes the user content and decremented
   * only if that same push is rolled back on a setup-time failure. Auto-
   * compression mutates history length but never touches this counter, so a
   * caller (the Retry strip/restore in client.ts) can snapshot it and tell
   * whether the re-submitted content actually landed — a history-length delta
   * can't, since compression shrinks history independently of the push.
   *
   * 日本語
   * 履歴に追加され、取り消されずに残ったユーザー内容の回数です。sendMessageStream が追加するたびに増え、準備の失敗で同じ追加を取り消した場合だけ減ります。
   * 自動圧縮は履歴の長さだけを変更し、この回数には触れません。client.ts で再試行時に項目を取り除いて戻す処理などが、この値を保存し、再送した内容が実際に追加されたか判断できます。圧縮は追加とは別に履歴を縮めるため、履歴の長さの差からは分かりません。
   */
  private userContentPushCount = 0;
  private manualPlanExitNoticesEnabled = false;
  private completedToolCallIds: string[] = [];
  private compressionObserver?: ChatCompressionObserver;
  private compressionObserverOptions?: ChatCompressionObserverOptions;

  setCompressionObserver(
    observer?: ChatCompressionObserver,
    options?: ChatCompressionObserverOptions,
  ): void {
    this.compressionObserver = observer;
    this.compressionObserverOptions = options;
  }

  private async recordCompression(
    payload: ChatCompressionRecordPayload,
  ): Promise<void> {
    if (this.compressionObserver) {
      const compressedHistory = [
        ...withoutCompactionTranscriptHint(payload.compressedHistory),
      ];
      const promptIds = compressedHistory.map(
        (content) => getApiHistoryPromptId(content) ?? null,
      );
      await this.compressionObserver({
        ...payload,
        compressedHistory,
        contextPrefixLength: getStartupContextLength(compressedHistory, {
          includeCompressed: true,
        }),
        ...(promptIds.some(Boolean) ? { promptIds } : {}),
      });
    }
    this.chatRecordingService?.recordChatCompression(payload);
  }

  setCompletedToolCallIds(toolCallIds: readonly string[] | undefined): void {
    this.completedToolCallIds = [...new Set(toolCallIds)].filter(
      (id) => completedToolCallBoundary(this.history, [id]) > 0,
    );
  }

  getCompletedToolCallIds(): readonly string[] {
    return [...this.completedToolCallIds];
  }

  getHistoryForRecovery(count?: number): Content[] {
    const boundary = recoveryHistoryBoundary(
      this.history,
      this.completedToolCallIds,
    );
    const countAnchor =
      count === undefined
        ? this.history.length
        : effectiveHistoryEnd(this.history);
    const start =
      count === undefined
        ? boundary
        : Math.max(boundary, countAnchor - Math.max(0, count));
    // count limits meaningful history, not the notification/agent suffix.
    // Keep the full suffix: retry may pop it, so truncation would lose replay.
    //
    // 日本語
    // count は会話の履歴を制限します。末尾の通知やエージェントのメッセージには適用しません。
    // 末尾の関連メッセージはすべて保持します。再試行で取り除いた場合にも再生できるようにします。
    return this.history.slice(start).map(copyContentContainer);
  }

  /**
   * True for forked/speculative chats built by `createForkedChat` on the
   * parent's Config. They share the parent's ToolRegistry (and the single
   * SkillTool tracking instance) while rewriting only a copy of a parent
   * history slice, so their rewrites must not touch loaded-skill tracking —
   * only the chat owning the authoritative session may.
   *
   * 日本語
   * 親の Config 上で createForkedChat が作る分岐または先行実行のチャットでは true です。
   * 親の ToolRegistry と1つの SkillTool の追跡状態を共有しますが、親の履歴の一部のコピーだけを書き換えます。読み込み済みスキルの追跡状態を変更するのは、正式なセッションを所有するチャットだけです。
   */
  isForkedChat = false;

  /**
   * Reset both partial-push markers in lockstep. Every history-mutation
   * site uses this — single-field resets are a bug because the fields
   * are always paired by lifecycle.
   *
   * 日本語
   * 部分追加の2つの印を同時にリセットします。
   * 履歴を変更するすべての処理で使います。両方のライフサイクルは一致するため、片方だけをリセットすると正しく動きません。
   */
  private clearPendingPartialState(): void {
    this.pendingPartialAssistantTurnIndex = null;
    this.pendingPartialAssistantRecord = null;
  }

  private popPendingPartialAssistantTurn(): void {
    const idx = this.pendingPartialAssistantTurnIndex;
    if (idx === null) return;
    if (this.history.length > idx && this.history[idx]?.role === 'model') {
      this.history.splice(idx, 1);
    } else {
      debugLogger.warn(
        `[PARTIAL_POP] Splice skipped: idx=${idx}, ` +
          `historyLength=${this.history.length}, ` +
          `roleAtIdx=${this.history[idx]?.role ?? 'undefined'}`,
      );
    }
    this.clearPendingPartialState();
  }

  /**
   * Creates a new LlmChat instance.
   *
   *
   * 日本語
   * 新しい LlmChat インスタンスを作ります。
   * @param config - The configuration object.
   *
   * 設定オブジェクトです。
   * @param generationConfig - Optional generation configuration.
   *
   * 任意の生成設定です。
   * @param history - Optional initial conversation history.
   *
   * 任意の会話の初期履歴です。
   * @param chatRecordingService - Optional recording service. If provided, chat
   *   messages will be recorded.
   *
   * 任意の記録サービスです。渡すとチャットメッセージを記録します。
   * @param telemetryService - Optional UI telemetry service. When provided,
   *   prompt token counts are reported on each API response. Pass `undefined`
   *   for sub-agent chats to avoid overwriting the main agent's context usage.
   *
   * 任意の UI テレメトリーサービスです。渡すと API 応答ごとに入力トークン数を報告します。サブエージェントのチャットでは undefined を渡し、メインのコンテキスト使用量を上書きしないようにします。
   */
  constructor(
    private readonly config: Config,
    private generationConfig: GenerateContentConfig = {},
    private history: Content[] = [],
    private readonly chatRecordingService?: ChatRecordingService,
    private readonly telemetryService?: UiTelemetryService,
  ) {
    if (!chatRecordingService) {
      this.history = withoutCompactionTranscriptHint(history);
    }
    validateHistory(this.history);
    markCompressedHistory(this.history);
    this.redactApprovedPlansFromLoadedHistory();
    this.markToolResultsInjected(this.history);
    this.permissionContextEnabled = !!findLatestPermissionContext(this.history);
  }

  /**
   * Marks every provenance in `contents` as already reported, so the next
   * dispatch does not re-emit its `tool_result_injected` event. Callers hand
   * this only parts another chat already reported — loaded/restored history
   * and the speculation-accept replay. Results parked through `addHistory`
   * for a later turn have NOT been submitted yet and must stay unmarked, or
   * their one owed injection event is suppressed permanently.
   *
   * 日本語
   * contents 内の来歴をすべて報告済みとしてマークし、次のディスパッチで tool_result_injected のイベントを再発行しないようにします。
   * 別のチャットがすでに報告した parts だけを渡します。読み込み・復元した履歴や、先行実行を採用したときに再生する内容が対象です。後続のターン用に addHistory で保留した結果は未送信です。ここで印を付けると一度必要な挿入の通知が抑止されるため、印を付けずに残します。
   */
  markToolResultsInjected(contents: readonly Content[]): void {
    for (const content of contents)
      for (const part of content.parts ?? []) {
        const provenance = getToolOutputProvenance(part);
        if (provenance) this.injectedToolResults.add(provenance);
      }
  }

  enableManualPlanExitNotices(): void {
    this.manualPlanExitNoticesEnabled = true;
  }

  enablePermissionContext(): void {
    this.permissionContextEnabled = true;
  }

  /**
   * Identity of the currently active model route. Optional chaining keeps
   * partial Config test mocks (`{} as Config`) from throwing on count
   * reads/writes; a missing identity degrades to one stable key, i.e. no
   * route-change invalidation.
   *
   * 日本語
   * 現在有効なモデル経路の識別情報です。任意チェーンにより、部分的な Config のテスト用モック（{} as Config）でも件数の読み書きは例外になりません。
   * 識別情報がなければ単一の固定キーを使い、経路の変更による無効化は行いません。
   */
  private currentRouteKey(): string {
    return this.config.getModelRouteIdentity?.() ?? '';
  }

  private memorySnapshotsBecameVisible(visible: boolean): boolean {
    return (
      this.memorySnapshotsVisible !== true &&
      visible &&
      findLatestAutoMemorySnapshot(this.history) !== undefined
    );
  }

  /**
   * Make the single-slot token counters describe the route identified by
   * `targetRouteKey` (default: the active route). Counts recorded for a
   * different route must not anchor admission, output clamping, or
   * compression decisions for this one (`/model` switches rebuild the
   * content generator but keep this chat instance; #9454).
   *
   * The crossing is NON-DESTRUCTIVE (#9506): the current slots are
   * retained in {@link tokenCountsByRouteKey} under their own route key,
   * and the target's retained entry — if any — is adopted back into the
   * slots. Zeroing a foreign count outright let any foreign-route touch
   * between two turns destroy the value before the session-token-limit
   * gate (the only yield site of `SessionTokenLimitExceeded`) could read
   * it back keyed by its request route. With retention, a route with no
   * counts of its own still falls back to the history-walk estimate
   * (slots 0), with reactive overflow recovery as the safety net, while a
   * turn returning to a route that has counts reads the exact
   * API-reported values.
   *
   * Defaults to comparing against the ACTIVE route (lazy reads on the
   * getters). Send paths pass the route the upcoming request actually
   * targets so a foreign count cannot anchor that request's decisions even
   * when the active route owns it — e.g. an exact `\0` route selector, or
   * a non-exact send whose `model` param overrides the active model.
   *
   * The telemetry mirror is display-only state: it is resynchronized here
   * (adopted or zeroed alongside the slots), so between a `/model` switch
   * and the next chat touch the UI counters may briefly show the previous
   * route's counts. Decision paths never read the mirror, only the
   * route-aware chat getters above.
   *
   * 日本語
   * 単一の欄を使うトークンカウンターを、targetRouteKey の経路に合わせます。既定は現在の経路です。別経路の件数を、この経路の受け入れ、出力制限、圧縮の判断に使わないようにします。/model はコンテンツジェネレーターを組み直しても同じチャットを使い続けます（#9454）。
   * 経路を切り替えても件数は保持します（#9506）。現在の欄を元の経路キーで tokenCountsByRouteKey に保存し、対象の記録があれば欄へ戻します。以前は別経路を使っただけで元の値を0にしたため、次のセッションのトークン上限の判定が、要求の経路キーで値を読み戻せませんでした。その判定は SessionTokenLimitExceeded を返す唯一の箇所です。記録がない経路は、件数の欄を0として履歴の走査による推定に戻り、実際に超過したときの復旧で補います。記録のある経路へ戻るターンは API が報告した正確な値を読みます。
   * ゲッターで遅延して読む場合は、既定で現在の経路と比較します。送信する経路では、次の要求の実際の対象を渡します。厳密な \0 区切りの経路指定や、model 引数が現在のモデルを上書きする場合も、他方の経路の件数を判断に使いません。
   * テレメトリー側の値は表示専用です。ここで欄の値を引き継ぐか0にするのに合わせて同期します。/model で切り替えてからチャットを次に利用するまで、UI が一時的に前の経路の件数を表示することがあります。判断する処理は表示用の値を読まず、経路を考慮するチャットのゲッターを使います。
   */
  private adoptTokenCountsForRoute(targetRouteKey?: string): void {
    const memorySnapshotsVisible = Boolean(
      this.config.getAutoMemoryContext?.(),
    );
    if (this.memorySnapshotsBecameVisible(memorySnapshotsVisible)) {
      // A suppressed request cannot account for catalogs that are visible
      // again. Invalidate every route before adoption. The opposite flip
      // (visible -> suppressed) deliberately keeps the authoritative count:
      // it over-states by the retained snapshots the next request strips, but
      // that is the conservative direction for the output clamp and is
      // replaced by the next usage report, whereas discarding the anchor falls
      // back to a walk that under-counts by the full system/tool overhead.
      //
      // 日本語
      // 案内を省いた要求の報告値には、再び表示するカタログの分が含まれません。
      // 件数を引き継ぐ前に、すべての経路の件数を無効化します。
      // 逆に表示を省く場合は、報告された数を意図的に保持します。
      // 次の要求で取り除くスナップショットの分だけ、多く見積もります。
      // 出力制限には安全な方向であり、
      // 次の使用量の報告で置き換わります。報告値を破棄すると履歴の走査に戻り、
      // システムとツールの追加分をすべて見落とします。
      this.lastPromptTokenCount = 0;
      this.lastPromptTokenCountIsEstimated = false;
      this.lastOutputTokenCount = 0;
      this.lastCachedContentTokenCount = 0;
      this.tokenCountsByRouteKey.clear();
      this.telemetryService?.setLastPromptTokenCount(0);
      this.telemetryService?.setLastCachedContentTokenCount(0);
    }
    this.memorySnapshotsVisible = memorySnapshotsVisible;
    if (
      this.lastPromptTokenCount === 0 &&
      this.lastOutputTokenCount === 0 &&
      this.tokenCountsByRouteKey.size === 0
    ) {
      return;
    }
    // Resolve the active-route default only AFTER the zero-count fast path:
    // computing a route identity (SHA-256 digest + config lookups) on every
    // count read while both counts are 0 (and nothing is retained) would
    // defeat the guard above.
    //
    // 日本語
    // カウントがすべて0の場合の早期リターンの後に、現在の経路を解決します。
    // 保持した値がなく両方の件数が0でも、読み取りのたびに
    // SHA-256 の計算や設定の参照を行うと、
    // 先に戻って負荷を抑える効果がなくなります。
    targetRouteKey ??= this.currentRouteKey();
    if (this.tokenCountsRouteKey === targetRouteKey) {
      return;
    }
    const retained = this.tokenCountsByRouteKey.get(targetRouteKey);
    if (retained) {
      this.tokenCountsByRouteKey.delete(targetRouteKey);
      this.retainCurrentTokenCounts();
      debugLogger.debug(
        `[token-counts] restoring retained counts for route ${targetRouteKey}`,
      );
      this.lastPromptTokenCount = retained.promptTokenCount;
      this.lastPromptTokenCountIsEstimated =
        retained.promptTokenCountIsEstimated;
      this.lastOutputTokenCount = retained.outputTokenCount;
      this.lastCachedContentTokenCount = retained.cachedContentTokenCount;
      this.tokenCountsRouteKey = targetRouteKey;
      this.telemetryService?.setLastPromptTokenCount(retained.promptTokenCount);
      this.telemetryService?.setLastCachedContentTokenCount(
        retained.cachedContentTokenCount,
      );
      return;
    }
    debugLogger.debug(
      `[token-counts] route changed; retaining counts recorded for ` +
        `${this.tokenCountsRouteKey ?? 'unknown'} (now ${targetRouteKey})`,
    );
    this.retainCurrentTokenCounts();
    // Raw assignment on purpose: setLastPromptTokenCount would re-attribute
    // the zero slot to the ACTIVE route. The slot is attributed to the
    // TARGET route instead so it can never collide with the just-retained
    // entry (retained under the evicted slot's key, which differs from the
    // target) — a colliding key would make the next keyed read for the
    // retained route early-return the zero slot without consulting the map.
    //
    // 日本語
    // 意図的に直接代入します。setLastPromptTokenCount は、
    // 0の欄を現在のアクティブな経路に紐づけます。
    // 対象の経路に紐づけることで、いま退避した記録のキーと衝突しなくなります。
    // 退避した欄のキーは対象とは異なります。
    // 衝突すると、退避した経路をキーで読む次の呼び出しが、
    // マップを確認せず0の欄を返してしまいます。
    this.lastPromptTokenCount = 0;
    this.lastPromptTokenCountIsEstimated = false;
    this.lastOutputTokenCount = 0;
    this.lastCachedContentTokenCount = 0;
    this.tokenCountsRouteKey = targetRouteKey;
    // Keep the telemetry mirror in sync, or the UI context counters
    // and compression banners keep reading the foreign count. The cached
    // content count belongs to the same foreign route's last response.
    //
    // 日本語
    // テレメトリーの表示用の値も同期します。
    // そうしなければ UI のコンテキスト件数や圧縮の通知が、別経路の件数を表示し続けます。
    // キャッシュ済みのコンテンツの件数も、同じ別経路の直近の応答に属します。
    this.telemetryService?.setLastPromptTokenCount(0);
    this.telemetryService?.setLastCachedContentTokenCount(0);
  }

  /**
   * Save the current slots into {@link tokenCountsByRouteKey} under their
   * owning route key so a later read keyed back to that route restores the
   * exact API-reported values. Zero slots carry nothing worth retaining;
   * the cached-content count is carried in the per-chat slot and retained
   * with it so a route switch cannot substitute another session's value.
   *
   * 日本語
   * 現在の欄を、所有している経路のキーで tokenCountsByRouteKey に保存します。他の処理が同じ経路をキーにして読み取ると、API の正確な報告値を復元できます。
   * 0だけの欄は保存しません。キャッシュ済みのコンテンツの数もチャットごとの欄に保持し、一緒に保存することで、経路の切り替えで別セッションの値に置き換わらないようにします。
   */
  private retainCurrentTokenCounts(): void {
    if (
      this.tokenCountsRouteKey === undefined ||
      (this.lastPromptTokenCount === 0 && this.lastOutputTokenCount === 0)
    ) {
      return;
    }
    if (this.tokenCountsByRouteKey.size >= MAX_RETAINED_ROUTE_COUNTS) {
      const oldestKey = this.tokenCountsByRouteKey.keys().next().value;
      if (oldestKey !== undefined) {
        this.tokenCountsByRouteKey.delete(oldestKey);
      }
    }
    this.tokenCountsByRouteKey.set(this.tokenCountsRouteKey, {
      promptTokenCount: this.lastPromptTokenCount,
      promptTokenCountIsEstimated: this.lastPromptTokenCountIsEstimated,
      outputTokenCount: this.lastOutputTokenCount,
      cachedContentTokenCount: this.lastCachedContentTokenCount,
    });
  }

  /**
   * Most recent prompt-token count reported by the model for *this* chat,
   * mirroring the value in {@link UiTelemetryService} for the main session.
   * Subagent chats have no telemetry service wired but still need a per-chat
   * count for compaction decisions, so this is always populated regardless
   * of whether the global telemetry is updated.
   *
   * 日本語
   * このチャットについて、モデルが最後に報告した入力トークン数です。メインセッションの UiTelemetryService にも同じ値を反映します。
   * サブエージェントのチャットはテレメトリーサービスを使いませんが、圧縮の判断には自身の件数が必要です。グローバルなテレメトリーの更新にかかわらず設定します。
   */
  getLastPromptTokenCount(targetRouteKey?: string): number {
    this.adoptTokenCountsForRoute(targetRouteKey);
    return this.lastPromptTokenCount;
  }

  /** Reads the active route's prompt count without mutating chat or telemetry state. （チャットやテレメトリーの状態を変更せず、現在の経路の入力トークン数を読み取ります。） */
  peekLastPromptTokenCount(): number {
    if (
      (this.lastPromptTokenCount === 0 &&
        this.tokenCountsByRouteKey.size === 0) ||
      this.memorySnapshotsBecameVisible(
        Boolean(this.config.getAutoMemoryContext?.()),
      )
    ) {
      return 0;
    }
    const routeKey = this.currentRouteKey();
    return routeKey === this.tokenCountsRouteKey
      ? this.lastPromptTokenCount
      : (this.tokenCountsByRouteKey.get(routeKey)?.promptTokenCount ?? 0);
  }

  /** Previous model-response tokens used by the next prompt estimate. （次の入力の推定に使う、前のモデル応答のトークン数です。） */
  getLastOutputTokenCount(): number {
    this.adoptTokenCountsForRoute();
    return this.lastOutputTokenCount;
  }

  /**
   * Most recent cached-content token count reported by the model for *this*
   * chat. Prefer this over {@link UiTelemetryService} in multi-session
   * daemons (#12047).
   *
   * 日本語
   * このチャットについて、モデルが最後に報告したキャッシュ済みコンテンツのトークン数です。
   * 複数セッションを持つデーモンでは UiTelemetryService よりこちらを使います（#12047）。
   */
  getLastCachedContentTokenCount(targetRouteKey?: string): number {
    this.adoptTokenCountsForRoute(targetRouteKey);
    return this.lastCachedContentTokenCount;
  }

  /**
   * Builds request contents for the content generator without deep-cloning the
   * whole chat history. This is an internal hot path: long sessions can make a
   * full `structuredClone` larger than the remaining V8 heap headroom.
   *
   * Public history readers still use {@link getHistory}, which returns a
   * defensive deep copy for caller mutation safety.
   *
   * 日本語
   * チャット履歴全体を深く複製せず、コンテンツジェネレーター用の要求を組み立てます。
   * 頻繁に通る内部経路です。長いセッションでは structuredClone が V8 の残りヒープを超える場合があります。
   * 外部の呼び出し側が履歴を読む場合は、引き続き getHistory を使います。呼び出し元の変更が元の履歴に影響しないよう、深くコピーして返します。
   */
  private getRequestHistory(
    currentUserContent?: Content,
    history = this.history,
  ): Content[] {
    const curatedHistory = extractCuratedHistory(
      this.config.getAutoMemoryContext?.()
        ? history
        : withoutAutoMemorySnapshots(history),
    );
    const { maxRecentImages, imagePayloadThreshold } = resolveCompactionTuning(
      this.config.getChatCompression(),
    );
    let replaced: ReturnType<typeof replaceImagePayloadsInPlace> = [];
    if (countAllInlineImages(curatedHistory) >= imagePayloadThreshold) {
      const skipEntry = currentUserContent
        ? curatedHistory.find(
            (c) =>
              c === currentUserContent ||
              (c.role === 'user' &&
                currentUserContent.parts?.some((p) => c.parts?.includes(p))),
          )
        : undefined;
      replaced = replaceImagePayloadsInPlace(
        curatedHistory,
        this.imagePayloadStore,
        skipEntry,
      );
    }
    const requestHistory = curatedHistory.map(copyContentContainer);
    const reattachParts = buildReattachParts(
      replaced,
      maxRecentImages,
      requestHistory,
      this.imagePayloadStore,
    );
    if (reattachParts.length > 0) {
      const last = requestHistory.at(-1);
      if (last?.role === 'user') {
        last.parts = [...(last.parts ?? []), ...reattachParts];
      } else {
        requestHistory.push({ role: 'user', parts: reattachParts });
      }
    }
    return requestHistory;
  }

  private getRequestHistoryForRoute(
    currentUserContent: Content | undefined,
    supportedModalities: InputModalities,
    retainMemorySnapshot = true,
  ): Content[] {
    const catalog = this.config.getAutoMemoryContext?.() ?? '';
    const snapshot = getAutoMemorySnapshot(this.history, catalog);
    const permissionSnapshot = this.permissionContextEnabled
      ? getPermissionContextSnapshot(
          this.history,
          this.config.getApprovalMode(),
        )
      : undefined;
    // A request-only recovery catalog replaces, rather than follows, stale snapshots.
    //
    // 日本語
    // 復旧リクエスト専用のカタログは、古いスナップショットの後ろに追加せず、置き換えます。
    let history = !snapshot
      ? this.history
      : retainMemorySnapshot
        ? [...this.history]
        : withoutAutoMemorySnapshots(this.history);
    if (permissionSnapshot) {
      if (history === this.history) history = [...history];
      appendPermissionContext(history, permissionSnapshot);
    }
    if (snapshot && retainMemorySnapshot) {
      appendAutoMemorySnapshot(history, snapshot);
    }
    const request = slimCompactionInput(
      this.getRequestHistory(currentUserContent, history),
      supportedModalities,
    ).slimmedHistory;
    if (permissionSnapshot && retainMemorySnapshot) {
      this.history = history;
      this.chatRecordingService?.recordPermissionContextSnapshot(
        permissionSnapshot,
      );
      this.unaccountedContextSnapshots.add(permissionSnapshot);
    }
    if (snapshot && retainMemorySnapshot) {
      this.history = history;
      this.chatRecordingService?.recordMemoryCatalogSnapshot(snapshot);
      this.unaccountedContextSnapshots.add(snapshot);
    }
    // Recovery controls are removed after continuation and cannot own a durable snapshot.
    //
    // 日本語
    // 復旧用の情報は継続後に取り除くため、永続的なスナップショットを所有できません。
    const withCatalog =
      snapshot && !retainMemorySnapshot
        ? appendAutoMemoryContext(request, catalog)
        : request;
    // Every user entry in this request copy is reordered the same way, so an
    // entry's wire shape does not depend on its position; stored history keeps
    // the shape the transcript and resume read.
    //
    // 日本語
    // 要求にコピーしたユーザー項目は、すべて同じ規則で並べ替えます。
    // 送信形式が項目の位置に左右されないようにします。
    // 保存する履歴は、トランスクリプトと再開処理が読む形式を保持します。
    return currentUserContent
      ? movePromptContextAheadOfUserText(withCatalog)
      : withCatalog;
  }

  /**
   * Seed the last-prompt-token-count for chats created with inherited
   * history (forks, subagents, speculation). Without this, the auto-compress
   * threshold check sees `0` and refuses to compress — so the first API call
   * can 400 from oversized history. Callers pass the parent chat's
   * `getLastPromptTokenCount()` here. This also clears any remembered
   * previous-response output and cached-content token counts because the
   * seeded prompt count comes from a different chat instance and should not
   * inherit this chat's last response metadata.
   *
   * 日本語
   * 分岐、サブエージェント、先行実行など、履歴を継承したチャットの直近入力トークン数を初期化します。
   * 初期化しないと自動圧縮は0と判断して動かず、引き継いだ履歴が大きい場合は最初の API 呼び出しが400になる可能性があります。親のチャットの getLastPromptTokenCount() を渡します。
   * 別のチャットから得た入力件数に、このチャットの直近応答のメタデータを混ぜないよう、保持していた以前の出力とキャッシュ済みコンテンツの件数も消去します。
   */
  setLastPromptTokenCount(count: number, isEstimated = false): void {
    this.toolBudgetUsageAnchor = undefined;
    this.unaccountedContextSnapshots = new WeakSet<Part>();
    this.memorySnapshotsVisible = Boolean(this.config.getAutoMemoryContext?.());
    this.lastPromptTokenCount = count;
    this.lastPromptTokenCountIsEstimated = isEstimated;
    this.lastOutputTokenCount = 0;
    this.lastCachedContentTokenCount = 0;
    this.telemetryService?.setLastCachedContentTokenCount(0);
    this.tokenCountsRouteKey = this.currentRouteKey();
    // A fresh count supersedes anything this route retained while another
    // route owned the slots. Without the delete this writer alone among the
    // count writers would leave an entry for tokenCountsRouteKey behind,
    // breaking the map's documented invariant (#9506).
    //
    // 日本語
    // 新しい件数は、この経路が別の経路に欄を譲っている間に保存した値に優先します。
    // 削除しないと、この書き込みだけがほかのカウンター更新と異なり、
    // tokenCountsRouteKey と同じ経路の項目を残します。
    // これはマップの条件に反します（#9506）。
    this.tokenCountsByRouteKey.delete(this.tokenCountsRouteKey);
  }

  isLastPromptTokenCountEstimated(): boolean {
    this.adoptTokenCountsForRoute();
    return this.lastPromptTokenCountIsEstimated;
  }

  private promptCountIsEstimateDerived(): boolean {
    return (
      this.lastPromptTokenCount === 0 || this.lastPromptTokenCountIsEstimated
    );
  }

  /**
   * Seed the restored prompt and previous-response output token counts in one
   * step. Resume restores chat history plus both counters and their provenance
   * from the same checkpoint, so callers must avoid the normal
   * setLastPromptTokenCount() clearing behavior.
   *
   * 日本語
   * 復元した入力トークン数と前回応答の出力トークン数を、一度に設定します。
   * 再開は同じチェックポイントから履歴、両方の件数、その根拠を戻すので、通常の setLastPromptTokenCount() の消去処理を避ける必要があります。
   */
  seedResumeTokenCounts(
    promptTokenCount: number,
    outputTokenCount: number,
    isEstimated = false,
  ): void {
    this.toolBudgetUsageAnchor = undefined;
    this.unaccountedContextSnapshots = new WeakSet<Part>();
    // Usage saved with legacy memory on already counts visible snapshots. The
    // rare suppressed-at-save resume relies on the pad and reactive recovery.
    //
    // 日本語
    // 従来のメモリーを有効にして保存した使用量には、表示済みのスナップショットが含まれています。
    // 保存時に案内を省いていたまれな場合は、推定の余裕と、実際の超過からの復旧で補います。
    this.memorySnapshotsVisible = Boolean(this.config.getAutoMemoryContext?.());
    this.lastPromptTokenCount = Number.isFinite(promptTokenCount)
      ? Math.max(0, promptTokenCount)
      : 0;
    this.lastPromptTokenCountIsEstimated = isEstimated;
    this.lastOutputTokenCount = Number.isFinite(outputTokenCount)
      ? Math.max(0, outputTokenCount)
      : 0;
    // Attribute the seeded counts to the active route so a model switch
    // after resume invalidates them like any API-reported count. (Detecting
    // a route that already differed at save time requires persisting route
    // identity in the session transcript; tracked as a follow-up to #9454.)
    //
    // 日本語
    // 復元した件数を現在の経路に紐づけます。
    // 再開後にモデルを切り替えたとき、ほかの API の報告値と同じように無効化されます。
    // 保存時点ですでに経路が異なっていた場合の検出には、セッションのトランスクリプトに
    // 経路の識別情報を保存する必要があります。#9454 の後続課題です。
    this.tokenCountsRouteKey = this.currentRouteKey();
    // A fresh seed supersedes any count this route retained while another
    // route owned the slots (#9506).
    //
    // 日本語
    // 新しく設定した件数は、別の経路が欄を所有している間に
    // この経路が保持した件数に優先します（#9506）。
    this.tokenCountsByRouteKey.delete(this.tokenCountsRouteKey);
  }

  /**
   * Attempt to compress this chat's history.
   *
   * Returns the compression info regardless of outcome. On a successful
   * compaction (`COMPRESSED`), this method has already mutated the chat's
   * history, recorded the event to `chatRecordingService` (if wired and
   * unless `options.deferChatCompressionRecord` is set), and updated both
   * the per-chat token count and (when wired) the global telemetry singleton.
   * Deferred callers are responsible for recording after their own
   * post-compression guards pass.
   *
   * 日本語
   * このチャットの履歴の圧縮を試みます。
   * 結果にかかわらず、圧縮の情報を返します。COMPRESSED で成功した時点で、このメソッドがチャット履歴とチャットごとのトークン数を更新し、接続済みであればグローバルのテレメトリーにも反映しています。chatRecordingService が接続され、options.deferChatCompressionRecord が未設定なら、圧縮を記録します。記録を後回しにした呼び出し側は、独自の圧縮後の確認を通過してから記録します。
   */
  async tryCompress(
    promptId: string,
    force = false,
    signal?: AbortSignal,
    options?: TryCompressOptions,
  ): Promise<ChatCompressionInfo> {
    // Counts from a pre-switch route must not anchor compression admission
    // or sizing for this route (#9454). In-send callers pass the request
    // route so the adoption never re-adopts the active route's retained
    // counts mid-send (#9506).
    //
    // 日本語
    // 切り替え前の経路の件数を、現在の経路の圧縮の可否や
    // サイズの決定に使わないようにします（#9454）。送信中に呼ぶ場合は要求の経路を渡し、
    // 現在の経路に保存されていた件数を
    // 送信途中にふたたび採用しないようにします（#9506）。
    this.adoptTokenCountsForRoute(options?.requestRouteKey);

    const originalTokenCountOverride = options?.originalTokenCountOverride;
    // Provenance follows the count source selected for THIS attempt, not
    // which inputs merely happen to be present:
    // - an override is authoritative only when it carries a provider-reported
    //   count (reactive overflow `actualTokens`); limit/config/default
    //   fallbacks stay estimated;
    // - a caller-precomputed effective count (auto-compaction / hard-tier
    //   rescue) always folds in locally estimated parts (pending user
    //   message, previous output), so it stays estimated even when the
    //   stored baseline came from the API;
    // - otherwise the count is the stored lastPromptTokenCount and inherits
    //   the provenance tracked for it.
    //
    // 日本語
    // 件数の根拠は、この試行が実際に選んだ情報源で決まります。
    // 入力にたまたま渡された値で決めることはありません。
    // - 上書きが確定値になるのは、プロバイダーが報告した件数を持つ場合だけです。
    // 実際の超過時の actualTokens が該当します。上限、設定、既定値での
    // フォールバックは推定値です。
    // - 自動圧縮や上限超過からの救済で、呼び出し側が実質の件数を計算した場合、
    // 保留中のユーザーメッセージと前回の出力など、ローカルの推定値を含みます。
    // 保存した基準値を API から得た場合も、
    // 全体は推定値として扱います。
    // - それ以外の場合は保存済みの lastPromptTokenCount を使い、
    // その値と一緒に追跡している根拠を引き継ぎます。
    const originalTokenCountIsEstimated =
      originalTokenCountOverride !== undefined
        ? originalTokenCountOverride.isEstimated
        : options?.precomputedEffectiveTokens !== undefined ||
          this.promptCountIsEstimateDerived();
    const originalTokenCount =
      originalTokenCountOverride !== undefined
        ? originalTokenCountOverride.count
        : originalTokenCountIsEstimated
          ? (options?.precomputedEffectiveTokens ??
            estimateContentTokens(
              options?.pendingUserMessage
                ? [...this.getHistoryShallow(true), options.pendingUserMessage]
                : this.getHistoryShallow(true),
              resolveSlimmingConfig(this.config.getChatCompression())
                .imageTokenEstimate,
            ))
          : this.lastPromptTokenCount;
    debugLogger.debug(
      `[compaction] token-count provenance: prompt_id=${promptId}, ` +
        `originalTokenCount=${originalTokenCount}, ` +
        `estimated=${originalTokenCountIsEstimated}`,
    );
    const service = new ChatCompressionService();
    const { newHistory, info } = await service.compress(this, {
      promptId,
      force,
      config: this.config,
      consecutiveFailures: this.consecutiveFailures,
      originalTokenCount,
      unaccountedOutputTokens:
        !originalTokenCountIsEstimated &&
        originalTokenCountOverride === undefined
          ? this.lastOutputTokenCount
          : 0,
      pendingUserMessage: options?.pendingUserMessage,
      precomputedEffectiveTokens: options?.precomputedEffectiveTokens,
      observedServerCeiling: options?.observedServerCeiling,
      observedServerCeilingKind: options?.observedServerCeilingKind,
      requestRouteKey: options?.requestRouteKey,
      requestGenerationConfig: options?.requestGenerationConfig,
      trigger: options?.trigger,
      customInstructions: options?.customInstructions,
      requestPayloadTooLarge: options?.requestPayloadTooLarge,
      signal,
      restoreRecentFiles: this.compressionObserverOptions?.restoreRecentFiles,
      getExistingTranscriptPath:
        this.chatRecordingService && !this.isForkedChat
          ? async () => this.chatRecordingService?.getExistingTranscriptPath?.()
          : undefined,
    });
    // The service owns the compression outcome; LlmChat owns the input
    // provenance. Expose it so UIs can mark estimated banner numbers
    // instead of presenting cross-path scale changes as lost context
    // (#9309).
    //
    // 日本語
    // 圧縮結果はサービスが管理し、入力の件数の根拠は LlmChat が管理します。
    // UI に根拠を渡して、通知上の推定値に印を付け、
    // 経路の違いによる見積もりの変化を、コンテキストの消失と誤解しないようにします。
    info.originalTokenCountIsEstimated = originalTokenCountIsEstimated;

    // ChatCompressionService reads the keyless count getters, which adopt
    // the ACTIVE route — flipping the slots away from the request route
    // adopted above whenever the two differ (non-exact override sends).
    // Re-adopt the request route so neither the COMPRESSED stamp below nor
    // the caller's post-compression sizing anchors on the flipped
    // attribution (#9506).
    //
    // 日本語
    // ChatCompressionService は経路キーを渡さないゲッターを使い、アクティブな経路の件数を読み込みます。
    // 要求の経路とアクティブな経路が異なる場合、
    // 上で採用した要求の経路から欄が切り替わります。厳密な経路指定でないモデルの上書きが該当します。
    // 要求の経路を採用し直し、下の COMPRESSED の記録と
    // 呼び出し元の圧縮後のサイズの計算が
    // 切り替わった経路の件数を基準にしないようにします（#9506）。
    this.adoptTokenCountsForRoute(options?.requestRouteKey);

    if (info.compressionStatus === CompressionStatus.COMPRESSED && newHistory) {
      // ChatCompressionService owns provenance. Keep a conservative fallback
      // for older/custom implementations that omit the field, but preserve an
      // explicit authoritative `false`.
      //
      // 日本語
      // 件数の根拠は ChatCompressionService が管理します。
      // このフィールドがない従来版や独自実装では安全側の値を使い、
      // 確定値であることを明示する false はそのまま保持します。
      info.newTokenCountIsEstimated ??= true;
      if (!options?.deferChatCompressionRecord) {
        // Resume replaces history with this snapshot, so include the pending
        // question and do not share the live array mutated later in the turn.
        //
        // 日本語
        // 再開は履歴全体をこのスナップショットで置き換えるため、
        // 保留中の質問も含めます。後でターン中に書き換える配列は共有しません。
        await this.recordCompression({
          info,
          compressedHistory: options?.pendingUserMessage
            ? [...newHistory, options.pendingUserMessage]
            : newHistory,
          summaryPrefixLength: info.summaryPrefixLength ?? newHistory.length,
          completedToolCallIds: this.completedToolCallIds,
        });
      }
      this.setHistory(newHistory, this.completedToolCallIds);
      debugLogger.debug('[FILE_READ_CACHE] clear after auto tryCompress');
      this.config.getFileReadCache().clear();
      try {
        await this.config.getExecutionEnvironment?.()?.invalidateReadCache();
      } catch (error) {
        debugLogger.warn(
          'Execution cache invalidation after compression failed',
          error,
        );
      }
      // Compression rewrote the shared history every retained entry sizes,
      // so ALL retained counts are stale — not just the current route's.
      // Drop them, or a later keyed read adopts a pre-compression count and
      // the session-token-limit gate blocks a prompt that fits the
      // compressed history (#9506).
      //
      // 日本語
      // 圧縮で、退避した全件数が共通して対象にする履歴を書き換えました。
      // 現在の経路に限らず、保存した件数はすべて古くなります。
      // 破棄しなければ、次の経路キーによる読み取りが圧縮前の値を採用し、
      // セッションのトークン上限の判定が、
      // 圧縮済みの履歴に収まるプロンプトを拒否します（#9506）。
      this.tokenCountsByRouteKey.clear();
      // Loaded-skill tracking was conservatively cleared by the setHistory
      // above — no second sync here.
      //
      // 日本語
      // 上の setHistory が、安全のため読み込み済みスキルの追跡を消去しています。
      // ここで二度同期する必要はありません。
      this.setLastPromptTokenCount(
        info.newTokenCount,
        info.newTokenCountIsEstimated,
      );
      // setLastPromptTokenCount re-keyed the fresh count to the ACTIVE
      // route, but in-send callers compress for the REQUEST route: the
      // session-token-limit gate reads by that key (client.ts's sole
      // SessionTokenLimitExceeded yield site), and a request that ends
      // without a usage report (abort, 400 — the reactive-overflow path
      // exists for exactly those) never stamps a count of its own. Re-key
      // the fresh count to the request route, retaining it under the
      // active key first: the compressed history is shared, so the count
      // must anchor BOTH routes' next gate reads (#9506).
      //
      // 日本語
      // setLastPromptTokenCount は新しい件数をアクティブな経路へ紐づけます。
      // 送信中の呼び出し側は、実際の要求の経路向けに圧縮します。
      // セッションのトークン上限は要求の経路のキーで読み取ります。
      // client.ts で SessionTokenLimitExceeded を返す唯一の箇所です。
      // 中断や400などで使用量を報告せず終わった要求は、
      // 自分の件数を記録しません。実際の超過からの復旧はこの場合に対応します。
      // 先にアクティブなキーで新しい件数を保存し、その後で要求の経路へ紐づけます。
      // 圧縮後の履歴は共有しているため、どちらの経路も次の判定では
      // この件数を基準にする必要があります（#9506）。
      if (
        options?.requestRouteKey &&
        this.tokenCountsRouteKey !== options.requestRouteKey
      ) {
        this.retainCurrentTokenCounts();
        this.tokenCountsRouteKey = options.requestRouteKey;
        // Same invariant as the other count writers: the fresh count
        // supersedes anything the request route retained.
        //
        // 日本語
        // ほかの件数更新と同様に、
        // 新しい件数を、要求の経路に退避していた値より優先します。
        this.tokenCountsByRouteKey.delete(options.requestRouteKey);
      }
      this.telemetryService?.setLastPromptTokenCount(info.newTokenCount);
      // Reset the consecutive-failure counter on success so a forced /compress
      // (or any successful compaction) recovers a chat whose breaker had
      // tripped.
      //
      // 日本語
      // 成功時は連続失敗数をリセットします。
      // 強制の /compress や他の圧縮に成功すると、
      // 自動圧縮が止まっていたチャットでも再び動きます。
      this.consecutiveFailures = 0;
      this.hardRescueFailureCount = 0;
    } else if (isCompressionFailureStatus(info.compressionStatus)) {
      // Track failed attempts (only count if not forced) so we stop spending
      // compression-API calls on a chat that can't shrink after
      // MAX_CONSECUTIVE_FAILURES strikes in a row.
      //
      // 日本語
      // 強制でない失敗だけを数えます。
      // 履歴を縮められないチャットで MAX_CONSECUTIVE_FAILURES 回連続で失敗した場合、
      // 圧縮 API を呼び続けないようにします。
      if (!force) {
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          debugLogger.warn(
            `[compaction] circuit breaker tripped after ${this.consecutiveFailures} consecutive failures (cheap-gate path); auto-compaction will NOOP until a successful force compaction resets the counter.`,
          );
        }
      }
    }

    return info;
  }

  /**
   * Fast, rule-based compression without any LLM side-query.
   *
   * Force-runs microcompaction (clear old tool results + media, keep recent N)
   * then strips thinking parts from all model turns.
   *
   * 日本語
   * LLM の補助クエリなしで、ルールに基づいて高速に圧縮します。
   * 小規模な圧縮を強制実行して古いツール結果とメディアを消し、直近のN件を残します。その後、すべてのモデルターンから思考の parts を除きます。
   */
  compressFast(): {
    info: ChatCompressionInfo;
    microcompactMeta?: MicrocompactMeta;
  } {
    // A pre-switch route's count must not anchor fast-compression sizing
    // for the active route (#9454).
    //
    // 日本語
    // 高速圧縮のサイズ決定でも、切り替え前の件数を
    // アクティブな経路の基準にしないようにします（#9454）。
    this.adoptTokenCountsForRoute();
    // Use the same estimator on both sides so the NOOP gate compares
    // apples to apples. The API-authoritative lastPromptTokenCount is
    // then adjusted by the estimated delta — never replaced wholesale.
    //
    // 日本語
    // NOOP の判定で同じ基準を比較するため、前後の両方で同じ推定関数を使います。
    // その後、API の報告値である lastPromptTokenCount は
    // 推定値の差分だけ調整し、丸ごと置き換えることはしません。
    const beforeEstimate = estimateContentTokens(this.history);
    const projectRoot = this.config.getProjectRoot();
    const targetDir = this.config.getTargetDir?.() ?? projectRoot;
    const owner = this.config.getProjectMemoryOwner?.();

    // Step 1: force microcompaction (clear old tool results + media)
    //
    // 日本語
    // 手順1。小規模な圧縮を強制し、古いツール結果とメディアを消去します。
    const mcResult = microcompactHistory(
      this.history,
      null,
      this.config.getClearContextOnIdle(),
      {
        force: true,
        preserveReadFileResult: (filePath) =>
          isManagedMemoryPath(filePath, projectRoot, targetDir, owner),
      },
    );
    const mcMeta = mcResult.meta;

    // Step 2: strip thinking parts from model turns
    //
    // 日本語
    // 手順2。モデルのターンから思考の parts を取り除きます。
    const newHistory = mcResult.history
      .map((c) => (c.role === 'model' ? stripThoughtPartsFromContent(c) : c))
      .filter((c): c is Content => c !== null);

    const afterEstimate = estimateContentTokens(newHistory);

    if (afterEstimate >= beforeEstimate) {
      const apiBaseline = this.lastPromptTokenCount || beforeEstimate;
      return {
        info: {
          originalTokenCount: apiBaseline,
          newTokenCount: apiBaseline,
          originalTokenCountIsEstimated: this.promptCountIsEstimateDerived(),
          compressionStatus: CompressionStatus.NOOP,
        },
      };
    }

    const reduction = beforeEstimate - afterEstimate;
    const apiBaseline = this.lastPromptTokenCount || beforeEstimate;
    const baselineIsEstimated = this.promptCountIsEstimateDerived();
    const adjustedTokenCount = Math.max(0, apiBaseline - reduction);

    debugLogger.debug(
      `[compaction] fast token-count provenance: ` +
        `originalTokenCount=${apiBaseline}, estimated=${baselineIsEstimated}`,
    );

    const info: ChatCompressionInfo = {
      originalTokenCount: apiBaseline,
      newTokenCount: adjustedTokenCount,
      originalTokenCountIsEstimated: baselineIsEstimated,
      newTokenCountIsEstimated: true,
      compressionStatus: CompressionStatus.COMPRESSED,
      triggerReason: 'manual',
    };

    this.chatRecordingService?.recordChatCompression({
      info,
      compressedHistory: newHistory,
      summaryPrefixLength:
        getStartupContextLength(newHistory, { includeCompressed: true }) ||
        undefined,
      completedToolCallIds: this.completedToolCallIds,
    });
    logChatCompression(
      this.config,
      makeChatCompressionEvent({
        tokens_before: info.originalTokenCount,
        tokens_after: info.newTokenCount,
      }),
    );
    this.setHistory(newHistory, this.completedToolCallIds);
    this.lastPromptTokenCount = adjustedTokenCount;
    this.lastPromptTokenCountIsEstimated = true;
    this.lastCachedContentTokenCount = 0;
    this.tokenCountsRouteKey = this.currentRouteKey();
    // Fast compression rewrote the shared history every retained entry
    // sizes, so ALL retained counts are stale — the other routes' entries
    // describe the same pre-compression history (#9506).
    //
    // 日本語
    // 高速圧縮も、退避した全件数が対象とする共有の履歴を書き換えます。
    // ほかの経路の件数も同じ圧縮前の履歴を表すため、
    // 退避した件数はすべて無効になります（#9506）。
    this.tokenCountsByRouteKey.clear();
    this.telemetryService?.setLastPromptTokenCount(adjustedTokenCount);
    this.telemetryService?.setLastCachedContentTokenCount(0);
    this.consecutiveFailures = 0;

    return { info, microcompactMeta: mcMeta };
  }

  setSystemInstruction(sysInstr: string) {
    if (this.generationConfig.systemInstruction !== sysInstr) {
      this.toolBudgetUsageAnchor = undefined;
      this.toolBudgetFixedInputVersion++;
    }
    this.generationConfig.systemInstruction = sysInstr;
  }

  setSystemInstructionResolver(resolver: (model: string) => string): void {
    this.systemInstructionResolver = resolver;
  }

  private resolveSystemInstruction(model: string): string {
    const instruction = this.systemInstructionResolver!(model);
    return this.sessionStartContext
      ? stripTrailingSessionStartContextBlock(instruction) +
          buildSessionStartContextBlock(this.sessionStartContext)
      : instruction;
  }

  private prepareRequestParams(
    model: string,
    params: SendMessageParameters,
    generation: ContentGeneratorConfig | undefined,
    hasExplicitInstruction = Object.hasOwn(
      params.config ?? {},
      'systemInstruction',
    ),
  ): SendMessageParameters {
    if (!this.systemInstructionResolver || hasExplicitInstruction) {
      return params;
    }
    try {
      return {
        ...params,
        config: {
          ...params.config,
          systemInstruction: this.resolveSystemInstruction(
            getSystemPromptModel(generation ?? {}, model),
          ),
        },
      };
    } catch (cause) {
      throw new LlmRequestPreparationError(cause);
    }
  }

  private trackRequestSystemInstruction(
    instruction: GenerateContentConfig['systemInstruction'],
  ): void {
    if (!isDeepStrictEqual(this.requestSystemInstruction, instruction)) {
      this.toolBudgetUsageAnchor = undefined;
      this.toolBudgetFixedInputVersion++;
      this.requestSystemInstruction = structuredClone(instruction);
    }
  }

  setSessionStartContext(extraInstruction: string) {
    const trimmed = extraInstruction.trim();
    if (!trimmed) {
      return;
    }
    this.sessionStartContext = trimmed;

    const current = this.generationConfig.systemInstruction;
    let baseInstruction = '';
    if (typeof current === 'string') {
      baseInstruction = stripTrailingSessionStartContextBlock(current);
    } else if (current) {
      baseInstruction = getCustomSystemPrompt(current);
      baseInstruction = stripTrailingSessionStartContextBlock(baseInstruction);
    }
    const contextBlock = buildSessionStartContextBlock(trimmed);
    this.setSystemInstruction(`${baseInstruction}${contextBlock}`);
  }

  applySessionStartContext(
    extraInstruction: string,
    _source: SessionStartSource,
  ): void {
    const trimmed = extraInstruction.trim();
    if (!trimmed) {
      return;
    }

    this.setSessionStartContext(trimmed);
  }

  /**
   * Sends a message to the model and returns the response in chunks.
   *
   *
   * 日本語
   * メッセージをモデルへ送り、応答をチャンクごとに返します。
   * @remarks
   * This method will wait for the previous message to be processed before
   * sending the next message.
   *
   *
   * 次のメッセージを送る前に、前のメッセージの処理が終わるまで待ちます。
   * @see {@link Chat#sendMessage} for non-streaming method.
   * @param params - parameters for sending the message.
   *
   * メッセージを送るためのパラメーターです。
   * @return The model's response.
   *
   *
   * モデルの応答です。
   * @example
   * ```ts
   * const chat = ai.chats.create({model: 'gemini-2.0-flash'});
   * const response = await chat.sendMessageStream({
   * message: 'Why is the sky blue?'
   * });
   * for await (const chunk of response) {
   * console.log(chunk.text);
   * }
   * ```
   */
  async sendPreparedMessageStream(
    prepared: LlmPreparedRequest,
    promptId: string,
    signal: AbortSignal,
    onPreparedRequest?: LlmPreparedRequestCallback,
  ): Promise<AsyncGenerator<StreamEvent>> {
    signal.throwIfAborted();
    if (hasImagePayloadReferences(prepared.history))
      throw new LlmRequestPreparationError(
        'Saved image payloads are unavailable.',
      );
    return this.sendMessageStream(
      `${prepared.routeSelector}\0`,
      {
        message: [],
        config: { ...prepared.request.config, abortSignal: signal },
      },
      promptId,
      undefined,
      {
        preparedRequest: prepared,
        onPreparedRequest,
        retractDeliveredOutputOnRetry: true,
        disableModelFallbacks: true,
        // A prepared resume continues the live session turn, so it belongs to
        // the ledger's turn boundary like the interactive path.
        //
        // 日本語
        // 準備済みの再開は、進行中のセッションのターンを続けます。
        // 対話モードと同じように、台帳のターン境界の対象になります。
        isSessionTurn: true,
      },
    );
  }

  async sendMessageStream(
    model: string,
    params: SendMessageParameters,
    prompt_id: string,
    goalContext?: GoalTurnPermit,
    options?: LlmChatSendOptions,
  ): Promise<AsyncGenerator<StreamEvent>> {
    // After a Managed Runtime call ended without a known outcome, the model
    // must not continue: it could repeat a call that already took effect.
    //
    // 日本語
    // Managed Runtime の呼び出しが結果不明で終わった場合は、モデルを継続させません。
    // すでに反映された呼び出しを繰り返す可能性があるためです。
    const managedSessionBlock = this.config.getManagedSessionBlock?.();
    if (managedSessionBlock) throw managedSessionBlock;
    // Model health ledger (experimental, opt-in). The turn boundary runs once
    // per request here — not inside the fallback branch — so an explicit Retry
    // whose first request the primary serves still re-probes the fallbacks the
    // failed attempt consumed. Only session-turn sends (`isSessionTurn`, set by
    // `LlmClient`/`Turn`) participate: background operations (subagents, forked
    // queries, speculation, side queries, suggestions) share this Config but
    // leave the flag unset, so they neither rotate the live turn's key nor read
    // or write its marks, and keep the gate-off fallback behaviour.
    // Optional-chain the gate: partial Config mocks omit the new accessor, and
    // an absent gate must read as "off".
    //
    // 日本語
    // モデルの状態を記録する試験機能です。明示的に有効にした場合、ここで要求ごとにターン境界を一度処理します。
    // フォールバック分岐より先に処理するので、
    // 明示的な Retry でプライマリーが最初の要求に応答しても、
    // 以前の失敗で消費したフォールバックを調べ直します。
    // 対象は LlmClient または Turn が isSessionTurn を設定した、セッションターンの送信だけです。
    // サブエージェント、分岐クエリ、先行実行、補助クエリ、候補生成などは同じ Config を共有しますが、
    // フラグを設定しません。実行中のターンのキーや記録を読み書きせず、
    // 機能が無効な場合と同じフォールバックの挙動を維持します。
    // 部分的な Config のモックは新しいアクセサーを持たないため、任意チェーンで参照します。
    // アクセサーがなければ無効として扱います。
    const availability =
      options?.isSessionTurn &&
      this.config.isModelAvailabilityTrackingEnabled?.()
        ? this.config.getModelAvailabilityService()
        : undefined;
    if (availability) {
      availability.beginTurn(options?.ledgerTurnKey ?? prompt_id);
      if (options?.isExplicitRetry) {
        availability.resetTurn();
      }
    }
    const turnGoalContext = goalContext ? { ...goalContext } : undefined;
    const fullTurnRoute = model.endsWith('\0');
    const exactRoute = fullTurnRoute
      ? await this.config
          .getBaseLlmClient()
          .resolveForModel(model.slice(0, -1), { failClosed: true })
      : undefined;
    if (exactRoute) {
      model = exactRoute.model;
    }
    if (
      !exactRoute &&
      this.config.getCurrentAuthType?.() === AuthType.QWEN_SUBSCRIPTION &&
      !this.config.getContentGeneratorConfig() &&
      !new QwenSubscriptionSession().isSignedIn()
    ) {
      throw new Error(SUBSCRIPTION_SIGN_IN_REQUIRED_MESSAGE);
    }
    // Both arms are one call: for a non-exact send `exactRoute` is
    // undefined, and `resolvedModelIdentity`'s second parameter defaults to
    // `getContentGeneratorConfig()` — including when passed an explicit
    // undefined. Keeping a single call site means a future change to how
    // the request route is identified cannot drift between the arms.
    //
    // 日本語
    // 両方の経路で同じ呼び出しを使います。厳密な経路指定がない送信は exactRoute が undefined です。
    // resolvedModelIdentity の第2引数は、明示的に undefined を渡した場合も
    // getContentGeneratorConfig() が既定になります。
    // 呼び出し箇所を1つにすることで、将来経路の特定方法を変えても、
    // 両方で同じ規則が使われます。
    const requestRouteKey = this.config.getModelRouteIdentity(
      model,
      exactRoute?.contentGeneratorConfig,
    );
    // Counts recorded for a route other than this request's target must not
    // anchor its admission/clamp/compression decisions (#9454). Comparing
    // against the REQUEST route — resolved above — keeps an exact `\0`
    // route's decisions off the active route's counts, and a differing
    // `model` param gets its own identity instead of borrowing the active
    // route's. The crossing retains the current counts under their own
    // route key so a later turn back on that route restores them (#9506).
    //
    // 日本語
    // 要求の対象とは異なる経路で記録した件数を、
    // 受け入れ、出力上限、圧縮の判断に使わないようにします（#9454）。
    // 上で解決した要求の経路と比較し、厳密な \0 区切りの経路指定では
    // アクティブな経路の件数を使いません。
    // model の引数が異なる場合も、アクティブな経路の識別情報を借りず、
    // 独自の値を使います。切り替え前の件数は元の経路キーに保持し、
    // 同じ経路に戻る後続ターンで復元します（#9506）。
    this.adoptTokenCountsForRoute(requestRouteKey);
    const requestModalities =
      exactRoute?.contentGeneratorConfig.modalities ??
      this.config.getEffectiveInputModalities();

    await this.sendPromise;

    let streamDoneResolver: () => void;
    const streamDonePromise = new Promise<void>((resolve) => {
      streamDoneResolver = resolve;
    });
    this.sendPromise = streamDonePromise;

    // Clear any partial-push marker left over from a prior unretryable
    // break path — the marker is per-send; carrying it across sends
    // would let the next send's retry catch wrongly pop a now-valid
    // model entry sitting at the stale index. The deferred-record
    // stash gets the same per-send reset for the same reason: a
    // leftover from a prior unretryable break would otherwise get
    // appended to JSONL by THIS send's retry-loop flush, attaching
    // someone else's failed turn to this conversation.
    //
    // 日本語
    // 以前の再試行できない break で残った部分追加の印を消します。
    // 印は送信単位なので、次の送信まで残ると、
    // 再試行の catch が古いインデックスにある、
    // 現在は有効なモデル項目を誤って取り除きます。
    // 後で記録するために保持していた内容も、同じ理由で送信ごとにリセットします。
    // 以前の送信が再試行せず終了した際の内容が残ると、
    // 今回の再試行ループの書き出しで JSONL に追加され、
    // 別の失敗したターンが今回の会話に混ざります。
    this.clearPendingPartialState();

    let compressionInfo: ChatCompressionInfo;
    let requestContents: Content[];
    let userContentAdded = false;
    let manualPlanExitNoticeVersion: number | undefined;
    let manualPlanExitNoticeText: string | undefined;

    // Determine the ceiling for this turn's output request. The clamp below
    // (see clampOutputTokensToWindow) sizes the actual max_tokens to the room
    // left in the window, so output can never overflow the context limit and
    // compaction thresholds run against the FULL window — no output
    // reservation is subtracted (this replaces the #5957/#6266 reservation
    // machinery; see the max-tokens-window-clamp design doc).
    //
    // The ceiling is the explicit user/subagent value when one is set
    // (params.config.maxOutputTokens from subagents, samplingParams.max_tokens
    // or QWEN_CODE_MAX_OUTPUT_TOKENS from user config), else
    // defaultOutputCeiling(model) (the model's output limit clipped to
    // OUTPUT_TOKEN_CEILING).
    //
    // 日本語
    // このターンの出力要求の上限を決めます。
    // 下の clampOutputTokensToWindow は、実際の max_tokens をウィンドウの残りに合わせます。
    // 出力でコンテキストの上限を超えないため、
    // 圧縮のしきい値は出力分を差し引かず、ウィンドウ全体に適用します。
    // #5957 と #6266 の出力予約の仕組みを置き換えます。
    // max-tokens-window-clamp の設計文書を参照してください。
    //
    // ユーザーまたはサブエージェントが出力上限を明示した場合は、その値を使います。
    // サブエージェントは params.config.maxOutputTokens、
    // ユーザー設定は samplingParams.max_tokens または QWEN_CODE_MAX_OUTPUT_TOKENS を使います。
    // 指定がなければ defaultOutputCeiling(model) を使い、モデルの出力上限を所定の範囲に収めます。
    // 出力上限の範囲は OUTPUT_TOKEN_CEILING を参照してください。
    const cgConfigForThresholds =
      exactRoute?.contentGeneratorConfig ??
      this.config.getContentGeneratorConfig();
    const parsedEnvMaxTokensForClamp = parsePositiveIntegerEnvValue(
      process.env['QWEN_CODE_MAX_OUTPUT_TOKENS'],
    );
    const explicitOutputCeiling: number | undefined =
      params.config?.maxOutputTokens ??
      cgConfigForThresholds?.samplingParams?.max_tokens ??
      parsedEnvMaxTokensForClamp;
    const outputCeiling: number =
      explicitOutputCeiling ?? defaultOutputCeiling(model);
    // Declared at function level so the MAX_TOKENS escalation path inside
    // the generator closure can re-clamp against the same window and prompt
    // estimate.
    //
    // 日本語
    // 関数全体のスコープで宣言します。
    // ジェネレーターのクロージャー内で MAX_TOKENS を受けて上限を引き上げる場合も、
    // 同じウィンドウと入力の推定値で再計算するためです。
    const contextWindowForClamp =
      cgConfigForThresholds?.contextWindowSize ?? DEFAULT_TOKEN_LIMIT;
    let promptTokensForClamp = 0;

    const previousGenerationConfig = options?.preparedRequest
      ? this.generationConfig
      : undefined;
    let currentUserContent: Content | undefined;
    const callerParams = params;
    try {
      if (options?.preparedRequest) {
        const saved = options.preparedRequest;
        if (
          saved.request.model !== model ||
          saved.providerPin !==
            llmPreparedProviderPin(
              exactRoute?.contentGeneratorConfig ??
                this.config.getContentGeneratorConfig(),
            )
        )
          throw new LlmRequestPreparationError('Saved model route changed.');
        const history = cloneApiHistory(saved.history);
        markCompressedHistory(history, saved.contextPrefixLength);
        this.setHistory(history, saved.completedToolCallIds);
        this.generationConfig = structuredClone(saved.request.config);
        requestContents = structuredClone(saved.request.contents);
        currentUserContent = this.history.at(-1);
        promptTokensForClamp = saved.promptTokensForClamp;
        compressionInfo = {
          originalTokenCount: promptTokensForClamp,
          newTokenCount: promptTokensForClamp,
          compressionStatus: CompressionStatus.NOOP,
        };
      } else {
        params = this.prepareRequestParams(
          model,
          callerParams,
          cgConfigForThresholds,
        );
        this.trackRequestSystemInstruction(
          { ...this.generationConfig, ...params.config }.systemInstruction,
        );
        // The send-lock above is held but the generator's `finally` (which
        // resolves it) has not run yet. Any setup error before returning the
        // generator must release the lock or subsequent sends will block forever
        // at `await this.sendPromise`.
        // Build the user content BEFORE compression so the cheap-gate can size
        // the upcoming prompt — closes the "first send after inherited history"
        // gap where `lastPromptTokenCount === 0` and the gate would otherwise
        // see only the stale prior-turn count (0).
        //
        // 日本語
        // 上の送信ロックは取得済みですが、それを解放するジェネレーターの finally はまだ動いていません。
        // ジェネレーターを返す前に準備が失敗した場合も、
        // 送信ロックを解放します。解放しなければ、後続の送信は
        // await this.sendPromise でいつまでも待ちます。
        // 圧縮の前にユーザーの内容を組み立て、簡易判定で次の入力の大きさを見積もります。
        // これにより、履歴を引き継いだ最初の送信で
        // lastPromptTokenCount === 0 のときも、
        // 簡易判定は古い件数の0だけを参照せずに済みます。
        let userContent = createUserContent(params.message);
        // Restored responses have no original-size provenance. Never infer it from a preview.
        //
        // 日本語
        // 復元した応答には、元の大きさを示す情報がありません。プレビューから元の値を推定しないようにします。
        userContent = {
          ...userContent,
          parts: userContent.parts?.map((part) =>
            part.functionResponse && !getToolOutputProvenance(part)
              ? attachToolOutputProvenance([part], {
                  callId: part.functionResponse.id ?? '',
                  toolName: part.functionResponse.name ?? '',
                  promptId: prompt_id,
                  toolType: part.functionResponse.name?.startsWith('mcp__')
                    ? 'mcp'
                    : 'native',
                })[0]
              : part,
          ),
        };
        const { auto, hard } = computeThresholds(
          contextWindowForClamp,
          this.config.getAutoCompactThreshold(),
        );
        const imageTokenEstimate = resolveSlimmingConfig(
          this.config.getChatCompression(),
        ).imageTokenEstimate;
        // When lastPromptTokenCount > 0, estimatePromptTokens uses the
        // API-authoritative previous prompt count + the previous response's
        // output token count + an estimate of the new user message and any
        // pending memory snapshot. It does NOT touch the history at all in that
        // branch, so the costly `getHistory(true)` clone is skipped on the
        // steady-state path. The lastPromptTokenCount=0 branch (first send
        // after --continue restore / subagent inheritance) walks history with a
        // char/4 heuristic that can under-count by ~15-20K tokens; the reactive
        // overflow recovery below is the documented safety net when this
        // under-count causes hard-rescue to miss.
        //
        // 日本語
        // lastPromptTokenCount > 0 なら、estimatePromptTokens は
        // API が報告した前の入力と、前の応答の出力のトークン数を使います。
        // さらに、新しいユーザーメッセージと
        // 保留中のメモリーのスナップショットがあれば推定値を足します。
        // この経路では履歴に触れないので、定常時に負荷の大きい getHistory(true) の複製を省けます。
        // --continue での復元や、サブエージェントの継承後の最初の送信で lastPromptTokenCount=0 なら、
        // 履歴を走査し、文字数を4で割る近似を使います。
        // 15〜20Kトークン少なく見積もる場合があり、
        // 上限超過前の救済が間に合わなければ、
        // 下の実際の超過からの復旧で補います。
        const estimatePendingPrompt = (
          pending: Content,
          conservative = false,
        ): number => {
          const catalog = this.config.getAutoMemoryContext?.() ?? '';
          const snapshot = getAutoMemorySnapshot(
            [...this.history, pending],
            catalog,
          );
          let pendingContent = snapshot
            ? {
                ...pending,
                parts: [...(pending.parts ?? []), snapshot],
              }
            : pending;
          const permissionSnapshot = this.permissionContextEnabled
            ? getPermissionContextSnapshot(
                [...this.history, pending],
                this.config.getApprovalMode(),
              )
            : undefined;
          if (permissionSnapshot) {
            const preview = [pendingContent];
            appendPermissionContext(preview, permissionSnapshot);
            pendingContent = preview[0];
          }
          const visiblePendingContent = catalog
            ? pendingContent
            : (withoutAutoMemorySnapshots([pendingContent])[0] ?? {
                ...pendingContent,
                parts: [],
              });
          const unaccountedSnapshots =
            this.lastPromptTokenCount > 0
              ? this.history.flatMap((entry) =>
                  (entry.parts ?? []).filter(
                    (part) =>
                      this.unaccountedContextSnapshots.has(part) &&
                      (catalog ||
                        part.partMetadata?.[PERMISSION_CONTEXT_METADATA]),
                  ),
                )
              : [];
          return estimatePromptTokens(
            this.lastPromptTokenCount > 0 ? [] : this.getHistoryShallow(true),
            visiblePendingContent,
            this.lastPromptTokenCount +
              estimateContentTokens([
                { role: 'user', parts: unaccountedSnapshots },
              ]),
            this.lastOutputTokenCount,
            imageTokenEstimate,
            conservative,
          );
        };
        // A non-finite aggregate budget disables the whole send guard. Both
        // candidates below start from the original parts, so a result is never
        // cut twice.
        //
        // 日本語
        // 合計の予算が有限でなければ、送信時の判定全体を無効にします。
        // 下の2つの候補はどちらも元の parts から始めるので、
        // 同じ結果を2回切り詰めることはありません。
        const batchBudget = this.config.getToolOutputBatchBudget?.();
        const pressureBudget = this.pressureToolOutputBudget(
          userContent,
          requestRouteKey,
          contextWindowForClamp,
        );
        let toolOutputBudget =
          batchBudget !== undefined && !Number.isFinite(batchBudget)
            ? batchBudget
            : Math.min(
                batchBudget ?? Number.POSITIVE_INFINITY,
                pressureBudget ?? Number.POSITIVE_INFINITY,
              );
        if (
          Number.isFinite(toolOutputBudget) &&
          (batchBudget === undefined || batchBudget > 0) &&
          userContent.parts
        ) {
          const entries = userContent.parts.map((part) => ({
            callId: `send-boundary-${randomUUID()}`,
            toolName: 'tool-response-batch',
            responseParts: [part],
          }));
          let preview = enforceFunctionResponseBudget(
            entries,
            toolOutputBudget,
            true,
            false,
          );
          if (
            pressureBudget !== undefined &&
            pressureBudget < (batchBudget ?? Number.POSITIVE_INFINITY)
          ) {
            if (
              preview !== entries &&
              estimatePendingPrompt({
                ...userContent,
                parts: preview.flatMap((entry) => entry.responseParts),
              }) >= auto
            ) {
              const aggregateBudget = batchBudget ?? Number.POSITIVE_INFINITY;
              const aggregatePreview = enforceFunctionResponseBudget(
                entries,
                aggregateBudget,
                false,
                false,
              );
              // Keep full results if compaction will run anyway and the
              // aggregate-only request stays below hard. Persist only the
              // selected budget, never an unused preview.
              //
              // 日本語
              // 圧縮を行う見込みで、合計だけを制限した要求が厳格なしきい値未満なら、ツール結果の全文を維持します。
              // 永続化するのは採用した予算による結果だけです。
              // 使わなかったプレビューは保存しません。
              if (
                estimatePendingPrompt({
                  ...userContent,
                  parts: aggregatePreview.flatMap(
                    (entry) => entry.responseParts,
                  ),
                }) < hard
              ) {
                toolOutputBudget = aggregateBudget;
                preview = aggregatePreview;
              }
            }
          }
          const cutResults = preview.flatMap((entry, index) => {
            const before = entries[index].responseParts[0].functionResponse;
            const after = entry.responseParts[0].functionResponse;
            return typeof before?.response?.['output'] === 'string' &&
              before.response['output'] !== after?.response?.['output']
              ? [before]
              : [];
          });
          const paths: string[] = [];
          let unresolvedRead = false;
          for (const result of cutResults) {
            const calls = result.id
              ? this.history.flatMap((content) =>
                  (content.parts ?? []).flatMap((part) =>
                    part.functionCall && part.functionCall.id === result.id
                      ? [part.functionCall]
                      : [],
                  ),
                )
              : [];
            const responseName = canonicalToolName(result.name ?? '');
            if (
              !calls.length &&
              (responseName === ToolNames.READ_FILE ||
                responseName === ToolNames.TOOL_CALL)
            )
              unresolvedRead = true;
            for (const call of calls) {
              const identity = getFunctionCallIdentity(call);
              if (!identity) {
                unresolvedRead = true;
                continue;
              }
              // Same set the microcompaction blanking site disarms: all three
              // arm `readResidentInHistory` and take the target as `file_path`.
              //
              // 日本語
              // 小規模な圧縮が結果を空にするときに無効化するのと同じ集合です。
              // 3つのツールはいずれも readResidentInHistory を設定し、対象を file_path で受け取ります。
              if (!FILE_PATH_TOOLS.has(identity.name)) continue;
              const filePath = identity.args['file_path'];
              if (typeof filePath !== 'string' || !filePath)
                unresolvedRead = true;
              else
                // History keeps the model-authored argument, but the recorders
                // key the cache by the tools' own normalised absolute path
                // (`unescapePath(file_path.trim())` in read-file/edit/
                // write-file). Deriving the raw string here would stat and
                // invalidate a key no entry can have, so an @-completion-escaped
                // path would silently stay resident.
                //
                // 日本語
                // 履歴はモデルが生成した引数を保持しますが、
                // 記録側は、ツールごとに正規化した絶対パスをキャッシュキーにします。
                // read-file、edit、write-file の unescapePath(file_path.trim()) を参照してください。
                // この場所で生の文字列を使うと、存在し得ないキーを検索して無効にしようとします。
                // @ 補完でエスケープしたパスなどのキャッシュが、
                // 通知なく残ってしまいます。
                paths.push(
                  resolvePath(
                    this.config.getTargetDir(),
                    unescapePath(filePath.trim()),
                  ),
                );
            }
          }
          // A PreToolUse or PermissionRequest `updatedInput` replaces the executed
          // args while history keeps the model-authored ones, so a hook can
          // retarget a read off every path derivable here.
          //
          // 日本語
          // ツールのフックが引数を更新した場合、
          // 実際に実行したパスと、履歴に残るモデルが生成した引数が異なることがあります。
          // 履歴だけから実際の読み取り先を特定できない場合があります。
          const hookRetargetPossible = cutResults.some((result) => {
            const name = canonicalToolName(result.name ?? '');
            return (
              (name === ToolNames.TOOL_CALL || FILE_PATH_TOOLS.has(name)) &&
              !this.config.getDisableAllHooks?.() &&
              ['PreToolUse', 'PermissionRequest'].some((event) =>
                this.config
                  .getHookSystem?.()
                  ?.hasHooksMatchingTool(
                    event,
                    name,
                    this.config.getSessionId(),
                  ),
              )
            );
          });
          // Keep unresolvable reads resident by preserving their actual text;
          // normal compaction owns this batch before any recovery artifact is
          // written. A forked chat gets the same preserve: an entry it cannot
          // identify cannot be disarmed without a cache-global operation on
          // the shared cache, so it must not cut that entry either.
          //
          // 日本語
          // 解決できない読み取りについては、実際のテキストを保持して履歴に残します。
          // 復旧用の記録を書き出す前に、通常の圧縮がこのバッチを処理します。
          // 分岐したチャットでも同じように保持します。
          // 特定できない項目を無効にするには、共有キャッシュ全体の操作が必要なので、
          // その項目のテキストも切り詰めてはいけません。
          const guarded =
            unresolvedRead || hookRetargetPossible
              ? entries
              : await finalizeToolResponses(
                  this.config,
                  entries,
                  undefined,
                  false,
                  false,
                  toolOutputBudget,
                  false,
                  'send_guard',
                  false,
                );
          if (guarded !== entries) {
            debugLogger.warn(
              `Tool response send guard reduced an unfinalized batch to ${toolOutputBudget} characters.`,
            );
            userContent = {
              ...userContent,
              parts: guarded.flatMap((entry) => entry.responseParts),
            };
            // The cut is what goes into history, so anything asserting those
            // results are still resident has to be told — the same invalidation
            // `tryCompress` does for the same reason. A forked chat shares the
            // parent's cache and skill tracking while holding only a copy of a
            // history slice: it disarms exactly the entries its own cut
            // invalidated (per-path, with `invalidateByPath` as the fallback),
            // and leaves the cache-global invalidations and the registry-level
            // skill clear to the chat that owns the whole history — either
            // would evict reads still resident in the parent.
            //
            // 日本語
            // 履歴に入るのは切り詰めた内容なので、
            // 元の結果が履歴に残っていると扱う状態にも、変更を反映する必要があります。
            // tryCompress による無効化と同じ理由です。
            // 分岐したチャットは、親のキャッシュとスキルの追跡を共有しながら、
            // 履歴の一部のコピーだけを持ちます。自身の切り詰めで影響した項目だけを無効にします。
            // パスごとに処理し、フォールバックは invalidateByPath です。
            // キャッシュ全体の無効化とレジストリ単位のスキルの消去は、
            // 履歴全体を所有するチャットに任せます。
            // 分岐側が行うと、親の履歴に残る読み取りまで消去します。
            if (paths.length || unresolvedRead) {
              const fileReadCache = this.config.getFileReadCache();
              const stats = await Promise.all(
                paths.map((p) => fs.promises.stat(p).catch(() => undefined)),
              );
              if (this.isForkedChat) {
                for (let i = 0; i < paths.length; i++) {
                  const stat = stats[i];
                  if (!stat || !fileReadCache.markReadEvictedFromHistory(stat))
                    fileReadCache.invalidateByPath(paths[i]);
                }
              } else {
                for (const stat of stats) {
                  if (!stat || !fileReadCache.markReadEvictedFromHistory(stat))
                    unresolvedRead = true;
                }
                if (unresolvedRead)
                  fileReadCache.markAllReadsEvictedFromHistory();
              }
              if (paths.length > 0) {
                try {
                  await this.config
                    .getExecutionEnvironment?.()
                    ?.invalidateReadCache(paths);
                } catch (error) {
                  // Only `clear()` moves the generation the worker re-syncs on,
                  // and it is cache-global: a fork shares the parent's cache,
                  // so it arms nothing and warns instead of clearing.
                  //
                  // 日本語
                  // ワーカーが再同期するときに参照する世代を進めるのは、clear() だけです。
                  // これはキャッシュ全体に作用し、分岐は親とキャッシュを共有するため、
                  // 何も設定せず、消去の代わりに警告を出します。
                  if (!this.isForkedChat) fileReadCache.clear();
                  debugLogger.warn(
                    'Execution cache invalidation after tool-output shrink failed',
                    error,
                  );
                }
              }
            }
            if (!this.isForkedChat) {
              clearLoadedSkillTracking(
                this.config.getToolRegistry(),
                'send-boundary tool-output shrink',
              );
            }
          }
        }

        // Hard-tier rescue: when the estimated prompt size is at or above the
        // hard threshold (effectiveWindow - HARD_BUFFER), force compaction in
        // this send instead of waiting for the API to reject the request as too
        // large.
        //
        // We pass the selected candidate's `effectiveTokens` through to
        // tryCompress → service.compress so the cheap-gate doesn't redo the
        // estimation (which involves another `getHistory(true)` clone). This
        // reuse also fixes a per-config-knob inconsistency: previously the
        // hard-tier rescue used the default imageTokenEstimate while the
        // cheap-gate inside tryCompress used the user's resolved value.
        // (review #4168 R1.3 + R1.4)
        //
        // The cheap-gate consecutive-failure counter is NOT pre-reset here.
        // force=true already bypasses that breaker, while hard-rescue itself is
        // bounded by hardRescueFailureCount so persistent pre-send rescue
        // failures fall through to reactive overflow after a few strikes.
        // Thresholds gate on the full window: the output clamp guarantees the
        // response fits, so nothing needs to be pre-reserved for it.
        //
        // 日本語
        // 厳格なしきい値を超えた場合の救済です。推定入力の大きさが
        // effectiveWindow - HARD_BUFFER 以上なら、
        // 大きすぎるリクエストを API が拒否するのを待たず、
        // 今回の送信の中で圧縮を強制します。
        //
        // 採用した候補の effectiveTokens は、
        // tryCompress から service.compress へ渡します。
        // 簡易判定がもう一度推定し、getHistory(true) を複製するのを避けるためです。
        // 推定値を再利用すると、設定値の扱いも統一されます。以前は
        // 上限到達時の救済処理が既定の imageTokenEstimate を使い、
        // tryCompress の簡易判定にはユーザー設定から解決した値が使われていました。
        // レビュー #4168 の R1.3 と R1.4 を参照してください。
        //
        // 簡易判定の連続失敗カウンターはここではリセットしません。
        // force=true ですでに停止判定を通過でき、救済処理そのものの試行回数は
        // hardRescueFailureCount が制限します。送信前の救済に繰り返し失敗した場合は、
        // 数回で送信後の上限超過への対処に移ります。
        // 閾値はコンテキスト枠全体に対して適用します。出力上限の調整で
        // 応答が収まるため、応答用の枠を事前に取り分ける必要はありません。
        const effectiveTokens = estimatePendingPrompt(userContent);
        const isHardTier = effectiveTokens >= hard;
        const shouldForceFromHard =
          !exactRoute &&
          isHardTier &&
          this.hardRescueFailureCount < MAX_CONSECUTIVE_FAILURES;
        const historyBeforeHardRescue = shouldForceFromHard
          ? this.getHistoryShallow()
          : undefined;
        const completedToolCallIdsBeforeHardRescue = this.completedToolCallIds;
        // The rollback history copies Part objects; preserve ownership on those copies.
        //
        // 日本語
        // ロールバック用の履歴では Part オブジェクトを複製するため、その複製にも所有元の情報を引き継ぎます。
        const unaccountedContextSnapshotsBeforeHardRescue = new WeakSet<Part>(
          historyBeforeHardRescue?.flatMap((entry, index) =>
            (entry.parts ?? []).filter((_, partIndex) =>
              this.unaccountedContextSnapshots.has(
                this.history[index].parts![partIndex],
              ),
            ),
          ) ?? [],
        );
        const lastPromptTokenCountBeforeHardRescue = this.lastPromptTokenCount;
        const lastPromptTokenCountWasEstimatedBeforeHardRescue =
          this.lastPromptTokenCountIsEstimated;
        // The rescue's COMPRESSED stamp clears response metadata (via
        // setLastPromptTokenCount), so rollback must restore both counts.
        //
        // 日本語
        // 救済圧縮が COMPRESSED を記録すると、setLastPromptTokenCount を通じて
        // 応答のメタデータが消えるため、ロールバック時は両方のトークン数を戻す必要があります。
        const lastOutputTokenCountBeforeHardRescue = this.lastOutputTokenCount;
        const lastCachedContentTokenCountBeforeHardRescue =
          this.lastCachedContentTokenCount;
        // tryCompress re-stamps tokenCountsRouteKey to the ACTIVE route (via
        // setLastPromptTokenCount on the success path) even though this send
        // targets the REQUEST route — and hard-rescue only fires for
        // non-exact sends, whose request key can differ from the active one.
        // Capture the key so the rollback below restores the resurrected
        // count's original route attribution along with the count itself.
        //
        // 日本語
        // tryCompress は、成功時の setLastPromptTokenCount を通じて、
        // tokenCountsRouteKey を現在有効なルートに更新します。この送信は
        // リクエスト側のルートを宛先とし、救済処理が動くのは厳密な集計値を使えない場合だけなので、
        // リクエストのキーと有効なルートのキーが異なることがあります。
        // 後続のロールバックでトークン数を復元するとき、その元のルートも
        // 復元できるようキーを記録します。
        const tokenCountsRouteKeyBeforeHardRescue = this.tokenCountsRouteKey;
        // Snapshot the retention map too: the rescue's compression consumes
        // retained entries mid-flight (ChatCompressionService's keyless getter
        // reads adopt the active route, deleting-and-consuming its entry) and
        // a successful compression clears the map outright. Without the
        // snapshot the rollback would restore the slots but not the map,
        // leaving the resurrected route's count nowhere (#9506).
        //
        // 日本語
        // 保持マップもスナップショットに含めます。救済圧縮の途中で
        // 保持中の項目が消費されます。ChatCompressionService がキーなしで読み出すと
        // 現在有効なルートを使い、その項目を読み出して削除します。
        // また、圧縮が成功するとマップ全体が空になります。スナップショットがなければ、
        // ロールバックでスロットだけが元に戻り、マップは戻らないため、
        // 復元したルートのトークン数がどこにも残りません（#9506）。
        const retainedTokenCountsBeforeHardRescue = new Map(
          this.tokenCountsByRouteKey,
        );
        const hardRescueFailureCountBeforeHardRescue =
          this.hardRescueFailureCount;
        if (shouldForceFromHard) {
          debugLogger.warn(
            `[compaction] hard-tier rescue triggered: prompt_id=${prompt_id}, effectiveTokens=${effectiveTokens}, hard=${hard}, hardRescueAttempt=${this.hardRescueFailureCount + 1}, consecutiveFailures=${this.consecutiveFailures}.`,
          );
        } else if (isHardTier && !exactRoute) {
          debugLogger.warn(
            `[compaction] hard-tier rescue skipped after ${this.hardRescueFailureCount} failed attempts; relying on reactive overflow recovery. prompt_id=${prompt_id}, effectiveTokens=${effectiveTokens}, hard=${hard}.`,
          );
        }

        // Compression derives prompt ids before the user content is pushed.
        //
        // 日本語
        // 圧縮ではユーザーの入力を履歴に追加する前にプロンプト ID を決めます。
        markApiHistoryPrompt(userContent, options?.promptId);
        if (exactRoute || (isHardTier && !shouldForceFromHard)) {
          compressionInfo = {
            originalTokenCount: effectiveTokens,
            newTokenCount: effectiveTokens,
            compressionStatus: CompressionStatus.NOOP,
          };
        } else {
          compressionInfo = await this.tryCompress(
            prompt_id,
            shouldForceFromHard,
            params.config?.abortSignal,
            {
              pendingUserMessage: userContent,
              precomputedEffectiveTokens: effectiveTokens,
              requestGenerationConfig: params.config,
              requestRouteKey,
              deferChatCompressionRecord: shouldForceFromHard,
              // Hard-rescue is force=true to bypass the cheap-gate breaker
              // but it remains a semantically AUTOMATIC trigger. Tag the
              // compactTrigger explicitly as 'auto' so PostCompact hooks are
              // classified correctly while the pending user message preserves
              // any active tool-call / response pairing.
              //
              // 日本語
              // 上限到達時の救済では、簡易判定の停止条件を通過するため force=true にしますが、
              // 圧縮の契機としては自動です。compactTrigger に 'auto' を明示し、
              // PostCompact フックが正しく分類されるようにします。
              // 同時に、送信待ちのユーザーメッセージを保持し、
              // 対応するツール呼び出しと応答の組を維持します。
              trigger: shouldForceFromHard ? 'auto' : undefined,
            },
          );
        }
        if (
          options?.suppressedHookContext &&
          compressionInfo.compressionStatus === CompressionStatus.COMPRESSED &&
          // One owner per send: the caller may already have appended the
          // block after a compaction of its own.
          //
          // 日本語
          // 送信ごとにこの処理を担当する箇所は一つです。呼び出し元が
          // 自分で圧縮した後、このブロックをすでに追加している場合があります。
          !hasUserPromptSubmitContext(
            userContent,
            options.suppressedHookContext,
          )
        ) {
          // Compaction replaced the history holding the block's only copy, so
          // the model would otherwise not see it on this turn at all.
          //
          // 日本語
          // 圧縮でこのブロックの唯一のコピーを含む履歴が置き換わったため、
          // ここで戻さなければ、今回のターンでモデルに届きません。
          userContent.parts = [
            ...(userContent.parts ?? []),
            createUserPromptSubmitContextPart(options.suppressedHookContext),
          ];
        }
        const localPromptTokensAfterCompression = shouldForceFromHard
          ? estimatePendingPrompt(userContent)
          : 0;
        if (
          shouldStopAfterHardRescue(
            shouldForceFromHard,
            hard,
            localPromptTokensAfterCompression,
          )
        ) {
          const message = getHardRescueFailureMessage(
            effectiveTokens,
            hard,
            compressionInfo,
            localPromptTokensAfterCompression,
          );
          if (shouldForceFromHard) {
            this.hardRescueFailureCount =
              hardRescueFailureCountBeforeHardRescue + 1;
          }
          if (
            compressionInfo.compressionStatus ===
              CompressionStatus.COMPRESSED &&
            historyBeforeHardRescue
          ) {
            // Hard-rescue compression mutates in-memory history before this
            // guard can compare the compressed prompt size. If the compressed
            // prompt is still too large to send, restore the pre-compression
            // state. The JSONL compression checkpoint is intentionally not
            // written because the send is about to be rejected.
            //
            // 日本語
            // 上限到達時の救済圧縮は、この判定が圧縮後のプロンプト量を
            // 比較する前にメモリ上の履歴を書き換えます。圧縮後も
            // プロンプトが大きすぎて送信できなければ、圧縮前の
            // 状態を復元します。送信を拒否する直前なので、
            // JSONL の圧縮チェックポイントは記録しません。
            this.setHistory(
              historyBeforeHardRescue,
              completedToolCallIdsBeforeHardRescue,
            );
            // setHistory conservatively cleared loaded-skill tracking; the
            // restored bodies re-arm it on their next invoke.
            //
            // 日本語
            // setHistory は安全のため読み込み済みスキルの追跡状態を消去しています。
            // 復元したスキル本文は次回呼び出したときに再び追跡されます。
            this.unaccountedContextSnapshots =
              unaccountedContextSnapshotsBeforeHardRescue;
            this.lastPromptTokenCount = lastPromptTokenCountBeforeHardRescue;
            this.lastPromptTokenCountIsEstimated =
              lastPromptTokenCountWasEstimatedBeforeHardRescue;
            this.lastOutputTokenCount = lastOutputTokenCountBeforeHardRescue;
            this.lastCachedContentTokenCount =
              lastCachedContentTokenCountBeforeHardRescue;
            this.tokenCountsRouteKey = tokenCountsRouteKeyBeforeHardRescue;
            // Restore the retention map alongside the slots: the rescue's
            // compression consumed/cleared entries mid-flight, and without
            // the restore the resurrected route's count would survive
            // nowhere — its next gate read would pass with 0 (#9506). The
            // snapshot predates the rescue, so it already satisfies the
            // invariant (no entry for the resurrected slot key).
            //
            // 日本語
            // スロットと一緒に保持マップも戻します。救済圧縮の途中で
            // 項目が消費されたり消去されたりするため、復元しなければ
            // 復元したルートのトークン数がどこにも残らず、
            // 次の判定で 0 として通過してしまいます（#9506）。
            // スナップショットは救済の前に取得済みなので、
            // 復元されるスロットのキーに対応する項目が存在しない、という条件はすでに満たしています。
            this.tokenCountsByRouteKey.clear();
            for (const [
              retainedRouteKey,
              retainedCounts,
            ] of retainedTokenCountsBeforeHardRescue) {
              this.tokenCountsByRouteKey.set(retainedRouteKey, retainedCounts);
            }
            this.telemetryService?.setLastPromptTokenCount(
              lastPromptTokenCountBeforeHardRescue,
            );
            this.telemetryService?.setLastCachedContentTokenCount(
              lastCachedContentTokenCountBeforeHardRescue,
            );
          }
          const compressionStatus =
            CompressionStatus[compressionInfo.compressionStatus] ??
            String(compressionInfo.compressionStatus);
          debugLogger.warn(
            `[compaction] hard-tier rescue stopped oversized prompt: ` +
              `prompt_id=${prompt_id}, effectiveTokens=${effectiveTokens}, ` +
              `hard=${hard}, localPromptTokensAfterCompression=` +
              `${localPromptTokensAfterCompression}, compressionStatus=` +
              `${compressionStatus}, newTokenCount=` +
              `${compressionInfo.newTokenCount}, hardRescueFailureCount=` +
              `${this.hardRescueFailureCount}, consecutiveFailures=` +
              `${this.consecutiveFailures}. ${message}`,
          );
          throw new Error(message);
        }
        if (
          shouldForceFromHard &&
          compressionInfo.compressionStatus === CompressionStatus.COMPRESSED
        ) {
          // Keep the pending question with the compressed answer on resume.
          //
          // 日本語
          // 再開時に、保留中の質問を圧縮済みの回答と一緒に残します。
          await this.recordCompression({
            info: compressionInfo,
            compressedHistory: [...this.getHistoryShallow(), userContent],
            summaryPrefixLength:
              compressionInfo.summaryPrefixLength ??
              this.getHistoryShallow().length,
            completedToolCallIds: this.completedToolCallIds,
          });
        }

        if (this.manualPlanExitNoticesEnabled) {
          const notice = this.config.takePendingManualPlanExitNotice();
          if (notice) {
            manualPlanExitNoticeVersion = notice.version;
            manualPlanExitNoticeText = getManualPlanExitSystemReminder(
              notice.currentMode,
            );
            userContent = {
              ...userContent,
              parts: [
                ...(userContent.parts ?? []),
                {
                  text: manualPlanExitNoticeText,
                },
              ],
            };
          }
        }

        // Zero-count fallback ignores the conservative flag, so when nothing
        // changed since the gate estimate (no manual-plan-exit notice), reuse
        // it instead of paying a second full shallow-history walk.
        //
        // 日本語
        // トークン数が 0 の場合の代替処理は安全側の推定フラグを参照しません。そのため、
        // 簡易判定で推定してから状況が変わっていなければ（手動の計画モード終了通知がなければ）、
        // 履歴の浅いコピー全体を再走査せずに推定値を再利用します。
        promptTokensForClamp =
          this.lastPromptTokenCount === 0 &&
          manualPlanExitNoticeVersion === undefined
            ? effectiveTokens
            : estimatePendingPrompt(userContent, true);

        // Publish the acceptance snapshot for a caller-side settlement
        // carrier (see `userContentPushSnapshotKey`) immediately before the
        // push — no await between the snapshot and this push, so no
        // concurrent send can supply the counter growth it observes.
        // `params.message` is the caller's own request array (Turn passes
        // it through unchanged), so the publication reaches the caller even
        // though this method never returns on the pre-push error paths.
        //
        // 日本語
        // 呼び出し元が受理結果の確定に使うスナップショット（userContentPushSnapshotKey を参照）を
        // 履歴に追加する直前に公開します。
        // スナップショット取得から追加までは await がないので、並行送信によって
        // 観測対象のカウンターが増えることはありません。
        // params.message は呼び出し元自身のリクエスト配列なので（Turn はそのまま渡します）、
        // 履歴への追加前にエラーが出てこのメソッドが値を返さない場合でも、
        // 公開した情報は呼び出し元に届きます。
        if (Array.isArray(params.message)) {
          (params.message as unknown as Record<PropertyKey, unknown>)[
            userContentPushSnapshotKey
          ] = this.userContentPushCount;
        }
        // Add user content to history ONCE before any attempts. Later object
        // spreads preserve the identity marked before compression.
        //
        // 日本語
        // 各試行の前にユーザー入力を一度だけ履歴に追加します。後続のオブジェクトの
        // スプレッドにも、圧縮前に付けた同一性の情報が引き継がれます。
        this.history.push(userContent);
        // Interrupted-prompt replay can carry detached snapshot parts itself.
        //
        // 日本語
        // 中断したプロンプトの再送には、切り離したスナップショットの要素も含められます。
        for (const part of userContent.parts ?? []) {
          if (
            part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true ||
            typeof part.partMetadata?.[PERMISSION_CONTEXT_METADATA] === 'string'
          ) {
            this.unaccountedContextSnapshots.add(part);
          }
        }
        this.syncReviewedSchemasForContent(userContent);
        currentUserContent = userContent;
        userContentAdded = true;
        // Record that the user content landed (see `userContentPushCount`). The
        // setup-error path below decrements this if it rolls the push back.
        //
        // 日本語
        // ユーザー入力が履歴に入ったことを記録します（userContentPushCount を参照）。
        // 後続の初期化エラー処理が入力を取り消した場合、このカウンターも減らします。
        this.userContentPushCount++;
        // Per-send orphan repair (belt-and-suspenders alongside the
        // startChat load-time pass). Runs AFTER user content lands so a
        // user-supplied tool_result closes the pair before we synthesize
        // anything. An ordinary prompt that races a restore re-hang must
        // still close the pair — `model[functionCall] → user[text]` is
        // rejected by Anthropic-compatible providers. Restore itself sends
        // the real functionResponse, so this pass is a no-op on that path.
        //
        // 日本語
        // startChat での読み込み時の検査に加え、各送信時にも応答のないツール呼び出しを補修します。
        // ユーザー入力を履歴へ追加した後に実行するため、
        // ユーザーが tool_result を渡したときは補完を行う前に組が成立します。
        // 復元処理で再び応答待ちになるタイミングに通常の入力が重なった場合も、組を完成させる必要があります。
        // Anthropic 互換プロバイダーは model[functionCall] の直後に
        // user[text] が来る並びを拒否します。復元処理自身が
        // 本来の functionResponse を送るので、その経路ではこの補修で変更は生じません。
        const inlineRepair = repairOrphanedToolUseTurns(
          this.history,
          ORPHAN_TOOL_USE_REPAIR_REASON,
        );
        if (inlineRepair.injected.length > 0) {
          debugLogger.warn(
            `[REPAIR] sendMessageStream inline pass synthesized ` +
              `${inlineRepair.injected.length} functionResponse(s): ` +
              inlineRepair.injected
                .map((entry) => `${entry.name}(${entry.callId})`)
                .join(', '),
          );
        }
        if (inlineRepair.droppedDuplicates.length > 0) {
          debugLogger.warn(
            `[REPAIR] sendMessageStream inline pass dropped ` +
              `${inlineRepair.droppedDuplicates.length} duplicate ` +
              `functionResponse(s): ` +
              inlineRepair.droppedDuplicates
                .map((entry) => `${entry.name}(${entry.callId})`)
                .join(', '),
          );
        }
        // Window-clamp the output request AFTER compression has settled the
        // history: max_tokens = min(ceiling, window − prompt − margin), floored
        // at MIN_CLAMPED_OUTPUT_TOKENS. Computed here in the send path — not in
        // the shared provider code — so the API-authoritative
        // lastPromptTokenCount is in scope and side queries (which set their
        // own maxOutputTokens via getBaseLlmClient()) stay exempt by
        // construction. This makes `prompt + max_tokens ≤ window` an invariant
        // on every main-turn request (issue #5950).
        //
        // The estimate above uses the surviving history and pending snapshot
        // before pushing userContent, avoiding double-counting on a history walk.
        // Estimate-derived counts can omit the
        // system prompt, tool definitions, and skill content (see
        // estimatePromptTokens — "typically ~15-20K of under-estimate"). Some
        // counts based on prior API usage already preserve part of that
        // overhead, but conservatively double-counting it is safe and
        // self-corrects when provider usage arrives. An under-count is the ONE
        // way `prompt + max_tokens` can still overflow the window, so keep the
        // pad until provider usage replaces the estimate.
        //
        // 日本語
        // 圧縮後の履歴が確定してから、要求する出力トークン数をコンテキスト枠に収めます。
        // max_tokens は設定上限と「枠全体 − 入力 − 余裕」の小さい方で、
        // 下限は MIN_CLAMPED_OUTPUT_TOKENS です。送信処理内で計算することで、
        // API が返した確定値の
        // lastPromptTokenCount を参照でき、getBaseLlmClient() で個別に
        // maxOutputTokens を決める補助問い合わせにはこの調整がかかりません。
        // こうして、メインターンのすべてのリクエストで「入力 + max_tokens ≦ 枠全体」が
        // 成り立ちます（#5950）。
        //
        // 上の推定は userContent の追加前に、圧縮後の履歴と保留中のスナップショットを使います。
        // 履歴を走査する際に入力を二重計上しないためです。
        // 推定トークン数には
        // システムプロンプト、ツール定義、スキルの内容が含まれない場合があります。
        // estimatePromptTokens を参照してください。通常はおよそ 15,000～20,000 トークンの過小評価です。
        // 過去に API が返した使用量に基づくカウントには、
        // この分が一部含まれることがあります。安全側に倒して二重に見積もっても、
        // プロバイダーから使用量が届いた時点で補正されます。
        // 「入力 + max_tokens」が枠を超えるのは入力を過小に数えた場合なので、
        // 推定が実測で置き換わるまでは余裕を残します。
        if (this.promptCountIsEstimateDerived()) {
          promptTokensForClamp += ESTIMATE_CLAMP_OVERHEAD_PAD;
          debugLogger.debug(
            `[clamp] estimate-derived prompt count; padded by ` +
              `${ESTIMATE_CLAMP_OVERHEAD_PAD}: ` +
              `promptTokensForClamp=${promptTokensForClamp}, ` +
              `count=${this.lastPromptTokenCount}`,
          );
        }
        const clampedMaxOutputTokens = clampOutputTokensToWindow(
          outputCeiling,
          contextWindowForClamp,
          promptTokensForClamp,
        );
        this.lastRequestMaxOutputTokens = clampedMaxOutputTokens;
        params = {
          ...params,
          config: {
            ...params.config,
            maxOutputTokens: clampedMaxOutputTokens,
          },
        };
        requestContents = this.getRequestHistoryForRoute(
          currentUserContent,
          requestModalities,
        );
      }
    } catch (error) {
      if (userContentAdded) {
        this.history.pop();
        if (currentUserContent) {
          this.syncReviewedSchemasForContent(currentUserContent);
        }
        // The push above was rolled back, so undo its count too.
        //
        // 日本語
        // 上の履歴追加を取り消したため、その追加回数も戻します。
        this.userContentPushCount--;
      }
      if (manualPlanExitNoticeVersion !== undefined) {
        this.config.restorePendingManualPlanExitNotice(
          manualPlanExitNoticeVersion,
        );
      }
      if (previousGenerationConfig)
        this.generationConfig = previousGenerationConfig;
      streamDoneResolver!();
      throw error;
    }

    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    return (async function* () {
      let successfulRecoveries = 0;
      let activeRecoveryUser: Content | undefined;
      let pendingTransportPrefix: Part[] = [];
      const sleepInhibitorHandle = acquireSleepInhibitor(
        self.config,
        'Qwen Code is streaming a model response',
      );
      try {
        // Surface a successful auto-compression to the caller as the first
        // event in the stream. Failed/skipped compaction attempts are silent.
        // Must be inside the try so that a consumer abandoning the stream
        // immediately after this event still triggers the finally below;
        // otherwise `streamDoneResolver` never fires and the next send hangs.
        //
        // 日本語
        // 自動圧縮に成功した場合は、ストリームの最初のイベントとして
        // 呼び出し元へ通知します。圧縮を見送った場合や失敗した場合は通知しません。
        // この処理は try の中に置きます。受信側がイベントの直後にストリームを破棄しても
        // 後続の finally が実行されるようにするためです。
        // try の外に置くと streamDoneResolver が呼ばれず、次の送信が待ち続けます。
        if (
          compressionInfo.compressionStatus === CompressionStatus.COMPRESSED
        ) {
          yield {
            type: StreamEventType.COMPRESSED,
            info: compressionInfo,
          };
        }

        let lastError: unknown = new Error('Request failed after all retries.');
        let rateLimitRetryCount = 0;
        let transientInvalidStreamRetryCount = 0;
        let protocolTagLeakRetryCount = 0;
        const totalInvalidStreamRetryCount = () =>
          transientInvalidStreamRetryCount + protocolTagLeakRetryCount;
        // The armed attempt can be rescheduled by a competing retry path
        // (rate limit, transport replay/continuation, reactive compression)
        // before its outcome is known; the rescheduled attempt is still the
        // last one the exhausted invalid-stream budget allows, so keep the
        // one-shot quiet-completion acceptance armed for it (#9026).
        //
        // 日本語
        // 受理対象にした試行の結果が出る前に、別の再試行経路
        // （レート制限、接続切断後の再送や続行、上限超過後の圧縮）が
        // 試行を組み直すことがあります。組み直しても、
        // 不正なストリームに対する再試行回数を使い切った後の最終試行であることは同じなので、
        // 正常に終わった場合の一度限りの受理を有効にしておきます（#9026）。
        const rearmQuietAcceptanceIfBudgetSpent = () => {
          // Keyed to the transient bucket only: quiet completions surface
          // as NO_TOOL_RESULT_PROGRESS (a transient type), so only a spent
          // transient budget entitles the next attempt to acceptance. A
          // tag-leak-only exhaustion must not arm — a quiet ending still
          // has its full retry-first budget ahead of it (#7039).
          //
          // 日本語
          // 一時的な失敗の枠だけを見ます。新しい進展のない終端は
          // 一時エラーの NO_TOOL_RESULT_PROGRESS として現れるため、
          // その種類の再試行枠を使い切ったときだけ次の試行を受理できます。
          // タグ漏れの枠を使い切っただけでは受理を有効にしません。進展のない終端には
          // まだ先に試せる回数が全て残っています（#7039）。
          if (
            transientInvalidStreamRetryCount >=
            INVALID_STREAM_RETRY_CONFIG.transientMaxRetries
          ) {
            acceptQuietToolResultCompletionOnNextAttempt = true;
          }
        };
        let streamReplayRetryCount = 0;
        let toolArgumentStallRetryCount = 0;
        // Continuation recovery for mid-stream socket closes (issue #7832).
        // `transportContinuationText` accumulates every plain-text chunk this
        // send has already handed to callers across all continuation attempts,
        // so each attempt can show the model its own visible output and ask it
        // to resume instead of replaying (which would duplicate that output).
        // Attempts are folded in one at a time, each with any overlap it
        // replayed stripped, so the buffer holds no fragment twice.
        //
        // 日本語
        // ストリームの途中でソケットが閉じた場合に応答を続行します（#7832）。
        // transportContinuationText には、この送信の全ての続行試行を通じて
        // 呼び出し元へ渡したプレーンテキストの断片を蓄積します。
        // 各試行で、モデルに自分の表示済みの出力を見せ、
        // 同じ箇所の再出力による重複を避けて、その続きから応答するよう求められます。
        // 各試行を順に取り込み、その試行が再出力した重複部分は除くため、
        // 同じ断片はバッファに一度しか残りません。
        let transportContinuationCount = 0;
        let transportContinuationText = '';
        let transportContinuationParts: Part[] = [];
        // Text delivered by the attempt currently running, before it is folded
        // into `transportContinuationText`. Kept separate so the overlap a
        // continuation attempt replays is stripped once, at the attempt
        // boundary where it occurs, rather than per chunk — the overlap scan is
        // suffix-anchored and would eat legitimately repeated text mid-stream.
        //
        // 日本語
        // 現在の試行が配信したテキストです。まだ
        // transportContinuationText に取り込んでいません。
        // 続行で繰り返された箇所は、チャンクごとに調べず、
        // 重複が生じる試行の境目で一度だけ除けるよう別に保持します。
        // 重複判定は末尾と比較するため、途中で繰り返される正当なテキストにも一致し得ます。
        let transportAttemptParts: Part[] = [];
        // Text delivered *before* the attempt currently running. Empty unless
        // a continuation is in flight. `processStreamResponse` only pushes the
        // final attempt's own output to history, so this is what has to be
        // prepended once the send succeeds, or the next turn would see the
        // model's answer starting mid-sentence.
        //
        // 日本語
        // 現在の試行より前に配信したテキストです。
        // 続行中でなければ空です。processStreamResponse は
        // 最終試行自身の出力だけを履歴に追加するため、送信に成功した時点で
        // このテキストを先頭に補います。補わなければ次のターンからは
        // モデルの回答が文の途中で始まったように見えます。
        let transportContinuationPrefix: Part[] = [];
        let reactiveCompressionAttempted = false;
        let omniMediaDegradeAttempts = 0;
        let suppressNextRetryEvent = false;
        let streamYieldedAnyChunk = false;

        // Read per-config overrides; fall back to built-in defaults.
        //
        // 日本語
        // 設定ごとの上書き値を読み、なければ組み込みの既定値を使います。
        const cgConfig =
          exactRoute?.contentGeneratorConfig ??
          self.config.getContentGeneratorConfig();
        const requestOverrides = exactRoute
          ? {
              contentGenerator: exactRoute.contentGenerator,
              contentGeneratorConfig: exactRoute.contentGeneratorConfig,
              retryAuthType: exactRoute.retryAuthType,
              retryErrorCodes: exactRoute.retryErrorCodes,
              allowPersistentRetry:
                options?.preparedRequest?.allowPersistentRetry === true,
            }
          : undefined;
        const maxRateLimitRetries =
          cgConfig?.maxRetries ?? RATE_LIMIT_RETRY_OPTIONS.maxRetries;
        const retryInitialDelayMs =
          cgConfig?.retryInitialDelayMs ??
          RATE_LIMIT_RETRY_OPTIONS.initialDelayMs;
        const retryMaxDelayMs =
          cgConfig?.retryMaxDelayMs ?? RATE_LIMIT_RETRY_OPTIONS.maxDelayMs;
        const extraRetryErrorCodes = cgConfig?.retryErrorCodes;

        // Max output tokens escalation: when no user/env override is set and
        // the model hits MAX_TOKENS, retry once with the escalated limit.
        //
        // 日本語
        // ユーザー設定や環境変数で上限を上書きしておらず、
        // モデルが MAX_TOKENS に達した場合は、出力上限を引き上げて一度だけ再試行します。
        let maxTokensEscalated = false;
        const parsedEnvMaxTokens = parsePositiveIntegerEnvValue(
          process.env['QWEN_CODE_MAX_OUTPUT_TOKENS'],
        );
        const hasUserMaxTokensOverride =
          (cgConfig?.samplingParams?.max_tokens !== undefined &&
            cgConfig?.samplingParams?.max_tokens !== null) ||
          parsedEnvMaxTokens !== undefined;
        // params.config.maxOutputTokens is set by the first-send clamp; the
        // outputCeiling fallback is defensive and should not fire in practice.
        //
        // 日本語
        // params.config.maxOutputTokens は初回送信時の上限調整で設定します。
        // outputCeiling は念のための代替値で、通常は使われません。
        const effectiveInitialMaxOutputTokens =
          params.config?.maxOutputTokens ?? outputCeiling;
        const escalatedLimit = clampOutputTokensToWindow(
          OUTPUT_TOKEN_CEILING,
          contextWindowForClamp,
          promptTokensForClamp,
        );
        const shouldEscalateMaxOutputTokens =
          effectiveInitialMaxOutputTokens < escalatedLimit;

        let lastFinishReason: string | undefined;

        /**
         * Contents for the next attempt. Identical to `requestContents` on
         * every normal send; while a transport continuation is pending it
         * appends the two synthetic turns that carry the delivered output and
         * the instruction to resume from it. Built per attempt and never
         * written to `self.history`, so the synthetic turns cannot leak into
         * durable history, the JSONL transcript, or a later compression —
         * unlike the MAX_TOKENS recovery loop, which has to route through
         * history and clean up afterwards with `coalesceRecoveryPairs`.
         *
         * 日本語
         * 次の試行に渡す内容です。通常送信では requestContents と同じです。接続切断からの続行待ちの場合は、配信済みの出力とその続きから回答する指示の二つのターンを追加します。各試行で組み立て、self.history には書き込まないため、永続履歴や JSONL の記録、その後の圧縮にこれらのターンが入り込むことはありません。MAX_TOKENS からの復旧は履歴を経由するため、後で coalesceRecoveryPairs による整理が必要です。
         */
        const buildAttemptContents = (): Content[] =>
          transportContinuationPrefix.length > 0
            ? [
                ...requestContents,
                {
                  role: 'model',
                  parts: transportContinuationPrefix,
                },
                createUserContent([
                  {
                    text: buildRecoveryMessageFromText(
                      TRANSPORT_CONTINUATION_MESSAGE,
                      getPlainTextFromParts(transportContinuationPrefix),
                    ),
                  },
                ]),
              ]
            : requestContents;

        /**
         * Forget any in-flight continuation.
         *
         * Called from every branch that re-sends the *original* request, since
         * those emit a `RETRY` without `isContinuation` and the UI drops the
         * delivered text on that event. The request has to drop it too, or the
         * resend would keep asking the model to resume output the caller no
         * longer has — and a later success would merge that discarded text back
         * into history, leaving the UI and history permanently out of step.
         *
         * 日本語
         * 進行中の続行状態を破棄します。
         * 元のリクエストを再送する全ての経路から呼び出します。これらの経路が isContinuation なしで RETRY を通知すると、UI は配信済みのテキストを捨てます。要求からもそのテキストを除かないと、呼び出し元に残っていない出力の続きをモデルに求めることになり、再送が成功したときに履歴へその出力が戻って UI と履歴がずれたままになります。
         */
        const resetTransportContinuation = () => {
          transportContinuationCount = 0;
          transportContinuationText = '';
          transportContinuationParts = [];
          transportAttemptParts = [];
          transportContinuationPrefix = [];
          pendingTransportPrefix = [];
        };

        // Fold the running attempt's text into the accumulated buffer,
        // stripping any overlap it replayed from the previous attempt's tail,
        // so the accumulated buffer never contains text twice.
        //
        // Called on the cut exit only. The success exit merges the prefix into
        // history and breaks, and nothing reads the buffer after the loop, so
        // folding there would have no reader. A post-loop read added later
        // (telemetry, a MAX_TOKENS-recovery guard) would be missing the final
        // attempt's text and must fold on the success path too.
        //
        // 日本語
        // 現在の試行のテキストを蓄積バッファに合流させます。
        // 直前の試行の末尾を再出力した部分を除き、
        // 同じテキストがバッファ内に二重に入らないようにします。
        //
        // 接続が途中で切れた場合だけ呼び出します。成功時は続行前の出力を
        // 履歴に結合してループを抜けます。ループの後でバッファを
        // 読む箇所はないため、成功時に合流しても使われません。
        // 後からテレメトリや MAX_TOKENS 検査のためにバッファを読む処理を
        // 加えるなら、最終試行のテキストを欠かさないよう成功時にも合流させる必要があります。
        const foldTransportAttemptText = () => {
          transportContinuationParts = mergeDeliveredParts(
            transportContinuationParts,
            consolidateModelResponseParts(transportAttemptParts),
          );
          transportContinuationText = getPlainTextFromParts(
            transportContinuationParts,
          );
          transportAttemptParts = [];
        };

        let acceptQuietToolResultCompletionOnNextAttempt = false;
        for (;;) {
          transportAttemptParts = [];
          let streamEstablished = false;
          let streamYieldedChunk = false;
          let streamYieldedContentChunk = false;
          let streamYieldedVisibleContent = false;
          // A cut that already delivered a `functionCall` cannot be continued
          // from — see the continuation gate below.
          //
          // 日本語
          // 接続が切れる前にすでに functionCall を配信した場合、その地点からは
          // 続行できません。後続の続行可否の判定を参照してください。
          let streamYieldedFunctionCall = false;
          try {
            if (suppressNextRetryEvent) {
              // The branch that scheduled this attempt already emitted its own
              // RETRY, and — if that RETRY was a fresh restart rather than a
              // continuation — already called `resetTransportContinuation`.
              // Resetting again here would clear the state of a continuation
              // that is legitimately in flight.
              //
              // 日本語
              // この試行を設定した分岐は自分で RETRY をすでに通知し、
              // 続行を伴わず先頭からやり直す RETRY であれば
              // resetTransportContinuation も呼び出しています。
              // ここで再度リセットすると、正当に進行中の続行状態まで
              // 消してしまいます。
              suppressNextRetryEvent = false;
            } else if (
              rateLimitRetryCount > 0 ||
              totalInvalidStreamRetryCount() > 0 ||
              streamReplayRetryCount > 0 ||
              transportContinuationCount > 0
            ) {
              // A fresh-restart retry reaching this point means a branch that
              // does not set `suppressNextRetryEvent` (rate limit, invalid
              // stream) chose to re-send the original request.
              //
              // 日本語
              // 最初からやり直す再試行がここに来るのは、レート制限や
              // 不正ストリームなど suppressNextRetryEvent を設定しない分岐が
              // 元のリクエストを再送することを選んだ場合です。
              resetTransportContinuation();
              yield { type: StreamEventType.RETRY };
            }

            const acceptQuietToolResultCompletion =
              acceptQuietToolResultCompletionOnNextAttempt;
            acceptQuietToolResultCompletionOnNextAttempt = false;
            const stream = await self.makeApiCallAndProcessStream(
              model,
              buildAttemptContents(),
              params,
              prompt_id,
              requestOverrides,
              requestRouteKey,
              turnGoalContext,
              // Captured by value, so the attempt records exactly the prefix
              // `buildAttemptContents()` just asked the model to resume from,
              // even if a later branch resets the continuation.
              //
              // 日本語
              // 値として取り込むため、buildAttemptContents() がモデルに
              // 続行するよう依頼した元のテキストを、この試行がそのまま記録できます。
              // 後続の分岐で続行状態がリセットされても影響はありません。
              transportContinuationPrefix.length > 0
                ? transportContinuationPrefix
                : undefined,
              acceptQuietToolResultCompletion,
              options?.onPreparedRequest,
              promptTokensForClamp,
              false,
              options?.onModelRequestDispatched,
            );
            streamEstablished = true;

            // The processor now owns cancellation persistence for this prefix.
            //
            // 日本語
            // この時点から、キャンセル時に続行前のテキストを永続化するのはストリーム処理部の役目です。
            pendingTransportPrefix = [];
            lastFinishReason = undefined;
            self.lastObservedClosedFinishReason = undefined;
            for await (const chunk of stream) {
              // A parked tool-call finish the pipeline released on its error
              // path, reaching an attempt this loop counts nothing delivered
              // for and with no continuation in flight. The release was decided
              // from the pipeline's own view of what it yielded, which includes
              // chunks the protocol-tag suppression in processStreamResponse
              // withheld — a leading-JSON first chunk, for one. Counting it
              // here would flip the delivered flags and shut the replay gate
              // that is in fact still open, killing on one attempt a turn the
              // replay arm could recover; forwarding it would dispatch a tool
              // call over output the caller never saw. Drop it and let replay
              // re-send. The two content terms mirror the replay gate's, so
              // this fires only where replay is still the live option on
              // content grounds; the error-path partial turn this attempt
              // persisted is popped by that arm. Where replay does not end up
              // firing — its budget spent, or a failure class it does not own
              // — the turn fails as it would have anyway, and all the drop
              // costs is that a tool call belonging to an attempt the caller
              // never saw is not dispatched for it.
              //
              // 日本語
              // パイプラインがエラー処理時に保留中のツール呼び出しの終了通知を放出しました。
              // このループでは試行から何も配信しておらず、
              // 続行も進行していません。放出を決める材料は
              // パイプライン自身が送り出したチャンクで、そこには
              // processStreamResponse のプロトコルタグ抑制で呼び出し元への配信を
              // 保留したチャンクも含まれます。先頭が JSON の最初のチャンクがその一例です。
              // これを配信済みとみなすとフラグが立ち、本来は再送が可能でも
              // その経路が閉じてしまい、復旧可能なターンが一度の試行で失敗します。
              // 通知をそのまま渡した場合も、呼び出し元が見ていない出力に基づいて
              // ツールを実行してしまいます。この通知は破棄し、
              // 再送に任せます。内容に関する二つの条件は再送の可否判定とそろえてあるため、
              // 内容の条件だけを見て再送が可能な場合に限り廃棄します。
              // この試行がエラー処理で永続化した途中のターンも、
              // 再送時に取り除きます。残り回数を使い切った場合や
              // 再送の対象外のエラーで結局再送しない場合は、
              // どのみちこのターンが失敗します。廃棄の影響は、
              // 呼び出し元に一部も届いていない試行に属するツール呼び出しが
              // 実行されなくなるところまでです。
              if (
                isFlushedToolCallPark(chunk) &&
                !streamYieldedContentChunk &&
                transportContinuationText.trim().length === 0
              ) {
                continue;
              }
              if (hasCandidateOutput(chunk)) {
                streamYieldedChunk = true;
                streamYieldedAnyChunk = true;
              }
              if (hasNonThoughtCandidateParts(chunk)) {
                streamYieldedContentChunk = true;
              }
              if (hasVisibleNonToolCandidateParts(chunk)) {
                streamYieldedVisibleContent = true;
              }
              // Mirror the visible text into the continuation buffer as it is
              // yielded. Reading it back off history is not an option on the
              // transport path: processStreamResponse deliberately does NOT
              // persist a text-only partial turn when the stream throws, so at
              // the catch below history holds nothing about what the user
              // already saw.
              //
              // 日本語
              // 表示用テキストを送り出すとき、続行用バッファにも控えます。
              // 接続切断からの復旧では履歴から読み戻せません。
              // ストリームが例外を出すと、processStreamResponse は意図的に
              // テキストだけの途中のターンを永続化しないためです。
              // 後続の catch に到達しても、ユーザーがすでに見た内容は
              // 履歴には残っていません。
              const chunkParts = chunk.candidates?.[0]?.content?.parts;
              // The processor consolidates its own parts in place before
              // throwing. Keep text independent, but share late phase updates.
              //
              // 日本語
              // ストリーム処理部は例外を投げる前に自分の要素をその場でまとめます。
              // テキストは独立して保持し、後から更新されるフェーズの情報は共有します。
              transportAttemptParts.push(
                ...(chunkParts ?? [])
                  .filter(isPlainTextPart)
                  .map((part) => ({ ...part })),
              );
              if (chunkParts?.some((part) => part.functionCall)) {
                streamYieldedFunctionCall = true;
              }
              const fr = chunk.candidates?.[0]?.finishReason;
              if (fr) lastFinishReason = fr;
              yield { type: StreamEventType.CHUNK, value: chunk };
            }

            lastError = null;
            // The merge itself now happens inside `processStreamResponse`,
            // which folds the prefix into the parts before it writes either
            // the JSONL record or the history turn (issue #8094). Merging
            // again here would risk double-applying it: the dedup helper only
            // strips a replayed prefix that clears its significance floor, so
            // a short prefix would survive the second pass and be doubled.
            //
            // 日本語
            // 結合処理は processStreamResponse 内で行うようになりました。
            // JSONL の記録や履歴ターンを書き込む前に、続行前のテキストを
            // ストリームの要素へ取り込みます（#8094）。
            // ここで再び結合すると、二重に取り込むおそれがあります。
            // 重複除去は再出力された一致範囲が一定以上の場合だけ適用するため、
            // 短い接頭部分は二度目の判定を通り抜けて
            transportContinuationPrefix = [];
            break;
          } catch (error) {
            if (error instanceof LlmRequestPreparationError) throw error;
            lastError = error;
            if (params.config?.abortSignal?.aborted) throw error;
            // This attempt is over; fold what it delivered into the running
            // buffer before any branch below reads it. Doing this here rather
            // than per chunk keeps the overlap scan anchored at the attempt
            // boundary, which is the only place a replay can occur.
            //
            // 日本語
            // 二重に入ることがあるためです。
            // この試行が終わったので、後続の分岐が読む前に、
            // 配信済みの内容を蓄積バッファに取り込みます。
            // チャンクごとに行わないことで、前のテキストが再出力される唯一の箇所である試行の境目で重複を検査できます。
            foldTransportAttemptText();

            const toolArgumentStall = getToolArgumentStallRetryError(error);
            const retryError = toolArgumentStall ?? error;

            // Handle rate-limit / throttling errors returned as stream content.
            // These arrive as StreamContentError with finish_reason="error_finish"
            // from the pipeline, containing the throttling message in the content.
            // Covers TPM throttling, GLM rate limits, and other provider throttling.
            // Classify once per failed attempt; reused by the rate-limit
            // diagnostics below and the transport-retry decision further down.
            //
            // 日本語
            // ストリームのデータとして返るレート制限やスロットリングのエラーを処理します。
            // パイプラインから finish_reason="error_finish" の StreamContentError として届き、
            // ストリームの内容に制限に関するメッセージが含まれます。
            // 1 分あたりのトークン数、GLM のレート制限、そのほかのプロバイダーによる制限を扱います。
            // 失敗した試行ごとに一度だけ分類し、
            // 後続のレート制限の診断と接続エラー後の再試行の判定で再利用します。
            const classification = classifyRetryError(retryError, {
              authType: cgConfig?.authType,
              extraRetryErrorCodes,
            });

            // Permanent quota exhaustion (e.g. Bailian token-plan "1-week
            // quota has been exhausted, will reset at ...") can arrive
            // mid-stream as a StreamContentError, bypassing retryWithBackoff
            // (which only wraps stream establishment). Fast-fail before the
            // rate-limit branch: its 429 code would otherwise schedule a 1-5
            // minute delay on an error that cannot succeed until the reset
            // time. Throws a plain Error (no .status) and skips model
            // fallback, matching the retryWithBackoff fast-fail.
            //
            // 日本語
            // リセットまで回復しないクォータ超過は、たとえば Bailian のトークンプランの
            // 週次クォータを使い切ったときに起きます。
            // StreamContentError として途中で届くことがあり、ストリーム接続だけを
            // 対象とする retryWithBackoff では捕捉できません。
            // レート制限の分岐より先に失敗を確定します。そうしないと 429 を見て 1～5 分待機しますが、
            // この場合はリセット時刻まで再試行しても成功しません。
            // .status のない通常の Error を投げ、モデルの切り替えを省略します。
            // retryWithBackoff がクォータ超過を検出した場合と同じ扱いです。
            if (isQuotaExhaustedError(retryError)) {
              debugLogger.warn('Quota exhausted mid-stream, fast-failing', {
                retryPath: 'stream',
                retryDecision: 'fail-fast',
                errorKind: classification.kind,
                classificationReason: classification.reason,
              });
              throw new Error(formatQuotaExhaustedMessage(error), {
                cause: error,
              });
            }

            if (
              error instanceof ResponsesHttpError &&
              error.headers.get('x-should-retry') === 'false'
            ) {
              throw error;
            }
            const isRateLimit = isRateLimitError(
              retryError,
              extraRetryErrorCodes,
            );
            if (isRateLimit) {
              const details = getRateLimitErrorDetails(error);
              // The classifier is observation-only here; stream retry control
              // remains governed by isRateLimitError and the retry budget.
              //
              // 日本語
              // ここでの分類は診断にだけ使います。
              // ストリームの再試行は引き続き isRateLimitError と残り試行回数で決まります。
              const diagnosticFields = {
                classificationDiagnosis: classification.diagnosis,
                errorKind: classification.kind,
                classificationReason: classification.reason,
                ...details,
              };

              if (rateLimitRetryCount < maxRateLimitRetries) {
                // Discard any partial assistant turn from the failed attempt
                // before scheduling the retry, so a stale partial does not leak
                // into history or the JSONL transcript.
                //
                // 日本語
                // 再試行を設定する前に、失敗した試行から残った途中のアシスタントターンを破棄します。
                // これにより古い途中の出力が
                // 履歴や JSONL の記録に混ざりません。
                self.popPendingPartialAssistantTurn();
                rateLimitRetryCount++;
                const delayMs = getRateLimitRetryDelayMs(rateLimitRetryCount, {
                  ...RATE_LIMIT_RETRY_OPTIONS,
                  initialDelayMs: retryInitialDelayMs,
                  maxDelayMs: retryMaxDelayMs,
                  error,
                });
                const message = parseAndFormatApiError(
                  error instanceof Error ? error.message : String(error),
                );
                debugLogger.warn('Rate limit retry scheduled', {
                  retryPath: 'stream',
                  retryDecision: 'retry',
                  attempt: rateLimitRetryCount,
                  maxRetries: maxRateLimitRetries,
                  retryDelayMs: delayMs,
                  ...diagnosticFields,
                });
                const { promise: delayPromise, skip } = delay(
                  delayMs,
                  params.config?.abortSignal,
                );
                resetTransportContinuation();
                yield {
                  type: StreamEventType.RETRY,
                  retryInfo: {
                    message,
                    attempt: rateLimitRetryCount,
                    maxRetries: maxRateLimitRetries,
                    delayMs,
                    skipDelay: skip,
                  },
                };
                await delayPromise;
                rearmQuietAcceptanceIfBudgetSpent();
                continue;
              }

              debugLogger.warn('Rate limit retry exhausted', {
                retryPath: 'stream',
                retryDecision: 'exhausted',
                attempts: rateLimitRetryCount,
                maxRetries: maxRateLimitRetries,
                ...diagnosticFields,
              });
            }

            // Computed above the recovery gates because a status-less upstream
            // failure that is really an oversized-payload rejection has to
            // reach the one-shot compaction below instead of being re-sent:
            // re-sending cannot shrink a request, and the continuation arm
            // would re-send it strictly larger. A reverse proxy in front of the
            // endpoint can reject the serialized request with a bare HTTP 413
            // (no token wording) even below the token-based compaction
            // threshold; it recovers through the same one-shot path (#10380).
            //
            // 日本語
            // 復旧方法を判定する前に計算します。HTTP ステータスのない上流エラーでも、
            // 実際にはリクエストサイズの上限超過なら、
            // 再送せずに後続の一回限りの圧縮へ進む必要があります。
            // 再送はリクエストを小さくできず、
            // 続行では元より大きくなります。エンドポイントの手前のリバースプロキシが
            // シリアライズしたリクエストを HTTP 413 だけで拒否する場合もあります。
            // トークン数に関する文言がなく、圧縮閾値に届いていない場合も、
            // 同じ一回限りの圧縮経路で復旧します（#10380）。
            const contextOverflow = getContextLengthExceededInfo(retryError);
            const requestPayloadOverflow =
              getRequestPayloadTooLargeInfo(retryError);

            // HTTP establishment failures already exhausted retryWithBackoff;
            // only server errors raised while reading the stream join replay.
            //
            // 日本語
            // HTTP 接続を確立できなかった場合は retryWithBackoff の再試行をすでに使い切っています。
            // ここで再送の対象にするサーバーエラーはストリームを読み込んでいる最中に発生したものです。
            const isServerStreamError =
              streamEstablished &&
              !isRateLimit &&
              (classification.kind === 'http' ||
                classification.kind === 'sse-provider') &&
              classification.diagnosis === 'retryable' &&
              classification.statusCode !== undefined &&
              classification.statusCode >= 500 &&
              classification.statusCode < 600;
            // The classes a cut may be resumed from: a curated socket-level
            // failure, and a status-less upstream failure the provider traced
            // with its own request id. The latter is what a gateway error
            // frame pushed into an already-200 stream produces, and it can
            // only be decided here: retryWithBackoff resolved when the stream
            // was established, before a single frame was parsed. The overflow
            // exclusion narrows only that class, so a socket cut keeps the
            // verdict it had before this branch existed.
            //
            // 日本語
            // 中断した応答を続行できるエラーには、対象のソケットエラーと、
            // HTTP ステータスがなく、プロバイダー自身のリクエスト ID を伴う
            // 上流のエラーがあります。後者は、すでに HTTP 200 を返した
            // ストリームにゲートウェイのエラーフレームが流れてくる場合に発生します。
            // retryWithBackoff はストリーム接続が確立した時点で完了し、
            // まだ最初のフレームすら解析していないため、判定できるのはここです。
            // 上限超過の除外は後者だけに適用し、
            // ソケット切断の判定はこの分岐を追加する前と同じです。
            const isContinuableStreamCut =
              isRetryableStreamTransportError(classification) ||
              (isRetryableStatuslessUpstreamError(classification) &&
                !contextOverflow.isExceeded &&
                !requestPayloadOverflow.isTooLarge);
            // Replay admits one class more than continuation does: a server
            // error raised while reading an established stream (#11634) is
            // worth re-sending from scratch, but is not a cut this branch may
            // ask the model to resume from.
            //
            // 日本語
            // 再送は、続行の対象に加えてもう一種類を扱います。
            // 確立済みストリームの読み込み中に起きたサーバーエラー（#11634）は、
            // リクエストを先頭からやり直す価値がありますが、
            // モデルに途中からの続行を求められる切断には該当しません。
            const isReplayableStreamError =
              isContinuableStreamCut || isServerStreamError;
            const toolArgumentStallBudgetLeft =
              !toolArgumentStall ||
              toolArgumentStallRetryCount <
                STREAM_RETRY_CONFIG.maxToolArgumentStallRetries;

            // Replay transient server errors and curated socket-level failures
            // before any content (non-thought output) has reached callers.
            // Thinking-only output does not block the replay: such an
            // attempt persists nothing (error-path persistence
            // requires a delivered functionCall, which this gate
            // excludes), and the partial turn is popped wholesale
            // below as defense in depth — so nothing the caller saw
            // from that attempt can appear twice. Thinking models can
            // spend minutes in that phase, exactly when gateways
            // close long-lived SSE connections (#7832).
            //
            // A consumer that retracts delivered output on a fresh retry
            // (the Hosted Harness) replays even after content delivery: the
            // resend replaces the retracted output, where a continuation
            // answered with a fresh full answer would glue it back on
            // (#13319). Such sends never take the continuation arm below.
            //
            // 日本語
            // 思考以外の出力が一切呼び出し元に届く前であれば、
            // 一時的なサーバーエラーや対象のソケットエラーに対して再送します。
            // 思考だけが出力されていても再送できます。
            // この場合は何も永続化されません。
            // エラー時に永続化するには functionCall が配信済みである必要がありますが、
            // この判定ではその場合を除外します。念のため後続処理で途中のターンも
            // まとめて取り除くため、呼び出し元がこの試行で見た内容が
            // 二重に現れることはありません。思考モデルはこの段階に
            // 数分をかけることがあり、その間にゲートウェイが
            // 長時間開いた SSE 接続を閉じることがあります（#7832）。
            //
            // Hosted Harness のように最初からやり直す再試行で配信済みの出力を取り消す受信側は、
            // 一部を配信した後でも再送します。
            // 再送なら取り消した出力を置き換えられます。途中からの続行を依頼して
            // モデルが回答全体を返すと、前の出力の後ろに回答全体がつながり、
            // 結果が重複します（#13319）。この種の送信は後続の続行経路に入りません。
            const replayAdmitsDeliveredContent =
              options?.retractDeliveredOutputOnRetry === true;
            const replayAdmitsCutFunctionCalls =
              options?.retractToolCallsOnRetry === true &&
              !streamYieldedVisibleContent;
            const canReplayAttempt =
              replayAdmitsDeliveredContent ||
              ((!streamYieldedContentChunk || replayAdmitsCutFunctionCalls) &&
                // `streamYieldedContentChunk` is per-attempt, so on its own it
                // cannot tell "nothing has been delivered" from "this attempt
                // was cut while thinking, after earlier attempts already put
                // text on screen". Only the first is replayable; replaying the
                // second discards output the caller is watching. The
                // accumulated buffer is what distinguishes them, and it must be
                // consulted here because this branch is checked before the
                // continuation one below.
                //
                // 日本語
                // streamYieldedContentChunk は試行単位のため、これだけでは
                // 「何も配信されていない」状態と、
                // 「以前の試行のテキストが表示され、今回の試行は思考中に
                // 途切れた」状態を区別できません。再送が可能なのは前者だけで、
                // 後者を再送すると呼び出し元が見ている出力を捨ててしまいます。
                // 蓄積バッファを見れば区別できます。この分岐は後続の続行判定より
                // 先に調べるため、ここでバッファを
                // 参照する必要があります。
                transportContinuationText.trim().length === 0);
            if (
              isReplayableStreamError &&
              canReplayAttempt &&
              streamReplayRetryCount < STREAM_RETRY_CONFIG.maxRetries &&
              toolArgumentStallBudgetLeft
            ) {
              self.popPendingPartialAssistantTurn();
              streamReplayRetryCount++;
              if (toolArgumentStall) toolArgumentStallRetryCount++;
              const delayMs =
                STREAM_RETRY_CONFIG.initialDelayMs * streamReplayRetryCount;
              debugLogger.warn(
                isServerStreamError
                  ? 'Server stream retry scheduled'
                  : 'Transport stream retry scheduled',
                {
                  retryPath: 'stream',
                  retryDecision: 'retry',
                  attempt: streamReplayRetryCount,
                  maxRetries: STREAM_RETRY_CONFIG.maxRetries,
                  retryDelayMs: delayMs,
                  yieldedNonContentChunks: streamYieldedChunk,
                  errorKind: classification.kind,
                  transportCode: classification.transportCode,
                  classificationReason: classification.reason,
                  providerCode: classification.providerCode,
                  requestId: classification.requestId,
                  ...(isServerStreamError && {
                    statusCode: classification.statusCode,
                  }),
                },
              );
              yield {
                type: StreamEventType.RETRY,
                retryDiagnostics: toRetryDiagnostics(classification),
              };
              // A replay is a fresh restart, so anything a previous
              // continuation had staged must go. Without
              // `retractDeliveredOutputOnRetry` the gate above admits only an
              // empty accumulated buffer, which leaves nothing for this to
              // clear; with it the buffer holds the delivered text the caller
              // is about to retract, and clearing it keeps the resend from
              // asking the model to resume output the caller no longer has.
              //
              // 日本語
              // 再送は最初からやり直す処理なので、先行する続行が
              // 準備した内容を消します。
              // retractDeliveredOutputOnRetry が無効なら、上の条件を通過できるのは
              // 蓄積バッファが空のときだけで、消す内容はありません。
              // 有効なら、バッファには呼び出し元が取り消す直前の
              // 配信済みテキストが残っています。消去することで、
              // 呼び出し元にもう残っていない出力の続きを再送時にモデルへ求めずに済みます。
              resetTransportContinuation();
              suppressNextRetryEvent = true;
              await delay(delayMs, params.config?.abortSignal).promise;
              rearmQuietAcceptanceIfBudgetSpent();
              continue;
            }
            // Continuation recovery (issue #7832). Once answer text has been
            // delivered, replaying is off the table — it would duplicate what
            // the caller already has — but propagating is not the only
            // alternative left. Gateways that cap SSE connection lifetime
            // (DashScope closes at ~3-5 min) cut long generations partway
            // through the answer, which is precisely when the replay gate is
            // shut, so large outputs failed outright however many retries were
            // configured. Instead of replaying, keep the delivered text and
            // ask the model to continue from it — the same shape the MAX_TOKENS
            // truncation path already uses: show the model its own partial
            // output, inject a resume instruction, and signal the UI with
            // `isContinuation` so it keeps its text buffer rather than
            // discarding it.
            //
            // A cut that delivered a `functionCall` is excluded: injecting a
            // user turn between a `functionCall` and its `functionResponse`
            // produces a sequence providers reject (the same constraint the
            // MAX_TOKENS recovery loop enforces via its `hasFunctionCall`
            // check), and the scheduler's repair path already covers it.
            // A closed finish reason on an attempt that produced output of its
            // own means that answer already completed (or was definitively
            // blocked) — the failure landed while the SDK was absorbing
            // trailing metadata, so there is nothing to resume and a
            // continuation would only fabricate a tail into durable history.
            // MAX_TOKENS stays continuable: it marks a *truncated* answer, the
            // exact shape this arm exists for.
            // The yielded finish reason governs when one reached the
            // caller; when the tool-result deferral stripped it from the
            // yielded chunks, the close survives only in what
            // processStreamResponse observed.
            //
            // 日本語
            // 中断した応答の続行による復旧です（#7832）。回答のテキストを
            // 配信してから再送すると呼び出し元で同じ内容が重複するため、
            // そのままエラーを返す以外の復旧方法として続行します。
            // SSE 接続の存続時間を制限するゲートウェイ
            // （DashScope は約 3～5 分で切断）は、長い回答を生成している途中で
            // 切断します。この時点では再送できないため、
            // 再試行回数をいくつに設定しても、長い出力は失敗していました。
            // 配信済みのテキストを保持し、
            // その地点からの続行をモデルに求めます。MAX_TOKENS で途切れたときと
            // 同様に、モデルに自分が生成した途中の出力を見せ、
            // 続行の指示を加えます。UI には
            // isContinuation を通知して、テキストバッファを
            // そのまま残してもらいます。
            //
            // functionCall を配信済みの切断は対象外です。
            // functionCall と対応する functionResponse の間にユーザーターンを加えると、
            // プロバイダーが拒否する並びになります。
            // MAX_TOKENS からの復旧も hasFunctionCall で同じ条件を検査し、
            // スケジューラーの補修経路がすでにこの場合を扱います。
            // 試行自身が出力を生成し、回答の終了を示す終了理由を受け取っていた場合は、
            // 回答がすでに完了したか、続行できないと確定したことを意味します。
            // この場合は SDK が末尾のメタデータを受け取っている間に失敗したので、
            // 続行する内容はありません。続行すると作り出した回答の末尾が
            // 永続履歴に残ってしまいます。
            // MAX_TOKENS の場合は続行できます。出力上限で回答が途中までになった状況こそ、
            // この経路が扱う対象です。
            // 呼び出し元まで終了理由が届いた場合はその値で判定します。
            // ツール結果の処理が終了理由を後回しにして配信チャンクから除いた場合は、
            // processStreamResponse が観測した値にだけ
            // 終了理由が残ります。
            const attemptFinishReason =
              lastFinishReason ?? self.lastObservedClosedFinishReason;
            // Scoped to an attempt that closed *with output of its own*. The
            // fabricated tail this veto exists to prevent needs something to
            // fabricate onto: an attempt that contributed no visible part —
            // a bare finish chunk, which is what a model returns when asked to
            // resume an answer it considers complete — leaves the turn with
            // nothing persisted and every other arm shut, so refusing the
            // continuation there strands prose an earlier attempt delivered.
            //
            // 日本語
            // この除外は試行自身の出力があって終了した場合に限定します。
            // 不要な末尾を生成しないようにする条件ですが、試行が表示可能な要素を
            // 一切返さない場合もあります。モデル自身が回答は完了済みと判断して
            // 続行要求に対して終了チャンクだけを返す場合がその例です。
            // この場合は何も永続化されず、
            // ほかの復旧経路もすべて閉じているので、ここでも続行を拒否すると
            // 以前の試行で配信した本文を履歴に保存できません。
            const attemptClosedWithOwnOutput =
              attemptFinishReason !== undefined &&
              CLOSED_FINISH_REASONS.has(attemptFinishReason) &&
              streamYieldedContentChunk;
            // A consumer retracting delivered output replays instead: a
            // continuation tail is only correct when the provider honors the
            // resume instruction, and a restart is indistinguishable from a
            // perfect continuation — so append is not safe for it (#13319).
            //
            // 日本語
            // 配信済みの出力を取り消す受信側は再送します。
            // 続行の末尾を追記して正しくなるのは、プロバイダーが続行指示を守った場合だけです。
            // 先頭から生成し直した回答と正しく続行した回答を区別できないため、
            // この受信側では追記を安全に行えません（#13319）。
            const canContinueAfterTransportCut =
              isContinuableStreamCut &&
              !replayAdmitsDeliveredContent &&
              !attemptClosedWithOwnOutput &&
              !streamYieldedFunctionCall &&
              transportContinuationText.trim().length > 0 &&
              transportContinuationCount <
                STREAM_RETRY_CONFIG.maxContinuationRetries &&
              toolArgumentStallBudgetLeft;
            if (canContinueAfterTransportCut) {
              self.popPendingPartialAssistantTurn();
              transportContinuationCount++;
              if (toolArgumentStall) toolArgumentStallRetryCount++;
              // Everything delivered so far — across earlier continuation
              // attempts too, since `transportContinuationText` accumulates
              // and is never reset while continuing. Each attempt's own text
              // was folded in at the catch above with its replayed overlap
              // stripped, so this carries no fragment twice.
              //
              // 日本語
              // 前の続行試行も含めて、これまでに配信した内容全体です。
              // transportContinuationText は内容を蓄積し、
              // 続行中はリセットしません。試行ごとのテキストは
              // 上の catch で再出力との重複を除いて取り込んだため、
              // 同じ断片は二重に含まれません。
              transportContinuationPrefix = transportContinuationParts;
              pendingTransportPrefix = transportContinuationPrefix;
              const delayMs =
                STREAM_RETRY_CONFIG.initialDelayMs * transportContinuationCount;
              debugLogger.warn('Transport stream continuation scheduled', {
                retryPath: 'stream',
                retryDecision: 'continue',
                attempt: transportContinuationCount,
                maxRetries: STREAM_RETRY_CONFIG.maxContinuationRetries,
                retryDelayMs: delayMs,
                errorKind: classification.kind,
                transportCode: classification.transportCode,
                classificationReason: classification.reason,
                providerCode: classification.providerCode,
                requestId: classification.requestId,
                deliveredChars: transportContinuationText.length,
              });
              // `isContinuation` keeps the UI's text buffer, so the next
              // attempt's chunks append to what is already on screen instead
              // of replacing it. The delivered text and the resume
              // instruction ride along in `buildAttemptContents()`.
              //
              // 日本語
              // isContinuation を指定すると UI はテキストバッファを保持し、
              // 次の試行のチャンクをすでに表示中の内容に続けます。
              // 配信済みのテキストと続行指示は
              // buildAttemptContents() で一緒に渡します。
              yield {
                type: StreamEventType.RETRY,
                retryDiagnostics: toRetryDiagnostics(classification),
                isContinuation: true,
              };
              suppressNextRetryEvent = true;
              await delay(delayMs, params.config?.abortSignal).promise;
              rearmQuietAcceptanceIfBudgetSpent();
              continue;
            }
            if (isReplayableStreamError) {
              // Reached only when neither branch above fired: content was
              // already delivered so replaying would duplicate it, the
              // replay budget is exhausted, or continuation is unavailable
              // (function-call cut, no text to anchor on, its own budget
              // exhausted, or a closed finish reason — the attempt's answer
              // already completed, so there was nothing to resume).
              //
              // 日本語
              // 上のどちらの分岐にも入らなかった場合だけここに来ます。
              // 出力が配信済みで再送すると重複するか、
              // 再送回数を使い切ったか、続行が不可能な場合です。
              // ツール呼び出し後の切断、続行する元のテキストがない場合、続行回数を使い切った場合や、
              // 終了理由が回答の完了を示す場合は続行できません。
              // 回答が完了していれば再開すべき箇所がありません。
              debugLogger.warn(
                isServerStreamError
                  ? 'Server stream retry not taken'
                  : 'Transport stream retry not taken',
                {
                  retryPath: 'stream',
                  retryDecision: !toolArgumentStallBudgetLeft
                    ? 'tool_argument_stall_exhausted'
                    : canReplayAttempt
                      ? 'exhausted'
                      : attemptClosedWithOwnOutput
                        ? 'skipped_terminal_finish_reason'
                        : 'skipped_after_content',
                  attempts: streamReplayRetryCount,
                  maxRetries: STREAM_RETRY_CONFIG.maxRetries,
                  continuationAttempts: transportContinuationCount,
                  maxContinuationRetries:
                    STREAM_RETRY_CONFIG.maxContinuationRetries,
                  errorKind: classification.kind,
                  transportCode: classification.transportCode,
                  classificationReason: classification.reason,
                  providerCode: classification.providerCode,
                  requestId: classification.requestId,
                  ...(isServerStreamError && {
                    statusCode: classification.statusCode,
                  }),
                },
              );
            }

            // Both detectors were computed above the recovery gates, so that a
            // status-less upstream failure could be kept out of them.
            //
            // 日本語
            // HTTP ステータスのない上流エラーを復旧対象から除けるよう、
            // 二つの検出結果は復旧の判定より前に計算しています。
            if (
              contextOverflow.isExceeded ||
              requestPayloadOverflow.isTooLarge
            ) {
              // Server-limit fallback for omni media (server-feedback-driven
              // transport guard): a request carrying oss:// media that the
              // server rejected as over its input limit is retried with the
              // media degraded one guard-ladder rung further. Runs BEFORE
              // reactive compression — history compression cannot shrink
              // media tokens, which dominate these rejections. Bounded by
              // the guard's maxTransportPasses and only armed when a
              // normalized omni processing config exists (omni sessions).
              //
              // 日本語
              // マルチモーダルメディアをサーバーが上限超過で拒否した場合の代替処理です。
              // oss:// のメディアを持つリクエストが
              // サーバーの入力上限を超えた場合、
              // 送信時の調整段階を一つ進めてメディアを軽量化し、再試行します。
              // 上限超過後の履歴圧縮より先に行います。履歴圧縮では
              // この種の拒否の主因となるメディアのトークン数を減らせません。
              // 回数は maxTransportPasses で制限し、正規化済みの
              // メディア処理設定があるマルチモーダルセッションでだけ有効にします。
              const omniDegradeMaxAttempts =
                self.config.getOmniProcessingConfig?.()?.limits
                  .maxTransportPasses ?? 0;
              if (
                contextOverflow.isExceeded &&
                !exactRoute &&
                omniMediaDegradeAttempts < omniDegradeMaxAttempts
              ) {
                const degradeAttempt = omniMediaDegradeAttempts++;
                let degradeOutcome:
                  | { replacedParts: number; degradedResources: number }
                  | undefined;
                try {
                  // Dynamic import keeps the omni pipeline out of the send
                  // path for non-omni sessions (mirrors fileUtils).
                  //
                  // 日本語
                  // 動的インポートにより、マルチモーダルでないセッションの送信経路では
                  // メディア処理を読み込みません。fileUtils と同じ構成です。
                  const { degradeOmniMediaAfterServerReject } = await import(
                    '../omni/reactive-degrade.js'
                  );
                  degradeOutcome = await degradeOmniMediaAfterServerReject(
                    self.config,
                    self.history,
                    degradeAttempt,
                    {
                      signal: params.config?.abortSignal,
                      observedLimitTokens: contextOverflow.limitTokens,
                    },
                  );
                } catch (degradeError) {
                  if (
                    params.config?.abortSignal?.aborted ||
                    isAbortError(degradeError)
                  ) {
                    throw degradeError;
                  }
                  debugLogger.warn(
                    'Omni media degradation fallback failed.',
                    degradeError,
                  );
                }
                if (degradeOutcome && degradeOutcome.replacedParts > 0) {
                  self.popPendingPartialAssistantTurn();
                  requestContents = self.getRequestHistoryForRoute(
                    currentUserContent,
                    requestModalities,
                  );
                  debugLogger.warn(
                    `Server input limit exceeded; degraded ` +
                      `${degradeOutcome.degradedResources} omni media ` +
                      `resource(s) in place (attempt ${degradeAttempt + 1}/` +
                      `${omniDegradeMaxAttempts}); retrying.`,
                  );
                  resetTransportContinuation();
                  yield { type: StreamEventType.RETRY };
                  suppressNextRetryEvent = true;
                  rearmQuietAcceptanceIfBudgetSpent();
                  continue;
                }
              }
              // Whether this pass (or a previous one) spent the one-shot
              // payload-overflow recovery; when it did and the error is
              // still a payload overflow, the wrap below turns it into an
              // actionable error (#10380).
              //
              // 日本語
              // 今回またはそれ以前の試行で、ペイロード超過に対する一度限りの
              // 復旧を使ったかどうかを表します。使用後も上限を超えるなら、
              // 後続のエラー変換で対処方法を示すエラーに
              // 切り替えます（#10380）。
              let attemptedPayloadRecovery = false;
              let reactiveInfo: ChatCompressionInfo | undefined;
              let payloadRecoveryThrew = false;
              if (!exactRoute && !reactiveCompressionAttempted) {
                reactiveCompressionAttempted = true;
                attemptedPayloadRecovery = requestPayloadOverflow.isTooLarge;
                // Only the provider-reported actual count is authoritative.
                // Limit/config/default fallbacks are projections and must
                // keep the estimated marker in compression banners.
                //
                // 日本語
                // 確定値として扱えるトークン数はプロバイダーが実測した値だけです。
                // 上限、設定値、既定値から得た代替値はいずれも推定なので、
                // 圧縮の通知では推定値であることを示します。
                const reactiveOriginalTokenCountIsEstimated =
                  contextOverflow.actualTokens === undefined;
                // A bare HTTP 413 carries no provider token counts — the
                // gateway rejected the serialized BYTE size below any token
                // threshold. Falling back to the full context window here
                // would anchor compress()'s newTokenCount math on the window
                // and stamp the post-compaction count ≈ window − visible
                // history (orders of magnitude above the real size), which
                // then force-re-compacts the just-compacted history or
                // false-trips the session-token limit on the next turn
                // (#10380). Anchor on a local estimate of the actual
                // history instead — the same estimator the compaction
                // service's missing-usage accounting path uses.
                //
                // 日本語
                // HTTP 413 だけではプロバイダーのトークン数は分かりません。
                // ゲートウェイはトークン数による閾値に達する前に
                // シリアライズ済みのバイト数を理由に拒否しています。
                // ここでコンテキスト枠全体を代替値にすると、compress() の newTokenCount はそこを基準に計算され、
                // 圧縮後のカウントが「枠全体 − 表示可能な履歴」に近くなります。
                // 実際の大きさより桁違いに大きいため、
                // 圧縮したばかりの履歴を再び圧縮したり、
                // 次のターンでセッショントークンの上限を誤って適用したりします（#10380）。
                // 実際の履歴をローカルで推定して基準にします。
                // 圧縮サービスも使用量が返らない場合の集計に
                // 同じ推定処理を使っています。
                const reactiveOriginalTokenCount =
                  contextOverflow.actualTokens ??
                  contextOverflow.limitTokens ??
                  (requestPayloadOverflow.isTooLarge
                    ? estimateContentTokens(
                        self.getHistoryShallow(true),
                        resolveSlimmingConfig(self.config.getChatCompression())
                          .imageTokenEstimate,
                      )
                    : (cgConfig?.contextWindowSize ?? DEFAULT_TOKEN_LIMIT));
                debugLogger.warn(
                  requestPayloadOverflow.isTooLarge
                    ? 'Request body rejected with HTTP 413; attempting reactive compression.'
                    : 'Context length exceeded; attempting reactive compression.',
                );
                // The failed text stream no longer owns cancellation recording.
                //
                // 日本語
                // 失敗したテキストストリームは、ここから先のキャンセルの記録を担当しません。
                if (!streamYieldedFunctionCall) {
                  pendingTransportPrefix = transportContinuationParts;
                }
                try {
                  reactiveInfo = await self.tryCompress(
                    prompt_id,
                    true,
                    params.config?.abortSignal,
                    {
                      originalTokenCountOverride: {
                        count: reactiveOriginalTokenCount,
                        isEstimated: reactiveOriginalTokenCountIsEstimated,
                      },
                      precomputedEffectiveTokens: reactiveOriginalTokenCount,
                      // The ceiling this very error reported. Sizing the
                      // retry against the inferred window instead re-posts the
                      // oversize history to the server that just rejected it
                      // (#13432). `limitKind` says whether that number bounds
                      // the window or only the prompt: an input bound cannot
                      // size the output budget (#13876).
                      //
                      // 日本語
                      // このエラー自身が報告した上限です。
                      // 推定したコンテキスト枠を使って再試行時のサイズを決めると、
                      // 履歴がまだ大きすぎる状態で、拒否したサーバーにもう一度送ってしまいます
                      // （#13432）。limitKind はその数値がコンテキスト枠全体に対する上限か、
                      // プロンプトだけの上限かを表します。入力上限からは
                      // 出力枠の大きさを決められません（#13876）。
                      observedServerCeiling: contextOverflow.limitTokens,
                      observedServerCeilingKind: contextOverflow.limitKind,
                      requestGenerationConfig: params.config,
                      requestRouteKey,
                      trigger: 'auto',
                      requestPayloadTooLarge: requestPayloadOverflow.isTooLarge,
                    },
                  );

                  if (
                    reactiveInfo.compressionStatus ===
                    CompressionStatus.COMPRESSED
                  ) {
                    // No-op today: tryCompress's setHistory has already
                    // cleared the marker. Kept for uniformity with the
                    // other retry branches in case a future in-place
                    // tryCompress stops resetting it.
                    //
                    // 日本語
                    // 現時点では何も起こりません。tryCompress 内の setHistory が
                    // すでにマーカーを消しています。将来 tryCompress が履歴をその場で更新し、
                    // マーカーをリセットしなくなる場合に備えて、
                    // ほかの再試行の分岐と同じ処理を残しています。
                    self.popPendingPartialAssistantTurn();

                    // Reactive compression replaces the committed user turn.
                    // Keep its one-shot notice in the rebuilt retry request.
                    //
                    // 日本語
                    // 上限超過後の圧縮では、すでに履歴へ追加したユーザーターンが置き換わります。
                    // 一回限りの通知は、組み立て直した再試行リクエストに残します。
                    const noticeText = manualPlanExitNoticeText;
                    if (
                      noticeText &&
                      !self.history.some((content) =>
                        content.parts?.some((part) =>
                          part.text?.includes(noticeText),
                        ),
                      )
                    ) {
                      const lastContent = self.history.at(-1);
                      if (lastContent?.role === 'user') {
                        lastContent.parts = [
                          ...(lastContent.parts ?? []),
                          { text: noticeText },
                        ];
                      } else {
                        self.history.push(
                          createUserContent([{ text: noticeText }]),
                        );
                      }
                    }

                    // Same one-copy problem for a suppressed hook block: the
                    // compaction replaced the history entry that held it.
                    //
                    // 日本語
                    // 表示を省略したフックのブロックもコピーが一つしかなく、
                    // 圧縮でそのコピーを持つ履歴項目が置き換わりました。
                    if (options?.suppressedHookContext) {
                      const lastContent = self.history.at(-1);
                      const hookContextPart = createUserPromptSubmitContextPart(
                        options.suppressedHookContext,
                      );
                      if (lastContent?.role === 'user') {
                        lastContent.parts = [
                          ...(lastContent.parts ?? []),
                          hookContextPart,
                        ];
                      } else {
                        self.history.push(createUserContent([hookContextPart]));
                      }
                    }
                    requestContents = self.getRequestHistoryForRoute(
                      currentUserContent,
                      requestModalities,
                    );
                    debugLogger.info(
                      `Reactive compression succeeded: ` +
                        `${reactiveInfo.originalTokenCount} -> ` +
                        `${reactiveInfo.newTokenCount} tokens.`,
                    );
                    yield {
                      type: StreamEventType.COMPRESSED,
                      info: reactiveInfo,
                    };
                    // Drop the stale continuation before telling the UI to
                    // clear it: the consumer may cancel at the RETRY yield.
                    //
                    // 日本語
                    // UI に消去を通知する前に、古い続行状態を破棄します。
                    // RETRY を受けた時点で受信側がキャンセルする可能性があります。
                    resetTransportContinuation();
                    yield { type: StreamEventType.RETRY };
                    suppressNextRetryEvent = true;
                    rearmQuietAcceptanceIfBudgetSpent();
                    continue;
                  }

                  debugLogger.warn(
                    requestPayloadOverflow.isTooLarge
                      ? `Reactive compression did not recover request ` +
                          `payload overflow: ` +
                          `status=${reactiveInfo.compressionStatus}.`
                      : `Reactive compression did not recover context ` +
                          `overflow: status=${reactiveInfo.compressionStatus}.`,
                  );
                  if (
                    isCompressionFailureStatus(reactiveInfo.compressionStatus)
                  ) {
                    if (
                      requestPayloadOverflow.isTooLarge &&
                      reactiveInfo.compressionStatus ===
                        CompressionStatus.COMPRESSION_FAILED_API_ERROR
                    ) {
                      payloadRecoveryThrew = true;
                    }
                    // Reactive compression is force=true so tryCompress's
                    // failure branch did not increment the counter. Count it
                    // explicitly as one strike — a single transient error
                    // (network blip, model 5xx) should not permanently latch
                    // the breaker; only repeated reactive failures should.
                    // The only recovery path for a latched counter is a
                    // successful compaction (post-call reset at the COMPRESSED
                    // branch in tryCompress); hard-rescue forwards the counter
                    // as-is since force=true bypasses the breaker.
                    //
                    // 日本語
                    // 上限超過後の圧縮は force=true で行うため、
                    // tryCompress の失敗分岐ではカウンターが増えません。
                    // ここで失敗一回分として加算します。一時的なネットワークエラーや
                    // モデルの 5xx が一度起きただけでは圧縮を停止しません。
                    // 繰り返し失敗した場合にだけ停止します。
                    // カウンターが停止条件を満たした後に解除できるのは、
                    // 圧縮に成功した場合だけです。tryCompress の COMPRESSED 分岐で
                    // 呼び出し後にリセットします。上限到達時の救済は force=true で
                    // 停止判定を通過するため、カウンターはそのまま渡します。
                    self.consecutiveFailures += 1;
                    if (self.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
                      debugLogger.warn(
                        `[compaction] circuit breaker tripped after ${self.consecutiveFailures} consecutive failures (reactive overflow path); auto-compaction will NOOP on the cheap-gate until a successful force compaction resets the counter.`,
                      );
                    }
                  }
                } catch (compressionError) {
                  if (
                    params.config?.abortSignal?.aborted ||
                    isAbortError(compressionError)
                  ) {
                    throw compressionError;
                  }
                  payloadRecoveryThrew = requestPayloadOverflow.isTooLarge;
                  debugLogger.warn(
                    'Reactive compression failed.',
                    compressionError,
                  );
                }
              } else {
                attemptedPayloadRecovery =
                  requestPayloadOverflow.isTooLarge &&
                  reactiveCompressionAttempted &&
                  !exactRoute;
                debugLogger.warn(
                  requestPayloadOverflow.isTooLarge
                    ? 'Reactive compression already attempted; ' +
                        'propagating the request payload overflow error to ' +
                        'caller.'
                    : 'Reactive compression already attempted; ' +
                        'propagating the context overflow error to caller.',
                );
              }
              if (attemptedPayloadRecovery) {
                if (payloadRecoveryThrew) {
                  // The compaction attempt itself failed transiently
                  // (side-query 5xx/reset): this send's one-shot is spent,
                  // but reactiveCompressionAttempted is per-send, so the
                  // next prompt starts fresh and may recover. Propagate the
                  // original 413 — the new-session advice is unearned
                  // (#10380).
                  //
                  // 日本語
                  // 圧縮の試行自体が一時的に失敗しました。
                  // 補助問い合わせの 5xx または接続リセットなどで、今回の送信の復旧枠は使い切っています。
                  // reactiveCompressionAttempted は送信ごとの状態なので、
                  // 次のプロンプトからは改めて復旧を試せます。
                  // 新しいセッションで解決する根拠はないため、元の 413 をそのまま返します。
                  debugLogger.warn(
                    'Request payload overflow recovery failed transiently; ' +
                      'propagating the original 413 so the next send can ' +
                      'retry recovery.',
                  );
                } else {
                  // The one-shot recovery is spent: compaction either was
                  // already attempted or could not shrink the request below
                  // the gateway's byte limit. Re-sending the same history
                  // would keep failing every prompt, so surface an
                  // actionable next step instead of the bare 413 (#10380).
                  // A NOOP without a hook veto means there was no earlier
                  // history to compress, so a new session would not help.
                  //
                  // 日本語
                  // 一度限りの復旧を使いました。すでに圧縮を試したか、
                  // ゲートウェイのバイト上限を下回るまで
                  // リクエストを小さくできませんでした。
                  // 同じ履歴を送り直しても毎回失敗するので、
                  // HTTP 413 だけを返す代わりに、実行できる対処方法を示します（#10380）。
                  // フックによる拒否なしで NOOP なら、圧縮できる以前の履歴がなかったため、
                  // セッションを切り替えても解決しません。
                  debugLogger.warn(
                    'Request payload overflow recovery exhausted; ' +
                      'surfacing actionable 413 error.',
                  );
                  const actionableError = new Error(
                    reactiveInfo?.hookBlockReason !== undefined
                      ? `Model request exceeds the endpoint request-body limit (HTTP 413). Automatic compaction was blocked by a PreCompact hook: ${reactiveInfo.hookBlockReason}`
                      : reactiveInfo?.compressionStatus ===
                          CompressionStatus.NOOP
                        ? REQUEST_PAYLOAD_TOO_LARGE_NOOP_MESSAGE
                        : REQUEST_PAYLOAD_TOO_LARGE_RECOVERY_MESSAGE,
                    { cause: error },
                  );
                  // Reuse the cause-aware lookup that detected the 413: the
                  // shallow top-level getErrorStatus misses cause-wrapped
                  // statuses, and the actionable error would lose its .status
                  // for downstream bucketing (#10380).
                  //
                  // 日本語
                  // HTTP 413 の検出に使った、原因の連鎖もたどる検索を再利用します。
                  // 最上位だけを見る getErrorStatus では原因に包まれたステータスを
                  // 見落とし、対処方法を含むエラーから後段の分類に必要な
                  // .status が失われます（#10380）。
                  const payloadStatus = requestPayloadOverflow.status;
                  if (payloadStatus !== undefined) {
                    Object.assign(actionableError, { status: payloadStatus });
                  }
                  lastError = actionableError;
                }
              }
              break;
            }

            if (
              error instanceof InvalidStreamError &&
              (error.type === 'NO_TOOL_RESULT_PROGRESS_MAX_TOKENS' ||
                (error.type === 'NO_RESPONSE_TEXT' &&
                  lastFinishReason === FinishReason.MAX_TOKENS)) &&
              !maxTokensEscalated &&
              !hasUserMaxTokensOverride &&
              shouldEscalateMaxOutputTokens
            ) {
              lastError = null;
              lastFinishReason = FinishReason.MAX_TOKENS;
              break;
            }

            // Invalid stream responses use INVALID_STREAM_RETRY_CONFIG, which
            // is independent from HTTP retries handled by retryWithBackoff.
            //
            // 日本語
            // 不正なストリーム応答には INVALID_STREAM_RETRY_CONFIG を使います。
            // retryWithBackoff が扱う HTTP の再試行とは別に設定します。
            const isInvalidStreamError = error instanceof InvalidStreamError;
            const maxInvalidStreamRetries =
              isInvalidStreamError && error.type === 'PROTOCOL_TAG_LEAK'
                ? INVALID_STREAM_RETRY_CONFIG.protocolTagLeakMaxRetries
                : INVALID_STREAM_RETRY_CONFIG.transientMaxRetries;
            const invalidStreamRetryCount =
              isInvalidStreamError && error.type === 'PROTOCOL_TAG_LEAK'
                ? protocolTagLeakRetryCount
                : transientInvalidStreamRetryCount;
            if (
              isInvalidStreamError &&
              invalidStreamRetryCount < maxInvalidStreamRetries
            ) {
              self.popPendingPartialAssistantTurn();
              const nextInvalidStreamRetryCount = invalidStreamRetryCount + 1;
              if (error.type === 'PROTOCOL_TAG_LEAK') {
                protocolTagLeakRetryCount = nextInvalidStreamRetryCount;
              } else {
                transientInvalidStreamRetryCount = nextInvalidStreamRetryCount;
              }
              // The armed attempt itself can fail with an invalid-stream
              // error and be rescheduled here; rearm so the acceptance is
              // not lost across error types (a tag-leak retry scheduled
              // after the transient budget is spent must still land armed).
              // Transient-keyed, so a tag-leak-only exhaustion never arms
              // prematurely (#9026, #7039 retry-first).
              //
              // 日本語
              // 受理対象の試行そのものが不正ストリームのエラーで失敗し、
              // ここで組み直されることもあります。エラーの種類が変わっても受理の設定が
              // 失われないように再度有効化します。一時エラー用の枠を使い切った後の
              // タグ漏れの再試行でも有効なままにする必要があります。
              // 一時エラー用の枠を基準にするため、タグ漏れの枠を使い切っただけでは
              // 早まって有効になりません（#9026、#7039 の再試行優先）。
              rearmQuietAcceptanceIfBudgetSpent();
              const delayMs =
                INVALID_STREAM_RETRY_CONFIG.initialDelayMs *
                nextInvalidStreamRetryCount;
              debugLogger.warn(
                `Invalid stream [${(error as InvalidStreamError).type}] ` +
                  `(retry ${nextInvalidStreamRetryCount}/${maxInvalidStreamRetries}). ` +
                  `Waiting ${delayMs / 1000}s before retrying...`,
              );
              logContentRetry(
                self.config,
                new ContentRetryEvent(
                  nextInvalidStreamRetryCount - 1,
                  (error as InvalidStreamError).type,
                  delayMs,
                  model,
                ),
              );
              yield { type: StreamEventType.RETRY };
              await delay(delayMs, params.config?.abortSignal).promise;
              continue;
            }
            break;
          }
        }

        // Max output tokens handling: if the retry loop succeeded but hit
        // MAX_TOKENS, retry once at an escalated output limit only when that
        // would raise the effective initial limit. The escalation target is
        // OUTPUT_TOKEN_CEILING, routed through the same window clamp as the
        // initial request so the retry itself cannot overflow the window.
        // When the initial limit is already at the ceiling (for example the
        // clamp was binding), skip the no-op escalation call but still run
        // continuation recovery on the partial response. These follow-up
        // streams still need the same InvalidStreamError retry guard as the
        // main send loop; otherwise a leaked protocol-tag turn would bypass
        // the primary rollback/retry path entirely.
        //
        // 日本語
        // 出力トークン数の上限処理です。再試行ループに成功しても
        // MAX_TOKENS に達した場合は、初回より実際の出力上限を
        // 引き上げられるときにだけ一度再試行します。
        // OUTPUT_TOKEN_CEILING を引き上げ先とし、初回と同じようにコンテキスト枠で調整することで、
        // 再試行自体が枠を超えないようにします。
        // コンテキスト枠による制約などで初回がすでに引き上げ可能な上限なら、
        // 効果のない再試行は省きます。途中までの応答からの
        // 続行はその場合も行います。後続のストリームにも
        // メインの送信ループと同じ InvalidStreamError に対する再試行判定が必要です。
        // この判定がなければ、プロトコルタグが漏れたターンが
        // 通常のロールバックと再試行を経ずに進みます。
        const rollbackRecoveryAttempt = () => {
          // Pop the partial `model[fc]` FIRST (if processStreamResponse
          // pushed one before re-throwing), THEN the recovery user turn.
          // Reversed order would strand `OUTPUT_RECOVERY_MESSAGE` as a real
          // user turn. Index-checked pop mirrors `popPendingPartialAssistantTurn`
          // above — see the design note above
          // `ORPHAN_TOOL_USE_REPAIR_REASON` for the wedge mechanism and
          // the partial-push marker lifecycle.
          //
          // 日本語
          // processStreamResponse がエラーを投げ直す前に途中の model[fc] を追加した場合は、
          // その項目を先に取り除いてから復旧用のユーザーターンを取り除きます。
          // 順番を逆にすると OUTPUT_RECOVERY_MESSAGE が本物の
          // ユーザーターンとして残ります。インデックスを確認してから取り除く点は
          // 上の popPendingPartialAssistantTurn と同じです。
          // 復旧できなくなる仕組みと、途中出力の追加を示すマーカーの寿命については、
          // ORPHAN_TOOL_USE_REPAIR_REASON の前の設計メモを参照してください。
          const expectedIdx = self.pendingPartialAssistantTurnIndex;
          const lastIdx = self.history.length - 1;
          if (
            expectedIdx !== null &&
            self.history.length > 0 &&
            self.history[lastIdx]?.role === 'model'
          ) {
            if (expectedIdx !== lastIdx) {
              debugLogger.warn(
                `[RECOVERY_POP] Marker/last-index mismatch: ` +
                  `marker=${expectedIdx}, lastIdx=${lastIdx}, ` +
                  `historyLength=${self.history.length}. Popping ` +
                  `last entry as best-effort rollback — investigate ` +
                  `any history mutation between processStreamResponse's ` +
                  `partial push and this catch.`,
              );
            }
            self.history.pop();
            self.clearPendingPartialState();
          }
          if (
            self.history.length > 0 &&
            self.history[self.history.length - 1].role === 'user'
          ) {
            self.history.pop();
          }
        };
        type InvalidStreamRetryEvent =
          | Extract<StreamEvent, { type: StreamEventType.CHUNK }>
          | Extract<StreamEvent, { type: StreamEventType.RETRY }>;
        const streamWithInvalidStreamRetries = async function* (
          buildAttempt: () => {
            requestContents: Content[];
            params: SendMessageParameters;
            rollback: () => void;
          },
          retryEvent: Extract<StreamEvent, { type: StreamEventType.RETRY }> = {
            type: StreamEventType.RETRY,
          },
        ): AsyncGenerator<InvalidStreamRetryEvent> {
          let transientRetryCount = 0;
          let protocolTagLeakRetryCount = 0;
          let acceptQuietToolResultCompletionOnNextAttempt = false;
          for (;;) {
            const attemptState = buildAttempt();
            try {
              const acceptQuietToolResultCompletion =
                acceptQuietToolResultCompletionOnNextAttempt;
              acceptQuietToolResultCompletionOnNextAttempt = false;
              const stream = await self.makeApiCallAndProcessStream(
                model,
                attemptState.requestContents,
                attemptState.params,
                prompt_id,
                requestOverrides,
                requestRouteKey,
                turnGoalContext,
                undefined,
                acceptQuietToolResultCompletion,
                options?.onPreparedRequest,
                promptTokensForClamp,
                retryEvent.isContinuation === true,
                options?.onModelRequestDispatched,
              );
              for await (const chunk of stream) {
                yield { type: StreamEventType.CHUNK, value: chunk };
              }
              return;
            } catch (error) {
              if (attemptState.params.config?.abortSignal?.aborted) throw error;
              attemptState.rollback();
              if (!(error instanceof InvalidStreamError)) throw error;

              const maxContinuationRetries =
                error.type === 'PROTOCOL_TAG_LEAK'
                  ? INVALID_STREAM_RETRY_CONFIG.protocolTagLeakMaxRetries
                  : INVALID_STREAM_RETRY_CONFIG.transientMaxRetries;
              const continuationRetryCount =
                error.type === 'PROTOCOL_TAG_LEAK'
                  ? protocolTagLeakRetryCount
                  : transientRetryCount;
              if (continuationRetryCount >= maxContinuationRetries) {
                throw error;
              }

              const nextContinuationRetryCount = continuationRetryCount + 1;
              if (error.type === 'PROTOCOL_TAG_LEAK') {
                protocolTagLeakRetryCount = nextContinuationRetryCount;
              } else {
                transientRetryCount = nextContinuationRetryCount;
              }
              // Same arming rule as the main send loop (#9026): keyed to
              // the transient bucket only (quiet completions surface as a
              // transient-type error), so a tag-leak-only exhaustion does
              // not arm prematurely (#7039 retry-first).
              //
              // 日本語
              // メインの送信ループと同じ条件で受理を有効にします（#9026）。
              // 進展のない終端は一時エラーとして現れるため、
              // 一時エラー用の枠を基準とし、タグ漏れ用の枠を使い切っただけでは
              // 早まって有効にしません（#7039 の再試行優先）。
              if (
                transientRetryCount >=
                INVALID_STREAM_RETRY_CONFIG.transientMaxRetries
              ) {
                acceptQuietToolResultCompletionOnNextAttempt = true;
              }
              const delayMs =
                INVALID_STREAM_RETRY_CONFIG.initialDelayMs *
                nextContinuationRetryCount;
              debugLogger.warn(
                `Invalid stream [${error.type}] during output continuation ` +
                  `(retry ${nextContinuationRetryCount}/${maxContinuationRetries}). ` +
                  `Waiting ${delayMs / 1000}s before retrying...`,
              );
              logContentRetry(
                self.config,
                new ContentRetryEvent(
                  nextContinuationRetryCount - 1,
                  error.type,
                  delayMs,
                  model,
                ),
              );
              yield retryEvent;
              await delay(delayMs, attemptState.params.config?.abortSignal)
                .promise;
            }
          }
        };
        if (
          lastError === null &&
          lastFinishReason === FinishReason.MAX_TOKENS &&
          !maxTokensEscalated &&
          !hasUserMaxTokensOverride
        ) {
          maxTokensEscalated = true;
          let recoveryFinishReason: string | undefined = lastFinishReason;
          let recoveryParams: SendMessageParameters = params;

          if (shouldEscalateMaxOutputTokens) {
            self.lastRequestMaxOutputTokens = escalatedLimit;
            debugLogger.info(
              `Output truncated at ${effectiveInitialMaxOutputTokens} tokens. ` +
                `Escalating to ${escalatedLimit} tokens.`,
            );
            // Remove partial model response from history
            // (processStreamResponse already pushed it)
            //
            // 日本語
            // 途中までのモデル応答を履歴から削除します。
            // processStreamResponse がすでに履歴へ追加しています。
            if (
              self.history.length > 0 &&
              self.history[self.history.length - 1].role === 'model'
            ) {
              self.history.pop();
            }
            // Signal UI to discard partial output
            //
            // 日本語
            // 途中までの出力を破棄するよう UI に通知します。
            yield {
              type: StreamEventType.RETRY,
              maxOutputTokensEscalated: escalatedLimit,
            };
            // Retry with escalated max_tokens
            //
            // 日本語
            // max_tokens を引き上げて再試行します。
            const escalatedParams: SendMessageParameters = {
              ...params,
              config: {
                ...params.config,
                maxOutputTokens: escalatedLimit,
              },
            };
            recoveryParams = escalatedParams;
            recoveryFinishReason = undefined;
            for await (const event of streamWithInvalidStreamRetries(() => ({
              requestContents,
              params: escalatedParams,
              rollback: () => self.popPendingPartialAssistantTurn(),
            }))) {
              if (event.type === StreamEventType.RETRY) {
                yield event;
                continue;
              }
              const fr = event.value.candidates?.[0]?.finishReason;
              if (fr) recoveryFinishReason = fr;
              yield event;
            }
          } else {
            debugLogger.info(
              `Output truncated at ${effectiveInitialMaxOutputTokens} tokens; ` +
                `skipping no-op escalation to ${escalatedLimit} tokens and running recovery.`,
            );
          }

          // Recovery: if the escalated response (or, when escalation is a
          // no-op, the initial response) is still truncated, keep the partial
          // response in history and inject a recovery message so the model can
          // continue from where it left off.
          //
          // 日本語
          // 引き上げ後も応答が途中で切れた場合や、上限を引き上げられず
          // 初回の応答が途中のままの場合は、
          // 途中までの応答を履歴に残し、復旧用のメッセージを追加して、
          // 途切れた箇所から続けるようモデルに求めます。
          let recoveryCount = 0;
          while (
            recoveryFinishReason === FinishReason.MAX_TOKENS &&
            recoveryCount < MAX_OUTPUT_RECOVERY_ATTEMPTS
          ) {
            // Skip recovery when the truncated turn already contains a
            // functionCall. Injecting a plain user message between a
            // functionCall and its functionResponse produces an invalid API
            // sequence that providers commonly reject. The existing layer-3
            // tool scheduler fallback handles these cases correctly.
            //
            // 日本語
            // 切れたターンにすでに functionCall が含まれる場合は
            // 復旧を省略します。functionCall とその functionResponse の間に
            // 通常のユーザーメッセージを入れると不正な並びになり、
            // 多くのプロバイダーがリクエストを拒否します。
            // 既存の第 3 層のツールスケジューラーによる代替処理でこの場合を扱えます。
            const lastEntry = self.history[self.history.length - 1];
            const hasFunctionCall =
              lastEntry?.role === 'model' &&
              lastEntry.parts?.some((p) => p.functionCall) === true;
            if (hasFunctionCall) {
              debugLogger.info(
                'Skipping recovery: truncated turn contains functionCall; ' +
                  'deferring to tool scheduler fallback.',
              );
              break;
            }

            recoveryCount++;
            debugLogger.info(
              `Output still truncated after max_tokens handling. ` +
                `Recovery attempt ${recoveryCount}/${MAX_OUTPUT_RECOVERY_ATTEMPTS}.`,
            );
            // The partial model response is already in history
            // (pushed by processStreamResponse). Push a recovery user
            // message so the model sees its partial output and continues.
            //
            // 日本語
            // 途中までのモデル応答はすでに履歴にあります。
            // processStreamResponse が追加しました。復旧用のユーザーメッセージを追加し、
            // モデルが途中の出力を見て、その続きを生成できるようにします。
            const recoveryUserContent = createUserContent([
              { text: buildOutputRecoveryMessage(lastEntry) },
            ]);
            // Signal UI/turn to clear pending (incomplete) tool calls.
            // isContinuation tells the UI to keep the text buffer so the
            // model's continuation appends to the previous partial output.
            //
            // 日本語
            // 保留中の未完了ツール呼び出しを消去するよう UI とターンへ通知します。
            // isContinuation が UI にテキストバッファを残すよう伝えることで、
            // モデルの続きの出力が直前の途中出力につながります。
            yield { type: StreamEventType.RETRY, isContinuation: true };
            recoveryFinishReason = undefined;

            // Re-clamp maxOutputTokens for THIS iteration: the prompt has
            // grown by the previous partial response, so the value clamped
            // before the first send would overflow the window if reused
            // (prompt + stale max_tokens > window). Two independent
            // estimates, take the max:
            // - Count-based: lastPromptTokenCount/lastOutputTokenCount are
            //   refreshed from each response's usage metadata — authoritative
            //   when fresh, but a session-level value: a response that OMITS
            //   usage mid-recovery leaves it frozen while history keeps
            //   growing (inconsistent usage reporting from self-hosted
            //   backends is an anticipated failure class here).
            // - Fresh walk of the actual outgoing contents, padded like the
            //   first send: structurally reflects in-turn growth no matter
            //   what usage was reported, while the pad covers the
            //   system/tool overhead a history walk cannot see.
            // The max is conservative in the safe direction only: near the
            // margin the two roughly agree (walk + pad ≈ authoritative
            // count), and whichever went stale or blind is overruled.
            //
            // 日本語
            // 今回の繰り返しに合わせて maxOutputTokens を再調整します。
            // 前回の途中までの応答が加わってプロンプトが大きくなったため、
            // 初回送信前の上限を再利用するとコンテキスト枠を超えてしまいます。
            // つまり、プロンプトと古い max_tokens の合計が枠を超えます。
            // 二つの独立した推定値のうち、大きい方を使います。
            // カウントに基づく推定では lastPromptTokenCount と lastOutputTokenCount を
            // 各応答の使用量メタデータで更新します。最新の値は確定値ですが、
            // セッション単位の値なので、復旧中の応答に使用量がなければ、
            // 履歴が増えても値が更新されません。
            // 自前で運用するバックエンドの使用量報告が不安定な場合を
            // 想定しています。
            // もう一つは実際に送信する内容をその場で走査し、初回送信と同様に余裕を加える推定です。
            // 報告された使用量にかかわらずターン内で増えた分が反映され、
            // 余裕として加えた分が、履歴の走査で把握できない
            // システムプロンプトとツールの分を補います。
            // 大きい方を使うので、安全側にだけ補正します。
            // 上限に近い場合は「走査の推定に余裕を足した値」と確定値がおおむね一致し、
            // 片方が古かったり内容を見落としたりしたときは、もう片方を使えます。
            const recoveryImageTokenEstimate = resolveSlimmingConfig(
              self.config.getChatCompression(),
            ).imageTokenEstimate;
            const countBasedRecoveryEstimate =
              self.lastPromptTokenCount > 0
                ? estimatePromptTokens(
                    [],
                    recoveryUserContent,
                    self.lastPromptTokenCount,
                    self.lastOutputTokenCount,
                    recoveryImageTokenEstimate,
                    /* conservative= */ true,
                  )
                : 0;
            self.history.push(recoveryUserContent);
            const recoveryContents = self.getRequestHistoryForRoute(
              currentUserContent,
              requestModalities,
              false,
            );
            self.history.pop();
            const walkRecoveryEstimate =
              estimateContentTokens(
                recoveryContents,
                recoveryImageTokenEstimate,
              ) + ESTIMATE_CLAMP_OVERHEAD_PAD;
            const recoveryPromptEstimate = Math.max(
              countBasedRecoveryEstimate,
              walkRecoveryEstimate,
            );
            // recoveryParams is always `params` or `escalatedParams`, both of
            // which have maxOutputTokens set; the `?? outputCeiling` is a
            // defensive fallback that never fires in practice.
            //
            // 日本語
            // recoveryParams は常に params か escalatedParams のいずれかで、
            // どちらにも maxOutputTokens が設定されています。?? outputCeiling は
            // 念のための代替値で、通常は使われません。
            const recoveryCeiling =
              recoveryParams.config?.maxOutputTokens ?? outputCeiling;
            const iterationClampedMaxOutputTokens = clampOutputTokensToWindow(
              recoveryCeiling,
              contextWindowForClamp,
              recoveryPromptEstimate,
            );
            // Refresh the per-response limit the Turn reads (#16417): a
            // recovery iteration can end at MAX_TOKENS, and the rejection
            // must name the limit *this* iteration used, not the one from
            // before the recovery loop started.
            //
            // 日本語
            // Turn が参照する応答ごとの上限を更新します（#16417）。
            // 復旧ループの途中でも MAX_TOKENS で終わることがあり、
            // 拒否の通知では復旧ループを開始する前の値ではなく、
            // 今回の繰り返しで使った上限を伝える必要があります。
            self.lastRequestMaxOutputTokens = iterationClampedMaxOutputTokens;
            const iterationParams: SendMessageParameters = {
              ...recoveryParams,
              config: {
                ...recoveryParams.config,
                maxOutputTokens: iterationClampedMaxOutputTokens,
              },
            };

            try {
              for await (const event of streamWithInvalidStreamRetries(
                () => {
                  self.history.push(recoveryUserContent);
                  activeRecoveryUser = recoveryUserContent;
                  return {
                    requestContents: self.getRequestHistoryForRoute(
                      currentUserContent,
                      requestModalities,
                      false,
                    ),
                    params: iterationParams,
                    rollback: rollbackRecoveryAttempt,
                  };
                },
                { type: StreamEventType.RETRY, isContinuation: true },
              )) {
                if (event.type === StreamEventType.RETRY) {
                  yield event;
                  continue;
                }
                const fr = event.value.candidates?.[0]?.finishReason;
                if (fr) recoveryFinishReason = fr;
                yield event;
              }
              // Iteration fully succeeded: both the user recovery turn and
              // the model continuation turn are now in history and can be
              // coalesced back into the preceding model entry after the loop.
              //
              // 日本語
              // この繰り返しは最後まで成功しました。復旧用のユーザーターンと
              // モデルが生成した続きのターンが履歴にそろったので、
              // ループの後で直前のモデル項目にまとめられます。
              successfulRecoveries++;
              activeRecoveryUser = undefined;
            } catch (recoveryError) {
              if (recoveryError instanceof LlmRequestPreparationError)
                throw recoveryError;
              if (params.config?.abortSignal?.aborted) throw recoveryError;
              rollbackRecoveryAttempt();
              debugLogger.warn(
                `Recovery attempt ${recoveryCount} failed: ${recoveryError}`,
              );
              // Emit a synthetic finish-reason chunk so the UI gets a
              // terminal signal (Finished event) instead of a partial
              // response with no end marker. Uses STOP because partial
              // chunks from prior successful iterations are already in
              // the transcript and represent the user-visible response.
              //
              // 日本語
              // 終了理由を補ったチャンクを送ります。途中までの応答だけで終わると、
              // UI が終了を検知できないため、Finished イベントを届けます。
              // 以前の成功した試行の途中チャンクは、
              // ユーザーに表示された応答としてすでに記録に残っているので、
              // 終了理由には STOP を使います。
              yield {
                type: StreamEventType.CHUNK,
                value: {
                  candidates: [
                    {
                      content: { role: 'model', parts: [] },
                      finishReason: FinishReason.STOP,
                    },
                  ],
                } as unknown as GenerateContentResponse,
              };
              break;
            }
          }
        }

        if (lastError) {
          if (lastError instanceof InvalidStreamError) {
            const totalAttempts = totalInvalidStreamRetryCount() + 1;
            logContentRetryFailure(
              self.config,
              new ContentRetryFailureEvent(
                totalAttempts,
                lastError.type,
                model,
              ),
            );
          }

          // === Model fallback chain ===
          // When the primary model's retries exhaust on a capacity/availability
          // error, try configured fallback models in sequence. Each fallback
          // model gets its own fresh retry budget.
          //
          // Constraints:
          // - Do NOT trigger fallback when persistent mode is active
          //   (QWEN_CODE_UNATTENDED_RETRY) — persistent mode retries the primary
          //   model indefinitely by design.
          // - Maximum 3 fallback transitions (capped by config normalization).
          // - Fallback is only for capacity/availability errors (429/503/529),
          //   not for auth/billing/client errors.
          //
          // 日本語
          // モデルのフォールバック順序
          // 主モデルの再試行を処理容量または可用性のエラーで使い切ったら、
          // 設定したフォールバックモデルを順に試します。
          // 代替モデルごとに再試行回数を最初から数えます。
          //
          // フォールバックの条件
          // 無期限再試行モード（QWEN_CODE_UNATTENDED_RETRY）が有効なときは
          // フォールバックを起動しません。このモードは仕様として
          // 主モデルを無期限に再試行します。
          // 代替モデルへの切り替えは最大 3 回です。設定の正規化で制限します。
          // 処理容量や可用性のエラー（429、503、529）のときだけフォールバックします。
          // 認証、請求、クライアントのエラーでは行いません。
          const fallbackModels =
            exactRoute || options?.disableModelFallbacks
              ? []
              : self.config.getModelFallbacks();

          if (
            fallbackModels.length > 0 &&
            !isUnattendedMode() &&
            !streamYieldedAnyChunk
          ) {
            let currentErrorClassification = classifyRetryError(
              getToolArgumentStallRetryError(lastError) ?? lastError,
              { authType: cgConfig?.authType, extraRetryErrorCodes },
            );

            if (isFallbackEligible(currentErrorClassification)) {
              let fallbackSucceeded = false;
              let fallbackIndex = 0;
              let currentModel = model;
              let currentResolvedModel = cgConfig?.model ?? model;
              let fallbackStreamYieldedAnyChunk = false;

              // The health ledger (`availability`) is bound at the request entry
              // above; here only fallback selection consults it. The primary is
              // still attempted each request (it may have recovered).
              //
              // 日本語
              // 可用性の記録（availability）は前段のリクエスト開始時に結び付けます。
              // ここではフォールバック先を選ぶときにだけ参照します。
              // 主モデルは回復している可能性があるので毎回試します。
              for (const fallbackModelId of fallbackModels) {
                // Skip fallback models that match the current/primary model
                //
                // 日本語
                // 現在のモデルや主モデルと同じフォールバック候補は飛ばします。
                if (
                  fallbackModelId === model ||
                  fallbackModelId === currentModel
                ) {
                  debugLogger.warn(
                    `[FALLBACK] Skipping fallback model "${fallbackModelId}": ` +
                      `same as current model.`,
                  );
                  continue;
                }

                // Resolve the fallback model's content generator
                //
                // 日本語
                // フォールバックモデルのコンテンツ生成器を解決します。
                let fallbackGenerator: ContentGenerator;
                let fallbackConfig: ContentGeneratorConfig | undefined;
                let fallbackRetryAuthType: string | undefined;
                let fallbackRetryErrorCodes: readonly number[] | undefined;
                let resolvedFallbackModel: string;
                let fallbackModalities: InputModalities | undefined;
                try {
                  const resolved = await self.config
                    .getBaseLlmClient()
                    .resolveForModel(fallbackModelId, { failClosed: true });
                  fallbackGenerator = resolved.contentGenerator;
                  fallbackConfig = resolved.contentGeneratorConfig;
                  fallbackRetryAuthType = resolved.retryAuthType;
                  fallbackRetryErrorCodes = resolved.retryErrorCodes;
                  resolvedFallbackModel = resolved.model;
                  fallbackModalities =
                    resolved.contentGeneratorConfig?.modalities;
                } catch (resolveError) {
                  if (isAbortError(resolveError)) throw resolveError;
                  const resolveErrorMessage =
                    resolveError instanceof Error
                      ? resolveError.message
                      : String(resolveError);
                  debugLogger.warn(
                    `[FALLBACK] Failed to resolve fallback model ` +
                      `"${fallbackModelId}": ` +
                      `${resolveErrorMessage}. ` +
                      `Trying next fallback.`,
                  );
                  continue;
                }

                if (resolvedFallbackModel === currentResolvedModel) {
                  debugLogger.warn(
                    `[FALLBACK] Skipping fallback model "${fallbackModelId}": ` +
                      `resolved model "${resolvedFallbackModel}" matches ` +
                      `the current model.`,
                  );
                  continue;
                }

                // Key the ledger by the resolved provider route, not the bare
                // model id: two fallbacks can resolve to the same model id on
                // different routes (e.g. openai:shared vs anthropic:shared),
                // and exhausting one route must not skip the other. Aliases of
                // one route still share health (P2 resolved-route).
                //
                // 日本語
                // モデル ID だけで管理せず、解決したプロバイダーのルートを可用性記録のキーにします。
                // 二つのフォールバック先で、同じモデル ID が
                // 異なるルート（openai:shared と anthropic:shared など）に解決されることがあります。
                // 一方の試行を使い切っても他方は候補に残します。
                // 同じルートを指す別名は可用性の記録を共有します（P2 の解決済みルート）。
                const fallbackRouteKey =
                  self.config.getModelRouteIdentity?.(
                    resolvedFallbackModel,
                    fallbackConfig,
                  ) ?? resolvedFallbackModel;

                // Skip a fallback the health ledger already exhausted this turn.
                //
                // 日本語
                // 可用性の記録で今回のターンの試行回数を使い切った候補は飛ばします。
                if (
                  availability &&
                  !availability.snapshot(fallbackRouteKey).available
                ) {
                  debugLogger.warn(
                    `[FALLBACK] Skipping fallback model "${fallbackModelId}": ` +
                      `marked unavailable for this turn.`,
                  );
                  continue;
                }
                fallbackIndex++;

                debugLogger.warn(
                  `[FALLBACK] Model "${currentModel}" exhausted retries ` +
                    `(reason: ${currentErrorClassification.reason}, ` +
                    `status: ${currentErrorClassification.statusCode ?? 'unknown'}). ` +
                    `Switching to fallback model "${fallbackModelId}" ` +
                    `(${fallbackIndex}/${fallbackModels.length}).`,
                );

                // Emit fallback event so the UI can notify the user
                //
                // 日本語
                // フォールバックイベントを送って UI がユーザーに通知できるようにします。
                yield {
                  type: StreamEventType.MODEL_FALLBACK,
                  info: {
                    fromModel: currentModel,
                    toModel: resolvedFallbackModel,
                    statusCode: currentErrorClassification.statusCode,
                    fallbackIndex,
                  },
                };

                // Remove the partial assistant turn from history before the
                // fallback model starts producing its own response.
                //
                // 日本語
                // フォールバックモデルが応答を生成する前に、
                // 途中までのアシスタントターンを履歴から削除します。
                self.popPendingPartialAssistantTurn();

                // Run the fallback model through the existing API-call wiring.
                //
                // 日本語
                // 既存の API 呼び出し処理を通してフォールバックモデルを実行します。
                let currentFallbackYieldedAnyChunk = false;
                try {
                  const fallbackRequestContents =
                    self.getRequestHistoryForRoute(
                      currentUserContent,
                      fallbackModalities ?? {},
                    );
                  // Stamp the fallback-served counts under the REQUEST route
                  // key: a fallback serves on behalf of the same session
                  // request (the session model never changes), and the
                  // session-token-limit gate in Client reads the count keyed
                  // by the request route. Attributing the count to the
                  // fallback's own route would make every later gate read
                  // invalidate it, silently disabling the limit for any
                  // session ever served through fallback (#9454).
                  //
                  // 日本語
                  // フォールバック時のトークン数はリクエスト側のルートキーで記録します。
                  // 代替モデルも同じセッションのリクエストに応答しており、
                  // セッションに設定されたモデルは切り替わりません。
                  // Client のセッショントークン上限はリクエスト側のルートキーで
                  // トークン数を参照します。代替モデル側のルートに記録すると、
                  // その後の判定が参照するたびに無効となり、
                  // 一度でもフォールバックを使ったセッションでは上限が
                  // 通知なしに無効になります（#9454）。
                  for await (const event of self.makeFallbackStream(
                    resolvedFallbackModel,
                    fallbackRequestContents,
                    self.prepareRequestParams(
                      resolvedFallbackModel,
                      params,
                      fallbackConfig,
                      Object.hasOwn(
                        callerParams.config ?? {},
                        'systemInstruction',
                      ),
                    ),
                    prompt_id,
                    fallbackGenerator,
                    fallbackRetryAuthType,
                    fallbackRetryErrorCodes,
                    requestRouteKey,
                    turnGoalContext,
                    options?.onPreparedRequest,
                    promptTokensForClamp,
                    fallbackConfig,
                    options?.onModelRequestDispatched,
                  )) {
                    const emittedUserVisibleOutput =
                      event.type !== StreamEventType.CHUNK ||
                      hasCandidateOutput(event.value);
                    if (emittedUserVisibleOutput) {
                      currentFallbackYieldedAnyChunk = true;
                      fallbackStreamYieldedAnyChunk = true;
                    }
                    yield event;
                  }

                  // Fallback succeeded
                  //
                  // 日本語
                  // フォールバックに成功しました。
                  lastError = null;
                  fallbackSucceeded = true;
                  availability?.markHealthy(fallbackRouteKey);
                  debugLogger.info(
                    `[FALLBACK] Successfully completed request with ` +
                      `fallback model "${resolvedFallbackModel}".`,
                  );
                  return;
                } catch (fallbackError) {
                  if (fallbackError instanceof LlmRequestPreparationError)
                    throw fallbackError;
                  if (
                    params.config?.abortSignal?.aborted ||
                    isAbortError(fallbackError)
                  ) {
                    throw fallbackError;
                  }
                  lastError = fallbackError;

                  // Classify the fallback error to decide whether to continue
                  // to the next fallback or give up
                  //
                  // 日本語
                  // フォールバック時のエラーを分類し、
                  // 次の代替モデルを試すか終了するか決めます。
                  const fallbackClassification = classifyRetryError(
                    getToolArgumentStallRetryError(fallbackError) ??
                      fallbackError,
                    {
                      authType: fallbackRetryAuthType,
                      extraRetryErrorCodes: fallbackRetryErrorCodes,
                    },
                  );

                  const canTryNextFallback = isFallbackEligible(
                    fallbackClassification,
                  );
                  // Record the unhealthy fallback even when it emitted output
                  // before failing: the chain stops below to avoid duplicating
                  // output, but the model must still be skipped for the rest of
                  // the turn. Gated on fallback-eligibility so a post-output
                  // auth/client error is not recorded as turn-unavailable.
                  //
                  // 日本語
                  // 失敗する前に出力を配信していても、代替モデルが使えないことを記録します。
                  // 後続では出力の重複を避けるため連続フォールバックを止めますが、
                  // ターンの残りでも同じモデルを候補から除く必要があります。
                  // フォールバック対象のエラーの場合に限って記録するため、
                  // 配信後の認証やクライアントのエラーで、このターン中に利用不可とはなりません。
                  if (availability && canTryNextFallback) {
                    availability.markRetryOncePerTurn(fallbackRouteKey);
                    availability.consumeStickyAttempt(fallbackRouteKey);
                  }

                  if (currentFallbackYieldedAnyChunk) {
                    self.popPendingPartialAssistantTurn();
                    debugLogger.warn(
                      `[FALLBACK] Fallback model "${resolvedFallbackModel}" ` +
                        `failed after emitting output. Popped the partial ` +
                        `assistant turn and stopped the fallback chain to ` +
                        `avoid duplicating user-visible output.`,
                    );
                    break;
                  }

                  debugLogger.warn(
                    `[FALLBACK] Fallback model "${resolvedFallbackModel}" also ` +
                      `failed (reason: ${fallbackClassification.reason}, ` +
                      `status: ${fallbackClassification.statusCode ?? 'unknown'}). ` +
                      `${canTryNextFallback ? 'Checking remaining fallbacks.' : 'Stopping fallback chain.'}`,
                  );

                  currentModel = resolvedFallbackModel;
                  currentResolvedModel = resolvedFallbackModel;
                  currentErrorClassification = fallbackClassification;

                  // Only continue to next fallback if this error is also
                  // fallback-eligible. Auth/client errors should fail immediately.
                  //
                  // 日本語
                  // このエラーもフォールバック対象である場合だけ、次の候補に進みます。
                  // 認証やクライアントのエラーならすぐに失敗を返します。
                  if (!canTryNextFallback) {
                    debugLogger.warn(
                      `[FALLBACK] Error from "${resolvedFallbackModel}" is not ` +
                        `fallback-eligible (${fallbackClassification.reason}). ` +
                        `Stopping fallback chain.`,
                    );
                    break;
                  }
                }
              }

              if (!fallbackSucceeded) {
                if (!fallbackStreamYieldedAnyChunk) {
                  self.popPendingPartialAssistantTurn();
                }
                debugLogger.warn(
                  '[FALLBACK] Fallback chain exhausted without success. ' +
                    'Throwing last error.',
                );
              }
            } else {
              debugLogger.warn(
                '[FALLBACK] Fallback chain skipped: primary error is not ' +
                  'fallback-eligible ' +
                  `(reason: ${currentErrorClassification.reason}, ` +
                  `diagnosis: ${currentErrorClassification.diagnosis}, ` +
                  `status: ${currentErrorClassification.statusCode ?? 'unknown'}, ` +
                  `error: ${lastError instanceof Error ? lastError.message : String(lastError)}).`,
              );
            }
          } else if (
            fallbackModels.length > 0 &&
            !isUnattendedMode() &&
            streamYieldedAnyChunk
          ) {
            debugLogger.warn(
              '[FALLBACK] Fallback chain skipped because the primary model ' +
                'already emitted user-visible output.',
            );
          }

          if (lastError) {
            throw lastError;
          }
        }
      } finally {
        // Between attempts there is no response processor to save visible text.
        //
        // 日本語
        // 試行と試行の間には、表示したテキストを保存する応答処理部がありません。
        if (
          params.config?.abortSignal?.aborted &&
          pendingTransportPrefix.length > 0
        ) {
          const parts = pendingTransportPrefix;
          self.history.push({ role: 'model', parts });
          self.pendingPartialAssistantTurnIndex = self.history.length - 1;
          self.pendingPartialAssistantRecord = {
            model,
            message: parts,
            contextWindowSize:
              self.config.getContentGeneratorConfig()?.contextWindowSize,
            ...(turnGoalContext ? { goalContext: { ...turnGoalContext } } : {}),
          };
        }
        // Also clean up a recovery abandoned at a yield, before its success
        // counter advances. Preserve the continuation, not its control prompt.
        //
        // 日本語
        // 成功カウンターが進む前に yield の時点で中断された復旧も片付けます。
        // 続行で得た出力を残し、制御用のプロンプトを除きます。
        const recoveryIndex = activeRecoveryUser
          ? self.history.indexOf(activeRecoveryUser)
          : -1;
        if (recoveryIndex === self.history.length - 1 && recoveryIndex >= 0) {
          self.history.pop();
        } else if (
          recoveryIndex >= 0 &&
          recoveryIndex === self.history.length - 2 &&
          self.history.at(-1)?.role === 'model'
        ) {
          successfulRecoveries++;
        }
        if (successfulRecoveries > 0) {
          self.coalesceRecoveryPairs(successfulRecoveries);
        }
        if (previousGenerationConfig) {
          // Restoring the live config swaps the fixed input the anchor above
          // was measured against.
          //
          // 日本語
          // 現行の設定を戻すと、上の基準値を測るときに使った
          // 固定入力が切り替わります。
          self.toolBudgetUsageAnchor = undefined;
          self.toolBudgetFixedInputVersion++;
          self.generationConfig = previousGenerationConfig;
        }
        sleepInhibitorHandle.release();
        streamDoneResolver!();
        // Flush any deferred partial-tool_use record. Covers both the
        // post-retry-loop unretryable break AND the max-tokens
        // escalation throw (the escalated processStreamResponse can
        // set a new record that escapes the retry-loop catch).
        // Recording-service errors are logged at error level (sustained
        // failure = monitoring signal) and swallowed — propagating
        // would mask the real send outcome.
        //
        // 日本語
        // 保留中の途中の tool_use の記録があれば書き出します。
        // 再試行ループの後に再試行不能として抜けた場合と、
        // 出力上限を引き上げた試行が例外になった場合の両方を扱います。
        // 引き上げた試行内の processStreamResponse は再試行ループの catch を通らずに記録を残せます。
        // 記録サービスのエラーは監視で継続的な障害に気づけるよう
        // エラーレベルでログに残しますが、再送出はしません。
        // そうすると送信結果がログ記録のエラーに隠れてしまいます。
        if (self.pendingPartialAssistantRecord) {
          try {
            self.chatRecordingService?.recordAssistantTurn(
              self.pendingPartialAssistantRecord,
            );
          } catch (recordErr) {
            debugLogger.error(
              '[PARTIAL_FLUSH] Failed to persist deferred JSONL record: ' +
                (recordErr instanceof Error
                  ? recordErr.message
                  : String(recordErr)),
            );
          }
          self.clearPendingPartialState();
        }
      }
    })();
  }

  /**
   * Makes an API call with retry logic and returns the processed stream.
   *
   * When called without `overrides`, uses the session's primary content
   * generator and provider config (the common path for the main model).
   * Pass `overrides` to run against a different content generator — used
   * by the fallback chain to call alternative models without duplicating
   * the retry wiring.
   *
   * 日本語
   * 再試行付きで API を呼び出し、処理済みのストリームを返します。
   * overrides を指定しない場合は、セッションの主モデルのコンテンツ生成器とプロバイダー設定を使います。別の生成器を使うには overrides を渡します。フォールバックが代替モデルを呼び出すときも、この仕組みで再試行処理を共有します。
   */
  private async makeApiCallAndProcessStream(
    model: string,
    requestContents: Content[],
    params: SendMessageParameters,
    prompt_id: string,
    overrides?: {
      contentGenerator: ContentGenerator;
      contentGeneratorConfig?: ContentGeneratorConfig;
      retryAuthType?: string;
      retryErrorCodes?: readonly number[];
      allowPersistentRetry?: boolean;
    },
    routeKey = this.currentRouteKey(),
    goalContext?: GoalTurnPermit,
    transportContinuationPrefix?: Part[],
    acceptQuietToolResultCompletion = false,
    onPreparedRequest?: LlmPreparedRequestCallback,
    promptTokensForClamp = 0,
    continuationInFlight = false,
    onModelRequestDispatched?: () => void,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    const generator =
      overrides?.contentGenerator ?? this.config.getContentGenerator();
    // Bound to the `request.config` snapshot below: `request` is built once and
    // every retry re-sends it, so re-reading this per dispatch would let a
    // setter that fires during backoff relabel stale usage as current.
    //
    // 日本語
    // 後で取得する request.config のスナップショットに結び付けます。
    // request は一度だけ作り、全ての再試行で同じものを送ります。
    // 送信ごとに値を読み直すと、待機中の設定変更が古い使用量を現行の値として扱う原因になります。
    const request: PromptCacheSharingParameters = {
      model,
      contents: requestContents,
      config: { ...this.generationConfig, ...params.config },
      ...(transportContinuationPrefix !== undefined && {
        continuationInFlight: true,
      }),
    };
    this.trackRequestSystemInstruction(request.config?.systemInstruction);
    const fixedInputVersion = this.toolBudgetFixedInputVersion;
    const actualConfig =
      overrides?.contentGeneratorConfig ??
      this.config.getContentGeneratorConfig();
    if (onPreparedRequest) {
      const {
        abortSignal: _signal,
        httpOptions: _http,
        ...config
      } = request.config ?? {};
      try {
        const prepared: LlmPreparedRequest = {
          request: { model, contents: requestContents, config },
          history: this.history,
          contextPrefixLength: getStartupContextLength(this.history, {
            includeCompressed: true,
          }),
          completedToolCallIds: [...this.completedToolCallIds],
          routeSelector: `${actualConfig?.authType ?? ''}:${model}`,
          providerPin: llmPreparedProviderPin(actualConfig),
          promptTokensForClamp,
          allowPersistentRetry: overrides?.allowPersistentRetry ?? !overrides,
        };
        const overBudget =
          onPreparedRequest.maxSnapshotBytes !== undefined &&
          (onPreparedRequest.maxSnapshotBytes <= 0 ||
            Buffer.byteLength(JSON.stringify(prepared)) >
              onPreparedRequest.maxSnapshotBytes);
        await onPreparedRequest(
          overBudget ? prepared : structuredClone(prepared),
          continuationInFlight ||
            transportContinuationPrefix !== undefined ||
            hasImagePayloadReferences(this.history),
        );
      } catch (cause) {
        throw new LlmRequestPreparationError(cause);
      }
    }
    params.config?.abortSignal?.throwIfAborted();
    const apiCall = () => {
      // A dispatched request supersedes the report that sized it; only its own
      // successful response may anchor the next send.
      //
      // 日本語
      // リクエストを送信した時点で、そのサイズを決めた前の使用量報告は古くなります。
      // 次回の基準にできるのは今回のリクエストの成功応答だけです。
      this.toolBudgetUsageAnchor = undefined;
      params.config?.abortSignal?.throwIfAborted();
      const groups = new Map<ToolOutputProvenance, Part[]>();
      for (const content of requestContents)
        for (const part of content.parts ?? []) {
          const provenance = getToolOutputProvenance(part);
          if (!provenance || this.injectedToolResults.has(provenance)) continue;
          const parts = groups.get(provenance) ?? [];
          parts.push(part);
          groups.set(provenance, parts);
        }
      for (const [provenance, parts] of groups) {
        // Observation only: mark first so a measurement or logging throw
        // neither fails the model request nor re-emits on the retry.
        //
        // 日本語
        // 計測専用なので、先に記録済みの印を付けます。
        // 計測やログ出力で例外が出ても、モデルのリクエストを失敗させたり再試行で二重に記録したりしません。
        this.injectedToolResults.add(provenance);
        try {
          const injected = measureToolOutput(parts, this.config);
          logToolResultSize(
            this.config,
            new ToolResultSizeEvent(
              provenance.toolName,
              provenance.toolType,
              'injection',
              provenance.rawSize?.chars,
              injected.chars,
              provenance.rawSize?.estimatedTokens,
              injected.estimatedTokens,
              provenance.truncated,
              Number.isFinite(provenance.budget)
                ? provenance.budget
                : undefined,
              provenance.budgetSource,
              provenance.callId,
              provenance.promptId || prompt_id,
            ),
          );
        } catch {
          /* Telemetry is observational. （テレメトリは観測のためだけに使います。） */
        }
      }
      const {
        abortSignal: _signal,
        httpOptions: _http,
        ...dispatchedConfig
      } = request.config ?? {};
      const dispatchedModel = getSystemPromptModel(actualConfig ?? {}, model);
      this.dispatchedRequest = {
        model: dispatchedModel,
        generationConfig: structuredClone(dispatchedConfig),
        ...(actualConfig && {
          runtimeView: {
            contentGenerator: generator,
            contentGeneratorConfig: { ...actualConfig, model: dispatchedModel },
          },
        }),
      };
      onModelRequestDispatched?.();
      return generator.generateContentStream(request, prompt_id);
    };
    const cgConfig = this.config.getContentGeneratorConfig();
    const authType = overrides?.retryAuthType ?? cgConfig?.authType;
    const extraRetryErrorCodes =
      overrides?.retryErrorCodes ?? cgConfig?.retryErrorCodes;
    // Fallback models never enter persistent retry mode — persistent mode
    // is the caller's explicit opt-in for the primary model only.
    //
    // 日本語
    // フォールバックモデルは無期限再試行モードに入りません。
    // このモードを明示的に有効にした呼び出し元の指定は主モデルに限ります。
    const persistentMode =
      (overrides?.allowPersistentRetry ?? !overrides) && isUnattendedMode();
    const pendingStream = retryWithBackoff(apiCall, {
      shouldRetryOnError: (error: unknown) => {
        if (error instanceof ResponsesHttpError) {
          return error.shouldRetry(extraRetryErrorCodes);
        }

        if (error instanceof Error) {
          if (isSchemaDepthError(error.message)) return false;
          if (isInvalidArgumentError(error.message)) return false;
        }

        const status = getErrorStatus(error);
        if (status === 400) {
          // A provider-body-less 400 wrapping a low-level network failure
          // ("network error for request ...") classifies as transport and is
          // transient; genuine client 400s stay kind 'http' and fail fast.
          //
          // 日本語
          // プロバイダーのエラー本文がない HTTP 400 が低レベルのネットワーク障害
          // （network error for request ...）を包む場合は、一時的な接続エラーに分類します。
          // 実際にクライアントに原因がある 400 は引き続き 'http' としてすぐに失敗を返します。
          return (
            classifyRetryError(error, { authType, extraRetryErrorCodes })
              .kind === 'transport'
          );
        }
        if (status === 429) return true;
        if (status && status >= 500 && status < 600) return true;

        // Everything an HTTP status cannot decide — provider rate-limit codes
        // (e.g. DashScope), transport failures (ECONNRESET, ETIMEDOUT, …), and
        // upstream error bodies the provider traced with its own request id.
        // Shared with defaultShouldRetry, which a custom predicate like this
        // one bypasses, so the two paths cannot drift apart.
        //
        // 日本語
        // HTTP ステータスだけでは判定できないエラーを扱います。
        // DashScope などのプロバイダー固有のレート制限、ECONNRESET や ETIMEDOUT などの通信障害、
        // プロバイダー自身のリクエスト ID が付いた上流エラーのレスポンス本文などです。
        // ここでは独自の述語を使うため defaultShouldRetry 自体は通りませんが、
        // この判定を共有して両方の結果が食い違わないようにします。
        return isRetryableUpstreamError(error, extraRetryErrorCodes);
      },
      authType,
      extraRetryErrorCodes,
      persistentMode,
      signal: params.config?.abortSignal,
      ...(persistentMode
        ? {
            heartbeatFn: (info: HeartbeatInfo) => {
              process.stderr.write(
                `[qwen-code] Waiting for API capacity... attempt ${info.attempt}, retry in ${Math.ceil(info.remainingMs / 1000)}s\n`,
              );
            },
          }
        : {}),
      onRetry: (info) => {
        logApiRetry(
          this.config,
          new ApiRetryEvent({
            model,
            promptId: prompt_id,
            attemptNumber: info.attempt,
            error: info.error,
            statusCode: info.errorStatus,
            retryDelayMs: info.delayMs,
            subagentName: subagentNameContext.getStore(),
          }),
        );
      },
    });

    const streamResponse = await abortableProviderStream(
      pendingStream,
      params.config?.abortSignal,
    );
    return this.processStreamResponse(
      model,
      rejectDegradedPlaceholderResponse(streamResponse),
      routeKey,
      fixedInputVersion,
      goalContext,
      transportContinuationPrefix,
      acceptQuietToolResultCompletion,
      params.config?.abortSignal,
      { authType, extraRetryErrorCodes },
    );
  }

  private async *makeFallbackStream(
    model: string,
    requestContents: Content[],
    params: SendMessageParameters,
    prompt_id: string,
    contentGenerator: ContentGenerator,
    retryAuthType?: string,
    retryErrorCodes?: readonly number[],
    routeKey?: string,
    goalContext?: GoalTurnPermit,
    onPreparedRequest?: LlmPreparedRequestCallback,
    promptTokensForClamp = 0,
    contentGeneratorConfig?: ContentGeneratorConfig,
    onModelRequestDispatched?: () => void,
  ): AsyncGenerator<StreamEvent> {
    const stream = await this.makeApiCallAndProcessStream(
      model,
      requestContents,
      params,
      prompt_id,
      {
        contentGenerator,
        contentGeneratorConfig,
        retryAuthType,
        retryErrorCodes,
      },
      routeKey,
      goalContext,
      undefined,
      false,
      onPreparedRequest,
      promptTokensForClamp,
      false,
      onModelRequestDispatched,
    );

    for await (const chunk of stream) {
      yield { type: StreamEventType.CHUNK, value: chunk };
    }
  }

  /**
   * Base history for a `curated` projection.
   *
   * Marked catalog snapshots are request-only data. While legacy memory is
   * enabled they stay visible, because the next request sends them; while it is
   * suppressed they are dropped, so a curated read matches what the next
   * request will actually send. Raw reads (`curated = false`) keep their
   * serialization, writeback and index contract and must not use this base.
   *
   * Every curated projection goes through here so a reader cannot silently
   * keep a suppressed catalog; that omission is the defect this helper exists
   * to prevent.
   *
   * 日本語
   * 選別済み履歴を作るときの基になる履歴です。
   * 印を付けたカタログのスナップショットはリクエスト専用です。従来のメモリが有効なら次回のリクエストで送るため残し、抑制中なら除いて実際の送信内容とそろえます。生の取得（curated = false）は既存のシリアライズ、書き戻し、インデックスの仕様を維持するため、この履歴を基にしてはいけません。
   * 選別済み履歴は必ずここで作り、読み取り側が抑制中のカタログを返してしまうことを防ぎます。
   */
  private curatedBaseHistory(): Content[] {
    return this.config.getAutoMemoryContext?.()
      ? this.history
      : withoutAutoMemorySnapshots(this.history);
  }

  /**
   * Returns the chat history.
   *
   *
   * 日本語
   * チャット履歴を返します。
   * 履歴はユーザーとモデルのコンテンツが交互に並ぶリストです。
   * 選別済み履歴（curated history）には後続のリクエストでモデルに送る有効なターンだけが含まれます。全履歴（comprehensive history）には、不正または空のモデル出力を含めた全ターンが記録されています。
   * モデルが応答した後に履歴を更新し、ストリーミングの場合は最後のチャンクを受け取った時点で更新します。
   * curated は選別済み履歴を返すかどうかの指定です。既定ではセッションの全履歴を返し、true で選別済み履歴を返します。
   * @remarks
   * The history is a list of contents alternating between user and model.
   *
   * There are two types of history:
   * - The `curated history` contains only the valid turns between user and
   * model, which will be included in the subsequent requests sent to the model.
   * - The `comprehensive history` contains all turns, including invalid or
   * empty model outputs, providing a complete record of the history.
   *
   * The history is updated after receiving the response from the model,
   * for streaming response, it means receiving the last chunk of the response.
   *
   * The `comprehensive history` is returned by default. To get the `curated
   * history`, set the `curated` parameter to `true`.
   *
   * @param curated - whether to return the curated history or the comprehensive
   * history.
   * @return History contents alternating between user and model for the entire
   * chat session.
   */
  getHistory(curated: boolean = false): Content[] {
    const history = curated
      ? extractCuratedHistory(this.curatedBaseHistory())
      : this.history;
    // Deep copy the history to avoid mutating the history outside of the
    // chat session.
    //
    // 日本語
    // 呼び出し元がチャットセッションの外で履歴を書き換えないよう、
    // 履歴のディープコピーを返します。
    return cloneApiHistory(history);
  }

  /**
   * Returns a deep-copied tail of the chat history. This avoids cloning the
   * entire session when callers only need recent context.
   *
   * 日本語
   * チャット履歴の末尾をディープコピーして返します。呼び出し元が最近の文脈だけを必要とするときに、セッション全体を複製せずに済みます。
   */
  getHistoryTail(count: number, curated: boolean = false): Content[] {
    if (count <= 0) return [];
    const history = curated
      ? extractCuratedHistory(this.curatedBaseHistory())
      : this.history;
    return cloneApiHistory(history.slice(-count));
  }

  /**
   * Copies history containers, Part objects, and nested functionResponse parts
   * without cloning large leaf payloads. Consumers must not mutate leaf
   * payload objects.
   *
   * 日本語
   * 履歴のコンテナ、Part オブジェクト、入れ子になった functionResponse の要素を複製します。末端の大きなデータは複製されないので、呼び出し元で変更してはいけません。
   */
  getHistoryShallow(curated: boolean = false): Content[] {
    const history = curated
      ? extractCuratedHistory(this.curatedBaseHistory())
      : this.history;
    return history.map((content) => {
      const copied = copyContentContainer(content);
      // Startup restoration and microcompaction reinstall these defensive copies.
      //
      // 日本語
      // 起動時の復元と小規模な圧縮では、この保護用のコピーを設定し直します。
      content.parts?.forEach((part, index) => {
        if (this.unaccountedContextSnapshots.has(part)) {
          this.unaccountedContextSnapshots.add(copied.parts![index]);
        }
      });
      return copied;
    });
  }

  getHistoryForForkWindow(): Content[] {
    const startup = getStartupContextLength(this.history);
    const prefix = getStartupContextLength(this.history, {
      includeCompressed: true,
    });
    return [
      ...this.history.slice(startup, prefix),
      ...extractCuratedHistory(this.history.slice(prefix)),
    ].map(copyContentContainer);
  }

  /**
   * Shallow tail variant for hot paths that only need recent history.
   *
   * 日本語
   * 最近の履歴だけが必要な高頻度の処理向けに、末尾を浅くコピーします。
   */
  getHistoryTailShallow(count: number, curated: boolean = false): Content[] {
    if (count <= 0) return [];
    const history = curated
      ? extractCuratedHistory(this.curatedBaseHistory())
      : this.history;
    return history.slice(-count).map(copyContentContainer);
  }

  /**
   * Returns a defensive copy of the last raw history entry without cloning the
   * full conversation. This avoids O(history) cloning, though cloning the last
   * entry is still proportional to that entry's own size.
   *
   * 日本語
   * 会話全体を複製せず、生の履歴の最後の項目だけを複製して返します。履歴の長さに比例する処理は避けられますが、末尾の項目を複製する時間はその項目の大きさに比例します。
   */
  getLastHistoryEntry(): Content | undefined {
    return this.getHistoryTail(1)[0];
  }

  /**
   * Returns the last raw history entry for read-only checks. Callers must not
   * mutate the returned object.
   *
   * 日本語
   * 読み取り専用の検査に使う、生の履歴の最後の項目を返します。呼び出し元で返されたオブジェクトを変更しないでください。
   */
  peekLastHistoryEntry(): Content | undefined {
    return this.history.at(-1);
  }

  /**
   * Iterates raw history newest-first and returns the first entry satisfying
   * `predicate`, without the O(history) clone `getHistoryShallow` pays. For
   * read-only checks on hot per-send paths — callers must not mutate the
   * returned objects.
   *
   * 日本語
   * 生の履歴を新しい順に走査し、predicate を満たす最初の項目を返します。getHistoryShallow のように履歴の長さに比例する複製は行いません。送信のたびに実行する読み取り専用の検査用なので、呼び出し元で返されたオブジェクトを変更しないでください。
   */
  findLastHistoryEntry(
    predicate: (entry: Content) => boolean,
  ): Content | undefined {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const entry = this.history[i];
      if (predicate(entry)) {
        return entry;
      }
    }
    return undefined;
  }

  /**
   * Returns concatenated text from the last model entry without cloning the
   * full history. Used by stop hooks, where only the latest assistant text is
   * needed.
   *
   * 日本語
   * 履歴全体を複製せず、最後のモデル項目のテキストを連結して返します。最新のアシスタントのテキストだけを必要とする停止フックで使います。
   */
  getLastModelMessageText(): string | undefined {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const message = this.history[i];
      if (message?.role !== 'model') continue;
      const text =
        message.parts
          ?.filter(
            (part): part is { text: string } =>
              typeof part.text === 'string' && !part.thought,
          )
          .map((part) => part.text)
          .join('') ?? '';
      return text || undefined;
    }
    return undefined;
  }

  /**
   * Returns the number of entries in the raw chat history. O(1) and
   * does not clone — use this when you only need the count and would
   * otherwise pay the {@link getHistory} `structuredClone` cost.
   *
   * 日本語
   * 生のチャット履歴にある項目数を返します。計算量は O(1) で複製も行いません。件数だけが必要なときは、getHistory の structuredClone を避けられます。
   */
  getHistoryLength(): number {
    return this.history.length;
  }

  /**
   * Monotonic count of user-content pushes that survived into history (see the
   * field doc). Snapshot it before a send and compare after to tell whether the
   * send actually pushed the user content — robust to auto-compression, which
   * changes history length without touching this counter.
   *
   * 日本語
   * 履歴に保持されたユーザー入力の累積追加数です（フィールドの説明を参照）。送信前後の値を比較すると、実際に履歴へ追加したか分かります。自動圧縮で履歴の長さが変わっても、このカウンターは影響を受けません。
   */
  getUserContentPushCount(): number {
    return this.userContentPushCount;
  }

  /**
   * Set of `functionResponse.id` strings in user turns. Walk-only,
   * no clone — `useLlmStream.handleCompletedTools` calls this per
   * tool-completion batch, so {@link getHistory}'s `structuredClone`
   * would stall the UI on long sessions.
   *
   * 日本語
   * ユーザーターンにある functionResponse.id の集合です。走査だけを行い、複製しません。useLlmStream.handleCompletedTools はツール完了の一括処理ごとに呼び出すため、getHistory の structuredClone を使うと長いセッションでは UI が止まります。
   */
  getHistoryFunctionResponseIds(): Set<string> {
    const ids = new Set<string>();
    for (const entry of this.history) {
      if (entry.role !== 'user') continue;
      for (const part of entry.parts ?? []) {
        const id = part.functionResponse?.id;
        if (id) ids.add(id);
      }
    }
    return ids;
  }

  /**
   * Ids with a synthesized orphan-repair placeholder among their
   * answering `functionResponse` parts. Walk-only, no clone — same
   * rationale as {@link getHistoryFunctionResponseIds}; the scheduler's
   * tool-completion handler calls both per batch.
   *
   * 日本語
   * 対応する functionResponse に、応答のない呼び出しを補う仮の応答が入っている ID を返します。getHistoryFunctionResponseIds と同じ理由で走査だけを行い、複製しません。ツール完了を扱うスケジューラーは一括処理ごとに両方を呼び出します。
   */
  getSynthesizedRepairCallIds(): Set<string> {
    const ids = new Set<string>();
    for (const entry of this.history) {
      if (entry.role !== 'user') continue;
      for (const part of entry.parts ?? []) {
        const id = part.functionResponse?.id;
        if (id && isSynthesizedRepairPart(part)) ids.add(id);
      }
    }
    return ids;
  }

  /**
   * Replace the synthesized orphan-repair placeholder answering `callId`
   * with the tool's real response parts, in place: the placeholder's
   * slot is the adjacency-correct position the repair pass chose, so the
   * splice keeps the wire's tool_use → tool_result pairing intact.
   * Returns false — leaving history untouched — when `callId` is not
   * answered by a placeholder (either unanswered, or already answered by
   * a genuine response the caller must keep treating as a duplicate).
   *
   * 日本語
   * callId への応答として補った仮の結果を、実際のツール応答の要素で置き換えます。補修処理が隣接関係を満たす位置に仮の結果を置いたので、同じ位置での差し替えにより送信時の tool_use と tool_result の対応が保たれます。callId に対応する仮の結果がないときは履歴を変えず false を返します。未応答の場合と、実際の応答がすでにあり続報を重複とみなす場合が該当します。
   */
  replaceSynthesizedToolResponse(callId: string, realParts: Part[]): boolean {
    for (const entry of this.history) {
      if (entry.role !== 'user') continue;
      const parts = entry.parts;
      if (!parts) continue;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (!part || part.functionResponse?.id !== callId) continue;
        if (!isSynthesizedRepairPart(part)) return false;
        parts.splice(i, 1, ...realParts);
        return true;
      }
    }
    return false;
  }

  /**
   * Map of handled tool-call id → (name, args) fingerprint for duplicate
   * provider-id replay detection: model-turn `functionCall`s whose id has a
   * matching user-turn `functionResponse`. Loop-skipped results pair with
   * calls on the wire without making them count as handled.
   * Filtering by result ids includes their provider-id aliases.
   *
   * 日本語
   * プロバイダーによる同じ ID の再送を検出するため、処理済みツール呼び出しの ID と、その名前と引数による指紋を対応付けたマップです。ユーザーターンに対応する functionResponse があるモデルターンの functionCall を対象とします。ループ検出で処理を飛ばした結果は送信時に呼び出しと対応しますが、処理済みには数えません。結果 ID による絞り込みにはプロバイダー ID の別名も含めます。
   */
  getHistoryToolCallFingerprints(
    onlyCallIds?: ReadonlySet<string>,
  ): Map<string, string> {
    const responses = new Map<string, Part>();
    for (const entry of this.history) {
      if (entry.role !== 'user') continue;
      for (const part of entry.parts ?? []) {
        const id = part.functionResponse?.id;
        if (id && !responses.has(id)) responses.set(id, part);
      }
    }
    // Older transcripts only marked the last result of the stopped batch.
    // Scope the legacy error text to that batch so tool failures cannot
    // opt out of replay detection by returning the same text.
    //
    // 日本語
    // 古い会話記録では、停止した一括処理の最後の結果だけに印がありました。
    // 従来のエラー文言はその一括処理に限定して判定し、
    // 通常のツールエラーの文言が一致しただけで再送検出から外れないようにします。
    const legacyLoopEnds = new Set(
      this.completedToolCallIds.filter((id) =>
        isLegacyLoopSkippedResponse(responses.get(id)),
      ),
    );
    const handled = new Map<string, string>();
    const aliasSources = new Map<string, string>();
    for (const entry of this.history) {
      if (entry.role === 'user') continue;
      const parts = entry.parts ?? [];
      const legacyStoppedBatch =
        legacyLoopEnds.size > 0 &&
        parts.some(
          ({ functionCall }) =>
            functionCall?.id && legacyLoopEnds.has(functionCall.id),
        );
      for (const { functionCall, partMetadata } of parts) {
        if (!functionCall?.id || handled.has(functionCall.id)) continue;
        const response = responses.get(functionCall.id);
        if (!response) continue;
        if (
          response.partMetadata?.[TOOL_LOOP_SKIPPED_METADATA] === true ||
          (legacyStoppedBatch && isLegacyLoopSkippedResponse(response))
        ) {
          continue;
        }
        handled.set(functionCall.id, getFunctionCallFingerprint(functionCall));
        const providerId = partMetadata?.[PROVIDER_TOOL_CALL_ID_METADATA];
        if (
          typeof providerId === 'string' &&
          !aliasSources.has(providerId) &&
          !isSynthesizedRepairPart(response)
        ) {
          aliasSources.set(providerId, functionCall.id);
        }
      }
    }
    const selected = onlyCallIds
      ? new Map([...handled].filter(([id]) => onlyCallIds.has(id)))
      : handled;
    // Compaction can keep a renamed call and its result after dropping the
    // original id. Use the earliest retained result unless that id has its
    // own result, including when selecting only a retried continuation.
    //
    // 日本語
    // 履歴の圧縮で元の ID を削除し、名前を変更した呼び出しとその結果だけが残ることがあります。
    // その ID 自身の結果がない場合は、保持された最も古い結果を使います。
    // 再試行後の続行分だけを選ぶ場合も同じです。
    for (const [providerId, callId] of aliasSources) {
      if (
        !handled.has(providerId) &&
        (!onlyCallIds || onlyCallIds.has(callId))
      ) {
        selected.set(providerId, handled.get(callId)!);
      }
    }
    return selected;
  }

  /**
   * The character budget left for this send's tool results before the request
   * would cross auto-compaction (#2566), or undefined to keep the static
   * budgets. Only this chat's last successful report, for this route and the
   * unchanged history prefix, can anchor it; an explicit threshold always wins.
   *
   * Anchored to `auto`, not `hard`: on a 1M window the band between the two is
   * ~127k tokens, so a `hard` anchor only ever shrank results after compaction
   * had already been triggered. At or above `auto` there is no headroom to
   * share, and compaction owns that case, so nothing is shrunk here.
   *
   * 日本語
   * この送信が自動圧縮の閾値を超えるまでに、ツール結果に使える残り文字数です（#2566）。固定の上限を使う場合は undefined を返します。このチャットの直近の成功報告が同じルートと一致し、そこまでの履歴が変わっていない場合にだけ、報告を基準にできます。閾値が明示されている場合は常にそちらを優先します。
   * 基準には auto を使います。100 万トークンの枠では hard との間に約 12 万 7 千トークンの差があり、hard を基準にすると圧縮を起動した後でしかツール結果を短くできません。auto 以上では結果に配分できる余裕がなく圧縮側が処理するため、ここでは短縮しません。
   */
  private pressureToolOutputBudget(
    userContent: Content,
    routeKey: string,
    contextWindow: number | undefined,
  ): number | undefined {
    const anchor = this.toolBudgetUsageAnchor;
    const baseChars = this.config.getTruncateToolOutputThreshold?.();
    if (
      !anchor ||
      anchor.routeKey !== routeKey ||
      !userContent.parts?.some((part) => part.functionResponse) ||
      baseChars === undefined ||
      this.config.isTruncateToolOutputThresholdExplicit?.() ||
      typeof contextWindow !== 'number' ||
      !Number.isFinite(contextWindow) ||
      contextWindow <= 0 ||
      anchor.history.length > this.history.length ||
      !anchor.history.every((content, index) => content === this.history[index])
    )
      return undefined;
    // Only the text this budget can actually shorten is held out of the
    // estimate; everything else is input the budget leaves alone and has to be
    // charged to the headroom. A result carrying media keeps its text (which
    // the budget does shorten), but its media payload is charged here, since
    // the budget never touches it.
    //
    // 日本語
    // この予算で実際に短縮できるテキストだけを推定から除きます。
    // それ以外の入力はこの予算で調整できないので、
    // 残りの枠から差し引く必要があります。メディアを持つ結果も、
    // テキストは予算で短縮できますが、メディア本体は
    // 変更しないため、ここで枠に計上します。
    const shrinkableParts = userContent.parts.filter(isBudgetShrinkablePart);
    if (shrinkableParts.length === 0) return undefined;
    const minimumContent = minimumFunctionResponseContent(userContent.parts);
    const newUnshrinkableContent: Content[] = [
      ...this.history.slice(anchor.history.length),
      {
        ...userContent,
        parts: minimumContent.parts,
      },
    ];
    const { auto } = computeThresholds(
      contextWindow,
      this.config.getAutoCompactThreshold(),
    );
    const projectedTokens = estimatePromptTokens(
      [],
      newUnshrinkableContent,
      anchor.tokens,
      0,
      resolveSlimmingConfig(this.config.getChatCompression())
        .imageTokenEstimate,
      true,
    );
    const remainingTokens =
      (auto - projectedTokens) / CONSERVATIVE_NEW_CONTENT_SAFETY_FACTOR;
    if (remainingTokens <= 0) return undefined;
    const chars =
      Math.floor(remainingTokens * TOKEN_TO_CHAR_RATIO) +
      minimumContent.budgetedChars;
    return chars < baseChars * shrinkableParts.length ? chars : undefined;
  }

  /**
   * Clears the chat history.
   *
   * 日本語
   * チャット履歴を消去します。
   */
  clearHistory(): void {
    this.toolBudgetUsageAnchor = undefined;
    this.toolBudgetFixedInputVersion++;
    this.historyReplacementRevision++;
    this.history = [];
    this.completedToolCallIds = [];
    if (!this.isForkedChat) {
      this.config.getToolRegistry()?.clearReviewedDeclarations?.();
    }
    // Any pending partial-push state points into the now-empty history;
    // resetting prevents `popPendingPartialAssistantTurn` from splicing whatever
    // shows up at that index in a future send (defense-in-depth — the
    // helper also bounds-checks, but a stale marker that happens to
    // line up with a real model turn could otherwise pop the wrong
    // entry). The deferred-record stash is dropped for the same reason:
    // a later flush would append a turn that doesn't match the (now-
    // empty) live history.
    //
    // 日本語
    // 途中出力の追加を示す保留状態は、空にした履歴を指しています。
    // リセットすることで、次の送信で popPendingPartialAssistantTurn が
    // そのインデックスに偶然入った項目を削除するのを防ぎます。
    // ヘルパーも範囲を検査しますが、古いマーカーと実際のモデルターンの
    // インデックスが一致すると、別の項目を取り除く可能性があります。
    // 保留中の記録も同じ理由で破棄します。
    // 後で書き出すと、すでに空の履歴に
    // 対応しないターンを追加することになります。
    this.clearPendingPartialState();
  }

  /**
   * Adds a new entry to the chat history.
   *
   * 日本語
   * チャット履歴に新しい項目を追加します。
   */
  addHistory(content: Content): void {
    this.history.push(content);
    this.syncReviewedSchemasForContent(content);
    // addHistory only runs between sends, so the partial-push marker
    // should already be cleared. If it is not, a new caller is
    // violating that invariant — surface it at error level so the
    // offending stack is visible. See the design note above
    // `ORPHAN_TOOL_USE_REPAIR_REASON` for the marker lifecycle.
    //
    // 日本語
    // addHistory は送信と送信の間にだけ実行するため、
    // 途中出力の追加を示すマーカーは消えているはずです。
    // 残っていれば新しい呼び出し元がこの前提に反しています。
    // 該当する呼び出しスタックを確認できるよう、エラーレベルで記録します。
    // マーカーの寿命は ORPHAN_TOOL_USE_REPAIR_REASON の前の設計メモを参照してください。
    if (
      this.pendingPartialAssistantTurnIndex !== null ||
      this.pendingPartialAssistantRecord !== null
    ) {
      debugLogger.error(
        '[INVARIANT_VIOLATION] addHistory called while a partial-push ' +
          'marker is active — clearing it.',
      );
    }
    this.clearPendingPartialState();
  }

  private syncReviewedSchemasForContent(content: Content): void {
    if (
      !this.isForkedChat &&
      content.parts?.some(
        (part) => part.functionResponse?.name === ToolNames.TOOL_SEARCH,
      )
    ) {
      this.config
        .getToolRegistry()
        ?.syncReviewedDeclarations?.(this.history, this);
    }
  }

  /**
   * Replaces the `plan` argument of an `exit_plan_mode` `functionCall` in
   * history with a short reference, keeping every other part and argument
   * intact.
   *
   * The full plan text a model submits to `exit_plan_mode` stays in history
   * as its own tool-call arguments; on long conversations models
   * occasionally regurgitate chunks of that blob in later responses
   * (#6237). Once the plan is approved it is persisted to disk by
   * `Config.savePlan`, so the in-context copy can be swapped for a pointer
   * without losing information. Rejected plans are left untouched — the
   * model needs the text to revise them.
   *
   * When `expectedPlan` is provided the rewrite additionally requires the
   * in-history plan to equal it byte-for-byte. Callers pass the on-disk
   * plan-file content here so the pointer can never claim a save that
   * failed (`savePlanBestEffort` swallows filesystem errors) or reference
   * a file that holds a different plan.
   *
   * The entry is replaced immutably at the same index; the partial-push
   * markers compare by index and role, so this cannot desync them.
   *
   *
   * 日本語
   * 履歴にある exit_plan_mode の functionCall で、plan 引数を短い参照に置き換えます。ほかの要素と引数はそのままです。
   * モデルが exit_plan_mode へ送った計画全文はツール呼び出しの引数として履歴に残り、長い会話では後の応答でその一部が再出力されることがあります（#6237）。承認済みの計画は Config.savePlan がディスクに保存するため、履歴のコピーを参照へ置き換えても情報は失われません。却下された計画はモデルが修正に使えるよう、全文を残します。
   * expectedPlan を渡した場合は、履歴の計画とバイト単位で一致するときだけ置き換えます。呼び出し元はディスクにある計画ファイルの内容を渡します。savePlanBestEffort が内部で処理した保存エラーや、別の計画を含むファイルへの誤った参照を避けるためです。
   * 配列内の同じインデックスで項目を差し替え、元の項目は変更しません。途中出力の追加を示すマーカーはインデックスとロールで照合するため、ずれません。
   * 一致する functionCall を見つけて置き換えた場合は true を返します。
   * @returns true when a matching functionCall was found and rewritten.
   */
  redactApprovedPlanFromHistory(
    callId: string,
    replacement: string,
    expectedPlan?: string,
  ): boolean {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const entry = this.history[i];
      if (entry?.role !== 'model' || !entry.parts) continue;
      const partIdx = entry.parts.findIndex(
        (part) =>
          part.functionCall?.id === callId &&
          canonicalPlanToolName(part.functionCall.name) ===
            ToolNames.EXIT_PLAN_MODE,
      );
      if (partIdx === -1) continue;
      const part = entry.parts[partIdx]!;
      const functionCall = part.functionCall!;
      const plan = (functionCall.args ?? {})['plan'];
      if (typeof plan !== 'string') {
        return false;
      }
      if (expectedPlan !== undefined && plan !== expectedPlan) {
        return false;
      }
      const newParts = [...entry.parts];
      newParts[partIdx] = {
        ...part,
        functionCall: {
          ...functionCall,
          args: { ...functionCall.args, plan: replacement },
        },
      };
      this.history[i] = { ...entry, parts: newParts };
      return true;
    }
    return false;
  }

  /**
   * Read-side counterpart of {@link redactApprovedPlanFromHistory}: the
   * chat-recording JSONL captured the assistant turn (with the full plan
   * argument) before the tool ran, so a `--resume` / `--continue` reload
   * re-feeds the plan text the in-session redaction already removed
   * (#6237). Every wholesale history load re-applies the redaction to
   * approved `exit_plan_mode` calls.
   *
   * Only calls whose in-history plan matches the current on-disk plan file
   * are rewritten — same never-lie rule as the write side. With several
   * approved plans in one session the file holds only the last one, so
   * earlier calls rehydrate unredacted; safe, just not minimal.
   *
   * 日本語
   * redactApprovedPlanFromHistory に対応する読み込み時の処理です。JSONL の会話記録はツール実行前に計画全文を含むアシスタントターンを保存しているため、--resume または --continue で読み直すと、セッション中に取り除いた計画の本文が戻ります（#6237）。履歴全体を読み込むたびに、承認済みの exit_plan_mode 呼び出しに置き換えを再適用します。
   * 履歴中の計画がディスクにある現行ファイルと一致する呼び出しだけを書き換えます。書き込み側と同じく、内容の一致が確認できる場合だけ参照へ切り替えます。同じセッションで複数の計画を承認しても、ファイルには最後の計画しかないので、それ以前の呼び出しは全文のまま復元します。
   */
  private redactApprovedPlansFromLoadedHistory(): void {
    const hasPlanCall = this.history.some((entry) =>
      entry?.parts?.some(
        (part) =>
          canonicalPlanToolName(part.functionCall?.name) ===
          ToolNames.EXIT_PLAN_MODE,
      ),
    );
    if (!hasPlanCall) return;
    let planPath: string;
    let savedPlan: string;
    try {
      planPath = this.config.getPlanFilePath();
      savedPlan = fs.readFileSync(planPath, 'utf-8');
    } catch (err) {
      // No plan file (never saved, or save failed): leave history alone —
      // never swap plan text for a pointer to a file that is not there.
      // Logged (unlike a bare swallow) so a --resume that silently skips
      // the redaction is traceable under DEBUG.
      //
      // 日本語
      // 一度も保存していない場合や保存に失敗して計画ファイルがなければ、履歴を変更しません。
      // 実体のないファイルへの参照で計画本文を置き換えないようにします。
      // --resume で置き換えが省略された場合も、その理由を調べられるよう
      // DEBUG レベルで記録します。
      debugLogger.debug(
        `Skipping load-side plan redaction, plan file unavailable: ${err}`,
      );
      return;
    }
    const redacted = redactApprovedPlansInHistory(
      this.history,
      savedPlan,
      planPath,
    );
    if (redacted) {
      this.history = redacted;
    } else {
      // hasPlanCall was true, so a null here means every exit_plan_mode
      // call was skipped (unapproved, id-less, or plan text differing
      // from the saved file) — trace it for "plan still in history"
      // triage, mirroring the write side.
      //
      // 日本語
      // hasPlanCall が true でここが null なのは、全ての exit_plan_mode 呼び出しを
      // 見送ったことを表します。未承認、ID がない、または
      // 保存済みファイルと内容が異なる場合が該当します。
      // 計画が履歴に残る場合の調査用に、書き込み側と同様に記録します。
      debugLogger.debug(
        `Load-side plan redaction left history unchanged: no approved ` +
          `exit_plan_mode call matches the plan file at ${planPath}.`,
      );
    }
  }

  setHistory(
    history: Content[],
    completedToolCallIds?: readonly string[],
  ): void {
    if (!this.chatRecordingService || this.isForkedChat) {
      history = withoutCompactionTranscriptHint(history);
    }
    this.toolBudgetUsageAnchor = undefined;
    this.toolBudgetFixedInputVersion++;
    this.historyReplacementRevision++;
    markCompressedHistory(history);
    this.history = history;
    this.permissionContextEnabled ||= !!findLatestPermissionContext(history);
    this.markToolResultsInjected(this.history);
    this.setCompletedToolCallIds(completedToolCallIds);
    // History replacement (compression, /clear, --resume reload) wipes
    // the index basis the partial-push marker was captured against. The
    // marker MUST be cleared — otherwise `popPendingPartialAssistantTurn` could find
    // a model turn at the stale index in the replacement history and
    // splice an entry that has nothing to do with the original partial
    // push, corrupting the conversation. Drop the paired deferred-record
    // stash too: its referent (the model turn at the old index) is gone.
    //
    // 日本語
    // 圧縮、/clear、--resume による再読み込みで履歴を置き換えると、
    // 途中出力の追加を示すマーカーが参照するインデックスの基準が失われます。
    // 必ずマーカーを消します。残すと popPendingPartialAssistantTurn が
    // 置き換え後の履歴に同じインデックスのモデルターンを見つけ、
    // 元の途中出力と無関係な項目を削除して、
    // 会話を壊す可能性があります。対応する保留記録も破棄します。
    // 参照先のモデルターンは元のインデックスにはもう存在しません。
    this.clearPendingPartialState();
    this.redactApprovedPlansFromLoadedHistory();
    // Wholesale replacement can drop resident skill bodies (compression,
    // /restore, session-manager load_history, ACP restoreSessionHistory
    // all land here). Conservatively clear the tracking so an evicted
    // skill never stays stuck behind the dedup guard; a still-resident
    // body costs at most one duplicate injection on the next invoke.
    //
    // 日本語
    // 履歴全体を置き換えると、読み込み済みのスキル本文がなくなることがあります。
    // 圧縮、/restore、セッションマネージャーの load_history、ACP の restoreSessionHistory
    // はいずれもここを通ります。本文が消えたスキルを重複防止の判定が止めないよう、
    // 安全側に倒して追跡を消します。まだ本文が残っている場合に増えるのは
    // 次に呼び出したときの再挿入一回までです。
    if (!this.isForkedChat) {
      clearLoadedSkillTracking(this.config.getToolRegistry(), 'setHistory');
      this.config
        .getToolRegistry()
        ?.syncReviewedDeclarations?.(this.history, this);
    }
  }

  truncateHistory(keepCount: number): void {
    this.historyReplacementRevision++;
    const prevLen = this.history.length;
    this.history = this.history.slice(0, keepCount);
    markCompressedHistory(this.history);
    this.setCompletedToolCallIds(this.completedToolCallIds);
    // Truncation can drop the entry the partial-push marker points at,
    // or leave it valid but shift the meaning of nearby indices. Reset
    // both fields rather than try to fix them up — they're per-send and
    // ephemeral, so losing them across a truncate is safe (the
    // sendMessageStream that pushed them has already finished or will
    // start fresh on the next call).
    //
    // 日本語
    // 履歴の切り詰めによって、途中出力の追加を示すマーカーの参照先が消えたり、
    // 参照先が残っても付近のインデックスの意味が変わったりします。
    // 両フィールドは補正せずにリセットします。送信ごとの一時状態なので、
    // 切り詰めをまたいで保持する必要はありません。
    // それらを設定した sendMessageStream はすでに終了しているか、
    // 次の呼び出しで新しい状態から始まります。
    if (this.history.length < prevLen && !this.isForkedChat) {
      // Truncation may have dropped a skill body; conservative clear
      // re-arms reload (see setHistory for the trade-off).
      //
      // 日本語
      // 履歴の切り詰めでスキル本文がなくなった可能性があります。
      // 安全側に倒して追跡を消去し、再読み込みを可能にします。判断の理由は setHistory を参照してください。
      clearLoadedSkillTracking(
        this.config.getToolRegistry(),
        'truncateHistory',
      );
      this.config
        .getToolRegistry()
        ?.syncReviewedDeclarations?.(this.history, this);
    }
    this.clearPendingPartialState();
  }

  stripThoughtsFromHistory(): void {
    this.historyReplacementRevision++;
    this.history = this.history
      .map(stripThoughtPartsFromContent)
      .filter((content): content is Content => content !== null);
    this.setCompletedToolCallIds(this.completedToolCallIds);
    // Filter+map replaces `this.history` with a new array, so any pending
    // partial-push marker is now indexed against an array that no longer
    // exists. Clear it for the same reason setHistory does — and drop
    // the paired deferred-record stash so a later flush can't land a
    // turn that doesn't exist in live history.
    //
    // 日本語
    // filter と map で this.history を新しい配列に置き換えるため、
    // 保留中の途中出力マーカーはもう存在しない配列に対する
    // インデックスになります。setHistory と同じ理由で消去し、
    // 対応する保留記録も破棄します。後で書き出して現行の履歴にない
    // ターンの記録が追加されるのを避けます。
    this.clearPendingPartialState();
  }

  /**
   * Pop orphaned trailing user entries from chat history.
   * In a valid conversation the last entry is always a model response;
   * any trailing user entries are leftovers from a request that failed.
   *
   * 日本語
   * チャット履歴の末尾から、応答がないユーザー項目を取り除きます。正常な会話は末尾がモデルの応答なので、末尾に残ったユーザー項目は失敗したリクエストに由来します。
   */
  stripOrphanedUserEntriesFromHistory(): Content[] {
    const strippedEntries: Content[] = [];
    const boundary = recoveryHistoryBoundary(
      this.history,
      this.completedToolCallIds,
    );
    while (
      this.history.length > boundary &&
      this.history[this.history.length - 1]!.role === 'user'
    ) {
      // Never pop a *pure* system-reminder user entry. These are structural,
      // not orphaned turns: the startup-context prelude (history[0]) and
      // mid-history MCP added-tool reminders injected by
      // drainPendingAddedMcpToolsReminder. Popping the latter would lose the
      // announcement permanently — pendingAddedMcpTools is already cleared and
      // the tool name is already in announcedDeferredToolNames, so
      // queueAddedMcpToolsReminder won't re-queue it.
      //
      // Must check EVERY part, not just parts[0]: a failed user turn in plan
      // mode (or with subagent/memory reminders) is recorded as one Content
      // whose parts are [<system-reminder>…, actual prompt]. Matching parts[0]
      // alone would treat that as structural and preserve the user's prompt
      // text, which then leaks into the next turn via appendCuratedContent.
      //
      // 日本語
      // システムリマインダーだけで構成されたユーザー項目は取り除きません。
      // 起動時のコンテキスト（history[0]）や
      // drainPendingAddedMcpToolsReminder が履歴の途中に挿入した MCP ツール追加通知は、
      // 会話を構成する要素だからです。後者を取り除くと通知が永久に失われます。
      // pendingAddedMcpTools はすでに空で、
      // ツール名は announcedDeferredToolNames に登録されているため、
      // queueAddedMcpToolsReminder は同じ通知をキューに戻しません。
      //
      // parts[0] だけでなく全要素を確認します。計画モードや
      // サブエージェントやメモリのリマインダー付きで失敗したユーザーターンは、
      // システムリマインダーと実際の入力を要素に持つ一つの Content として記録されます。
      // parts[0] のみで判定するとこの項目も構造上必要とみなし、ユーザーの入力が残ります。
      // その入力は appendCuratedContent を通って次のターンに混入します。
      const lastEntry = this.history[this.history.length - 1];
      if (lastEntry && isSystemReminderContent(lastEntry)) {
        break;
      }
      // Same rule for a user entry that is only session multi-agent context
      // (an `agent_message` / `agent_mention` envelope, rebuilt on resume from
      // its own record): it is durable conversation, not an orphaned prompt.
      // Every part must match, so a failed prompt that carried a spliced
      // envelope ahead of the user's text still pops as a whole.
      // TODO(multi-agent): that whole-entry pop drops the spliced envelope
      // from live history for the rest of the process (resume restores it).
      //
      // 日本語
      // セッションのマルチエージェント情報だけを含むユーザー項目も同じ扱いです。
      // agent_message や agent_mention の包みは、再開時に
      // 専用の記録から再構築する、永続的な会話の一部です。
      // 全ての要素が条件に合う必要があるので、ユーザー入力の前にこの包みが
      // 追加されていても、入力が失敗した項目は全体を取り除きます。
      // マルチエージェント処理の課題です。項目全体を取り除くと、
      // 挿入した包みがプロセスの間は現行の履歴から失われ、セッションの再開で戻ります。
      if (lastEntry && isAgentEnvelopeContent(lastEntry)) {
        break;
      }
      // Keeping directory context here would duplicate it on Retry.
      //
      // 日本語
      // ここでディレクトリのコンテキストを残すと、再試行時に重複します。
      strippedEntries.unshift(this.history.pop()!);
    }
    // Today this is safe even without the reset — only trailing user
    // entries are popped, which can't shift the index of an earlier
    // `model` partial. But every other history-mutation method now
    // clears the partial-push state in lockstep
    // (clearHistory/addHistory/setHistory/truncateHistory/
    // stripThoughtsFromHistory), so omitting it here would be a silent
    // exception to the uniform invariant: a future caller invoking
    // this method between the deferred JSONL flush and the next
    // `sendMessageStream` would otherwise leave a stale marker that
    // happens to line up with whatever model entry is at that index
    // in the meanwhile.
    //
    // 日本語
    // 現時点ではリセットしなくても安全です。末尾のユーザー項目だけを
    // 取り除くため、手前にある途中のモデル項目のインデックスは
    // ずれません。ただし、履歴を変更するほかのメソッドは
    // いずれも同時に途中出力の追加状態を消去するようになっています。
    // 具体的には clearHistory、addHistory、setHistory、truncateHistory、
    // stripThoughtsFromHistory です。ここだけ省くと共通の前提に例外が生まれます。
    // 将来の呼び出し元が保留中の JSONL を書き出した後、
    // 次の sendMessageStream までにこのメソッドを呼ぶと、
    // 古いマーカーが残ります。その間に同じインデックスへ入った
    // 別のモデル項目に偶然一致する
    // 可能性があります。
    if (strippedEntries.length > 0 && !this.isForkedChat) {
      // The stripped entries may have carried a skill body; conservative
      // clear re-arms reload (see setHistory for the trade-off). A forked
      // chat shares the parent's tracker while holding only a tail slice,
      // so only the authoritative session's chat may clear.
      //
      // 日本語
      // 除いた項目にスキル本文が入っていた場合に備え、
      // 追跡を消して再読み込みできるようにします。判断の理由は setHistory を参照してください。
      // 分岐したチャットは末尾の一部しか持たず、親の追跡状態を共有するため、
      // 消去できるのは元のセッションのチャットだけです。
      clearLoadedSkillTracking(
        this.config.getToolRegistry(),
        'stripOrphanedUserEntries',
      );
      this.config
        .getToolRegistry()
        ?.syncReviewedDeclarations?.(this.history, this);
    }
    this.clearPendingPartialState();
    if (strippedEntries.length > 0) this.historyReplacementRevision++;
    return strippedEntries;
  }

  /**
   * Instance wrapper around the free-function {@link repairOrphanedToolUseTurns}.
   * See the canonical note above `ORPHAN_TOOL_USE_REPAIR_REASON`.
   *
   * 日本語
   * 独立した関数 repairOrphanedToolUseTurns を呼び出すインスタンスメソッドです。詳細は ORPHAN_TOOL_USE_REPAIR_REASON の前の説明を参照してください。
   */
  repairOrphanedToolUseTurns(
    reason?: string,
    options?: RepairOrphanedToolUseOptions,
  ): {
    injected: Array<{ callId: string; name: string }>;
    droppedDuplicates: Array<{ callId: string; name: string }>;
  } {
    return repairOrphanedToolUseTurns(this.history, reason, options);
  }

  setTools(tools: Tool[]): void {
    if (!isDeepStrictEqual(this.generationConfig.tools, tools)) {
      this.toolBudgetUsageAnchor = undefined;
      this.toolBudgetFixedInputVersion++;
    }
    this.generationConfig.tools = tools;
  }

  /** Returns a shallow copy of the current generation config (for cache param snapshots). （現行の生成設定を浅くコピーして返します。キャッシュパラメーターのスナップショットに使います。） */
  getGenerationConfig(): GenerateContentConfig {
    return {
      ...this.generationConfig,
      ...(this.systemInstructionResolver && {
        systemInstruction: this.resolveSystemInstruction(
          getSystemPromptModel(
            this.config.getContentGeneratorConfig() ?? {},
            this.config.getModel(),
          ),
        ),
      }),
    };
  }

  getDispatchedGenerationConfig(): GenerateContentConfig {
    return structuredClone(
      this.dispatchedRequest?.generationConfig ?? this.getGenerationConfig(),
    );
  }

  getDispatchedRequest(): DispatchedLlmRequest | undefined {
    return this.dispatchedRequest
      ? {
          ...this.dispatchedRequest,
          generationConfig: this.getDispatchedGenerationConfig(),
        }
      : undefined;
  }

  async maybeIncludeSchemaDepthContext(error: StructuredError): Promise<void> {
    // Check for potentially problematic cyclic tools with cyclic schemas
    // and include a recommendation to remove potentially problematic tools.
    //
    // 日本語
    // ツールスキーマに循環参照がないか調べ、
    // 問題が疑われるツールがあれば取り除くよう提案します。
    if (
      isSchemaDepthError(error.message) ||
      isInvalidArgumentError(error.message)
    ) {
      const toolRegistry = this.config.getToolRegistry();
      await toolRegistry.warmAll();
      const tools = toolRegistry.getAllTools();
      const cyclicSchemaTools: string[] = [];
      for (const tool of tools) {
        if (
          (tool.schema.parametersJsonSchema &&
            hasCycleInSchema(tool.schema.parametersJsonSchema)) ||
          (tool.schema.parameters && hasCycleInSchema(tool.schema.parameters))
        ) {
          cyclicSchemaTools.push(tool.displayName);
        }
      }
      if (cyclicSchemaTools.length > 0) {
        const extraDetails =
          `\n\nThis error was probably caused by cyclic schema references in one of the following tools, try disabling them with excludeTools:\n\n - ` +
          cyclicSchemaTools.join(`\n - `) +
          `\n`;
        error.message += extraDetails;
      }
    }
  }

  /**
   *
   * 日本語
   * transportContinuationPrefix は、以前の試行がソケット切断前に配信したテキスト部分です（#7832）。今回の試行はこの続きからの応答を求めます。成功時には永続化する前に応答の要素へ取り込むため、JSONL の記録とメモリ上の履歴の両方に同じ結合済みターンが残ります（#8094）。続行以外の送信では undefined です。
   * retryClassificationContext は、ストリーム末尾の失敗の分類に使う認証種別と追加の再試行コードです。送信ループと同じ条件を渡す必要があります。後続の受理判定がこの分類を使うため、呼び出し元の追加コードでだけ検出できるスロットリングを、HTTP ステータスのない上流エラーと誤って受理するのを防ぎます。その場合はレート制限の再試行経路へ送られます。
   * @param transportContinuationPrefix - Text parts a previous attempt already
   *   delivered before a socket cut, which this attempt was asked to resume
   *   from (issue #7832). On success it is folded into the response parts
   *   before either durable write, so the JSONL transcript and in-memory
   *   history carry the same merged turn (issue #8094). Undefined on every
   *   non-continuation send.
   * @param retryClassificationContext - Auth type and configured extra retry
   *   codes to classify a trailing stream failure with. Must match what the
   *   send loop classifies with: the acceptance gate below decides by
   *   classification, and a throttle only the caller's configured codes
   *   recognise would otherwise be misread as a status-less upstream failure
   *   and swallowed instead of reaching the rate-limit retry.
   */
  private async *processStreamResponse(
    model: string,
    streamResponse: AsyncGenerator<GenerateContentResponse>,
    routeKey: string,
    fixedInputVersion: number,
    goalContext?: GoalTurnPermit,
    transportContinuationPrefix?: Part[],
    acceptQuietToolResultCompletion = false,
    abortSignal?: AbortSignal,
    retryClassificationContext?: RetryErrorClassificationContext,
  ): AsyncGenerator<GenerateContentResponse> {
    // Collect ALL parts from the model response (including thoughts for recording)
    //
    // 日本語
    // 記録用に、思考を含むモデル応答の全要素を集めます。
    const allModelParts: Part[] = [];
    const usedToolCallIds = collectToolCallIdsFromHistory(this.history);
    const rawToolCallIdsInCurrentTurn = new Set<string>();
    const reservedToolCallIds = new Map<string, string>();
    let usageMetadata: GenerateContentResponseUsageMetadata | undefined;
    let coercedUsage:
      | {
          promptTokenCount: number;
          totalTokenCount: number;
          candidatesTokenCount: number;
          cachedContentTokenCount: number;
          thoughtsTokenCount: number;
        }
      | undefined;

    let hasToolCall = false;
    let hasFinishReason = false;
    // The first closed finish reason seen, if any — tracked so a stream
    // that fails *after* the model closed its answer can be accepted as
    // complete below rather than retried.
    //
    // 日本語
    // 回答の終了を示す最初の理由を、受け取った場合は記録します。
    // モデルが回答を閉じた後のストリームの失敗を、
    // 再試行せず完了として後で受理できるようにするためです。
    let closedFinishReason: string | undefined;
    const protocolTagDetector = new LeadingProtocolTagLeakDetector();
    let pendingProtocolParts: Part[] = [];
    const takePendingProtocolParts = (): Part[] => {
      const parts = pendingProtocolParts;
      pendingProtocolParts = [];
      const released: Part[] = [];
      for (const part of parts) {
        const previous = released.at(-1);
        if (
          previous &&
          isValidNonThoughtTextPart(previous) &&
          sameResponsesMessage(previous, part) &&
          isValidNonThoughtTextPart(part)
        ) {
          previous.text! += part.text!;
        } else {
          released.push(isValidNonThoughtTextPart(part) ? { ...part } : part);
        }
      }
      return released;
    };
    let protocolTextWasSuppressed = false;
    const currentUserTurn = this.history[this.history.length - 1];
    const isToolResultContinuation =
      currentUserTurn?.role === 'user' &&
      currentUserTurn.parts?.some((part) => part.functionResponse) === true;
    let deferredFinishReason: FinishReason | undefined;
    let deferredFinishMessage: string | undefined;
    // Captured if the upstream stream throws mid-iteration (typical on weak
    // networks: SSE drops between `content_block_stop` of a tool_use and the
    // terminal `message_stop`). We still build / record / push a partial
    // assistant turn below before re-throwing — see the dedicated branch in
    // the post-loop block for why this is needed to keep tool_use/tool_result
    // pairing intact across the failure.
    //
    // 日本語
    // 上流のストリームが途中で例外を投げたときに記録します。
    // 不安定なネットワークでは、tool_use の content_block_stop と
    // 最後の message_stop の間で SSE が途切れることがあります。
    // 後続処理で途中までのアシスタントターンを構築・記録し、履歴へ追加してからエラーを投げ直します。
    // 失敗をまたいで tool_use と tool_result の対応を維持するためで、
    // 詳しくはループ後の専用の分岐を参照してください。
    let streamError: unknown = null;

    try {
      for await (const chunk of streamResponse) {
        const preparations = getToolCallPreparations(chunk);
        if (preparations.length > 0) {
          setToolCallPreparations(
            chunk,
            preparations.map((preparation) => ({
              ...preparation,
              callId: reserveModelToolCallId(
                preparation.callId,
                usedToolCallIds,
                reservedToolCallIds,
              ),
            })),
          );
        }

        // Use ||= to avoid later usage-only chunks (no candidates) overwriting
        // a finishReason that was already seen in an earlier chunk.
        //
        // 日本語
        // 後から届く候補のない使用量専用チャンクで、
        // すでに取得した finishReason を上書きしないよう ||= を使います。
        hasFinishReason ||=
          chunk?.candidates?.some((candidate) => candidate.finishReason) ??
          false;
        closedFinishReason ??= chunk?.candidates?.find(
          (candidate) =>
            candidate.finishReason !== undefined &&
            CLOSED_FINISH_REASONS.has(candidate.finishReason),
        )?.finishReason;
        // Mirror onto the instance: the tool-result deferral below strips
        // the reason from the yielded chunk, and a failed attempt never
        // re-emits it — without this the send loop's continuation veto is
        // blind to a close on exactly that path.
        //
        // 日本語
        // インスタンスにも記録します。後続のツール結果の処理で
        // 配信チャンクから終了理由を除き、失敗した試行は再送しないため、
        // ここで値を控えないと、送信ループがこの経路での回答の完了を
        // 検出して続行を止められません。
        this.lastObservedClosedFinishReason ??= closedFinishReason;

        if (isValidResponse(chunk)) {
          const candidate = chunk.candidates?.[0];
          let content = candidate?.content;
          if (candidate?.finishReason && !content?.parts) {
            protocolTagDetector.finish();
            if (protocolTagDetector.leaked) {
              pendingProtocolParts = [];
            } else {
              const parts = takePendingProtocolParts();
              if (parts.length > 0) {
                content = {
                  ...content,
                  role: content?.role ?? 'model',
                  parts,
                };
                candidate.content = content;
              }
            }
          }
          if (content?.parts) {
            const outputParts: Part[] = [];
            for (const part of content.parts) {
              if (
                isToolResultContinuation &&
                !part.thought &&
                part.text?.trim() === GEMINI_EMPTY_CONTENT_PLACEHOLDER
              ) {
                continue;
              }
              if (typeof part.text !== 'string' || part.thought) {
                if (
                  pendingProtocolParts.length > 0 ||
                  protocolTagDetector.leaked
                ) {
                  pendingProtocolParts.push(part);
                } else {
                  outputParts.push(part);
                }
                continue;
              }
              const text = protocolTagDetector.accept(part.text);
              if (text) {
                if (pendingProtocolParts.length > 0) {
                  outputParts.push(...takePendingProtocolParts(), part);
                } else {
                  outputParts.push({ ...part, text });
                }
                continue;
              }
              pendingProtocolParts.push(...outputParts.splice(0), part);
              protocolTextWasSuppressed ||= part.text.length > 0;
            }
            content.parts = outputParts;
            if (candidate?.finishReason) {
              protocolTagDetector.finish();
              if (protocolTagDetector.leaked) {
                pendingProtocolParts = [];
              } else {
                content.parts.push(...takePendingProtocolParts());
              }
            }
            content.parts = normalizeModelToolCallIds(
              content.parts,
              usedToolCallIds,
              rawToolCallIdsInCurrentTurn,
              reservedToolCallIds,
            );
            syncFunctionCallsField(chunk, content.parts);

            if (content.parts.some((part) => part.functionCall)) {
              hasToolCall = true;
            }

            // Collect all parts for recording
            //
            // 日本語
            // 記録する全ての要素を集めます。
            allModelParts.push(...content.parts);
          }
        }

        // Collect token usage for consolidated recording
        //
        // 日本語
        // まとめて記録するためにトークン使用量を集めます。
        if (chunk.usageMetadata) {
          usageMetadata = chunk.usageMetadata;
          // Context usage tracks prompt size; output isn't in history yet.
          // Coerce hostile-provider values (NaN / Infinity / negative) to 0
          // so the compaction gate arithmetic stays well-defined; see
          // `coerceUsageCount` for the failure modes this guards against.
          //
          // 日本語
          // コンテキスト使用量はプロンプトの大きさを表します。出力はまだ履歴にありません。
          // プロバイダーから来た無効な値（NaN、Infinity、負数）は 0 にそろえ、
          // 圧縮を判断する計算に使えるようにします。
          // 防いでいる異常については coerceUsageCount を参照してください。
          const hasUsablePromptTokenCount =
            typeof usageMetadata.promptTokenCount === 'number' &&
            Number.isFinite(usageMetadata.promptTokenCount) &&
            usageMetadata.promptTokenCount >= 0;
          const hasUsableTotalTokenCount =
            typeof usageMetadata.totalTokenCount === 'number' &&
            Number.isFinite(usageMetadata.totalTokenCount) &&
            usageMetadata.totalTokenCount >= 0;
          const promptTokenCount = coerceUsageCount(
            usageMetadata.promptTokenCount,
            'promptTokenCount',
          );
          const totalTokenCount = coerceUsageCount(
            usageMetadata.totalTokenCount,
            'totalTokenCount',
          );
          const candidatesTokenCount = coerceUsageCount(
            usageMetadata.candidatesTokenCount,
            'candidatesTokenCount',
          );
          const cachedContentTokenCount = coerceUsageCount(
            usageMetadata.cachedContentTokenCount,
            'cachedContentTokenCount',
          );
          const thoughtsTokenCount = coerceUsageCount(
            usageMetadata.thoughtsTokenCount,
            'thoughtsTokenCount',
          );
          // Stash coerced values so recordAssistantTurn can reuse them
          // without re-calling coerceUsageCount inline.
          //
          // 日本語
          // 正規化した値を保存し、recordAssistantTurn で使います。
          // その場で coerceUsageCount を呼び直す必要はありません。
          coercedUsage = {
            promptTokenCount,
            totalTokenCount,
            candidatesTokenCount,
            cachedContentTokenCount,
            thoughtsTokenCount,
          };
          const lastPromptTokenCount = hasUsablePromptTokenCount
            ? promptTokenCount
            : totalTokenCount;
          if (lastPromptTokenCount) {
            // Always update the per-chat counter so this chat (including
            // subagents) can make its own compaction decisions.
            // Retain whatever route's counts currently occupy the slots
            // before overwriting them: a foreign-keyed slot holds another
            // route's state that its next keyed read still needs — mid-send
            // compression can leave the slots keyed to the active route
            // even though this report comes from the request route (#9506).
            //
            // 日本語
            // チャットごとのカウンターは必ず更新します。サブエージェントを含め、
            // このチャット自身で圧縮が必要か判断できるようにするためです。
            // スロットへ上書きする前に、今入っているルートのカウントを保存します。
            // 別ルートのキーで登録されているスロットは、そのルートが次にキー付きで読む状態を保持しています。
            // 送信途中の圧縮によって、報告はリクエスト側のルートから来ているのに
            // スロットが現在有効なルートのキーを持つことが
            // あります（#9506）。
            if (
              this.tokenCountsRouteKey !== undefined &&
              this.tokenCountsRouteKey !== routeKey
            ) {
              this.retainCurrentTokenCounts();
            }
            this.unaccountedContextSnapshots = new WeakSet<Part>();
            this.lastPromptTokenCount = lastPromptTokenCount;
            this.lastPromptTokenCountIsEstimated = false;
            this.lastOutputTokenCount = hasUsablePromptTokenCount
              ? getUsageOutputTokenCountForPromptEstimate({
                  promptTokenCount,
                  ...(hasUsableTotalTokenCount ? { totalTokenCount } : {}),
                  candidatesTokenCount,
                  thoughtsTokenCount,
                })
              : 0;
            // Attribute these counts to the route that reported them so a
            // later model switch invalidates them (#9454).
            //
            // 日本語
            // カウントは報告元のルートにひも付け、
            // 後のモデル切り替えで無効になるようにします（#9454）。
            this.tokenCountsRouteKey = routeKey;
            // A fresh API report supersedes anything retained for this
            // route while another route owned the slots (#9506).
            //
            // 日本語
            // 新しい API の報告で、別ルートがスロットを使っている間に
            // このルート用に保持していた値を置き換えます（#9506）。
            this.tokenCountsByRouteKey.delete(routeKey);
            // Mirror to the global telemetry only when wired — subagents
            // pass `telemetryService=undefined` to keep their context usage
            // out of the main session's UI counters.
            //
            // 日本語
            // 全体のテレメトリが接続されている場合にだけ、そこにも反映します。
            // サブエージェントは telemetryService=undefined を渡し、
            // 自身のコンテキスト使用量をメインセッションの UI のカウンターに混ぜません。
            this.telemetryService?.setLastPromptTokenCount(
              lastPromptTokenCount,
            );
            // Always mirror onto the chat — including zero — so a later
            // /context in this session cannot keep another session's cache
            // hit, and route retain/restore has a per-chat source (#12047).
            //
            // 日本語
            // 0 も含め、必ずチャット側に反映します。
            // これにより、このセッションで後から /context を実行しても他のセッションの
            // キャッシュヒットが残らず、ルートの保持・復元でもチャットごとの値を使えます（#12047）。
            this.lastCachedContentTokenCount = cachedContentTokenCount;
            this.telemetryService?.setLastCachedContentTokenCount(
              cachedContentTokenCount,
            );
          }
        }

        if (isToolResultContinuation) {
          // Do not let consumers commit Finished before post-stream validation
          // can reject a semantically empty continuation.
          //
          // 日本語
          // ストリーム後の検証が実質的に空の続行を拒否できるよう、
          // 受信側による Finished の確定をその後まで待ちます。
          for (const candidate of chunk.candidates ?? []) {
            if (candidate.finishReason) {
              deferredFinishReason ??= candidate.finishReason;
              deferredFinishMessage ??= candidate.finishMessage;
              delete candidate.finishReason;
              // The message is replayed with the deferred reason at the end of
              // the stream; keeping it here would ship a notice with no reason.
              //
              // 日本語
              // このメッセージは保留中の終了理由とともにストリーム末尾で送り直します。
              // ここで残すと理由なしの通知を送ることになります。
              delete candidate.finishMessage;
            }
          }
        }

        if (
          !chunk.candidates?.length ||
          preparations.length > 0 ||
          !protocolTextWasSuppressed ||
          !protocolTagDetector.blockingOutput
        ) {
          yield chunk;
        }
      }
    } catch (e) {
      streamError = e;
    } finally {
      // Cancellation can close the generator at a yield, skipping everything
      // after this finally. Keep the delivered partial in both history and JSONL.
      //
      // 日本語
      // キャンセル時は yield の時点でジェネレーターが閉じ、finally の後が実行されないことがあります。
      // 配信済みの途中出力を履歴と JSONL の両方に残します。
      if (abortSignal?.aborted) {
        let parts = consolidateModelResponseParts(allModelParts);
        dropDanglingUnsignedTrailingThought(parts, hasToolCall);
        if (transportContinuationPrefix) {
          if (
            [...transportContinuationPrefix, ...parts].some(getResponsesMessage)
          ) {
            parts = mergeDeliveredParts(transportContinuationPrefix, parts);
          } else {
            // Cancellation keeps even unfinished reasoning. The success-only
            // merge may drop it to avoid burying a dangling thought before tools.
            //
            // 日本語
            // キャンセル時は未完了の思考も保持します。成功時の結合では
            // 中断した思考をツール呼び出しの前に残さないよう取り除くことがあります。
            const text = getPlainTextFromParts(transportContinuationPrefix);
            const textPart = parts.find(isPlainTextPart);
            if (textPart) {
              textPart.text = mergeDeliveredPrefix(text, textPart.text);
            } else {
              parts.push({ text });
            }
          }
        }
        if (parts.length > 0) {
          this.history.push({ role: 'model', parts });
          this.pendingPartialAssistantTurnIndex = this.history.length - 1;
          this.pendingPartialAssistantRecord = {
            model,
            message: parts.map(
              (part) => redactStructuredOutputArgsForRecording(part) ?? part,
            ),
            tokens: coercedUsage
              ? { ...usageMetadata, ...coercedUsage }
              : usageMetadata,
            contextWindowSize:
              this.config.getContentGeneratorConfig()?.contextWindowSize,
            ...(goalContext ? { goalContext: { ...goalContext } } : {}),
          };
        }
      }
    }
    if (abortSignal?.aborted && streamError !== null) {
      throw streamError;
    }
    abortSignal?.throwIfAborted();

    let pendingProtocolChunk: GenerateContentResponse | undefined;
    if (
      streamError === null &&
      pendingProtocolParts.length > 0 &&
      (hasToolCall ||
        pendingProtocolParts.some((part) => part.functionCall !== undefined))
    ) {
      protocolTagDetector.finish();
      if (protocolTagDetector.leaked) {
        pendingProtocolParts = [];
      } else {
        const parts = normalizeModelToolCallIds(
          takePendingProtocolParts(),
          usedToolCallIds,
          rawToolCallIdsInCurrentTurn,
          reservedToolCallIds,
        );
        const chunk = {
          candidates: [{ content: { role: 'model', parts } }],
        } as GenerateContentResponse;
        syncFunctionCallsField(chunk, parts);
        hasToolCall ||= parts.some((part) => part.functionCall);
        allModelParts.push(...parts);
        pendingProtocolChunk = chunk;
      }
    }

    const consolidatedHistoryParts =
      consolidateModelResponseParts(allModelParts);

    // A thought episode can be flushed while still incomplete if the
    // stream is cut off before its terminating signature-only chunk
    // arrives (SSE drop, MAX_TOKENS) -- see the "Known limitation" note
    // above for the mechanics, and dropDanglingUnsignedTrailingThought's
    // doc for why this must stay trailing-only and is applied again
    // (with different semantics) after recovery-coalescing below.
    //
    // 日本語
    // 思考を閉じる署名だけのチャンクが届く前に、SSE 切断や MAX_TOKENS で
    // ストリームが終わった場合は、未完了の思考を
    // そのまま書き出すことがあります。仕組みは上の「既知の制約」を、
    // 末尾だけを対象として、後続の復旧結果をまとめた後にも別の条件で
    // 判定を適用する理由は、
    // dropDanglingUnsignedTrailingThought の説明を参照してください。
    dropDanglingUnsignedTrailingThought(consolidatedHistoryParts, hasToolCall);

    // Single predicate for "visible text part", shared by contentText's
    // computation here, its post-recovery recompute below, and the
    // XML-recovery removal loop -- so a part that contributes to contentText
    // is always exactly the set of parts recovery removes and replaces with
    // remainingText. A prior divergence (contentText used `part.text &&
    // !part.thought` while the removal loop used the stricter
    // isValidNonThoughtTextPart, which also excludes any part carrying a
    // thoughtSignature) let a real wire shape slip through: a part with
    // `thoughtSignature` set but no `thought: true` (see
    // loggingContentGenerator.ts's independent thought/thoughtSignature
    // spreads) was scanned for XML here but survived the removal loop
    // untouched, leaking raw tool-call XML into durable history alongside
    // the recovered functionCall. Intentionally looser than
    // isValidNonThoughtTextPart: hasAnyContent below must keep treating such
    // a part as visible text, not silently empty.
    //
    // 日本語
    // 表示可能なテキスト要素の条件を一つにそろえます。
    // ここでの contentText の計算、下の復旧後の再計算、
    // XML 復旧時の削除ループで同じ条件を使うことで、
    // contentText に含める要素と、削除して remainingText で置き換える要素を
    // 常に一致させます。以前の contentText は part.text があり
    // part.thought がない要素を使いましたが、削除ループでは
    // thoughtSignature 付きの要素も除外する isValidNonThoughtTextPart を使っていました。
    // この違いにより、実際に受信するデータ形式の一つが取り残されていました。
    // thoughtSignature が設定されていても thought: true がない要素は、
    // ここでは XML 検査の対象になり、
    // 削除ループには残りました。loggingContentGenerator.ts が
    // thought と thoughtSignature を独立に設定する処理を参照してください。
    // その結果、復旧した functionCall と一緒に生のツール呼び出し XML が永続履歴に残りました。
    // この判定は isValidNonThoughtTextPart より意図的に広くしています。
    // 後続の hasAnyContent は、そのような要素も表示可能なテキストとして扱う必要があるためです。
    const isVisibleTextPart = (part: Part): boolean =>
      Boolean(part.text) && !part.thought;

    const thoughtText = consolidatedHistoryParts
      .filter((part) => part.thought)
      .map((part) => part.text)
      .join('')
      .trim();

    let contentText = consolidatedHistoryParts
      .filter(isVisibleTextPart)
      .map((part) => part.text)
      .join('')
      .trim();

    // Completeness is a property of the turn, not of the attempt. On a
    // continuation the visible text already delivered lives in
    // `transportContinuationPrefix`, and the merge that folds it back in runs
    // below — and only once `streamError` is null. Measuring this gate with the
    // attempt's own `contentText` therefore refused exactly the attempt that
    // closes a continuation without adding prose (a thought part and STOP), and
    // no other arm owns that failure: replay needs an empty delivered prefix,
    // continuation is vetoed by this very close, and the rate-limit, overflow
    // and invalid-stream arms do not match a status-less frame. The prose the
    // caller watched stream then reached neither history nor the JSONL record.
    //
    // The attempt must still have contributed something of its own. One that
    // delivered nothing at all is left to the continuation arm, which resumes
    // from the prefix; accepting it here would route it to the empty-response
    // validation instead, and the fresh restart that follows re-sends the
    // original prompt and loses the prose the caller already watched stream.
    // With no prefix the conjuncts reduce to `contentText`, so every
    // non-continuation shape is decided exactly as before.
    //
    // Guarded on `streamError` because only the gate below reads this, and the
    // merge it mirrors is a dedup pass over the delivered prefix: without the
    // guard every successful continuation turn would pay it twice, once here
    // and once in the merge block. The prefix travels as parts, so it is
    // reduced to text the same way the cancellation merge above reduces it.
    //
    // 日本語
    // 回答の完了はターン全体で決まり、個々の試行だけでは決まりません。
    // 続行時、先に配信した表示用テキストは
    // transportContinuationPrefix にあり、それを戻す結合は後続で
    // streamError が null になってから行います。試行自身の contentText だけで判定すると、
    // 本文を追加せずに続行を閉じる試行を拒否してしまいます。
    // 思考の要素と STOP だけが来る場合が該当します。
    // 再送には配信済みテキストが空であることが必要で、
    // 続行はこの終了理由で止まり、HTTP ステータスのないフレームは
    // レート制限、上限超過、不正ストリームのどの分岐にも合いません。
    // その結果、呼び出し元が見ていた本文が履歴にも JSONL にも残りませんでした。
    //
    // それでも、試行自身が何かを配信している必要はあります。
    // 一切配信していない試行は続行経路に任せ、配信済みのテキストから再開します。
    // ここで受理すると空応答の検証に進み、
    // そこから最初のリクエストを再送するので、
    // 呼び出し元がすでに見た本文を失います。
    // 続行前のテキストがなければ判定は contentText だけになり、
    // 続行以外のケースはすべて従来どおりに判定します。
    //
    // この値を読むのは以下の判定だけなので、streamError がある場合にだけ計算します。
    // 対応する結合処理は配信済みのテキストとの重複を調べます。
    // この条件がなければ、成功した続行のたびにここで一度、
    // 結合ブロックでもう一度同じ調査が必要になります。
    // 配信済みの内容は要素として受け取るので、上のキャンセル時の結合と同じ方法でテキストに変換します。
    const completedText =
      streamError !== null && transportContinuationPrefix
        ? mergeDeliveredPrefix(
            getPlainTextFromParts(transportContinuationPrefix),
            contentText,
          )
        : contentText;
    // `hasAnyContent` is shared with the stream-validation block below, hoisted
    // rather than duplicated so the two reads cannot drift.
    // `lacksVisibleToolResultProgress` is attempt-local: it measures what this
    // attempt delivered, not what the turn accumulated. The acceptance gate
    // reads it directly — a continuation attempt that closed with only a
    // thought part after a tool result has no visible progress of its own, so
    // the gate declines and the continuation arm owns the shape. The validation
    // block below reads the same binding for the same reason.
    //
    // 日本語
    // hasAnyContent は後続のストリーム検証でも参照します。
    // 同じ判定を二か所に書かず、ここで先に決めることで食い違いを防ぎます。
    // lacksVisibleToolResultProgress は試行ごとの判定です。
    // ターン全体の蓄積ではなく、今回の試行で配信した内容を見ます。
    // 受理判定ではこの値を直接読みます。ツール結果の後の続行が
    // 思考だけで閉じた場合、この試行自身に表示可能な進展はないため、
    // 受理せずに続行経路で処理します。後続の検証も
    // 同じ理由でこの値を参照します。
    const hasAnyContent = contentText || thoughtText;
    const lacksVisibleToolResultProgress =
      isToolResultContinuation &&
      (!contentText || contentText === GEMINI_EMPTY_CONTENT_PLACEHOLDER);

    // A failure that lands after the model already closed its answer —
    // typically a gateway error frame pushed into an already-200 stream
    // while the SDK was absorbing trailing usage metadata — must not fail
    // the turn: the answer is complete, and the trailing error concerns
    // only a tail the turn no longer needs. Accept the delivered content so
    // it persists through the success path below; propagating instead
    // strands a complete answer out of history and the JSONL record, and
    // the retry arms have nothing to resume (continuing would fabricate a
    // tail past the finish). Tool-call turns keep the error-path partial
    // persistence below, which the scheduler's repair flow depends on.
    //
    // 日本語
    // モデルがすでに回答を閉じた後に失敗が起きることがあります。
    // 典型例は、HTTP 200 のストリームで SDK が使用量メタデータを取り込んでいるときに、
    // ゲートウェイのエラーフレームが届く場合です。
    // すでに回答は完了し、エラーが関係するのはターンに不要な末尾だけなので、
    // ターンを失敗扱いにせず、配信済みの内容を受理します。
    // そうすれば後続の成功経路で永続化できます。エラーを返すと、
    // 完成した回答が履歴にも JSONL の記録にも残らず、
    // 再試行する箇所もありません。続行すれば完了後にないはずの
    // 末尾を作ってしまいます。ツールを呼ぶターンでは
    // スケジューラーの補修に必要な、後続の失敗時の途中出力の永続化を維持します。
    if (
      streamError !== null &&
      !hasToolCall &&
      closedFinishReason !== undefined &&
      completedText &&
      hasAnyContent &&
      !lacksVisibleToolResultProgress
    ) {
      // Two failure classes can be swallowed here: a curated socket-level cut,
      // and a status-less upstream frame the provider traced with its own
      // request id. Both are transport or gateway artefacts that say nothing
      // about the answer, which is why a closed answer can survive them. The
      // server-error class the replay gate also admits (#11634) is deliberately
      // not one of them: that status is the server's own verdict on the
      // response, and the arm owning it answers with a retry rather than by
      // accepting the turn. Anything else reached this point precisely because
      // no recovery arm owns it, so nulling it would certify an outcome the
      // turn did not have: a user cancel would be converted into a completion,
      // a throttling StreamContentError would never reach the rate-limit
      // retry, and the pipeline's own InvalidStreamError would bypass the
      // invalid-stream retry budget.
      //
      // Classified with the send loop's own context. A throttle that only the
      // configured `retryErrorCodes` recognise carries a request id and no
      // status, so without that context it reads as a status-less upstream
      // frame — the one class this gate accepts.
      //
      // 日本語
      // ここでエラーを処理して完了とみなせるのは、対象のソケット切断と、
      // HTTP ステータスはないがプロバイダー自身のリクエスト ID が付いた
      // 上流フレームの二種類です。どちらも通信経路やゲートウェイで生じ、
      // 回答そのものを否定しないため、完了した回答を保持できます。
      // 再送対象のサーバーエラー（#11634）は意図的にここでは扱いません。
      // そのステータスは応答に対するサーバー自身の判定なので、
      // 担当する分岐ではターンを受理せず再試行します。
      // ほかの種類がここまで届いたのは、それを扱う復旧経路がないためです。
      // エラーを null にすると実際の結果と異なる完了扱いになります。
      // ユーザーによるキャンセルが完了になり、
      // スロットリングを示す StreamContentError が
      // レート制限の再試行に届かず、パイプラインの InvalidStreamError が
      // 不正ストリームの再試行回数を使わずに処理されてしまいます。
      //
      // 送信ループと同じ条件で分類します。
      // 設定済みの retryErrorCodes でしか分からないスロットリングには
      // リクエスト ID があり HTTP ステータスがないので、その設定を参照しなければ
      // ここで受理する種類の上流フレームと見分けられません。
      const trailingErrorClassification = classifyRetryError(
        getToolArgumentStallRetryError(streamError) ?? streamError,
        retryClassificationContext,
      );
      if (
        isRetryableStreamTransportError(trailingErrorClassification) ||
        isRetryableStatuslessUpstreamError(trailingErrorClassification)
      ) {
        debugLogger.warn(
          'Accepting completed answer despite trailing stream failure.',
          {
            finishReason: closedFinishReason,
            error:
              streamError instanceof Error
                ? streamError.message
                : String(streamError),
          },
        );
        streamError = null;
      }
    }

    // Deferred until after the throw sites below so a protocol-tag leak
    // or stream-validation failure cannot dispatch a recovered call that
    // the retry path would then execute a second time.
    //
    // 日本語
    // 後続の例外を投げる処理より後まで、復旧した呼び出しの実行を待ちます。
    // プロトコルタグの漏れやストリーム検証の失敗で再試行したときに、
    // 同じ呼び出しを二重に実行しないようにするためです。
    let recoveredChunk: GenerateContentResponse | null = null;

    // XML tool call fallback: some models (e.g. qwen3.8-max-preview in very
    // long contexts) occasionally emit tool calls as raw XML in the content
    // field instead of using the structured tool_calls array. Detect and
    // recover these so the agent loop is not broken. See #8003.
    //
    // 日本語
    // XML 形式のツール呼び出しに対する代替処理です。たとえば非常に長いコンテキストで
    // qwen3.8-max-preview は、構造化された tool_calls 配列ではなく
    // content フィールドにツール呼び出しを生の XML で出力することがあります。
    // エージェントループを維持できるよう検出して復旧します。#8003 を参照してください。
    if (
      streamError === null &&
      !hasToolCall &&
      hasFinishReason &&
      contentText &&
      containsXmlToolCalls(contentText)
    ) {
      const recovery = tryRecoverXmlToolCalls(contentText);
      if (recovery.recovered) {
        hasToolCall = true;
        // recovery.remainingText is derived from the join of ALL
        // non-thought text parts (contentText excludes thought parts), so
        // only those are consumed here. Remove them, reinsert remainingText
        // at the first text position so non-text parts (inlineData/fileData)
        // keep their original relative order, and append functionCallParts
        // at the end. Must use isVisibleTextPart (the same predicate as
        // contentText above) rather than a bare `.text !== undefined` check
        // or the stricter isValidNonThoughtTextPart -- see isVisibleTextPart's
        // doc for why both alternatives are wrong here: a bare text check
        // would delete a reasoning episode's text and thoughtSignature
        // whenever XML recovery fires on the same turn (flushThoughtEpisode
        // always sets `episodePart.text`, even '' for a signature-only
        // episode), while isValidNonThoughtTextPart would leave a
        // thoughtSignature-bearing non-thought part's raw XML behind.
        // Capture trailing-ness BEFORE the removal loop below: that loop
        // splices out every visible (non-thought) text part, which would
        // otherwise manufacture a trailing dangling episode out of one that
        // was never trailing in the actual stream. A COMPLETE, untruncated
        // turn from a non-signing provider that emitted XML tool-calls (e.g.
        // `[thought(unsigned), text-with-XML]`, finish reason present, no
        // truncation) has no wedge risk -- non-signing providers never
        // validate signatures -- so dropping its reasoning here has no
        // protective benefit and is a pure, avoidable loss from history, the
        // JSONL record, and `--resume` replay.
        //
        // 日本語
        // recovery.remainingText は思考以外のテキスト要素を全て連結した
        // contentText から作るため、ここでもそれらの要素だけを置き換えます。
        // 対象の要素を取り除き、最初のテキスト位置に remainingText を戻すことで、
        // inlineData や fileData などテキスト以外の要素の相対順を保持します。
        // 最後に functionCallParts を追加します。
        // 対象の判定には、上の contentText と同じ isVisibleTextPart を使います。
        // .text が undefined かを見るだけでも、より厳しい isValidNonThoughtTextPart でも不適切です。
        // 詳細は isVisibleTextPart の説明を参照してください。
        // テキストの有無だけを調べると、同じターンで XML 復旧したときに
        // 思考のテキストと thoughtSignature まで削除します。
        // flushThoughtEpisode は署名だけの思考でも、
        // episodePart.text に空文字列を設定するためです。
        // isValidNonThoughtTextPart の方は、thoughtSignature を持つが思考ではない
        // 要素の生の XML を取り残します。
        // 末尾にあるかどうかは、後続の削除ループの前に記録します。
        // ループは思考以外の表示可能なテキスト要素を全て削除するので、
        // 後から判定すると、実際のストリームでは末尾になかった思考が
        // 中断した末尾の思考に見えてしまいます。
        // 署名を使わないプロバイダーの完全な応答が XML のツール呼び出しを含む場合、
        // たとえば署名なしの思考と XML 付きテキストが並び、終了理由もあって途中で切れていないなら、
        // 処理が行き詰まるおそれはありません。その種のプロバイダーは
        // 署名を検証しないため、ここで思考を除いても保護にはなりません。
        // 履歴、JSONL の記録、
        // --resume による再現から避けられる情報の欠落が生じるだけです。
        const lastPartBeforeRemoval =
          consolidatedHistoryParts[consolidatedHistoryParts.length - 1];
        const hadTrailingDanglingThought = Boolean(
          lastPartBeforeRemoval?.thought &&
            lastPartBeforeRemoval.text &&
            !lastPartBeforeRemoval.thoughtSignature,
        );
        const textIndices: number[] = [];
        for (let i = 0; i < consolidatedHistoryParts.length; i++) {
          if (isVisibleTextPart(consolidatedHistoryParts[i]!))
            textIndices.push(i);
        }
        for (let j = textIndices.length - 1; j >= 0; j--) {
          consolidatedHistoryParts.splice(textIndices[j]!, 1);
        }
        const insertAt = Math.min(
          textIndices[0] ?? 0,
          consolidatedHistoryParts.length,
        );
        // Third call site for the dangling-episode drop, and the only one
        // that can catch this path. The per-stream call above already ran
        // with `hasToolCall === false` (XML recovery's own gate requires
        // it), so it early-returned; appending functionCallParts below is
        // what turns this into an active tool-use turn.
        //
        // Placement is load-bearing on BOTH sides. It must run after the
        // consumed text parts are spliced out and BEFORE `remainingText` is
        // re-inserted or the calls are appended -- this is the only window
        // in which a dangling episode is guaranteed to be the last element.
        // Re-inserting first would put the recovered text behind an episode
        // that preceded the consumed XML, so the trailing-only check would
        // see a text part last and no-op, persisting
        // `[thought(unsigned), text, functionCall]` and wedging the turn.
        //
        // Gated on `hadTrailingDanglingThought` (captured above, before the
        // removal loop) rather than unconditionally: the removal loop always
        // leaves a thought part last once every non-thought text part is
        // gone, but that "trailing" position may be an artifact of the
        // removal, not a genuine stream truncation. Only a thought episode
        // that was ALREADY last -- i.e. a real dangling truncation -- is
        // eligible for the drop.
        //
        // 日本語
        // ここは中断した思考を取り除く三つ目の呼び出し箇所で、
        // この経路を処理できる唯一の箇所です。上のストリーム単位の呼び出しは
        // XML 復旧の条件である hasToolCall === false の状態で実行済みなので、
        // 何もせず戻りました。後続で functionCallParts を追加して初めて、
        // ツール呼び出しを含むターンになります。
        //
        // 前後の処理との順序が必要です。
        // 使用済みのテキスト要素を削除した後、remainingText の再挿入や
        // 呼び出しの追加より前に実行します。
        // 中断した思考が最後の要素だと保証できるのはこの時点だけです。
        // 先にテキストを戻すと、処理対象の XML より前にあった思考の後ろに
        // 復旧したテキストが入り、末尾だけを調べる処理ではテキストが最後に見えます。
        // その場合は何も取り除かず、署名なしの思考、テキスト、
        // functionCall の順で永続化してターンが進めなくなります。
        //
        // 削除ループの前に取得した hadTrailingDanglingThought を条件にします。
        // ループが思考以外のテキスト要素を全て取り除くと、
        // 常に思考の要素が最後に残りますが、
        // その末尾は削除の結果である可能性があります。
        // ストリームが本当に途中で切れ、削除前から
        // 末尾にあった思考だけが
        // 除去の対象です。
        if (hadTrailingDanglingThought) {
          dropDanglingUnsignedTrailingThought(consolidatedHistoryParts, true);
        }
        if (recovery.remainingText) {
          consolidatedHistoryParts.splice(
            Math.min(insertAt, consolidatedHistoryParts.length),
            0,
            { text: recovery.remainingText },
          );
        }
        consolidatedHistoryParts.push(...recovery.functionCallParts);
        // Recompute contentText so the post-recovery validation below
        // (and the recovery debug log) reflects the rewritten parts; the
        // JSONL recording reads consolidatedHistoryParts directly.
        //
        // 日本語
        // contentText を計算し直し、後続の復旧後の検証と
        // 復旧時のデバッグログに書き換えた要素を反映します。
        // JSONL の記録は consolidatedHistoryParts を直接読みます。
        contentText = consolidatedHistoryParts
          .filter(isVisibleTextPart)
          .map((part) => part.text)
          .join('')
          .trim();
        // Build a synthetic chunk so the agent loop (turn.ts) actually
        // executes the recovered tool calls; yielded after the throw sites.
        //
        // 日本語
        // チャンクを補い、エージェントループ（turn.ts）が
        // 復旧したツール呼び出しを実行できるようにします。例外を投げる箇所を過ぎてから送ります。
        const syntheticChunk = {
          candidates: [
            {
              content: { role: 'model', parts: recovery.functionCallParts },
            },
          ],
        } as GenerateContentResponse;
        syncFunctionCallsField(syntheticChunk, recovery.functionCallParts);
        recoveredChunk = syntheticChunk;
        debugLogger.warn(
          `XML tool call fallback: recovered ${recovery.functionCallParts.length} tool call(s) [${recovery.functionCallParts.map((p) => p.functionCall?.name).join(', ')}] from plain text content (contentLength=${contentText.length})`,
        );
      } else {
        debugLogger.warn(
          `XML tool call fallback: detected XML tool calls but recovery was rejected (prose ratio too high or no parameterized blocks), contentLength=${contentText.length}`,
        );
      }
    }

    if (streamError === null && protocolTagDetector.leaked && !hasToolCall) {
      throw new InvalidStreamError(
        'Model response started with leaked protocol tags.',
        'PROTOCOL_TAG_LEAK',
      );
    }

    // Stream validation logic: A stream is considered successful if:
    // 1. There's a tool call (tool calls can end without explicit finish reasons), OR
    // 2. There's a finish reason AND we have non-empty response text or thought text
    //
    // Thought-only responses remain valid for ordinary user turns. After a
    // tool result, they do not advance the agent without text or another
    // tool call, so they retry (#7039) — and once that retry budget is
    // exhausted the quiet completion is accepted rather than failing the
    // run (#9026): some model families legitimately end turns silently
    // after a tool result. Both bindings this reads are computed above the
    // trailing-failure acceptance gate, which shares them (see the comment
    // there for why sharing them is the point).
    //
    // 日本語
    // ストリームは、次のどちらかの条件を満たすと成功として扱います。
    // 1. ツール呼び出しがある。ツール呼び出しは明示的な終了理由なしでも終われます。
    // 2. 終了理由があり、応答または思考のテキストが空でない。
    //
    // 通常のユーザーターンでは思考のみの応答も有効です。
    // ツール結果の後は、テキストや次のツール呼び出しがないとエージェントが進まないため、
    // 再試行します（#7039）。ただし再試行の枠を使い切った後は、
    // 実行を失敗にせず、出力が増えないままの完了を受理します（#9026）。
    // 一部のモデル系列は、ツール結果の後に追加出力なしで正常にターンを終えるためです。
    // ここで参照する二つの値は、上のストリーム末尾の失敗を受理する判定より前に
    // 計算して共有しています。
    // 同じ判定を使う理由は、そちらのコメントを参照してください。
    let acceptedQuietToolResultCompletion = false;
    if (
      streamError === null &&
      !hasToolCall &&
      (!hasFinishReason || !hasAnyContent || lacksVisibleToolResultProgress)
    ) {
      if (!hasFinishReason) {
        throw new InvalidStreamError(
          'Model stream ended without a finish reason.',
          'NO_FINISH_REASON',
        );
      }
      if (lacksVisibleToolResultProgress) {
        const truncatedAtMaxTokens =
          deferredFinishReason === FinishReason.MAX_TOKENS;
        // Only STOP is a complete, non-truncated, non-blocked quiet turn end.
        // Unknown converter fall-through values such as
        // FINISH_REASON_UNSPECIFIED must fail closed instead of being accepted
        // as an empty model turn.
        //
        // 日本語
        // 出力が増えない場合でも、打ち切りやブロックではなく完了を表すのは STOP だけです。
        // FINISH_REASON_UNSPECIFIED のような変換処理が扱わない値は、
        // 空のモデルターンとして受理せず、
        // 安全側に倒して失敗にします。
        const unsupportedQuietFinishReason =
          deferredFinishReason !== FinishReason.STOP;
        if (
          truncatedAtMaxTokens ||
          unsupportedQuietFinishReason ||
          !acceptQuietToolResultCompletion
        ) {
          throw new InvalidStreamError(
            'Model stream ended after a tool result without visible progress.',
            truncatedAtMaxTokens
              ? 'NO_TOOL_RESULT_PROGRESS_MAX_TOKENS'
              : 'NO_TOOL_RESULT_PROGRESS',
          );
        }
        // Retry budget exhausted and the model still ends the turn quietly
        // with a valid finish reason (#9026). Accept it as completion.
        // When the attempt produced nothing at all, the canonical
        // placeholder is appended to `acceptedTurnParts` below — the
        // single source for both the JSONL record and the history push,
        // keeping user/model alternation well-formed for the next request
        // while transcript and history agree.
        //
        // 日本語
        // 再試行を使い切っても、モデルが有効な終了理由とともに
        // 追加出力なしでターンを閉じる場合は、完了として受理します（#9026）。
        // 試行が何も出力しなかった場合は、共通の仮の要素を
        // 後続の acceptedTurnParts に追加します。
        // JSONL の記録と履歴への追加の両方がこの値を使うので、
        // 次回のリクエストではユーザーとモデルの交互の並びが正しく保たれ、
        // 記録と履歴も一致します。
        acceptedQuietToolResultCompletion = true;
        debugLogger.warn(
          'Accepting quiet post-tool-result completion after retry budget ' +
            'exhaustion (#9026)',
        );
      } else {
        throw new InvalidStreamError(
          'Model stream ended with empty response text.',
          'NO_RESPONSE_TEXT',
        );
      }
    }

    // Record assistant turn with raw Content and metadata. Gate matches
    // the in-memory `this.history.push` decision below so chat-recording
    // JSONL never carries a partial turn we deliberately dropped from
    // history: on `--resume` the transcript-load path would otherwise
    // re-inject a model turn the in-session run intentionally discarded
    // (text-only mid-stream errors, where the Retry re-issues the user
    // prompt — a stale partial-text record would bias the resumed
    // conversation or surface as duplicate output).
    //
    // 日本語
    // 生の Content とメタデータでアシスタントターンを記録します。
    // 後続のメモリ上の this.history.push と判定をそろえ、
    // 履歴から意図的に除いた途中出力を JSONL にだけ残さないようにします。
    // そうしないと、--resume で記録を読み込んだ際に、
    // 今回のセッションで破棄したモデルターンが戻ります。
    // テキストだけを返した後のストリームエラーでは、再試行がユーザーの入力を送り直すため、
    // 古い途中テキストがあると再開後の会話に影響し、
    // 重複した出力としても現れ得ます。
    const willPersistToHistory =
      streamError === null ||
      (hasToolCall && consolidatedHistoryParts.length > 0);
    // Transport-continuation merge (issue #8094). `allModelParts` is
    // per-attempt, so a continuation's parts carry the resumed remainder only.
    // Fold the already-delivered prefix back in HERE — into the parts
    // themselves, before either durable write — so the JSONL record below and
    // the `this.history.push` further down are derived from the same data and
    // cannot disagree. Otherwise `--resume` rehydrates a turn that starts
    // mid-sentence while the live session shows a coherent answer.
    //
    // Merging in one place is load-bearing, not tidiness:
    //   - Computing the record's text and history's text from separate
    //     expressions lets them drift. They already would: `contentText` is
    //     trimmed (see its definition above) while the pushed parts are raw,
    //     so deduping the record against the trimmed text fuses words when the
    //     remainder opens with whitespace ("The result is" + " 42." →
    //     "The result is42.").
    //   - Writing them at different times opens a window. The record is
    //     appended below, the history push happens after it, and a
    //     `deferredFinishReason` chunk is yielded after that — a suspension
    //     point. A consumer abandoning iteration there (an abort inside
    //     `Turn.run`) would strand a merged record against a remainder-only
    //     history, and the JSONL is append-only so nothing reconciles it.
    //
    // Placed after the stream-validation throws above so an empty continuation
    // still fails validation on its own merits rather than being masked by the
    // prefix.
    //
    // Success only. On `streamError !== null` the parts must keep matching the
    // remainder-only partial that survives in history (the
    // `pendingPartialAssistantRecord` path below) — the prefix belongs to an
    // attempt that did not survive, and a fresh-restart retry discards it via
    // `resetTransportContinuation`.
    //
    // 日本語
    // 接続切断からの続行で応答を結合します（#8094）。
    // allModelParts は試行ごとの値なので、続行時は再開地点以降しか持ちません。
    // すでに配信した先頭部分は、この時点で要素そのものに戻します。
    // 永続化の前に結合するため、後続の JSONL 記録と
    // this.history.push は同じデータを基にし、
    // 両者の内容が食い違いません。別々に処理すると、現行のセッションで通しの回答が見えていても、
    // --resume で文章の途中からしか復元できなくなります。
    //
    // 一か所での結合は、記録と履歴の内容をそろえるために必要です。
    // 記録用のテキストと履歴用のテキストを別々の式で計算すると、
    // 内容が食い違う可能性があります。現状でも contentText は
    // 前後の空白を除去し、履歴に追加する要素は元のままです。
    // 空白を除去したテキストを基に重複を取り除くと、続行分が空白で始まる場合に
    // 単語がつながります。たとえば "The result is" と " 42." が
    // "The result is42." になります。
    // 書き込む時点にも差があります。後続で記録を追記し、
    // その後で履歴に追加してから
    // deferredFinishReason のチャンクを yield するため、そこで実行が一時停止します。
    // たとえば Turn.run 内の中止によりその地点で受信側が反復をやめると、
    // 結合済みの記録に対して履歴には続行分しか残らない状態になり得ます。
    // JSONL は追記専用なので、後から両者を突き合わせて直す処理はありません。
    //
    // 上のストリーム検証で例外を投げる処理より後に配置します。空の続行は
    // 配信済みのテキストで空でないように見えてしまう前に、
    // 続行自体の出力を検証して失敗にします。
    //
    // 結合するのは成功時だけです。streamError が null でなければ、
    // 要素は続行分だけで履歴に残る途中出力と一致する必要があります。
    // 後続の pendingPartialAssistantRecord が扱う状態です。
    // 結合前の配信済みテキストは履歴に残らなかった試行のもので、最初からやり直す再試行が resetTransportContinuation で破棄します。
    if (streamError === null && transportContinuationPrefix) {
      const mergedParts = mergeDeliveredParts(
        transportContinuationPrefix,
        consolidatedHistoryParts,
      );
      consolidatedHistoryParts.splice(
        0,
        consolidatedHistoryParts.length,
        ...mergedParts,
      );
      contentText = consolidatedHistoryParts
        .filter(isVisibleTextPart)
        .map((part) => part.text)
        .join('')
        .trim();
    }
    // The exact parts the accepted turn will carry into `this.history.push`
    // below — computed once, before the JSONL record, so an accepted quiet
    // completion records exactly what history keeps (including non-text
    // parts like inlineData, which have no slot in the text/toolCall
    // assembly and would otherwise desync transcript from history on
    // `--resume`).
    //
    // 日本語
    // 受理したターンを後続の this.history.push に渡すときの要素です。
    // JSONL への記録前に一度だけ計算し、追加出力のない完了を受理するときも
    // 履歴に残す内容をそのまま記録します。
    // inlineData のようなテキスト以外の要素はテキストとツール呼び出しの
    // 組み立て先を持たず、ここでそろえなければ --resume 時の記録と履歴が不一致になります。
    const acceptedTurnParts: Part[] = [...consolidatedHistoryParts];
    if (acceptedQuietToolResultCompletion && acceptedTurnParts.length === 0) {
      acceptedTurnParts.push({ text: GEMINI_EMPTY_CONTENT_PLACEHOLDER });
    }
    if (
      willPersistToHistory &&
      (acceptedTurnParts.length > 0 || usageMetadata)
    ) {
      const contextWindowSize =
        this.config.getContentGeneratorConfig()?.contextWindowSize;
      const recordArgs = {
        model,
        message: acceptedTurnParts.map((part) =>
          // Non-null: redactStructuredOutputArgsForRecording only returns
          // null for parts with no functionCall, which this ternary
          // already excludes.
          //
          // 日本語
          // 値は null になりません。redactStructuredOutputArgsForRecording が
          // null を返すのは functionCall を持たない要素だけで、
          // この条件演算子がすでに除いています。
          part.functionCall
            ? redactStructuredOutputArgsForRecording(part)!
            : part,
        ),
        tokens: coercedUsage
          ? { ...usageMetadata, ...coercedUsage }
          : usageMetadata,
        contextWindowSize,
        ...(goalContext ? { goalContext: { ...goalContext } } : {}),
      };
      if (streamError !== null) {
        // Stream-error + tool-use partial: defer the JSONL append until
        // the outer retry loop decides whether to roll back this attempt.
        // If the same send retries successfully, popPendingPartialAssistantTurn clears
        // this stash and the failed attempt never lands on disk; if the
        // retry path doesn't apply (unretryable break), the stash is
        // flushed at the rethrow site so JSONL stays aligned with the
        // partial that survives in-memory. Without this, retry-success
        // leaves a failed `model[functionCall]` durable in JSONL and
        // `--resume` rehydrates a turn the live session correctly
        // discarded.
        //
        // 日本語
        // ストリームが失敗し、ツール呼び出しを含む途中出力がある場合は、
        // 外側の再試行ループがロールバックの有無を決めるまで JSONL への追記を待ちます。
        // 同じ送信を再試行して成功した場合は、popPendingPartialAssistantTurn が
        // 保留記録を削除するため、失敗した試行はディスクに残りません。
        // 再試行できずに抜ける場合は、エラーを投げ直す箇所で記録を書き出し、
        // JSONL とメモリ上に残る途中出力をそろえます。
        // この仕組みがなければ、再試行に成功しても
        // 失敗した model[functionCall] が JSONL に残り、
        // --resume で、現行セッションでは正しく破棄したターンが
        // 復元されてしまいます。
        this.pendingPartialAssistantRecord = recordArgs;
      } else {
        this.chatRecordingService?.recordAssistantTurn(recordArgs);
      }
    }

    // Mid-stream failure recovery (Race C in the canonical note above
    // `ORPHAN_TOOL_USE_REPAIR_REASON`): if the upstream stream threw
    // AFTER a `functionCall` chunk was already yielded — typical on
    // weak networks: SSE cut between a tool_use `content_block_stop`
    // and the terminal `message_stop` — we persist the partial
    // assistant turn so the React scheduler's incoming
    // `user[functionResponse]` has a matching `model[tool_use]` to
    // pair with.
    //
    // Plain-text partial turns (no functionCall yielded) are
    // deliberately NOT persisted — the Retry path pops the trailing
    // user prompt and re-issues it; a stale partial-text model turn
    // between them would either bias the retry or surface as a
    // duplicate.
    //
    // 日本語
    // ストリーム途中の失敗からの復旧です。ORPHAN_TOOL_USE_REPAIR_REASON の
    // 前にある説明では競合 C に当たります。すでに functionCall の
    // チャンクを配信した後に上流のストリームが例外を投げた場合が対象です。
    // 不安定なネットワークでは tool_use の content_block_stop と
    // 最後の message_stop の間で SSE が途切れることがあります。
    // 途中までのアシスタントターンを永続化し、React のスケジューラーから
    // 届く user[functionResponse] に、対応する
    // model[tool_use] が残るようにします。
    //
    // functionCall を配信していないプレーンテキストだけの途中ターンは
    // 永続化しません。再試行経路が末尾のユーザー入力を取り除いて
    // 送り直すので、その間に古い途中応答が残ると、
    // 再試行の結果に影響したり、出力が
    // 重複して見えたりします。
    if (streamError !== null) {
      // Reuse the `willPersistToHistory` gate from the recordAssistantTurn
      // block above instead of re-deriving it. When `streamError !== null`,
      // `willPersistToHistory` reduces to exactly the original expression
      // `hasToolCall && consolidatedHistoryParts.length > 0`; sharing the
      // single binding eliminates drift risk if one gate is tightened
      // without the other and the JSONL recording silently desyncs from
      // in-memory history.
      //
      // 日本語
      // 上の recordAssistantTurn が参照する willPersistToHistory を再利用します。
      // streamError が null でなければ、
      // willPersistToHistory は従来と同じ
      // hasToolCall && consolidatedHistoryParts.length > 0 になります。
      // 同じ値を共有することで、片方だけの条件が変わり、
      // JSONL の記録とメモリ上の履歴が
      // 知らないうちにずれるのを防ぎます。
      if (willPersistToHistory) {
        this.history.push({
          role: 'model',
          parts: consolidatedHistoryParts,
        });
        // Track the pushed turn so the outer sendMessageStream retry loop
        // can roll it back if it decides to retry the same send. Without
        // this, a successful retry would leave the failed attempt's
        // partial `model[functionCall]` as a stale leading model turn in
        // front of the retry's real response.
        //
        // 日本語
        // 履歴に追加したターンを追跡し、外側の sendMessageStream のループが
        // 同じ送信を再試行すると決めた場合に取り消せるようにします。
        // これがなければ、再試行に成功しても、
        // 失敗した試行の途中の model[functionCall] が、
        // 再試行の実際の応答の前に古いモデルターンとして残ります。
        this.pendingPartialAssistantTurnIndex = this.history.length - 1;
        // Trace the push event so the lifecycle is observable end-to-end:
        // dedup in `useLlmStream.handleCompletedTools` already logs
        // `[REPAIR] Dropping ...`, and `repairOrphanedToolUseTurnsInHistory`
        // logs `[REPAIR] Synthesized ...`. Without a corresponding
        // `[PARTIAL_PUSH]` line here, an investigator looking at a
        // stale-partial wedge sees the downstream symptom but has no
        // anchor for when/why the partial originated.
        //
        // 日本語
        // 履歴への追加から後続の処理まで追跡できるようログを残します。
        // useLlmStream.handleCompletedTools の重複除去は
        // [REPAIR] Dropping ... を記録し、repairOrphanedToolUseTurnsInHistory は
        // [REPAIR] Synthesized ... を記録しています。
        // ここに対応する [PARTIAL_PUSH] の行がなければ、
        // 古い途中出力によって処理が止まった原因を調べるときに、後続の症状しか見えず、
        // いつ、なぜ途中出力が生じたかを確認できません。
        debugLogger.warn(
          '[PARTIAL_PUSH] Persisting partial assistant turn for ' +
            'mid-stream error recovery (will be rolled back if retry ' +
            'succeeds, kept if break is unretryable). ' +
            `pendingIndex=${this.pendingPartialAssistantTurnIndex} ` +
            `callIds=${consolidatedHistoryParts
              .map((p) => p.functionCall?.id)
              .filter((id): id is string => Boolean(id))
              .join(',')} ` +
            `error=${
              streamError instanceof Error
                ? streamError.message
                : String(streamError)
            }`,
        );
      }
      throw streamError;
    }

    // 只对仍可见且尚未被提供方 usage 覆盖的上下文快照计费。
    if (this.lastPromptTokenCount > 0) {
      const catalogVisible = !!this.config.getAutoMemoryContext?.();
      const snapshots = this.history.flatMap((entry) =>
        (entry.parts ?? []).filter(
          (part) =>
            this.unaccountedContextSnapshots.has(part) &&
            (catalogVisible ||
              part.partMetadata?.[PERMISSION_CONTEXT_METADATA]),
        ),
      );
      if (snapshots.length > 0) {
        this.lastPromptTokenCount += estimateContentTokens([
          { role: 'user', parts: snapshots },
        ]);
        this.telemetryService?.setLastPromptTokenCount(
          this.lastPromptTokenCount,
        );
      }
    }
    this.unaccountedContextSnapshots = new WeakSet<Part>();
    this.history.push({
      role: 'model',
      parts: acceptedTurnParts,
    });
    this.toolBudgetUsageAnchor =
      fixedInputVersion === this.toolBudgetFixedInputVersion &&
      usageMetadata &&
      typeof usageMetadata.promptTokenCount === 'number' &&
      Number.isFinite(usageMetadata.promptTokenCount) &&
      usageMetadata.promptTokenCount > 0
        ? {
            routeKey,
            tokens:
              usageMetadata.promptTokenCount +
              getUsageOutputTokenCountForPromptEstimate(usageMetadata),
            history: this.history.slice(),
          }
        : undefined;
    // Persist before these synthetic yields: the consumer may cancel and
    // close the generator immediately after receiving a tool call.
    //
    // 日本語
    // 補ったチャンクを送る前に永続化します。ツール呼び出しが届いた直後に
    // 受信側がキャンセルしてジェネレーターを閉じる可能性があるためです。
    if (pendingProtocolChunk) yield pendingProtocolChunk;
    if (recoveredChunk) yield recoveredChunk;
    abortSignal?.throwIfAborted();
    if (deferredFinishReason) {
      yield {
        candidates: [
          {
            finishReason: deferredFinishReason,
            ...(deferredFinishMessage
              ? { finishMessage: deferredFinishMessage }
              : {}),
          },
        ],
        usageMetadata,
      } as GenerateContentResponse;
    }
  }

  /**
   * Merge `pairCount` trailing (user_recovery, model_continuation) pairs back
   * into the model turn that precedes them. Used after the output-token
   * recovery loop so the internal OUTPUT_RECOVERY_MESSAGE control prompt
   * does not persist in durable history as if the user sent it.
   *
   * Expected tail shape per iteration (walking from the back):
   *   [..., precedingModel, userRecovery, modelContinuation]
   *
   * If any pair doesn't match that shape the method bails defensively
   * rather than corrupting history.
   *
   * 日本語
   * 末尾の復旧用ユーザーターンとモデルの続行ターンの組を pairCount 組分、手前のモデルターンへまとめます。出力トークン上限からの復旧ループの後で使い、内部用の OUTPUT_RECOVERY_MESSAGE がユーザー自身の入力として永続履歴に残るのを防ぎます。
   * 繰り返しごとに、末尾から確認する並びは [..., precedingModel, userRecovery, modelContinuation] です。
   * 一組でも並びが違えば、履歴を壊さないよう処理を打ち切ります。
   */
  private coalesceRecoveryPairs(pairCount: number): void {
    for (let i = 0; i < pairCount; i++) {
      const len = this.history.length;
      if (len < 3) return;

      const modelContinuation = this.history[len - 1]!;
      const userRecovery = this.history[len - 2]!;
      const precedingModel = this.history[len - 3]!;

      if (
        modelContinuation.role !== 'model' ||
        userRecovery.role !== 'user' ||
        precedingModel.role !== 'model'
      ) {
        return;
      }

      // The MAX_TOKENS recovery loop only reaches this merge when
      // `precedingModel` had NO functionCall of its own (its own break
      // condition), so the per-stream trailing guard's `hasToolCall` was
      // false and never fired for a dangling unsigned episode there --
      // exactly the precondition under which this merge is about to
      // attach a functionCall from a DIFFERENT attempt. Re-run the same
      // trailing-only check on `precedingModel.parts` BEFORE merging
      // (not after): `appendRecoveryContinuationParts`'s dedup anchor is
      // blind to `thought` parts, so post-merge the dangling episode is
      // no longer trailing and this check would miss it entirely. See
      // dropDanglingUnsignedTrailingThought's doc for why this must stay
      // trailing-only rather than scanning the whole merged array.
      //
      // 日本語
      // MAX_TOKENS からの復旧ループがこの結合に達するのは、
      // precedingModel 自身に functionCall がない場合だけです。
      // そのストリームの末尾を検査したときは hasToolCall が
      // false だったため、末尾の署名なしの思考には検査が適用されませんでした。
      // ここではその状態の応答に、別の試行からの
      // functionCall をつなぎます。その前に、
      // precedingModel.parts の末尾だけを同じ条件で再検査します。
      // appendRecoveryContinuationParts が重複の基準を決めるときは
      // thought の要素を見ないため、結合後は中断した思考が末尾になくなり、
      // 同じ検査では見落とします。結合後の配列全体を調べず
      // 末尾だけを対象とする理由は、
      // dropDanglingUnsignedTrailingThought の説明を参照してください。
      if (precedingModel.parts) {
        dropDanglingUnsignedTrailingThought(
          precedingModel.parts,
          (modelContinuation.parts ?? []).some((p) => p.functionCall),
        );
      }
      precedingModel.parts = appendRecoveryContinuationParts(
        precedingModel.parts,
        modelContinuation.parts,
      );
      // Drop the (userRecovery, modelContinuation) pair.
      //
      // 日本語
      // userRecovery と modelContinuation の組を取り除きます。
      this.history.splice(len - 2, 2);
      if (this.pendingPartialAssistantTurnIndex === len - 1) {
        this.pendingPartialAssistantTurnIndex = len - 3;
      }
    }
  }
}

/** Visible for Testing （テストから参照できるよう公開しています。） */
export function isSchemaDepthError(errorMessage: string): boolean {
  return errorMessage.includes('maximum schema depth exceeded');
}

export function isInvalidArgumentError(errorMessage: string): boolean {
  return errorMessage.includes('Request contains an invalid argument');
}

/** @deprecated Use `LlmChat`; retained until a future major release. （LlmChat を使ってください。今後のメジャーリリースまではこの名前も残します。） */
export { LlmChat as GeminiChat };
