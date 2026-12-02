/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AuthType,
  hasVertexProjectConfigured,
  resolveModelSelectionAuthType,
  VERTEX_ADC_HINT,
  type Config,
  type ModelProvidersConfig,
  type ProviderModelConfig,
  type ProviderProtocolConfig,
} from '@qwen-code/qwen-code-core';
import { loadEnvironment, loadSettings, type Settings } from './settings.js';
import { collectProviderModelsForProtocol } from '../utils/modelConfigUtils.js';
import { t } from '../i18n/index.js';

/**
 * Default environment variable names for each auth type
 *
 * 日本語
 * 認証方式ごとの既定の環境変数名。
 */
const DEFAULT_ENV_KEYS: Record<string, string> = {
  [AuthType.USE_OPENAI]: 'OPENAI_API_KEY',
  [AuthType.USE_OPENAI_RESPONSES]: 'OPENAI_API_KEY',
  [AuthType.USE_ANTHROPIC]: 'ANTHROPIC_API_KEY',
  [AuthType.USE_GEMINI]: 'GEMINI_API_KEY',
  [AuthType.USE_VERTEX_AI]: 'GOOGLE_API_KEY',
};

/**
 * Find model configuration from modelProviders by authType and modelId.
 * When a baseUrl is given, prefers the exact id+baseUrl match (disambiguating
 * providers that share a model id) and falls back to the first id match if the
 * paired provider was edited/removed. When no baseUrl is given, returns the
 * first id match. Mirrors resolveCliGenerationConfig so pre-flight auth
 * validation checks the same provider that startup resolution selects.
 *
 * 日本語
 * authType と modelId が一致するモデルの設定を modelProviders から探す。
 * baseUrl が指定された場合は、ID と baseUrl の両方が一致する項目を優先する。同じモデル ID のプロバイダーを区別するためである。
 * そのプロバイダーが編集・削除されて見つからない場合や baseUrl を指定しなかった場合は、ID が最初に一致した項目を返す。
 * resolveCliGenerationConfig と同じ規則を使うことで、事前の認証検査と起動時の選択を一致させる。
 */
function findModelConfig(
  modelProviders: ModelProvidersConfig | undefined,
  providerProtocol: ProviderProtocolConfig | undefined,
  authType: string,
  modelId: string | undefined,
  baseUrl?: string,
): ProviderModelConfig | undefined {
  if (!modelProviders || !modelId) {
    return undefined;
  }

  // Merge across all provider ids routing to this protocol (built-in key or
  // custom id via providerProtocol) so a custom provider's envKey is found.
  //
  // 日本語
  // このプロトコルを使う組み込みプロバイダーのキーと、providerProtocol で紐付けた
  // カスタム ID の設定をまとめる。これにより、独自プロバイダーの envKey も見つけられる。
  const models = collectProviderModelsForProtocol(
    modelProviders,
    providerProtocol,
    authType,
  );
  if (models.length === 0) {
    return undefined;
  }

  if (baseUrl) {
    return (
      models.find((m) => m.id === modelId && m.baseUrl === baseUrl) ??
      models.find((m) => m.id === modelId)
    );
  }
  return models.find((m) => m.id === modelId);
}

/**
 * Resolve the selected model id and its paired baseUrl for provider lookup.
 * Prefers the runtime-resolved generation config (which folds in CLI args, env
 * vars, settings, and the selected provider), falling back to the persisted
 * settings.model.{name,baseUrl} when no Config is available yet (pre-flight).
 *
 * 日本語
 * プロバイダーを特定するため、選択したモデル ID と対応する baseUrl を決める。
 * CLI 引数、環境変数、設定、選択したプロバイダーを解決済みの生成設定を優先する。
 * 事前検査など、Config がまだない段階では永続化した settings.model.{name,baseUrl} を使う。
 */
