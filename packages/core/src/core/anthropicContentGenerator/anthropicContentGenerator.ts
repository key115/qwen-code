/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Anthropic Messages API（および DeepSeek・IdeaLab などの Anthropic 互換
// エンドポイント）と通信する ContentGenerator 実装。Qwen Code の内部表現は Google GenAI 形式
// （GenerateContentParameters / GenerateContentResponse）なので、
//   1. buildRequest(): GenAI 形式のリクエスト → Anthropic 形式（converter.ts で変換、thinking/effort/max_tokens 等を付与）
//   2. client.messages.create(): SDK で送信（非ストリーミング / ストリーミング）
//   3. processStream(): SSE イベント（message_start / content_block_delta ...）を GenAI 形式のチャンクに逐次変換
// という流れでプロバイダー差異を吸収する。
// 生成元: packages/core/src/core/contentGenerator.ts が authType に応じて ./index.ts の
// createAnthropicContentGenerator() を動的 import で呼び、このクラスを生成する。
// 利用側: packages/core/src/core/llm-chat.ts（旧 geminiChat.ts）/ client.ts / baseLlmClient.ts が
// ContentGenerator インターフェース越しに呼ぶ。
// 主な関心事: 認証ヘッダーの切り替え（x-api-key / Bearer）、モデル別の thinking・effort 対応、
// ストリームの無通信監視（watchdog）、リトライ可能エラーの判定、テレメトリ報告。

import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk';
import type {
  EmbedContentParameters,
  EmbedContentResponse,
  GenerateContentParameters,
  GenerateContentResponseUsageMetadata,
  Part,
} from '@google/genai';
import { GenerateContentResponse } from '@google/genai';
import {
  parseClaudeModelVersion,
  anthropicSupportedEffortTiers,
} from '../anthropic-reasoning.js';
import type { Config } from '../../config/config.js';
import {
  getEffectiveReasoning,
  resolveReasoningForModel,
} from '../reasoning-overrides.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from '../contentGenerator.js';
import {
  clampReasoningEffort,
  type ReasoningEffort,
} from '../reasoning-effort.js';
// 【補足】SDK の名前空間型に短い別名を付けている（型エイリアスは実行時には存在しない）。
type Message = Anthropic.Message;
type MessageCreateParamsNonStreaming =
  Anthropic.MessageCreateParamsNonStreaming;
type MessageCreateParamsStreaming = Anthropic.MessageCreateParamsStreaming;
type RawMessageStreamEvent = Anthropic.RawMessageStreamEvent;
type AnthropicFetch = NonNullable<ClientOptions['fetch']>;
import { AnthropicContentConverter } from './converter.js';
import { buildAnthropicUsageMetadata } from './usage.js';
import {
  buildRuntimeFetchOptions,
  redactProxyError,
} from '../../utils/runtimeFetchOptions.js';
import { resolveRequestTimeout } from '../openaiContentGenerator/constants.js';
import {
  resolveStreamIdleTimeoutMs,
  resolveStreamMaxLifetimeMs,
  withStreamGuards,
} from '../stream-guards.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { runtimeDiagnostics } from '../../utils/runtimeDiagnostics.js';
import { createChildAbortController } from '../../utils/abortController.js';
import {
  tokenLimit,
  hasExplicitOutputLimit,
  defaultOutputCeiling,
  reconcileMaxTokens,
  parsePositiveIntegerEnvValue,
} from '../tokenLimits.js';
import { setToolCallPreparations } from '../tool-call-preparation.js';
import { InvalidStreamError } from '../invalid-stream-error.js';
import { parseToolCallArguments } from '../tool-call-arguments.js';
import { classifyRetryError } from '../../utils/retryErrorClassification.js';
import { retryContext } from '../../utils/retryContext.js';
import { getErrorStatus } from '../../utils/errors.js';
import { buildSessionAwareFetch } from '../outbound-session-id.js';
import { markRequestDispatched } from '../loggingContentGenerator/request-dispatch.js';
import {
  isRetryableStatuslessUpstreamError,
  isRetryableStreamTransportError,
} from '../stream-transport-retry.js';
import {
  reportAnthropicEvent,
  reportAnthropicFollowingRequest,
  reportAnthropicRequest,
  reportAnthropicResponse,
  type GenAiAttemptHandle,
} from '../../telemetry/gen-ai-request.js';

const debugLogger = createDebugLogger('ANTHROPIC');

// 【補足】ストリーム中に発生したエラーを正規化する。まずプロキシ関連情報を秘匿（redactProxyError）し、
// HTTP ステータスが無いエラーのうち、ゲートウェイが SSE 本文内に埋め込んだ
// 「404: Rate limit exceeded」というメッセージを、status 429（レート制限）付きのエラーに変換する。
// こうすることで上位のリトライ処理（retryErrorClassification）が正しくレート制限として扱える。
function normalizeStreamError(error: unknown): unknown {
  const redacted = redactProxyError(error);
  if (!(redacted instanceof Error) || getErrorStatus(redacted) !== undefined) {
    return redacted;
  }
  let payload;
  try {
    payload = JSON.parse(redacted.message) as {
      error?: { type?: unknown; message?: unknown };
    } | null;
  } catch {
    return redacted;
  }
  if (
    payload?.error?.type === 'api_error' &&
    typeof payload.error.message === 'string' &&
    /^Streaming error: 404: Rate limit exceeded on Anthropic API\.?$/i.test(
      payload.error.message.trim(),
    )
  ) {
    // The gateway's 404 is message text inside a successful SSE response.
    // ゲートウェイの 404 は、成功した SSE レスポンスの中のメッセージ文字列として届く。
    return Object.assign(new Error(redacted.message, { cause: redacted }), {
      status: 429,
    });
  }
  return redacted;
}

/**
 * Hostname-only DeepSeek anthropic-compatible detector. Returns true ONLY
 * when the resolved baseURL hostname is `api.deepseek.com` or one of its
 * subdomains (e.g. `us.api.deepseek.com`). Use this for decisions where a
 * false positive would route DeepSeek-only behavior to a stricter backend
 * — e.g. clamping `reasoning.effort: 'max'`, where matching by model name
 * could send `'max'` to real `api.anthropic.com` and trigger HTTP 400.
 *
 * 日本語
 * ホスト名のみで判定する DeepSeek の Anthropic 互換エンドポイント検出。解決後の baseURL のホスト名が
 * `api.deepseek.com` かそのサブドメイン（例 `us.api.deepseek.com`）の場合に「だけ」true を返す。
 * 誤検出すると DeepSeek 専用の挙動がより厳格なバックエンドへ流れてしまう判断に使う。
 * 例えば `reasoning.effort: 'max'` の丸め処理で、モデル名で判定すると本物の `api.anthropic.com` へ
 * `'max'` を送って HTTP 400 を起こしうる。
 */
function isDeepSeekAnthropicHostname(
  contentGeneratorConfig: ContentGeneratorConfig,
): boolean {
  const baseUrl = contentGeneratorConfig.baseUrl ?? '';
  if (!baseUrl) return false;
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return (
      hostname === 'api.deepseek.com' || hostname.endsWith('.api.deepseek.com')
    );
  } catch {
    return false;
  }
}

/**
 * DeepSeek's anthropic-compatible API rejects requests in thinking mode when
 * a prior assistant turn carrying `tool_use` omits a thinking block.
 * Plain-text assistant turns without thinking are accepted unchanged. Detect
 * the provider by base URL hostname or model name so the converter can inject
 * empty thinking blocks on the affected turns. The model-name fallback is
 * intentional — it covers self-hosted DeepSeek deployments behind generic
 * anthropic-compatible endpoints (sglang/vllm). For decisions where a model-
 * name false positive is dangerous (e.g. `reasoning.effort: 'max'` clamping),
 * use `isDeepSeekAnthropicHostname` instead.
 * https://github.com/QwenLM/qwen-code/issues/3786
 *
 * 日本語
 * DeepSeek の Anthropic 互換 API は、thinking モードのとき、`tool_use` を含む過去のアシスタントターンに
 * thinking ブロックが無いとリクエストを拒否する（thinking の無いテキストだけのターンはそのまま受け付ける）。
 * baseURL のホスト名またはモデル名でこのプロバイダーを検出し、コンバーターが該当ターンへ空の thinking
 * ブロックを挿入できるようにする。モデル名によるフォールバックは意図的なもので、汎用の Anthropic 互換
 * エンドポイント（sglang/vllm）の背後で自前運用している DeepSeek もカバーする。モデル名の誤検出が
 * 危険な判断（例: `reasoning.effort: 'max'` の丸め）には `isDeepSeekAnthropicHostname` を使うこと。
 */
function isDeepSeekAnthropicProvider(
  contentGeneratorConfig: ContentGeneratorConfig,
): boolean {
  if (isDeepSeekAnthropicHostname(contentGeneratorConfig)) return true;
  const model = (contentGeneratorConfig.model ?? '').toLowerCase();
  return model.includes('deepseek');
}

/**
 * Resolve the baseURL the Anthropic SDK will actually use, mirroring the
 * SDK's own destructuring-default order: explicit config first, then
 * `ANTHROPIC_BASE_URL` env, then the SDK default. Returns the SDK default
 * literal when nothing is configured so callers can do hostname matching
 * without a special case for the empty path.
 *
 * Both inputs get the SDK's `readEnv`-style normalization
 * (whitespace-trim + empty-as-missing). Trimming the config side too
 * prevents a copy-pasted baseURL with stray whitespace from tripping
 * `new URL(...)` in `isAnthropicNativeBaseUrl`, which would otherwise
 * fall through the catch branch to proxy identity and ship Bearer auth
 * against the real Anthropic API.
 *
 * 日本語
 * Anthropic SDK が実際に使う baseURL を、SDK 自身の分割代入デフォルトの順序に合わせて解決する:
 * 明示的な設定 → 環境変数 `ANTHROPIC_BASE_URL` → SDK の既定値。何も設定されていなければ SDK 既定の
 * リテラルを返すので、呼び出し側は空の場合の特別扱いなしでホスト名照合できる。
 *
 * どちらの入力にも SDK の `readEnv` と同様の正規化（前後空白の除去 + 空文字は未設定扱い）を行う。
 * 設定側も trim することで、コピペで空白が混じった baseURL が `isAnthropicNativeBaseUrl` 内の
 * `new URL(...)` を失敗させるのを防ぐ。失敗すると catch 分岐からプロキシ用の識別情報にフォールバックし、
 * 本物の Anthropic API に対して Bearer 認証を送ってしまう。
 */
function resolveEffectiveBaseUrl(
  contentGeneratorConfig: ContentGeneratorConfig,
): string {
  const fromConfig = contentGeneratorConfig.baseUrl?.trim();
  if (fromConfig) return fromConfig;
  const fromEnv = process.env['ANTHROPIC_BASE_URL']?.trim();
  if (fromEnv) return fromEnv;
  return 'https://api.anthropic.com';
}

/**
 * Whether the resolved baseURL is Anthropic's native API (or the SDK default
 * when no baseURL is set). Used to gate IdeaLab-style proxy workarounds —
 * `Authorization: Bearer` auth and the `claude-cli` User-Agent — so that
 * users hitting `api.anthropic.com` directly keep the SDK-default
 * `x-api-key` auth and a truthful `QwenCode` User-Agent (avoids identity
 * misattribution in Anthropic-side logs/quotas).
 *
 * 日本語
 * 解決後の baseURL が Anthropic ネイティブの API（baseURL 未設定時の SDK 既定値を含む）かどうか。
 * IdeaLab 系プロキシ向けの回避策（`Authorization: Bearer` 認証と `claude-cli` の User-Agent）を
 * 有効にするかの判定に使い、`api.anthropic.com` に直接接続するユーザーは SDK 既定の `x-api-key` 認証と
 * 正直な `QwenCode` User-Agent を維持する（Anthropic 側のログやクォータで身元が誤認されないように）。
 */
function isAnthropicNativeBaseUrl(
  contentGeneratorConfig: ContentGeneratorConfig,
): boolean {
  try {
    const hostname = new URL(
      resolveEffectiveBaseUrl(contentGeneratorConfig),
    ).hostname.toLowerCase();
    return (
      hostname === 'api.anthropic.com' || hostname.endsWith('.anthropic.com')
    );
  } catch {
    return false;
  }
}

// 【補足】ストリーミング中、コンテンツブロック（index ごと）の途中状態を保持する型。
// tool_use の引数 JSON は input_json_delta として断片で届くため inputJson に連結していき、
// thinking の署名（signature）も signature_delta で届くものを溜める。
type StreamingBlockState = {
  type: string;
  id?: string;
  name?: string;
  inputJson: string;
  signature: string;
};

// Two thinking shapes — the budget-tokens shape for pre-4.6 Claude families
// and the adaptive shape for 4.6+. Centralized so the message-params type,
// the streaming-request override, and `buildThinkingConfig`'s return type
// stay in lockstep when a third shape (e.g. `extended`) eventually lands.
//
// `display` controls whether adaptive thinking is rendered as readable text
// ('summarized') or withheld ('omitted', the server default per Anthropic's
// own migration docs — Opus 4.7+/Fable 5/etc. all default to 'omitted', so
// a caller that surfaces reasoning to users must set 'summarized' or every
// thinking block comes back empty).
//
// 日本語
// thinking の形は 2 種類ある。4.6 より前の Claude ファミリー向けの budget-tokens 形式と、4.6 以降向けの
// adaptive 形式。メッセージパラメータの型、ストリーミングリクエストの上書き、`buildThinkingConfig` の
// 戻り値型が、将来 3 つ目の形（例 `extended`）が追加されたときにも足並みを揃えられるよう一箇所にまとめている。
//
// `display` は adaptive thinking を読めるテキストとして返す（'summarized'）か、伏せる（'omitted'）かを
// 制御する。Anthropic の移行ドキュメントによればサーバー既定は 'omitted'（Opus 4.7+/Fable 5 などは
// すべて既定で 'omitted'）なので、推論内容をユーザーに見せる呼び出し側は 'summarized' を指定しないと
// thinking ブロックがすべて空で返ってくる。
type AnthropicThinkingDisplay = 'summarized' | 'omitted';
type AnthropicThinkingParam =
  | {
      type: 'enabled';
      budget_tokens: number;
      display?: AnthropicThinkingDisplay;
    }
  | {
      type: 'adaptive';
      display?: AnthropicThinkingDisplay;
      block_binding?: { prefix_mismatch_behavior: 'drop_block' };
    };

type MessageCreateParamsWithThinking = MessageCreateParamsNonStreaming & {
  thinking?: AnthropicThinkingParam;
  // Anthropic beta feature: output_config.effort (requires beta header
  // effort-2025-11-24), not yet represented in the official SDK types we depend
  // on. Accepts the full ladder; xhigh/max are gated per model via
  // anthropicSupportedEffortTiers + clampReasoningEffort.
  //
  // 日本語
  // Anthropic のベータ機能 output_config.effort（ベータヘッダー effort-2025-11-24 が必要）。
  // 依存している公式 SDK の型にはまだ含まれていない。全段階を受け付けるが、xhigh/max はモデルごとに
  // anthropicSupportedEffortTiers + clampReasoningEffort で制限される。
  output_config?: { effort: ReasoningEffort };
  // 【補足】`A & B` は交差型（intersection type）。SDK の型に独自フィールドを足した拡張型を作っている。
};

