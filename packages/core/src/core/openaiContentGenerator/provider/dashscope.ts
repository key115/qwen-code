import OpenAI from 'openai';
import type { GenerateContentConfig } from '@google/genai';
import type { Config } from '../../../config/config.js';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import { AuthType } from '../../../utils/auth-type.js';
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_DASHSCOPE_BASE_URL,
  resolveRequestTimeout,
} from '../constants.js';
import type {
  DashScopeRequestMetadata,
  ChatCompletionContentPartTextWithCache,
  ChatCompletionContentPartWithCache,
} from './types.js';
import { buildRuntimeFetchOptions } from '../../../utils/runtimeFetchOptions.js';
import { createDebugLogger } from '../../../utils/debugLogger.js';
import {
  isQwenFamilyWireModel,
  isTieredEffortWireModel,
} from '../../modalityDefaults.js';
import type { ReasoningEffort } from '../../reasoning-effort.js';
import { getEffectiveReasoning } from '../../reasoning-overrides.js';
import { clampReasoningEffort } from '../../reasoning-effort.js';
import { DefaultOpenAICompatibleProvider } from './default.js';
import { buildSessionAwareFetch } from '../../outbound-session-id.js';
import { filterIsolatedModelOverrides } from './utils.js';
import {
  QWENCLOUD_MAAS_HOSTS,
  withDashScopeSourceConfig,
  withoutDashScopeSourceConfig,
} from '../../dashscope-source-config.js';
import {
  DASHSCOPE_REGIONAL_HOSTS,
  isDashScopeProvider,
} from './dashscope-detection.js';

// 【補足】このファイルの役割: DashScope（Alibaba Cloud Model Studio / Qwen 公式 API）向けプロバイダー。
// Qwen Code の既定の接続先であり、最も多機能なプロバイダー。主な責務:
// - DashScope 独自ヘッダー（X-DashScope-*）の付与と OpenAI SDK クライアント生成
// - プロンプトキャッシュ用の `cache_control` マーカーを system / 最後のツール / 最新履歴メッセージに付与
// - Qwen の思考（thinking）設定（enable_thinking / reasoning_effort / thinking_budget）の
//   優先順位の解決と、同時指定で衝突するノブの削除
// - 出力トークン上限（ホスト側の上限）、ビジョンモデル用パラメータ、リクエストメタデータの付与
// - glm 系モデルでツール無しリクエストの content を文字列に平坦化
// 判定は dashscope-detection.ts の isDashScopeProvider()、選択は ../index.ts の determineProvider()（最優先）。
// 利用側: ../pipeline.ts（buildRequest に reattachBlockCount を渡す）、../../../config/config.ts、../../../omni/upload-config.ts、
// ../../../qwen/qwenContentGenerator.ts（Qwen OAuth 用にこのプロバイダーを直接生成する）。

const debugLogger = createDebugLogger('DashScopeOpenAICompatibleProvider');

/**
 * Legacy input ladder for routes without an explicit reasoning capability.
 * Configured presets declare the tiers the model accepts (qwen3.8 goes up to
 * max) and bypass this ladder. Keep this fallback's clamp and warning for
 * existing unconfigured routes.
 *
 * 日本語
 * 推論能力が明示されていないルート向けの、従来からの入力段階（ラダー）。
 * 設定済みのプリセットはモデルが受け付ける段階を宣言しており（qwen3.8 は max まで）、
 * このラダーを経由しない。既存の未設定ルートのために、このフォールバックの丸め処理と警告は残しておく。
 */
const DASHSCOPE_TIERED_EFFORTS: readonly ReasoningEffort[] = [
  'low',
  'medium',
  'high',
  'xhigh',
] as const;

/**
 * Output caps DashScope enforces on hosted third-party models that sit below
 * the vendor's own limit (and so below the shared tokenLimits table, which
 * describes the vendor API). Keys are lowercase wire model ids. A request
 * above the cap is rejected with `400 Range of max_tokens should be [1, N]`
 * on every DashScope endpoint (Standard, Token Plan); probe 2026-10-22.
 *
 * 日本語
 * DashScope がホストするサードパーティ製モデルに課している出力上限のうち、ベンダー自身の上限
 * （＝ベンダー API を記述した共有の tokenLimits テーブル）より低いもの。キーは小文字のワイヤモデル ID。
 * 上限を超えるリクエストは、すべての DashScope エンドポイント（Standard, Token Plan）で
 * `400 Range of max_tokens should be [1, N]` として拒否される（2026-10-22 に実測）。
 * 【補足】`32_768` の `_` は数値リテラルの桁区切り（Java と同じ）。ReadonlyMap は読み取り専用の Map 型。
 */
const DASHSCOPE_OUTPUT_TOKEN_CAPS: ReadonlyMap<string, number> = new Map([
  ['minimax-m2.5', 32_768],
]);

// These families switched from buffered to incremental arguments in the
// Model Studio streaming tests. Support for the extension varies by backend.
// これらのモデルファミリーは、Model Studio のストリーミング試験で、ツール引数をまとめて返す
// 方式（buffered）から逐次返す方式（incremental）に切り替わった。この拡張への対応はバックエンドごとに異なる。
// 【補足】supportsToolStreaming() で参照され、ツール引数のストリーミング可否の判定に使われる。
const TOOL_STREAM_MODEL_FAMILIES = [
  'qwen4-max',
  'qwen3.8-max',
  'qwen3.8-flash',
  'qwen3.7-plus',
] as const;

/** DashScope cache breakpoint marker; qwen4 accepts an explicit `ttl`. （DashScope のキャッシュブレークポイント用マーカー。qwen4 は明示的な `ttl` を受け付ける） */
type DashScopeCacheControl = { type: 'ephemeral'; ttl?: '5m' | '1h' };

// 【補足】思考ノブ（thinking knob）の選択結果。どの設定層（source）のどのフィールド（field）の
// 値（value）が最終的に送信されるかを表す。
// - source: 'extra_body'（ユーザーの追加ボディ）> 'samplingParams'（サンプリング設定）> 'reasoning'（/effort 設定）
// - field: enable_thinking（オン/オフ）、reasoning_effort（努力度段階）、thinking_budget（思考トークン予算）
export type DashScopeThinkingKnobSelection = {
  source: 'extra_body' | 'samplingParams' | 'reasoning';
  field: 'enable_thinking' | 'reasoning_effort' | 'thinking_budget';
  value: unknown;
};

/**
 * Select the effective tiered-Qwen thinking knob using the same layer and
 * same-layer precedence as the request builder. Keeping this decision shared
 * lets UI reporters describe the value that will actually reach the wire.
 *
 * 日本語
 * 段階式努力度（tiered effort）に対応した Qwen モデルで実際に有効になる思考ノブを、
 * リクエスト構築処理と同じ「層の優先順位」と「同一層内の優先順位」で選ぶ。
 * この判断を共有しておくことで、UI 側の表示が実際に送信される値を正しく説明できる。
 *
 * 【補足】選択ルール（tieredModel でなければ undefined）:
 * - 各層では enable_thinking === false（オフ）が最優先、次に値を持つ reasoning_effort → thinking_budget、
 *   最後に enable_thinking === true（オン）を選ぶ
 * - extra_body が「オン」だけの場合、オンは下位層のオフを阻止するが段階は決めないので、
 *   samplingParams の値 → reasoning（/effort）→ extra_body のオン、の順で決める
 * - extra_body に他の選択があればそれを採用。無ければ samplingParams → reasoning の順
 * `tieredModel = isTieredEffortWireModel(model)` はデフォルト引数（省略時に評価される式）。
 * 関数内の `const selectFromLayer = (...) => {...}` はアロー関数（ラムダ式）によるローカル関数。
 */