function resolveSelectedModel(
  settings: Settings,
  config?: Config,
): { modelId: string | undefined; baseUrl: string | undefined } {
  const modelsConfig = config?.getModelsConfig();
  if (modelsConfig) {
    // A live Config is the source of truth: pair its model with its own
    // resolved baseUrl. Do NOT fall back to settings.model.baseUrl here — that
    // could pair the runtime-selected model with a stale persisted baseUrl from
    // a previous selection and validate a different duplicate-id provider.
    //
    // 日本語
    // Config がすでにあれば、そこにあるモデルと解決済みの baseUrl を組み合わせて使う。
    // settings.model.baseUrl では代用しない。永続化した古い URL と現在のモデルを
    // 組み合わせると、ID が同じ別のプロバイダーに対して
    // 誤って認証を検査してしまうためである。
    return {
      modelId: modelsConfig.getModel(),
      baseUrl: modelsConfig.getGenerationConfig()?.baseUrl,
    };
  }
  // Pre-flight (no Config yet): use the persisted selection as a paired unit.
  //
  // 日本語
  // 事前検査で Config がまだないなら、保存済みのモデル名と baseUrl を一組として使う。
  return {
    modelId: settings.model?.name,
    baseUrl: settings.model?.baseUrl,
  };
}

function hasEnvValue(settings: Settings, envKey: string | undefined): boolean {
  if (!envKey) {
    return false;
  }
  if (process.env[envKey]) {
    return true;
  }
  const settingsEnv = settings.env as Record<string, unknown> | undefined;
  const settingsEnvValue = settingsEnv?.[envKey];
  return (
    typeof settingsEnvValue === 'string' && settingsEnvValue.trim().length > 0
  );
}

/**
 * Check if API key is available for the given auth type and model configuration.
 * Prioritizes custom envKey from modelProviders over default environment variables.
 *
 * 日本語
 * 指定の認証方式とモデル設定に必要な API キーが利用できるかを確認する。
 * modelProviders のカスタム envKey を既定の環境変数より優先する。
 */
function hasApiKeyForAuth(
  authType: string,
  settings: Settings,
  config?: Config,
): {
  hasKey: boolean;
  checkedEnvKey: string | undefined;
  isExplicitEnvKey: boolean;
} {
  const modelProviders = settings.modelProviders as
    | ModelProvidersConfig
    | undefined;

  // Use config.getModelsConfig() if available for accurate model resolution
  // that accounts for CLI args, env vars, and settings. Fall back to the
  // persisted settings.model.{name,baseUrl}.
  //
  // 日本語
  // config.getModelsConfig() が使える場合は、CLI の引数、環境変数、設定を反映した
  // モデル情報を取得する。使えなければ永続化した
  // settings.model.{name,baseUrl} を使う。
  const { modelId, baseUrl } = resolveSelectedModel(settings, config);
  const modelAuthType =
    !config &&
    (authType === AuthType.USE_OPENAI ||
      authType === AuthType.USE_OPENAI_RESPONSES)
      ? resolveModelSelectionAuthType(
          authType,
          modelId,
          modelProviders,
          settings.providerProtocol,
          baseUrl,
        )
      : authType;

  // Try to find model-specific envKey from modelProviders, disambiguating by
  // baseUrl so duplicate-id providers resolve to the selected one.
  //
  // 日本語
  // modelProviders からモデル固有の envKey を探す。同じ ID が複数ある場合は
  // baseUrl で選択中のプロバイダーを特定する。
  const modelConfig = findModelConfig(
    modelProviders,
    settings.providerProtocol,
    modelAuthType,
    modelId,
    baseUrl,
  );

  // If a Config is available, prefer the API key already resolved into the
  // generation config. The unified resolver folds CLI flags (e.g.
  // --openai-api-key), env vars, settings.security.auth.apiKey, and
  // modelProvider envKey lookups into this single value, so it is the same
  // key that refreshAuth will actually use at runtime. Validating against it
  // keeps pre-flight checks consistent with runtime behavior — without this,
  // CLI-provided credentials are silently ignored when no env var is set
  // (issue #3171).
  //
  // 日本語
  // Config があれば、生成設定で解決済みの API キーを優先する。
  // 共通の処理で、CLI のフラグ（--openai-api-key など）、
  // 環境変数、settings.security.auth.apiKey、
  // modelProvider の envKey から、一つの値を選ぶ。
  // この値が refreshAuth によって実行時に使われるキーになる。
  // 事前検査でもこの値を参照すれば、実行時と検査の挙動が一致する。
  // そうしないと、環境変数がないときに CLI で指定した認証情報が無視される。
  // issue #3171 を参照。
  const resolvedApiKey = config
    ?.getModelsConfig()
    .getGenerationConfig()?.apiKey;
  if (resolvedApiKey) {
    return {
      hasKey: true,
      checkedEnvKey: modelConfig?.envKey ?? DEFAULT_ENV_KEYS[authType],
      isExplicitEnvKey: !!modelConfig?.envKey,
    };
  }

  if (modelConfig?.envKey) {
    // Explicit envKey configured - only check this env var, no apiKey fallback
    //
    // 日本語
    // envKey を明示しているので、その環境変数だけを検査する。apiKey は代用しない。
    const hasKey = hasEnvValue(settings, modelConfig.envKey);
    return {
      hasKey,
      checkedEnvKey: modelConfig.envKey,
      isExplicitEnvKey: true,
    };
  }

  // Using default environment variable - apiKey fallback is allowed
  //
  // 日本語
  // 既定の環境変数を使う場合は、apiKey にフォールバックできる。
  const defaultEnvKey = DEFAULT_ENV_KEYS[authType];
  if (defaultEnvKey) {
    const hasKey = hasEnvValue(settings, defaultEnvKey);
    if (hasKey) {
      return { hasKey, checkedEnvKey: defaultEnvKey, isExplicitEnvKey: false };
    }
  }

  // Also check settings.security.auth.apiKey as fallback (only for default env key)
  //
  // 日本語
  // 既定の環境変数を使う場合に限り、settings.security.auth.apiKey も代替候補として確認する。
  if (settings.security?.auth?.apiKey) {
    return {
      hasKey: true,
      checkedEnvKey: defaultEnvKey || undefined,
      isExplicitEnvKey: false,
    };
  }

  return {
    hasKey: false,
    checkedEnvKey: defaultEnvKey,
    isExplicitEnvKey: false,
  };
}