// 【補足】Anthropic 用 ContentGenerator の本体。`implements ContentGenerator` は Java の implements と同様、
// generateContent / generateContentStream / embedContent の実装を型で保証する
// （Anthropic は埋め込み非対応のため embedContent は常に例外を投げる）。
export class AnthropicContentGenerator implements ContentGenerator {
  private client: Anthropic;
  private converter: AnthropicContentConverter;
  // Latch so the 'max' clamp warning fires once per generator lifetime
  // instead of on every request that needs the downgrade.
  // 'max' を丸めた警告を、段階を下げる必要があるリクエストのたびではなく、
  // ジェネレーターの生存期間中 1 回だけ出すためのラッチ（一度立てたら戻さないフラグ）。
  // 【補足】下の各 *Warned も同様の「1 回だけ警告」用フラグ。blockBindingUnsupported は
  // サーバーが block_binding 未対応と判明したら以後送らないためのフラグ（disableUnsupportedBlockBinding 参照）。
  private effortClampWarned = false;
  private budgetDropWarned = false;
  private temperatureDropWarned = false;
  private blockBindingUnsupported = false;
  // Stream watchdog tuning, resolved once (config field > env > default) so
  // the env read + any invalid-value warning happen per generator, not per
  // streaming request. Same guards the OpenAI pipeline applies — the two
  // wires must not differ on whether a stalled stream is recoverable
  // (issue #9005 finding 4).
  //
  // 日本語
  // ストリーム監視（watchdog）の調整値。（設定フィールド > 環境変数 > 既定値）の順で一度だけ解決するので、
  // 環境変数の読み取りや不正値の警告はストリーミングリクエストごとではなくジェネレーターごとに 1 回になる。
  // OpenAI のパイプラインと同じガードを適用している。停止したストリームが回復可能かどうかについて、
  // 2 つの通信経路の挙動が異なってはならないため（issue #9005 の指摘 4）。
  private readonly streamIdleTimeoutMs: number;
  private readonly streamMaxLifetimeMs: number;

  constructor(
    private contentGeneratorConfig: ContentGeneratorConfig,
    private readonly cliConfig: Config,
  ) {
    // One predicate drives the whole IdeaLab-style proxy compatibility
    // bundle: `Authorization: Bearer` auth, `claude-cli` User-Agent, and
    // `x-app: cli`. Two locally-named booleans for the same thing would
    // obscure that coupling and tempt a future contributor to split one
    // half of the bundle without the other.
    //
    // 日本語
    // 1 つの判定で、IdeaLab 系プロキシ互換の一式（`Authorization: Bearer` 認証、`claude-cli` の
    // User-Agent、`x-app: cli`）をまとめて切り替える。同じ意味の真偽値を 2 つ別名で持つと、この結合関係が
    // 見えにくくなり、将来の貢献者が一式の片方だけを分離したくなってしまう。
    const useProxyIdentity = !isAnthropicNativeBaseUrl(contentGeneratorConfig);
    const defaultHeaders = this.buildHeaders(useProxyIdentity);
    const baseURL = contentGeneratorConfig.baseUrl;
    // Configure fetch options for proxy support and timeout handling.
    // With proxy, dispatcher timeouts are disabled so SDK timeout controls the
    // request; without proxy, no custom dispatcher is installed.
    // プロキシ対応とタイムアウト処理のために fetch のオプションを設定する。
    // プロキシ使用時はディスパッチャー側のタイムアウトを無効にして SDK のタイムアウトに制御を任せる。
    // プロキシ未使用時は独自のディスパッチャーを設定しない。
    const runtimeOptions = buildRuntimeFetchOptions(
      'anthropic',
      this.cliConfig.getProxy(),
    );
    const sessionFetch = buildSessionAwareFetch(
      runtimeOptions.fetch,
      this.cliConfig,
      this.contentGeneratorConfig.customHeaders,
    );
    // SDK 0.36 ignores fetchOptions, so bind the dispatcher at the fetch boundary.
    // SDK 0.36 は fetchOptions を無視するため、fetch 関数の境界でディスパッチャーを結び付ける。
    const fetchWithDispatcher: typeof globalThis.fetch = (input, init) =>
      sessionFetch(input, { ...init, ...runtimeOptions.fetchOptions });
    // IdeaLab-style Anthropic proxies expect `Authorization: Bearer <token>`
    // instead of the SDK-default `x-api-key` header. Use the SDK's
    // `authToken` parameter (sends `Authorization: Bearer` natively) only
    // when targeting a non-Anthropic-native baseURL — direct
    // `api.anthropic.com` users keep the SDK-default `apiKey` (`x-api-key`)
    // path so they don't break against the Anthropic API itself.
    //
    // Pass `null` on the unused side rather than omitting it: the SDK
    // destructures with defaults (`apiKey = readEnv('ANTHROPIC_API_KEY') ?? null`,
    // same for `authToken`), and destructuring defaults fire ONLY for
    // `undefined`. Omitting the field would let `ANTHROPIC_API_KEY` /
    // `ANTHROPIC_AUTH_TOKEN` env back-fill it; the SDK's auth resolver
    // then prefers `apiKey` over `authToken`, so a user with
    // `ANTHROPIC_API_KEY=sk-ant-…` exported (common for anyone who also
    // runs Claude Code in the same shell) would ship their real Anthropic
    // key as `X-Api-Key` to the IdeaLab proxy — leaking the credential to
    // a third-party endpoint. Explicit `null` suppresses the back-fill
    // and forces the intended auth path.
    //
    // 日本語
    // IdeaLab 系の Anthropic プロキシは、SDK 既定の `x-api-key` ヘッダーではなく
    // `Authorization: Bearer <token>` を期待する。そこで、Anthropic ネイティブ以外の baseURL を対象に
    // するときだけ SDK の `authToken` パラメータ（ネイティブに `Authorization: Bearer` を送る）を使う。
    // `api.anthropic.com` に直接つなぐユーザーは SDK 既定の `apiKey`（`x-api-key`）経路を維持し、
    // Anthropic API 自体に対して壊れないようにする。
    //
    // 使わない側は省略せず `null` を渡す。SDK はデフォルト値付きの分割代入
    // （`apiKey = readEnv('ANTHROPIC_API_KEY') ?? null`、`authToken` も同様）を行うが、分割代入の
    // デフォルトは `undefined` のときにしか発動しない。フィールドを省略すると `ANTHROPIC_API_KEY` /
    // `ANTHROPIC_AUTH_TOKEN` 環境変数で補完されてしまい、さらに SDK の認証解決は `authToken` より
    // `apiKey` を優先する。そのため `ANTHROPIC_API_KEY=sk-ant-…` を export しているユーザー（同じシェルで
    // Claude Code も使う人にはよくある）は、本物の Anthropic キーを `X-Api-Key` として IdeaLab プロキシへ
    // 送ってしまい、第三者のエンドポイントに認証情報が漏れる。明示的な `null` でこの補完を抑止し、
    // 意図した認証経路を強制する。
    this.client = new Anthropic({
      ...(useProxyIdentity
        ? { authToken: contentGeneratorConfig.apiKey, apiKey: null }
        : { apiKey: contentGeneratorConfig.apiKey, authToken: null }),
      baseURL,
      timeout: resolveRequestTimeout(contentGeneratorConfig.timeout),
      maxRetries: contentGeneratorConfig.maxRetries,
      defaultHeaders,
      ...runtimeOptions,
      fetch: fetchWithDispatcher as unknown as AnthropicFetch,
    });

    this.converter = new AnthropicContentConverter(
      contentGeneratorConfig.model,
      contentGeneratorConfig.schemaCompliance,
      contentGeneratorConfig.enableCacheControl,
    );

    this.streamIdleTimeoutMs = resolveStreamIdleTimeoutMs(
      contentGeneratorConfig,
    );
    this.streamMaxLifetimeMs = resolveStreamMaxLifetimeMs(
      contentGeneratorConfig,
    );
  }

  // 【補足】非ストリーミングで 1 回分の応答を生成する。
  // singleAttempt（retryContext: AsyncLocalStorage で上位のリトライ層から渡される）が true なら、
  // SDK 内部のリトライを無効化（maxRetries: 0）して上位層にリトライ制御を任せる。
  // singleAttempt でなく block_binding 未対応エラーなら、その機能を無効化して自分自身を再帰呼び出しでやり直す。
  async generateContent(
    request: GenerateContentParameters,
  ): Promise<GenerateContentResponse> {
    const singleAttempt = retryContext.getStore()?.singleAttempt;
    let response: Message;
    let anthropicRequest: MessageCreateParamsWithThinking | undefined;
    // Wrap the caller's signal in a per-request child for the same reason as
    // generateContentStream: the Anthropic SDK leaks an abort listener onto
    // whatever signal it is handed, so keep that on a short-lived signal rather
    // than the caller's long-lived round signal.
    // 呼び出し元のシグナルを、generateContentStream と同じ理由でリクエストごとの子シグナルで包む。
    // Anthropic SDK は渡されたシグナルに abort リスナーを登録したまま外さない（リーク）ので、
    // 呼び出し元の長寿命なラウンド用シグナルではなく、短命なシグナルにそれを付けさせる。
    const parentSignal = request.config?.abortSignal;
    const perRequestAc = parentSignal
      ? createChildAbortController(parentSignal)
      : undefined;
    try {
      anthropicRequest = await this.buildRequest(request);
      runtimeDiagnostics.recordAnthropicWireRequest(anthropicRequest);
      const telemetryAttempt = reportAnthropicRequest(anthropicRequest);
      const headers = this.buildPerRequestHeaders(anthropicRequest);
      response = (await this.client.messages.create(anthropicRequest, {
        signal: perRequestAc?.signal,
        ...(headers ? { headers } : {}),
        ...(singleAttempt && { maxRetries: 0 }),
      })) as Message;
      reportAnthropicResponse(telemetryAttempt, response);
    } catch (error) {
      if (
        !singleAttempt &&
        anthropicRequest &&
        this.disableUnsupportedBlockBinding(error, anthropicRequest)
      ) {
        return this.generateContent(request);
      }
      throw redactProxyError(error);
    } finally {
      perRequestAc?.abort();
    }

    return this.converter.convertAnthropicResponseToLlm(response);
  }

  // 【補足】ストリーミングで応答を生成する。戻り値は AsyncGenerator（for await...of で逐次チャンクを
  // 受け取れる非同期イテレーター。Java の Iterator を非同期にしたようなもの）。
  // 手順: リクエスト構築 → stream: true で送信 → 監視ガード（withStreamGuards）で包む →
  // processStream で GenAI 形式に変換しながら yield する。
  async generateContentStream(
    request: GenerateContentParameters,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    const singleAttempt = retryContext.getStore()?.singleAttempt;
    const anthropicRequest = await this.buildRequest(request);
    const headers = this.buildPerRequestHeaders(anthropicRequest);
    const streamingRequest: MessageCreateParamsStreaming & {
      thinking?: AnthropicThinkingParam;
    } = {
      ...anthropicRequest,
      stream: true,
    };
    runtimeDiagnostics.recordAnthropicWireRequest(streamingRequest);
    const telemetryAttempt = reportAnthropicRequest(streamingRequest);

    // Wrap the caller's signal in a per-request child so the Anthropic SDK's
    // leaked abort listener (core.mjs fetchWithTimeout registers one with no
    // { once: true } and never removes it) lands on a short-lived signal
    // instead of piling up on the caller's long-lived round signal. The
    // OpenAI pipeline wraps its stream the same way for the identical leak.
    // 呼び出し元のシグナルをリクエストごとの子シグナルで包む。Anthropic SDK がリークさせる abort リスナー
    // （core.mjs の fetchWithTimeout が { once: true } 無しで登録し、外さない）を、呼び出し元の長寿命な
    // ラウンド用シグナルに積み上げず、短命なシグナルに付けさせるため。OpenAI のパイプラインも同じリークに
    // 対して同様にストリームを包んでいる。
    const perRequestAc = createChildAbortController(
      request.config?.abortSignal,
    );

    let stream: AsyncIterable<RawMessageStreamEvent>;
    try {
      markRequestDispatched();
      stream = (await this.client.messages.create(
        streamingRequest as MessageCreateParamsStreaming,
        {
          signal: perRequestAc.signal,
          ...(headers ? { headers } : {}),
          ...(singleAttempt && { maxRetries: 0 }),
        },
      )) as AsyncIterable<RawMessageStreamEvent>;
    } catch (error) {
      perRequestAc.abort();
      if (
        !singleAttempt &&
        this.disableUnsupportedBlockBinding(error, anthropicRequest)
      ) {
        return this.generateContentStream(request);
      }
      throw redactProxyError(error);
    }

    // Two guards wrap the stream, identical to the OpenAI pipeline (the SDK
    // `timeout` only bounds connect + first response). The inactivity
    // watchdog aborts + surfaces a retryable ETIMEDOUT after `idleMs` of no
    // events; the lifetime cap covers what the watchdog cannot — a drip-fed
    // stream (e.g. long runs of low-content `thinking_delta` frames) resets
    // the idle timer forever while never completing (issue #8597), so it
    // aborts once `maxLifetimeMs` of accumulated upstream-wait has passed.
    // `<= 0` disables each guard. Issue #9005 finding 4.
    //
    // 日本語
    // OpenAI のパイプラインと同じく、ストリームを 2 つのガードで包む（SDK の `timeout` は接続と最初の
    // 応答までしか制限しない）。無通信監視（inactivity watchdog）は `idleMs` の間イベントが無ければ中断し、
    // リトライ可能な ETIMEDOUT として表面化させる。寿命上限は watchdog では防げないケースをカバーする:
    // 少しずつ流れ続けるストリーム（例: 中身の薄い `thinking_delta` フレームが延々と続く）はアイドル
    // タイマーを永遠にリセットし続け、完了しない（issue #8597）。そこで上流待ちの累計が `maxLifetimeMs` に
    // 達したら中断する。各ガードは `<= 0` で無効化される。issue #9005 の指摘 4。
    const idleMs = this.streamIdleTimeoutMs;
    const maxLifetimeMs = this.streamMaxLifetimeMs;
    const guardedStream =
      idleMs > 0 || maxLifetimeMs > 0
        ? withStreamGuards(
            stream,
            idleMs,
            maxLifetimeMs,
            () => perRequestAc.abort(),
            request.config?.abortSignal,
          )
        : stream;

    // 【補足】singleAttempt（上位層がリトライを管理）なら素のストリーム処理、そうでなければ
    // 「空のストリームが返ってきたら非ストリーミングで再取得する」フォールバック付きの処理を使う。
    const redactedStream = this.redactStreamErrors(guardedStream);
    const inner = singleAttempt
      ? this.processStream(redactedStream, telemetryAttempt)
      : this.processStreamWithEmptyFallback(
          redactedStream,
          anthropicRequest,
          // The empty-stream fallback probe needs a signal that is still live
          // after the source stream drains. The shared stream guard aborts
          // `perRequestAc` in its `finally` the moment the source drains — which
          // happens before the probe runs — so pass the caller's signal instead;
          // the probe derives its own short-lived child from it.
          // 空ストリーム時のフォールバック確認には、元ストリームを読み切った後もまだ有効なシグナルが必要。
          // 共有のストリームガードは元ストリームを読み切った瞬間に finally で `perRequestAc` を中断する
          // （確認処理より前）ので、代わりに呼び出し元のシグナルを渡し、確認処理はそこから自前の短命な子を作る。
          request.config?.abortSignal,
          headers,
          telemetryAttempt,
        );
    // Abort the child once the stream is fully drained or abandoned; this
    // releases the SDK request and detaches the child's listener from the
    // caller's signal.
    // ストリームを読み切るか放棄された時点で子コントローラーを中断する。これにより SDK のリクエストが
    // 解放され、子が呼び出し元のシグナルに付けたリスナーも外れる。
    // 【補足】`async function*` は非同期ジェネレーター関数。`yield*` は別のジェネレーターの出力を
    // そのまま委譲する。singleAttempt でなく、まだ 1 チャンクも返していない段階で block_binding 未対応エラーになった場合のみ、
    // 機能を外して最初からやり直す（途中まで返した後の再試行は出力が重複するため行わない）。
    const disableUnsupportedBlockBinding = (error: unknown) =>
      this.disableUnsupportedBlockBinding(error, anthropicRequest);
    const retryWithoutBlockBinding = () => this.generateContentStream(request);
    async function* drainThenCleanup(): AsyncGenerator<GenerateContentResponse> {
      let yielded = false;
      try {
        for await (const chunk of inner) {
          yielded = true;
          yield chunk;
        }
      } catch (error) {
        if (
          !singleAttempt &&
          !yielded &&
          disableUnsupportedBlockBinding(error)
        ) {
          perRequestAc.abort();
          yield* await retryWithoutBlockBinding();
        } else {
          throw error;
        }
      } finally {
        perRequestAc.abort();
      }
    }
    return drainThenCleanup();
  }

