/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AuthType,
  MODEL_GENERATION_CONFIG_FIELDS,
  type ContentGeneratorConfig,
  type ContentGeneratorConfigSources,
  normalizeReasoningEffort,
  REASONING_EFFORT_TIERS,
  resolveModelConfig,
  resolveModelSelectionAuthType,
  tryResolveModelProtocol,
  resolveProviderProtocol,
  type ModelConfigSourcesInput,
  type ModelProvidersConfig,
  type ProviderModelConfig,
  type ProviderProtocolConfig,
  stripRuntimeSnapshotPrefix,
} from '@qwen-code/qwen-code-core';
import type { Settings } from '../config/settings.js';
import { getBuiltinDeepSeekReasoning } from '@qwen-code/qwen-code-core/core/deepseek-reasoning.js';
import { sanitizeProviderBaseUrl } from './acpModelUtils.js';

/**
 * Env var names that hold model selections for each auth type.
 * Mirrors the model-var mappings in core's AUTH_ENV_MAPPINGS.
 *
 * 日本語
 * 認証種別ごとにモデル選択を保持する環境変数名。
 * core の AUTH_ENV_MAPPINGS にあるモデル用変数の対応と同じ。
 */
const AUTH_ENV_MODEL_VARS: Record<AuthType, string[]> = {
  [AuthType.USE_OPENAI]: ['OPENAI_MODEL', 'QWEN_MODEL'],
  [AuthType.USE_OPENAI_RESPONSES]: ['OPENAI_MODEL', 'QWEN_MODEL'],
  [AuthType.USE_GEMINI]: ['GEMINI_MODEL'],
  [AuthType.USE_VERTEX_AI]: ['GOOGLE_MODEL'],
  [AuthType.USE_ANTHROPIC]: ['ANTHROPIC_MODEL'],
  [AuthType.QWEN_OAUTH]: [],
  [AuthType.QWEN_SUBSCRIPTION]: [],
};

/**
 * Collect every modelProviders entry whose provider id resolves (via
 * providerProtocol) to the given protocol, in declaration order. Mirrors
 * {@link ModelRegistry}: a built-in key resolves to itself, a custom id resolves
 * through providerProtocol, with each model's api selecting its OpenAI route.
 * Lets credential/metadata lookups find a custom
 * provider's models under their resolved protocol instead of only the protocol
 * key.
 *
 * 日本語
 * プロバイダー ID を providerProtocol で解決した結果が指定プロトコルに一致する modelProviders 項目を、
 * 宣言順にすべて集める。{@link ModelRegistry} と同じ処理で、組み込みキーはそのまま、
 * カスタム ID は providerProtocol で解決する。OpenAI の経路は各モデルの api が選ぶ。
 * 認証情報やメタデータを検索するとき、プロトコルのキーに直接ある項目だけでなく、
 * 同じプロトコルに解決されたカスタムプロバイダーのモデルも見つけられる。
 */
export function collectProviderModelsForProtocol(
  modelProviders: ModelProvidersConfig | undefined,
  providerProtocol: ProviderProtocolConfig | undefined,
  protocol: string,
): ProviderModelConfig[] {
  if (!modelProviders) {
    return [];
  }
  const out: ProviderModelConfig[] = [];
  for (const [providerId, models] of Object.entries(modelProviders)) {
    if (!Array.isArray(models)) {
      continue;
    }
    out.push(
      ...models.filter(
        // tryResolveModelProtocol: one entry with an invalid `wireApi` (a
        // hand-edited settings file surviving a hot reload) must not take
        // down every read that walks the providers map — skip that entry.
        // Startup validation still classifies it as a FatalConfigError.
        //
        // 日本語
        // tryResolveModelProtocol では、`wireApi` が不正な 1 項目をスキップする。
        // 手編集した設定が再読み込みで残っても、
        // プロバイダーのマップをたどる読み取り全体を失敗させない。
        // 起動時の検証では引き続き FatalConfigError として扱う。
        (model) =>
          tryResolveModelProtocol(providerId, model, providerProtocol) ===
          protocol,
      ),
    );
  }
  return out;
}

