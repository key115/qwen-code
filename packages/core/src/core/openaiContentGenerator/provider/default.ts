import OpenAI from 'openai';
import type { GenerateContentConfig } from '@google/genai';
import type { Config } from '../../../config/config.js';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import { DEFAULT_MAX_RETRIES, resolveRequestTimeout } from '../constants.js';
import type { OpenAICompatibleProvider } from './types.js';
import type { OpenAIResponseParsingOptions } from '../responseParsingOptions.js';
import { buildRuntimeFetchOptions } from '../../../utils/runtimeFetchOptions.js';
import {
  tokenLimit,
  hasExplicitOutputLimit,
  defaultOutputCeiling,
  parsePositiveIntegerEnvValue,
} from '../../tokenLimits.js';
import type { ReasoningEffort } from '../../reasoning-effort.js';
import {
  REASONING_EFFORT_TIERS,
  clampReasoningEffort,
  getGptReasoningCapabilities,
  isReasoningEffortPlaceholder,
} from '../../reasoning-effort.js';
import { isOpenRouterHostname } from './openrouter.js';
import {
  getEffectiveReasoning,
  resolveReasoningDeclaration,
  resolveReasoningForModel,
} from '../../reasoning-overrides.js';
import {
  applyDeepSeekReasoningEffort,
  getBuiltinDeepSeekReasoning,
  isDeepSeekEstablishedHost,
} from '../../deepseek-reasoning.js';
import { createDebugLogger } from '../../../utils/debugLogger.js';
import { buildSessionAwareFetch } from '../../outbound-session-id.js';
import { filterIsolatedModelOverrides } from './utils.js';

// 【補足】このファイルの役割: OpenAI 互換 API 向けの既定プロバイダー（基底クラス）。
// OpenAICompatibleProvider（types.ts）の標準実装で、DashScope/DeepSeek/Mistral 等の各プロバイダーは
// これを継承して差分だけを override する。どのプロバイダーにも当たらない接続先（公式 OpenAI、
// OpenRouter、vLLM、LM Studio など）はこのクラスがそのまま使われる（../index.ts の determineProvider()）。
// 主な責務:
// - HTTP ヘッダー（User-Agent + ユーザー定義ヘッダー）と OpenAI SDK クライアントの生成
// - 出力トークン上限（max_tokens）の補完、推論努力度（reasoning effort）の上限への丸め
// - qwen3 系モデルでの reasoning_content → reasoning のミラー
// - GPT / DeepSeek 系の推論パラメータのワイヤ形式への変換
// 利用側: ../pipeline.ts（ContentGenerationPipeline）が buildClient()/buildRequest() を呼ぶ。

const debugLogger = createDebugLogger('DefaultOpenAICompatibleProvider');

/**
 * Default tiers for an OpenAI-compatible endpoint without known model
 * capabilities. Model-specific capabilities and provider subclasses can
 * override this fallback, including support for `max`.
 *
 * 日本語
 * モデルの能力が不明な OpenAI 互換エンドポイント向けの既定の努力度段階。
 * モデル固有の能力定義やプロバイダーのサブクラスは、`max` のサポートを含めて
 * このフォールバックを上書きできる。
 */
const OPENAI_COMPATIBLE_EFFORTS: readonly ReasoningEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
];

type AssistantMessageWithReasoningFields =
  OpenAI.Chat.ChatCompletionAssistantMessageParam & {
    reasoning_content?: string | null;
    reasoning?: string | null;
  };

function isQwen3Model(model: string): boolean {
  return model.toLowerCase().includes('qwen3');
}

// 【補足】アシスタントメッセージの reasoning_content（空でない文字列）を reasoning にも複製する。
// 既に reasoning が文字列で存在する場合は何もしない。qwen3 系のチャットテンプレートが
// `reasoning` フィールドで過去の思考を受け取るためと思われる【推測】。
// この複製を受け付けない Fireworks では fireworks.ts の unmirrorReasoningField() で取り消される。
function mirrorReasoningContentToReasoning(
  message: OpenAI.Chat.ChatCompletionMessageParam,
): OpenAI.Chat.ChatCompletionMessageParam {
  if (message.role !== 'assistant') {
    return message;
  }

  const assistant = message as AssistantMessageWithReasoningFields;
  if (
    typeof assistant.reasoning_content !== 'string' ||
    assistant.reasoning_content.length === 0 ||
    typeof assistant.reasoning === 'string'
  ) {
    return message;
  }

  return {
    ...assistant,
    reasoning: assistant.reasoning_content,
  } as OpenAI.Chat.ChatCompletionMessageParam;
}