  async embedContent(
    _request: EmbedContentParameters,
  ): Promise<EmbedContentResponse> {
    throw new Error('Anthropic does not support embeddings.');
  }
  private buildHeaders(useProxyIdentity: boolean): Record<string, string> {
    // Beta headers are computed per-request in buildPerRequestHeaders so they
    // stay in sync with what the request body actually carries — see #3788
    // review feedback. Constructor headers carry User-Agent, the
    // proxy-only `x-app: cli` (when useProxyIdentity is true), and any
    // user-supplied custom headers EXCEPT anthropic-beta (any casing):
    // the per-request path owns that header, and copying it into
    // defaultHeaders would cause two physical headers on the wire (one
    // mixed-case, one lowercase) when the per-request override fires.
    //
    // 日本語
    // ベータヘッダーは、リクエスト本文に実際に含まれる内容と一致させるため buildPerRequestHeaders で
    // リクエストごとに計算する（#3788 のレビュー指摘を参照）。コンストラクタで設定するヘッダーは
    // User-Agent、プロキシ専用の `x-app: cli`（useProxyIdentity が true のとき）、そしてユーザー指定の
    // カスタムヘッダー（anthropic-beta は大文字小文字を問わず除く）。anthropic-beta はリクエストごとの
    // 処理が管理しており、defaultHeaders にコピーするとリクエストごとの上書き時に物理的なヘッダーが
    // 2 つ（大文字混じりと小文字）送られてしまう。
    const version = this.cliConfig.getCliVersion() || 'unknown';
    // For non-Anthropic-native baseURLs (IdeaLab-style proxies), present as
    // `claude-cli` + `x-app: cli` to satisfy proxy Team rules that restrict
    // usage by client identity. For api.anthropic.com itself we keep the
    // truthful QwenCode User-Agent so usage isn't misattributed to Claude
    // CLI in Anthropic's logs/quotas, and we don't ship the proxy-specific
    // `x-app` header. Predicate is computed once at construction and shared
    // with the auth-mode decision so the bundle stays internally consistent.
    //
    // 日本語
    // Anthropic ネイティブでない baseURL（IdeaLab 系プロキシ）に対しては、クライアントの識別で利用を
    // 制限するプロキシの Team ルールを満たすため `claude-cli` + `x-app: cli` として名乗る。
    // api.anthropic.com そのものに対しては正直な QwenCode の User-Agent を保ち、Anthropic のログや
    // クォータで Claude CLI の利用と誤認されないようにし、プロキシ専用の `x-app` ヘッダーも送らない。
    // この判定は構築時に一度だけ計算し、認証方式の判断と共有して一式の整合性を保つ。
    const userAgent = useProxyIdentity
      ? `claude-cli/${version} (external, cli)`
      : `QwenCode/${version} (${process.platform}; ${process.arch})`;
    const { customHeaders } = this.contentGeneratorConfig;

    const headers: Record<string, string> = {
      'User-Agent': userAgent,
    };
    if (useProxyIdentity) {
      headers['x-app'] = 'cli';
    }
    if (customHeaders) {
      for (const [key, value] of Object.entries(customHeaders)) {
        if (key.toLowerCase() === 'anthropic-beta') continue;
        headers[key] = value;
      }
    }
    return headers;
  }

  /**
   * Compute `anthropic-beta` from the actual fields present in the request
   * body. Keeps the header consistent with the body even when a per-request
   * `thinkingConfig.includeThoughts: false` opt-out drops `thinking` /
   * `output_config` after the constructor has already run.
   *
   * User-supplied `customHeaders['anthropic-beta']` flags are merged in (and
   * deduped) so the per-request override doesn't wipe out the existing
   * customHeaders escape hatch for unrelated beta features. The lookup is
   * case-insensitive — HTTP header names are case-insensitive by spec, so a
   * user-configured `Anthropic-Beta` or `ANTHROPIC-BETA` is honored too.
   *
   * 日本語
   * リクエスト本文に実際に含まれるフィールドから `anthropic-beta` ヘッダーを計算する。コンストラクタ実行後に
   * リクエストごとの `thinkingConfig.includeThoughts: false` 指定で `thinking` / `output_config` が
   * 落とされた場合でも、ヘッダーと本文の整合性が保たれる。
   *
   * ユーザー指定の `customHeaders['anthropic-beta']` のフラグもマージ（重複除去）するので、無関係な
   * ベータ機能のための既存の customHeaders による逃げ道がリクエストごとの上書きで消えない。
   * 照合は大文字小文字を区別しない（HTTP ヘッダー名は仕様上大文字小文字を区別しないため、
   * ユーザーが設定した `Anthropic-Beta` や `ANTHROPIC-BETA` も尊重する）。
   */
  private buildPerRequestHeaders(
    anthropicRequest: MessageCreateParamsWithThinking,
  ): Record<string, string> | undefined {
    const betas: string[] = [];

    for (const flag of this.collectCustomBetaFlags()) {
      betas.push(flag);
    }

    if (anthropicRequest.thinking) {
      betas.push('interleaved-thinking-2025-05-14');
      if (
        anthropicRequest.thinking.type === 'adaptive' &&
        anthropicRequest.thinking.block_binding
      ) {
        betas.push('thinking-binding-controls-2026-08-01');
      }
    }
    if (anthropicRequest.output_config) {
      betas.push('effort-2025-11-24');
    }

    // The `prompt-caching-scope-2026-01-05` beta is meaningful only when
    // the body actually carries a `cache_control: { …, scope: 'global' }`
    // entry. The converter emits those entries on the system text block
    // (the static-prefix block when the system prompt is split)
    // and the last tool entry when `useGlobalCacheScope` is true (gated
    // on `enableCacheControl !== false` AND `forceGlobalCacheScope`).
    // Scan the assembled request body for that field rather than
    // re-deriving the gate here, so:
    //   1. The beta and the body-side field share a single source of
    //      truth — there's no window between sampling the predicate and
    //      emitting the body where the two could diverge.
    //   2. The degenerate empty-system + no-tools case (predicate true,
    //      body has nothing to attach scope to) doesn't ship the beta as
    //      dead weight.
    //   3. Anthropic-compatible proxies that disable cache stay clean —
    //      no body-side scope field means no beta either.
    //
    // 日本語
    // `prompt-caching-scope-2026-01-05` ベータは、本文に `cache_control: { …, scope: 'global' }` が
    // 実際に含まれるときだけ意味を持つ。コンバーターはそのエントリを、システムのテキストブロック
    // （システムプロンプトを分割した場合は静的な前半部分のブロック）と、`useGlobalCacheScope` が true の
    // ときの最後のツールエントリに出力する（`enableCacheControl !== false` かつ `forceGlobalCacheScope`
    // が条件）。ここで条件を再計算するのではなく、組み立て済みの本文をそのフィールドについて走査することで:
    //   1. ベータと本文側のフィールドが唯一の情報源を共有し、判定の評価と本文の出力の間で
    //      両者がずれる余地がなくなる。
    //   2. システムが空でツールも無い退化ケース（判定は true だが本文に scope を付ける場所が無い）で、
    //      無意味なベータを送らずに済む。
    //   3. キャッシュを無効化している Anthropic 互換プロキシでは、本文に scope が無いのでベータも付かない。
    if (this.hasGlobalCacheScopeOnWire(anthropicRequest)) {
      betas.push('prompt-caching-scope-2026-01-05');
    }

    // Sent defensively whenever the body carries `ttl: '1h'`. Live
    // verification against the Anthropic Messages API (via Vertex AI)
    // found this header has no observable effect there -- identical
    // `ephemeral_1h_input_tokens` with and without it across every
    // currently-active model -- but omitting it risks a hard 400 on any
    // Anthropic-compatible backend that still enforces the beta gate.
    //
    // 日本語
    // 本文に `ttl: '1h'` が含まれるときは念のため常に送る。Anthropic Messages API（Vertex AI 経由）での
    // 実地検証では、このヘッダーに観測できる効果は無かった（現行のすべてのモデルで、ヘッダーの有無に
    // かかわらず `ephemeral_1h_input_tokens` は同一）。ただし省略すると、まだベータの制限を課している
    // Anthropic 互換バックエンドで 400 エラーになる危険がある。
    if (this.hasExtendedCacheTtlOnWire(anthropicRequest)) {
      betas.push('extended-cache-ttl-2025-04-11');
    }

    // 【補足】Set で重複を除き、カンマ区切りの 1 ヘッダーにまとめる。ベータが無ければヘッダー自体を付けない。
    if (betas.length === 0) return undefined;
    const unique = Array.from(new Set(betas));
    return { 'anthropic-beta': unique.join(',') };
  }

  // 【補足】エラーが「互換エンドポイントが thinking.block_binding フィールドを知らない」ことによる
  // 400 かを判定し、そうなら blockBindingUnsupported を立てて true を返す（呼び出し側はやり直す）。
  // 対象は adaptive thinking で block_binding を送った非ネイティブ endpoint のみ。メッセージに
  // block_binding と「未知のフィールド」系の文言が両方含まれる場合に限定して誤判定を防いでいる。
  private disableUnsupportedBlockBinding(
    error: unknown,
    request: MessageCreateParamsWithThinking,
  ): boolean {
    if (
      !request.thinking ||
      request.thinking.type !== 'adaptive' ||
      !request.thinking.block_binding ||
      isAnthropicNativeBaseUrl(this.contentGeneratorConfig)
    ) {
      return false;
    }
    const status = getErrorStatus(error);
    if (status !== undefined && status !== 400) return false;
    const message = error instanceof Error ? error.message : '';
    if (
      !/block_binding/i.test(message) ||
      !/(extra inputs are not permitted|unknown field|unrecognized field|unsupported field)/i.test(
        message,
      )
    ) {
      return false;
    }
    if (!this.blockBindingUnsupported) {
      this.blockBindingUnsupported = true;
      debugLogger.warn(
        'Anthropic-compatible endpoint rejected thinking.block_binding; retrying without it.',
      );
    }
    return true;
  }

  /**
   * Whether to ATTACH the body-side `scope: 'global'` field on
   * `cache_control` entries this request. Requires
   * `enableCacheControl !== false` AND an explicit
   * `forceGlobalCacheScope: true` opt-in.
   *
   * Global scope is opt-in for EVERY baseURL, Anthropic-native included
   * (issue #15039). The API rejects a global breakpoint unless every
   * preceding block is globally scoped too, and this converter can only
   * afford one breakpoint on the tool list — Anthropic caps a request at
   * four cache breakpoints, so marking each of the dozens of tools a real
   * session sends is not available. With two or more tools the mixed
   * shape therefore 400s on the first prompt of every session, which is
   * worse than no cross-session caching: session-scoped breakpoints keep
   * working and still cache the tool and system prefixes within a
   * session. `forceGlobalCacheScope` stays as the escape hatch for
   * backends whose validation differs (issue #6642).
   *
   * Computed per request: `Config.handleModelChange()` hot-updates
   * `enableCacheControl` in-place on the qwen-oauth path (without
   * recreating the ContentGenerator); non-qwen-oauth providers refresh
   * via generator recreation, which captures `baseUrl` fresh at
   * construct time (not mutated). Reading both fields each request is
   * the right defense — cheap and avoids stale-cache surprises if the
   * hot-update list ever expands.
   *
   * The matching `prompt-caching-scope-2026-01-05` beta header is NOT
   * gated on this predicate directly; instead `buildPerRequestHeaders`
   * scans the assembled body via `hasGlobalCacheScopeOnWire` so the beta
   * and the body field always agree even in degenerate cases (e.g.
   * empty-system + no-tools request — predicate true, body has nothing
   * to attach scope to, beta correctly suppressed).
   *
   * 日本語
   * このリクエストで `cache_control` エントリに本文側の `scope: 'global'` フィールドを「付ける」かどうか。
   * `enableCacheControl !== false` かつ、明示的な `forceGlobalCacheScope: true` のオプトインが必要。
   *
   * グローバルスコープは、Anthropic ネイティブを含むすべての baseURL でオプトイン方式（issue #15039）。
   * API は、手前のすべてのブロックもグローバルスコープでない限りグローバルなブレークポイントを拒否するが、
   * このコンバーターがツール一覧に使えるブレークポイントは 1 つだけ（Anthropic は 1 リクエストあたり
   * キャッシュのブレークポイントを 4 つまでに制限しており、実際のセッションが送る数十個のツールすべてに
   * 印を付けることはできない）。そのためツールが 2 つ以上あると、混在した形がすべてのセッションの最初の
   * プロンプトで 400 になり、セッションをまたぐキャッシュが無い状態より悪い。セッションスコープの
   * ブレークポイントは引き続き機能し、セッション内ではツールとシステムの前半部分をキャッシュできる。
   * `forceGlobalCacheScope` は、検証の挙動が異なるバックエンド向けの逃げ道として残している（issue #6642）。
   *
   * リクエストごとに計算する: qwen-oauth 経路では `Config.handleModelChange()` が `enableCacheControl` を
   * その場で更新する（ContentGenerator を作り直さない）。qwen-oauth 以外のプロバイダーはジェネレーターの
   * 再生成で更新され、`baseUrl` は構築時に新しく取り込まれる（変更されない）。両フィールドを毎回読むのが
   * 正しい防御で、コストも小さく、ホット更新の対象が将来増えても古いキャッシュによる驚きを避けられる。
   *
   * 対応する `prompt-caching-scope-2026-01-05` ベータヘッダーはこの判定に直接は連動しない。代わりに
   * `buildPerRequestHeaders` が `hasGlobalCacheScopeOnWire` で組み立て済みの本文を走査するので、
   * 退化ケース（例: システムが空でツールも無い — 判定は true だが scope を付ける場所が無く、ベータは
   * 正しく抑止される）でもベータと本文のフィールドが常に一致する。
   */
  private useGlobalCacheScope(): boolean {
    if (this.contentGeneratorConfig.enableCacheControl === false) {
      return false;
    }
    return this.contentGeneratorConfig.forceGlobalCacheScope === true;
  }