function findProviderIdForModel(
  modelProviders: ModelProvidersConfig | undefined,
  providerProtocol: ProviderProtocolConfig | undefined,
  protocol: string,
  modelProvider: ProviderModelConfig | undefined,
): string | undefined {
  if (!modelProviders || !modelProvider) {
    return undefined;
  }
  for (const [providerId, models] of Object.entries(modelProviders)) {
    if (!Array.isArray(models)) {
      continue;
    }
    if (
      models.includes(modelProvider) &&
      tryResolveModelProtocol(providerId, modelProvider, providerProtocol) ===
        protocol
    ) {
      return providerId;
    }
  }
  return undefined;
}

/**
 * Build user-visible warnings for modelProviders entries that carry models but
 * are dropped at registration: an unknown provider id with no providerProtocol
 * mapping, or a mapping to an unknown protocol. Without this the models silently
 * vanish from selection (the registry only logs at debug level).
 *
 * 日本語
 * モデルを含むが登録から除外される modelProviders 項目について、ユーザー向け警告を作る。
 * providerProtocol に対応がない未知のプロバイダー ID、または未知のプロトコルへの対応が対象。
 * この警告がなければ、レジストリはデバッグレベルでしかログを出さず、モデルが気づかないうちに選択肢から消える。
 */
function buildSkippedProviderWarnings(
  modelProviders: ModelProvidersConfig | undefined,
  providerProtocol: ProviderProtocolConfig | undefined,
): string[] {
  if (!modelProviders) {
    return [];
  }
  const warnings: string[] = [];
  const known = Object.values(AuthType)
    .filter((value) => value !== AuthType.USE_OPENAI_RESPONSES)
    .join(', ');
  for (const [providerId, models] of Object.entries(modelProviders)) {
    if (!Array.isArray(models) || models.length === 0) {
      continue;
    }
    const protocol = resolveProviderProtocol(providerId, providerProtocol);
    if (
      protocol === AuthType.QWEN_OAUTH &&
      providerId !== AuthType.QWEN_OAUTH
    ) {
      warnings.push(
        `Warning: modelProviders provider "${providerId}" maps to "qwen-oauth" via providerProtocol, but qwen-oauth uses hard-coded models only; its ${models.length} model(s) are ignored.`,
      );
      continue;
    }
    if (protocol !== undefined) {
      continue;
    }
    const mapped =
      providerProtocol && Object.hasOwn(providerProtocol, providerId)
        ? providerProtocol[providerId]
        : undefined;
    warnings.push(
      mapped !== undefined
        ? `Warning: providerProtocol["${providerId}"] = "${mapped}" is not a known protocol (expected one of: ${known}); its ${models.length} model(s) are ignored.`
        : `Warning: modelProviders provider "${providerId}" is not a built-in protocol (${known}) and has no providerProtocol mapping; its ${models.length} model(s) are ignored. Add providerProtocol["${providerId}"] (e.g. "openai") to enable them.`,
    );
  }
  return warnings;
}

function getIgnoredTopLevelGenerationConfigFields(
  settingsGenerationConfig: Partial<ContentGeneratorConfig> | undefined,
  modelProvider: ProviderModelConfig | undefined,
): string[] {
  if (!settingsGenerationConfig || !modelProvider) {
    return [];
  }

  const providerGenerationConfig = modelProvider.generationConfig ?? {};
  return MODEL_GENERATION_CONFIG_FIELDS.filter(
    (field) =>
      Object.hasOwn(settingsGenerationConfig, field) &&
      !Object.hasOwn(providerGenerationConfig, field),
  );
}