/**
 * Whether the selected Vertex entry can take the Application Default
 * Credentials path at all. An entry that declares its own key variable never
 * does: falling back to ADC there would authenticate as a different principal,
 * silently, whenever that variable failed to be injected.
 *
 * 日本語
 * 選択された Vertex の設定が Application Default Credentials（ADC）を使えるかどうか。
 * 独自のキー変数を指定した設定では ADC を使わない。その変数が環境に設定されなかった際に ADC へ切り替わると、別の主体として認証されてしまうためである。
 */
function isVertexAdcEligible(settings: Settings, config?: Config): boolean {
  const { modelId, baseUrl } = resolveSelectedModel(settings, config);
  const modelConfig = findModelConfig(
    settings.modelProviders as ModelProvidersConfig | undefined,
    settings.providerProtocol,
    AuthType.USE_VERTEX_AI,
    modelId,
    baseUrl,
  );
  return !modelConfig?.envKey;
}

/** Reads the project through the shared predicate, settings.env included. （共通の判定を通じてプロジェクトの値を読み取る。settings.env も対象に含む。） */
function hasVertexProject(settings: Settings): boolean {
  const settingsEnv = settings.env as Record<string, unknown> | undefined;
  return hasVertexProjectConfigured((key) => {
    const fromProcess = process.env[key];
    if (fromProcess !== undefined) {
      return fromProcess;
    }
    const fromSettings = settingsEnv?.[key];
    return typeof fromSettings === 'string' ? fromSettings : undefined;
  });
}

/**
 * Generate API key error message based on auth check result.
 * Returns null if API key is present, otherwise returns the appropriate error message.
 *
 * 日本語
 * API キーの検査結果からエラーメッセージを組み立てる。
 * キーが利用できる場合は null、利用できない場合は結果に対応するエラーメッセージを返す。
 */
function getApiKeyError(
  authMethod: string,
  settings: Settings,
  config?: Config,
): string | null {
  const { hasKey, checkedEnvKey, isExplicitEnvKey } = hasApiKeyForAuth(
    authMethod,
    settings,
    config,
  );
  if (hasKey) {
    return null;
  }

  const envKeyHint = checkedEnvKey || DEFAULT_ENV_KEYS[authMethod];
  if (isExplicitEnvKey) {
    return t(
      '{{envKeyHint}} environment variable not found. Please set it in your .env file or environment variables.',
      { envKeyHint },
    );
  }
  return t(
    '{{envKeyHint}} environment variable not found (or set settings.security.auth.apiKey). Please set it in your .env file or environment variables.',
    { envKeyHint },
  );
}

/**
 * Validate that the required credentials and configuration exist for the given auth method.
 *
 * 日本語
 * 指定の認証方法に必要な認証情報と設定がそろっているか検証する。
 */