  /**
   * Whether the assembled request body carries any
   * `cache_control: { …, scope: 'global' }` entry. Scans the system
   * block (when present as TextBlockParam[]) and the tools array — these
   * are the only two places the converter attaches scoped cache control.
   * Used to gate the `prompt-caching-scope-2026-01-05` beta header so it
   * never ships without a matching body field, and conversely so the
   * field never ships without the beta declaring it.
   *
   * 日本語
   * 組み立て済みのリクエスト本文に `cache_control: { …, scope: 'global' }` のエントリがあるか。
   * システムブロック（TextBlockParam[] の場合）とツール配列を走査する。コンバーターがスコープ付きの
   * キャッシュ制御を付けるのはこの 2 か所だけ。`prompt-caching-scope-2026-01-05` ベータヘッダーの
   * 判定に使い、対応する本文フィールド無しでベータを送ること、逆にベータの宣言無しでフィールドを
   * 送ることの両方を防ぐ。
   */
  private hasGlobalCacheScopeOnWire(
    req: MessageCreateParamsWithThinking,
  ): boolean {
    const isGlobalScope = (block: unknown): boolean => {
      if (!block || typeof block !== 'object') return false;
      const cc = (block as { cache_control?: unknown }).cache_control;
      if (!cc || typeof cc !== 'object') return false;
      return (cc as { scope?: string }).scope === 'global';
    };

    if (Array.isArray(req.system)) {
      for (const block of req.system) {
        if (isGlobalScope(block)) return true;
      }
    }
    if (Array.isArray(req.tools)) {
      for (const tool of req.tools) {
        if (isGlobalScope(tool)) return true;
      }
    }
    return false;
  }

  /**
   * Whether the assembled request body carries any
   * `cache_control: { ..., ttl: '1h' }` entry. Scans the system block,
   * tools array, and message content blocks — every place the converter
   * attaches `cache_control` (system text, last tool, trailing user
   * message). Used to gate the `extended-cache-ttl-2025-04-11` beta
   * header defensively: live verification found the header has no
   * observable effect on this proxy/Vertex backend (identical
   * `ephemeral_1h_input_tokens` with and without it), but a hard
   * requirement can't be ruled out for every Anthropic-compatible
   * backend, so it is sent whenever the body actually requests the 1h
   * tier -- same single-source-of-truth pattern as
   * {@link hasGlobalCacheScopeOnWire}.
   *
   * 日本語
   * 組み立て済みのリクエスト本文に `cache_control: { ..., ttl: '1h' }` のエントリがあるか。
   * システムブロック、ツール配列、メッセージのコンテンツブロックを走査する（コンバーターが
   * `cache_control` を付ける全箇所: システムテキスト、最後のツール、末尾のユーザーメッセージ）。
   * `extended-cache-ttl-2025-04-11` ベータヘッダーを念のため付けるかの判定に使う。実地検証では、
   * このプロキシ/Vertex バックエンドでヘッダーの観測可能な効果は無かった（有無で
   * `ephemeral_1h_input_tokens` は同一）が、すべての Anthropic 互換バックエンドで必須でないとは
   * 言い切れないため、本文が実際に 1 時間の段階を要求するときは常に送る。
   * {@link hasGlobalCacheScopeOnWire} と同じ「唯一の情報源」パターン。
   */
  private hasExtendedCacheTtlOnWire(
    req: MessageCreateParamsWithThinking,
  ): boolean {
    const hasTtl1h = (block: unknown): boolean => {
      if (!block || typeof block !== 'object') return false;
      const cc = (block as { cache_control?: unknown }).cache_control;
      if (!cc || typeof cc !== 'object') return false;
      return (cc as { ttl?: string }).ttl === '1h';
    };

    if (Array.isArray(req.system)) {
      for (const block of req.system) {
        if (hasTtl1h(block)) return true;
      }
    }
    if (Array.isArray(req.tools)) {
      for (const tool of req.tools) {
        if (hasTtl1h(tool)) return true;
      }
    }
    if (Array.isArray(req.messages)) {
      for (const message of req.messages) {
        if (!Array.isArray(message.content)) continue;
        for (const block of message.content) {
          if (hasTtl1h(block)) return true;
        }
      }
    }
    return false;
  }

  /**
   * Read every customHeaders entry whose key (case-insensitively) is
   * `anthropic-beta` and yield the comma-separated flags from each. Multiple
   * matching entries are concatenated; later ones may produce duplicates
   * which the caller dedupes.
   *
   * 日本語
   * キーが（大文字小文字を区別せず）`anthropic-beta` である customHeaders のエントリをすべて読み、
   * それぞれのカンマ区切りのフラグを返す。一致するエントリが複数あれば連結する。後のエントリで
   * 重複が生じうるが、それは呼び出し側で除去する。
   */
  private collectCustomBetaFlags(): string[] {
    const customHeaders = this.contentGeneratorConfig.customHeaders;
    if (!customHeaders) return [];

    const flags: string[] = [];
    for (const [key, value] of Object.entries(customHeaders)) {
      if (key.toLowerCase() !== 'anthropic-beta') continue;
      if (typeof value !== 'string' || !value) continue;
      for (const flag of value.split(',')) {
        const trimmed = flag.trim();
        if (trimmed) flags.push(trimmed);
      }
    }
    return flags;
  }

  // 【補足】GenAI 形式のリクエストを Anthropic Messages API のリクエスト本文に変換する中核処理。
  // 大まかな手順:
  //   1. サンプリングパラメータ（max_tokens / temperature 等）と effort / thinking / output_config を決める
  //   2. プロバイダー判定（DeepSeek / ネイティブ Anthropic / プロキシ経由の Claude）に応じて、
  //      履歴中の thinking ブロックの扱い（注入・除去・テキスト化・署名補完）を決める
  //   3. converter で system / messages / tools を変換し、1 つのリクエストオブジェクトにまとめる
  private async buildRequest(
    request: GenerateContentParameters,
  ): Promise<MessageCreateParamsWithThinking> {
    const sampling = this.buildSamplingParameters(request);
    // Normalize reasoning.effort once per request (clamps DeepSeek-only
    // 'max' to 'high' for stricter Anthropic backends and logs the
    // downgrade once). Both the thinking budget ladder and output_config
    // consume the result so the wire shape stays internally consistent.
    // reasoning.effort をリクエストごとに 1 回正規化する（DeepSeek 専用の 'max' を、より厳格な Anthropic
    // バックエンド向けに 'high' へ丸め、その段階下げを 1 回だけログに出す）。thinking の予算段階と
    // output_config の両方がこの結果を使うので、送信する形が内部で矛盾しない。
    const effectiveEffort = this.resolveEffectiveEffort(request);
    let thinking = this.buildThinkingConfig(request, effectiveEffort);
    const outputConfig = this.buildOutputConfig(request, effectiveEffort);

    // Compute per-request: `Config.setModel()` mutates contentGeneratorConfig
    // in place, so a constructor-time cache could go stale on a runtime
    // model switch. The detector is cheap (URL parse + string compare).
    // リクエストごとに計算する。`Config.setModel()` は contentGeneratorConfig をその場で書き換えるため、
    // 構築時にキャッシュすると実行中のモデル切り替えで古くなりうる。判定は軽い（URL 解析と文字列比較）。
    // 【補足】'anthropic-manual' プロファイルでは budget_tokens を max_tokens - 1 以下に抑え、
    // 1024 未満になるなら thinking 自体を外す。thinking が残り temperature が指定されていれば 1 に固定する
    // （【推測】Anthropic は extended thinking 時に temperature 1 以外を受け付けないため）。
    const profile = this.getReasoningCapabilities()?.profile;
    if (profile === 'anthropic-manual' && thinking?.type === 'enabled') {
      const budget = Math.min(thinking.budget_tokens, sampling.max_tokens - 1);
      thinking =
        budget >= 1024 ? { ...thinking, budget_tokens: budget } : undefined;
      if (thinking && sampling.temperature !== undefined)
        sampling.temperature = 1;
    }
    const isDeepSeek =
      isDeepSeekAnthropicHostname(this.contentGeneratorConfig) ||
      (profile
        ? profile === 'deepseek-anthropic'
        : isDeepSeekAnthropicProvider(this.contentGeneratorConfig));

    // On DeepSeek the converter must keep history aligned with the top-level
    // `thinking` parameter to avoid HTTP 400:
    //   - thinking on  → inject empty thinking on tool_use turns missing one
    //                    (issue #3786 trigger)
    //   - thinking off → strip pre-existing thinking blocks from assistant
    //                    history so a request without `thinking` config
    //                    doesn't ship stray thinking blocks. Matters for
    //                    code paths that pass `includeThoughts: false`
    //                    against a session whose history already contains
    //                    `thought: true` parts (suggestionGenerator /
    //                    ArenaManager / forkedAgent).
    //
    // 日本語
    // DeepSeek では、HTTP 400 を避けるため、コンバーターは履歴をトップレベルの `thinking` パラメータと
    // 整合させる必要がある:
    //   - thinking 有効 → thinking が欠けている tool_use ターンに空の thinking を注入する（issue #3786 の原因）
    //   - thinking 無効 → アシスタント履歴に既にある thinking ブロックを取り除き、`thinking` 設定の無い
    //                    リクエストに余計な thinking ブロックが混ざらないようにする。履歴に既に
    //                    `thought: true` の Part を含むセッションに対して `includeThoughts: false` を渡す
    //                    コード経路（suggestionGenerator / ArenaManager / forkedAgent）で重要になる。
    const deepseekThinkingOn = isDeepSeek && !!thinking;
    const stripAssistantThinking = isDeepSeek && !thinking;
    // Proxy-hosted Claude: a non-DeepSeek backend on a non-native base URL.
    // Its wire shape is Anthropic's, while its history may carry thinking
    // blocks recorded by another provider without a signature.
    // プロキシ経由の Claude: ネイティブでない baseURL 上の、DeepSeek 以外のバックエンド。送信形式は
    // Anthropic のものだが、履歴には別プロバイダーが記録した署名なしの thinking ブロックが含まれうる。
    const isNativeAnthropic = isAnthropicNativeBaseUrl(
      this.contentGeneratorConfig,
    );
    const isProxyHostedClaude = !isDeepSeek && !isNativeAnthropic;
    const demoteForeignThoughtToText =
      isProxyHostedClaude &&
      !!thinking &&
      this.modelSupportsAdaptiveThinking(true);
    // Native signature requirements apply to replayed history even when the
    // current request disables thinking or uses a non-adaptive model.
    // ネイティブの署名要件は、今回のリクエストで thinking を無効にしていても、adaptive 非対応モデルでも、
    // 再送する履歴に対して適用される。
    const dropUnsignedAssistantThinking =
      (!isDeepSeek && isNativeAnthropic) || demoteForeignThoughtToText;
    // Strict Anthropic-compatible proxies (verified against SGLang v0.5.19,
    // #11772; llama.cpp/vLLM expected to behave the same but untested)
    // reject a `thinking` block with no `signature` field at all (HTTP 400,
    // e.g. SGLang `thinking.signature`) while accepting an empty signature.
    // The repaired blocks come from HISTORY, not the outgoing request, so
    // this is deliberately not gated on `thinking`: the #11772 consumers
    // (auto-memory extraction, prompt suggestions, skill review) fork with
    // `includeThoughts: false` and still replay unsigned blocks. 4.6+
    // adaptive models are excluded — that quadrant is owned by
    // `dropUnsignedAssistantThinking` (an empty string cannot stand in for
    // the native API's opaque signature), and the two passes must stay
    // disjoint so the 4.6+ wire shape never changes. Unknown or unversioned
    // model ids parse as non-adaptive and keep the fill — that is exactly
    // what a custom SGLang model id needs. Native requests use the separate
    // unsigned-thinking cleanup.
    // https://github.com/QwenLM/qwen-code/issues/11772
    //
    // 日本語
    // 厳格な Anthropic 互換プロキシ（SGLang v0.5.19 で確認、#11772。llama.cpp/vLLM も同様と思われるが未検証）は、
    // `signature` フィールド自体が無い `thinking` ブロックを拒否する（HTTP 400。例: SGLang の
    // `thinking.signature`）が、空の署名は受け付ける。補修対象のブロックは送信リクエストではなく履歴から
    // 来るので、意図的に `thinking` の有無を条件にしていない。#11772 の利用者（自動メモリ抽出、
    // プロンプト候補、スキルレビュー）は `includeThoughts: false` でフォークしても署名なしブロックを再送する。
    // 4.6 以降の adaptive モデルは対象外: その領域は `dropUnsignedAssistantThinking` が担当する（空文字列は
    // ネイティブ API の不透明な署名の代わりにならない）。2 つの処理は互いに重ならないようにし、4.6 以降の
    // 送信形式が決して変わらないようにする必要がある。不明・バージョン無しのモデル ID は非 adaptive として
    // 解析され、補完の対象に残る — これはまさに独自の SGLang モデル ID に必要な挙動。ネイティブへの
    // リクエストは別の「署名なし thinking の除去」処理を使う。
    const fillUnsignedThinkingSignature =
      isProxyHostedClaude && !this.modelSupportsAdaptiveThinking(true);
    // Opus/Sonnet 4.6+ and every 5.x family reject a request whose final
    // message has role 'assistant' ("assistant message prefill") with a
    // hard 400 — per Anthropic's own migration guidance this is a
    // model-generation behavior change, identical on the native API,
    // Vertex AI, and Bedrock, so (unlike the signature workaround above)
    // this is NOT gated on baseURL.
    //
    // 日本語
    // Opus/Sonnet 4.6 以降とすべての 5.x ファミリーは、最後のメッセージが role 'assistant'
    // （「アシスタントメッセージの先行入力（prefill）」）のリクエストを 400 で拒否する。Anthropic 自身の
    // 移行ガイドによればこれはモデル世代による挙動変更で、ネイティブ API・Vertex AI・Bedrock で同一なので、
    // （上の署名の回避策と違い）baseURL では条件分けしない。
    const stripTrailingAssistantPrefill =
      this.modelSupportsAdaptiveThinking(true);

    // Sample the live cache-control flags once per request and forward
    // them to the converter (body-side `cache_control`). The converter's
    // constructor-time value would otherwise diverge from the live value
    // on the qwen-oauth path, where `Config.handleModelChange()`
    // hot-updates `enableCacheControl` in place without recreating the
    // ContentGenerator. (Non-qwen-oauth providers refresh via generator
    // recreation, so `baseUrl` is captured fresh at construct time, not
    // mutated mid-session — defensive per-request reads on both fields
    // cover both paths.) `useGlobalCacheScope` requires
    // `enableCacheControl` (true only when caching is on AND
    // `forceGlobalCacheScope` is set) and governs whether the body's
    // `cache_control` entries carry `scope: 'global'`. The matching
    // `prompt-caching-scope-2026-01-05` beta isn't passed through this
    // sample — `buildPerRequestHeaders` instead scans the assembled body
    // via `hasGlobalCacheScopeOnWire` so beta and body field share a
    // single source of truth.
    //
    // 日本語
    // 現在のキャッシュ制御フラグをリクエストごとに 1 回取得し、コンバーターへ渡す（本文側の `cache_control`）。
    // そうしないと、qwen-oauth 経路では `Config.handleModelChange()` が ContentGenerator を作り直さずに
    // `enableCacheControl` をその場で更新するため、コンバーターが構築時に受け取った値と現在値がずれてしまう。
    // （qwen-oauth 以外のプロバイダーはジェネレーター再生成で更新されるため、`baseUrl` は構築時に新しく
    // 取り込まれ、セッション途中で変わらない。両フィールドを毎回読む防御的な実装で両方の経路をカバーする。）
    // `useGlobalCacheScope` は `enableCacheControl` を前提とし（キャッシュが有効かつ `forceGlobalCacheScope`
    // 指定時のみ true）、本文の `cache_control` エントリに `scope: 'global'` を付けるかを決める。
    // 対応する `prompt-caching-scope-2026-01-05` ベータはこの取得値を経由しない。代わりに
    // `buildPerRequestHeaders` が `hasGlobalCacheScopeOnWire` で組み立て済み本文を走査するので、
    // ベータと本文のフィールドが唯一の情報源を共有する。
    const enableCacheControl =
      this.contentGeneratorConfig.enableCacheControl !== false;
    const useGlobalCacheScope = this.useGlobalCacheScope();
    const cacheRetention = this.contentGeneratorConfig.cacheRetention;
    const cacheRetentionByBlock =
      this.contentGeneratorConfig.cacheRetentionByBlock;

    const { system, messages } = this.converter.convertLlmRequestToAnthropic(
      request,
      {
        // DeepSeek normalization and injection run together. Proxy-hosted
        // Claude is split two ways: non-4.6 models fill `signature: ''`
        // (strict serde only requires the key to be present), while 4.6+
        // adaptive models drop unsigned blocks, since an empty string
        // cannot stand in for the native API's opaque signature. The two
        // quadrants are disjoint by construction.
        // DeepSeek 向けの正規化と注入は常にセットで行う。プロキシ経由の Claude は 2 通りに分かれる:
        // 4.6 未満のモデルは `signature: ''` を補う（厳格な serde はキーの存在だけを要求する）一方、
        // 4.6 以降の adaptive モデルは署名なしブロックを削除する（空文字列はネイティブ API の不透明な
        // 署名の代わりにならないため）。2 つの領域は構造上重ならない。
        normalizeAssistantThinkingSignature: deepseekThinkingOn,
        injectThinkingOnToolUseTurns: deepseekThinkingOn,
        dropUnsignedAssistantThinking,
        demoteForeignThoughtToText,
        fillUnsignedThinkingSignature,
        stripAssistantThinking,
        stripTrailingAssistantPrefill,
        // Manual (non-adaptive) extended thinking requires an assistant
        // turn to begin with a thinking block whenever a tool_use remains
        // in it; adaptive thinking relaxes this. Applied to every such turn
        // in history, not just the latest -- see
        // ensureLeadingAssistantThinking's doc in the converter.
        // 手動（非 adaptive）の extended thinking では、tool_use が残っているアシスタントターンは
        // thinking ブロックで始まる必要がある（adaptive thinking ではこの制約が緩い）。最新のターンだけで
        // なく履歴中の該当ターンすべてに適用する — コンバーターの ensureLeadingAssistantThinking の説明を参照。
        ensureLeadingAssistantThinking: thinking?.type === 'enabled',
        enableCacheControl,
        useGlobalCacheScope,
        cacheRetention,
        cacheRetentionByBlock,
        // Read per request (not latched at construction): the client
        // re-records the prefix whenever it rebuilds the system prompt
        // (memory refresh, model change), and the converter fails open to
        // the single-block layout when the request's system text doesn't
        // start with it (subagent prompts, stale prefix).
        // リクエストごとに読む（構築時に固定しない）。クライアントはシステムプロンプトを再構築する
        // たび（メモリ更新、モデル変更）に前半部分を記録し直す。リクエストのシステムテキストがそれで
        // 始まらない場合（サブエージェントのプロンプト、古い前半部分）、コンバーターは安全側に倒して
        // 単一ブロックの構成にする。
        staticSystemPrefix: this.cliConfig.getStaticSystemPrefix(),
      },
    );

    const tools = request.config?.tools
      ? await this.converter.convertLlmToolsToAnthropic(request.config.tools, {
          enableCacheControl,
          useGlobalCacheScope,
          cacheRetention,
          cacheRetentionByBlock,
        })
      : undefined;

    // Map Gemini-style toolConfig.functionCallingConfig.mode to Anthropic's
    // tool_choice. Without this, the API defaults to tool_choice=auto and
    // the model may legitimately skip tool calls — a problem for structured
    // side queries (e.g. the AUTO-mode classifier's respond_in_schema) where
    // the model must emit a tool call. Adaptive-thinking models (Claude
    // 4.6+) compound this by consuming output budget on server-driven
    // thinking before any tool_use, making forced tool_choice essential.
    // Opus 5.5, Sonnet 5.5, Fable 5.1 and Mythos 5.1 reject type "any" and
    // "tool" with a 400, so those ids fall back to auto plus an explicit
    // instruction. Callers already read either the tool arguments or JSON
    // text (BaseLlmClient.generateJson).
    //
    // 日本語
    // Gemini 形式の toolConfig.functionCallingConfig.mode を Anthropic の tool_choice に対応付ける。
    // これが無いと API は既定で tool_choice=auto となり、モデルが正当にツール呼び出しを省略しうる。
    // これは、モデルが必ずツール呼び出しを出力しなければならない構造化された副問い合わせ（例: AUTO モードの
    // 分類器の respond_in_schema）で問題になる。adaptive thinking のモデル（Claude 4.6 以降）は tool_use の
    // 前にサーバー主導の thinking で出力予算を消費するため問題が悪化し、tool_choice の強制が不可欠になる。
    // Opus 5.5、Sonnet 5.5、Fable 5.1、Mythos 5.1 は type "any" と "tool" を 400 で拒否するので、
    // それらの ID では auto に明示的な指示文を加える形にフォールバックする。呼び出し側は既に、ツール引数と
    // JSON テキストのどちらからでも読み取れる（BaseLlmClient.generateJson）。
    const toolChoice = this.resolveToolChoice(request, tools);
    if (
      toolChoice?.type === 'auto' &&
      request.config?.toolConfig?.functionCallingConfig?.mode === 'ANY' &&
      tools
    ) {
      this.appendSchemaToolInstruction(
        messages,
        this.schemaToolNames(request, tools),
      );
    }

    const modelVersion = parseClaudeModelVersion(
      this.contentGeneratorConfig.model,
    );
    if (
      !this.blockBindingUnsupported &&
      thinking?.type === 'adaptive' &&
      modelVersion?.major === 5 &&
      ((modelVersion.family === 'opus' && modelVersion.minor >= 5) ||
        (modelVersion.family === 'fable' && modelVersion.minor >= 1))
    ) {
      // https://platform.claude.com/docs/en/build-with-claude/preserved-thinking
      // （上記ドキュメント参照: 保持された thinking の扱い）
      // 【補足】Opus 5.5+ / Fable 5.1+ の adaptive thinking では block_binding を付け、履歴の前半部分が
      // 一致しない thinking ブロックはサーバー側で破棄（drop_block）させる。未対応と判明した
      // エンドポイント（blockBindingUnsupported）には送らない。
      thinking = {
        ...thinking,
        block_binding: { prefix_mismatch_behavior: 'drop_block' },
      };
    }

    return {
      model: this.contentGeneratorConfig.model,
      system,
      messages,
      tools,
      ...sampling,
      ...(thinking ? { thinking } : {}),
      ...(outputConfig ? { output_config: outputConfig } : {}),
      ...(toolChoice ? { tool_choice: toolChoice } : {}),
    };
  }

