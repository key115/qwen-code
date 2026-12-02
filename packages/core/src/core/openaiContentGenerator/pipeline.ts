/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type OpenAI from 'openai';
import {
  FinishReason,
  type GenerateContentParameters,
  GenerateContentResponse,
} from '@google/genai';
import type {
  ContentGeneratorConfig,
  PromptCacheSharingParameters,
} from '../contentGenerator.js';
import {
  corroborateTruncationFromCompletionTokens,
  OpenAIContentConverter,
} from './converter.js';
import { DashScopeOpenAICompatibleProvider } from './provider/dashscope.js';
import {
  applyOfficialOpenAIPromptCaching,
  isOfficialOpenAIEndpoint,
} from './prefix-caching.js';
import { isDeepSeekHostname } from './provider/deepseek.js';
import { getBuiltinDeepSeekReasoning } from '../deepseek-reasoning.js';
import { getBuiltinKimiK3Reasoning } from '../kimi-reasoning.js';
import { getRequestModel } from '../request-model.js';
import { isOpenRouterHostname } from './provider/openrouter.js';
import { openaiRequestCaptureContext } from './requestCaptureContext.js';
import { StreamingToolCallParser } from './streamingToolCallParser.js';
import { TaggedThinkingParser } from './taggedThinkingParser.js';
import type { PipelineConfig, RequestContext } from './types.js';
import { redactProxyError } from '../../utils/runtimeFetchOptions.js';
import { runtimeDiagnostics } from '../../utils/runtimeDiagnostics.js';
import { createChildAbortController } from '../../utils/abortController.js';
import {
  QWEN4_NON_THINKING_OUTPUT_CAP,
  reconcileMaxTokens,
} from '../tokenLimits.js';
import { markToolCallArgumentsIncomplete } from '../incomplete-tool-call-args.js';
import {
  clampReasoningEffort,
  getGptReasoningCapabilities,
  isReasoningEffortPlaceholder,
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from '../reasoning-effort.js';
import {
  isQwenFamilyWireModel,
  isTieredEffortWireModel,
} from '../modalityDefaults.js';
import {
  resolveStreamIdleTimeoutMs,
  resolveStreamMaxLifetimeMs,
  StreamInactivityTimeoutError,
  StreamLifetimeExceededError,
  withStreamGuards,
} from '../stream-guards.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { getToolCallPreparations } from '../tool-call-preparation.js';
import { markFlushedToolCallPark } from '../stream-transport-retry.js';
import { InvalidStreamError } from '../invalid-stream-error.js';
import { logProtocolTagSanitized } from '../../telemetry/loggers.js';
import { ProtocolTagSanitizedEvent } from '../../telemetry/types.js';
import { getErrorMessage, getErrorStatus } from '../../utils/errors.js';
import { getRateLimitErrorDetails } from '../../utils/rateLimit.js';
import { retryContext } from '../../utils/retryContext.js';
import {
  reportOpenAiChunk,
  reportOpenAiRequest,
  reportOpenAiResponse,
  type GenAiAttemptHandle,
} from '../../telemetry/gen-ai-request.js';
import { getCurrentAgentId } from '../../agents/runtime/agent-context.js';
import { isInForkExecution } from '../../tools/agent/fork-subagent.js';
import { trailingReattachPartCount } from '../../services/image-payload-references.js';
import type { ResolvedReasoning } from '../reasoning-overrides.js';
import { markRequestDispatched } from '../loggingContentGenerator/request-dispatch.js';
import {
  ensureReasoningContentOnAssistantMessage,
  filterIsolatedModelOverrides,
} from './provider/utils.js';
import {
  getEffectiveReasoning,
  hasOpenRouterReasoningEffortOverride,
  resolveReasoningDeclaration,
  resolveReasoningForModel,
} from '../reasoning-overrides.js';

// 【補足】このファイルの役割: OpenAI 互換 Chat Completions API とのやり取りの中核（パイプライン）。
// ContentGenerationPipeline が、Gemini 形式のリクエスト（GenerateContentParameters）を
// OpenAI 形式に変換し（./converter.ts）、プロバイダー（./provider/*）でベンダー別に整形し、
// SDK で送信し、レスポンス（非ストリーミング/ストリーミング）を Gemini 形式に戻す。
// 主な処理: リクエスト構築（buildRequest: サンプリング設定・推論（reasoning）設定・ツール・
// キャッシュ）、ストリームのチャンク処理（思考タグ解析・ツール呼び出し引数の組み立て・
// 打ち切り検知）、ストリームのアイドル/寿命タイムアウト、エラー処理（./errorHandler.ts）、
// テレメトリ報告。
// 呼び出し元: ./openaiContentGenerator.ts の OpenAIContentGenerator（generateContent /
// generateContentStream から execute() / executeStream() を呼ぶ）。

const debugLogger = createDebugLogger('OPENAI_PIPELINE');

/**
 * Attributes Qwen Code attaches to the LLM span for OpenRouter's routing
 * decision. The gateway rotates backends per request, so which backend served
 * one is what explains a speed/cost/quality difference; OpenRouter reports it
 * as `X-Generation-Id` on every response and as a top-level `provider` on
 * every payload. Both are dropped before the normalized response reaches
 * telemetry, so they are captured at the wire in `pipeline.ts`.
 *
 * Vendor-prefixed rather than reusing `gen_ai.provider.name`, which already
 * means the gateway/protocol provider (`gcp.gemini`).
 *
 * 日本語
 * OpenRouter のルーティング判断について、Qwen Code が LLM スパン（テレメトリ）に付ける属性。
 * このゲートウェイはリクエストごとにバックエンドを切り替えるので、どのバックエンドが応答したかが
 * 速度・コスト・品質の差を説明する手がかりになる。OpenRouter はそれをすべてのレスポンスの
 * `X-Generation-Id` ヘッダーと、すべてのペイロードのトップレベル `provider` で報告する。
 * どちらも正規化されたレスポンスがテレメトリに届く前に失われるため、`pipeline.ts` の
 * ワイヤ（通信）段階で取得する。
 *
 * 既に「ゲートウェイ/プロトコルのプロバイダー」（`gcp.gemini`）を意味する
 * `gen_ai.provider.name` を流用せず、ベンダー接頭辞付きの名前にしている。
 */
const OPENROUTER_PROVIDER_ATTRIBUTE = 'openrouter.provider';
const OPENROUTER_GENERATION_ID_ATTRIBUTE = 'openrouter.generation_id';

/**
 * Reads the OpenRouter backend name out of a raw wire payload. Callers gate
 * on `isOpenRouterHostname`, so this only has to be tolerant of the shape.
 *
 * 日本語
 * 生のワイヤペイロードから OpenRouter のバックエンド名を読み取る。呼び出し側が
 * `isOpenRouterHostname` で事前に絞り込むので、ここでは形の揺れに寛容であればよい。
 */
function openRouterPayloadProvider(payload: unknown): string | undefined {
  const provider = (payload as { provider?: unknown } | undefined)?.provider;
  return typeof provider === 'string' && provider.length > 0
    ? provider
    : undefined;
}

function reportOpenRouterResponseAttributes(
  telemetryAttempt: GenAiAttemptHandle | undefined,
  isOpenRouter: boolean,
  fields: { generationId?: string | null; provider?: string },
): void {
  if (!isOpenRouter) return;
  const controller = telemetryAttempt?.controller;
  if (!controller) return;
  if (fields.generationId) {
    controller.recordResponseAttribute(
      telemetryAttempt,
      OPENROUTER_GENERATION_ID_ATTRIBUTE,
      fields.generationId,
    );
  }
  if (fields.provider) {
    controller.recordResponseAttribute(
      telemetryAttempt,
      OPENROUTER_PROVIDER_ATTRIBUTE,
      fields.provider,
    );
  }
}

// 【補足】OpenAI の厳格モード（strict: true）の JSON Schema で許可するキーと、明示的に除外するキー。
// normalizeOpenAIStrictSchema() でスキーマを厳格モード互換に正規化するときに使う。
const OPENAI_STRICT_SCHEMA_KEYS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'description',
  'enum',
]);
const OPENAI_STRICT_UNSUPPORTED_SCHEMA_KEYS = new Set([
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'uniqueItems',
]);

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

// 【補足】推論プロファイル（profile）ごとに、統一設定 `reasoning`（false = 無効、
// { effort } = 有効＋努力度）を各ベンダーのワイヤ形式に変換したフィールド群を返す。
// 例: 'openai-effort' → { reasoning_effort: 'high' }（無効時は 'none'）、
//     'deepseek-openai' → { thinking: { type: 'enabled' }, reasoning_effort }、
//     'qwen-chat-template' → { chat_template_kwargs: { enable_thinking } }。
// reasoning が undefined（未設定）なら何も付けない。
function profileReasoning(
  profile: NonNullable<ResolvedReasoning['profile']>,
  reasoning: ContentGeneratorConfig['reasoning'],
  disableField?: ResolvedReasoning['disableField'],
): Record<string, unknown> {
  if (reasoning === undefined) return {};
  const enabled = reasoning !== false;
  const effort = reasoning && reasoning.effort;
  switch (profile) {
    case 'openai-reasoning':
      return { reasoning: enabled ? reasoning : { enabled: false } };
    case 'openai-effort':
    case 'dashscope-effort':
      return effort || !enabled
        ? { reasoning_effort: enabled ? effort : 'none' }
        : {};
    case 'deepseek-openai':
      return {
        ...(disableField === 'enable_thinking'
          ? { enable_thinking: enabled }
          : { thinking: { type: enabled ? 'enabled' : 'disabled' } }),
        ...(effort ? { reasoning_effort: effort } : {}),
      };
    case 'dashscope-thinking':
      return { enable_thinking: enabled };
    case 'qwen-chat-template':
      return { chat_template_kwargs: { enable_thinking: enabled } };
    default:
      return {};
  }
}

// 【補足】モデルの推論能力（capabilities）に合わせて、リクエスト中の汎用 `reasoning: { effort }` を
// 送信形式へ変換する。
// 1. プロファイル（profile）があれば profileReasoning() でその形式に置き換える（effort 以外の
//    reasoning の兄弟キーは残す。`...rest` を後ろに置くので既存のトップレベルキーが優先される）
// 2. 能力未定義・オン/オフ切替のみ・efforts 未宣言なら何もしない
// 3. 宣言済み efforts に一致する段階を探す（qwen4-max のみ丸めを許す）
// 4. 一致した段階を `reasoning_effort`（フラット形式）へ移し、ネストした reasoning.effort を除く
//    （一致しなければ effort は捨てられ、サーバー既定に任せる）
// 呼び出し元: ContentGenerationPipeline.buildRequest()。
function applyConfiguredReasoningEffort(
  request: OpenAI.Chat.ChatCompletionCreateParams,
  capabilities: ResolvedReasoning | undefined,
): OpenAI.Chat.ChatCompletionCreateParams {
  if (capabilities?.profile) {
    const loose = request as unknown as Record<string, unknown>;
    const { reasoning, ...rest } = loose;
    const { effort: _effort, ...siblings } = asObject(reasoning) ?? {};
    return {
      ...(Object.keys(siblings).length ? { reasoning: siblings } : {}),
      ...profileReasoning(
        capabilities.profile,
        reasoning as ContentGeneratorConfig['reasoning'],
        capabilities.disableField,
      ),
      ...rest,
    } as unknown as OpenAI.Chat.ChatCompletionCreateParams;
  }
  if (
    !capabilities ||
    capabilities.toggleOnly ||
    !Array.isArray(capabilities.efforts)
  ) {
    return request;
  }
  const loose = request as unknown as Record<string, unknown>;
  const reasoning = asObject(loose['reasoning']);
  if (!reasoning || !('effort' in reasoning)) return request;

  const requested = reasoning['effort'];
  let effort = capabilities.efforts.find(
    (candidate) => candidate === requested,
  );
  // qwen4-max's documented contract clamps legacy tiers onto the declared
  // ladder (medium -> high, max -> xhigh) instead of dropping them to the
  // server default. Other profile-less declarations (including other qwen4*
  // routes) keep their shipped drop semantics (the legacy no-re-tier contract).
  // qwen4-max の文書化された仕様では、従来の段階を宣言済みのラダーへ丸める
  // （medium → high、max → xhigh）。サーバー既定値に落とす（捨てる）のではない。
  // プロファイルを持たない他の宣言（他の qwen4* ルートを含む）は、出荷時の「捨てる」挙動
  // （従来の「段階を付け直さない」契約）を維持する。
  if (
    !effort &&
    typeof requested === 'string' &&
    REASONING_EFFORT_TIERS.includes(requested as ReasoningEffort) &&
    String(loose['model'] ?? '')
      .toLowerCase()
      .startsWith('qwen4-max')
  ) {
    effort = clampReasoningEffort(
      requested as ReasoningEffort,
      capabilities.efforts,
    );
  }
  // GPT flattens after raw overrides merge in the provider.
  // GPT 系は、プロバイダー側で生の上書き設定がマージされた後に平坦化する
  // （provider/default.ts の flattenGptReasoningEffort）。そのためここでは何もしない。
  if (effort && getGptReasoningCapabilities(loose['model'] as string))
    return request;
  const { effort: _drop, ...rest } = reasoning;
  const next = { ...loose };
  if (Object.keys(rest).length > 0) next['reasoning'] = rest;
  else delete next['reasoning'];
  if (effort && next['reasoning_effort'] === undefined) {
    next['reasoning_effort'] = effort;
  }
  return next as unknown as OpenAI.Chat.ChatCompletionCreateParams;
}

function normalizeSchemaType(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.toLowerCase();
  return [
    'object',
    'array',
    'string',
    'number',
    'integer',
    'boolean',
    'null',
  ].includes(normalized)
    ? normalized
    : undefined;
}

// 【補足】構造化出力（response_format の json_schema）用のスキーマを、OpenAI 厳格モードの制約に
// 合わせて再帰的に正規化する。変換できない場合は undefined を返し、呼び出し側の buildResponseFormat() は
// 厳格な json_schema を諦めて `{ type: 'json_object' }` にフォールバックする。
// 厳格モードの制約: object は全プロパティを required に列挙し additionalProperties: false が必須、
// array は items が必須、minLength 等の一部キーは使えない。
function normalizeOpenAIStrictSchema(
  schema: unknown,
): Record<string, unknown> | undefined {
  const source = asObject(schema);
  if (!source) return undefined;

  const type = normalizeSchemaType(source['type']);
  if (!type) return undefined;

  const normalized: Record<string, unknown> = { type };
  for (const [key, value] of Object.entries(source)) {
    if (
      key === 'type' ||
      OPENAI_STRICT_UNSUPPORTED_SCHEMA_KEYS.has(key) ||
      !OPENAI_STRICT_SCHEMA_KEYS.has(key)
    ) {
      continue;
    }
    normalized[key] = value;
  }

  if (type === 'object') {
    const properties = asObject(source['properties']);
    if (!properties) return undefined;

    const normalizedProperties: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(properties)) {
      const property = normalizeOpenAIStrictSchema(value);
      if (!property) return undefined;
      normalizedProperties[key] = property;
    }

    const propertyKeys = Object.keys(normalizedProperties);
    const required = source['required'];
    if (
      !Array.isArray(required) ||
      !propertyKeys.every((key) => required.includes(key)) ||
      required.length !== propertyKeys.length
    ) {
      return undefined;
    }

    normalized['properties'] = normalizedProperties;
    normalized['required'] = required;
    normalized['additionalProperties'] = false;
  }

  if (type === 'array') {
    const items = normalizeOpenAIStrictSchema(source['items']);
    if (!items) return undefined;
    normalized['items'] = items;
  }

  return normalized;
}

// 【補足】「このモデルは enable_thinking を true にしなければならない」という 400 エラーかを判定する。
// エラーメッセージ（プロバイダーの詳細メッセージ含む）に enable_thinking と
// "restricted to true" / "must be true" が含まれれば true。思考必須モデルを記録し、
// 思考を有効にして再試行するために使われる（executeWithErrorHandling() で requiredThinkingModels に
// モデルを登録し、1 回だけ再実行する）。
function isRequiredThinkingError(error: unknown): boolean {
  if (getErrorStatus(error) !== 400) return false;
  const providerMessage = getRateLimitErrorDetails(error).providerMessage;
  const message = `${getErrorMessage(error)} ${providerMessage ?? ''}`;
  return (
    message.includes('enable_thinking') &&
    /(?:restricted to|must be) true\b/i.test(message)
  );
}

/**
 * True when the wire request carries inline media content parts. Gates the
 * media-degradation retry: only a request that actually put media on the
 * wire can be failing because the route rejects the media shape
 * (QwenLM/qwen-code#10693).
 *
 * 日本語
 * ワイヤリクエストがインラインのメディアパート（画像・音声・動画・ファイル）を含むなら true。
 * メディアを劣化させての再試行の条件に使う: 実際にメディアを送ったリクエストでなければ、
 * 「ルートがメディアの形式を拒否している」ことが失敗原因であるはずがないため
 * （QwenLM/qwen-code#10693）。
 */
function wireRequestHasMediaContent(
  wireRequest: Record<string, unknown> | undefined,
): boolean {
  const messages = wireRequest?.['messages'];
  if (!Array.isArray(messages)) return false;
  return messages.some((message) => {
    const content = (message as { content?: unknown }).content;
    return (
      Array.isArray(content) &&
      content.some((part) => {
        const type = (part as { type?: unknown }).type;
        return (
          type === 'image_url' ||
          type === 'input_audio' ||
          type === 'video_url' ||
          type === 'file'
        );
      })
    );
  });
}

/**
 * Error thrown when the API returns an error embedded as stream content
 * instead of a proper HTTP error. Some providers (e.g., certain OpenAI-compatible
 * endpoints) return throttling errors as a normal SSE chunk with
 * finish_reason="error_finish" and the error message in delta.content.
 *
 * 日本語
 * API が正規の HTTP エラーではなく、ストリームの内容としてエラーを返したときに投げるエラー。
 * 一部のプロバイダー（例: 特定の OpenAI 互換エンドポイント）は、スロットリング（流量制限）エラーを
 * finish_reason="error_finish" の通常の SSE チャンクとして返し、エラーメッセージを delta.content に入れる。
 * 【補足】`extends Error` で独自例外クラスを作るのは Java と同様。`this.name` を設定して種類を識別できるようにする。
 */
export class StreamContentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamContentError';
  }
}