function buildIgnoredTopLevelGenerationConfigWarning(
  providerId: string,
  modelProvider: ProviderModelConfig,
  ignoredFields: string[],
): string | undefined {
  if (ignoredFields.length === 0) {
    return undefined;
  }

  const fieldList = ignoredFields
    .map((field) => `model.generationConfig.${field}`)
    .join(', ');
  const isSingular = ignoredFields.length === 1;
  const verb = isSingular ? 'is' : 'are';
  const fieldReference = isSingular ? 'this field' : 'these fields';
  const pronoun = isSingular ? 'it' : 'them';

  return `Warning: ${fieldList} ${verb} ignored for provider model "${modelProvider.id}" from modelProviders.${providerId}. Move ${fieldReference} to modelProviders.${providerId}[].generationConfig for that model if you want ${pronoun} to apply.`;
}

export interface CliGenerationConfigInputs {
  argv: {
    model?: string | undefined;
    openaiApiKey?: string | undefined;
    openaiBaseUrl?: string | undefined;
    openaiLogging?: boolean | undefined;
    openaiLoggingDir?: string | undefined;
  };
  settings: Settings;
  selectedAuthType: AuthType | undefined;
  deferReasoningEffort?: boolean;
  /**
   * Injectable env for testability. Defaults to process.env at callsites.
   *
   * 日本語
   * テスト用に差し替えられる環境変数。呼び出し側の既定値は process.env。
   */
  env?: Record<string, string | undefined>;
}

export interface ResolvedCliGenerationConfig {
  /** Effective protocol after applying the selected model's API. （選択したモデルの API を適用した後の実効プロトコル。） */
  authType: AuthType | undefined;
  /** The resolved model id (may be empty string if not resolvable at CLI layer) （解決したモデル ID。CLI 層で解決できない場合は空文字列になることがある。） */
  model: string;
  /** API key for OpenAI-compatible auth （OpenAI 互換認証用の API キー。） */
  apiKey: string;
  /** Base URL for OpenAI-compatible auth （OpenAI 互換認証用のベース URL。） */
  baseUrl: string;
  /** The full generation config to pass to core Config （core の Config に渡す生成設定全体。） */
  generationConfig: Partial<ContentGeneratorConfig>;
  /** Exact selected modelProviders baseUrl; null selects an implicit route. （選択した modelProviders の正確な baseUrl。null は暗黙の経路を選ぶ。） */
  registryBaseUrl?: string | null;
  /** Source attribution for each resolved field （解決した各フィールドの取得元。） */
  sources: ContentGeneratorConfigSources;
  /** Warnings generated during resolution （解決中に発生した警告。） */
  warnings: string[];
}

export function getAuthTypeFromEnv(
  env: Record<string, string | undefined> = process.env,
): AuthType | undefined {
  if (env['QWEN_OAUTH']) {
    return AuthType.QWEN_OAUTH;
  }

  const wantsResponses =
    env['OPENAI_WIRE_API']?.trim().toLowerCase() === 'responses';
  if (
    env['OPENAI_API_KEY'] &&
    (env['OPENAI_MODEL'] || env['QWEN_MODEL']) &&
    (env['OPENAI_BASE_URL'] || wantsResponses)
  ) {
    return wantsResponses ? AuthType.USE_OPENAI_RESPONSES : AuthType.USE_OPENAI;
  }

  if (env['GEMINI_API_KEY'] && env['GEMINI_MODEL']) {
    return AuthType.USE_GEMINI;
  }

  if (env['GOOGLE_API_KEY'] && env['GOOGLE_MODEL']) {
    return AuthType.USE_VERTEX_AI;
  }

  if (env['GOOGLE_CLOUD_PROJECT'] && env['GOOGLE_MODEL']) {
    return AuthType.USE_VERTEX_AI;
  }

  if (
    env['ANTHROPIC_API_KEY'] &&
    env['ANTHROPIC_MODEL'] &&
    env['ANTHROPIC_BASE_URL']
  ) {
    return AuthType.USE_ANTHROPIC;
  }

  return undefined;
}

