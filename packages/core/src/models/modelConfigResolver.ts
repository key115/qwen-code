/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ModelConfigResolver - Unified resolver for model-related configuration.
 *
 * This module consolidates all model configuration resolution logic,
 * eliminating duplicate code between CLI and Core layers.
 *
 * Configuration priority (highest to lowest):
 * 1. modelProvider - Explicit selection from ModelProviders config
 * 2. CLI arguments - Command line flags (--model, --openaiApiKey, etc.)
 * 3. Environment variables - OPENAI_API_KEY, OPENAI_MODEL, etc.
 * 4. Settings - User/workspace settings file
 * 5. Defaults - Built-in default values
 *
 * 日本語
 * モデル関連の設定を一か所で解決する ModelConfigResolver です。CLI とコアで重複していたモデル設定の解決処理をまとめます。
 * 優先順位が高い順に、1. ModelProviders の設定から明示的に選択した modelProvider、2. --model や --openaiApiKey などの CLI 引数、3. OPENAI_API_KEY や OPENAI_MODEL などの環境変数、4. ユーザーまたはワークスペースの設定ファイル、5. 組み込みの既定値です。
 */

import { AuthType } from '../core/contentGenerator.js';
import type { ContentGeneratorConfig } from '../core/contentGenerator.js';
import { DEFAULT_QWEN_MODEL } from '../config/models.js';
import {
  QWEN_OAUTH_TOKEN_PLACEHOLDER,
  QWEN_SUBSCRIPTION_BASE_URL,
  QWEN_SUBSCRIPTION_MODEL,
  QWEN_SUBSCRIPTION_TOKEN_PLACEHOLDER,
} from '../qwen/oauth-config.js';
import { defaultModalities } from '../core/modalityDefaults.js';
import { knownTokenLimit } from '../core/tokenLimits.js';
import {
  resolveField,
  resolveOptionalField,
  layer,
  envLayer,
  cliSource,
  settingsSource,
  modelProvidersSource,
  defaultSource,
  computedSource,
  type ConfigSource,
  type ConfigSources,
  type ConfigLayer,
} from '../utils/configResolver.js';
import {
  AUTH_ENV_MAPPINGS,
  DEFAULT_MODELS,
  QWEN_OAUTH_ALLOWED_MODELS,
  MODEL_GENERATION_CONFIG_FIELDS,
} from './constants.js';
import type { ModelConfig as ModelProviderConfig } from './types.js';
export {
  validateModelConfig,
  type ModelConfigValidationResult,
} from '../core/contentGenerator.js';

/**
 * CLI-provided configuration values
 *
 * 日本語
 * CLI から渡された設定値
 */
export interface ModelConfigCliInput {
  model?: string;
  apiKey?: string;
  baseUrl?: string;
}

/**
 * Settings-provided configuration values
 *
 * 日本語
 * 設定ファイルから渡された設定値
 */
export interface ModelConfigSettingsInput {
  /** Model name from settings.model.name （settings.model.name のモデル名） */
  model?: string;
  /** API key from settings.security.auth.apiKey （settings.security.auth.apiKey の API キー） */
  apiKey?: string;
  /** Base URL from settings.security.auth.baseUrl （settings.security.auth.baseUrl のベース URL） */
  baseUrl?: string;
  /** Generation config from settings.model.generationConfig （settings.model.generationConfig の生成設定） */
  generationConfig?: Partial<ContentGeneratorConfig>;
}

/**
 * All input sources for model configuration resolution
 *
 * 日本語
 * モデル設定の解決に使うすべての入力元
 */
export interface ModelConfigSourcesInput {
  /** Authentication type （認証の種類） */
  authType?: AuthType;

  /** CLI arguments (highest priority for user-provided values) （CLI 引数。ユーザーが渡した値の中で最も優先されます。） */
  cli?: ModelConfigCliInput;

  /** Settings file configuration （設定ファイルの構成） */
  settings?: ModelConfigSettingsInput;

  /** Environment variables (injected for testability) （環境変数。テストで差し替えられるように注入します。） */
  env: Record<string, string | undefined>;

  /** Model from ModelProviders (explicit selection, highest priority) （ModelProviders からのモデル。明示的な選択であり、最も優先します。） */
  modelProvider?: ModelProviderConfig;

  /** Proxy URL (computed from Config) （Config から求めたプロキシ URL） */
  proxy?: string;
}