// Stream watchdog errors are shared with the Anthropic wire — see
// ../stream-guards.ts (issue #9005 finding 4). Re-exported so existing
// imports from this module keep working.
// ストリーム監視（watchdog）のエラーは Anthropic のワイヤ実装と共有している — ../stream-guards.ts 参照
// （issue #9005 の指摘 4）。このモジュールからの既存の import が動き続けるよう再エクスポートしている。
export {
  StreamInactivityTimeoutError,
  StreamLifetimeExceededError,
} from '../stream-guards.js';

/**
 * Maximum bytes of response body to include in NonSSEResponseError diagnostics.
 * （NonSSEResponseError の診断情報に含めるレスポンス本文の最大バイト数）
 */
const NON_SSE_BODY_PREFIX_LIMIT = 512;

/**
 * Content-type prefixes that are compatible with SSE streaming. Anything
 * outside this set (e.g. `text/html`) indicates the upstream did not return
 * an SSE stream — typically a gateway/proxy interception page.
 *
 * 日本語
 * SSE ストリーミングと互換性のある Content-Type の接頭辞。この集合以外（例: `text/html`）は
 * 上流が SSE ストリームを返さなかったことを示す — 典型的にはゲートウェイ/プロキシの遮断ページ。
 * 【補足】`;` 以降（charset 等のパラメータ）は除いてメディアタイプだけを比較する。
 */
function isSSECompatibleContentType(contentType: string | null): boolean {
  if (!contentType) return true; // absence → assume SSE (SDK default) （ヘッダー無し → SSE とみなす（SDK の既定））
  const mediaType = (contentType.split(';')[0] ?? '').trim().toLowerCase();
  return (
    mediaType === 'text/event-stream' ||
    mediaType === 'application/x-ndjson' ||
    mediaType === 'application/stream+json'
  );
}

/**
 * True when the response carries user-visible model output: any candidate
 * part without the `thought` flag (text, functionCall, inlineData, …).
 * Mirrors LlmChat's delivered-content notion (its
 * `hasNonThoughtCandidateParts`), which excludes thought parts — a
 * thought-only prefix must still count as nothing delivered.
 *
 * 日本語
 * レスポンスがユーザーに見えるモデル出力を含むなら true: `thought` フラグを持たない候補パート
 * （text, functionCall, inlineData など）が 1 つでもあること。LlmChat の「配信済みコンテンツ」の
 * 考え方（その `hasNonThoughtCandidateParts`）と揃えており、思考パートは除外する —
 * 思考だけの先頭部分は「何も配信していない」として数えなければならない。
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

/**
 * Releases whatever the trailing-tag filter is still withholding. The
 * normal-end flush and the error-path flush both come through here so one
 * guard cannot drift from the other. Every condition below names a state in
 * which releasing the tail is unsafe, not merely unnecessary:
 *
 * - a cancellation is not a stream failure to recover from, spelled exactly as
 *   the PROTOCOL_TAG_LEAK branch in the catch below spells it so one catch does
 *   not hold two notions of "aborted";
 * - a turn whose reasoning channel carried thinking tags is a cross-channel
 *   leak whose withheld tail must not be handed over as clean prose;
 * - a turn that already reported its finish reason is terminal, so released
 *   text would land after the chunk downstream completeness gates key on. The
 *   converter resolves the filter with `final` on every finish chunk, so
 *   whatever is still held afterwards arrived past that chunk;
 * - visible prose parked behind an unattributable tool call is discarded by
 *   the error handler, so releasing the tail alone would leave a bare closing
 *   tag as the turn's only content;
 * - a turn the converter quarantined as an unresolved thinking-tag candidate
 *   is the turn the loop below rejects with `PROTOCOL_TAG_LEAK`, so handing
 *   its withheld tail over as ordinary prose would make the verdict depend on
 *   how the stream terminated rather than on its bytes;
 * - ownership of the tags moved to the tagged-thinking parser mid-stream, so
 *   what the filter still holds is stranded rather than withheld for this
 *   turn's end, and the same pass may still reject the turn as a leak.
 *
 * The parked array is created even when nothing is parked (the converter
 * `??=`s it inside the hold branch), so its existence -- not its length -- is
 * the signal that a hold is in effect.
 *
 * The tail the filter can hold is whitespace plus a tag fragment and never
 * prose, so withholding it in these states loses no model output.
 *
 * A strip performed here is reported through the returned `sanitizedTagName`:
 * the in-loop path is the only other reader of the filter's own verdict, so
 * this route owes the same telemetry event.
 *
 * 日本語
 * 末尾タグフィルター（trailing-tag filter）がまだ保留しているものを解放する。正常終了時のフラッシュと
 * エラー経路のフラッシュはどちらもここを通るので、一方の条件だけがずれることはない。以下の各条件は、
 * 末尾を解放するのが「単に不要」ではなく「危険」である状態を表す:
 *
 * - キャンセルは回復すべきストリーム障害ではない。下の catch にある PROTOCOL_TAG_LEAK 分岐と
 *   まったく同じ書き方で判定し、1 つの catch に「中断」の概念が 2 つ存在しないようにする;
 * - reasoning チャネルに思考タグが含まれていたターンは、チャネルをまたいだ漏洩であり、
 *   保留中の末尾をきれいな本文として渡してはならない;
 * - 既に終了理由（finish reason）を報告したターンは終端なので、解放したテキストは下流の完全性
 *   判定が基準とするチャンクの後に届いてしまう。コンバーターはすべての終了チャンクでフィルターを
 *   `final` で確定させるので、その後もまだ保留されているものはそのチャンクより後に到着したものである;
 * - 帰属先を特定できないツール呼び出しの後ろに保留された可視の本文はエラーハンドラーが破棄するので、
 *   末尾だけを解放するとターンの唯一の内容が裸の閉じタグになってしまう;
 * - コンバーターが「未解決の思考タグ候補」として隔離したターンは、下のループが `PROTOCOL_TAG_LEAK`
 *   で拒否するターンである。保留中の末尾を通常の本文として渡すと、判定がバイト内容ではなく
 *   ストリームの終わり方に依存してしまう;
 * - タグの所有権がストリームの途中でタグ付き思考パーサー（tagged-thinking parser）に移った場合、
 *   フィルターがまだ持っているものは「このターンの終わりまで保留」ではなく「取り残された」もので、
 *   同じ処理でターンが漏洩として拒否される可能性もある。
 *
 * 保留中の配列は何も保留していなくても作成される（コンバーターが保留分岐の中で `??=` する）ので、
 * 保留が有効であることを示すのは配列の長さではなく存在そのものである。
 *
 * フィルターが保留しうる末尾は空白とタグの断片だけで本文は含まないため、これらの状態で
 * 保留し続けてもモデル出力は失われない。
 *
 * ここで除去（strip）を行った場合は、戻り値の `sanitizedTagName` で報告する: フィルター自身の
 * 判定を読むのはループ内の経路だけなので、この経路も同じテレメトリイベントを出す責任がある。
 *
 * 【補足】戻り値: 解放するテキストがあれば response（text パート 1 つの GenerateContentResponse）、
 * 除去したタグ名があれば sanitizedTagName。解放すべきでない状態では空オブジェクト {}。
 */
function flushTrailingThinkingTag(
  abortSignal: AbortSignal | undefined,
  context: RequestContext,
  finishSeen: boolean,
  /**
   * Whether the stream is `FinishReason.STOP`-equivalent where it ended: a
   * clean end with no finish frame reports an absent reason, which the
   * converter's own mapper treats as finished normally, so a complete orphan
   * closer still has to be stripped. A transport failure is a truncation and
   * releases the tail verbatim instead.
   *
   * 日本語
   * ストリームが終わった時点で `FinishReason.STOP` 相当かどうか: 終了フレームの無いきれいな終了は
   * 理由「なし」として報告され、コンバーター自身のマッパーはそれを正常終了として扱うので、
   * 完全な孤立閉じタグはやはり除去しなければならない。通信障害は打ち切り（truncation）なので、
   * 代わりに末尾をそのまま解放する。
   */
  completed: boolean,
): {
  response?: GenerateContentResponse;
  sanitizedTagName?: 'think' | 'thinking';
} {
  if (
    abortSignal?.aborted === true ||
    context.hasThinkingTagInReasoning ||
    finishSeen ||
    context.pendingUntrustedResponseParts !== undefined ||
    context.taggedThinkingParser !== undefined
  ) {
    return {};
  }
  const filter = context.trailingThinkingTagFilter;
  const trailingText = filter?.parse('', true, completed);
  const sanitizedTagName = filter?.sanitizedTagName;
  if (filter) {
    filter.sanitizedTagName = undefined;
  }
  if (!trailingText) return { sanitizedTagName };
  const response = new GenerateContentResponse();
  response.candidates = [
    {
      content: { parts: [{ text: trailingText }], role: 'model' },
      index: 0,
    },
  ];
  return { response, sanitizedTagName };
}

/**
 * Thrown when the HTTP 200 response to a streaming request has a content-type
 * incompatible with SSE (e.g. `text/html` from a gateway block page). Carries
 * bounded diagnostic metadata so the user/maintainer can distinguish "model
 * returned empty stream" from "upstream returned a non-SSE page".
 *
 * 日本語
 * ストリーミングリクエストへの HTTP 200 レスポンスが、SSE と互換性のない Content-Type
 * （例: ゲートウェイの遮断ページの `text/html`）だったときに投げる。上限付きの診断メタデータを
 * 持たせ、ユーザー/メンテナーが「モデルが空のストリームを返した」のか「上流が SSE 以外のページを
 * 返した」のかを区別できるようにする。
 * 【補足】コンストラクタ引数の `readonly contentType` などは「パラメータプロパティ」で、
 * 引数宣言だけで同名の読み取り専用フィールドが作られる（Java にはない TS 固有の省略記法）。
 * status / request_id は他のエラー処理（errorHandler 等）が参照する共通フィールド名に合わせたもの【推測】。
 */
export class NonSSEResponseError extends Error {
  readonly status: number;
  readonly request_id: string | null;

  constructor(
    readonly contentType: string | null,
    readonly httpStatus: number,
    readonly bodyPrefix: string,
    readonly requestId: string | null,
  ) {
    const preview = bodyPrefix.length > 0 ? ` Body prefix: ${bodyPrefix}` : '';
    super(
      `Streaming request received a non-SSE response ` +
        `(HTTP ${httpStatus}, Content-Type: ${contentType || 'unknown'}).` +
        `${preview}`,
    );
    this.name = 'NonSSEResponseError';
    this.status = httpStatus;
    this.request_id = requestId;
  }
}

/**
 * Provider-specific output-budget keys that stand in for `max_tokens` on the
 * wire (e.g. GPT-5 / o-series use `max_completion_tokens`). When a user's
 * samplingParams already carries one of these, the window clamp must not also
 * inject `max_tokens`: sending the pair double-specifies the output budget and
 * some endpoints reject it.
 *
 * 日本語
 * ワイヤ上で `max_tokens` の代わりとなる、プロバイダー固有の出力予算キー（例: GPT-5 / o シリーズは
 * `max_completion_tokens` を使う）。ユーザーの samplingParams が既にこれらのいずれかを持つ場合、
 * ウィンドウ制限（window clamp）でさらに `max_tokens` を注入してはならない: 両方を送ると出力予算の
 * 二重指定になり、一部のエンドポイントはそれを拒否する。
 */
const PROVIDER_OUTPUT_BUDGET_KEYS = ['max_completion_tokens', 'max_new_tokens'];

function hasProviderOutputBudgetKey(samplingParams: {
  [key: string]: unknown;
}): boolean {
  return PROVIDER_OUTPUT_BUDGET_KEYS.some(
    (key) => samplingParams[key] !== undefined,
  );
}

/**
 * Effective output-token ceiling carried by a wire request, whichever key the
 * budget travels under (`max_tokens` or a provider-specific stand-in).
 * Undefined when the request caps output by neither (e.g. a samplingParams
 * opt-out), in which case the converter's truncation corroboration check is
 * inconclusive and keeps its legacy inference.
 *
 * 日本語
 * ワイヤリクエストが実際に持つ出力トークン上限。予算がどのキー（`max_tokens` か
 * プロバイダー固有の代替キー）で送られていても取り出す。どちらでも上限を設けていない場合
 * （例: samplingParams でオプトアウト）は undefined で、その場合コンバーターの打ち切り裏付け
 * チェック（corroborateTruncationFromCompletionTokens）は判定不能となり、従来の推定を維持する。
 */