export function validateAuthMethod(
  authMethod: string,
  config?: Config,
): string | null {
  const settings = loadSettings(process.cwd(), false);
  loadEnvironment(settings.merged);

  if (authMethod === AuthType.QWEN_SUBSCRIPTION) {
    return null;
  }

  if (
    authMethod === AuthType.USE_OPENAI ||
    authMethod === AuthType.USE_OPENAI_RESPONSES
  ) {
    const { hasKey, checkedEnvKey, isExplicitEnvKey } = hasApiKeyForAuth(
      authMethod,
      settings.merged,
      config,
    );
    if (!hasKey) {
      const envKeyHint = checkedEnvKey
        ? `'${checkedEnvKey}'`
        : "'OPENAI_API_KEY'";
      if (isExplicitEnvKey) {
        // Explicit envKey configured - only suggest setting the env var
        //
        // 日本語
        // envKey を明示している場合は、その環境変数を設定するよう案内する。
        return t(
          'Missing API key for OpenAI-compatible auth. Set the {{envKeyHint}} environment variable.',
          { envKeyHint },
        );
      }
      // Default env key - can use either apiKey or env var
      //
      // 日本語
      // 既定の環境変数を使う場合は、apiKey と環境変数のどちらでも指定できる。
      return t(
        'Missing API key for OpenAI-compatible auth. Set settings.security.auth.apiKey, or set the {{envKeyHint}} environment variable.',
        { envKeyHint },
      );
    }
    return null;
  }

  if (authMethod === AuthType.QWEN_OAUTH) {
    // Qwen OAuth free tier was discontinued on 2026-04-15.
    // Block new OAuth setups; existing cached tokens still work until server rejects them.
    //
    // 日本語
    // Qwen OAuth の無料枠は 2026-04-15 に終了した。
    // 新たな OAuth の設定は受け付けない。キャッシュ済みのトークンはサーバーが拒否するまでは使える。
    return t(
      'Qwen OAuth free tier was discontinued on 2026-04-15. Run /auth to switch to Coding Plan, OpenRouter, Fireworks AI, or another provider.',
    );
  }

  if (authMethod === AuthType.USE_ANTHROPIC) {
    const apiKeyError = getApiKeyError(authMethod, settings.merged, config);
    if (apiKeyError) {
      return apiKeyError;
    }

    // Check baseUrl - can come from modelProviders or environment
    //
    // 日本語
    // modelProviders または環境変数から取得できる baseUrl を確認する。
    const modelProviders = settings.merged.modelProviders as
      | ModelProvidersConfig
      | undefined;
    // Resolve the selected model + baseUrl so duplicate-id providers validate
    // the Anthropic baseUrl of the selected provider, not the first id match.
    //
    // 日本語
    // 選択したモデルと baseUrl を一組として特定し、ID が重複する場合も、
    // 最初に見つかった項目ではなく、選択したプロバイダーの Anthropic 用 baseUrl を検査する。
    const { modelId, baseUrl } = resolveSelectedModel(settings.merged, config);
    const modelConfig = findModelConfig(
      modelProviders,
      settings.merged.providerProtocol,
      authMethod,
      modelId,
      baseUrl,
    );

    if (modelConfig && !modelConfig.baseUrl) {
      return t(
        'Anthropic provider missing required baseUrl in modelProviders[].baseUrl.',
      );
    }
    if (!modelConfig && !process.env['ANTHROPIC_BASE_URL']) {
      return t('ANTHROPIC_BASE_URL environment variable not found.');
    }

    return null;
  }

  if (authMethod === AuthType.USE_GEMINI) {
    const apiKeyError = getApiKeyError(authMethod, settings.merged, config);
    if (apiKeyError) {
      return apiKeyError;
    }
    return null;
  }

  if (authMethod === AuthType.USE_VERTEX_AI) {
    const adcEligible = isVertexAdcEligible(settings.merged, config);
    if (!adcEligible || !hasVertexProject(settings.merged)) {
      const apiKeyError = getApiKeyError(authMethod, settings.merged, config);
      if (apiKeyError) {
        return adcEligible ? apiKeyError + VERTEX_ADC_HINT : apiKeyError;
      }
    }

    process.env['GOOGLE_GENAI_USE_VERTEXAI'] = 'true';
    return null;
  }

  return t('Invalid auth method selected.');
}