  // 【補足】max_tokens / temperature / top_p / top_k を決める。
  // 各パラメータは「設定ファイルの samplingParams」が「リクエスト側の値」より優先される（getParam）。
  // max_tokens の決定順: ユーザー指定（設定とリクエストの小さい方）→ 環境変数 QWEN_CODE_MAX_OUTPUT_TOKENS
  // → モデル既定の上限。既知モデルならモデルの出力上限でさらに頭打ちにする。
  private buildSamplingParameters(request: GenerateContentParameters): {
    max_tokens: number;
    temperature?: number;
    top_p?: number;
    top_k?: number;
  } {
    const configSamplingParams = this.contentGeneratorConfig.samplingParams;
    const requestConfig = request.config || {};

    const getParam = <T>(
      configKey: keyof NonNullable<typeof configSamplingParams>,
      requestKey?: keyof NonNullable<typeof requestConfig>,
    ): T | undefined => {
      const configValue = configSamplingParams?.[configKey] as T | undefined;
      const requestValue = requestKey
        ? (requestConfig[requestKey] as T | undefined)
        : undefined;
      return configValue !== undefined ? configValue : requestValue;
    };

    // Apply output token limit logic consistent with OpenAI providers.
    // A config-level max_tokens is a ceiling, not an exemption from the
    // window clamp: when the request also carries a (clamped)
    // maxOutputTokens, the smaller of the two goes on the wire so
    // `prompt + max_tokens ≤ window` holds for samplingParams users too.
    // OpenAI 系プロバイダーと同じ出力トークン上限ロジックを適用する。設定レベルの max_tokens は上限であり、
    // コンテキストウィンドウによる丸めの免除ではない。リクエストにも（丸め済みの）maxOutputTokens がある場合は
    // 小さい方を送ることで、samplingParams を使うユーザーでも `prompt + max_tokens ≤ window` が成り立つ。
    const configMaxTokens = configSamplingParams?.max_tokens as
      | number
      | undefined
      | null;
    const requestMaxTokens = requestConfig.maxOutputTokens;
    const userMaxTokens =
      reconcileMaxTokens(configMaxTokens, requestMaxTokens) ??
      configMaxTokens ??
      requestMaxTokens;
    const modelId = this.contentGeneratorConfig.model;
    const modelLimit = tokenLimit(modelId, 'output');
    const isKnownModel = hasExplicitOutputLimit(modelId);

    let maxTokens: number;
    if (userMaxTokens !== undefined && userMaxTokens !== null) {
      maxTokens = isKnownModel
        ? Math.min(userMaxTokens, modelLimit)
        : userMaxTokens;
    } else {
      // No explicit user config — check env var, then use the model limit
      // clipped to the flat output ceiling.
      // ユーザーの明示設定が無い場合: 環境変数を確認し、無ければ一律の出力上限で頭打ちにしたモデル上限を使う。
      const envMaxTokens = parsePositiveIntegerEnvValue(
        process.env['QWEN_CODE_MAX_OUTPUT_TOKENS'],
      );
      if (envMaxTokens !== undefined) {
        maxTokens = isKnownModel
          ? Math.min(envMaxTokens, modelLimit)
          : envMaxTokens;
      } else {
        maxTokens = defaultOutputCeiling(modelId);
      }
    }

    // Claude 4.8+ deprecated temperature — the server rejects it with a 400.
    // Omit the parameter entirely for those models; older models keep the
    // default of 1 (Anthropic's documented neutral value).
    // Claude 4.8 以降は temperature が非推奨となり、サーバーは 400 で拒否する。該当モデルではパラメータ自体を
    // 省略し、それより古いモデルは既定値 1（Anthropic がドキュメントで示す中立値）を維持する。
    const temperatureDropped = this.modelRejectsTemperature();
    if (temperatureDropped && !this.temperatureDropWarned) {
      const userTemp = getParam<number>('temperature', 'temperature');
      if (userTemp !== undefined) {
        debugLogger.warn(
          `temperature=${userTemp} is not supported by '${
            this.contentGeneratorConfig.model ?? 'unknown'
          }' (deprecated on 4.8+); ignoring.`,
        );
      }
      this.temperatureDropWarned = true;
    }

    return {
      max_tokens: maxTokens,
      ...(temperatureDropped
        ? {}
        : { temperature: getParam<number>('temperature', 'temperature') ?? 1 }),
      top_p: getParam<number>('top_p', 'topP'),
      top_k: getParam<number>('top_k', 'topK'),
    };
  }

  /**
   * Compute the effort value that both the thinking budget ladder and
   * output_config should use for this request. Returns undefined whenever
   * reasoning is disabled or the user didn't set an effort. Clamps the
   * DeepSeek-only 'max' tier to 'high' when the resolved baseURL is NOT a
   * DeepSeek hostname (real Anthropic accepts low/medium/high only and
   * would 400 on 'max'). Uses the hostname-only detector deliberately —
   * the broader `isDeepSeekAnthropicProvider` model-name fallback exists
   * for the thinking-block injection workaround (sglang/vllm self-hosted
   * coverage), but trusting it here would let a model named e.g.
   * "deepseek-clone" running on real api.anthropic.com bypass the clamp.
   *
   * The downgrade warning fires once per generator lifetime via the
   * `effortClampWarned` latch — repeating on every request just spams
   * the log without giving users new information.
   *
   * 日本語
   * このリクエストで thinking の予算段階と output_config の両方が使う effort 値を計算する。推論が無効、
   * またはユーザーが effort を指定していない場合は undefined を返す。解決後の baseURL が DeepSeek の
   * ホスト名で「ない」場合、DeepSeek 専用の 'max' 段階を 'high' に丸める（本物の Anthropic は low/medium/high
   * しか受け付けず、'max' だと 400 になる）。意図的にホスト名だけの判定を使っている。より広い
   * `isDeepSeekAnthropicProvider` のモデル名フォールバックは thinking ブロック注入の回避策
   * （sglang/vllm 自前運用のカバー）のためのもので、ここでそれを信用すると、本物の api.anthropic.com 上で
   * 動く例えば "deepseek-clone" という名前のモデルが丸めをすり抜けてしまう。
   *
   * 段階下げの警告は `effortClampWarned` ラッチにより、ジェネレーターの生存期間中 1 回だけ出す。
   * リクエストごとに繰り返してもユーザーに新しい情報を与えずログを埋めるだけなので。
   * 【補足】【注意: 実装との差異】上の説明は「'max' を 'high' に丸める」とあるが、現在の実装では
   * 本物の Anthropic に対しては anthropicSupportedEffortTiers によるモデル別の丸め（xhigh/max を
   * 対応モデルでは許可）を行い、DeepSeek ホストでは medium/xhigh を high に寄せる対応付けを行っている。
   * また推論能力プロファイル（profile）が設定されている場合は丸めずにそのまま返す。
   */
  private resolveEffectiveEffort(
    request: GenerateContentParameters,
  ): ReasoningEffort | undefined {
    if (request.config?.thinkingConfig?.includeThoughts === false) {
      return undefined;
    }
    const reasoning = getEffectiveReasoning(
      this.contentGeneratorConfig,
      this.getReasoningCapabilities(),
    );
    if (reasoning === false || reasoning === undefined) {
      return undefined;
    }
    const effort = reasoning.effort;
    if (effort === undefined) {
      return undefined;
    }
    if (this.getReasoningCapabilities()?.profile) return effort;
    if (isDeepSeekAnthropicHostname(this.contentGeneratorConfig)) {
      // DeepSeek's anthropic-compatible output_config.effort runs low, high
      // and max, folding medium and xhigh into high. Map on the client too so
      // the debug log names the tier that actually runs; warn once when the
      // requested tier is remapped — mirroring the real-Anthropic clamp path
      // below.
      // DeepSeek の Anthropic 互換 output_config.effort は low・high・max で動作し、medium と xhigh は
      // high にまとめられる。クライアント側でも同じ対応付けを行い、デバッグログに実際に動作する段階の
      // 名前が出るようにする。要求した段階が付け替えられたら 1 回だけ警告する（下の本物の Anthropic
      // 向けの丸め処理と同じ方針）。
      const mapped: ReasoningEffort =
        effort === 'low' || effort === 'max' ? effort : 'high';
      if (mapped !== effort && !this.effortClampWarned) {
        debugLogger.warn(
          `reasoning.effort='${effort}' runs as '${mapped}' on the DeepSeek ` +
            `anthropic-compatible endpoint.`,
        );
        this.effortClampWarned = true;
      }
      return mapped;
    }
    // Real Anthropic: clamp the requested tier to what this model actually
    // accepts. Opus 4.7/4.8 and the 5.x families take xhigh/max natively;
    // older models (Opus 4.6 / Sonnet 4.6 lack xhigh, Opus 4.5 lacks both)
    // clamp so we never 400 on an unsupported enum.
    // 本物の Anthropic: 要求された段階を、このモデルが実際に受け付ける範囲に丸める。Opus 4.7/4.8 と 5.x
    // ファミリーは xhigh/max をそのまま受け付ける。古いモデル（Opus 4.6 / Sonnet 4.6 は xhigh 非対応、
    // Opus 4.5 は両方非対応）は丸めて、未対応の列挙値で 400 にならないようにする。
    const supported = anthropicSupportedEffortTiers(
      this.contentGeneratorConfig.model ?? '',
    );
    const clamped = clampReasoningEffort(effort, supported);
    if (clamped !== effort && !this.effortClampWarned) {
      debugLogger.warn(
        `reasoning.effort='${effort}' is not supported by '${
          this.contentGeneratorConfig.model ?? 'unknown'
        }'; using '${clamped}'.`,
      );
      this.effortClampWarned = true;
    }
    return clamped;
  }