/**
 * Result of model configuration resolution
 *
 * 日本語
 * モデル設定の解決結果
 */
export interface ModelConfigResolutionResult {
  /** The fully resolved configuration （すべての項目を解決した設定） */
  config: ContentGeneratorConfig;
  /** Source attribution for each field （各フィールドの設定値の出所） */
  sources: ConfigSources;
  /** Warnings generated during resolution （解決時に発生した警告） */
  warnings: string[];
}

/**
 * Applies QWEN_CODE_API_TIMEOUT_MS env override if modelProvider has not set a timeout.
 * Precedence: modelProvider > env > settings > default
 * Mutates generationConfig and sources in-place.
 *
 * 日本語
 * modelProvider がタイムアウトを指定していなければ、QWEN_CODE_API_TIMEOUT_MS 環境変数で上書きします。優先順位は modelProvider、環境変数、設定ファイル、既定値の順です。generationConfig と sources をその場で変更します。
 */
function applyTimeoutEnvOverride(
  env: Record<string, string | undefined>,
  generationConfig: Partial<ContentGeneratorConfig>,
  sources: ConfigSources,
  modelProvider?: ModelProviderConfig,
): void {
  if (modelProvider?.generationConfig?.timeout !== undefined) return;

  const raw = env['QWEN_CODE_API_TIMEOUT_MS'];
  if (raw === undefined) return;

  const trimmed = raw.trim();
  // Accept a non-negative integer; `0` disables the request timeout downstream
  // (see resolveRequestTimeout). Malformed values are ignored (keep default).
  //
  // 日本語
  // 非負の整数を受け付けます。`0` にすると後段のリクエストタイムアウトを無効にします。
  // resolveRequestTimeout を参照してください。形式が不正なら無視し、既定値を維持します。
  if (!/^\d+$/.test(trimmed)) return;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return;
  generationConfig.timeout = parsed;
  sources['timeout'] = {
    kind: 'env',
    envKey: 'QWEN_CODE_API_TIMEOUT_MS',
  };
}

/**
 * Resolve model configuration from all input sources.
 *
 * This is the single entry point for model configuration resolution.
 * It replaces the duplicate logic in:
 * - packages/cli/src/utils/modelProviderUtils.ts (resolveCliGenerationConfig)
 * - packages/core/src/core/contentGenerator.ts (resolveContentGeneratorConfigWithSources)
 *
 *
 * 日本語
 * すべての入力元からモデル設定を解決します。
 * モデル設定を解決する唯一の入口です。上に示す resolveCliGenerationConfig と resolveContentGeneratorConfigWithSources の重複ロジックを置き換えます。
 * @param input - All configuration sources
 *
 * すべての設定入力元
 * @returns Resolved configuration with source tracking
 *
 * 解決済みの設定と設定値の出所
 */