/**
 * Unified resolver for CLI generation config.
 *
 * Model precedence (all auth types):
 * - argv.model > settings.model.name > auth-specific env model vars
 *
 * Env var mapping by auth type (mirrors core's AUTH_ENV_MAPPINGS):
 * - USE_OPENAI / USE_OPENAI_RESPONSES: OPENAI_MODEL, QWEN_MODEL
 * - USE_GEMINI: GEMINI_MODEL
 * - USE_VERTEX_AI: GOOGLE_MODEL
 * - USE_ANTHROPIC: ANTHROPIC_MODEL
 *
 * When model is resolved from argv or settings, all model env vars are stripped
 * from the env passed to core's resolveModelConfig to prevent incorrect overrides.
 * When model is resolved from an auth-specific env var, only that env var is
 * kept in the filtered env so core can access the provider metadata.
 *
 * 日本語
 * CLI の生成設定をまとめて解決する。
 * すべての認証種別で共通するモデルの優先順位
 * - argv.model > settings.model.name > 認証種別ごとのモデル用環境変数
 * 認証種別と環境変数の対応は core の AUTH_ENV_MAPPINGS と同じ。
 * モデルを argv または設定から解決した場合は、誤って上書きしないよう、core の resolveModelConfig に
 * 渡す環境からモデル用環境変数をすべて除く。認証種別に対応する環境変数から解決した場合は、
 * core がプロバイダーのメタデータにアクセスできるよう、その変数だけを残す。
 */