  // 【補足】設定（reasoning-overrides.ts）から、現在のモデルの推論能力プロファイル
  // （'anthropic-adaptive' / 'anthropic-manual' / 'deepseek-anthropic' など）を解決する。
  // プロファイルが明示されていれば、モデル名からのバージョン推定より優先される。
  private getReasoningCapabilities() {
    return resolveReasoningForModel(
      this.cliConfig,
      this.contentGeneratorConfig,
    );
  }

  /**
   * Check if the current model supports adaptive thinking (type: 'adaptive').
   * Claude 4.6+ models require adaptive thinking; older models use the
   * budget-based config. Shares `parseClaudeModelVersion` with
   * `anthropicSupportedEffortTiers` so the family list and the date-suffix guard
   * stay in lockstep — a model parsed for effort gating is parsed identically
   * here for the thinking shape.
   *
   * 日本語
   * 現在のモデルが adaptive thinking（type: 'adaptive'）に対応しているかを確認する。Claude 4.6 以降は
   * adaptive thinking が必要で、それより古いモデルは予算ベースの設定を使う。`anthropicSupportedEffortTiers` と
   * `parseClaudeModelVersion` を共有することで、ファミリー一覧と日付接尾辞のガードが足並みを揃え、effort の
   * 判定で解析されたモデルは thinking の形の判定でも同じように解析される。
   * 【補足】history 引数: true のときは「履歴の扱い」の判定用で、プロファイルが adaptive 以外に明示されて
   * いてもモデル名のバージョンで判定を続ける。false（既定）ではプロファイル明示時はそれに従う。
   */
  private modelSupportsAdaptiveThinking(history = false): boolean {
    const profile = this.getReasoningCapabilities()?.profile;
    if (profile === 'anthropic-adaptive') return true;
    if (profile && !history) return false;
    const parsed = parseClaudeModelVersion(
      this.contentGeneratorConfig.model || '',
    );
    if (!parsed) return false;
    const { major, minor } = parsed;
    return major > 4 || (major === 4 && minor >= 6);
  }

  /**
   * Whether the model rejects the manual `thinking: { type: 'enabled',
   * budget_tokens: N }` shape with a 400. Opus 4.7+ and every 5.x family
   * (Fable 5, Mythos 5, Sonnet 5, …) dropped manual extended thinking in favor
   * of adaptive thinking, so a budget-tokens-shaped request errors on those
   * models — they must use `{ type: 'adaptive' }` with `output_config.effort`
   * instead (https://platform.claude.com/docs/en/build-with-claude/effort).
   * Opus 4.5/4.6 and Sonnet 4.6 still accept `budget_tokens` (deprecated on
   * 4.6), and unknown/unversioned ids keep the manual escape hatch, so both
   * return false. Shares `parseClaudeModelVersion` with the effort/adaptive
   * gates so the version rules can't drift.
   *
   * 日本語
   * モデルが手動形式 `thinking: { type: 'enabled', budget_tokens: N }` を 400 で拒否するかどうか。
   * Opus 4.7 以降とすべての 5.x ファミリー（Fable 5、Mythos 5、Sonnet 5 など）は手動の extended thinking を
   * 廃止して adaptive thinking に移行したため、budget-tokens 形式のリクエストはエラーになる。これらのモデルは
   * 代わりに `{ type: 'adaptive' }` と `output_config.effort` を使う必要がある。Opus 4.5/4.6 と Sonnet 4.6 は
   * まだ `budget_tokens` を受け付け（4.6 では非推奨）、不明・バージョン無しの ID は手動の逃げ道を残すため、
   * どちらも false を返す。effort/adaptive の判定と `parseClaudeModelVersion` を共有し、バージョン規則がずれない。
   */
  private modelRejectsManualThinking(): boolean {
    const profile = this.getReasoningCapabilities()?.profile;
    if (profile) return profile === 'anthropic-adaptive';
    const parsed = parseClaudeModelVersion(
      this.contentGeneratorConfig.model || '',
    );
    if (!parsed) return false;
    const { major, minor } = parsed;
    return major > 4 || (major === 4 && minor >= 7);
  }

  /**
   * Whether the model rejects the `temperature` sampling parameter with a 400.
   * Claude Opus 4.8+ deprecated temperature — the server controls sampling
   * determinism internally and responds with
   * `"temperature is deprecated for this model."` when the parameter is sent.
   * Older models (4.7 and below) and unknown/unversioned ids still accept it,
   * so both return false.
   *
   * 日本語
   * モデルが `temperature` サンプリングパラメータを 400 で拒否するかどうか。Claude Opus 4.8 以降は
   * temperature が非推奨で、サーバーがサンプリングの決定性を内部で制御し、パラメータが送られると
   * `"temperature is deprecated for this model."` と応答する。古いモデル（4.7 以下）と不明・バージョン無しの
   * ID はまだ受け付けるので、どちらも false を返す。
   */
  private modelRejectsTemperature(): boolean {
    const parsed = parseClaudeModelVersion(
      this.contentGeneratorConfig.model || '',
    );
    if (!parsed) return false;
    const { major, minor } = parsed;
    return major > 4 || (major === 4 && minor >= 8);
  }

  // 【補足】リクエストに付ける `thinking` パラメータを決める。
  //   - includeThoughts: false または推論無効 → undefined（thinking を送らない）
  //   - 明示的な budget_tokens がある → 手動形式（ただし手動非対応モデルでは捨てて adaptive に）
  //   - adaptive 対応モデル → { type: 'adaptive', display: 'summarized' }
  //   - それ以外 → effort から予算段階を決めた手動形式
  // リクエスト側の thinkingBudget（requestBudgetCap）があれば、予算をそれ以下に抑える。
  private buildThinkingConfig(
    request: GenerateContentParameters,
    effectiveEffort: ReasoningEffort | undefined,
  ): AnthropicThinkingParam | undefined {
    if (request.config?.thinkingConfig?.includeThoughts === false) {
      return undefined;
    }

    const reasoning = getEffectiveReasoning(
      this.contentGeneratorConfig,
      this.getReasoningCapabilities(),
    );
    const requestBudgetCap = request.config?.thinkingConfig?.thinkingBudget;
    const applyRequestBudgetCap = (budgetTokens: number): number =>
      typeof requestBudgetCap === 'number' && requestBudgetCap > 0
        ? Math.min(budgetTokens, requestBudgetCap)
        : budgetTokens;

    if (reasoning === false) {
      return undefined;
    }

    // Explicit budget_tokens is an escape hatch from the effort ladder: honor
    // what the user asked for without re-clamping to the effort label. A caller
    // may still provide a smaller per-request thinkingBudget when it also sets
    // a lower maxOutputTokens; Anthropic requires budget_tokens < max_tokens,
    // so that request-local ceiling keeps bounded side queries valid. This only
    // applies to models that still accept the manual
    // `{ type: 'enabled', budget_tokens }` shape (Opus 4.5/4.6, Sonnet 4.6,
    // older 4.x, and unknown/unversioned ids). Opus 4.7+ and every 5.x family
    // reject manual thinking with a 400 and require adaptive thinking, so on
    // those models the budget is dropped and `output_config.effort` governs
    // thinking depth instead
    // (https://platform.claude.com/docs/en/build-with-claude/effort).
    //
    // Checked before the adaptive-thinking branch so an explicit budget isn't
    // silently dropped on models that DO still honor it — adaptive omits
    // `budget_tokens` entirely, which would discard the user override.
    //
    // 日本語
    // 明示的な budget_tokens は effort の段階からの逃げ道で、effort のラベルで丸め直さずユーザーの要求を尊重する。
    // 呼び出し側が小さい maxOutputTokens を設定する際、リクエストごとにより小さい thinkingBudget を渡すことも
    // できる。Anthropic は budget_tokens < max_tokens を要求するので、このリクエスト単位の上限によって
    // 範囲を絞った副問い合わせを有効に保てる。これは手動形式 `{ type: 'enabled', budget_tokens }` をまだ受け付ける
    // モデル（Opus 4.5/4.6、Sonnet 4.6、古い 4.x、不明・バージョン無しの ID）にだけ適用される。Opus 4.7 以降と
    // すべての 5.x ファミリーは手動 thinking を 400 で拒否し adaptive thinking を必須とするので、それらのモデルでは
    // 予算を捨て、代わりに `output_config.effort` が thinking の深さを決める（上記 URL 参照）。
    //
    // adaptive thinking の分岐より先に判定するのは、予算をまだ尊重するモデルで明示的な予算が黙って捨てられない
    // ようにするため。adaptive は `budget_tokens` を丸ごと省略するので、ユーザーの上書きが失われてしまう。
    if (
      reasoning?.budget_tokens !== undefined &&
      !this.modelRejectsManualThinking()
    ) {
      return {
        type: 'enabled',
        budget_tokens: applyRequestBudgetCap(reasoning.budget_tokens),
      };
    }

    // A model that rejects manual thinking (Opus 4.7+, every 5.x) discards an
    // explicit budget_tokens in favor of adaptive thinking + output_config.
    // effort. Every other clamp in this PR leaves a one-time trace; mirror that
    // here so the dropped user override isn't silently invisible.
    // 手動 thinking を拒否するモデル（Opus 4.7 以降、すべての 5.x）は、明示的な budget_tokens を捨てて
    // adaptive thinking + output_config.effort を使う。この PR の他の丸め処理はすべて 1 回だけ痕跡（警告）を
    // 残すので、ここでも同様にし、捨てられたユーザーの上書きが黙って見えなくならないようにする。
    if (
      reasoning?.budget_tokens !== undefined &&
      this.modelRejectsManualThinking() &&
      !this.budgetDropWarned
    ) {
      debugLogger.warn(
        `reasoning.budget_tokens=${reasoning.budget_tokens} is ignored on '${
          this.contentGeneratorConfig.model ?? 'unknown'
        }' (Opus 4.7+/5.x use adaptive thinking); output_config.effort governs thinking depth instead.`,
      );
      this.budgetDropWarned = true;
    }

    // Models that support adaptive thinking use { type: 'adaptive' } without
    // a budget_tokens field. The server controls the thinking budget via
    // output_config.effort instead.
    //
    // `display: 'summarized'` is set explicitly rather than relying on the
    // server default: Sonnet 4.6 defaults adaptive thinking's `display` to
    // `'summarized'`, but Opus 4.7+ and every 5.x family (Sonnet 5, Fable 5,
    // Mythos 5, …) silently changed the default to `'omitted'` — with no
    // error, thinking blocks stream back with empty `thinking` text, which
    // looks like a long pause before output to anyone rendering reasoning.
    // Setting it explicitly is a no-op on 4.6 (matches its existing default)
    // and required on 4.7+ to keep behavior consistent across the whole
    // adaptive-thinking model population.
    //
    // 日本語
    // adaptive thinking 対応モデルは budget_tokens フィールド無しの { type: 'adaptive' } を使う。
    // thinking の予算は代わりにサーバーが output_config.effort で制御する。
    //
    // `display: 'summarized'` はサーバー既定に頼らず明示的に指定する。Sonnet 4.6 は adaptive thinking の
    // `display` の既定が `'summarized'` だが、Opus 4.7 以降とすべての 5.x ファミリー（Sonnet 5、Fable 5、
    // Mythos 5 など）は既定を黙って `'omitted'` に変えた。エラーは出ず、thinking ブロックは `thinking` テキストが
    // 空のままストリームで返るので、推論内容を表示する側からは出力前に長い沈黙があるように見える。
    // 明示指定は 4.6 では何も変えず（既存の既定と同じ）、4.7 以降では adaptive thinking モデル全体で
    // 挙動を揃えるために必要。
    if (this.modelSupportsAdaptiveThinking()) {
      return { type: 'adaptive', display: 'summarized' };
    }

    // Budget path for non-adaptive (pre-4.6) models. resolveEffectiveEffort has
    // already clamped the tier to what the model accepts, so map each tier to a
    // budget that matches the spirit of the effort label written into
    // output_config. xhigh/max only reach here on DeepSeek-anthropic backends
    // (real pre-4.6 Anthropic models clamp them away).
    // 非 adaptive（4.6 より前）モデル向けの予算経路。resolveEffectiveEffort が既に段階をモデルの受け付ける
    // 範囲に丸めているので、各段階を output_config に書く effort ラベルの趣旨に合う予算へ対応付ける。
    // xhigh/max がここに来るのは DeepSeek の Anthropic 互換バックエンドの場合だけ（本物の 4.6 未満の
    // Anthropic モデルでは丸められて消える）。
    // 【補足】対応表: low=16,000 / medium（または未指定）=32,000 / high=64,000 / xhigh=96,000 / max=128,000 トークン。
    const budgetTokens =
      effectiveEffort === 'low'
        ? 16_000
        : effectiveEffort === 'max'
          ? 128_000
          : effectiveEffort === 'xhigh'
            ? 96_000
            : effectiveEffort === 'high'
              ? 64_000
              : 32_000;

    return {
      type: 'enabled',
      budget_tokens: applyRequestBudgetCap(budgetTokens),
    };
  }