export function selectDashScopeThinkingKnob(
  model: string | undefined,
  extraBody: Record<string, unknown> | undefined,
  samplingParams: Record<string, unknown> | undefined,
  reasoningEffort: unknown,
  tieredModel = isTieredEffortWireModel(model),
): DashScopeThinkingKnobSelection | undefined {
  if (!tieredModel) {
    return undefined;
  }

  const selectFromLayer = (
    source: 'extra_body' | 'samplingParams',
    layer: Record<string, unknown> | undefined,
  ): DashScopeThinkingKnobSelection | undefined => {
    if (layer?.['enable_thinking'] === false) {
      return { source, field: 'enable_thinking', value: false };
    }
    return selectValueFromLayer(source, layer) ?? selectOnSwitch(source, layer);
  };

  const selectValueFromLayer = (
    source: 'extra_body' | 'samplingParams',
    layer: Record<string, unknown> | undefined,
  ): DashScopeThinkingKnobSelection | undefined => {
    if (layer?.['reasoning_effort'] != null) {
      return {
        source,
        field: 'reasoning_effort',
        value: layer['reasoning_effort'],
      };
    }
    if (layer?.['thinking_budget'] != null) {
      return {
        source,
        field: 'thinking_budget',
        value: layer['thinking_budget'],
      };
    }
    return undefined;
  };

  const selectOnSwitch = (
    source: 'extra_body' | 'samplingParams',
    layer: Record<string, unknown> | undefined,
  ): DashScopeThinkingKnobSelection | undefined => {
    if (layer?.['enable_thinking'] === true) {
      return { source, field: 'enable_thinking', value: true };
    }
    return undefined;
  };

  const reasoningSelection: DashScopeThinkingKnobSelection | undefined =
    reasoningEffort !== undefined
      ? {
          source: 'reasoning',
          field: 'reasoning_effort',
          value: reasoningEffort,
        }
      : undefined;
  const extraBodySelection = selectFromLayer('extra_body', extraBody);
  if (
    extraBodySelection?.field === 'enable_thinking' &&
    extraBodySelection.value === true
  ) {
    // An on-switch blocks lower-priority off-switches but does not choose the
    // effort tier or budget. Let the next value-bearing layer decide.
    // オンのスイッチは優先度の低いオフのスイッチを阻止するが、努力度の段階や予算は選ばない。
    // 値を持つ次の層に決めさせる。
    return (
      selectValueFromLayer('samplingParams', samplingParams) ??
      reasoningSelection ??
      extraBodySelection
    );
  }
  if (extraBodySelection) {
    return extraBodySelection;
  }
  const samplingSelection = selectFromLayer('samplingParams', samplingParams);
  return samplingSelection?.field === 'enable_thinking' &&
    samplingSelection.value === true
    ? (reasoningSelection ?? samplingSelection)
    : (samplingSelection ?? reasoningSelection);
}

// 【補足】設定層から、値が null/undefined の思考ノブ（enable_thinking / reasoning_effort /
// thinking_budget）のキーを取り除いたコピーを返す。該当キーが無ければ元のオブジェクトをそのまま返す。
// `== null` は null と undefined の両方に一致する（`===` との違いに注意）。
// null を明示的に送ると DashScope 側で別の意味に解釈される/エラーになるのを避けるため【推測】。
function withoutNullishThinkingKnobs(
  layer: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!layer) {
    return undefined;
  }
  const hasNullishEnableThinking =
    'enable_thinking' in layer && layer['enable_thinking'] == null;
  const hasNullishEffort =
    'reasoning_effort' in layer && layer['reasoning_effort'] == null;
  const hasNullishBudget =
    'thinking_budget' in layer && layer['thinking_budget'] == null;
  if (!hasNullishEnableThinking && !hasNullishEffort && !hasNullishBudget) {
    return layer;
  }
  const sanitized = { ...layer };
  if (hasNullishEnableThinking) {
    delete sanitized['enable_thinking'];
  }
  if (hasNullishEffort) {
    delete sanitized['reasoning_effort'];
  }
  if (hasNullishBudget) {
    delete sanitized['thinking_budget'];
  }
  return sanitized;
}

export { DASHSCOPE_REGIONAL_HOSTS, QWENCLOUD_MAAS_HOSTS };

export class DashScopeOpenAICompatibleProvider extends DefaultOpenAICompatibleProvider {
  constructor(
    contentGeneratorConfig: ContentGeneratorConfig,
    cliConfig: Config,
  ) {
    super(contentGeneratorConfig, cliConfig);
  }

  /**
   * Determines whether to use the DashScope-compatible provider.
   * Delegates to {@link isDashScopeProvider} in `dashscope-detection.ts`.
   *
   * 日本語
   * DashScope 互換プロバイダーを使うべきかを判定する。
   * 実体は `dashscope-detection.ts` の {@link isDashScopeProvider} に委譲している。
   */
  static isDashScopeProvider(
    contentGeneratorConfig: Pick<
      ContentGeneratorConfig,
      'authType' | 'baseUrl'
    >,
  ): boolean {
    return isDashScopeProvider(contentGeneratorConfig);
  }

  // 【補足】DashScope 用ヘッダー: キャッシュ有効化（X-DashScope-CacheControl）、UA、認証方式など。
  // 最後に withDashScopeSourceConfig()（../../dashscope-source-config.ts）で、接続先やチャネルに応じた
  // 送信元情報のヘッダーを加える。`isOmniEnabled?.()` はメソッドが存在する場合だけ呼ぶオプショナル呼び出し。
  override buildHeaders(): Record<string, string | undefined> {
    const version = this.cliConfig.getCliVersion() || 'unknown';
    const userAgent = `QwenCode/${version} (${process.platform}; ${process.arch})`;
    const { authType, customHeaders } = this.contentGeneratorConfig;
    const defaultHeaders: Record<string, string | undefined> = {
      'User-Agent': userAgent,
      'X-DashScope-CacheControl': 'enable',
      'X-DashScope-UserAgent': userAgent,
      'X-DashScope-AuthType': authType,
    };
    // Omni experiment: oss:// media URLs from the temporary-upload channel
    // are only resolved server-side when this header is present. Static
    // injection (vs per-request threading) is deliberate — the header is
    // harmless on requests without oss:// parts.
    // Omni 実験機能: 一時アップロードチャネル由来の oss:// メディア URL は、このヘッダーがある場合にのみ
    // サーバー側で解決される。リクエストごとに受け渡すのではなく静的に付与するのは意図的で、
    // oss:// パートを含まないリクエストにこのヘッダーが付いても無害である。
    if (this.cliConfig.isOmniEnabled?.()) {
      defaultHeaders['X-DashScope-OssResourceResolve'] = 'enable';
    }

    return withDashScopeSourceConfig(
      customHeaders ? { ...defaultHeaders, ...customHeaders } : defaultHeaders,
      this.contentGeneratorConfig.baseUrl,
      this.cliConfig.getChannel?.(),
    );
  }