function getWireOutputBudget(
  request: OpenAI.Chat.ChatCompletionCreateParams,
): number | undefined {
  if (typeof request.max_tokens === 'number' && request.max_tokens > 0) {
    return request.max_tokens;
  }
  const wire = request as unknown as Record<string, unknown>;
  for (const key of PROVIDER_OUTPUT_BUDGET_KEYS) {
    const value = wire[key];
    if (typeof value === 'number' && value > 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * Clamp any provider-specific output-budget key (e.g. `max_completion_tokens`)
 * to the window's remaining room, mutating and returning the passed object.
 * An output budget is subject to `prompt + output ≤ window` regardless of the
 * key it travels under, so we shrink the key's value to `requestMaxTokens` when
 * it exceeds it — but we clamp the value in place rather than injecting a
 * separate `max_tokens`, which would double-specify the budget and be rejected
 * by endpoints like the o-series. When there is room (or no clamp value is
 * available), the user's value passes through unchanged.
 *
 * 日本語
 * プロバイダー固有の出力予算キー（例: `max_completion_tokens`）を、コンテキストウィンドウの残り容量に
 * 収まるよう丸める。渡されたオブジェクトを直接書き換えて返す。出力予算は、どのキーで送られても
 * `プロンプト + 出力 ≤ ウィンドウ` の制約を受けるので、値が `requestMaxTokens` を超えていればそこまで
 * 縮める。ただし別途 `max_tokens` を注入するのではなく、その場で値を丸める（注入すると予算の二重指定に
 * なり、o シリーズなどのエンドポイントに拒否される）。余裕がある（または丸め値が無い）場合は、
 * ユーザーの値をそのまま通す。
 */
function clampProviderOutputBudgetKeys(
  samplingParams: { [key: string]: unknown },
  requestMaxTokens: number | undefined,
): { [key: string]: unknown } {
  if (typeof requestMaxTokens !== 'number') return samplingParams;
  for (const key of PROVIDER_OUTPUT_BUDGET_KEYS) {
    const value = samplingParams[key];
    if (typeof value === 'number' && value > requestMaxTokens) {
      samplingParams[key] = requestMaxTokens;
    }
  }
  return samplingParams;
}

// The stream-guard timeout resolvers and `withStreamGuards` are shared with
// the Anthropic wire — see ../stream-guards.ts (issue #9005 finding 4).
// ストリーム監視のタイムアウト解決関数と `withStreamGuards` は Anthropic のワイヤ実装と共有している —
// ../stream-guards.ts 参照（issue #9005 の指摘 4）。

export type { PipelineConfig } from './types.js';

// 【補足】OpenAI 互換 API との 1 往復（リクエスト構築 → 送信 → レスポンス変換）を担うクラス。
// - client: プロバイダーの buildClient() で生成した OpenAI SDK クライアント
// - requiredThinkingModels: 「思考（thinking）必須」とサーバーに言われたモデル名（小文字）を記憶する集合
// - streamIdleTimeoutMs / streamMaxLifetimeMs: ストリームの無通信タイムアウトと最大寿命
// `constructor(private config: PipelineConfig)` はパラメータプロパティで、this.config フィールドが自動生成される。
export class ContentGenerationPipeline {
  client: OpenAI;
  private contentGeneratorConfig: ContentGeneratorConfig;
  private readonly requiredThinkingModels = new Set<string>();
  // Resolved once (config field > env > default) so the env read + any
  // invalid-value warning happen per pipeline, not per streaming request.
  // 1 回だけ解決する（設定フィールド > 環境変数 > 既定値）。環境変数の読み取りと不正値の警告が
  // ストリーミングリクエストごとではなく、パイプラインごとに 1 回で済むようにするため。
  private readonly streamIdleTimeoutMs: number;
  private readonly streamMaxLifetimeMs: number;

  constructor(private config: PipelineConfig) {
    this.contentGeneratorConfig = config.contentGeneratorConfig;
    this.client = this.config.provider.buildClient();
    this.streamIdleTimeoutMs = resolveStreamIdleTimeoutMs(
      this.contentGeneratorConfig,
    );
    this.streamMaxLifetimeMs = resolveStreamMaxLifetimeMs(
      this.contentGeneratorConfig,
    );
  }

  // 【補足】非ストリーミング生成。executeWithErrorHandling() にリクエスト構築・エラー処理・再試行を任せ、
  // ここでは「実際の 1 回の送信」（コールバック）だけを定義する:
  // SDK で送信 → テレメトリ報告 → OpenAI レスポンスを Gemini 形式（GenerateContentResponse）に変換。
  async execute(
    request: PromptCacheSharingParameters,
    userPromptId: string,
  ): Promise<GenerateContentResponse> {
    return this.executeWithErrorHandling(
      request,
      userPromptId,
      false,
      async (openaiRequest, context, telemetryAttempt) => {
        // Wrap in a per-request child so the OpenAI SDK's leaked abort
        // listener (client.mjs fetchWithTimeout — no {once:true}, no
        // removeEventListener) stays on a short-lived signal instead of
        // accumulating on the caller's long-lived round signal.
        // リクエストごとの子 AbortController で包む。OpenAI SDK が残してしまう中断リスナー
        // （client.mjs の fetchWithTimeout — {once:true} も removeEventListener も無い）が、
        // 呼び出し元の長寿命なラウンド用シグナルに蓄積せず、短命なシグナルに付くようにするため。
        // 【補足】finally で perRequestAc.abort() して、送信後に必ず子シグナルを片付ける。
        // `retryContext.getStore()?.singleAttempt` が真なら SDK 内部の再試行を無効化（maxRetries: 0）する。
        const parentSignal = request.config?.abortSignal;
        const perRequestAc = parentSignal
          ? createChildAbortController(parentSignal)
          : undefined;
        try {
          const createPromise = this.client.chat.completions.create(
            openaiRequest,
            {
              signal: perRequestAc?.signal,
              ...(retryContext.getStore()?.singleAttempt && { maxRetries: 0 }),
            },
          );
          // withResponse() keeps the raw Response reachable so response-header
          // attributes (OpenRouter's X-Generation-Id) can be recorded. Mocks
          // and proxy-compatible clients without it fall back to a plain await.
          // withResponse() を使うと生の Response にアクセスでき、レスポンスヘッダーの属性
          // （OpenRouter の X-Generation-Id）を記録できる。これを持たないモックやプロキシ互換の
          // クライアントでは、通常の await にフォールバックする。
          const { data: openaiResponse, response: httpResponse } =
            typeof (createPromise as { withResponse?: unknown })
              .withResponse === 'function'
              ? await (
                  createPromise as unknown as {
                    withResponse(): Promise<{
                      data: OpenAI.Chat.ChatCompletion;
                      response: Response;
                    }>;
                  }
                ).withResponse()
              : {
                  data: (await createPromise) as OpenAI.Chat.ChatCompletion,
                  response: undefined,
                };
          reportOpenAiResponse(telemetryAttempt, openaiResponse);
          reportOpenRouterResponseAttributes(
            telemetryAttempt,
            isOpenRouterHostname(this.contentGeneratorConfig),
            {
              generationId: httpResponse?.headers.get('x-generation-id'),
              provider: openRouterPayloadProvider(openaiResponse),
            },
          );

          const llmResponse = OpenAIContentConverter.convertOpenAIResponseToLlm(
            openaiResponse,
            context,
          );

          return llmResponse;
        } finally {
          perRequestAc?.abort();
        }
      },
    );
  }

  // 【補足】ストリーミング生成。戻り値は AsyncGenerator（`for await` で 1 チャンクずつ取り出せる
  // 非同期イテレーター。Java の Iterator を非同期にしたもの）。2 段階で処理する:
  // Stage 1: SDK でストリームを開き、Content-Type が SSE 互換かを検証
  // Stage 2: タイムアウト監視（withStreamGuards）で包み、processStreamWithLogging() で Gemini 形式に変換
  async executeStream(
    request: PromptCacheSharingParameters,
    userPromptId: string,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    return this.executeWithErrorHandling(
      request,
      userPromptId,
      true,
      async (openaiRequest, context, telemetryAttempt) => {
        // Always use a per-request controller so the inactivity watchdog can
        // abort the SDK request even when the caller did not provide a signal.
        // 常にリクエストごとのコントローラーを使う。呼び出し元がシグナルを渡さなかった場合でも、
        // 無通信監視（inactivity watchdog）が SDK リクエストを中断できるようにするため。
        const parentSignal = request.config?.abortSignal;
        const perRequestAc = createChildAbortController(parentSignal);
        let stream: AsyncIterable<OpenAI.Chat.ChatCompletionChunk>;
        try {
          // Stage 1: Create OpenAI stream. Wrapped in try so a network /
          // DNS / proxy error during the SDK call still cleans up the
          // per-request child (same pattern as the non-streaming path).
          //
          // Use withResponse() to access HTTP response headers — this allows
          // early detection of non-SSE responses (e.g. gateway block pages
          // returning text/html with HTTP 200).
          //
          // 日本語
          // Stage 1: OpenAI のストリームを作成する。try で包むので、SDK 呼び出し中のネットワーク /
          // DNS / プロキシのエラーでもリクエストごとの子コントローラーが片付けられる（非ストリーミング
          // 経路と同じパターン）。
          //
          // withResponse() で HTTP レスポンスヘッダーにアクセスする — これにより SSE 以外のレスポンス
          // （例: HTTP 200 で text/html を返すゲートウェイの遮断ページ）を早期に検出できる。
          markRequestDispatched();
          const createPromise = this.client.chat.completions.create(
            openaiRequest,
            {
              signal: perRequestAc.signal,
              ...(retryContext.getStore()?.singleAttempt && { maxRetries: 0 }),
            },
          );

          // withResponse() is available on APIPromise (the OpenAI SDK's
          // extended Promise). If unavailable (e.g. a mock), fall back.
          // withResponse() は APIPromise（OpenAI SDK の拡張 Promise）で使える。
          // 使えない場合（例: モック）はフォールバックする。
          if (
            typeof (createPromise as { withResponse?: unknown })
              .withResponse === 'function'
          ) {
            const {
              data,
              response: httpResponse,
              request_id,
            } = await (
              createPromise as unknown as {
                withResponse(): Promise<{
                  data: AsyncIterable<OpenAI.Chat.ChatCompletionChunk>;
                  response: Response;
                  request_id: string | null;
                }>;
              }
            ).withResponse();
            stream = data;
            reportOpenRouterResponseAttributes(
              telemetryAttempt,
              isOpenRouterHostname(this.contentGeneratorConfig),
              { generationId: httpResponse.headers.get('x-generation-id') },
            );

            // Validate content-type: a non-SSE content-type on a streaming
            // request means the upstream (gateway/proxy) returned something
            // other than an event stream — surface it immediately.
            // Content-Type を検証する: ストリーミングリクエストなのに SSE 以外の Content-Type なら、
            // 上流（ゲートウェイ/プロキシ）がイベントストリーム以外を返したということなので、即座に報告する。
            const contentType =
              httpResponse.headers.get('content-type') ?? null;
            if (!isSSECompatibleContentType(contentType)) {
              // Read a bounded prefix of the body for diagnostics. The body
              // may already be consumed by the SDK's stream parser; in that
              // case we fall through with an empty prefix.
              // 診断用に本文の先頭を上限付きで読む。本文は SDK のストリームパーサーが既に
              // 消費している可能性があり、その場合は空の先頭部分のまま先へ進む。
              let bodyPrefix = '';
              try {
                if (httpResponse.body) {
                  const reader = httpResponse.body.getReader();
                  const { value } = await reader.read();
                  reader.releaseLock();
                  if (value) {
                    bodyPrefix = new TextDecoder()
                      .decode(value)
                      .slice(0, NON_SSE_BODY_PREFIX_LIMIT);
                  }
                }
              } catch {
                // Body already consumed by the SDK — expected; proceed
                // without the prefix.
                // 本文は SDK が既に消費済み — 想定どおりなので、先頭部分なしで続行する。
              }
              throw new NonSSEResponseError(
                contentType,
                httpResponse.status,
                bodyPrefix,
                request_id,
              );
            }
          } else {
            stream =
              (await createPromise) as AsyncIterable<OpenAI.Chat.ChatCompletionChunk>;
          }
        } catch (e) {
          perRequestAc.abort();
          throw e;
        }

        // Two guards wrap the stream (the SDK `timeout` only bounds connect +
        // first response). The inactivity watchdog aborts + surfaces a
        // retryable ETIMEDOUT after `idleMs` of no chunks; the lifetime cap
        // covers what the watchdog cannot — a drip-fed stream resets the idle
        // timer forever while never completing (issue #8597), so it aborts
        // once `maxLifetimeMs` of accumulated upstream-wait has passed.
        // `<= 0` disables each guard.
        // ストリームを 2 つのガードで包む（SDK の `timeout` は接続と最初の応答までしか制限しない）。
        // 無通信監視は `idleMs` の間チャンクが来なければ中断し、再試行可能な ETIMEDOUT を報告する。
        // 寿命上限は監視が扱えないケースを補う — 少しずつ滴るように届くストリームはアイドルタイマーを
        // 永遠にリセットし続けて完了しない（issue #8597）ので、上流待ちの累積時間が `maxLifetimeMs` を
        // 超えたら中断する。各値が `<= 0` ならそのガードは無効。
        const idleMs = this.streamIdleTimeoutMs;
        const maxLifetimeMs = this.streamMaxLifetimeMs;
        const guarded =
          idleMs > 0 || maxLifetimeMs > 0
            ? withStreamGuards(
                stream,
                idleMs,
                maxLifetimeMs,
                () => perRequestAc.abort(),
                parentSignal,
              )
            : stream;

        // Stage 2: Process stream with conversion and logging.
        // Wrap in an async generator that aborts the per-request controller
        // once the stream is fully consumed or abandoned, releasing the SDK
        // request and any parent listener.
        // Stage 2: 変換とログ記録を行いながらストリームを処理する。
        // ストリームが最後まで消費されるか途中で放棄されたら、リクエストごとのコントローラーを中断する
        // 非同期ジェネレーターで包み、SDK リクエストと親シグナルのリスナーを解放する。
        // 【補足】`async function*` は非同期ジェネレーター関数、`yield* innerStream` は内側のジェネレーターの
        // 値をすべてそのまま流す。利用側が途中で break しても finally が実行される。
        const innerStream = this.processStreamWithLogging(
          guarded,
          context,
          request,
          openaiRequest,
          userPromptId,
          telemetryAttempt,
        );
        async function* drainThenCleanup(): AsyncGenerator<GenerateContentResponse> {
          try {
            yield* innerStream;
          } finally {
            perRequestAc.abort();
          }
        }
        return drainThenCleanup();
      },
    );
  }

  /**
   * Stage 2: Process OpenAI stream with conversion and logging
   * This method handles the complete stream processing pipeline:
   * 1. Convert OpenAI chunks to Gemini format while preserving original chunks
   * 2. Filter empty responses
   * 3. Handle chunk merging for providers that send finishReason and usageMetadata separately
   * 4. Handle success/error logging
   *
   * 日本語
   * Stage 2: OpenAI のストリームを変換・ログ記録しながら処理する。
   * このメソッドはストリーム処理パイプライン全体を担う:
   * 1. 元のチャンクを保持しつつ、OpenAI のチャンクを Gemini 形式に変換する
   * 2. 空のレスポンスを除外する
   * 3. finishReason と usageMetadata を別々に送るプロバイダーのためにチャンクを結合する
   * 4. 成功/エラーのログ記録を行う
   */
  private async *processStreamWithLogging(
    stream: AsyncIterable<OpenAI.Chat.ChatCompletionChunk>,
    context: RequestContext,
    request: PromptCacheSharingParameters,
    openaiRequest: OpenAI.Chat.ChatCompletionCreateParams,
    userPromptId: string,
    telemetryAttempt: GenAiAttemptHandle | undefined,
  ): AsyncGenerator<GenerateContentResponse> {
    // State for handling chunk merging.
    // pendingFinishResponse holds a finish chunk waiting to be merged with
    // a subsequent usage-metadata chunk before yielding.
    // finishYielded is set to true once the merged finish response has been
    // yielded, so that any further trailing chunks are treated as normal
    // chunks instead of triggering another merge (which would duplicate the
    // function-call parts from the finish chunk).
    // チャンク結合を扱うための状態。
    // pendingFinishResponse は、後続の使用量メタデータ（usage-metadata）のチャンクと結合してから
    // yield するまで待たせておく終了チャンクを保持する。
    // finishYielded は結合済みの終了レスポンスを yield した時点で true になり、それ以降の末尾チャンクは
    // 再度の結合を起こさず通常のチャンクとして扱われる（再結合すると終了チャンクの関数呼び出し
    // パートが重複してしまう）。
    let pendingFinishResponse: GenerateContentResponse | null = null;
    let finishYielded = false;
    // Whether a chunk carrying a finish reason was seen, as opposed to whether
    // the stream ended normally: the flush guard below has to stay shut for a
    // tail that arrives after a finish the loop absorbed without yielding.
    // 終了理由を持つチャンクを見たかどうか（ストリームが正常終了したかどうかとは別）。
    // ループが yield せずに吸収した終了の後に届いた末尾に対して、下のフラッシュ条件を閉じたままに
    // しておく必要があるため。
    let finishSeen = false;
    // Whether any user-visible content (a non-thought part) has been yielded
    // on this stream. The error-path flush below consults it before
    // withholding a parked tool-call finish: it must mirror LlmChat's
    // delivered-content notion, which excludes thought parts. Seeded from the
    // caller's continuation marker because the replay gate the withhold
    // protects is turn-scoped (LlmChat's transportContinuationText), which a
    // fresh attempt's own yields cannot see: with a continuation in flight
    // that gate is already shut by the accumulated prefix, and withholding
    // would only strand the model's decided tool call into another prose
    // continuation.
    // このストリームでユーザーに見える内容（思考以外のパート）を 1 つでも yield したか。
    // 下のエラー経路のフラッシュは、保留中のツール呼び出し終了を差し止める前にこれを確認する:
    // 思考パートを除外する LlmChat の「配信済みコンテンツ」の考え方と一致させなければならない。
    // 初期値を呼び出し元の継続マーカー（continuationInFlight）から取るのは、差し止めが守る再送判定が
    // ターン単位（LlmChat の transportContinuationText）であり、新しい試行自身の yield からは見えないため:
    // 継続中はその判定が蓄積済みの先頭部分によって既に閉じており、差し止めてもモデルが決めた
    // ツール呼び出しを、さらに別の本文の継続に取り残すだけになる。
    let contentYielded = request.continuationInFlight === true;
    // 【補足】pendingFinishProtocolTagSanitized: 保留中の終了チャンクで行われたプロトコルタグ除去の情報。
    // logPendingProtocolTagSanitized: タグ除去（思考タグ等が本文に漏れたのを取り除いたこと）を
    // デバッグログとテレメトリ（ProtocolTagSanitizedEvent）に記録するローカル関数（アロー関数）。
    let pendingFinishProtocolTagSanitized:
      | NonNullable<RequestContext['protocolTagSanitized']>
      | undefined;
    const logPendingProtocolTagSanitized = (
      response: GenerateContentResponse | undefined,
      sanitization:
        | NonNullable<RequestContext['protocolTagSanitized']>
        | undefined,
    ) => {
      if (!sanitization) return;
      const event = new ProtocolTagSanitizedEvent({
        model: context.model,
        promptId: userPromptId,
        responseId: response?.responseId,
        tagName: sanitization.tagName,
        toolCallCount: sanitization.toolCallCount,
      });
      debugLogger.warn('Sanitized a model protocol tag', {
        model: event.model,
        promptId: event.prompt_id,
        responseId: event.response_id,
        tagName: event.tag_name,
        toolCallCount: event.tool_call_count,
      });
      logProtocolTagSanitized(this.config.cliConfig, event);
    };

    /**
     * Reports an end-of-stream flush and returns the response it released, if
     * any. The flush strips through the filter directly, so its verdict has to
     * be logged here. This route has no converter response to take an id from
     * -- the flush synthesises its own -- so the event's optional
     * `response_id` is deliberately left absent rather than borrowed from
     * another chunk.
     *
     * 日本語
     * ストリーム終端でのフラッシュを報告し、それが解放したレスポンスがあれば返す。フラッシュは
     * フィルターを直接通して除去するので、その判定はここでログに残す必要がある。この経路には ID を
     * 取れるコンバーターのレスポンスが無い（フラッシュは自前のレスポンスを合成する）ため、イベントの
     * 任意項目 `response_id` は別のチャンクから借りず、意図的に空のままにする。
     * 【補足】`ReturnType<typeof f>` は関数 f の戻り値の型を取り出す型演算子。
     */
    const logFlushedTrailingTag = (
      flushed: ReturnType<typeof flushTrailingThinkingTag>,
    ): GenerateContentResponse | undefined => {
      if (flushed.sanitizedTagName) {
        logPendingProtocolTagSanitized(flushed.response, {
          tagName: flushed.sanitizedTagName,
          toolCallCount: 0,
        });
      }
      return flushed.response;
    };

    try {
      // Stage 2a: Convert and yield each chunk while preserving original
      // OpenRouter reports its routing decision on every SSE chunk; the
      // converter drops the field, so it is read from the raw chunk here.
      // Stage 2a: 元のチャンクを保持しつつ、各チャンクを変換して yield する。
      // OpenRouter はすべての SSE チャンクでルーティング判断を報告する。コンバーターはそのフィールドを
      // 落とすので、ここで生のチャンクから読み取る（最初に見つかった 1 回だけ報告する）。
      let routingProviderReported = false;
      // Resolved once per pipeline, not per chunk: the endpoint does not
      // change mid-stream.
      // チャンクごとではなくパイプラインごとに 1 回だけ解決する: ストリームの途中でエンドポイントは変わらない。
      const openRouterEndpoint = isOpenRouterHostname(
        this.contentGeneratorConfig,
      );
      for await (const chunk of stream) {
        reportOpenAiChunk(telemetryAttempt, chunk);
        if (!routingProviderReported) {
          const provider = openRouterPayloadProvider(chunk);
          if (provider) {
            routingProviderReported = true;
            reportOpenRouterResponseAttributes(
              telemetryAttempt,
              openRouterEndpoint,
              { provider },
            );
          }
        }
        // Detect API errors returned as stream content.
        // Some providers return errors (e.g., TPM throttling) as a normal SSE chunk
        // with finish_reason="error_finish" and the error in delta.content,
        // instead of returning a proper HTTP error status.
        // ストリームの内容として返された API エラーを検出する。
        // 一部のプロバイダーは、正規の HTTP エラーステータスを返す代わりに、エラー（例: TPM（1 分あたり
        // トークン数）のスロットリング）を finish_reason="error_finish" の通常の SSE チャンクとして返し、
        // エラー内容を delta.content に入れる。
        if ((chunk.choices?.[0]?.finish_reason as string) === 'error_finish') {
          const errorContent =
            chunk.choices?.[0]?.delta?.content?.trim() ||
            'Unknown stream error';
          throw new StreamContentError(errorContent);
        }

        const response = OpenAIContentConverter.convertOpenAIChunkToLlm(
          chunk,
          context,
        );

        const sanitization = context.protocolTagSanitized;
        if (sanitization) {
          context.protocolTagSanitized = undefined;
        }

        // Stage 2b: Filter empty responses to avoid downstream issues
        // Stage 2b: 下流での問題を避けるため、空のレスポンスを除外する
        // 【補足】パートも終了理由も使用量も無く、ツール呼び出し準備情報も無いチャンクは捨てる。
        if (
          (response.candidates?.[0]?.content?.parts?.length ?? 0) === 0 &&
          !response.candidates?.[0]?.finishReason &&
          !response.usageMetadata &&
          // Preparation-only responses must reach ACP before arguments complete.
          // 準備情報だけのレスポンスも、引数が揃う前に ACP へ届けなければならない。
          getToolCallPreparations(response).length === 0
        ) {
          continue;
        }

        if (response.candidates?.[0]?.finishReason) {
          finishSeen = true;
        }

        // 【補足】タグ除去を伴う終了チャンクを保留中なのに、その後さらに内容のあるチャンクが届いた場合は、
        // 「終了理由の後もモデル応答が続いた」プロトコル違反（思考タグ漏洩）として拒否する。
        if (
          pendingFinishProtocolTagSanitized &&
          pendingFinishResponse &&
          !response.candidates?.[0]?.finishReason &&
          response.candidates?.some(
            (candidate) => (candidate.content?.parts?.length ?? 0) > 0,
          )
        ) {
          throw new InvalidStreamError(
            'Model response continued after a finish reason.',
            'PROTOCOL_TAG_LEAK',
          );
        }

        // Stage 2c: Handle chunk merging for providers that send
        // finishReason and usageMetadata in separate chunks.
        // Once the merged finish response has been yielded, skip
        // further merging so trailing chunks don't duplicate the
        // function-call parts carried by the finish chunk.
        // Stage 2c: finishReason と usageMetadata を別々のチャンクで送るプロバイダーのために
        // チャンクを結合する。結合済みの終了レスポンスを yield した後は、末尾のチャンクが終了チャンクの
        // 関数呼び出しパートを重複させないよう、それ以上の結合は行わない。
        if (finishYielded) {
          // Finish already yielded — absorb any remaining usage
          // metadata but do NOT yield another response.
          // Note: pendingFinishResponse is guaranteed non-null here because
          // finishYielded is only set to true inside the `if (pendingFinishResponse)`
          // block below. TypeScript cannot infer this through the callback
          // assignment in handleChunkMerging, so an explicit cast is needed.
          // 終了は既に yield 済み — 残りの使用量メタデータは取り込むが、別のレスポンスは yield しない。
          // 注: finishYielded が true になるのは下の `if (pendingFinishResponse)` ブロック内だけなので、
          // ここでの pendingFinishResponse は必ず非 null である。TypeScript は handleChunkMerging の
          // コールバック内での代入を通してはこれを推論できないため、明示的なキャストが必要になる。
          // 【補足】yield 済みのオブジェクトを後から書き換えるので、利用側が同じ参照を持っていれば
          // 遅れて届いた使用量が反映される【推測】。
          if (response.usageMetadata) {
            const pending =
              pendingFinishResponse as GenerateContentResponse | null;
            if (pending) {
              pending.usageMetadata = response.usageMetadata;
            }
          }
          continue;
        }

        if (
          !pendingFinishResponse &&
          response.candidates?.[0]?.finishReason &&
          sanitization
        ) {
          pendingFinishProtocolTagSanitized = sanitization;
        }

        const shouldYield = this.handleChunkMerging(
          response,
          pendingFinishResponse,
          (mergedResponse) => {
            pendingFinishResponse = mergedResponse;
          },
        );

        if (shouldYield) {
          // If we have a pending finish response, yield it instead
          // 保留中の終了レスポンスがあれば、代わりにそれを yield する
          if (pendingFinishResponse) {
            logPendingProtocolTagSanitized(
              pendingFinishResponse,
              pendingFinishProtocolTagSanitized,
            );
            // Set before suspending rather than after: a consumer that throws
            // into this generator at the yield below never runs the statement
            // that follows it, and the error-path flush re-tests this flag
            // before deciding whether the response still needs delivering.
            // （フラグは yield の後ではなく前に設定する: 下の yield でこのジェネレーターに例外を
            // 投げ込む利用側がいると、yield の次の文は実行されない。エラー経路のフラッシュは、
            // レスポンスをまだ届ける必要があるかを判断する前にこのフラグを再確認する。）
            this.settleParkedTruncationOverride(pendingFinishResponse, context);
            finishYielded = true;
            yield pendingFinishResponse;
            // Keep pendingFinishResponse alive so late-arriving usage
            // metadata can still be merged (see finishYielded block above).
            // 遅れて届く使用量メタデータをまだ結合できるよう、pendingFinishResponse は保持したままにする
            // （上の finishYielded ブロック参照）。
          } else {
            contentYielded ||= hasNonThoughtCandidateParts(response);
            logPendingProtocolTagSanitized(response, sanitization);
            yield response;
          }
        }
      }

      // 【補足】ストリーム終了後の思考タグ候補の後始末:
      // - 候補が閉じタグ名を持たず、中身が空白だけなら、保留していたパートを普通に流して終わる
      // - それ以外で候補が残っている、または reasoning の後のタグ付き思考が閉じられていなければ、
      //   思考タグの漏洩として InvalidStreamError（PROTOCOL_TAG_LEAK）を投げる
      if (
        context.pendingThinkingTagCandidate &&
        !context.pendingThinkingTagCandidate.closingTagName &&
        !/\S/.test(context.pendingThinkingTagCandidate.text)
      ) {
        const pendingParts = context.pendingUntrustedResponseParts;
        context.pendingThinkingTagCandidate = undefined;
        context.pendingUntrustedResponseParts = undefined;
        if (pendingParts?.length) {
          const response = new GenerateContentResponse();
          response.candidates = [
            {
              content: { parts: pendingParts, role: 'model' },
              index: 0,
            },
          ];
          // Held parts are whatever the converter had accumulated — plain
          // content, thought-marked reasoning, or both — so this goes through
          // the same predicate as every other yield site. LlmChat counts a
          // chunk as delivered on that same rule; if the two flags disagree
          // here, the error-path flush below withholds a parked tool call
          // whose replay gate is already shut.
          // 保留されていたパートは、コンバーターが蓄積していたもの — 通常の内容、思考マーク付きの推論、
          // またはその両方 — なので、他のすべての yield 箇所と同じ判定関数を通す。LlmChat も同じ規則で
          // チャンクを配信済みと数える。ここで 2 つのフラグが食い違うと、下のエラー経路のフラッシュが、
          // 再送判定が既に閉じているツール呼び出しを差し止めてしまう。
          contentYielded ||= hasNonThoughtCandidateParts(response);
          yield response;
        }
      } else if (
        context.pendingThinkingTagCandidate ||
        (context.responseParsingOptions?.taggedThinkingTagsAfterReasoning &&
          context.taggedThinkingParser?.hasUnclosedThought())
      ) {
        throw new InvalidStreamError(
          'Model response leaked thinking tags.',
          'PROTOCOL_TAG_LEAK',
        );
      }

      // Below the leak verdict, so a turn about to be rejected as
      // PROTOCOL_TAG_LEAK never has its withheld tail handed over as ordinary
      // prose first; above the Stage 2d parked-finish yield, so released text
      // cannot land after the `finishReason` chunk.
      // 漏洩判定より下に置くので、PROTOCOL_TAG_LEAK として拒否されようとしているターンの保留中の末尾が、
      // 先に通常の本文として渡されることはない。Stage 2d の保留終了の yield より上に置くので、
      // 解放したテキストが `finishReason` チャンクより後に届くことはない。
      const flushedTail = logFlushedTrailingTag(
        flushTrailingThinkingTag(
          request.config?.abortSignal,
          context,
          finishSeen,
          // A clean end with no finish chunk is the absent-reason case the
          // converter's own mapper reports as STOP, so this tail belongs to a
          // finished turn and a complete orphan closer still has to be
          // stripped.
          // 終了チャンクの無いきれいな終了は、コンバーター自身のマッパーが STOP として報告する
          // 「理由なし」のケースなので、この末尾は完了したターンに属し、完全な孤立閉じタグは
          // やはり除去しなければならない（completed = true）。
          true,
        ),
      );
      if (flushedTail) {
        contentYielded ||= hasNonThoughtCandidateParts(flushedTail);
        yield flushedTail;
      }

      // Stage 2d: If there's still a pending finish response at the end
      // (e.g. no usage chunk arrived after the finish chunk), yield it.
      // Stage 2d: 最後になっても保留中の終了レスポンスが残っていれば（例: 終了チャンクの後に
      // 使用量チャンクが届かなかった）、それを yield する。
      if (pendingFinishResponse && !finishYielded) {
        logPendingProtocolTagSanitized(
          pendingFinishResponse,
          pendingFinishProtocolTagSanitized,
        );
        // Before the yield, for the reason given at the in-loop one above.
        // yield の前に設定する（理由は上のループ内の同じ処理で述べたとおり）。
        this.settleParkedTruncationOverride(pendingFinishResponse, context);
        finishYielded = true;
        yield pendingFinishResponse;
      }
    } catch (error) {
      // 【補足】ストリーム途中のエラー処理。おおまかな順序:
      // 1. Omni の oss:// キャッシュ無効化 → 2. InvalidStreamError はそのまま再送出
      // → 3. 保留中の末尾テキストを解放 → 4. 保留中の終了チャンクを（条件付きで）配信
      // → 5. StreamContentError / タイムアウト系エラーは専用の型のまま再送出
      // → 6. 閉じタグ付きの思考タグ候補が残っていれば PROTOCOL_TAG_LEAK → 7. それ以外は handleError()
      // Omni delivery-cache hygiene for mid-stream failures: DashScope
      // reports dead oss:// media after the 200 OK — either as an
      // error_finish SSE chunk (surfaced as StreamContentError above) or as
      // a stream error — so the non-streaming catch in
      // executeWithErrorHandling never sees it. Run the same conservative
      // invalidation here before any rethrow. Never throws; awaiting keeps
      // a fast retry from racing the cache file write.
      // ストリーム途中の失敗に対する Omni 配信キャッシュの衛生管理: DashScope は無効になった oss://
      // メディアを 200 OK の後に報告する — error_finish の SSE チャンク（上で StreamContentError として
      // 表面化）か、ストリームエラーのいずれかとして — ので、executeWithErrorHandling の非ストリーミング用
      // catch はそれを見ることがない。再送出の前に、ここで同じ保守的な無効化を行う。この呼び出しは
      // 例外を投げない。await するのは、素早い再試行がキャッシュファイルの書き込みと競合しないようにするため。
      await this.invalidateOmniOssCacheOnError(openaiRequest, error);

      if (error instanceof InvalidStreamError) {
        throw error;
      }

      const flushedTail = logFlushedTrailingTag(
        flushTrailingThinkingTag(
          request.config?.abortSignal,
          context,
          finishSeen,
          // An error mid-stream is a truncation, not an absent reason: the
          // tail is released verbatim so a genuinely cut answer is not edited.
          // ストリーム途中のエラーは「理由なし」ではなく打ち切りである: 本当に途中で切れた回答を
          // 書き換えないよう、末尾はそのまま解放する（completed = false）。
          false,
        ),
      );
      if (flushedTail) {
        contentYielded ||= hasNonThoughtCandidateParts(flushedTail);
        yield flushedTail;
      }

      // A finish chunk parked for the usage merge must not be lost when the
      // iterator throws before the trailing usage chunk arrives (e.g. a
      // gateway error frame landing where that tail would have been):
      // downstream completeness gates key on the finish reason to tell a
      // completed answer from a cut one. The flush sits below the
      // InvalidStreamError rethrow — a protocol-tag-leak stream must not
      // deliver one — and above the guard and StreamContentError rethrows so
      // every recoverable error class still sees it. The Stage 2d flush above
      // sets `finishYielded` before it suspends, so a consumer that throws
      // into this generator while it is parked on that yield cannot make this
      // flush deliver the same response a second time.
      //
      // A parked finish carrying a functionCall stays parked only while
      // nothing user-visible was delivered: the converter emits functionCall
      // parts only on the finish chunk, and releasing one here would flip
      // LlmChat's delivered flags (streamYieldedContentChunk,
      // streamYieldedFunctionCall) and shut the transport replay gate that
      // recovers exactly this cut. Once content has been yielded that gate
      // is already shut, so withholding buys no recovery — it would strand
      // the model's decided tool call: LlmChat would see prose, no
      // functionCall, and no finish reason, so the continuation arm would
      // resume over the delivered prose while the call never reaches
      // error-path persistence or the scheduler's repair flow. Releasing it
      // here puts the cut on the same footing as the Anthropic
      // deferred-batch release gate.
      // TypeScript narrows pendingFinishResponse to null here (its only
      // assignments sit inside the handleChunkMerging callback), so the
      // property access needs the same explicit cast as the finishYielded
      // merge above.
      //
      // 日本語
      // 使用量の結合のために保留した終了チャンクは、末尾の使用量チャンクが届く前にイテレーターが
      // 例外を投げても失われてはならない（例: その末尾があるはずの位置にゲートウェイのエラーフレームが
      // 来た場合）。下流の完全性判定は、完了した回答と切れた回答を区別するために終了理由を基準にするから
      // である。このフラッシュは InvalidStreamError の再送出より下に置く — プロトコルタグ漏洩の
      // ストリームでは配信してはならない — そして、ガード系と StreamContentError の再送出より上に置き、
      // 回復可能なすべてのエラー種別でこれが行われるようにする。上の Stage 2d のフラッシュは中断
      // （yield）する前に `finishYielded` を設定するので、その yield で止まっている間に利用側が
      // このジェネレーターに例外を投げ込んでも、このフラッシュが同じレスポンスを 2 回配信することはない。
      //
      // functionCall を含む保留中の終了は、ユーザーに見えるものが何も配信されていない間だけ保留のままに
      // する: コンバーターは functionCall パートを終了チャンクでしか出さず、ここでそれを解放すると LlmChat の
      // 配信済みフラグ（streamYieldedContentChunk, streamYieldedFunctionCall）が反転し、まさにこの切断を
      // 回復するための通信再送判定（transport replay gate）が閉じてしまう。一度内容が yield されると
      // その判定は既に閉じているので、差し止めても回復にはつながらない — モデルが決めたツール呼び出しを
      // 取り残すだけである: LlmChat には本文はあるが functionCall も終了理由も無いように見え、継続処理が
      // 配信済みの本文の続きから再開する一方、その呼び出しはエラー経路での永続化にもスケジューラーの
      // 修復フローにも届かない。ここで解放すれば、この切断は Anthropic 側の遅延バッチ解放判定と同じ
      // 扱いになる。
      // TypeScript はここで pendingFinishResponse を null に絞り込んでしまう（代入は handleChunkMerging の
      // コールバック内にしかない）ため、プロパティアクセスには上の finishYielded での結合と同じ明示的な
      // キャストが必要になる。
      const parked = pendingFinishResponse as GenerateContentResponse | null;
      const parkedHasToolCall = parked?.candidates?.some((candidate) =>
        candidate.content?.parts?.some((part) => part.functionCall),
      );
      if (
        pendingFinishResponse &&
        !finishYielded &&
        // A cancellation is not a stream failure to recover from: synthesising
        // a delivery here hands the consumer a finish it was never shown, and
        // cancellation persistence keeps whatever the consumer received.
        // Spelled exactly as the PROTOCOL_TAG_LEAK branch below spells it, so
        // one catch does not hold two notions of "aborted".
        // キャンセルは回復すべきストリーム障害ではない: ここで配信を合成すると、利用側に一度も見せて
        // いない終了を渡すことになり、キャンセル時の永続化は利用側が受け取ったものを保存する。
        // 下の PROTOCOL_TAG_LEAK 分岐とまったく同じ書き方にして、1 つの catch に「中断」の概念が
        // 2 つ存在しないようにする。
        request.config?.abortSignal?.aborted !== true &&
        (!parkedHasToolCall || contentYielded)
      ) {
        logPendingProtocolTagSanitized(
          pendingFinishResponse,
          pendingFinishProtocolTagSanitized,
        );
        // `contentYielded` is this pipeline's view of what was delivered, and
        // the consumer can still withhold a chunk it was handed — LlmChat's
        // protocol-tag suppression drops a leading-JSON chunk whole. Tag a
        // released tool call so the send loop, which knows what actually
        // reached the caller, can refuse to let it shut a replay gate that is
        // in fact still open.
        // `contentYielded` はこのパイプラインから見た「配信済み」であり、利用側は渡されたチャンクを
        // まだ差し止めることができる — LlmChat のプロトコルタグ抑制は、先頭が JSON のチャンクを丸ごと
        // 捨てる。解放したツール呼び出しには印を付け、実際に呼び出し元へ届いたものを知っている送信ループが、
        // 実はまだ開いている再送判定をそれによって閉じさせないよう拒否できるようにする。
        if (parkedHasToolCall) {
          markFlushedToolCallPark(pendingFinishResponse);
        }
        // Same invariant as the two normal delivery paths above: no parked
        // finish is handed to the consumer with an unsettled rewrite on it.
        // 上の 2 つの通常配信経路と同じ不変条件: 未確定の書き換えが残ったままの保留終了を利用側に渡さない。
        this.settleParkedTruncationOverride(pendingFinishResponse, context);
        yield pendingFinishResponse;
        finishYielded = true;
      }

      // Re-throw StreamContentError directly so it can be handled by
      // the caller's retry logic (e.g., TPM throttling retry in sendMessageStream)
      // StreamContentError は呼び出し側の再試行ロジック（例: sendMessageStream での TPM スロットリング
      // 再試行）で処理できるよう、そのまま再送出する。
      // 【補足】redactProxyError()（../../utils/runtimeFetchOptions.ts）はエラーのメッセージ/スタック中の
      // プロキシ認証情報を伏せ字にする。
      if (error instanceof StreamContentError) {
        throw redactProxyError(error);
      }

      // Bypass handleError so callers retain the dedicated timeout type and
      // its idle/chunk/lifetime metadata for retry telemetry and diagnostics.
      // Both stream guards share the ETIMEDOUT code and the same retry path
      // (issue #8597).
      // Hoisted above the thinking-tag check: a drip-fed gateway cutting the
      // model mid-`<think>` would otherwise surface the guard's ETIMEDOUT as a
      // PROTOCOL_TAG_LEAK and burn the tag-leak retry budget instead of the
      // transport replay/continuation one the guard error is meant to ride.
      // handleError を経由しないことで、呼び出し側が専用のタイムアウト型と、その idle/chunk/lifetime の
      // メタデータを再試行のテレメトリや診断のために保持できるようにする。2 つのストリームガードは
      // ETIMEDOUT コードと同じ再試行経路を共有する（issue #8597）。
      // 思考タグの判定より上に置いている: 少しずつ滴るゲートウェイがモデルを `<think>` の途中で切ると、
      // そうしなければガードの ETIMEDOUT が PROTOCOL_TAG_LEAK として表面化し、ガードのエラーが本来使う
      // べき通信再送/継続の再試行予算ではなく、タグ漏洩の再試行予算を消費してしまうため。
      // 【補足】ツール呼び出しの引数を受信中に無通信タイムアウトした場合は、そのツール名を付けた
      // 新しい StreamInactivityTimeoutError を作り直して投げる（診断用）。
      if (
        error instanceof StreamInactivityTimeoutError ||
        error instanceof StreamLifetimeExceededError
      ) {
        const isLifetime = error instanceof StreamLifetimeExceededError;
        const toolCallName =
          !finishSeen && error instanceof StreamInactivityTimeoutError
            ? context.toolCallParser?.getIncompleteToolCallName()
            : undefined;
        const timeoutError =
          toolCallName !== undefined &&
          error instanceof StreamInactivityTimeoutError
            ? new StreamInactivityTimeoutError(
                error.idleMs,
                error.chunksReceived,
                error.streamLifetimeMs,
                toolCallName,
              )
            : error;
        debugLogger.warn(
          isLifetime
            ? 'OpenAI stream lifetime cap exceeded'
            : 'OpenAI stream inactivity timeout',
          {
            chunksReceived: error.chunksReceived,
            // Wall clock, labelled apart from the cap so the two numbers in
            // the log reconcile the same way the error message does.
            // 実経過時間（wall clock）。上限値とは別のラベルにして、ログ中の 2 つの数値が
            // エラーメッセージと同じ形で突き合わせられるようにする。
            wallClockMs: error.streamLifetimeMs,
            ...(isLifetime
              ? {
                  maxLifetimeMs: (error as StreamLifetimeExceededError)
                    .maxLifetimeMs,
                }
              : { idleMs: (error as StreamInactivityTimeoutError).idleMs }),
            ...(timeoutError instanceof StreamInactivityTimeoutError &&
              timeoutError.openToolCallName !== undefined && {
                openToolCallName: timeoutError.openToolCallName,
              }),
          },
        );
        throw redactProxyError(timeoutError);
      }

      if (
        context.pendingThinkingTagCandidate?.closingTagName &&
        request.config?.abortSignal?.aborted !== true
      ) {
        context.pendingThinkingTagCandidate = undefined;
        context.pendingUntrustedResponseParts = undefined;
        throw new InvalidStreamError(
          'Model response leaked thinking tags.',
          'PROTOCOL_TAG_LEAK',
        );
      }

      // Use shared error handling logic
      // 共通のエラー処理ロジックを使う
      await this.handleError(error, context, request);
    }
  }

  /**
   * Handle chunk merging for providers that send finishReason and usageMetadata separately.
   *
   * Strategy: When we encounter a finishReason chunk, we hold it and merge all subsequent
   * chunks into it until the stream ends. This ensures the final chunk contains both
   * finishReason and the most up-to-date usage information from any provider pattern.
   *
   * 日本語
   * finishReason と usageMetadata を別々に送るプロバイダーのために、チャンクの結合を扱う。
   *
   * 方針: finishReason を持つチャンクに出会ったらそれを保持し、ストリームが終わるまで後続のチャンクを
   * すべてそこに結合する。これにより、どのプロバイダーのパターンでも、最後のチャンクが finishReason と
   * 最新の使用量情報の両方を持つようになる。
   * 【注意: 実装との差異】実装では、保留中の終了チャンクの後に最初の非終了チャンク（典型的には使用量
   * チャンク）が来た時点で結合して true（yield する）を返す。ストリーム終了まで待つわけではなく、
   * それ以降に届く使用量は呼び出し側（processStreamWithLogging の finishYielded ブロック）が
   * yield 済みのレスポンスに取り込む。
   *
   * @param response Current Gemini response （現在の Gemini 形式レスポンス）
   * @param pendingFinishResponse Finish response currently held for merging （結合のために現在保持している終了レスポンス）
   * @param setPendingFinish Callback to set pending finish response （保留中の終了レスポンスを設定するコールバック）
   * @returns true if the response should be yielded, false if it should be held for merging （yield すべきなら true、結合のため保持すべきなら false）
   */
  private handleChunkMerging(
    response: GenerateContentResponse,
    pendingFinishResponse: GenerateContentResponse | null,
    setPendingFinish: (response: GenerateContentResponse) => void,
  ): boolean {
    const isFinishChunk = response.candidates?.[0]?.finishReason;

    if (isFinishChunk) {
      if (pendingFinishResponse) {
        // Duplicate finish chunk (e.g. from OpenRouter providers that send two
        // finish_reason chunks for tool calls). The first finish response owns
        // the candidates, including functionCall parts. Merge only usageMetadata
        // from later finish chunks.
        // 重複した終了チャンク（例: ツール呼び出し時に finish_reason チャンクを 2 つ送る OpenRouter の
        // プロバイダー）。候補（functionCall パートを含む）は最初の終了レスポンスが持つ。後の終了チャンク
        // からは usageMetadata（と modelVersion）だけを結合する。
        if (response.usageMetadata) {
          pendingFinishResponse.usageMetadata = response.usageMetadata;
        }
        if (response.modelVersion) {
          pendingFinishResponse.modelVersion = response.modelVersion;
        }
        setPendingFinish(pendingFinishResponse);
      } else {
        // This is a finish reason chunk
        // これは終了理由のチャンク
        setPendingFinish(response);
      }
      return false; // Don't yield yet, wait for potential subsequent chunks to merge （まだ yield せず、結合しうる後続チャンクを待つ）
    } else if (pendingFinishResponse) {
      // We have a pending finish chunk, merge this chunk's data into it
      // 保留中の終了チャンクがあるので、このチャンクのデータをそこに結合する
      const mergedResponse = new GenerateContentResponse();

      // Keep the finish reason from the previous chunk
      // 前のチャンクの終了理由（候補）を維持する
      mergedResponse.candidates = pendingFinishResponse.candidates;

      // Merge usage metadata if this chunk has it
      // このチャンクが使用量メタデータを持っていれば結合する
      if (response.usageMetadata) {
        mergedResponse.usageMetadata = response.usageMetadata;
      } else {
        mergedResponse.usageMetadata = pendingFinishResponse.usageMetadata;
      }

      // Copy other essential properties from the current response
      // その他の必要なプロパティを現在のレスポンスからコピーする（無ければ保留中のものを使う）
      mergedResponse.responseId =
        response.responseId || pendingFinishResponse.responseId;
      mergedResponse.createTime =
        response.createTime || pendingFinishResponse.createTime;
      mergedResponse.modelVersion =
        response.modelVersion || pendingFinishResponse.modelVersion;
      mergedResponse.promptFeedback =
        response.promptFeedback || pendingFinishResponse.promptFeedback;

      setPendingFinish(mergedResponse);
      return true; // Yield the merged response （結合したレスポンスを yield する）
    }

    // Normal chunk
    // 通常のチャンク
    return true;
  }

  /**
   * Settle a finish_reason rewrite the converter parked for want of usage
   * evidence, immediately before the parked finish response is delivered.
   *
   * The pipeline requests `stream_options.include_usage`, and under that
   * convention the chunk carrying `finish_reason` reports no usage — the
   * totals arrive on a later `choices: []` chunk, which handleChunkMerging
   * folds into the parked finish response and only then releases. That merge
   * is therefore the first point at which the rewrite can be corroborated, and
   * it happens before the yield, so the consumer only ever observes the
   * settled reason (QwenLM/qwen-code#12970).
   *
   * Downgrade-only and one-shot: the parked verdict is consumed here, and the
   * candidate is touched only while it still reads MAX_TOKENS, so a
   * provider-reported `length` is never rewritten.
   *
   * 日本語
   * 使用量の証拠が無いためにコンバーターが保留した finish_reason の書き換えを、保留中の終了レスポンスを
   * 配信する直前に確定させる。
   *
   * パイプラインは `stream_options.include_usage` を要求しており、その規約では `finish_reason` を持つ
   * チャンクは使用量を報告しない — 合計は後続の `choices: []` チャンクで届き、handleChunkMerging が
   * それを保留中の終了レスポンスに畳み込んでから初めて解放する。したがってその結合が、書き換えを
   * 裏付けられる最初の時点であり、それは yield の前に起きるので、利用側は確定後の理由しか目にしない
   * （QwenLM/qwen-code#12970）。
   *
   * 格下げのみ・一度きり: 保留された判定はここで消費され、候補はまだ MAX_TOKENS である間だけ変更される
   * ので、プロバイダーが報告した `length` が書き換えられることはない。
   *
   * 【補足】具体例: 出力トークン数（candidatesTokenCount）が上限（maxOutputTokens）× 閾値比率
   * （converter.ts の TRUNCATION_COMPLETION_TOKEN_RATIO_THRESHOLD）に届いていなければ
   * 「上限による打ち切り」は否定（disproved）され、finishReason を保留時の元の理由に戻す。
   */
  private settleParkedTruncationOverride(
    response: GenerateContentResponse,
    context: RequestContext,
  ): void {
    const parked = context.pendingTruncationOverride;
    if (!parked) {
      return;
    }
    context.pendingTruncationOverride = undefined;
    const candidate = response.candidates?.[0];
    if (!candidate || candidate.finishReason !== FinishReason.MAX_TOKENS) {
      return;
    }
    const verdict = corroborateTruncationFromCompletionTokens(
      response.usageMetadata?.candidatesTokenCount,
      context.maxOutputTokens,
    );
    if (verdict === 'disproved') {
      candidate.finishReason = parked.finishReason;
      // Same withdrawal as the converter's immediate `disproved` branch, only
      // decided here because the usage totals arrived after the finish chunk.
      // The arguments were unterminated — that is why an override was parked
      // at all — so the guard has to stay armed through the downgrade.
      // コンバーターの即時 `disproved` 分岐と同じ取り下げ処理で、使用量の合計が終了チャンクの後に
      // 届いたためにここで判断しているだけである。引数は終端していなかった — そもそもそれが書き換えを
      // 保留した理由である — ので、格下げ後もガード（引数不完全の印）は有効なままにしておく必要がある。
      markToolCallArgumentsIncomplete(candidate.content?.parts);
    }
    debugLogger.debug('Settled a parked truncation override', {
      candidatesTokenCount:
        response.usageMetadata?.candidatesTokenCount ?? null,
      maxOutputTokens: context.maxOutputTokens ?? null,
      verdict,
      downgraded: verdict === 'disproved',
      from: FinishReason.MAX_TOKENS,
      to: candidate.finishReason,
    });
  }

  // 【補足】送信する OpenAI 形式リクエストを組み立てる中心メソッド。手順:
  // 1. モデルの推論能力（reasoningCapabilities）を解決し、Gemini 形式の contents を OpenAI の messages に変換
  //    （./converter.ts の convertLlmRequestToOpenAI）
  // 2. サンプリング設定（buildGenerateContentConfig）・構造化出力（buildResponseFormat）・stream 指定を付与
  // 3. 推論（reasoning）設定を注入し、モデルの能力に合わせて変換（applyConfiguredReasoningEffort）
  // 4. ツール定義と tool_choice を付与
  // 5. プロバイダー固有の整形（provider.buildRequest）と公式 OpenAI のプロンプトキャッシュ
  // 6. 思考無効化時は、ベンダーごとの「無効化」形式（enable_thinking: false 等）に揃える
  // 7. 以降（この下）で出力上限 max_tokens の最終調整などを行う
  // 呼び出し元: executeWithErrorHandling()。
  private async buildRequest(
    request: PromptCacheSharingParameters,
    userPromptId: string,
    context: RequestContext,
    isStreaming: boolean,
  ): Promise<OpenAI.Chat.ChatCompletionCreateParams> {
    const reasoningCapabilities = resolveReasoningForModel(
      this.config.cliConfig,
      this.contentGeneratorConfig,
      context.model,
    );
    const convertedMessages = OpenAIContentConverter.convertLlmRequestToOpenAI(
      request,
      context,
    );
    const messages =
      reasoningCapabilities?.profile === 'deepseek-openai'
        ? convertedMessages.map(ensureReasoningContentOnAssistantMessage)
        : convertedMessages;

    // Apply provider-specific enhancements
    // プロバイダー固有の拡張を適用する
    // 【注意: 実装との差異】ここで行っているのは共通の基本リクエストの組み立てで、プロバイダー固有の
    // 整形は下の this.config.provider.buildRequest() で行われる。
    let baseRequest: OpenAI.Chat.ChatCompletionCreateParams = {
      messages,
      ...this.buildGenerateContentConfig({ ...request, model: context.model }),
      ...this.buildResponseFormat(request),
      model: context.model,
    };

    if (isStreaming) {
      (
        baseRequest as unknown as OpenAI.Chat.ChatCompletionCreateParamsStreaming
      ).stream = true;
      baseRequest.stream_options = { include_usage: true };
    } else {
      // Explicit false required: some gateways default to SSE when the field is absent.
      // 明示的な false が必要: 一部のゲートウェイはこのフィールドが無いと SSE を既定にするため。
      (
        baseRequest as unknown as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming
      ).stream = false;
    }

    const effectiveReasoning = getEffectiveReasoning(
      { ...this.contentGeneratorConfig, model: context.model },
      reasoningCapabilities,
    );
    // An inferred nested default must not compete with an explicit flat tier.
    // Undeclared DeepSeek still needs the default to emit its non-effort field;
    // its profile flattener removes the temporary nested object.
    // 推定されたネスト形式の既定値（reasoning オブジェクト）が、明示的なフラット形式の段階と競合しては
    // ならない。宣言の無い DeepSeek は、努力度以外のフィールドを出すためにまだ既定値を必要とする。
    // その一時的なネストオブジェクトはプロファイルの平坦化処理が取り除く。
    if (
      reasoningCapabilities &&
      !('reasoning' in baseRequest) &&
      effectiveReasoning &&
      (!this.hasExplicitOpenRouterEffort(context.model) ||
        (resolveReasoningDeclaration(
          this.config.cliConfig,
          this.contentGeneratorConfig,
          context.model,
        ) === undefined &&
          getBuiltinDeepSeekReasoning({
            ...this.contentGeneratorConfig,
            model: context.model,
          }) !== undefined)) &&
      request.config?.thinkingConfig?.includeThoughts !== false
    ) {
      baseRequest = {
        ...baseRequest,
        reasoning: effectiveReasoning,
      } as unknown as OpenAI.Chat.ChatCompletionCreateParams;
    }
    // A `reasoning` object the user put in `samplingParams` ships verbatim (the
    // contract `clampConfiguredReasoningEffort` keeps), so the capability
    // mapping must leave it for the provider hook to translate.
    // ユーザーが `samplingParams` に入れた `reasoning` オブジェクトはそのまま送られる
    // （`clampConfiguredReasoningEffort` が守る契約）。そのため能力に基づく変換はそれに手を付けず、
    // 変換はプロバイダーのフックに任せなければならない。
    if (
      this.contentGeneratorConfig.samplingParams?.['reasoning'] === undefined &&
      ((!reasoningCapabilities?.profile &&
        !getBuiltinDeepSeekReasoning({
          ...this.contentGeneratorConfig,
          model: context.model,
        })) ||
        this.contentGeneratorConfig.extra_body?.['reasoning'] === undefined) &&
      (reasoningCapabilities?.profile ||
        !isOpenRouterHostname(this.contentGeneratorConfig))
    ) {
      baseRequest = applyConfiguredReasoningEffort(
        baseRequest,
        reasoningCapabilities,
      );
    }

    // Add tools if present and non-empty.
    // Some providers reject tools: [] (empty array), so skip when there are no tools.
    // ツールがあり、かつ空でなければ追加する。
    // 一部のプロバイダーは tools: []（空配列）を拒否するので、ツールが無い場合は省く。
    if (request.config?.tools && request.config.tools.length > 0) {
      baseRequest.tools = await OpenAIContentConverter.convertLlmToolsToOpenAI(
        request.config.tools,
        this.contentGeneratorConfig.schemaCompliance ?? 'auto',
        DashScopeOpenAICompatibleProvider.isDashScopeProvider({
          ...this.contentGeneratorConfig,
          baseUrl: this.client.baseURL,
        }),
      );

      // Map Gemini-style toolConfig.functionCallingConfig.mode to OpenAI's
      // tool_choice so structured side queries (e.g. the AUTO-mode
      // classifier's respond_in_schema) can force the model to emit a tool
      // call instead of free-texting. Without this, thinking-heavy models
      // may consume the tiny output budget on reasoning and skip the tool.
      // Gemini 形式の toolConfig.functionCallingConfig.mode を OpenAI の tool_choice に対応付け、
      // 構造化された副問い合わせ（例: AUTO モード分類器の respond_in_schema）でモデルに自由文ではなく
      // ツール呼び出しを強制できるようにする。これが無いと、思考の多いモデルは小さな出力予算を推論で
      // 使い切り、ツールを呼ばないことがある。（ANY → 'required'、NONE → 'none'）
      const fcMode = request.config?.toolConfig?.functionCallingConfig?.mode;
      if (fcMode === 'ANY') {
        (baseRequest as unknown as Record<string, unknown>)['tool_choice'] =
          'required';
      } else if (fcMode === 'NONE') {
        (baseRequest as unknown as Record<string, unknown>)['tool_choice'] =
          'none';
      }
    }

    // Let provider enhance the request (e.g., add metadata, cache control)
    // プロバイダーにリクエストを拡張させる（例: メタデータやキャッシュ制御の付与）
    // 【補足】第 3 引数は最後のメッセージ末尾の再添付ブロック数（DashScope がキャッシュの区切り位置に使う）。
    // その後、Kimi K3 のプレースホルダー reasoning_effort の削除と、公式 OpenAI 向けプロンプトキャッシュ
    // （./prefix-caching.ts。キャッシュキーの区切りに現在のエージェント ID を使う）を適用する。
    let providerRequest = this.config.provider.buildRequest(
      baseRequest,
      userPromptId,
      trailingReattachPartCount(request.contents),
    );
    if (
      reasoningCapabilities?.profile === 'openai-reasoning' &&
      getBuiltinKimiK3Reasoning({
        ...this.contentGeneratorConfig,
        model: context.model,
      }) &&
      'reasoning' in providerRequest &&
      isReasoningEffortPlaceholder(providerRequest.reasoning_effort)
    ) {
      delete providerRequest.reasoning_effort;
    }
    if (
      this.contentGeneratorConfig.enableCacheControl !== false &&
      isOfficialOpenAIEndpoint(this.contentGeneratorConfig)
    ) {
      providerRequest = applyOfficialOpenAIPromptCaching(
        providerRequest,
        this.config.cliConfig.getSessionId?.(),
        request.promptCacheSharing === true,
        isInForkExecution() ? undefined : (getCurrentAgentId() ?? undefined),
      );
    }

    // Reasoning is disabled when either:
    //   - the per-request opt-out is set (forked queries for suggestions),
    //   - the config-level opt-out is set (`reasoning: false`).
    // In both cases we want the wire shape to actually disable thinking,
    // not just remove the effort knob — otherwise providers whose default
    // is "thinking enabled" (DeepSeek V4+, qwen3) keep paying thinking
    // latency/cost.
    //
    // Exception: `thinkingMandatory` marks models that reject
    // `enable_thinking: false` with a 400 (e.g. qwen3.8-max-preview on
    // DashScope Token Plan gateways — set by the preset, or by users via
    // model generation config). For these, never emit the disable on the
    // wire: a "disabled" shape is a guaranteed request failure, so the flag
    // also overrides the config-level `reasoning: false` opt-out.
    //
    // 日本語
    // 推論は次のいずれかのときに無効になる:
    //   - リクエスト単位のオプトアウトが設定されている（候補提案用のフォークした問い合わせ）
    //   - 設定レベルのオプトアウトが設定されている（`reasoning: false`）
    // どちらの場合も、努力度のノブを取り除くだけでなく、ワイヤ形式で実際に思考を無効化したい —
    // そうしないと、既定が「思考有効」のプロバイダー（DeepSeek V4+、qwen3）は思考の遅延とコストを
    // 払い続けることになる。
    //
    // 例外: `thinkingMandatory` は `enable_thinking: false` を 400 で拒否するモデルを示す（例: DashScope
    // Token Plan ゲートウェイ上の qwen3.8-max-preview — プリセット、またはユーザーがモデル生成設定で指定）。
    // これらには無効化をワイヤに出さない: 「無効」の形は確実にリクエスト失敗になるので、このフラグは
    // 設定レベルの `reasoning: false` オプトアウトにも優先する。
    // 【補足】以下、推論プロファイルがある場合は profileReasoning(profile, false) で無効化形式を作り、
    // プロファイルが無い場合は Qwen/DashScope/GPT/DeepSeek/OpenRouter ごとの無効化形式を個別に付ける。
    const model = (context.model ?? '').toLowerCase();
    const isDashScope = DashScopeOpenAICompatibleProvider.isDashScopeProvider(
      this.contentGeneratorConfig,
    );
    const explicitThinkingMandatory =
      reasoningCapabilities?.canDisable === false ||
      this.requiresThinking(model);
    const profile = reasoningCapabilities?.profile;
    const thinkingMandatory =
      explicitThinkingMandatory ||
      (!profile &&
        getGptReasoningCapabilities(model)?.thinkingMandatory === true);
    const reasoningDisabled =
      request.config?.thinkingConfig?.includeThoughts === false ||
      this.contentGeneratorConfig.reasoning === false;
    if (
      (profile === 'openai-effort' || profile === 'dashscope-effort') &&
      isReasoningEffortPlaceholder(providerRequest.reasoning_effort) &&
      effectiveReasoning &&
      this.contentGeneratorConfig.samplingParams?.['reasoning'] === undefined &&
      this.contentGeneratorConfig.extra_body?.['reasoning'] === undefined
    )
      providerRequest.reasoning_effort =
        effectiveReasoning.effort as typeof providerRequest.reasoning_effort;
    if (reasoningDisabled && profile) {
      const typed = providerRequest as unknown as Record<string, unknown>;
      if (
        !thinkingMandatory ||
        request.config?.thinkingConfig?.includeThoughts === false
      ) {
        delete typed['reasoning'];
        delete typed['reasoning_effort'];
      }
      if (!thinkingMandatory) {
        if (isDashScope && profile === 'dashscope-effort') {
          delete typed['thinking_budget'];
          delete typed['enable_thinking'];
        }
        const template = asObject(typed['chat_template_kwargs']);
        Object.assign(
          typed,
          profileReasoning(profile, false, reasoningCapabilities?.disableField),
        );
        if (profile === 'qwen-chat-template') {
          delete typed['enable_thinking'];
          typed['chat_template_kwargs'] = {
            ...template,
            enable_thinking: false,
          };
        } else if (reasoningCapabilities?.disableField === 'enable_thinking') {
          delete typed['reasoning_effort'];
          typed['enable_thinking'] = false;
        }
      }
    } else if (reasoningDisabled) {
      const typed = providerRequest as unknown as Record<string, unknown>;
      // Provider buildRequest doesn't auto-inject `enable_thinking`, so a
      // guarded `in typed` check would never fire for default qwen3 configs.
      // Hostname + model-name gate avoids leaking this qwen-specific field
      // to non-qwen routings on the same DashScope hostname (GLM uses
      // `extra_body.thinking.enabled`, DeepSeek-on-DashScope uses
      // `thinking: { type: 'disabled' }`; sending `enable_thinking` to them
      // is at best a no-op, at worst forwarded upstream and rejected).
      //
      // Gate on the *wire* model (`context.model`, i.e.
      // `request.model || contentGeneratorConfig.model` — the same value
      // baseRequest.model is built from above), not on the config model. A
      // request-level model override would otherwise desync the gate from
      // what actually ships: a qwen config with a non-qwen request model
      // would leak the field, and a non-qwen config with a qwen request
      // model would miss the disable signal (the regression).
      //
      // 日本語
      // プロバイダーの buildRequest は `enable_thinking` を自動で注入しないので、`in typed` で守る判定では
      // 既定の qwen3 設定に対して決して発火しない。ホスト名＋モデル名で判定することで、同じ DashScope
      // ホスト上の qwen 以外のルートにこの qwen 固有フィールドが漏れるのを防ぐ（GLM は
      // `extra_body.thinking.enabled`、DashScope 上の DeepSeek は `thinking: { type: 'disabled' }` を使う。
      // それらに `enable_thinking` を送っても良くて無意味、悪ければ上流に転送されて拒否される）。
      //
      // 設定のモデルではなく *ワイヤ上の* モデル（`context.model`、つまり
      // `request.model || contentGeneratorConfig.model` — 上で baseRequest.model を作ったのと同じ値）で
      // 判定する。リクエスト単位でモデルを上書きすると、そうしなければ判定が実際に送られるものとずれる:
      // qwen の設定で qwen 以外のリクエストモデルならフィールドが漏れ、qwen 以外の設定で qwen の
      // リクエストモデルなら無効化の合図が抜ける（これが回帰（regression）の原因だった）。
      if (!thinkingMandatory && isQwenFamilyWireModel(model)) {
        if (isDashScope) {
          if (isTieredEffortWireModel(model, reasoningCapabilities)) {
            // The tier-native family reads reasoning_effort, not the
            // boolean: emit the canonical disable in the knob it reads
            // (the strip below preserves 'none'). Drop a user-supplied
            // thinking_budget too — DashScope rejects it alongside
            // reasoning_effort.
            // 段階式努力度にネイティブ対応したファミリーは真偽値ではなく reasoning_effort を読む:
            // そのモデルが読むノブで正規の無効化（'none'）を出す（下の除去処理は 'none' を残す）。
            // ユーザー指定の thinking_budget も削除する — DashScope は reasoning_effort と同時指定されると拒否する。
            delete typed['enable_thinking'];
            delete typed['thinking_budget'];
            typed['reasoning_effort'] = 'none';
          } else {
            typed['enable_thinking'] = false;
          }
        } else {
          // Non-DashScope OpenAI-compatible servers (vLLM, SGLang, ...) render
          // the model's chat template server-side and read the thinking switch
          // from `chat_template_kwargs`, not a top-level `enable_thinking`
          // (which they silently ignore). Send it there so hybrid qwen models
          // actually stop emitting <think> when reasoning is disabled — e.g.
          // the auto-mode permission classifier's short structured-output
          // calls, which otherwise spend their small token budget on thinking
          // and fail closed. Servers that don't recognise `chat_template_kwargs`
          // ignore the unknown field, so the switch is a harmless no-op there.
          //
          // Drop any top-level `enable_thinking` a provider preset injected via
          // extra_body (provider-config.ts emits it for models configured with
          // `enableThinking: true`): leaving it would contradict the
          // `chat_template_kwargs` opt-out on servers that honour both, and
          // keeps this path from leaking the qwen-specific field top-level.
          //
          // 日本語
          // DashScope 以外の OpenAI 互換サーバー（vLLM, SGLang など）は、モデルのチャットテンプレートを
          // サーバー側で描画し、思考の切り替えをトップレベルの `enable_thinking`（黙って無視される）ではなく
          // `chat_template_kwargs` から読む。そこに送ることで、推論を無効にしたときにハイブリッドな qwen
          // モデルが実際に <think> を出すのをやめる — 例: auto モードの権限分類器の短い構造化出力呼び出しは、
          // そうしないと小さなトークン予算を思考に使い果たし、安全側に失敗（fail closed）してしまう。
          // `chat_template_kwargs` を認識しないサーバーは未知のフィールドを無視するので、そこでは無害な
          // 何もしない操作になる。
          //
          // プロバイダーのプリセットが extra_body 経由で注入したトップレベルの `enable_thinking` は削除する
          // （provider-config.ts は `enableThinking: true` で設定されたモデルにそれを出力する）: 残すと、
          // 両方を解釈するサーバーで `chat_template_kwargs` のオプトアウトと矛盾し、この経路から qwen 固有の
          // フィールドをトップレベルに漏らすことにもなる。
          delete typed['enable_thinking'];
          const existing = (typed['chat_template_kwargs'] ?? {}) as Record<
            string,
            unknown
          >;
          typed['chat_template_kwargs'] = {
            ...existing,
            enable_thinking: false,
          };
        }
      }
      if (!thinkingMandatory) {
        if (reasoningCapabilities?.disableField === 'reasoning_effort') {
          delete typed['enable_thinking'];
          delete typed['thinking_budget'];
          typed['reasoning_effort'] = 'none';
        } else if (reasoningCapabilities?.disableField === 'enable_thinking') {
          typed['enable_thinking'] = false;
        }
      }
      // Strip reasoning config — extra_body could inject it, overriding
      // buildReasoningConfig's decision to return {} for disabled thinking.
      // The provider hook (e.g. DeepSeekOpenAICompatibleProvider.buildRequest
      // → translateReasoningEffort) runs earlier in this same pass and may
      // have flattened the nested `reasoning` into a top-level
      // `reasoning_effort`, so we strip both shapes here.
      // 推論設定を除去する — extra_body がそれを注入して、思考無効時に {} を返すという
      // buildReasoningConfig の判断を上書きしうるため。プロバイダーのフック（例:
      // DeepSeekOpenAICompatibleProvider.buildRequest → translateReasoningEffort）は同じ処理の中でより前に
      // 実行され、ネストした `reasoning` をトップレベルの `reasoning_effort` に平坦化している可能性があるので、
      // ここでは両方の形を除去する（ただし正規の無効化値 'none' は残す）。
      // 【注意: 実装との差異】translateReasoningEffort という関数は現在のコードベースに存在しない。
      // 現在 DeepSeek の平坦化を行うのは ../deepseek-reasoning.ts の applyDeepSeekReasoningEffort。
      if ('reasoning' in typed) {
        delete typed['reasoning'];
      }
      if ('reasoning_effort' in typed && typed['reasoning_effort'] !== 'none') {
        delete typed['reasoning_effort'];
      }
      const gptReasoning = getGptReasoningCapabilities(model);
      if (
        gptReasoning &&
        !reasoningCapabilities &&
        !gptReasoning.thinkingMandatory &&
        !thinkingMandatory &&
        !isOpenRouterHostname(this.contentGeneratorConfig)
      ) {
        typed['reasoning_effort'] = 'none';
      }
      // DeepSeek V4+ defaults `thinking.type` to `'enabled'`, so removing
      // the effort knob alone leaves thinking on. Emit the explicit
      // `thinking: { type: 'disabled' }` shape from DeepSeek's API spec.
      // Hostname-gated: self-hosted DeepSeek (sglang/vllm) or older
      // DeepSeek versions may not accept the V4 thinking parameter, so
      // we don't push it there. See https://api-docs.deepseek.com/.
      // DeepSeek V4+ は `thinking.type` の既定が `'enabled'` なので、努力度のノブを取り除くだけでは
      // 思考が有効なまま残る。DeepSeek の API 仕様にある明示的な `thinking: { type: 'disabled' }` の形を出す。
      // ホスト名で判定する: セルフホストの DeepSeek（sglang/vllm）や古い DeepSeek のバージョンは V4 の
      // thinking パラメータを受け付けない可能性があるので、そこには送らない（上記 URL 参照）。
      // 【補足】推論能力の disableField が 'thinking' と宣言されているモデルにも送る。
      if (
        isDeepSeekHostname(this.contentGeneratorConfig) ||
        reasoningCapabilities?.disableField === 'thinking'
      ) {
        typed['thinking'] = { type: 'disabled' };
      }
      // OpenRouter's thinking switch is the provider-level `reasoning`
      // parameter (`reasoning: { enabled: false }`, see
      // https://openrouter.ai/docs/features/reasoning-tokens). The shapes
      // emitted above are ignored by the gateway, and the strip just above
      // removes any `reasoning` object a provider hook injected — so
      // thinking-capable models routed through OpenRouter keep thinking on.
      // That breaks the AUTO-mode classifier's stage-1 side query (#9757):
      // the 256-token budget is spent on reasoning, the forced
      // respond_in_schema tool call never ships, and the classifier
      // fail-closes. Must be emitted after the strip, which runs later
      // than the provider buildRequest hook.
      //
      // Provider-level, not model-family-gated: unlike `enable_thinking`
      // (a qwen-family wire field that leaks upstream on non-qwen
      // routings), `reasoning` is an OpenRouter API parameter the gateway
      // applies to whatever model supports it. `thinkingMandatory` models
      // stay exempt: a disable shape they reject would be a guaranteed
      // request failure.
      //
      // 日本語
      // OpenRouter の思考の切り替えは、プロバイダーレベルの `reasoning` パラメータ
      // （`reasoning: { enabled: false }`、上記 URL 参照）である。上で出した形はゲートウェイに無視され、
      // すぐ上の除去処理はプロバイダーのフックが注入した `reasoning` オブジェクトを取り除くので —
      // OpenRouter 経由の思考対応モデルは思考が有効なままになる。これは AUTO モード分類器の第 1 段階の
      // 副問い合わせを壊す（#9757）: 256 トークンの予算が推論に使われ、強制した respond_in_schema の
      // ツール呼び出しが送られず、分類器が安全側に失敗する。プロバイダーの buildRequest フックより後に
      // 実行される除去処理の、さらに後で出さなければならない。
      //
      // モデルファミリーではなくプロバイダーレベルで判定する: `enable_thinking`（qwen 以外のルートでは
      // 上流に漏れる qwen ファミリーのワイヤフィールド）と違い、`reasoning` はゲートウェイが対応する
      // あらゆるモデルに適用する OpenRouter の API パラメータである。`thinkingMandatory` のモデルは
      // 例外のままにする: 拒否される無効化の形を送れば確実にリクエストが失敗するため。
      if (
        !thinkingMandatory &&
        isOpenRouterHostname(this.contentGeneratorConfig)
      ) {
        typed['reasoning'] = { enabled: false };
      }
    }

    if (reasoningDisabled && !thinkingMandatory) {
      const typed = providerRequest as unknown as Record<string, unknown>;
      // User `extra_body` can explicitly enable thinking on custom/non-Qwen
      // gateways (e.g. `enable_thinking: true`). If an earlier branch already
      // emitted a gateway-native disable switch, drop the contradicting opt-in
      // instead of sending both; otherwise flip explicit opt-ins to false
      // without inventing the field on endpoints that never declared it.
      // ユーザーの `extra_body` は、カスタム/Qwen 以外のゲートウェイで思考を明示的に有効化できる
      // （例: `enable_thinking: true`）。前の分岐が既にゲートウェイ固有の無効化スイッチを出していれば、
      // 両方を送るのではなく矛盾するオプトインを削除する。そうでなければ、明示的なオプトインを false に
      // 反転させる（そのフィールドを宣言していないエンドポイントに新たに作り出すことはしない）。
      // 【補足】chat_template_kwargs.enable_thinking にも同じ処理を行う。
      const hasNativeDisable =
        typed['reasoning_effort'] === 'none' ||
        asObject(typed['reasoning'])?.['enabled'] === false ||
        asObject(typed['thinking'])?.['type'] === 'disabled';
      if (typed['enable_thinking'] === true) {
        if (hasNativeDisable) {
          delete typed['enable_thinking'];
        } else {
          typed['enable_thinking'] = false;
        }
      }
      const chatTemplateKwargs = asObject(typed['chat_template_kwargs']);
      if (chatTemplateKwargs?.['enable_thinking'] === true) {
        if (hasNativeDisable) {
          const { enable_thinking: _dropped, ...rest } = chatTemplateKwargs;
          if (Object.keys(rest).length === 0) {
            delete typed['chat_template_kwargs'];
          } else {
            typed['chat_template_kwargs'] = rest;
          }
        } else {
          typed['chat_template_kwargs'] = {
            ...chatTemplateKwargs,
            enable_thinking: false,
          };
        }
      }
    }

    // 【補足】思考必須モデルでは、どこから来たものであれ「無効化」の形
    // （enable_thinking: false / reasoning_effort: 'none' / thinking.type: 'disabled' /
    // chat_template_kwargs.enable_thinking: false）をすべて取り除く（送ると 400 になるため）。
    if (thinkingMandatory) {
      const typed = providerRequest as unknown as Record<string, unknown>;
      if (typed['enable_thinking'] === false) {
        delete typed['enable_thinking'];
      }
      // `reasoning_effort: 'none'` is the tiered family's canonical disable
      // shape (the provider canonicalizes the extra_body escape hatch into
      // it); a thinking-mandatory model rejects it like the boolean shapes.
      // `reasoning_effort: 'none'` は段階式ファミリーの正規の無効化の形である（プロバイダーは extra_body の
      // 逃げ道をこの形に正規化する）。思考必須モデルは真偽値の形と同様にこれも拒否する。
      if (typed['reasoning_effort'] === 'none') {
        delete typed['reasoning_effort'];
      }
      const thinking = asObject(typed['thinking']);
      if (thinking?.['type'] === 'disabled') {
        const remaining = { ...thinking };
        delete remaining['type'];
        if (Object.keys(remaining).length > 0) typed['thinking'] = remaining;
        else delete typed['thinking'];
      }
      const chatTemplateKwargs = typed['chat_template_kwargs'] as
        | Record<string, unknown>
        | undefined;
      if (chatTemplateKwargs?.['enable_thinking'] === false) {
        const remaining = { ...chatTemplateKwargs };
        delete remaining['enable_thinking'];
        if (Object.keys(remaining).length > 0) {
          typed['chat_template_kwargs'] = remaining;
        } else {
          delete typed['chat_template_kwargs'];
        }
      }
    }

    const typed = providerRequest as unknown as Record<string, unknown>;
    const reasoningEffort = typed['reasoning_effort'];
    const thinkingBudget = typed['thinking_budget'];
    // DashScope rejects forced tool selection while thinking is enabled
    // ("The tool_choice parameter does not support being set to required or
    // object in thinking mode"). Both field clauses are family-gated like
    // the disable path above: `enable_thinking` and `reasoning_effort` are
    // qwen thinking switches, but on non-qwen models sharing the endpoint
    // they are opaque parameters that do not put the request in thinking
    // mode (GLM reads `thinking.enabled`, DeepSeek `thinking.type`), and
    // dropping `required` there only degrades their forced-tool side
    // queries. `explicitThinkingMandatory` stays ungated: it is explicit
    // "thinking is on" knowledge, model-agnostic by design.
    // DashScope は思考が有効な間はツールの強制選択を拒否する（"The tool_choice parameter does not support
    // being set to required or object in thinking mode"）。2 つのフィールド条件は上の無効化経路と同様に
    // ファミリーで判定する: `enable_thinking` と `reasoning_effort` は qwen の思考スイッチだが、同じ
    // エンドポイントを共有する qwen 以外のモデルでは、リクエストを思考モードにしない不透明なパラメータで
    // あり（GLM は `thinking.enabled`、DeepSeek は `thinking.type` を読む）、そこで `required` を落とすと
    // それらのツール強制の副問い合わせを劣化させるだけになる。`explicitThinkingMandatory` は判定対象外の
    // ままにする: それは明示的な「思考は有効」という知識であり、設計上モデルに依存しない。
    if (
      isDashScope &&
      typed['tool_choice'] === 'required' &&
      (explicitThinkingMandatory ||
        (isQwenFamilyWireModel(model) &&
          (typed['enable_thinking'] === true ||
            (thinkingBudget != null && typed['enable_thinking'] !== false) ||
            (typeof reasoningEffort === 'string' &&
              reasoningEffort !== 'none'))))
    ) {
      debugLogger.debug(
        'DashScope: dropping tool_choice=required while thinking is enabled',
        { model, reasoningEffort, thinkingBudget, explicitThinkingMandatory },
      );
      delete typed['tool_choice'];
    }

    // The subscription gateway uses budget fields, including after the generic
    // Qwen disable path above has selected a chat-template switch.
    // サブスクリプションのゲートウェイは予算フィールド（enable_thinking + thinking_budget）を使う。
    // 上の汎用的な Qwen の無効化経路がチャットテンプレートのスイッチを選んだ後でも同様である。
    // 【補足】authType が 'qwen-subscription' のときだけ、reasoning / reasoning_effort / chat_template_kwargs の
    // 思考スイッチを取り除き、enable_thinking と（努力度から換算した）thinking_budget に置き換える。
    if (
      this.contentGeneratorConfig.authType === 'qwen-subscription' &&
      (reasoningDisabled || effectiveReasoning !== undefined)
    ) {
      delete typed['reasoning'];
      delete typed['reasoning_effort'];
      const template = asObject(typed['chat_template_kwargs']);
      if (template && 'enable_thinking' in template) {
        const { enable_thinking: _enableThinking, ...rest } = template;
        if (Object.keys(rest).length) typed['chat_template_kwargs'] = rest;
        else delete typed['chat_template_kwargs'];
      }
      const enabled =
        thinkingMandatory ||
        (!reasoningDisabled && typed['enable_thinking'] !== false);
      typed['enable_thinking'] = enabled;
      if (!enabled) {
        delete typed['thinking_budget'];
      } else if (
        effectiveReasoning &&
        effectiveReasoning.effort &&
        typed['thinking_budget'] === undefined
      ) {
        // qwen4-max's thinking_budget ladder differs from qwen3.8: the server
        // maps 1-4096->low, 4097-131072->high, 131073-262144->xhigh. Scoped to
        // qwen4-max so other qwen4* and qwen3.8 subscription models keep their
        // shipped budget table.
        // qwen4-max の thinking_budget の段階は qwen3.8 と異なる: サーバーは 1〜4096 → low、
        // 4097〜131072 → high、131073〜262144 → xhigh に対応付ける。qwen4-max に限定し、他の qwen4* や
        // qwen3.8 のサブスクリプションモデルは出荷時の予算表を維持する。
        // 【補足】`{...}[effort]` はオブジェクトリテラルをその場で作ってキーで引く書き方（Map の即時参照に相当）。
        typed['thinking_budget'] = model.startsWith('qwen4-max')
          ? {
              low: 4096,
              medium: 131072,
              high: 131072,
              xhigh: 262144,
              max: 262144,
            }[effectiveReasoning.effort]
          : {
              low: 4096,
              medium: 16384,
              high: 32768,
              xhigh: 32768,
              max: 32768,
            }[effectiveReasoning.effort];
      }
    }

    // qwen4-max caps non-thinking output at 131,072 tokens (thinking mode
    // allows 262,144). The auto budget is sized for thinking mode and exempt
    // from the flat output ceiling, so once thinking is disabled a short-prompt
    // request would otherwise ship max_tokens=262,144 and exceed the
    // non-thinking range (400). Clamp it here, where the disable shape is final
    // (the provider's own cap runs before this reasoning shaping). Gate on the
    // final wire shape, not the endpoint: the subscription gateway is not
    // DashScope-detected yet ships enable_thinking:false through this same
    // path, and generic hosts disable via chat_template_kwargs instead, so
    // the clamp stays off there.
    // qwen4-max は非思考時の出力を 131,072 トークンに制限する（思考モードでは 262,144 まで可）。自動の予算は
    // 思考モード用の大きさで、フラットな出力上限の対象外なので、思考を無効にすると短いプロンプトの
    // リクエストは max_tokens=262,144 を送ってしまい、非思考の範囲を超えて 400 になる。無効化の形が確定した
    // ここで丸める（プロバイダー自身の上限処理はこの推論設定の整形より前に実行される）。エンドポイントでは
    // なく最終的なワイヤ形式で判定する: サブスクリプションのゲートウェイは DashScope として検出されないが、
    // 同じ経路で enable_thinking:false を送る。汎用ホストは代わりに chat_template_kwargs で無効化するので、
    // そこでは丸めは行われない。
    if (
      model.startsWith('qwen4-max') &&
      (typed['reasoning_effort'] === 'none' ||
        typed['enable_thinking'] === false)
    ) {
      const maxTokens = providerRequest.max_tokens;
      if (
        typeof maxTokens === 'number' &&
        maxTokens > QWEN4_NON_THINKING_OUTPUT_CAP
      ) {
        providerRequest.max_tokens = QWEN4_NON_THINKING_OUTPUT_CAP;
      }
      // The budget may travel under a provider key instead of max_tokens
      // (e.g. a samplingParams.max_completion_tokens escape hatch); clamp
      // those to the same non-thinking cap so that path is not exempt.
      // 予算は max_tokens ではなくプロバイダーのキーで送られる場合がある（例: samplingParams の
      // max_completion_tokens という逃げ道）。その経路も対象外にならないよう、同じ非思考上限に丸める。
      clampProviderOutputBudgetKeys(typed, QWEN4_NON_THINKING_OUTPUT_CAP);
    }

    // 【補足】単発試行（singleAttempt。retryContext は AsyncLocalStorage による非同期コンテキスト。
    // ../../utils/retryContext.ts）で
    // リクエスト側が maxOutputTokens を指定していれば、それと既存の予算の小さい方を出力上限として強制する。
    const requestLimit = request.config?.maxOutputTokens;
    if (retryContext.getStore()?.singleAttempt && requestLimit !== undefined) {
      const limit = Math.min(
        requestLimit,
        getWireOutputBudget(baseRequest) ?? requestLimit,
        getWireOutputBudget(providerRequest) ?? requestLimit,
      );
      // Keep a provider's chosen output field, without sending a conflicting
      // max_tokens alongside it. The request's cap applies after extra_body.
      // プロバイダーが選んだ出力フィールドは維持し、それと矛盾する max_tokens を一緒に送らない。
      // リクエストの上限は extra_body の後に適用される。
      if (hasProviderOutputBudgetKey(typed)) {
        delete providerRequest.max_tokens;
        for (const key of PROVIDER_OUTPUT_BUDGET_KEYS) {
          const value = typed[key];
          if (value === undefined) continue;
          typed[key] =
            typeof value === 'number' && value > 0
              ? Math.min(value, limit)
              : limit;
        }
      } else {
        providerRequest.max_tokens = limit;
      }
      delete typed['max_output_tokens'];
    }
    // An empty generated object can mark thinking as enabled internally. Any
    // provider-specific enable flag has been encoded by this point.
    // 生成された空のオブジェクト（`reasoning: {}`）は、内部的に思考が有効であることを示す印になりうる。
    // プロバイダー固有の有効化フラグはこの時点までにすべて変換済みなので、（条件を満たせば）削除する。
    const wireReasoning = asObject(typed['reasoning']);
    if (
      wireReasoning &&
      Object.keys(wireReasoning).length === 0 &&
      this.contentGeneratorConfig.samplingParams?.['reasoning'] === undefined &&
      this.contentGeneratorConfig.extra_body?.['reasoning'] === undefined
    ) {
      delete typed['reasoning'];
    }
    return providerRequest;
  }

  private buildResponseFormat(
    request: PromptCacheSharingParameters,
  ): Pick<OpenAI.Chat.ChatCompletionCreateParams, 'response_format'> {
    // `response_format` (both `json_object` and the strict `json_schema`
    // variant) is official-OpenAI-specific wire shape. Third-party
    // OpenAI-compatible endpoints reject it (DeepSeek accepts only
    // text/json_object; older vLLM builds and validating gateways refuse
    // unknown fields), and this pipeline never sent the field before this
    // feature. Gate on the official endpoint, same precedent as the
    // prompt-caching feature above.
    // `response_format`（`json_object` と厳格な `json_schema` の両方）は公式 OpenAI 固有のワイヤ形式である。
    // サードパーティの OpenAI 互換エンドポイントはこれを拒否し（DeepSeek は text/json_object のみ受け付け、
    // 古い vLLM ビルドや検証を行うゲートウェイは未知のフィールドを拒否する）、このパイプラインはこの機能より
    // 前にはこのフィールドを送ったことがなかった。上のプロンプトキャッシュ機能と同じ前例に倣い、公式
    // エンドポイントに限定する。
    // 【補足】responseMimeType が 'application/json' のときだけ有効。スキーマが無いか厳格モードに
    // 正規化できなければ json_object、できれば strict: true の json_schema を返す。
    if (!isOfficialOpenAIEndpoint(this.contentGeneratorConfig)) return {};
    if (request.config?.responseMimeType !== 'application/json') return {};
    const schema =
      request.config.responseJsonSchema ?? request.config.responseSchema;
    if (!schema) return { response_format: { type: 'json_object' } };
    const strictSchema = normalizeOpenAIStrictSchema(schema);
    if (!strictSchema) return { response_format: { type: 'json_object' } };
    return {
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'response',
          schema: strictSchema,
          strict: true,
        },
      },
    };
  }

  // 【補足】このモデルが思考必須かを判定する。実行時に 400 エラーから学習したモデル（requiredThinkingModels）、
  // または設定で thinkingMandatory が true の場合の設定モデル自身なら true。
  private requiresThinking(model: string): boolean {
    const normalizedModel = model.toLowerCase();
    return (
      this.requiredThinkingModels.has(normalizedModel) ||
      (this.contentGeneratorConfig.thinkingMandatory === true &&
        normalizedModel ===
          (this.contentGeneratorConfig.model ?? '').toLowerCase())
    );
  }

  // 【補足】サンプリング関連のパラメータ（temperature, top_p, max_tokens など）を組み立てる。
  // - 設定に samplingParams があれば、そのキーをそのままワイヤに流す（出力予算だけはウィンドウ制限で丸める）
  // - 無ければ「設定 > リクエスト > プロバイダー既定」の優先順位でパラメータを個別に決め、推論設定も加える
  private buildGenerateContentConfig(
    request: GenerateContentParameters,
  ): Record<string, unknown> {
    const defaultSamplingParams =
      this.config.provider.getDefaultGenerationConfig();
    const configSamplingParams = filterIsolatedModelOverrides(
      this.contentGeneratorConfig.samplingParams,
    );

    // Helper function to get parameter value with priority: config > request > default
    // 優先順位「設定 > リクエスト > 既定」でパラメータの値を取得する補助関数
    // 【補足】`<T>(...) => ...` はジェネリックなアロー関数。`keyof X` は X のキー名のユニオン型。
    const getParameterValue = <T>(
      configKey: keyof NonNullable<typeof configSamplingParams>,
      requestKey?: keyof NonNullable<typeof request.config>,
    ): T | undefined => {
      const configValue = configSamplingParams?.[configKey] as T | undefined;
      const requestValue = requestKey
        ? (request.config?.[requestKey] as T | undefined)
        : undefined;
      const defaultValue = requestKey
        ? (defaultSamplingParams[requestKey] as T)
        : undefined;

      if (configValue !== undefined) return configValue;
      if (requestValue !== undefined) return requestValue;
      return defaultValue;
    };

    // Helper function to conditionally add parameter if it has a value
    // 値があるときだけパラメータを追加する補助関数（値が無ければ空オブジェクトを返し、スプレッドで何も足さない）
    const addParameterIfDefined = <T>(
      key: string,
      configKey: keyof NonNullable<typeof configSamplingParams>,
      requestKey?: keyof NonNullable<typeof request.config>,
    ): Record<string, T | undefined> => {
      const value = getParameterValue<T>(configKey, requestKey);

      return value !== undefined ? { [key]: value } : {};
    };

    // When samplingParams is set, its keys pass through to the wire verbatim.
    // This lets users target provider-specific parameter names
    // (e.g. `max_completion_tokens` for GPT-5 / o-series) without a client release.
    // No output budget escapes the window clamp, whatever key it travels under:
    //   - max_tokens is a ceiling, not an exemption — when both a config
    //     max_tokens and the (clamped) request maxOutputTokens are present the
    //     smaller wins; when samplingParams omits max_tokens the clamped request
    //     value is injected.
    //   - A provider-specific output-budget key (max_completion_tokens,
    //     max_new_tokens) is clamped in place to the window instead — we do NOT
    //     also inject max_tokens, since sending the pair double-specifies the
    //     budget and some endpoints (o-series) reject it. Its value only shrinks
    //     when the window is tight; when there is room it passes through as-is.
    // So `prompt + max_tokens ≤ window` holds for samplingParams users too,
    // matching the Anthropic path.
    //
    // 日本語
    // samplingParams が設定されている場合、そのキーはそのままワイヤに渡される。これにより、ユーザーは
    // クライアントのリリースを待たずにプロバイダー固有のパラメータ名（例: GPT-5 / o シリーズの
    // `max_completion_tokens`）を指定できる。どのキーで送られる出力予算もウィンドウ制限を逃れない:
    //   - max_tokens は上限であって免除ではない — 設定の max_tokens と（制限済みの）リクエストの
    //     maxOutputTokens の両方があれば小さい方が勝つ。samplingParams に max_tokens が無ければ、
    //     制限済みのリクエスト値を注入する。
    //   - プロバイダー固有の出力予算キー（max_completion_tokens, max_new_tokens）は、代わりにその場で
    //     ウィンドウに合わせて丸める — max_tokens を併せて注入はしない。両方を送ると予算の二重指定になり、
    //     一部のエンドポイント（o シリーズ）が拒否するため。その値はウィンドウが窮屈なときだけ縮み、
    //     余裕があればそのまま通る。
    // こうして samplingParams のユーザーにも `プロンプト + max_tokens ≤ ウィンドウ` が成り立ち、
    // Anthropic の経路と一致する。
    // 【補足】GPT 系で samplingParams の reasoning_effort がプレースホルダーのときは、buildReasoningConfig() の
    // 推論設定を下敷きにする（samplingParams 側が後勝ち）。
    if (configSamplingParams !== undefined) {
      const rawEffort = {
        ...configSamplingParams,
        ...this.contentGeneratorConfig.extra_body,
      }['reasoning_effort'];
      const samplingParams =
        getGptReasoningCapabilities(
          request.model || this.contentGeneratorConfig.model,
        ) &&
        configSamplingParams['reasoning'] === undefined &&
        (isReasoningEffortPlaceholder(
          configSamplingParams['reasoning_effort'],
        ) ||
          isReasoningEffortPlaceholder(rawEffort))
          ? { ...this.buildReasoningConfig(request), ...configSamplingParams }
          : configSamplingParams;
      const requestMaxTokens = request.config?.maxOutputTokens;
      const maxTokens =
        reconcileMaxTokens(configSamplingParams.max_tokens, requestMaxTokens) ??
        configSamplingParams.max_tokens ??
        (hasProviderOutputBudgetKey(configSamplingParams)
          ? undefined
          : requestMaxTokens);
      // Single exit: whatever the branch decided about max_tokens, any
      // provider-specific output-budget key in the result is clamped to the
      // window too — a config carrying both max_tokens and e.g.
      // max_completion_tokens must not leak the provider key unclamped.
      // 出口は 1 つ: 分岐が max_tokens をどう決めたかにかかわらず、結果に含まれるプロバイダー固有の
      // 出力予算キーもウィンドウに合わせて丸める — max_tokens と例えば max_completion_tokens の両方を持つ
      // 設定で、プロバイダーのキーが丸められずに漏れてはならない。
      return clampProviderOutputBudgetKeys(
        maxTokens !== undefined
          ? { ...samplingParams, max_tokens: maxTokens }
          : { ...samplingParams },
        requestMaxTokens,
      );
    }

    const params: Record<string, unknown> = {
      // Parameters with request fallback but no defaults
      // リクエストへのフォールバックはあるが既定値は無いパラメータ
      // 【注意: 実装との差異】getParameterValue は requestKey があればプロバイダーの既定値
      // （getDefaultGenerationConfig()）も参照するので、既定値が無いとは限らない（既定プロバイダーは {} を返す）。
      ...addParameterIfDefined('temperature', 'temperature', 'temperature'),
      ...addParameterIfDefined('top_p', 'top_p', 'topP'),

      // Max tokens (special case: different property names)
      // 最大トークン数（特別扱い: 設定とリクエストでプロパティ名が異なる）
      ...addParameterIfDefined('max_tokens', 'max_tokens', 'maxOutputTokens'),

      // Config-only parameters (no request fallback)
      // 設定のみのパラメータ（リクエストへのフォールバックなし）
      // 【注意: 実装との差異】実際にリクエストへのフォールバックが無いのは repetition_penalty だけで、
      // top_k / presence_penalty / frequency_penalty は requestKey（topK 等）を渡しているのでリクエスト値も使われる。
      ...addParameterIfDefined('top_k', 'top_k', 'topK'),
      ...addParameterIfDefined('repetition_penalty', 'repetition_penalty'),
      ...addParameterIfDefined(
        'presence_penalty',
        'presence_penalty',
        'presencePenalty',
      ),
      ...addParameterIfDefined(
        'frequency_penalty',
        'frequency_penalty',
        'frequencyPenalty',
      ),
      ...this.buildReasoningConfig(request),
    };

    return params;
  }

  // 【補足】OpenRouter 向けにユーザーが努力度を明示的に上書きしているかを判定する
  // （../reasoning-overrides.ts の hasOpenRouterReasoningEffortOverride）。
  private hasExplicitOpenRouterEffort(model?: string): boolean {
    return hasOpenRouterReasoningEffortOverride(
      this.config.cliConfig,
      this.contentGeneratorConfig,
      model || this.contentGeneratorConfig.model,
    );
  }

  private buildReasoningConfig(
    request: GenerateContentParameters,
  ): Record<string, unknown> {
    // Reasoning configuration for OpenAI-compatible endpoints is highly fragmented.
    // For example, across common providers and models:
    //
    //   - deepseek-reasoner — thinking is enabled by default and cannot be disabled
    //   - glm-4.7 — thinking is enabled by default; can be disabled via `extra_body.thinking.enabled`
    //   - kimi-k2-thinking — thinking is enabled by default and cannot be disabled
    //   - gpt-5.x / gpt-6-astra — defaults and disable support depend on the model
    //   - qwen3 series — model-dependent; emitted as `enable_thinking: false`
    //                           on DashScope endpoints when reasoning is disabled
    //
    // Given this inconsistency, we avoid mapping values and only pass through the
    // configured reasoning object when explicitly enabled. This keeps provider- and
    // model-specific semantics intact while honoring request-level opt-out.
    //
    // 日本語
    // OpenAI 互換エンドポイントの推論設定は非常に断片化している。例えば、一般的なプロバイダーと
    // モデルでは次のとおり:
    //
    //   - deepseek-reasoner — 思考は既定で有効、無効化はできない
    //   - glm-4.7 — 思考は既定で有効。`extra_body.thinking.enabled` で無効化できる
    //   - kimi-k2-thinking — 思考は既定で有効、無効化はできない
    //   - gpt-5.x / gpt-6-astra — 既定値と無効化の可否はモデルによる
    //   - qwen3 シリーズ — モデル依存。推論を無効にすると DashScope エンドポイントでは
    //                       `enable_thinking: false` として出力する
    //
    // この不統一を踏まえ、値の対応付けは行わず、明示的に有効化されているときだけ設定された reasoning
    // オブジェクトをそのまま渡す。これにより、リクエスト単位のオプトアウトを尊重しつつ、プロバイダーや
    // モデル固有の意味を損なわない。
    // 【補足】includeThoughts === false、または OpenRouter の努力度が明示上書きされている場合は {} を返す。

    if (
      request.config?.thinkingConfig?.includeThoughts === false ||
      this.hasExplicitOpenRouterEffort(request.model)
    ) {
      return {};
    }

    const reasoning = getEffectiveReasoning(
      {
        ...this.contentGeneratorConfig,
        model: request.model || this.contentGeneratorConfig.model,
      },
      resolveReasoningForModel(
        this.config.cliConfig,
        this.contentGeneratorConfig,
        request.model,
      ),
    );

    if (reasoning === false || reasoning === undefined) {
      return {};
    }

    return { reasoning };
  }

  /**
   * Common error handling wrapper for execute methods
   * （execute 系メソッド共通のエラー処理ラッパー）
   *
   * 【補足】流れ:
   * 1. createRequestContext() でリクエストごとの状態（RequestContext）を作る
   * 2. executeAttempt(): buildRequest() でワイヤリクエストを作り、キャプチャ/診断/テレメトリに記録して
   *    executor（execute/executeStream から渡された実際の送信処理）を呼ぶ
   * 3. 失敗時: 思考必須エラーなら思考を有効にして 1 回再試行、メディア形式の拒否が疑われる 400 なら
   *    メディアを無効化して 1 回再試行、それ以外は handleError()（./errorHandler.ts）へ
   * `<T>` は戻り値の型（非ストリーミングなら GenerateContentResponse、ストリーミングなら AsyncGenerator）。
   */
  private async executeWithErrorHandling<T>(
    request: PromptCacheSharingParameters,
    userPromptId: string,
    isStreaming: boolean,
    executor: (
      openaiRequest: OpenAI.Chat.ChatCompletionCreateParams,
      context: RequestContext,
      telemetryAttempt: GenAiAttemptHandle | undefined,
    ) => Promise<T>,
  ): Promise<T> {
    const context = this.createRequestContext(request, isStreaming);
    let openaiRequest: OpenAI.Chat.ChatCompletionCreateParams | undefined;
    const executeAttempt = async (attemptContext: RequestContext = context) => {
      openaiRequest = await this.buildRequest(
        request,
        userPromptId,
        attemptContext,
        isStreaming,
      );
      // The converter corroborates suspected tool-call truncation against the
      // output budget actually sent on the wire before it may override
      // finish_reason to "length" (QwenLM/qwen-code#12970).
      // コンバーターは、ツール呼び出しの打ち切りが疑われるとき、finish_reason を "length" に上書きする前に、
      // 実際にワイヤで送った出力予算と照らし合わせて裏付けを取る（QwenLM/qwen-code#12970）。
      attemptContext.maxOutputTokens = getWireOutputBudget(openaiRequest);

      // Position is load-bearing: capture must run after buildRequest (post
      // provider enhancement, post disable-reasoning) and before the SDK call
      // so the logger sees the exact bytes sent on the wire.
      // 位置が重要: キャプチャは buildRequest の後（プロバイダーによる拡張と推論無効化の後）、かつ SDK 呼び出しの
      // 前に実行しなければならない。そうすればロガーはワイヤで送られる正確な内容を見られる。
      openaiRequestCaptureContext.getStore()?.(openaiRequest);
      runtimeDiagnostics.recordOpenAIWireRequest(openaiRequest);
      const telemetryAttempt = reportOpenAiRequest(openaiRequest);

      return executor(openaiRequest, attemptContext, telemetryAttempt);
    };

    try {
      return await executeAttempt();
    } catch (error) {
      // Omni delivery-cache hygiene: when a request carrying oss:// media
      // fails with a provider-side resolution error, drop the cached URL(s)
      // so the user's retry re-uploads instead of resending a dead
      // reference. Deliberately no automatic in-pipeline resend — the next
      // interaction is the retry (design: omni-s3 D2). Conservative
      // matching; never throws, so awaiting cannot mask the original error,
      // and it must complete before a fast retry can race the file write.
      // Omni 配信キャッシュの衛生管理: oss:// メディアを含むリクエストがプロバイダー側の解決エラーで失敗したら、
      // キャッシュ済みの URL を破棄し、ユーザーの再試行で無効な参照を再送するのではなく再アップロードさせる。
      // パイプライン内での自動再送は意図的に行わない — 次の操作がその再試行になる（設計: omni-s3 D2）。
      // 一致判定は保守的。この処理は例外を投げないので await しても元のエラーを隠すことはなく、また素早い
      // 再試行がファイル書き込みと競合する前に完了していなければならない。
      // 【補足】singleAttempt（単発試行）のときは下の自動再試行を行わず、そのまま handleError() へ進む。
      await this.invalidateOmniOssCacheOnError(openaiRequest, error);
      if (retryContext.getStore()?.singleAttempt) {
        return await this.handleError(error, context, request);
      }
      const model = context.model.toLowerCase();
      const wireRequest = openaiRequest as Record<string, unknown> | undefined;
      const chatTemplateKwargs = wireRequest?.['chat_template_kwargs'] as
        | Record<string, unknown>
        | undefined;
      if (
        (wireRequest?.['enable_thinking'] === false ||
          chatTemplateKwargs?.['enable_thinking'] === false ||
          // The tier-native family's disable shape (reasoning_effort:
          // 'none') replaces enable_thinking: false on the wire; recognise
          // it so runtime learning still fires there.
          // 段階式ネイティブのファミリーの無効化の形（reasoning_effort: 'none'）は、ワイヤ上で
          // enable_thinking: false の代わりになる。そこでも実行時の学習が働くよう、これも認識する。
          wireRequest?.['reasoning_effort'] === 'none') &&
        request.config?.abortSignal?.aborted !== true &&
        isRequiredThinkingError(error)
      ) {
        this.requiredThinkingModels.add(model);
        debugLogger.warn('Retrying with required thinking enabled', {
          model,
          originalError: getErrorMessage(error),
        });
        try {
          return await executeAttempt();
        } catch (retryError) {
          return await this.handleError(retryError, context, request);
        }
      }
      // A 400 on a request that actually carries inline media can be the
      // route rejecting the media shape (inline data-URL image, the
      // re-encoded JPEG, its size) rather than anything a retry of the
      // identical history can fix. Retry once with all input modalities
      // disabled so the converter reuses its existing
      // unsupportedModalityPlaceholder path — the same in-band degradation
      // as an explicit modality-off config (QwenLM/qwen-code#10693). If the
      // degraded retry also fails, media was not the blocker and the error
      // surfaces as before.
      // インラインメディアを実際に含むリクエストへの 400 は、同じ履歴で再試行しても直らない、ルートによる
      // メディア形式の拒否（インラインの data URL 画像、再エンコードした JPEG、そのサイズ）である可能性がある。
      // すべての入力モダリティを無効にして 1 回だけ再試行し、コンバーターが既存の
      // unsupportedModalityPlaceholder 経路を再利用するようにする — モダリティを明示的にオフにした設定と同じ、
      // 帯域内での劣化処理である（QwenLM/qwen-code#10693）。劣化させた再試行も失敗したら、メディアが原因では
      // なかったということで、エラーは従来どおり表面化する。
      // 【補足】`{ ...context, modalities: {} }` は context の浅いコピーでモダリティだけを空にしたもの。
      if (
        request.config?.abortSignal?.aborted !== true &&
        getErrorStatus(error) === 400 &&
        wireRequestHasMediaContent(wireRequest)
      ) {
        debugLogger.warn(
          'Media-bearing request rejected with 400; retrying once with media degraded to placeholders',
          { model, originalError: getErrorMessage(error) },
        );
        try {
          return await executeAttempt({ ...context, modalities: {} });
        } catch (retryError) {
          return await this.handleError(retryError, context, request);
        }
      }
      // Use shared error handling logic
      // 共通のエラー処理ロジックを使う
      return await this.handleError(error, context, request);
    }
  }

  /**
   * Shared error handling logic for both executeWithErrorHandling and processStreamWithLogging
   * This centralizes the common error processing steps to avoid duplication
   *
   * 日本語
   * executeWithErrorHandling と processStreamWithLogging の両方で共有するエラー処理ロジック。
   * 共通のエラー処理手順を 1 か所にまとめ、重複を避ける。
   * 【注意: 実装との差異】この JSDoc は直後の別の JSDoc に続いて invalidateOmniOssCacheOnError の前に
   * 置かれているが、内容は下の handleError() の説明である（メソッド追加時に取り残されたものと思われる【推測】）。
   */
  /**
   * Upload-cache invalidation for failed oss deliveries. Never throws
   * (internal try/catch), so callers can await it without masking the
   * original error.
   *
   * 日本語
   * oss 配信が失敗したときのアップロードキャッシュ無効化。例外は投げない（内部で try/catch）ので、
   * 呼び出し側は元のエラーを隠すことなく await できる。
   * 【補足】手順: Omni 無効なら何もしない → 429 なら何もしない → エラーメッセージが oss:// URL や
   * メディアのダウンロード失敗を示すか確認 → リクエスト中の oss:// URL を集める → 動的 import した
   * OmniUploadCache（../../omni/upload-cache.ts）で各 URL のキャッシュを無効化する。
   * `await import(...)` は動的 import で、Omni を使わないときにモジュールを読み込まずに済む。
   */
  private async invalidateOmniOssCacheOnError(
    openaiRequest: OpenAI.Chat.ChatCompletionCreateParams | undefined,
    error: unknown,
  ): Promise<void> {
    try {
      if (!this.config.cliConfig.isOmniEnabled?.()) return;
      // Throttling must never churn the cache: a 429 on a request that
      // happens to carry oss media says nothing about the media's health
      // (and some providers phrase quota errors as RESOURCE_EXHAUSTED).
      // スロットリングでキャッシュを入れ替えてはならない: たまたま oss メディアを含むリクエストへの 429 は、
      // メディアの健全性について何も示さない（一部のプロバイダーはクォータエラーを RESOURCE_EXHAUSTED と表現する）。
      if (getErrorStatus(error) === 429) return;
      const message = getErrorMessage(error);
      // Dead-media provider errors either quote the oss URL — the cached
      // URLs always carry the scheme — or describe the media download step
      // (DashScope: "Download the media resource timed out"). Require the
      // full "oss://" scheme rather than the bare word so messages like
      // "connection loss" or "across" cannot nuke healthy cache entries.
      // This trades conservative false negatives: a phrasing like "Failed
      // to fetch the media resource" (no URL, no "download") is
      // deliberately missed.
      // 無効になったメディアに関するプロバイダーのエラーは、oss URL を引用する — キャッシュ済み URL は必ず
      // スキームを持つ — か、メディアのダウンロード段階を説明する（DashScope: "Download the media resource
      // timed out"）。単語だけでなく完全な "oss://" スキームを要求し、"connection loss" や "across" のような
      // メッセージで健全なキャッシュエントリを消さないようにする。これは保守的な見逃しとのトレードオフで、
      // "Failed to fetch the media resource"（URL も "download" も無い）のような表現は意図的に見逃す。
      if (
        !/oss:\/\//i.test(message) &&
        !(/download/i.test(message) && /resource|media/i.test(message))
      ) {
        return;
      }
      const urls = new Set<string>();
      for (const m of openaiRequest?.messages ?? []) {
        const content = (m as { content?: unknown }).content;
        if (!Array.isArray(content)) continue;
        for (const part of content) {
          const p = part as {
            image_url?: { url?: string };
            video_url?: { url?: string };
            input_audio?: { data?: string };
          };
          for (const u of [
            p.image_url?.url,
            p.video_url?.url,
            p.input_audio?.data,
          ]) {
            if (typeof u === 'string' && u.startsWith('oss://')) urls.add(u);
          }
        }
      }
      if (urls.size === 0) return;
      const { OmniUploadCache } = await import('../../omni/upload-cache.js');
      const { OmniObjectStore } = await import('../../omni/storage.js');
      const store = new OmniObjectStore(
        this.config.cliConfig.storage.getQwenDir(),
      );
      const cache = new OmniUploadCache(store.getOmniRootDir());
      for (const u of urls) await cache.invalidateByUrl(u);
    } catch {
      // Hygiene only — never mask the original error.
      // 衛生管理のためだけの処理 — 元のエラーを決して隠さない。
    }
  }

  // 【補足】プロキシ認証情報を伏せたうえで errorHandler（./errorHandler.ts の EnhancedErrorHandler 等）に
  // 処理を委ねる。handle() は必ず例外を投げるので戻り値の型は `Promise<never>`（正常に戻らないことを表す型）。
  private async handleError(
    error: unknown,
    context: RequestContext,
    request: GenerateContentParameters,
  ): Promise<never> {
    this.config.errorHandler.handle(redactProxyError(error), context, request);
  }

  /**
   * Create request context with common properties
   * （共通のプロパティを持つリクエストコンテキストを作成する）
   *
   * 【補足】RequestContext は 1 回のリクエストの間だけ使う状態の入れ物で、コンバーター（./converter.ts）が
   * 変換時に参照・更新する。ストリーミング時はツール呼び出し引数の組み立て用 StreamingToolCallParser と、
   * 必要ならタグ形式の思考を解析する TaggedThinkingParser を新たに作る。各設定値は
   * 「プロバイダーの上書き > 設定 > 既定値」の順で決まる。
   */
  private createRequestContext(
    request: GenerateContentParameters,
    isStreaming: boolean,
  ): RequestContext {
    const effectiveModel = getRequestModel(
      this.contentGeneratorConfig,
      request.model || this.contentGeneratorConfig.model,
    );
    const providerOverrides =
      this.config.provider.getRequestContextOverrides?.() ?? {};
    const toolCallParser = isStreaming
      ? new StreamingToolCallParser()
      : undefined;
    const responseParsingOptions =
      this.config.provider.getResponseParsingOptions?.(effectiveModel);
    const taggedThinkingParser =
      isStreaming && responseParsingOptions?.taggedThinkingTags
        ? new TaggedThinkingParser()
        : undefined;

    return {
      model: effectiveModel,
      modalities: this.contentGeneratorConfig.modalities ?? {},
      imageDetail: this.contentGeneratorConfig.imageDetail,
      startTime: Date.now(),
      splitToolMedia:
        providerOverrides.splitToolMedia ??
        this.contentGeneratorConfig.splitToolMedia ??
        // Default true: the OpenAI Chat Completions spec only permits text on
        // `role: "tool"` messages, so tool-returned media (e.g. an image read
        // by read_file) embedded there is silently dropped or rejected by
        // strict providers (doubao / new-api / LM Studio) and the model never
        // sees it (QwenLM/qwen-code#4876). Splitting it into a follow-up user
        // message is spec-compliant and safe for permissive providers too.
        // Opt out via generationConfig.splitToolMedia = false.
        // 既定は true: OpenAI Chat Completions の仕様は `role: "tool"` メッセージにテキストしか認めていないため、
        // そこに埋め込んだツールが返したメディア（例: read_file で読んだ画像）は、厳格なプロバイダー
        // （doubao / new-api / LM Studio）では黙って捨てられるか拒否され、モデルはそれを見ることがない
        // （QwenLM/qwen-code#4876）。後続の user メッセージに分割するのは仕様に準拠しており、寛容な
        // プロバイダーにとっても安全である。generationConfig.splitToolMedia = false でオプトアウトできる。
        true,
      toolResultContentFormat:
        providerOverrides.toolResultContentFormat ??
        this.contentGeneratorConfig.toolResultContentFormat ??
        'parts',
      useAudioDataUri:
        providerOverrides.useAudioDataUri ??
        DashScopeOpenAICompatibleProvider.isDashScopeProvider(
          this.contentGeneratorConfig,
        ),
      ...(toolCallParser ? { toolCallParser } : {}),
      ...(responseParsingOptions ? { responseParsingOptions } : {}),
      ...(taggedThinkingParser ? { taggedThinkingParser } : {}),
    };
  }
}