export function resolveModelConfig(
  input: ModelConfigSourcesInput,
): ModelConfigResolutionResult {
  const { authType, cli, settings, env, modelProvider, proxy } = input;
  const warnings: string[] = [];
  const sources: ConfigSources = {};

  if (authType === AuthType.QWEN_SUBSCRIPTION) {
    if (
      (cli?.baseUrl && cli.baseUrl !== QWEN_SUBSCRIPTION_BASE_URL) ||
      (modelProvider &&
        modelProvider.baseUrl &&
        modelProvider.baseUrl !== QWEN_SUBSCRIPTION_BASE_URL)
    ) {
      throw new Error('Qwen Subscription does not support gateway overrides.');
    }
    const model =
      modelProvider?.id ??
      cli?.model ??
      settings?.model ??
      QWEN_SUBSCRIPTION_MODEL;
    const config: ContentGeneratorConfig = {
      authType,
      model,
      baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
      apiKey: QWEN_SUBSCRIPTION_TOKEN_PLACEHOLDER,
      modalities: defaultModalities(model),
      proxy,
    };
    for (const field of [
      'timeout',
      'streamIdleTimeoutMs',
      'streamMaxLifetimeMs',
      'maxRetries',
      'retryInitialDelayMs',
      'retryMaxDelayMs',
      'retryErrorCodes',
    ] as const) {
      const value = settings?.generationConfig?.[field];
      if (value !== undefined) {
        Object.assign(config, { [field]: value });
        sources[field] = settingsSource(`model.generationConfig.${field}`);
      }
    }
    applyTimeoutEnvOverride(env, config, sources);
    for (const field of [
      'authType',
      'model',
      'baseUrl',
      'apiKey',
      'modalities',
    ]) {
      sources[field] = computedSource('Qwen Subscription fixed configuration');
    }
    if (proxy) sources['proxy'] = computedSource('Config.getProxy()');
    return { config, sources, warnings };
  }

  // Special handling for Qwen OAuth
  //
  // 日本語
  // Qwen OAuth の特別な処理
  if (authType === AuthType.QWEN_OAUTH) {
    return resolveQwenOAuthConfig(input, warnings);
  }

  // Get auth-specific env var mappings.
  // If authType is not provided, do not read any auth env vars.
  //
  // 日本語
  // 認証方式ごとの環境変数の対応を取得します。
  // authType が指定されていなければ、認証用の環境変数は読み取りません。
  const envMapping = authType
    ? AUTH_ENV_MAPPINGS[authType]
    : { model: [], apiKey: [], baseUrl: [] };

  // Build layers for each field in priority order
  // Priority: modelProvider > cli > env > settings > default
  //
  // 日本語
  // 各フィールドの設定候補を優先順位の高い順に組み立てます。
  // 優先順位は modelProvider、CLI、環境変数、設定ファイル、既定値の順です。

  // ---- Model ----
  //
  // 日本語
  // モデルの解決
  const modelLayers: Array<ConfigLayer<string>> = [];

  if (authType && modelProvider) {
    modelLayers.push(
      layer(
        modelProvider.id,
        modelProvidersSource(authType, modelProvider.id, 'model.id'),
      ),
    );
  }
  if (cli?.model) {
    modelLayers.push(layer(cli.model, cliSource('--model')));
  }
  for (const envKey of envMapping.model) {
    modelLayers.push(envLayer(env, envKey));
  }
  if (settings?.model) {
    modelLayers.push(layer(settings.model, settingsSource('model.name')));
  }

  const defaultModel = authType ? DEFAULT_MODELS[authType] : '';
  const modelResult = resolveField(
    modelLayers,
    defaultModel,
    defaultSource(defaultModel),
  );
  sources['model'] = modelResult.source;

  // ---- API Key ----
  //
  // 日本語
  // API キーの解決
  const apiKeyLayers: Array<ConfigLayer<string>> = [];

  // For modelProvider, read from the specified envKey
  //
  // 日本語
  // modelProvider では、指定した envKey の環境変数を読み取ります。
  if (authType && modelProvider?.envKey) {
    const apiKeyFromEnv = env[modelProvider.envKey];
    if (apiKeyFromEnv) {
      apiKeyLayers.push(
        layer(apiKeyFromEnv, {
          kind: 'env',
          envKey: modelProvider.envKey,
          via: modelProvidersSource(authType, modelProvider.id, 'envKey'),
        }),
      );
    }
  }
  if (cli?.apiKey) {
    apiKeyLayers.push(layer(cli.apiKey, cliSource('--openaiApiKey')));
  }
  for (const envKey of envMapping.apiKey) {
    apiKeyLayers.push(envLayer(env, envKey));
  }
  if (settings?.apiKey) {
    apiKeyLayers.push(
      layer(settings.apiKey, settingsSource('security.auth.apiKey')),
    );
  }

  const apiKeyResult = resolveOptionalField(apiKeyLayers);
  if (apiKeyResult) {
    sources['apiKey'] = apiKeyResult.source;
  }

  // ---- Base URL ----
  //
  // 日本語
  // ベース URL の解決
  const baseUrlLayers: Array<ConfigLayer<string>> = [];

  if (authType && modelProvider?.baseUrl) {
    baseUrlLayers.push(
      layer(
        modelProvider.baseUrl,
        modelProvidersSource(authType, modelProvider.id, 'baseUrl'),
      ),
    );
  }
  if (cli?.baseUrl) {
    baseUrlLayers.push(layer(cli.baseUrl, cliSource('--openaiBaseUrl')));
  }
  for (const envKey of envMapping.baseUrl) {
    baseUrlLayers.push(envLayer(env, envKey));
  }
  if (settings?.baseUrl) {
    baseUrlLayers.push(
      layer(settings.baseUrl, settingsSource('security.auth.baseUrl')),
    );
  }

  const baseUrlResult = resolveOptionalField(baseUrlLayers);
  if (baseUrlResult) {
    sources['baseUrl'] = baseUrlResult.source;
  }

  // ---- API Key Env Key (for error messages) ----
  //
  // 日本語
  // API キーの環境変数名（エラーメッセージ用）
  let apiKeyEnvKey: string | undefined;
  if (authType && modelProvider?.envKey) {
    apiKeyEnvKey = modelProvider.envKey;
    sources['apiKeyEnvKey'] = {
      ...modelProvidersSource(authType, modelProvider.id, 'envKey'),
      envKey: modelProvider.envKey,
    };
  }

  // ---- Generation Config (from settings or modelProvider) ----
  //
  // 日本語
  // 設定ファイルまたは modelProvider による生成設定
  const generationConfig = resolveGenerationConfig(
    settings?.generationConfig,
    modelProvider?.generationConfig,
    authType,
    modelProvider?.id ?? modelResult.value,
    sources,
  );

  // ---- Env override: QWEN_CODE_API_TIMEOUT_MS ----
  //
  // 日本語
  // QWEN_CODE_API_TIMEOUT_MS 環境変数による上書き
  applyTimeoutEnvOverride(env, generationConfig, sources, modelProvider);

  // Build final config
  //
  // 日本語
  // 最終的な設定を組み立てます。
  const config: ContentGeneratorConfig = {
    authType,
    model: modelResult.value || '',
    apiKey: apiKeyResult?.value,
    apiKeyEnvKey,
    baseUrl: baseUrlResult?.value,
    proxy,
    ...generationConfig,
  };

  // Add proxy source
  //
  // 日本語
  // プロキシの設定元を追加します。
  if (proxy) {
    sources['proxy'] = computedSource('Config.getProxy()');
  }

  // Add authType source
  //
  // 日本語
  // authType の設定元を追加します。
  sources['authType'] = computedSource('provided by caller');

  return { config, sources, warnings };
}