  private buildOutputConfig(
    request: GenerateContentParameters,
    effectiveEffort: ReasoningEffort | undefined,
  ): { effort: ReasoningEffort } | undefined {
    // resolveEffectiveEffort already returns undefined when:
    //   - per-request includeThoughts is false (side queries)
    //   - reasoning is disabled or unset
    //   - the user didn't set an effort
    // and clamps the tier to what the current model supports. Just consume the
    // value here.
    // resolveEffectiveEffort は次の場合に既に undefined を返している:
    //   - リクエストごとの includeThoughts が false（副問い合わせ）
    //   - 推論が無効または未設定
    //   - ユーザーが effort を設定していない
    // そして段階を現在のモデルが対応する範囲に丸めている。ここではその値を使うだけ。
    if (effectiveEffort === undefined) return undefined;
    return { effort: effectiveEffort };
  }

  /**
   * Translate the Gemini-style `toolConfig.functionCallingConfig.mode` on
   * the request into an Anthropic `tool_choice` value.
   *
   * Mapping:
   *   mode 'ANY' on a model that accepts forced tool use → `{ type: 'any' }`
   *   mode 'ANY' on Opus 5.5 / Sonnet 5.5 / Fable 5.1 / Mythos 5.1 →
   *     `{ type: 'auto' }` (those ids 400 on "any" and "tool")
   *   mode 'NONE' or 'AUTO' or absent → undefined (Anthropic has no
   *     `tool_choice: { type: 'none' }`; to prevent tool calls the caller
   *     should omit `tools` entirely)
   *
   * Only emitted when `tools` is non-empty — Anthropic rejects requests
   * that carry `tool_choice` without a `tools` array.
   *
   * 日本語
   * リクエストの Gemini 形式 `toolConfig.functionCallingConfig.mode` を Anthropic の `tool_choice` 値に変換する。
   *
   * 対応関係:
   *   強制ツール使用を受け付けるモデルで mode 'ANY' → `{ type: 'any' }`
   *   Opus 5.5 / Sonnet 5.5 / Fable 5.1 / Mythos 5.1 で mode 'ANY' →
   *     `{ type: 'auto' }`（これらの ID は "any" と "tool" で 400 になる）
   *   mode が 'NONE'・'AUTO'・未指定 → undefined（Anthropic には `tool_choice: { type: 'none' }` が無い。
   *     ツール呼び出しを防ぎたい場合、呼び出し側は `tools` 自体を省略すべき）
   *
   * `tools` が空でない場合だけ出力する — Anthropic は `tools` 配列なしで `tool_choice` を含むリクエストを拒否する。
   */
  private resolveToolChoice(
    request: GenerateContentParameters,
    tools: Anthropic.Tool[] | undefined,
  ): NonNullable<MessageCreateParamsNonStreaming['tool_choice']> | undefined {
    if (!tools || tools.length === 0) return undefined;
    const mode = request.config?.toolConfig?.functionCallingConfig?.mode;
    if (mode === 'ANY') {
      if (this.modelRejectsForcedToolChoice()) {
        return { type: 'auto' };
      }
      return { type: 'any' };
    }
    return undefined;
  }

  /**
   * Exact ids that reject `tool_choice` type "any" and "tool". Haiku 5.5,
   * Opus 5, Sonnet 5, Fable 5 and Mythos 5 stay on the historical mapping.
   * Unknown ids do too. Reseller prefixes and dotted aliases parse through
   * `parseClaudeModelVersion`.
   *
   * 日本語
   * `tool_choice` の type "any" と "tool" を拒否する ID の厳密な一覧。Haiku 5.5、Opus 5、Sonnet 5、Fable 5、
   * Mythos 5 は従来の対応付けのまま。不明な ID も同様。再販業者の接頭辞やドット表記の別名も
   * `parseClaudeModelVersion` を通して解析される。
   */
  private modelRejectsForcedToolChoice(): boolean {
    const parsed = parseClaudeModelVersion(
      this.contentGeneratorConfig.model || '',
    );
    if (!parsed || parsed.major !== 5) return false;
    const { family, minor } = parsed;
    if ((family === 'opus' || family === 'sonnet') && minor === 5) return true;
    if ((family === 'fable' || family === 'mythos') && minor === 1) {
      return true;
    }
    return false;
  }

  /**
   * Names declared tools permitted by the caller. Without an allowlist, every
   * declared tool is in scope.
   *
   * 日本語
   * 宣言済みツールのうち、呼び出し側が許可したものの名前。許可リスト（allowedFunctionNames）が
   * 無ければ、宣言されたすべてのツールが対象になる。
   */
  private schemaToolNames(
    request: GenerateContentParameters,
    tools: Anthropic.Tool[],
  ): string[] {
    const declared = tools
      .map((tool) => tool.name)
      .filter((name) => name.length > 0);
    const allowed =
      request.config?.toolConfig?.functionCallingConfig?.allowedFunctionNames;
    if (!allowed || allowed.length === 0) return declared;
    const allowedSet = new Set(allowed);
    return declared.filter((name) => allowedSet.has(name));
  }

  // 【補足】tool_choice を強制できないモデル向けに、「指定ツールのいずれかを呼んで結果を引数に入れよ」
  // という指示文を最後のユーザーメッセージ末尾に追記する（最後が user でなければ新しい user メッセージを足す）。
  // respond_in_schema だけの場合は、ツールを呼ばないなら生の JSON だけを返すようにも指示する。
  // 注意: messages 配列をその場で書き換える（破壊的変更）。
  private appendSchemaToolInstruction(
    messages: Anthropic.MessageParam[],
    names: string[],
  ): void {
    if (names.length === 0) return;
    const text =
      'Answer by calling one of these tools and placing the structured ' +
      `result in its arguments, matching that tool's input schema: ${names.join(
        ', ',
      )}.` +
      (names.length === 1 && names[0] === 'respond_in_schema'
        ? ' If you do not call a tool, reply with only a raw JSON object of that same shape, with no Markdown fences or prose.'
        : '');
    const last = messages.at(-1);
    if (!last || last.role !== 'user') {
      messages.push({ role: 'user', content: [{ type: 'text', text }] });
      return;
    }
    if (typeof last.content === 'string') {
      last.content = last.content ? `${last.content}\n\n${text}` : text;
      return;
    }
    last.content = [...last.content, { type: 'text', text }];
  }

  // 【補足】ストリームをそのまま中継しつつ、途中で発生した例外だけを normalizeStreamError で正規化して投げ直す。
  private async *redactStreamErrors(
    stream: AsyncIterable<RawMessageStreamEvent>,
  ): AsyncGenerator<RawMessageStreamEvent> {
    try {
      for await (const event of stream) {
        yield event;
      }
    } catch (error) {
      throw normalizeStreamError(error);
    }
  }

  // 【補足】応答チャンクに意味のある中身（テキスト・思考・思考署名・関数呼び出し）があるかを判定する。
  // 空ストリーム判定（processStreamWithEmptyFallback）で使う。
  private responseHasAssistantPayload(
    response: GenerateContentResponse,
  ): boolean {
    return Boolean(
      response.candidates?.some((candidate) =>
        candidate.content?.parts?.some(
          (part) =>
            part.text ||
            part.thought ||
            part.thoughtSignature ||
            part.functionCall,
        ),
      ),
    );
  }