  // 【補足】親クラスとほぼ同じだが、baseUrl 未設定時は DEFAULT_DASHSCOPE_BASE_URL を使い、
  // セッション対応 fetch に渡すカスタムヘッダーからは送信元設定用のヘッダーを除く
  // （withoutDashScopeSourceConfig。buildHeaders() 側で既に付与済みのため二重付与を避ける【推測】）。
  override buildClient(): OpenAI {
    const {
      apiKey,
      baseUrl = DEFAULT_DASHSCOPE_BASE_URL,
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
        withoutDashScopeSourceConfig(this.contentGeneratorConfig.customHeaders),
      ),
    });
  }

  /**
   * Build and configure the request for DashScope API.
   *
   * This method applies DashScope-specific configurations including:
   * - Cache control for the system message, last tool message (when tools are configured),
   *   and the latest history message — or, when a reattach region trails the
   *   conversation, the last message lying entirely before it
   * - Output token limits based on model capabilities
   * - Vision model specific parameters (vl_high_resolution_images)
   * - Request metadata for session tracking
   *
   * 日本語
   * DashScope API 向けのリクエストを構築・設定する。
   *
   * このメソッドは次の DashScope 固有の設定を適用する:
   * - system メッセージ、最後のツールメッセージ（ツールが設定されている場合）、
   *   最新の履歴メッセージへのキャッシュ制御。ただし再添付領域（reattach region）が会話の末尾にある場合は、
   *   その領域より完全に前にある最後のメッセージに付ける
   * - モデルの能力に基づく出力トークン上限
   * - ビジョンモデル固有のパラメータ（vl_high_resolution_images）
   * - セッション追跡用のリクエストメタデータ
   *
   * 【補足】処理の流れ:
   * 1. glm 系かつツール無しなら content を文字列に平坦化（キャッシュ制御なし）。それ以外でキャッシュ有効なら
   *    cache_control を付与（ストリーミング時は 'all'、非ストリーミング時は 'system_only'）
   * 2. 親クラスの applyOutputTokenLimit で max_tokens を補完
   * 3. 段階式 Qwen モデルなら null の思考ノブを除去し、/effort 設定から qwenEffortConfig を作る
   * 4. どの層の思考ノブが有効かを selectDashScopeThinkingKnob で決める
   * 5. ビジョン/テキストの分岐で DashScope 独自フィールド（preserve_thinking 等）とメタデータを合成
   * 6. mergeExtraBodyAndResolveKnobs で extra_body を最後にマージし、衝突ノブを解消
   *
   * @param request - The original chat completion request parameters （元のチャット補完リクエスト）
   * @param userPromptId - Unique identifier for the user prompt for session tracking （セッション追跡用のユーザープロンプト一意 ID）
   * @param reattachBlockCount - Number of trailing blocks in the last message that
   *   belong to the regenerated reattach region; the conversation cache breakpoint
   *   is placed before them. Defaults to 0 (last block of the last message).
   *   （最後のメッセージ末尾のうち、再生成される再添付領域に属するブロック数。会話のキャッシュ
   *   ブレークポイントはその手前に置かれる。既定は 0（最後のメッセージの最後のブロック））
   * @returns Configured request with DashScope-specific parameters applied （DashScope 固有パラメータを適用したリクエスト）
   */
  override buildRequest(
    request: OpenAI.Chat.ChatCompletionCreateParams,
    userPromptId: string,
    reattachBlockCount = 0,
  ): OpenAI.Chat.ChatCompletionCreateParams {
    let messages = request.messages;
    const tools = request.tools;

    // glm-* models served via DashScope only parse structured "content parts"
    // arrays when the request is in function-calling mode. A tool-less request
    // (e.g. web_fetch's side-query: system + user, no tools, no tool messages)
    // with array content has its prompt silently dropped server-side —
    // prompt_tokens collapses and the model answers from an empty prompt. This
    // is glm-specific; other DashScope models read array content fine. Caching
    // is also moot for these one-shot side-queries, so for glm tool-less
    // requests we skip cache control and collapse content to plain strings (the
    // only form glm reliably reads here). Every other case keeps the existing
    // cache-control path unchanged.
    //
    // 日本語
    // DashScope 経由で提供される glm-* モデルは、リクエストが関数呼び出し（function-calling）モードの
    // ときにしか構造化された「コンテンツパート」配列を解析しない。ツールの無いリクエスト
    // （例: web_fetch の副問い合わせ。system + user のみでツールもツールメッセージも無い）で
    // content が配列だと、サーバー側でプロンプトが黙って捨てられる — prompt_tokens が激減し、
    // モデルは空のプロンプトに対して回答してしまう。これは glm 固有で、他の DashScope モデルは
    // 配列 content を問題なく読む。こうした単発の副問い合わせではキャッシュも意味が無いため、
    // glm のツール無しリクエストではキャッシュ制御を省略し、content を単純な文字列に畳み込む
    // （ここで glm が確実に読める唯一の形式）。それ以外のケースは従来のキャッシュ制御経路のまま。
    const flattenPlainTextForGlm =
      this.isGlmModel(request.model) &&
      !this.hasFunctionCallingContext(request);

    if (flattenPlainTextForGlm) {
      messages = this.flattenTextContent(messages);
    } else if (this.shouldEnableCacheControl()) {
      // Apply DashScope cache control if enabled (default is enabled).
      // 有効なら DashScope のキャッシュ制御を適用する（既定は有効）。
      messages = this.addDashScopeCacheControl(
        request,
        request.stream ? 'all' : 'system_only',
        reattachBlockCount,
      );
    }

    // Apply output token limits using parent class logic.
    // 親クラスのロジックで出力トークン上限を適用する。
    const requestWithTokenLimits = this.applyOutputTokenLimit(request);

    const isTieredQwenModel = this.isTieredEffortModel(request.model);
    const configuredExtraBody = filterIsolatedModelOverrides(
      this.contentGeneratorConfig.extra_body,
    );
    const extraBody = isTieredQwenModel
      ? withoutNullishThinkingKnobs(configuredExtraBody)
      : configuredExtraBody;

    // qwen3.8-max accepts the unified effort tiers directly. Older qwen hybrid
    // models still expose only the on/off `enable_thinking` switch. User
    // extra_body wins (merged last); the disable path (reasoning: false) is
    // handled upstream in the pipeline.
    // qwen3.8-max は統一された努力度段階をそのまま受け付ける。古い qwen のハイブリッドモデルは
    // オン/オフの `enable_thinking` スイッチしか公開していない。ユーザーの extra_body が優先される
    // （最後にマージ）。無効化の経路（reasoning: false）は上流のパイプラインで処理される。
    // 【補足】`!`（非 null アサーション）は「この値は null/undefined ではない」とコンパイラに伝える構文。
    const qwenEffortConfig = this.buildQwenEffortConfig(request.model);
    const rawRequestParams = requestWithTokenLimits as unknown as Record<
      string,
      unknown
    >;
    const requestParams = isTieredQwenModel
      ? withoutNullishThinkingKnobs(rawRequestParams)!
      : rawRequestParams;
    // A request-level reasoning_effort (samplingParams) beats the config
    // tier: dashscopeExtras is spread after requestWithTokenLimits below, so
    // without this copy the tier would clobber the request-level override.
    // リクエスト単位の reasoning_effort（samplingParams）は設定済みの段階に勝つ。下で dashscopeExtras は
    // requestWithTokenLimits の後にスプレッドされるため、このコピーが無いと設定の段階が
    // リクエスト単位の上書きを潰してしまう。
    if (
      'reasoning_effort' in requestParams &&
      'reasoning_effort' in qwenEffortConfig
    ) {
      qwenEffortConfig['reasoning_effort'] = requestParams['reasoning_effort'];
    }
    const hasQwenEffortConfig = Object.keys(qwenEffortConfig).length > 0;
    // qwen3.8 rejects reasoning_effort with thinking_budget. Resolve the
    // highest-priority layer once; when both fields are explicit in that
    // layer, reasoning_effort keeps the pre-existing provider behavior.
    // qwen3.8 は reasoning_effort と thinking_budget の同時指定を拒否する。最も優先度の高い層を
    // 1 回だけ解決する。その層で両方が明示されている場合は、従来のプロバイダーの挙動どおり reasoning_effort を残す。
    const selectedThinkingKnob = isTieredQwenModel
      ? selectDashScopeThinkingKnob(
          this.resolveWireModel(request.model),
          extraBody,
          requestParams,
          qwenEffortConfig['reasoning_effort'],
          isTieredQwenModel,
        )
      : undefined;

    if (this.isVisionModel(request.model)) {
      // DashScope-exclusive fields not present in the OpenAI SDK types; spread
      // through a loose record so they don't trip excess-property checks.
      // Several vision models (e.g. qwen3.6-plus, qwen3.7-plus) are reasoning
      // models that need `preserve_thinking` for multi-turn reasoning continuity.
      // OpenAI SDK の型に存在しない DashScope 専用フィールド。型の過剰プロパティチェックに
      // 引っかからないよう、緩い Record 経由でスプレッドする。いくつかのビジョンモデル
      // （例: qwen3.6-plus, qwen3.7-plus）は推論モデルであり、複数ターンで推論の連続性を保つために
      // `preserve_thinking` を必要とする。
      const dashscopeExtras: Record<string, unknown> = {
        vl_high_resolution_images: true,
        preserve_thinking: true,
        ...qwenEffortConfig,
      };
      const visionResult: Record<string, unknown> = {
        ...requestParams,
        messages,
        ...(tools ? { tools } : {}),
        ...this.buildRequestMetadata(request.model, userPromptId),
        ...dashscopeExtras,
      };
      // DashScope qwen models use top-level effort fields, not the OpenAI-style
      // nested `reasoning` object the pipeline injects from /effort. Drop it so
      // we don't ship two competing knobs. User extra_body still wins.
      // DashScope の qwen モデルはトップレベルの努力度フィールドを使い、パイプラインが /effort から
      // 注入する OpenAI 形式のネストした `reasoning` オブジェクトは使わない。競合する 2 つのノブを
      // 送らないよう削除する。ユーザーの extra_body は引き続き優先される。
      if (hasQwenEffortConfig && 'reasoning' in visionResult) {
        delete visionResult['reasoning'];
      }
      return this.mergeExtraBodyAndResolveKnobs(
        hasQwenEffortConfig
          ? visionResult
          : this.clampConfiguredReasoningEffort(visionResult),
        extraBody,
        request.model,
        selectedThinkingKnob,
      );
    }

    // DashScope-exclusive fields not present in the OpenAI SDK types; user
    // extra_body wins (merged last).
    // OpenAI SDK の型に存在しない DashScope 専用フィールド。ユーザーの extra_body が優先される（最後にマージ）。
    const dashscopeExtras: Record<string, unknown> = {
      preserve_thinking: true,
      ...qwenEffortConfig,
    };
    const result: Record<string, unknown> = {
      ...requestParams, // Preserve all original parameters including sampling params and adjusted max_tokens （サンプリング設定や調整済み max_tokens を含む元のパラメータをすべて保持）
      messages,
      ...(tools ? { tools } : {}),
      ...this.buildRequestMetadata(request.model, userPromptId),
      ...dashscopeExtras,
    };
    // DashScope qwen models use top-level effort fields, not the OpenAI-style
    // nested `reasoning` object the pipeline injects from /effort. Drop it so
    // we don't ship two competing knobs. User extra_body still wins.
    // （上のビジョン分岐と同じ）DashScope の qwen モデルはトップレベルの努力度フィールドを使うため、
    // ネストした `reasoning` オブジェクトを削除して競合を避ける。ユーザーの extra_body は引き続き優先。
    if (hasQwenEffortConfig && 'reasoning' in result) {
      delete result['reasoning'];
    }
    // No qwen effort field means the nested `reasoning` object is what ships,
    // so it needs the same ceiling any other OpenAI-compatible request gets.
    // qwen の努力度フィールドが無い場合はネストした `reasoning` オブジェクトがそのまま送られるので、
    // 他の OpenAI 互換リクエストと同じ上限への丸めが必要になる。
    return this.mergeExtraBodyAndResolveKnobs(
      hasQwenEffortConfig
        ? result
        : this.clampConfiguredReasoningEffort(result),
      extraBody,
      request.model,
      selectedThinkingKnob,
    );
  }

  /**
   * Shared tail for the vision and text branches: merge user extra_body
   * last, then resolve thinking-knob conflicts against the wire model.
   *
   * 日本語
   * ビジョン分岐とテキスト分岐で共通の後処理: ユーザーの extra_body を最後にマージし、
   * その後ワイヤモデルに対して思考ノブの衝突を解消する。
   */
  private mergeExtraBodyAndResolveKnobs(
    result: Record<string, unknown>,
    extraBody: Record<string, unknown> | undefined,
    model: string | undefined,
    selectedThinkingKnob: DashScopeThinkingKnobSelection | undefined,
  ): OpenAI.Chat.ChatCompletionCreateParams {
    // 【補足】手順:
    // 1. extra_body を最後にマージ（ユーザー指定が優先）
    // 2. ストリーミング＋ツールありで、対応モデル/エンドポイントなら tool_stream: true を自動付与
    //    （ツール呼び出しの引数を逐次ストリーミングさせる DashScope 拡張）
    // 3. ホスト側出力上限で max_tokens を頭打ち
    // 4. 選ばれた思考ノブと衝突するフィールド（reasoning_effort / thinking_budget / enable_thinking）を削除
    // 5. 削除があれば 1 回だけ警告ログを出し、GPT / DeepSeek 形式の推論パラメータ変換を行う
    const merged: Record<string, unknown> = {
      ...result,
      ...(extraBody ? extraBody : {}),
    };
    const { tool_stream: toolStream, stream, tools, model: wireModel } = merged;
    if (
      toolStream === undefined &&
      stream === true &&
      Array.isArray(tools) &&
      tools.length > 0 &&
      typeof wireModel === 'string' &&
      this.supportsToolStreaming(wireModel)
    ) {
      merged['tool_stream'] = true;
    }
    this.capHostedOutputTokens(merged, model);
    const reasoningEffort = merged['reasoning_effort'];
    const dropped = new Set<string>();
    if (selectedThinkingKnob?.field === 'thinking_budget') {
      if (reasoningEffort !== undefined) {
        dropped.add('reasoning_effort');
      }
      if (merged['enable_thinking'] === false) {
        dropped.add('enable_thinking');
      }
    }
    if (
      selectedThinkingKnob?.field === 'reasoning_effort' &&
      merged['thinking_budget'] !== undefined
    ) {
      dropped.add('thinking_budget');
    }
    for (const key of dropped) {
      delete merged[key];
    }
    for (const key of this.dropConflictingThinkingKnobs(
      model,
      merged,
      selectedThinkingKnob,
    )) {
      dropped.add(key);
    }
    this.warnConflictingKnobDrop(model, reasoningEffort, [...dropped]);
    this.flattenGptReasoningEffort(merged);
    return this.flattenDeepSeekReasoningEffort(
      merged,
    ) as unknown as OpenAI.Chat.ChatCompletionCreateParams;
  }

  // 【補足】tool_stream を自動で付けてよいかの判定。条件をすべて満たすときのみ true:
  // - Qwen OAuth 認証ではない
  // - モデルが TOOL_STREAM_MODEL_FAMILIES のいずれか（完全一致または `<family>-` で始まる）
  // - baseUrl が https で、パスが /compatible-mode/v1、ホストが公式リージョンまたは *.maas.aliyuncs.com
  private supportsToolStreaming(model: string): boolean {
    const modelId = this.resolveWireModel(model);
    if (
      this.contentGeneratorConfig.authType === AuthType.QWEN_OAUTH ||
      !TOOL_STREAM_MODEL_FAMILIES.some(
        (family) => modelId === family || modelId.startsWith(`${family}-`),
      )
    ) {
      return false;
    }
    try {
      const url = new URL(
        this.contentGeneratorConfig.baseUrl ?? DEFAULT_DASHSCOPE_BASE_URL,
      );
      return (
        url.protocol === 'https:' &&
        url.pathname.replace(/\/$/, '') === '/compatible-mode/v1' &&
        (DASHSCOPE_REGIONAL_HOSTS.includes(url.hostname) ||
          url.hostname.endsWith('.maas.aliyuncs.com'))
      );
    } catch {
      return false;
    }
  }

  private getConfiguredReasoning(model: string | undefined) {
    return this.getReasoningCapabilities(model);
  }

  // 【補足】段階式努力度（reasoning_effort の段階を直接受け付ける）モデルか。
  // 推論プロファイルが設定されていれば 'dashscope-effort' かどうかで判定し、無ければ
  // モデル名ベースの判定（../../modalityDefaults.ts の isTieredEffortWireModel）に任せる。
  private isTieredEffortModel(model: string | undefined): boolean {
    const configured = this.getConfiguredReasoning(model);
    if (configured?.profile) return configured.profile === 'dashscope-effort';
    return isTieredEffortWireModel(
      model ?? this.contentGeneratorConfig.model,
      configured,
    );
  }

  // 【補足】実際に送るモデル ID を小文字で返す（引数 → 設定のモデル → 空文字の順にフォールバック）。
  private resolveWireModel(model: string | undefined): string {
    return (model ?? this.contentGeneratorConfig.model ?? '').toLowerCase();
  }

  /**
   * Translate the unified reasoning effort into the wire shape the model
   * accepts. The tiered-effort Qwen families (qwen3.8-max,
   * qwen-latest-series-invite-*, qwen4*) take the tiered `reasoning_effort`
   * directly; older qwen hybrid models expose only the on/off
   * `enable_thinking` switch, so the effort ladder collapses to on/off
   * there. Gated to qwen-family wire models (mirroring the pipeline's
   * disable gate) so the qwen-specific fields never leak to a non-qwen
   * model sharing the DashScope endpoint.
   *
   * 日本語
   * 統一された推論努力度を、モデルが受け付けるワイヤ形式に変換する。段階式努力度の Qwen ファミリー
   * （qwen3.8-max, qwen-latest-series-invite-*, qwen4*）は段階付きの `reasoning_effort` を
   * そのまま受け取る。古い qwen ハイブリッドモデルはオン/オフの `enable_thinking` スイッチしか
   * 公開していないため、そこでは努力度のラダーがオン/オフに縮退する。qwen ファミリーのワイヤモデル
   * に限定している（パイプラインの無効化判定と同じ）ので、DashScope エンドポイントを共有する
   * qwen 以外のモデルに qwen 固有のフィールドが漏れることはない。
   * 【補足】推論プロファイルが設定済みのモデルや、有効な effort が無い場合は {} を返す。
   */
  private buildQwenEffortConfig(
    model: string | undefined,
  ): Record<string, unknown> {
    const configured = this.getConfiguredReasoning(model);
    if (configured?.profile) return {};
    const reasoning = getEffectiveReasoning(
      this.contentGeneratorConfig,
      configured,
    );
    if (!reasoning || reasoning.effort === undefined) {
      return {};
    }
    const wireModel = this.resolveWireModel(model);
    if (this.isTieredEffortModel(model)) {
      const configured = this.getConfiguredReasoning(model);
      if (configured && !configured.toggleOnly) {
        return configured.efforts.includes(reasoning.effort)
          ? { reasoning_effort: reasoning.effort }
          : {};
      }
      return { reasoning_effort: this.clampTieredEffort(reasoning.effort) };
    }
    if (isQwenFamilyWireModel(wireModel)) {
      return { enable_thinking: true };
    }
    return {};
  }

  /**
   * Clamp max_tokens to the DashScope cap for hosted models whose endpoint
   * limit is lower than the vendor's. Runs on the final body, so the default,
   * samplingParams and extra_body values are all bounded: the server rejects
   * anything above the cap, whichever layer set it.
   *
   * 日本語
   * エンドポイント側の上限がベンダー上限より低いホスト型モデルについて、max_tokens を DashScope の
   * 上限で頭打ちにする。最終的なボディに対して実行するので、既定値・samplingParams・extra_body の
   * どの値も制限される: どの層が設定したかにかかわらず、上限を超えるものはサーバーが拒否するためである。
   */
  private capHostedOutputTokens(
    merged: Record<string, unknown>,
    model: string | undefined,
  ): void {
    const cap = DASHSCOPE_OUTPUT_TOKEN_CAPS.get(this.resolveWireModel(model));
    const maxTokens = merged['max_tokens'];
    if (cap !== undefined && typeof maxTokens === 'number' && maxTokens > cap) {
      merged['max_tokens'] = cap;
    }
  }

  /**
   * Preserve the legacy clamp for a route without an explicit capability.
   * Only the unified reasoning.effort preference reaches this fallback;
   * extra_body and samplingParams remain verbatim provider overrides.
   *
   * 日本語
   * 能力が明示されていないルートのために、従来の丸め処理を維持する。このフォールバックに届くのは
   * 統一された reasoning.effort の設定だけで、extra_body と samplingParams はプロバイダーへの
   * 上書きとしてそのまま送られる。丸めが発生した場合はインスタンスごとに 1 回だけ警告する。
   */
  private clampTieredEffort(effort: ReasoningEffort): ReasoningEffort {
    const clamped = clampReasoningEffort(effort, DASHSCOPE_TIERED_EFFORTS);
    if (clamped !== effort && !this.effortClampWarned) {
      debugLogger.warn(
        `reasoning.effort='${effort}' is not accepted by the DashScope ` +
          `tiered-effort family; using '${clamped}'.`,
      );
      this.effortClampWarned = true;
    }
    return clamped;
  }

  /**
   * Resolve thinking knobs that conflict with a shipping `reasoning_effort`.
   * Preset extra_body injects `enable_thinking` for models declared with
   * enableThinking (provider-config.ts), and user extra_body merges last.
   * Only the qwen3.8-max family reads `reasoning_effort` itself — there an
   * effort tier ships alone: an `enable_thinking: true` alongside an effort
   * tier is a second competing knob (the shape the nested-`reasoning` strip
   * in buildRequest exists to prevent), and DashScope rejects
   * `reasoning_effort` combined with `thinking_budget`. The `'none'`
   * disable and a winning `thinking_budget` intentionally keep a co-present
   * `enable_thinking: true`. Explicit same-layer effort/budget pairs retain
   * reasoning_effort, matching the provider's behavior before cross-layer
   * resolution. An explicit `enable_thinking: false` is the documented
   * extra_body escape hatch winning over the config tier, so it is honoured
   * as the family's canonical disable (`reasoning_effort: 'none'`, preserved
   * by the pipeline's disable strip) rather than silently deleted; a
   * higher-priority `enable_thinking: true` conversely keeps the shipping
   * tier. Older qwen
   * hybrids read `enable_thinking` / `thinking_budget`, not
   * `reasoning_effort`, so when an opaque reasoning_effort override
   * conflicts with a meaningful thinking_budget the inert field goes and
   * the knobs the model reads survive. Non-qwen models treat
   * `reasoning_effort` as an opaque sampling override and keep every knob.
   *
   * 日本語
   * 送信される `reasoning_effort` と衝突する思考ノブを解消する。プリセットの extra_body は
   * enableThinking 付きで宣言されたモデルに `enable_thinking` を注入し（provider-config.ts）、
   * ユーザーの extra_body は最後にマージされる。`reasoning_effort` 自体を読むのは qwen3.8-max
   * ファミリーだけで、そこでは努力度の段階が単独で送られる: 努力度の段階と一緒に
   * `enable_thinking: true` があると 2 つ目の競合するノブになり（buildRequest でネストした
   * `reasoning` を取り除くのはまさにこの形を防ぐため）、さらに DashScope は `reasoning_effort` と
   * `thinking_budget` の組み合わせを拒否する。`'none'` による無効化と、勝った `thinking_budget` は、
   * 同時に存在する `enable_thinking: true` を意図的に残す。同一層で明示された努力度/予算のペアは
   * reasoning_effort を残し、層をまたいだ解決が導入される前のプロバイダーの挙動と一致させる。
   * 明示的な `enable_thinking: false` は、設定の段階より優先される文書化された extra_body の
   * 「逃げ道」なので、黙って削除するのではなく、このファミリーの正規の無効化
   * （`reasoning_effort: 'none'`。パイプラインの無効化処理でも保持される）として尊重する。
   * 逆に優先度の高い `enable_thinking: true` は送信中の段階を維持する。古い qwen ハイブリッドは
   * `reasoning_effort` ではなく `enable_thinking` / `thinking_budget` を読むので、意味を持たない
   * reasoning_effort の上書きが意味のある thinking_budget と衝突した場合は、効かない方のフィールドを
   * 削除し、モデルが読むノブを残す。qwen 以外のモデルは `reasoning_effort` を不透明なサンプリング
   * 上書きとして扱い、すべてのノブを残す。
   *
   * 【補足】戻り値は削除したキー名の配列（警告ログ用）。merged は直接書き換えられる。
   */
  private dropConflictingThinkingKnobs(
    model: string | undefined,
    merged: Record<string, unknown>,
    selectedThinkingKnob?: DashScopeThinkingKnobSelection,
  ): string[] {
    const wireModel = this.resolveWireModel(model);
    if (!isQwenFamilyWireModel(wireModel)) {
      return [];
    }
    const isTieredEffortModel = this.isTieredEffortModel(model);
    if (
      isTieredEffortModel &&
      selectedThinkingKnob?.field === 'enable_thinking' &&
      selectedThinkingKnob.value === false
    ) {
      merged['reasoning_effort'] = 'none';
      const dropped = ['enable_thinking'];
      if (merged['thinking_budget'] !== undefined) {
        dropped.push('thinking_budget');
      }
      for (const key of dropped) {
        delete merged[key];
      }
      return dropped;
    }

    const effort = merged['reasoning_effort'];
    if (typeof effort !== 'string') {
      return [];
    }
    // `none` is a real disable only for the tiered family. On legacy Qwen
    // models reasoning_effort is opaque, so preserve the meaningful budget
    // and drop the inert field just like any other effort value.
    // `none` が本当の無効化になるのは段階式ファミリーだけ。従来の Qwen モデルでは reasoning_effort は
    // 不透明な値なので、他の努力度の値と同様に、意味のある予算を残して効かない方のフィールドを削除する。
    if (isTieredEffortModel && effort === 'none') {
      if (merged['thinking_budget'] === undefined) {
        return [];
      }
      delete merged['thinking_budget'];
      return ['thinking_budget'];
    }

    if (isTieredEffortModel) {
      if (
        selectedThinkingKnob?.field === 'reasoning_effort' &&
        'enable_thinking' in merged
      ) {
        delete merged['enable_thinking'];
        return ['enable_thinking'];
      }
      return [];
    }

    if (merged['thinking_budget'] === undefined) {
      return [];
    }
    delete merged['reasoning_effort'];
    return ['reasoning_effort'];
  }

  // 【補足】思考ノブを削除した場合に、プロバイダーインスタンスごとに 1 回だけ警告ログを出す。
  private warnConflictingKnobDrop(
    model: string | undefined,
    reasoningEffort: unknown,
    dropped: string[],
  ): void {
    if (dropped.length === 0) {
      return;
    }
    if (!this.conflictingKnobDropWarned) {
      this.conflictingKnobDropWarned = true;
      debugLogger.warn('DashScope: dropped conflicting thinking knobs', {
        model: this.resolveWireModel(model),
        reasoningEffort,
        dropped,
      });
    }
  }

  private conflictingKnobDropWarned = false;

  /**
   * DashScope is an aggregating gateway: a non-qwen model (e.g. `ZHIPU/GLM-...`)
   * reached through the same endpoint has its request forwarded to that vendor's
   * own backend, `metadata` object included. Those backends type `metadata` as a
   * string, so the object fails to deserialize and the request is rejected with a
   * flat 400, making the model unusable through Qwen Code. `metadata` is a
   * platform-private tracing field (sessionId / promptId / channel) that only
   * means anything to DashScope's own inference path, so gate it on the wire model
   * the same way `buildQwenEffortConfig` gates the qwen-only thinking knobs, for
   * the same stated reason: qwen-specific fields must not leak to a non-qwen model
   * sharing the endpoint.
   *
   * This is orthogonal to which *origins* count as DashScope-compatible, so the
   * `*.alicloudapi.com` recognition added in #9103 is untouched: a qwen model
   * behind such a gateway still ships metadata.
   *
   * 日本語
   * DashScope は集約型のゲートウェイである: 同じエンドポイント経由で到達する qwen 以外のモデル
   * （例: `ZHIPU/GLM-...`）のリクエストは、`metadata` オブジェクトも含めてそのベンダー自身の
   * バックエンドへ転送される。それらのバックエンドは `metadata` を文字列型として扱うため、
   * オブジェクトのデシリアライズに失敗し、リクエストは単なる 400 で拒否され、そのモデルは
   * Qwen Code から使えなくなる。`metadata` はプラットフォーム内部の追跡用フィールド
   * （sessionId / promptId / channel）で、DashScope 自身の推論経路でしか意味を持たない。
   * そこで、`buildQwenEffortConfig` が qwen 専用の思考ノブを制限するのと同じ方法・同じ理由で、
   * ワイヤモデルによって送信を制限する: qwen 固有のフィールドを、エンドポイントを共有する
   * qwen 以外のモデルに漏らしてはならない。
   *
   * これはどの「接続元（origin）」を DashScope 互換とみなすかとは独立しているため、#9103 で追加された
   * `*.alicloudapi.com` の認識には影響しない: そのようなゲートウェイの背後にある qwen モデルには
   * 引き続き metadata が送られる。
   */
  private buildRequestMetadata(
    model: string | undefined,
    userPromptId: string,
  ): Record<string, unknown> {
    if (!this.shouldSendRequestMetadata(model)) {
      return {};
    }
    return this.buildMetadata(userPromptId) || {};
  }

  /**
   * Auto by default: qwen-family wire models only, per the gateway reasoning on
   * {@link buildRequestMetadata}. The client cannot tell a forwarded request from
   * one DashScope serves itself, so an explicit `enableRequestMetadata` wins in
   * both directions: `true` restores the field for a non-qwen model served
   * first-party whose tracing still matters, `false` suppresses it everywhere.
   * Read only from the provider's own config, never the session's. A
   * side-model generator is built with its own per-model config but shares
   * the session `Config`, and a cross-provider agent config deliberately
   * clears this field, so any session fallback would let the main model's
   * value decide a different model's request. On the main route the provider
   * config is the same object the qwen-oauth hot switch mutates in place, so
   * nothing is latched here.
   *
   * 日本語
   * 既定は自動: {@link buildRequestMetadata} で述べたゲートウェイの理由により、qwen ファミリーの
   * ワイヤモデルにだけ送る。クライアントは転送されたリクエストと DashScope 自身が処理する
   * リクエストを区別できないため、明示的な `enableRequestMetadata` はどちら向きにも優先される:
   * `true` は、追跡が依然として重要な自社提供の非 qwen モデルに対してこのフィールドを復活させ、
   * `false` はすべての場所で送信を止める。値はプロバイダー自身の設定からのみ読み、セッションの
   * 設定は読まない。サイドモデル用のジェネレーターはモデルごとの専用設定で構築されるがセッションの
   * `Config` は共有しており、プロバイダーをまたぐエージェント設定はこのフィールドを意図的に
   * クリアするので、セッションへのフォールバックがあるとメインモデルの値が別モデルのリクエストを
   * 決めてしまう。メインのルートでは、プロバイダー設定は qwen-oauth のホットスイッチがその場で
   * 書き換えるのと同じオブジェクトなので、ここでは何もキャッシュ（ラッチ）しない。
   */
  private shouldSendRequestMetadata(model: string | undefined): boolean {
    const configured = this.contentGeneratorConfig.enableRequestMetadata;
    if (typeof configured === 'boolean') {
      return configured;
    }
    return isQwenFamilyWireModel(this.resolveWireModel(model));
  }

  // 【補足】リクエストボディの `metadata`（セッション ID・プロンプト ID・チャネル）を組み立てる。
  // public メソッドなので外部（テスト等）からも呼べる。channel が無ければキー自体を付けない。
  buildMetadata(userPromptId: string): DashScopeRequestMetadata {
    const channel = this.cliConfig.getChannel?.();

    return {
      metadata: {
        sessionId: this.cliConfig.getSessionId?.(),
        promptId: userPromptId,
        ...(channel ? { channel } : {}),
      },
    };
  }

  override getDefaultGenerationConfig(): GenerateContentConfig {
    return {};
  }

  /**
   * Resolve the cache breakpoint marker for a wire model. The qwen4 generation
   * accepts an explicit cache TTL; `cacheRetention:'1h'` requests the extended
   * tier (`ttl:'1h'`, 2x input write cost), while the default omits `ttl` (the
   * 5m spec default). Other models keep the plain ephemeral marker.
   *
   * 日本語
   * ワイヤモデルに応じたキャッシュブレークポイントのマーカーを決める。qwen4 世代は明示的な
   * キャッシュ TTL を受け付ける。`cacheRetention:'1h'` は拡張段階（`ttl:'1h'`、入力の書き込みコストが
   * 2 倍）を要求し、既定では `ttl` を省略する（仕様上の既定 5 分）。他のモデルは通常の ephemeral マーカーのまま。
   */
  private resolveCacheControl(
    model: string | undefined,
  ): DashScopeCacheControl {
    if (
      this.resolveWireModel(model).startsWith('qwen4') &&
      this.contentGeneratorConfig.cacheRetention === '1h'
    ) {
      return { type: 'ephemeral', ttl: '1h' };
    }
    return { type: 'ephemeral' };
  }

  /**
   * Add cache control flag to specified message(s) for DashScope providers.
   * Tool definitions get no marker: DashScope ignores `cache_control` on
   * tools, and the system marker already covers them (they render first).
   *
   * 日本語
   * DashScope プロバイダー向けに、指定したメッセージにキャッシュ制御フラグを付ける。
   * ツール定義にはマーカーを付けない: DashScope はツール上の `cache_control` を無視し、
   * ツールは最初に描画されるため system のマーカーが既にそれらをカバーしている。
   *
   * 【補足】cacheControl が 'system_only' なら system メッセージだけ、'all' なら
   * 加えて会話のアンカー（最後の安定メッセージ）にも付ける。元の配列は変更せず新しい配列を返す。
   * プレフィックスキャッシュは「先頭から一致する部分」を再利用するので、マーカーの位置が
   * キャッシュの境界になる。
   */
  private addDashScopeCacheControl(
    request: OpenAI.Chat.ChatCompletionCreateParams,
    cacheControl: 'system_only' | 'all',
    reattachBlockCount = 0,
  ): OpenAI.Chat.ChatCompletionMessageParam[] {
    const messages = request.messages;
    const cacheMarker = this.resolveCacheControl(request.model);

    const systemIndex = messages.findIndex((msg) => msg.role === 'system');
    const lastIndex = messages.length - 1;

    // With a volatile reattach region trailing the conversation, the breakpoint
    // must sit on the last message lying entirely before that region — the
    // gateway's cache boundary is message-level, and an anchor inside the
    // message carrying the region restores no reuse (issue #11627). Otherwise
    // keep the historical "last block of the last message" anchor.
    // 揮発性の再添付領域が会話の末尾にある場合、ブレークポイントはその領域より完全に前にある
    // 最後のメッセージに置かなければならない — ゲートウェイのキャッシュ境界はメッセージ単位であり、
    // 領域を含むメッセージの内側にアンカーを置いても再利用は回復しない（issue #11627）。
    // それ以外の場合は、従来どおり「最後のメッセージの最後のブロック」をアンカーにする。
    const stableBlock =
      reattachBlockCount > 0 && lastIndex >= 0
        ? this.lastStableBlock(messages, reattachBlockCount)
        : { messageIndex: lastIndex, excludeTail: 0 };

    const updatedMessages =
      messages.length === 0
        ? messages
        : messages.map((message, index) => {
            const isConversationAnchor =
              stableBlock?.messageIndex === index && cacheControl === 'all';
            const shouldAddCacheControl = Boolean(
              (index === systemIndex && systemIndex !== -1) ||
                isConversationAnchor,
            );

            if (
              !shouldAddCacheControl ||
              !('content' in message) ||
              message.content === null ||
              message.content === undefined
            ) {
              return message;
            }

            return {
              ...message,
              content: this.addCacheControlToContent(
                message.content,
                isConversationAnchor && stableBlock
                  ? stableBlock.excludeTail
                  : 0,
                cacheMarker,
              ),
            } as OpenAI.Chat.ChatCompletionMessageParam;
          });

    return updatedMessages;
  }

  /**
   * Locate the last message lying entirely before the trailing reattach
   * region, walking back through messages as needed. Returns the owning
   * message index plus how many trailing blocks of that message to skip when
   * stamping the conversation `cache_control` breakpoint.
   *
   * 日本語
   * 末尾の再添付領域より完全に前にある最後のメッセージを、必要に応じてメッセージを遡りながら探す。
   * 該当メッセージのインデックスと、会話の `cache_control` ブレークポイントを付ける際に
   * そのメッセージ末尾から何ブロック飛ばすかを返す。
   *
   * 【補足】例: reattachBlockCount=2 で、最後のメッセージが 3 ブロック（うち末尾 2 つが再添付）の場合、
   * そのメッセージは領域を含むので飛ばし、1 つ前の内容のあるメッセージをアンカーにする。
   * 実装上、return 時点で remaining は常に 0 なので excludeTail は実質 0 になる。
   * 見つからなければ undefined（呼び出し側では会話アンカーなしになる）。
   */
  private lastStableBlock(
    messages: OpenAI.Chat.ChatCompletionMessageParam[],
    reattachBlockCount: number,
  ): { messageIndex: number; excludeTail: number } | undefined {
    let remaining = reattachBlockCount;
    for (let index = messages.length - 1; index >= 0; index--) {
      const content = (messages[index] as { content?: unknown }).content;
      // An empty string (an empty tool result, or a reasoning-only assistant
      // turn) carries no stable block; score it zero so the walk continues to
      // a message with real content instead of anchoring on a fabricated
      // zero-length text block.
      // 空文字列（空のツール結果や、思考のみのアシスタントターン）は安定したブロックを持たない。
      // ゼロと数えて、長さゼロのテキストブロックを捏造してアンカーにするのではなく、
      // 実際の内容を持つメッセージまで遡り続ける。
      const blockCount =
        typeof content === 'string'
          ? content.length > 0
            ? 1
            : 0
          : Array.isArray(content)
            ? content.length
            : 0;
      if (blockCount === 0) continue;
      if (blockCount > remaining) {
        // The gateway's cache boundary is message-level: when this message
        // itself carries the volatile region, a block-level anchor inside it
        // restores no reuse. Keep walking to a message lying entirely before
        // the region (issue #11627).
        // ゲートウェイのキャッシュ境界はメッセージ単位である: このメッセージ自体が揮発性の領域を
        // 含む場合、その内側にブロック単位のアンカーを置いても再利用は回復しない。
        // 領域より完全に前にあるメッセージまで遡り続ける（issue #11627）。
        if (remaining > 0) {
          remaining = 0;
          continue;
        }
        return { messageIndex: index, excludeTail: remaining };
      }
      remaining -= blockCount;
    }
    return undefined;
  }

  /**
   * Add cache control to message content, handling both string and array formats
   * （文字列形式と配列形式の両方に対応して、メッセージの content にキャッシュ制御を付ける）
   * 【補足】`NonNullable<T>` は T から null/undefined を除いた型。
   */
  private addCacheControlToContent(
    content: NonNullable<OpenAI.Chat.ChatCompletionMessageParam['content']>,
    excludeTail = 0,
    cacheMarker: DashScopeCacheControl = { type: 'ephemeral' },
  ): ChatCompletionContentPartWithCache[] {
    // Convert content to array format if it's a string
    // content が文字列なら配列形式に変換する
    const contentArray = this.normalizeContentToArray(content);

    // Add cache control to the last text item or create one if needed
    // 最後のテキスト項目にキャッシュ制御を付ける（必要なら作成する）
    // 【注意: 実装との差異】addCacheControlToContentArray は新しい項目を作成しない。また excludeTail が 0 の
    // ときは種類を問わず最後の項目（画像でも）に付ける。テキストまで遡るのは excludeTail > 0 のときだけ。
    return this.addCacheControlToContentArray(
      contentArray,
      excludeTail,
      cacheMarker,
    );
  }

  /**
   * Normalize content to array format
   * （content を配列形式に正規化する。配列の場合は浅いコピーを返し、元の配列を変更しない）
   */
  private normalizeContentToArray(
    content: NonNullable<OpenAI.Chat.ChatCompletionMessageParam['content']>,
  ): ChatCompletionContentPartWithCache[] {
    if (typeof content === 'string') {
      return [
        {
          type: 'text',
          text: content,
        } as ChatCompletionContentPartTextWithCache,
      ];
    }
    return [...content] as ChatCompletionContentPartWithCache[];
  }

  /**
   * Add cache control to the content array, skipping `excludeTail` trailing
   * blocks (the reattach region) so the breakpoint lands on the last stable
   * block instead of a regenerated trailing image.
   *
   * 日本語
   * content 配列にキャッシュ制御を付ける。末尾の `excludeTail` 個のブロック（再添付領域）は飛ばし、
   * 再生成される末尾の画像ではなく最後の安定したブロックにブレークポイントが置かれるようにする。
   * 【補足】contentArray は（normalizeContentToArray が作ったコピーなので）その場で書き換えている。
   */
  private addCacheControlToContentArray(
    contentArray: ChatCompletionContentPartWithCache[],
    excludeTail = 0,
    cacheMarker: DashScopeCacheControl = { type: 'ephemeral' },
  ): ChatCompletionContentPartWithCache[] {
    if (contentArray.length === 0) {
      return contentArray;
    }

    let targetIndex = contentArray.length - 1 - excludeTail;
    if (targetIndex < 0) {
      return contentArray;
    }

    // When a reattach region is being skipped, keep walking the anchor back
    // past non-text blocks (e.g. a current-turn inline image the next turn
    // textualizes) so the breakpoint lands on stable text instead of an image.
    // 再添付領域を飛ばしている場合は、テキスト以外のブロック（例: 次のターンでテキスト化される
    // 現在ターンのインライン画像）を越えてアンカーをさらに遡らせ、ブレークポイントが画像ではなく
    // 安定したテキストに置かれるようにする。
    if (excludeTail > 0) {
      while (targetIndex > 0 && contentArray[targetIndex].type !== 'text') {
        targetIndex -= 1;
      }
    }

    // Add cache_control to the last stable content item.
    // 最後の安定したコンテンツ項目に cache_control を付ける。
    const lastItem = contentArray[targetIndex];
    contentArray[targetIndex] = {
      ...lastItem,
      cache_control: cacheMarker,
    } as ChatCompletionContentPartTextWithCache;

    return contentArray;
  }

  /**
   * True for glm-* models (e.g. glm-4.5, glm-5.2). Uses the same `^glm-` prefix
   * convention as the GLM matchers in tokenLimits.ts, keeping model detection
   * consistent across the codebase.
   *
   * 日本語
   * glm-* モデル（例: glm-4.5, glm-5.2）なら true。tokenLimits.ts の GLM 判定と同じ `^glm-` 接頭辞の
   * 規約を使い、コードベース全体でモデル判定の一貫性を保つ。
   * 【補足】`!!model` は値を真偽値に変換するイディオム（undefined/空文字なら false）。
   */
  private isGlmModel(model: string | undefined): boolean {
    return !!model && model.toLowerCase().startsWith('glm-');
  }

  /**
   * Whether the request is in "function-calling mode" — it declares `tools`, or
   * its history already contains a tool result / assistant tool_call. glm needs
   * one of these present to parse structured content-part arrays.
   *
   * 日本語
   * リクエストが「関数呼び出しモード」かどうか — `tools` を宣言しているか、履歴に既にツール結果
   * またはアシスタントの tool_call が含まれているか。glm が構造化されたコンテンツパート配列を
   * 解析するには、これらのいずれかが必要である。
   */
  private hasFunctionCallingContext(
    request: OpenAI.Chat.ChatCompletionCreateParams,
  ): boolean {
    if (request.tools && request.tools.length > 0) {
      return true;
    }
    return request.messages.some((message) => {
      if (message.role === 'tool') {
        return true;
      }
      if (message.role === 'assistant') {
        const toolCalls = (message as { tool_calls?: unknown[] }).tool_calls;
        return Array.isArray(toolCalls) && toolCalls.length > 0;
      }
      return false;
    });
  }

  /**
   * Collapse text-only content arrays back to a plain string, leaving
   * media-bearing parts (image/audio/...) as arrays. Used for glm tool-less
   * requests, where the array form would otherwise be dropped server-side.
   * Multiple text parts are joined with a blank line, matching the DeepSeek
   * provider's flattening (separate parts read as separate blocks).
   * Only called on the flatten branch, which skips cache control, so no part
   * here carries a `cache_control` marker.
   *
   * 日本語
   * テキストのみの content 配列を単純な文字列に戻し、メディアを含むパート（画像/音声など）は
   * 配列のまま残す。glm のツール無しリクエストで使う（配列形式だとサーバー側で捨てられてしまうため）。
   * 複数のテキストパートは空行で連結し、DeepSeek プロバイダーの平坦化と揃える
   * （別々のパートは別々のブロックとして読まれる）。キャッシュ制御を省略する平坦化分岐でのみ
   * 呼ばれるので、ここで扱うパートに `cache_control` マーカーが付いていることはない。
   */
  private flattenTextContent(
    messages: OpenAI.Chat.ChatCompletionMessageParam[],
  ): OpenAI.Chat.ChatCompletionMessageParam[] {
    return messages.map((message) => {
      if (!('content' in message) || !Array.isArray(message.content)) {
        return message;
      }
      const parts = message.content as Array<{ type?: string; text?: string }>;
      if (parts.length === 0) {
        return message;
      }
      const isTextOnly = parts.every((part) => part && part.type === 'text');
      if (!isTextOnly) {
        return message;
      }
      const text = parts.map((part) => part.text ?? '').join('\n\n');
      return {
        ...message,
        content: text,
      } as OpenAI.Chat.ChatCompletionMessageParam;
    });
  }

  /**
   * Vision-capable model patterns.
   * Supports exact matches and prefix patterns for easy extension.
   *
   * 日本語
   * ビジョン対応モデルのパターン。拡張しやすいよう、完全一致と接頭辞パターンの両方に対応する。
   * 【補足】`private static readonly` はクラス共有の読み取り専用定数（Java の private static final 相当）。
   * ビジョンモデルと判定されると buildRequest で vl_high_resolution_images: true が付く。
   */
  private static readonly VISION_MODEL_EXACT_MATCHES = new Set(['coder-model']);

  private static readonly VISION_MODEL_PREFIX_PATTERNS = [
    'qwen-vl', // qwen-vl-max, qwen-vl-max-latest, etc. （qwen-vl-max, qwen-vl-max-latest など）
    'qwen3-vl-plus', // qwen3-vl-plus variants （qwen3-vl-plus の派生）
    'qwen3.5-plus', // qwen3.5-plus (has built-in vision capabilities) （ビジョン機能を内蔵）
    'qwen3.6-plus', // qwen3.6-plus (multimodal) （マルチモーダル）
    'qwen3.7-plus', // qwen3.7-plus (multimodal) （マルチモーダル）
  ];

  private isVisionModel(model: string | undefined): boolean {
    if (!model) {
      return false;
    }

    const normalized = model.toLowerCase();

    // Check exact matches
    // 完全一致を確認
    if (
      DashScopeOpenAICompatibleProvider.VISION_MODEL_EXACT_MATCHES.has(
        normalized,
      )
    ) {
      return true;
    }

    // Check prefix patterns
    // 接頭辞パターンを確認
    for (const prefix of DashScopeOpenAICompatibleProvider.VISION_MODEL_PREFIX_PATTERNS) {
      if (normalized.startsWith(prefix)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Check if cache control should be disabled based on configuration.
   *
   * 日本語
   * 設定に基づいてキャッシュ制御を無効にすべきかを確認する。
   * 【注意: 実装との差異】説明文は「無効にすべきか」だが、戻り値は「有効にすべきなら true」である
   * （@returns の記述が正しい）。enableCacheControl が明示的に false のときだけ無効になり、未設定なら有効。
   * 【補足】isolatedRoute（独立ルート）の場合は自身の contentGeneratorConfig を、そうでなければ
   * cliConfig の現在の設定を参照する。
   *
   * @returns true if cache control should be enabled, false otherwise （キャッシュ制御を有効にすべきなら true、そうでなければ false）
   */
  private shouldEnableCacheControl(): boolean {
    const config = this.contentGeneratorConfig.isolatedRoute
      ? this.contentGeneratorConfig
      : this.cliConfig.getContentGeneratorConfig();
    return config?.enableCacheControl !== false;
  }
}