/**
 * Special resolver for Qwen OAuth authentication.
 * Qwen OAuth has fixed model options and uses dynamic tokens.
 *
 * 日本語
 * Qwen OAuth 認証専用の解決処理です。Qwen OAuth では、モデルの選択肢が固定され、トークンは動的です。
 */
function resolveQwenOAuthConfig(
  input: ModelConfigSourcesInput,
  warnings: string[],
): ModelConfigResolutionResult {
  const { cli, settings, proxy, modelProvider } = input;
  const sources: ConfigSources = {};

  // Qwen OAuth only allows specific models
  //
  // 日本語
  // Qwen OAuth で利用できるのは特定のモデルだけです。
  const allowedModels = new Set<string>(QWEN_OAUTH_ALLOWED_MODELS);

  // Determine requested model
  //
  // 日本語
  // 要求されたモデルを確定します。
  const requestedModel = cli?.model || settings?.model;
  let resolvedModel: string;
  let modelSource: ConfigSource;

  if (requestedModel && allowedModels.has(requestedModel)) {
    resolvedModel = requestedModel;
    modelSource = cli?.model
      ? cliSource('--model')
      : settingsSource('model.name');
  } else {
    if (requestedModel) {
      const isVisionModel =
        requestedModel.includes('vl') || requestedModel.includes('vision');
      const extraMessage = isVisionModel
        ? ` Note: vision-model has been removed since coder-model now supports vision capabilities.`
        : '';
      warnings.push(
        `Warning: Unsupported Qwen OAuth model '${requestedModel}', falling back to '${DEFAULT_QWEN_MODEL}'.${extraMessage}`,
      );
    }
    resolvedModel = DEFAULT_QWEN_MODEL;
    modelSource = defaultSource(`fallback to '${DEFAULT_QWEN_MODEL}'`);
  }

  sources['model'] = modelSource;
  sources['apiKey'] = computedSource('Qwen OAuth dynamic token');
  sources['authType'] = computedSource('provided by caller');

  if (proxy) {
    sources['proxy'] = computedSource('Config.getProxy()');
  }

  // Resolve generation config from settings and modelProvider
  //
  // 日本語
  // 設定ファイルと modelProvider から生成設定を解決します。
  const generationConfig = resolveGenerationConfig(
    settings?.generationConfig,
    modelProvider?.generationConfig,
    AuthType.QWEN_OAUTH,
    resolvedModel,
    sources,
  );

  // ---- Env override: QWEN_CODE_API_TIMEOUT_MS ----
  //
  // 日本語
  // QWEN_CODE_API_TIMEOUT_MS 環境変数による上書き
  applyTimeoutEnvOverride(input.env, generationConfig, sources, modelProvider);

  const config: ContentGeneratorConfig = {
    authType: AuthType.QWEN_OAUTH,
    model: resolvedModel,
    apiKey: QWEN_OAUTH_TOKEN_PLACEHOLDER,
    proxy,
    ...generationConfig,
  };

  return { config, sources, warnings };
}