  // 【補足】Anthropic の SSE イベント列を GenAI 形式の応答チャンク列に変換する状態機械。
  // 主なイベントと処理:
  //   - message_start: メッセージ ID・モデル名・入力トークン数（キャッシュ読み書き含む）を記録
  //   - content_block_start: ブロック（text / thinking / tool_use 等）の状態を index ごとに作成
  //   - content_block_delta: テキスト・思考はその場で yield、ツール引数 JSON と署名は蓄積
  //   - content_block_stop: tool_use なら蓄積した JSON を解析して functionCall チャンクを作る
  //   - message_delta: 終了理由（stop_reason）と出力トークン数を記録
  //   - message_stop: 最終チャンク（finishReason と usage 付き）を出す
  // ツール呼び出しチャンクは deferredToolCalls に溜めて後でまとめて出し、引数の不正（空・JSON 不正・
  // オブジェクトでない）は InvalidStreamError として上位のリトライ処理に知らせる。
  // 上流ストリームの例外は capturedStream で一旦捕まえ、必要な後処理の後に判断する。
  private async *processStream(
    stream: AsyncIterable<RawMessageStreamEvent>,
    telemetryAttempt: GenAiAttemptHandle | undefined,
  ): AsyncGenerator<GenerateContentResponse> {
    let messageId: string | undefined;
    let model: string | undefined;
    let cachedTokens = 0;
    let cacheCreationTokens = 0;
    let cachedTokensReported = false;
    let cacheCreationTokensReported = false;
    let promptTokens = 0;
    let promptTokensReported = false;
    let completionTokens = 0;
    let completionTokensReported = false;
    let finishReason: string | undefined;
    let finishMessage: string | undefined;

    const blocks = new Map<number, StreamingBlockState>();
    const deferredToolCalls: GenerateContentResponse[] = [];
    let hasEmptyToolCall = false;
    let hasMalformedToolCall = false;
    let hasNonObjectToolCall = false;
    let upstreamStreamFailed = false;
    let upstreamStreamError: unknown;
    const collectedResponses: GenerateContentResponse[] = [];
    const throwMalformedToolCall = (detail: string): never => {
      throw new InvalidStreamError(
        `Anthropic stream contained malformed tool call arguments: ${detail}`,
        'MALFORMED_TOOL_CALL',
      );
    };
    let messageStartUsagePending = false;
    const takePendingMessageStartUsage = () => {
      if (!messageStartUsagePending) return undefined;
      messageStartUsagePending = false;
      return buildAnthropicUsageMetadata({
        inputTokens: promptTokens,
        cacheReadTokens: cachedTokens,
        cacheCreationTokens,
        outputTokens: completionTokensReported ? completionTokens : undefined,
        cacheReadTokensReported: cachedTokensReported,
        cacheCreationTokensReported,
      });
    };

    // 【補足】上流ストリームの例外をここでは投げずに記録だけしておき、ループ終了後に
    // 「確定済みのツール呼び出しを先に放出してから投げる」かどうかを判断できるようにする。
    const capturedStream = (async function* () {
      try {
        yield* stream;
      } catch (error) {
        upstreamStreamFailed = true;
        upstreamStreamError = error;
      }
    })();

    for await (const event of capturedStream) {
      reportAnthropicEvent(telemetryAttempt, event);
      switch (event.type) {
        case 'message_start': {
          messageId = event.message.id ?? messageId;
          model = event.message.model ?? model;
          promptTokensReported ||=
            typeof event.message.usage?.input_tokens === 'number';
          completionTokensReported ||=
            typeof event.message.usage?.output_tokens === 'number';
          cachedTokensReported ||=
            typeof event.message.usage?.cache_read_input_tokens === 'number';
          cacheCreationTokensReported ||=
            typeof event.message.usage?.cache_creation_input_tokens ===
            'number';
          cachedTokens =
            event.message.usage?.cache_read_input_tokens ?? cachedTokens;
          cacheCreationTokens =
            event.message.usage?.cache_creation_input_tokens ??
            cacheCreationTokens;
          promptTokens = event.message.usage?.input_tokens ?? promptTokens;
          completionTokens =
            event.message.usage?.output_tokens ?? completionTokens;
          messageStartUsagePending =
            promptTokensReported ||
            completionTokensReported ||
            cachedTokensReported ||
            cacheCreationTokensReported;
          break;
        }
        // 【補足】tool_use ブロックの開始時点で、引数が届く前に「ツール呼び出し準備中」の印
        // （setToolCallPreparations）を付けた空チャンクを出す。UI が早めに準備表示をするため【推測】。
        case 'content_block_start': {
          const index = event.index ?? 0;
          const type = String(event.content_block.type || 'text');
          const id =
            'id' in event.content_block ? event.content_block.id : undefined;
          const name =
            'name' in event.content_block
              ? event.content_block.name
              : undefined;
          const initialInput =
            type === 'tool_use' && 'input' in event.content_block
              ? JSON.stringify(event.content_block.input)
              : '';
          blocks.set(index, {
            type,
            id,
            name,
            inputJson: initialInput !== '{}' ? initialInput : '',
            signature:
              type === 'thinking' &&
              'signature' in event.content_block &&
              typeof event.content_block.signature === 'string'
                ? event.content_block.signature
                : '',
          });
          if (
            type === 'tool_use' &&
            typeof id === 'string' &&
            id.length > 0 &&
            typeof name === 'string' &&
            name.length > 0
          ) {
            const chunk = this.buildLlmChunk(
              undefined,
              messageId,
              model,
              undefined,
              takePendingMessageStartUsage(),
            );
            setToolCallPreparations(chunk, [{ callId: id, toolName: name }]);
            collectedResponses.push(chunk);
            yield chunk;
          }
          break;
        }
        case 'content_block_delta': {
          const index = event.index ?? 0;
          const deltaType = (event.delta as { type?: string }).type || '';
          const blockState = blocks.get(index);

          if (deltaType === 'text_delta') {
            const text = 'text' in event.delta ? event.delta.text : '';
            if (text) {
              const chunk = this.buildLlmChunk(
                { text },
                messageId,
                model,
                undefined,
                takePendingMessageStartUsage(),
              );
              collectedResponses.push(chunk);
              yield chunk;
            }
          } else if (deltaType === 'thinking_delta') {
            const thinking =
              (event.delta as { thinking?: string }).thinking || '';
            if (thinking) {
              const chunk = this.buildLlmChunk(
                { text: thinking, thought: true },
                messageId,
                model,
                undefined,
                takePendingMessageStartUsage(),
              );
              collectedResponses.push(chunk);
              yield chunk;
            }
          } else if (deltaType === 'signature_delta' && blockState) {
            const signature =
              (event.delta as { signature?: string }).signature || '';
            if (signature) {
              blockState.signature += signature;
              const chunk = this.buildLlmChunk(
                { thought: true, thoughtSignature: signature },
                messageId,
                model,
                undefined,
                takePendingMessageStartUsage(),
              );
              collectedResponses.push(chunk);
              yield chunk;
            }
          } else if (deltaType === 'input_json_delta' && blockState) {
            const jsonDelta =
              (event.delta as { partial_json?: string }).partial_json || '';
            if (jsonDelta) {
              blockState.inputJson += jsonDelta;
            }
          }
          break;
        }
        case 'content_block_stop': {
          const index = event.index ?? 0;
          const blockState = blocks.get(index);
          if (blockState?.type === 'tool_use') {
            const inputJson = blockState.inputJson;
            const parseResult = inputJson
              ? parseToolCallArguments(inputJson)
              : { ok: true as const, value: {} };
            if (!parseResult.ok) {
              if (parseResult.reason === 'MALFORMED_JSON') {
                hasMalformedToolCall = true;
              } else {
                hasNonObjectToolCall = true;
              }
            } else {
              const chunk = this.buildLlmChunk(
                {
                  functionCall: {
                    id: blockState.id,
                    name: blockState.name,
                    args: parseResult.value,
                  },
                },
                messageId,
                model,
                undefined,
                takePendingMessageStartUsage(),
              );
              hasEmptyToolCall ||= !inputJson;
              deferredToolCalls.push(chunk);
            }
          }
          blocks.delete(index);
          break;
        }
        // 【補足】stop_reason が届いた時点でツール呼び出しの健全性を最終判定する:
        //   - 引数のルートがオブジェクトでない → 例外
        //   - 途中切れ（不正 JSON・未完了ブロック・tool_use 以外で終わった空引数）かつ max_tokens → 破棄して MAX_TOKENS のみ
        //   - 途中切れでそれ以外の終了理由 → 例外（InvalidStreamError）
        //   - 健全 → 保留していたツール呼び出しチャンクをここで放出
        case 'message_delta': {
          const stopReasonValue = event.delta.stop_reason;
          finishMessage ??=
            this.converter.mapAnthropicStopDetailsToFinishMessage(
              (event.delta as { stop_details?: unknown }).stop_details,
            );
          if (stopReasonValue) {
            finishReason = stopReasonValue;
            const hasOpenToolCall = [...blocks.values()].some(
              (block) => block.type === 'tool_use',
            );
            const hasUnconfirmedEmptyToolCall =
              hasEmptyToolCall && stopReasonValue !== 'tool_use';
            const hasTruncatedToolCall =
              hasMalformedToolCall ||
              hasOpenToolCall ||
              hasUnconfirmedEmptyToolCall;

            if (hasNonObjectToolCall) {
              throwMalformedToolCall(
                'completed argument buffer had a non-object JSON root',
              );
            } else if (
              hasTruncatedToolCall &&
              stopReasonValue === 'max_tokens'
            ) {
              // A zero-byte, malformed, or open argument buffer at max_tokens is
              // truncation, not an executable call. Emit only MAX_TOKENS so the
              // existing output-limit escalation/recovery path can retry with a
              // larger budget; the entire deferred tool-call batch is discarded.
              // max_tokens の時点で引数バッファが 0 バイト・不正・閉じていない場合は、実行可能な呼び出しでは
              // なく途中切れ（truncation）である。MAX_TOKENS だけを出して、既存の出力上限の引き上げ/回復経路が
              // より大きな予算で再試行できるようにする。保留中のツール呼び出しはまとめて破棄する。
              deferredToolCalls.length = 0;
              hasEmptyToolCall = false;
              hasMalformedToolCall = false;
              for (const [index, block] of blocks) {
                if (block.type === 'tool_use') blocks.delete(index);
              }
            } else if (hasTruncatedToolCall) {
              throwMalformedToolCall(
                hasOpenToolCall
                  ? 'tool-use block did not close before the stop reason'
                  : hasMalformedToolCall
                    ? 'completed argument buffer was not valid JSON'
                    : 'empty argument buffer lacked a tool-use stop reason',
              );
            } else if (deferredToolCalls.length > 0) {
              for (const chunk of deferredToolCalls.splice(0)) {
                collectedResponses.push(chunk);
                yield chunk;
              }
              hasEmptyToolCall = false;
            }
          }

          // Some Anthropic-compatible providers may include additional usage fields
          // (e.g. `input_tokens`, `cache_read_input_tokens`) even though the official
          // Anthropic SDK types only expose `output_tokens` here.
          // 一部の Anthropic 互換プロバイダーは、公式 SDK の型ではここに `output_tokens` しか無いにもかかわらず、
          // 追加の usage フィールド（例 `input_tokens`、`cache_read_input_tokens`）を含めることがある。
          const usageUnknown = event.usage as unknown;
          const usageRecord =
            usageUnknown && typeof usageUnknown === 'object'
              ? (usageUnknown as Record<string, unknown>)
              : undefined;

          if (event.usage?.output_tokens !== undefined) {
            completionTokens = event.usage.output_tokens;
            completionTokensReported = true;
          }
          if (usageRecord?.['input_tokens'] !== undefined) {
            const inputTokens = usageRecord['input_tokens'];
            if (typeof inputTokens === 'number') {
              promptTokens = inputTokens;
              promptTokensReported = true;
            }
          }
          if (usageRecord?.['cache_read_input_tokens'] !== undefined) {
            const cacheRead = usageRecord['cache_read_input_tokens'];
            if (typeof cacheRead === 'number') {
              cachedTokens = cacheRead;
              cachedTokensReported = true;
            }
          }
          if (usageRecord?.['cache_creation_input_tokens'] !== undefined) {
            const cacheCreate = usageRecord['cache_creation_input_tokens'];
            if (typeof cacheCreate === 'number') {
              cacheCreationTokens = cacheCreate;
              cacheCreationTokensReported = true;
            }
          }

          if (finishReason || event.usage) {
            messageStartUsagePending = false;
            const chunk = this.buildLlmChunk(
              undefined,
              messageId,
              model,
              finishReason,
              buildAnthropicUsageMetadata({
                inputTokens: promptTokens,
                cacheReadTokens: cachedTokens,
                cacheCreationTokens,
                outputTokens: completionTokensReported
                  ? completionTokens
                  : undefined,
                cacheReadTokensReported: cachedTokensReported,
                cacheCreationTokensReported,
              }),
              finishMessage,
            );
            collectedResponses.push(chunk);
            yield chunk;
          }
          break;
        }
        case 'message_stop': {
          if (
            promptTokensReported ||
            completionTokensReported ||
            cachedTokensReported ||
            cacheCreationTokensReported
          ) {
            messageStartUsagePending = false;
            const chunk = this.buildLlmChunk(
              undefined,
              messageId,
              model,
              finishReason,
              buildAnthropicUsageMetadata({
                inputTokens: promptTokens,
                cacheReadTokens: cachedTokens,
                cacheCreationTokens,
                outputTokens: completionTokensReported
                  ? completionTokens
                  : undefined,
                cacheReadTokensReported: cachedTokensReported,
                cacheCreationTokensReported,
              }),
              finishMessage,
            );
            collectedResponses.push(chunk);
            yield chunk;
          }
          break;
        }
        default:
          break;
      }
    }

    const hasOpenToolCall = [...blocks.values()].some(
      (block) => block.type === 'tool_use',
    );
    if (upstreamStreamFailed) {
      const upstreamErrorClassification =
        classifyRetryError(upstreamStreamError);
      // Match LlmChat's replay boundary: known mid-SSE socket cuts and
      // status-less upstream failures the provider traced with a request id
      // both release an already closed batch before the error propagates.
      // The status-less arm reaches this provider only through an id inside
      // the error body: the SDK builds a mid-stream failure as an
      // `APIConnectionError` without headers, so the `request-id` response
      // header never reaches `request_id` the way the OpenAI SDK stamps its
      // `x-request-id`. Same policy as the OpenAI path, narrower set of
      // producers — a gateway relaying its own id in the frame, rather than
      // the SDK handing one over from the response.
      // Releasing keeps the two providers' functionCall cuts on one footing —
      // the delivered call flips LlmChat's delivered flags
      // (`streamYieldedContentChunk`, `streamYieldedFunctionCall`), which
      // shuts replay and continuation, and the error-path persistence plus
      // the scheduler's repair flow take over. Withholding would instead
      // leave a resume over prose as the only recovery once answer text has
      // been delivered: a withheld batch never sets
      // `streamYieldedFunctionCall`, so the model would be asked to continue
      // an answer whose tool call it never saw.
      //
      // 日本語
      // LlmChat の再送境界に合わせる: 既知の SSE 途中でのソケット切断と、プロバイダーがリクエスト ID 付きで
      // 追跡したステータス無しの上流障害は、どちらもエラーを伝播させる前に、既に閉じた（確定した）バッチを放出する。
      // ステータス無しの分岐がこのプロバイダーに届くのは、エラー本文中の ID を通じてのみ: SDK は
      // ストリーム途中の失敗をヘッダー無しの `APIConnectionError` として作るので、OpenAI SDK が `x-request-id` を
      // 刻むようには `request-id` レスポンスヘッダーが `request_id` に届かない。方針は OpenAI 経路と同じで、
      // 発生源の集合がより狭い — SDK がレスポンスから ID を渡すのではなく、ゲートウェイがフレーム内で自前の ID を
      // 中継する場合。
      // 放出することで、2 つのプロバイダーの functionCall 切断時の扱いを揃える — 届けた呼び出しは LlmChat の
      // 配信済みフラグ（`streamYieldedContentChunk`、`streamYieldedFunctionCall`）を立て、再送と継続を止め、
      // エラー経路での永続化とスケジューラーの修復フローが引き継ぐ。逆に保留すると、回答テキストを届けた後の
      // 回復手段が文章の続きからの再開しか残らない: 保留したバッチは `streamYieldedFunctionCall` を立てないので、
      // モデルは自分が見ていないツール呼び出しを含む回答の続きを求められてしまう。
      if (
        (isRetryableStreamTransportError(upstreamErrorClassification) ||
          isRetryableStatuslessUpstreamError(upstreamErrorClassification)) &&
        deferredToolCalls.length > 0 &&
        !hasEmptyToolCall &&
        !hasMalformedToolCall &&
        !hasNonObjectToolCall &&
        !hasOpenToolCall
      ) {
        for (const chunk of deferredToolCalls.splice(0)) {
          collectedResponses.push(chunk);
          yield chunk;
        }
      }
      throw upstreamStreamError;
    }

    const hasAssistantPayload = collectedResponses.some((response) =>
      this.responseHasAssistantPayload(response),
    );
    if (
      hasMalformedToolCall ||
      hasNonObjectToolCall ||
      deferredToolCalls.length > 0 ||
      (hasOpenToolCall && hasAssistantPayload)
    ) {
      throwMalformedToolCall(
        hasMalformedToolCall
          ? 'stream ended with a malformed argument buffer'
          : hasNonObjectToolCall
            ? 'stream ended with a non-object argument root'
            : deferredToolCalls.length > 0
              ? 'stream ended before deferred tool calls were confirmed'
              : 'stream ended with an open tool-use block',
      );
    }
  }

  // Some Anthropic-compatible gateways close the SSE stream with HTTP 200
  // but emit no assistant content or stop reason (e.g. billing / quota
  // limits hit mid-proxy). When that happens we probe once with the same
  // request in non-streaming mode so the real provider error surfaces
  // instead of the generic "stream ended without a finish reason".
  //
  // 日本語
  // 一部の Anthropic 互換ゲートウェイは、HTTP 200 で SSE ストリームを閉じるのに、アシスタントの内容も
  // 終了理由も出さないことがある（例: プロキシの途中で課金・クォータ上限に達した場合）。その場合は同じ
  // リクエストを非ストリーミングで 1 回だけ試し、汎用的な「終了理由なしでストリームが終わった」ではなく
  // 本当のプロバイダーエラーが表面化するようにする。
  private async *processStreamWithEmptyFallback(
    stream: AsyncIterable<RawMessageStreamEvent>,
    fallbackRequest: MessageCreateParamsWithThinking,
    abortSignal: AbortSignal | undefined,
    headers: Record<string, string> | undefined,
    telemetryAttempt: GenAiAttemptHandle | undefined,
  ): AsyncGenerator<GenerateContentResponse> {
    let hasAssistantPayload = false;
    let hasFinishReason = false;

    for await (const chunk of this.processStream(stream, telemetryAttempt)) {
      const candidates = chunk.candidates ?? [];
      hasFinishReason ||= candidates.some(
        (candidate) => candidate.finishReason !== undefined,
      );
      hasAssistantPayload ||= this.responseHasAssistantPayload(chunk);
      yield chunk;
    }

    if (hasAssistantPayload || hasFinishReason) {
      return;
    }

    debugLogger.warn(
      'Anthropic stream ended without assistant payload or finish reason; ' +
        'probing once with a non-streaming request to surface provider errors.',
    );

    let response: Message;
    // Derive a fresh short-lived child for the probe from the caller's signal.
    // Reusing the per-request controller is wrong here: the shared stream guard
    // already aborted it when the source drained (its `finally` cleanup), and
    // passing an already-aborted signal makes the SDK reject immediately with
    // a spurious AbortError instead of surfacing the provider's real error
    // (e.g. a 402 credit-balance response). A child of the caller's signal
    // keeps the probe cancellable by the user while ignoring the drain abort,
    // and aborting it once the probe settles releases the SDK's abort listener.
    //
    // 日本語
    // 確認用リクエストには、呼び出し元のシグナルから新しい短命な子を作る。リクエストごとのコントローラーを
    // 再利用するのは誤り: 共有のストリームガードが元ストリームを読み切った時点（その `finally` の後始末）で
    // 既に中断しており、中断済みのシグナルを渡すと SDK はプロバイダーの本当のエラー（例: 402 のクレジット残高
    // 不足）ではなく見せかけの AbortError で即座に失敗する。呼び出し元のシグナルの子にすれば、ユーザーによる
    // キャンセルは効きつつ読み切り時の中断は無視でき、確認が決着したら中断して SDK の abort リスナーも解放できる。
    const probeAc = createChildAbortController(abortSignal);
    try {
      runtimeDiagnostics.recordAnthropicWireRequest(fallbackRequest);
      const fallbackAttempt = reportAnthropicFollowingRequest(
        fallbackRequest,
        telemetryAttempt,
      );
      response = (await this.client.messages.create(fallbackRequest, {
        signal: probeAc.signal,
        ...(headers ? { headers } : {}),
      })) as Message;
      reportAnthropicResponse(fallbackAttempt, response);
      yield this.converter.convertAnthropicResponseToLlm(response);
    } catch (error) {
      throw redactProxyError(error);
    } finally {
      probeAc.abort();
    }
  }

  // 【補足】1 つの Part（テキスト・思考・関数呼び出しなど）から GenAI 形式の応答チャンク
  // （GenerateContentResponse、candidates[0] に role 'model' の content を持つ）を組み立てる。
  // Anthropic の終了理由（end_turn / max_tokens / tool_use 等）は converter で GenAI の FinishReason に変換する。
  private buildLlmChunk(
    part?: {
      text?: string;
      thought?: boolean;
      thoughtSignature?: string;
      functionCall?: unknown;
    },
    responseId?: string,
    model?: string,
    finishReason?: string,
    usageMetadata?: GenerateContentResponseUsageMetadata,
    finishMessage?: string,
  ): GenerateContentResponse {
    const response = new GenerateContentResponse();
    response.responseId = responseId;
    response.createTime = Date.now().toString();
    response.modelVersion = model || undefined;
    response.promptFeedback = { safetyRatings: [] };

    const candidateParts = part ? [part as unknown as Part] : [];
    const mappedFinishReason =
      finishReason !== undefined
        ? this.converter.mapAnthropicFinishReasonToLlm(finishReason)
        : undefined;
    response.candidates = [
      {
        content: {
          parts: candidateParts,
          role: 'model' as const,
        },
        index: 0,
        safetyRatings: [],
        ...(mappedFinishReason ? { finishReason: mappedFinishReason } : {}),
        ...(finishMessage ? { finishMessage } : {}),
      },
    ];

    if (usageMetadata) {
      response.usageMetadata = usageMetadata;
    }

    return response;
  }
}