/**
 * Default provider for standard OpenAI-compatible APIs
 * （標準的な OpenAI 互換 API 向けの既定プロバイダー）
 * 【補足】`implements` は Java と同じくインターフェースの実装宣言。`protected` フィールドは
 * サブクラス（各ベンダーのプロバイダー）から参照される。
 */
export class DefaultOpenAICompatibleProvider
  implements OpenAICompatibleProvider
{
  protected contentGeneratorConfig: ContentGeneratorConfig;
  protected cliConfig: Config;
  /**
   * Latch so an effort-clamp warning fires once per provider lifetime. Shared
   * with subclasses that clamp on their own wire shape (see DashScope) so one
   * provider instance never repeats the notice.
   *
   * 日本語
   * 努力度の丸め（clamp）警告をプロバイダーの生存期間中に 1 回だけ出すためのラッチ（フラグ）。
   * 独自のワイヤ形式で丸めを行うサブクラス（DashScope 参照）とも共有し、
   * 1 つのプロバイダーインスタンスが同じ通知を繰り返さないようにする。
   */
  protected effortClampWarned = false;

  constructor(
    contentGeneratorConfig: ContentGeneratorConfig,
    cliConfig: Config,
  ) {
    this.cliConfig = cliConfig;
    this.contentGeneratorConfig = contentGeneratorConfig;
  }

  // 【補足】User-Agent に CLI バージョン・OS・CPU アーキテクチャを含める。
  // ユーザー設定の customHeaders があれば後勝ちでマージする（同名キーはユーザー設定が優先）。
  buildHeaders(): Record<string, string | undefined> {
    const version = this.cliConfig.getCliVersion() || 'unknown';
    const userAgent = `QwenCode/${version} (${process.platform}; ${process.arch})`;
    const { customHeaders } = this.contentGeneratorConfig;
    const defaultHeaders = {
      'User-Agent': userAgent,
    };

    return customHeaders
      ? { ...defaultHeaders, ...customHeaders }
      : defaultHeaders;
  }

  // 【補足】OpenAI SDK クライアントを生成する。ポイント:
  // - `maxRetries = DEFAULT_MAX_RETRIES` は分割代入のデフォルト値（未設定時に使う）。SDK 自身がリトライを行う
  // - isolatedRoute（別ルートでの分離リクエスト）の場合は organization/project を null にして、
  //   環境変数 OPENAI_ORG_ID 等が混入しないようにする【推測】。`...(cond && {...})` は条件付きでプロパティを足す慣用句
  // - fetch は buildSessionAwareFetch() でラップされ、セッション ID 等を送信リクエストに付与する
  //   （../../outbound-session-id.ts）
  buildClient(): OpenAI {
    const {
      apiKey,
      baseUrl,
      maxRetries = DEFAULT_MAX_RETRIES,
    } = this.contentGeneratorConfig;
    const timeout = resolveRequestTimeout(this.contentGeneratorConfig.timeout);
    const defaultHeaders = this.buildHeaders();
    // Configure fetch options for proxy support and timeout handling.
    // With proxy, dispatcher timeouts are disabled so SDK timeout controls the
    // request; without proxy, no custom dispatcher is installed.
    // プロキシ対応とタイムアウト処理のための fetch オプションを構成する。
    // プロキシ使用時は dispatcher 側のタイムアウトを無効にして SDK のタイムアウトで
    // リクエストを制御する。プロキシが無い場合はカスタム dispatcher を入れない。
    const runtimeOptions = buildRuntimeFetchOptions(
      'openai',
      this.cliConfig.getProxy(),
    );
    return new OpenAI({
      apiKey,
      baseURL: baseUrl,
      ...(this.contentGeneratorConfig.isolatedRoute && {
        organization: null,
        project: null,
      }),
      timeout,
      maxRetries,
      defaultHeaders,
      ...(runtimeOptions || {}),
      fetch: buildSessionAwareFetch(
        runtimeOptions?.fetch,
        this.cliConfig,
        this.contentGeneratorConfig.customHeaders,
      ),
    });
  }

  /**
   * Effort tiers this endpoint accepts for `model`. Takes the wire model
   * rather than reading the configured one, because a request may override it
   * (`pipeline.ts` resolves `request.model || contentGeneratorConfig.model`),
   * and a capability answered for the wrong model is how an unaccepted tier
   * reaches the wire. Override in a subclass whose endpoint takes `max`; the
   * clamp calls it through `this`, so a subclass answer applies even on the
   * `super.buildRequest` path.
   *
   * 日本語
   * このエンドポイントが `model` に対して受け付ける努力度の段階。設定済みのモデルを読むのではなく
   * 実際に送るモデル（wire model）を引数に取る。リクエストがモデルを上書きしうるため
   * （`pipeline.ts` は `request.model || contentGeneratorConfig.model` で解決する）、
   * 誤ったモデルについて答えた能力は、受け付けられない段階がそのまま送信される原因になる。
   * エンドポイントが `max` を受け付けるサブクラスでは override すること。丸め処理は `this` 経由で
   * 呼ぶので、`super.buildRequest` の経路でもサブクラスの答えが適用される。
   *
   * 【補足】判定順:
   * 1. 推論プロファイルも GPT の既知能力も無い → OPENAI_COMPATIBLE_EFFORTS（low〜xhigh）
   * 2. 設定があり、オン/オフ切替のみ（toggleOnly）でない → 設定された efforts
   * 3. それ以外 → GPT の既知能力の efforts（無ければ既定段階）
   */
  protected supportedReasoningEffortsFor(
    model: string | undefined,
  ): readonly ReasoningEffort[] {
    const configured = this.getReasoningCapabilities(model);
    if (!configured?.profile && !getGptReasoningCapabilities(model))
      return OPENAI_COMPATIBLE_EFFORTS;
    if (configured && !configured.toggleOnly) return configured.efforts;
    return (
      getGptReasoningCapabilities(model)?.efforts ?? OPENAI_COMPATIBLE_EFFORTS
    );
  }

  // 【補足】ユーザー設定・組み込み定義から、このモデルの推論能力（profile, efforts, toggleOnly,
  // disableField など）を解決する（../../reasoning-overrides.ts の resolveReasoningForModel）。
  // 戻り値の型は推論に任せている（明示しない場合 TS が関数本体から型を推論する）。
  protected getReasoningCapabilities(model?: string) {
    return resolveReasoningForModel(
      this.cliConfig,
      this.contentGeneratorConfig,
      model,
    );
  }

  /**
   * Cap the pipeline-injected `reasoning.effort` at what this endpoint accepts.
   * The tier is configured once (`/effort`) and persisted, so an unaccepted
   * value is not a one-off rejection: it 400s every later request in the
   * session too.
   *
   * Only the pipeline-injected tier is capped. A `reasoning` object the user
   * put in `samplingParams` ships verbatim. Unrelated GPT sampling options
   * still receive the configured effort and need clamping. `extra_body`
   * merges after this, so both explicit overrides survive unchanged.
   *
   * 日本語
   * パイプラインが注入した `reasoning.effort` を、このエンドポイントが受け付ける上限に丸める。
   * 段階は 1 回（`/effort` コマンドで）設定されて永続化されるため、受け付けられない値は
   * 1 回限りの拒否では済まず、そのセッションの以降のすべてのリクエストを 400 にしてしまう。
   *
   * 丸めるのはパイプラインが注入した段階だけである。ユーザーが `samplingParams` に入れた
   * `reasoning` オブジェクトはそのまま送る。無関係な GPT のサンプリング設定には依然として
   * 設定済みの努力度が入るため丸めが必要。`extra_body` はこの後にマージされるので、
   * どちらの明示的な上書きも変更されずに残る。
   *
   * 【補足】`<T extends object>` はジェネリクス（Java の `<T extends Object>` に相当）。
   * 入力と同じ型を返すことで、呼び出し側の型情報を失わない。
   * 推論プロファイルが設定されているモデルでも丸めずに返す。
   */
  protected clampConfiguredReasoningEffort<T extends object>(request: T): T {
    if (
      this.contentGeneratorConfig.samplingParams?.['reasoning'] !== undefined ||
      this.getReasoningCapabilities((request as { model?: string }).model)
        ?.profile
    ) {
      return request;
    }
    const loose = request as unknown as Record<string, unknown>;
    const reasoning = loose['reasoning'] as { effort?: unknown } | undefined;
    const effort = reasoning?.effort;
    if (
      typeof effort !== 'string' ||
      !REASONING_EFFORT_TIERS.includes(effort as ReasoningEffort)
    ) {
      return request;
    }
    const clamped = clampReasoningEffort(
      effort as ReasoningEffort,
      this.supportedReasoningEffortsFor(
        (loose['model'] as string | undefined) ??
          this.contentGeneratorConfig.model,
      ),
    );
    if (clamped === effort) {
      return request;
    }
    if (!this.effortClampWarned) {
      debugLogger.warn(
        `reasoning.effort='${effort}' is not accepted by this ` +
          `OpenAI-compatible endpoint; using '${clamped}'.`,
      );
      this.effortClampWarned = true;
    }
    return {
      ...loose,
      reasoning: { ...reasoning, effort: clamped },
    } as unknown as T;
  }

  // 【補足】送信リクエストの共通整形。手順:
  // 1. extra_body（ユーザー設定の追加ボディ）を取得。分離モデル呼び出し時は危険なキーを除外（utils.ts）
  // 2. max_tokens を補完し（applyOutputTokenLimit）、reasoning.effort を上限へ丸める
  // 3. qwen3 系（またはプロファイル 'qwen-chat-template'）なら reasoning_content を reasoning にミラー
  // 4. extra_body を最後にスプレッドで上書きマージ（ユーザー指定が優先）
  // 5. GPT 系 / DeepSeek 系の推論パラメータをそれぞれのワイヤ形式に変換
  // `_userPromptId` の先頭 `_` は「未使用の引数」を示す慣習（サブクラスでは使われる）。
  buildRequest(
    request: OpenAI.Chat.ChatCompletionCreateParams,
    _userPromptId: string,
  ): OpenAI.Chat.ChatCompletionCreateParams {
    const extraBody = filterIsolatedModelOverrides(
      this.contentGeneratorConfig.extra_body,
    );

    // Apply output token limits to ensure max_tokens is set appropriately
    // This prevents occupying too much context window with output reservation
    // 出力トークン上限を適用し、max_tokens を適切な値にする。
    // これにより、出力用の予約でコンテキストウィンドウを占有しすぎるのを防ぐ。
    const requestWithTokenLimits = this.clampConfiguredReasoningEffort(
      this.applyOutputTokenLimit(request),
    );
    const profile = this.getReasoningCapabilities(request.model)?.profile;
    const messages =
      (!profile && isQwen3Model(request.model)) ||
      profile === 'qwen-chat-template'
        ? requestWithTokenLimits.messages.map(mirrorReasoningContentToReasoning)
        : requestWithTokenLimits.messages;

    const result = {
      ...requestWithTokenLimits,
      messages,
      ...(extraBody ? extraBody : {}),
    };
    this.flattenGptReasoningEffort(result);
    return this.flattenDeepSeekReasoningEffort(result);
  }

  // 【補足】組み込みで DeepSeek の推論定義を持つモデル（getBuiltinDeepSeekReasoning）について、
  // 汎用の `reasoning.effort` を DeepSeek 形式の `reasoning_effort` 等へ変換する。
  // さらに推論が無効化されている場合は、モデルの disableField に応じて
  // `thinking: { type: 'disabled' }` または `enable_thinking: false` に統一し、reasoning_effort を削除する。
  // 対象外（定義なし・toggleOnly・別プロファイル）の場合は body をそのまま返す。
  protected flattenDeepSeekReasoningEffort<T extends object>(body: T): T {
    const model = (body as { model?: string }).model;
    const resolved = this.getReasoningCapabilities(model);
    if (
      !getBuiltinDeepSeekReasoning({ ...this.contentGeneratorConfig, model }) ||
      !resolved ||
      resolved.toggleOnly ||
      (resolved.profile !== undefined && resolved.profile !== 'deepseek-openai')
    )
      return body;
    // On newly recognized routes (third-party hosts, or new aliases on
    // established hosts) a profile-less declaration governs the wire shape:
    // the built-in normalizer must not flatten or re-tier its declared or
    // static effort. Established model/host pairs keep their shipped
    // interaction.
    // 新しく認識されたルート（サードパーティのホスト、または既存ホスト上の新しい別名）では、
    // プロファイルを持たない宣言がワイヤ形式を決める。組み込みの正規化処理が、宣言された
    // 努力度や静的な努力度を平坦化したり段階を付け直したりしてはならない。
    // 確立済みのモデル/ホストの組み合わせは、出荷時の挙動を維持する。
    if (
      !isDeepSeekEstablishedHost(this.contentGeneratorConfig.baseUrl, model) &&
      resolveReasoningDeclaration(
        this.cliConfig,
        this.contentGeneratorConfig,
        model,
      ) !== undefined
    )
      return body;
    const reasoning = getEffectiveReasoning(
      { ...this.contentGeneratorConfig, model },
      resolved,
    );
    const result = applyDeepSeekReasoningEffort(
      body,
      this.contentGeneratorConfig.baseUrl,
      (reasoning || undefined)?.effort,
    );
    const loose = result as Record<string, unknown>;
    if (
      resolved.canDisable !== false &&
      (loose['reasoning_effort'] === 'none' ||
        (resolved.disableField === 'thinking'
          ? (loose['thinking'] as { type?: string } | undefined)?.type ===
            'disabled'
          : loose['enable_thinking'] === false))
    ) {
      if (resolved.disableField === 'thinking') {
        loose['thinking'] = { type: 'disabled' };
        delete loose['reasoning_effort'];
      } else if (resolved.disableField === 'enable_thinking') {
        loose['enable_thinking'] = false;
        delete loose['reasoning_effort'];
      }
    }
    return result;
  }

  // 【補足】GPT 系モデル向けに、ネストした `reasoning: { effort }` を Chat Completions API の
  // フラットな `reasoning_effort` に移す（body を直接書き換える。戻り値なし）。
  // 次のいずれかなら何もしない: 推論プロファイルあり / GPT の既知能力なし / OpenRouter
  // （OpenRouter は `reasoning` オブジェクトをそのまま受け付ける）/ ユーザーが samplingParams または
  // extra_body で `reasoning` を明示している。
  // reasoning_effort が既に実値で設定されている場合は上書きしない（プレースホルダーのときだけ設定）。
  // effort を取り除いた残りの reasoning に他のキーがあれば残し、無ければ reasoning ごと削除する。
  protected flattenGptReasoningEffort(body: Record<string, unknown>): void {
    if (
      this.getReasoningCapabilities(body['model'] as string | undefined)
        ?.profile ||
      !getGptReasoningCapabilities(body['model'] as string | undefined) ||
      isOpenRouterHostname(this.contentGeneratorConfig) ||
      this.contentGeneratorConfig.samplingParams?.['reasoning'] !== undefined ||
      this.contentGeneratorConfig.extra_body?.['reasoning'] !== undefined
    )
      return;
    const reasoning = body['reasoning'] as { effort?: unknown } | undefined;
    if (typeof reasoning?.effort !== 'string' || !reasoning.effort) return;
    if (isReasoningEffortPlaceholder(body['reasoning_effort'])) {
      body['reasoning_effort'] = reasoning.effort;
    }
    const { effort: _drop, ...rest } = reasoning;
    if (Object.keys(rest).length > 0) body['reasoning'] = rest;
    else delete body['reasoning'];
  }

  getDefaultGenerationConfig(): GenerateContentConfig {
    return {};
  }

  getResponseParsingOptions(model?: string): OpenAIResponseParsingOptions {
    // Hybrid-thinking models occasionally bypass the reasoning channel and
    // emit their thinking as literal <think>/<thinking> tags inside content
    // (observed in production on qwen3-class models, issue #6666).
    // ハイブリッド思考モデルは、ときどき reasoning チャネルを経由せず、思考内容を
    // content 内のリテラルな <think>/<thinking> タグとして出力する
    // （qwen3 クラスのモデルで本番環境にて観測。issue #6666）。
    // 【補足】contentOnlyThinkingTagLeaks: content だけで届いた思考タグを思考として扱う。
    // qwen3 系では reasoning チャネルの後に続くタグ形式の思考も解析する（taggedThinkingTagsAfterReasoning）。
    return {
      contentOnlyThinkingTagLeaks: true,
      ...(model && isQwen3Model(model)
        ? { taggedThinkingTagsAfterReasoning: true }
        : {}),
    };
  }

  /**
   * Apply output token limit to a request's max_tokens parameter.
   *
   * Purpose:
   * Some APIs (e.g., OpenAI-compatible) default to a very small max_tokens value,
   * which can cause responses to be truncated mid-output. This function ensures
   * a reasonable default is set while respecting user configuration.
   *
   * Logic:
   * 1. If user explicitly configured max_tokens:
   *    - For known models (in OUTPUT_PATTERNS): use the user's value, but cap at
   *      model's max output limit to avoid API errors
   *      (input + max_output > contextWindowSize would cause 400 errors on some APIs)
   *    - For unknown models (deployment aliases, self-hosted): respect user's
   *      configured value entirely (backend may support larger limits)
   * 2. If user didn't configure max_tokens:
   *    - Check QWEN_CODE_MAX_OUTPUT_TOKENS env var first
   *    - Otherwise use the model's output limit, clipped to
   *      OUTPUT_TOKEN_CEILING (64K)
   * 3. If model has no specific limit (tokenLimit returns default):
   *    - Use DEFAULT_OUTPUT_TOKEN_LIMIT
   *
   * Examples:
   * - User sets 4K, known model limit 64K → uses 4K (respects user preference)
   * - User sets 100K, known model limit 64K → uses 64K (capped to avoid API error)
   * - User sets 100K, unknown model → uses 100K (respects user, backend may support it)
   * - User not set, model limit 64K → uses 64K
   * - User not set, model limit 4K → uses 4K (model limit is lower)
   * - User not set, env QWEN_CODE_MAX_OUTPUT_TOKENS=16000 -> uses 16K
   *
   * 日本語
   * リクエストの max_tokens パラメータに出力トークン上限を適用する。
   *
   * 目的:
   * 一部の API（例: OpenAI 互換）は max_tokens の既定値が非常に小さく、応答が出力途中で
   * 切れてしまうことがある。この関数はユーザー設定を尊重しつつ妥当な既定値を設定する。
   *
   * ロジック:
   * 1. ユーザーが max_tokens を明示設定している場合:
   *    - 既知のモデル（OUTPUT_PATTERNS にあるもの）: ユーザー値を使うが、API エラーを避けるため
   *      モデルの最大出力上限で頭打ちにする（入力 + 最大出力 > コンテキストウィンドウサイズ だと
   *      一部の API で 400 エラーになる）
   *    - 未知のモデル（デプロイ別名、セルフホスト）: ユーザー設定値を完全に尊重する
   *      （バックエンドがより大きな上限をサポートしている可能性がある）
   * 2. ユーザーが max_tokens を設定していない場合:
   *    - まず環境変数 QWEN_CODE_MAX_OUTPUT_TOKENS を確認する
   *    - 無ければモデルの出力上限を OUTPUT_TOKEN_CEILING（64K）で切り詰めた値を使う
   * 3. モデルに固有の上限が無い場合（tokenLimit が既定値を返す）:
   *    - DEFAULT_OUTPUT_TOKEN_LIMIT を使う
   *
   * 例:
   * - ユーザー 4K、既知モデル上限 64K → 4K（ユーザーの希望を尊重）
   * - ユーザー 100K、既知モデル上限 64K → 64K（API エラー回避のため頭打ち）
   * - ユーザー 100K、未知モデル → 100K（ユーザーを尊重。バックエンドが対応している可能性）
   * - ユーザー未設定、モデル上限 64K → 64K
   * - ユーザー未設定、モデル上限 4K → 4K（モデル上限の方が低い）
   * - ユーザー未設定、環境変数 QWEN_CODE_MAX_OUTPUT_TOKENS=16000 → 16K
   *
   * 【補足】ユーザー未設定かつ環境変数も無い場合、実装は defaultOutputCeiling(model)
   * （../../tokenLimits.ts）を呼ぶ。これは一部のモデル（Claude Opus 拡張・Qwen4 拡張出力）では
   * 64K で切り詰めずモデル上限をそのまま返すため、上の「64K で切り詰め」には例外がある。
   * また samplingParams が設定されているときは何も注入せずそのまま返す（下のコード参照）。
   *
   * @param request - The chat completion request parameters （チャット補完リクエストのパラメータ）
   * @returns The request with max_tokens adjusted according to the logic （上記ロジックで max_tokens を調整したリクエスト）
   */
  protected applyOutputTokenLimit<
    T extends { max_tokens?: number | null; model: string },
  >(request: T): T {
    // When samplingParams is set, it is the source of truth for the wire shape.
    // Don't inject a max_tokens default — honor the user's explicit choice.
    // samplingParams が設定されているときは、それがワイヤ形式の唯一の基準となる。
    // max_tokens の既定値は注入せず、ユーザーの明示的な選択を尊重する。
    if (this.contentGeneratorConfig.samplingParams !== undefined) {
      return request;
    }

    const userMaxTokens = request.max_tokens;

    // Get model-specific output limit and check if model is known
    // モデル固有の出力上限を取得し、既知のモデルかを確認する
    const modelLimit = tokenLimit(request.model, 'output');
    const isKnownModel = hasExplicitOutputLimit(request.model);

    // Determine the effective max_tokens
    // 実際に使う max_tokens を決める
    let effectiveMaxTokens: number;

    if (userMaxTokens !== undefined && userMaxTokens !== null) {
      // User explicitly configured max_tokens
      // ユーザーが max_tokens を明示設定している
      if (isKnownModel) {
        // Known model: respect user config but cap at model limit to avoid API errors
        // 既知のモデル: ユーザー設定を尊重しつつ、API エラー回避のためモデル上限で頭打ちにする
        effectiveMaxTokens = Math.min(userMaxTokens, modelLimit);
      } else {
        // Unknown model (deployment aliases, self-hosted): respect user's value
        // The backend may support larger limits than our default
        // 未知のモデル（デプロイ別名、セルフホスト）: ユーザーの値を尊重する。
        // バックエンドがこちらの既定値より大きな上限に対応している可能性がある
        effectiveMaxTokens = userMaxTokens;
      }
    } else {
      // No explicit user config — check env var, then use the model limit
      // clipped to the flat output ceiling (models advertising huge output
      // limits must not request the whole window; users who need more set
      // max_tokens explicitly).
      // ユーザーの明示設定なし — 環境変数を確認し、無ければモデル上限をフラットな出力上限で
      // 切り詰めた値を使う（巨大な出力上限をうたうモデルでもウィンドウ全体を要求してはならない。
      // それ以上必要なユーザーは max_tokens を明示設定する）。
      const envMaxTokens = parsePositiveIntegerEnvValue(
        process.env['QWEN_CODE_MAX_OUTPUT_TOKENS'],
      );
      if (envMaxTokens !== undefined) {
        effectiveMaxTokens = isKnownModel
          ? Math.min(envMaxTokens, modelLimit)
          : envMaxTokens;
      } else {
        effectiveMaxTokens = defaultOutputCeiling(request.model);
      }
    }

    return {
      ...request,
      max_tokens: effectiveMaxTokens,
    };
  }
}