/**
 * Resolve generation config fields (samplingParams, timeout, etc.)
 *
 * 日本語
 * samplingParams、timeout などの生成設定のフィールドを解決します。
 */
function resolveGenerationConfig(
  settingsConfig: Partial<ContentGeneratorConfig> | undefined,
  modelProviderConfig: Partial<ContentGeneratorConfig> | undefined,
  authType: AuthType | undefined,
  modelId: string | undefined,
  sources: ConfigSources,
): Partial<ContentGeneratorConfig> {
  const result: Partial<ContentGeneratorConfig> = {};

  for (const field of MODEL_GENERATION_CONFIG_FIELDS) {
    // ModelProvider config takes priority over settings config
    //
    // 日本語
    // ModelProvider の設定を設定ファイルより優先します。
    if (authType && modelProviderConfig && field in modelProviderConfig) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (result as any)[field] = modelProviderConfig[field];
      sources[field] = modelProvidersSource(
        authType,
        modelId || '',
        `generationConfig.${field}`,
      );
    } else if (settingsConfig && field in settingsConfig) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (result as any)[field] = settingsConfig[field];
      sources[field] = settingsSource(`model.generationConfig.${field}`);
    }
  }

  // contextWindowSize fallback: auto-detect from model when neither
  // modelProvider nor settings supplied it. Only known models are stamped —
  // unknown models keep `undefined` so downstream `?? DEFAULT_TOKEN_LIMIT`
  // consumers apply the generic default without a misleading
  // 'auto-detected' source label.
  //
  // 日本語
  // contextWindowSize のフォールバックです。modelProvider と設定ファイルのどちらにも指定がなければ、
  // モデルから自動検出します。既知のモデルだけに値を設定し、
  // 未知のモデルでは `undefined` を保ちます。後続の `?? DEFAULT_TOKEN_LIMIT` を使う処理が、
  // 誤解を招く「自動検出」の出所ラベルを付けずに、
  // 共通の既定値を適用するためです。
  if (result.contextWindowSize === undefined && modelId) {
    const knownLimit = knownTokenLimit(modelId, 'input');
    if (knownLimit !== undefined) {
      result.contextWindowSize = knownLimit;
      sources['contextWindowSize'] = computedSource('auto-detected from model');
    }
  }

  // modalities fallback: auto-detect from model when neither modelProvider nor
  // settings supplied it. Mirrors modelRegistry.resolveModelConfig and
  // modelsConfig.applyResolvedModelDefaults so all paths agree on which models
  // are multimodal — without this, env-var-only setups silently drop @image
  // attachments for image-capable models (issue #4219).
  //
  // Invariant: defaultModalities() returns `{}` (text-only) for unknown
  // models, never `undefined`. After this fallback runs with a known modelId,
  // `result.modalities` is always defined. Downstream code must NOT branch
  // on `modalities === undefined` to mean "unresolved" — use the sources map
  // (kind === 'computed' vs 'modelProviders'/'settings') if that distinction
  // matters.
  //
  // 日本語
  // modalities のフォールバックです。modelProvider と設定ファイルのどちらにも値がなければ、
  // モデルから自動検出します。modelRegistry.resolveModelConfig と
  // modelsConfig.applyResolvedModelDefaults と同じ規則で、マルチモーダル対応を揃えます。
  // この処理がなければ、環境変数だけで設定した場合に、画像対応モデルの @image 添付が
  // 気付かれずに除外されます（#4219）。
  //
  // 常に成り立つ条件です。未知のモデルでも defaultModalities() は `{}`（テキスト専用）を返し、
  // `undefined` は返しません。既知の modelId に対し、このフォールバックを実行した後は、
  // `result.modalities` が必ず設定されています。後続の処理では、
  // `modalities === undefined` を「未解決」の判定に使ってはいけません。
  // 区別する必要がある場合は、出所を記録したマップを使います。
  // kind が 'computed' か、'modelProviders' や 'settings' かを確認できます。
  if (result.modalities === undefined && modelId) {
    result.modalities = defaultModalities(modelId);
    sources['modalities'] = computedSource('auto-detected from model');
  }

  return result;
}