export function resolveCliGenerationConfig(
  inputs: CliGenerationConfigInputs,
): ResolvedCliGenerationConfig {
  const { argv, settings, selectedAuthType } = inputs;
  const env = inputs.env ?? (process.env as Record<string, string | undefined>);

  // Resolve the target model based on strict precedence:
  // argv.model > settings.model.name > auth-specific env model vars
  // Env vars are ONLY considered when neither argv.model nor settings.model.name is set.
  //
  // 日本語
  // 次の優先順位を厳密に適用して対象モデルを解決する。
  // argv.model > settings.model.name > 認証種別ごとのモデル用環境変数
  // argv.model と settings.model.name がどちらも未設定の場合に限り、環境変数を参照する。
  let resolvedModel: string | undefined;
  let sourceEnvVar: string | undefined;
  // Whether the model came from settings.model.name (vs argv/env). The persisted
  // settings.model.baseUrl disambiguator only applies to this case.
  //
  // 日本語
  // モデルの取得元が argv や環境変数ではなく settings.model.name かを記録する。
  // 絞り込み用に保存された settings.model.baseUrl を使うのはこの場合だけ。
  let resolvedFromSettings = false;
  if (argv.model) {
    resolvedModel = argv.model;
  } else if (settings.model?.name) {
    // Self-heal configs already corrupted by older builds.
    //
    // 日本語
    // 以前のビルドですでに壊れた設定を自動修復する。
    resolvedModel = stripRuntimeSnapshotPrefix(settings.model.name);
    resolvedFromSettings = true;
  } else if (selectedAuthType && AUTH_ENV_MODEL_VARS[selectedAuthType]) {
    // Only check env vars for the current auth type
    //
    // 日本語
    // 現在の認証種別に対応する環境変数だけを確認する。
    for (const envVar of AUTH_ENV_MODEL_VARS[selectedAuthType]) {
      if (env[envVar]) {
        resolvedModel = env[envVar];
        sourceEnvVar = envVar;
        break;
      }
    }
  }

  // Only derive the wire when a model selection exists to derive it from:
  // the resolver's no-model branch would let an unrelated `wireApi: 'responses'`
  // entry anywhere in the map flip an `openai` selection to openai-responses,
  // which has no DEFAULT_MODELS entry — the session would then start on a
  // wire and a fallback model id no config file contains.
  //
  // 日本語
  // モデルが選択されている場合に限り、その選択に基づいて通信方式を決める。
  // モデル未指定の分岐では、マップのどこかにある無関係な `wireApi: 'responses'` が
  // 選択中の `openai` を openai-responses に切り替える可能性がある。
  // これには DEFAULT_MODELS で対応する項目がなく、セッションがどの設定ファイルにもない
  // 通信方式と代替モデル ID の組み合わせで起動してしまう。
  const authType =
    selectedAuthType && resolvedModel !== undefined
      ? resolveModelSelectionAuthType(
          selectedAuthType,
          resolvedModel,
          settings.modelProviders,
          settings.providerProtocol,
          resolvedFromSettings ? settings.model?.baseUrl : undefined,
        )
      : selectedAuthType;

  // Find a matching provider for the resolved model (for metadata: generationConfig, envKey, etc.)
  // When resolvedModel is from settings and matches a provider, modelProvider.id == settings.model.name,
  // so the resolver correctly uses the settings-selected model (no override occurs).
  // The old candidate-loop code that fell through to OPENAI_MODEL is gone.
  //
  // 日本語
  // 解決したモデルに一致するプロバイダーを探す。generationConfig や envKey などのメタデータに使う。
  // resolvedModel が設定由来でプロバイダーに一致する場合は、modelProvider.id == settings.model.name となる。
  // そのため、設定で選択されたモデルが上書きされずに使われる。
  // 以前のように候補を順にたどって OPENAI_MODEL まで進む処理はなくなった。
  let modelProvider: ProviderModelConfig | undefined;
  let disambiguationWarning: string | undefined;
  if (resolvedModel && authType && settings.modelProviders) {
    // Merge across all provider ids that route to this protocol (built-in key
    // or custom id via providerProtocol), so a custom provider's envKey/metadata
    // is honored, not just entries stored under the protocol key itself.
    //
    // 日本語
    // このプロトコルに対応するすべてのプロバイダー ID の項目を統合する。
    // 組み込みキーと providerProtocol で解決するカスタム ID を含めることで、プロトコルのキーに
    // 直接保存された項目だけでなく、カスタムプロバイダーの envKey やメタデータも使える。
    const providers = collectProviderModelsForProtocol(
      settings.modelProviders,
      settings.providerProtocol,
      authType,
    );
    if (providers.length > 0) {
      // When multiple providers share the same id, disambiguate by the
      // persisted settings.model.baseUrl (written by the model picker). This
      // only applies when the model itself came from settings.model.name.
      // Fall back to the first id match if the paired provider was edited or
      // removed (and for the legacy id-only case where no baseUrl was saved),
      // mirroring auth.ts:findModelConfig.
      //
      // Note: `settings` is already merged across user/workspace/system scopes.
      // Every writer of model.name (the picker, /model, ACP, provider install)
      // also writes model.baseUrl in the SAME scope — a real URL, or an empty
      // string tombstone when there is none. The tombstone matters because an
      // omitted key cannot override a stale model.baseUrl in a lower-priority
      // scope on merge, but '' (a present value) can. Empty string is treated
      // as "no disambiguator" here. The only remaining desync is a hand-edited
      // config that sets model.name in a higher scope with no baseUrl key at
      // all; the id-only fallback bounds the blast radius to a same-id provider.
      //
      // 日本語
      // 同じ ID を持つプロバイダーが複数あれば、モデル選択 UI が保存した
      // settings.model.baseUrl で区別する。
      // モデル自体が settings.model.name から得られた場合に限り適用する。
      // 組み合わせていたプロバイダーが編集または削除された場合は、ID が最初に一致した項目を使う。
      // baseUrl を保存していない、従来の ID のみの指定でも同じ。
      // auth.ts の findModelConfig に合わせる。
      //
      // `settings` はユーザー、ワークスペース、システムの各スコープをすでにマージしている。
      // model.name を書き込む箇所（モデル選択 UI、/model、ACP、プロバイダーのインストール）はすべて、
      // 同じスコープで model.baseUrl にも書く。URL があればその値を、なければ空文字列を
      // クリアの印として保存する。キーを省略すると、マージ時に優先度の低いスコープの古い
      // model.baseUrl を上書きできないが、値が明示された '' なら上書きできる。
      // ここでは空文字列を絞り込み指定なしとして扱う。
      // 残る不整合は、手で編集した設定で上位スコープに model.name を指定しながら
      // baseUrl キーを省略した場合だけ。
      // ID だけの代替検索により、影響は同じ ID のプロバイダーに限られる。
      const persistedBaseUrl = settings.model?.baseUrl;
      if (resolvedFromSettings && persistedBaseUrl) {
        const exactMatch = providers.find(
          (p) => p.id === resolvedModel && p.baseUrl === persistedBaseUrl,
        );
        modelProvider =
          exactMatch ?? providers.find((p) => p.id === resolvedModel);
        // Surface the silent fallback: the paired provider was removed or its
        // baseUrl changed, so traffic now routes to a different same-id provider.
        //
        // 日本語
        // 組み合わせていたプロバイダーが削除されたか baseUrl が変わり、暗黙の切り替えが発生したことを通知する。
        // リクエストは現在、同じ ID の別のプロバイダーに送られる。
        if (!exactMatch && modelProvider) {
          const fallbackBaseUrl =
            modelProvider.baseUrl === undefined
              ? '(default baseUrl)'
              : sanitizeProviderBaseUrl(modelProvider.baseUrl);
          disambiguationWarning =
            `Persisted model.baseUrl '${sanitizeProviderBaseUrl(persistedBaseUrl)}' no longer matches any provider ` +
            `for model '${resolvedModel}' (authType '${authType}'); using the first id match ` +
            `('${fallbackBaseUrl}'). Re-select the model to update it.`;
        }
      } else {
        modelProvider = providers.find((p) => p.id === resolvedModel);
      }
    }
  }

  // Filter env to prevent auth-specific model env vars from overriding higher-priority sources.
  // sourceEnvVar is only set when the model was actually resolved from an env var (lines 119-128),
  // so this is source-based filtering, not value-based. If model came from argv or settings,
  // sourceEnvVar is undefined and ALL model env vars are stripped.
  // Build a list of ALL model env vars across all auth types.
  //
  // 日本語
  // 認証種別ごとのモデル用環境変数が優先度の高い取得元を上書きしないよう、環境を絞り込む。
  // sourceEnvVar はモデルを実際に環境変数から解決した場合だけ設定される（119～128 行）。
  // そのため、値ではなく取得元に基づくフィルターになる。モデルが argv または設定由来なら、
  // sourceEnvVar は undefined で、モデル用環境変数はすべて除かれる。
  // 全認証種別のモデル用環境変数を一覧にする。
  const allModelEnvVars = Object.values(AUTH_ENV_MODEL_VARS).flat();
  const filteredEnv = { ...env };
  if (sourceEnvVar) {
    // Keep only the env var that was actually used
    //
    // 日本語
    // 実際に使った環境変数だけ残す。
    for (const envVar of allModelEnvVars) {
      if (envVar !== sourceEnvVar) {
        delete filteredEnv[envVar];
      }
    }
  } else {
    // Model was not resolved from env - strip ALL model env vars
    //
    // 日本語
    // モデルを環境変数から解決したわけではないため、すべてのモデル用環境変数を除く。
    for (const envVar of allModelEnvVars) {
      delete filteredEnv[envVar];
    }
  }

  const configSources: ModelConfigSourcesInput = {
    authType,
    cli: {
      model: argv.model,
      apiKey: argv.openaiApiKey,
      baseUrl: argv.openaiBaseUrl,
    },
    settings: {
      model: settings.model?.name
        ? stripRuntimeSnapshotPrefix(settings.model.name)
        : undefined,
      apiKey: settings.security?.auth?.apiKey,
      baseUrl: settings.security?.auth?.baseUrl,
      generationConfig: settings.model?.generationConfig as
        | Partial<ContentGeneratorConfig>
        | undefined,
    },
    modelProvider,
    env: filteredEnv,
  };

  const resolved = resolveModelConfig(configSources);

  // Provider-backed models are synced again during Config.refreshAuth(), which
  // reapplies provider defaults after the initial resolver fallback.
  //
  // 日本語
  // プロバイダーが提供するモデルは Config.refreshAuth() で再同期し、
  // 初回の解決で代替値を使った後に、プロバイダーの既定値を再適用する。
  const ignoredGenerationConfigWarning =
    authType && modelProvider
      ? buildIgnoredTopLevelGenerationConfigWarning(
          findProviderIdForModel(
            settings.modelProviders,
            settings.providerProtocol,
            authType,
            modelProvider,
          ) ?? authType,
          modelProvider,
          getIgnoredTopLevelGenerationConfigFields(
            settings.model?.generationConfig as
              | Partial<ContentGeneratorConfig>
              | undefined,
            modelProvider,
          ),
        )
      : undefined;

  // Resolve OpenAI logging config (CLI-specific, not part of core resolver)
  //
  // 日本語
  // OpenAI のログ設定を解決する。CLI 固有で、core の解決処理には含まれない。
  const enableOpenAILogging =
    (typeof argv.openaiLogging === 'undefined'
      ? settings.model?.enableOpenAILogging
      : argv.openaiLogging) ?? false;

  const openAILoggingDir =
    argv.openaiLoggingDir || settings.model?.openAILoggingDir;

  // Build the full generation config
  // Note: we merge the resolved config with logging settings
  //
  // 日本語
  // 生成設定全体を組み立てる。
  // 解決した設定にログ設定をマージする。
  const generationConfig: Partial<ContentGeneratorConfig> = {
    ...resolved.config,
    enableOpenAILogging,
    openAILoggingDir,
  };

  // Local CLI resolves the global fallback after it knows the selected route.
  //
  // 日本語
  // ローカル CLI は選択した経路が分かってから、全体の代替値を解決する。
  const rawReasoningEffort = settings.model?.reasoningEffort;
  const reasoningDisabled = rawReasoningEffort === 'none';
  const reasoningEffort = reasoningDisabled
    ? undefined
    : normalizeReasoningEffort(rawReasoningEffort);
  // A configured-but-unrecognized value (e.g. a "hihg" typo in settings.json)
  // normalizes to undefined and is silently skipped below. Surface it as a
  // warning so the user isn't left wondering why /effort had no effect.
  //
  // 日本語
  // 設定された値が認識できない場合（settings.json で "hihg" と誤入力した場合など）、
  // undefined に正規化され、下の処理では通知なしにスキップされる。
  // /effort が効かなかった理由をユーザーが把握できるよう、警告にする。
  const invalidReasoningEffortWarning =
    rawReasoningEffort && !reasoningDisabled && !reasoningEffort
      ? `Ignoring invalid model.reasoningEffort "${rawReasoningEffort}"; expected one of: none, ${REASONING_EFFORT_TIERS.join(', ')}.`
      : undefined;
  if (
    !inputs.deferReasoningEffort &&
    reasoningDisabled &&
    generationConfig.thinkingMandatory !== true
  ) {
    generationConfig.reasoning = false;
    if (getBuiltinDeepSeekReasoning({ ...generationConfig, authType })) {
      resolved.sources['reasoning'] = {
        kind: 'settings',
        settingsPath: 'model.reasoningEffort',
      };
    }
  } else if (
    !inputs.deferReasoningEffort &&
    reasoningEffort &&
    generationConfig.reasoning !== false
  ) {
    generationConfig.reasoning = {
      ...(generationConfig.reasoning ?? {}),
      effort: reasoningEffort,
    };
  }

  return {
    authType,
    model: resolved.config.model || '',
    apiKey: resolved.config.apiKey || '',
    baseUrl: resolved.config.baseUrl || '',
    generationConfig,
    ...(modelProvider
      ? { registryBaseUrl: modelProvider.baseUrl ?? null }
      : {}),
    sources: resolved.sources,
    warnings: [
      ...resolved.warnings,
      ...(invalidReasoningEffortWarning ? [invalidReasoningEffortWarning] : []),
      ...(disambiguationWarning ? [disambiguationWarning] : []),
      ...(ignoredGenerationConfigWarning
        ? [ignoredGenerationConfigWarning]
        : []),
      ...buildSkippedProviderWarnings(
        settings.modelProviders,
        settings.providerProtocol,
      ),
    ],
  };
}
