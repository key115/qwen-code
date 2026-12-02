/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../core/contentGenerator.js';
import { defaultModalities } from '../core/modalityDefaults.js';
import { tokenLimit } from '../core/tokenLimits.js';
import { DEFAULT_OPENAI_BASE_URL } from '../core/openaiContentGenerator/constants.js';
import { QWEN_SUBSCRIPTION_BASE_URL } from '../qwen/oauth-config.js';
import {
  readCachedSubscriptionCatalog,
  type SubscriptionModelMetadata,
} from '../qwen/subscription-models.js';
import {
  type ModelConfig,
  type ModelProvidersConfig,
  type ProviderProtocolConfig,
  type ResolvedModelConfig,
  type AvailableModel,
} from './types.js';
import { DEFAULT_QWEN_MODEL } from '../config/models.js';
import { QWEN_OAUTH_MODELS } from './constants.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('MODEL_REGISTRY');

export { QWEN_OAUTH_MODELS } from './constants.js';

/**
 * Validates if a string key is a valid AuthType enum value.
 *
 * 日本語
 * 文字列のキーが AuthType 列挙型の有効な値か検証します。
 * @param key - The key to validate
 *
 * 検証対象のキー
 * @returns The validated AuthType or undefined if invalid
 *
 * 検証済みの AuthType。無効な場合は undefined
 */
function validateAuthTypeKey(key: string): AuthType | undefined {
  // Check if the key is a valid AuthType enum value
  //
  // 日本語
  // キーが AuthType 列挙型の有効な値か確認します。
  if (Object.values(AuthType).includes(key as AuthType)) {
    return key as AuthType;
  }

  // Invalid key
  //
  // 日本語
  // 無効なキー
  return undefined;
}

/**
 * Resolve the SDK protocol (an {@link AuthType}) that should route a
 * `modelProviders` provider id.
 *
 * Precedence:
 *  1. An explicit {@link ProviderProtocolConfig} entry for the provider id.
 *  2. The provider id itself when it is already a built-in protocol
 *     (e.g. `openai`, `gemini`) — preserves the pre-existing behavior.
 *
 * Returns `undefined` for an unknown provider id with no mapping, or an explicit
 * mapping whose value is not a known protocol, so the caller skips it (keeping
 * the typo guard for hand-edited settings). Pure: callers decide how loudly to
 * report a skip. Released Responses provider declarations remain readable.
 *
 * 日本語
 * `modelProviders` のプロバイダー ID を、リクエストの転送に使う SDK プロトコル（{@link AuthType}）に解決します。
 * プロバイダー ID に対する明示的な {@link ProviderProtocolConfig} の項目を優先します。ID 自体が `openai` や `gemini` などの組み込みプロトコルなら、従来どおりその値を使います。
 * マッピングのない未知の ID や、既知のプロトコルを指さない明示マッピングでは `undefined` を返し、呼び出し元が飛ばします。手編集した設定での入力間違いを防ぐためです。副作用のない関数で、除外の報告方法は呼び出し元が決めます。公開済みの Responses プロバイダー宣言は引き続き読み取れます。
 */
export function resolveProviderProtocol(
  providerId: string,
  providerProtocol?: ProviderProtocolConfig,
): AuthType | undefined {
  const explicit =
    providerProtocol && Object.hasOwn(providerProtocol, providerId)
      ? providerProtocol[providerId]
      : undefined;
  if (explicit !== undefined) {
    return validateAuthTypeKey(explicit);
  }
  return validateAuthTypeKey(providerId);
}

export function resolveModelProtocol(
  providerId: string,
  model: Pick<ModelConfig, 'wireApi'>,
  providerProtocol?: ProviderProtocolConfig,
): AuthType | undefined {
  const protocol = resolveProviderProtocol(providerId, providerProtocol);
  if (!protocol || model.wireApi === undefined) return protocol;
  if (model.wireApi !== 'chat-completions' && model.wireApi !== 'responses') {
    throw new Error(
      `Invalid wireApi "${model.wireApi}" for provider "${providerId}". Expected "chat-completions" or "responses".`,
    );
  }
  if (
    protocol !== AuthType.USE_OPENAI &&
    protocol !== AuthType.USE_OPENAI_RESPONSES
  ) {
    throw new Error(
      `Provider "${providerId}" uses protocol "${protocol}"; wireApi is only supported for OpenAI-compatible models.`,
    );
  }
  return model.wireApi === 'responses'
    ? AuthType.USE_OPENAI_RESPONSES
    : AuthType.USE_OPENAI;
}

/**
 * {@link resolveModelProtocol} for read paths: returns `undefined` instead of
 * throwing for invalid provider protocols or `wireApi` values, so one entry
 * cannot take down a whole listing or an unrelated install. Write and startup paths
 * keep using the throwing resolver — an invalid value stays a config error
 * there.
 *
 * 日本語
 * 読み取り経路用の {@link resolveModelProtocol} です。プロバイダーのプロトコルや `wireApi` が不正な場合、例外を出さず `undefined` を返します。無効な1件で一覧全体や関係のないインストールが失敗しないようにします。書き込みと起動の経路は従来どおり例外を送出する解決処理を使い、無効な値を設定エラーとします。
 */
export function tryResolveModelProtocol(
  providerId: string,
  model: Pick<ModelConfig, 'wireApi'>,
  providerProtocol?: ProviderProtocolConfig,
): AuthType | undefined {
  try {
    return resolveModelProtocol(providerId, model, providerProtocol);
  } catch {
    return undefined;
  }
}

export function validateModelProvidersConfig(
  modelProviders?: ModelProvidersConfig,
  providerProtocol?: ProviderProtocolConfig,
): void {
  for (const providerId of new Set([
    ...Object.keys(modelProviders ?? {}),
    ...Object.keys(providerProtocol ?? {}),
  ])) {
    resolveProviderProtocol(providerId, providerProtocol);
    const models = modelProviders?.[providerId];
    if (!Array.isArray(models)) continue;
    for (const model of models) {
      resolveModelProtocol(providerId, model, providerProtocol);
    }
  }
}

/** Resolve the startup wire, including checks before persisting a selection. （起動時の通信形式を解決し、選択内容を保存する前の検証も行います。） */
export function resolveModelSelectionAuthType(
  authType: AuthType,
  modelId: string | undefined,
  modelProviders?: ModelProvidersConfig,
  providerProtocol?: ProviderProtocolConfig,
  baseUrl?: string | null,
): AuthType {
  if (
    !modelId ||
    (authType !== AuthType.USE_OPENAI &&
      authType !== AuthType.USE_OPENAI_RESPONSES)
  ) {
    return authType;
  }
  const candidates: Array<{ model: ModelConfig; authType: AuthType }> = [];
  for (const [providerId, models] of Object.entries(modelProviders ?? {})) {
    if (!Array.isArray(models)) continue;
    for (const model of models) {
      const protocol = resolveModelProtocol(
        providerId,
        model,
        providerProtocol,
      );
      if (
        model.id === modelId &&
        (protocol === authType ||
          ((model.wireApi !== undefined ||
            resolveProviderProtocol(providerId, providerProtocol) ===
              AuthType.USE_OPENAI_RESPONSES) &&
            (protocol === AuthType.USE_OPENAI ||
              protocol === AuthType.USE_OPENAI_RESPONSES)))
      ) {
        candidates.push({ model, authType: protocol });
      }
    }
  }
  const preferred = (entries: typeof candidates) =>
    entries.find((entry) => entry.authType === authType) ?? entries[0];
  const exact =
    baseUrl === undefined
      ? undefined
      : preferred(
          candidates.filter(
            (entry) => (entry.model.baseUrl || null) === (baseUrl || null),
          ),
        );
  return (exact ?? preferred(candidates))?.authType ?? authType;
}

function shouldUseCanonicalModalities(modelId: string): boolean {
  return /^minimax-m3/i.test(modelId.trim().toLowerCase());
}

/**
 * Build a composite registry key from model id and optional baseUrl.
 * Two models with the same id but different baseUrls are distinct entries.
 * When baseUrl is omitted/empty the key is just the id (backward compatible).
 *
 * 日本語
 * モデル ID と任意の baseUrl から、レジストリ用の複合キーを作ります。ID が同じでも baseUrl が異なるモデルは別の項目です。baseUrl を省略した場合か空の場合は、後方互換性のため ID だけをキーにします。
 */
export function modelRegistryKey(id: string, baseUrl?: string): string {
  return baseUrl ? `${id}\0${baseUrl}` : id;
}

/**
 * Central registry for managing model configurations.
 * Models are organized by authType.
 *
 * 日本語
 * モデル設定を管理する中心のレジストリです。モデルを authType ごとに整理します。
 */
export class ModelRegistry {
  private modelsByAuthType: Map<AuthType, Map<string, ResolvedModelConfig>>;

  /** providerId -> SDK protocol mapping; persists across reloads. （providerId と SDK プロトコルの対応表です。再読み込みをまたいで保持します。） */
  private providerProtocolConfig: ProviderProtocolConfig;

  /** Raw providers config this registry was last built from. （このレジストリを最後に組み立てたときの、加工前のプロバイダー設定です。） */
  private modelProvidersConfig?: ModelProvidersConfig;

  private getDefaultBaseUrl(authType: AuthType): string {
    switch (authType) {
      case AuthType.QWEN_OAUTH:
        return 'DYNAMIC_QWEN_OAUTH_BASE_URL';
      case AuthType.USE_OPENAI:
        return DEFAULT_OPENAI_BASE_URL;
      default:
        return '';
    }
  }

  constructor(
    modelProvidersConfig?: ModelProvidersConfig,
    providerProtocolConfig?: ProviderProtocolConfig,
  ) {
    validateModelProvidersConfig(modelProvidersConfig, providerProtocolConfig);
    this.modelsByAuthType = new Map();
    this.providerProtocolConfig = providerProtocolConfig ?? {};
    this.modelProvidersConfig = modelProvidersConfig;

    // Always register qwen-oauth models (hard-coded, cannot be overridden)
    //
    // 日本語
    // qwen-oauth のモデルは常に登録します。固定のため上書きできません。
    this.registerAuthTypeModels(AuthType.QWEN_OAUTH, QWEN_OAUTH_MODELS);
    const { models, modelMetadata } = readCachedSubscriptionCatalog();
    this.setSubscriptionModels(models, modelMetadata);

    // Register user-configured models for other providers
    //
    // 日本語
    // 別のプロバイダーではユーザー設定のモデルを登録します。
    this.registerProvidersConfig(modelProvidersConfig);
  }

  /**
   * Register every user-configured provider under its resolved SDK protocol.
   * A provider id maps to a protocol via {@link resolveProviderProtocol}
   * (explicit `providerProtocol` entry, or the id itself when it is a built-in
   * protocol). Unmapped unknown ids are skipped with a warning.
   *
   * 日本語
   * ユーザー設定の各プロバイダーを、解決した SDK プロトコルに登録します。プロバイダー ID は {@link resolveProviderProtocol} で解決し、明示的な `providerProtocol` の項目を使うか、組み込みプロトコルなら ID 自体を使います。マッピングのない未知の ID は警告を出して飛ばします。
   */
  private registerProvidersConfig(
    modelProvidersConfig?: ModelProvidersConfig,
  ): void {
    if (!modelProvidersConfig) return;

    for (const [providerId, models] of Object.entries(modelProvidersConfig)) {
      const protocol = resolveProviderProtocol(
        providerId,
        this.providerProtocolConfig,
      );

      if (!protocol) {
        const knownProtocols = Object.values(AuthType)
          .filter((value) => value !== AuthType.USE_OPENAI_RESPONSES)
          .join(', ');
        const mapped = Object.hasOwn(this.providerProtocolConfig, providerId)
          ? this.providerProtocolConfig[providerId]
          : undefined;
        const message =
          mapped !== undefined
            ? `Provider "${providerId}" maps to "${mapped}" via providerProtocol, ` +
              `which is not a known protocol (${knownProtocols}); skipping.`
            : `Provider "${providerId}" in modelProviders is not a built-in protocol ` +
              `(${knownProtocols}) and has no providerProtocol mapping; skipping. ` +
              `Add providerProtocol["${providerId}"] to route it to an SDK protocol.`;
        debugLogger.warn(message);
        continue;
      }

      // qwen-oauth uses hard-coded models and cannot be overridden
      //
      // 日本語
      // qwen-oauth は固定のモデルを使用し、上書きできません。
      if (
        protocol === AuthType.QWEN_OAUTH ||
        protocol === AuthType.QWEN_SUBSCRIPTION
      ) {
        if (Array.isArray(models)) {
          for (const model of models) {
            resolveModelProtocol(
              providerId,
              model,
              this.providerProtocolConfig,
            );
          }
        }
        continue;
      }

      this.registerAuthTypeModels(protocol, models, providerId);
    }
  }

  /**
   * Register models for an authType.
   * Uniqueness is determined by the composite key (id + baseUrl).
   * Two models with the same id but different baseUrls are treated as distinct.
   * If multiple models share both id and baseUrl, the first one takes precedence.
   *
   * 日本語
   * authType にモデルを登録します。複合キー（ID と baseUrl）で一意性を決めます。同じ ID でも baseUrl が異なれば別のモデルです。両方が同じモデルが複数あれば、最初のものを優先します。
   */
  private registerAuthTypeModels(
    authType: AuthType,
    models: ModelConfig[],
    providerId?: string,
  ): void {
    // Defensive: runtime data from settings.json can violate the static type —
    // e.g. a hand-edited file, or one still in the reverted #5089 V5 shape
    // ({ protocol, models }) that the CLI v5->v4 migration has not yet
    // rewritten. Skip such entries with a clear warning instead of throwing an
    // opaque "models is not iterable" from the loop below.
    //
    // 日本語
    // settings.json の実データは静的な型に合わないことがあるので対応します。
    // 手編集したファイルや、#5089 で取り消された V5 形式（{ protocol, models }）のままで
    // CLI の v5→v4 移行処理がまだ書き換えていないファイルがその例です。
    // その項目は理由の分かる警告を出して飛ばし、下のループから
    // "models is not iterable" のような分かりにくい例外を出さないようにします。
    if (!Array.isArray(models)) {
      debugLogger.warn(
        `modelProviders for provider "${providerId ?? authType}" is not an array; ` +
          `skipping. Expected ModelConfig[]; legacy { protocol, models } entries ` +
          `are normally rewritten by the v5->v4 settings migration.`,
      );
      return;
    }

    // Merge into any existing map for this protocol: multiple provider ids can
    // resolve to the same protocol (e.g. `openai` and a custom `idealab` both
    // routing to the openai protocol). First registration of a composite
    // (id + baseUrl) key wins.
    //
    // 日本語
    // このプロトコルの既存のマップがあれば統合します。複数のプロバイダー ID が
    // 同じプロトコルへ解決されることがあります。たとえば `openai` とカスタムの `idealab` が
    // どちらも openai プロトコルを使う場合です。複合キー（ID と baseUrl）では
    // 最初の登録を優先します。
    const providerLabel =
      providerId && providerId !== authType
        ? ` (provider "${providerId}")`
        : '';

    for (const config of models) {
      const modelAuthType = resolveModelProtocol(
        providerId ?? authType,
        config,
        providerId ? this.providerProtocolConfig : undefined,
      )!;
      const modelMap =
        this.modelsByAuthType.get(modelAuthType) ??
        new Map<string, ResolvedModelConfig>();
      const key = modelRegistryKey(config.id, config.baseUrl);
      if (modelMap.has(key)) {
        debugLogger.warn(
          `Duplicate model id "${config.id}"${config.baseUrl ? ` with baseUrl "${config.baseUrl}"` : ''} for protocol "${modelAuthType}"${providerLabel}. Using the first registered config.`,
        );
        continue;
      }
      const resolved = this.resolveModelConfig(config, modelAuthType);
      modelMap.set(key, resolved);
      this.modelsByAuthType.set(modelAuthType, modelMap);
    }
  }

  /**
   * Get all models for a specific authType.
   * This is used by /model command to show only relevant models.
   *
   * 日本語
   * 指定した authType の全モデルを取得します。/model コマンドで該当するモデルだけを表示するために使います。
   */
  getModelsForAuthType(authType: AuthType): AvailableModel[] {
    const models = this.modelsByAuthType.get(authType);
    if (!models) return [];

    // A realtimeOnly route speaks a speech-to-speech protocol, not chat, and
    // is picked only through the Live Voice setup. Dropping it at the source
    // keeps it out of every selector built from this list; `getModel` still
    // resolves it so naming it as a chat model fails with a clear error.
    //
    // 日本語
    // realtimeOnly の接続先は音声から音声へのプロトコルを使い、Live Voice の設定からだけ選びます。
    // 一覧の取得元で取り除くことで、この一覧を使うすべての選択 UI から除外します。
    // `getModel` 自体は引き続き解決するため、この接続先を
    // チャットモデルとして指定すると、理由の分かるエラーになります。
    return Array.from(models.values())
      .filter((model) => !model.realtimeOnly)
      .map((model) => ({
        id: model.id,
        label: model.name,
        description: model.description,
        capabilities: model.capabilities,
        authType: model.authType,
        isVision: model.capabilities?.vision ?? false,
        contextWindowSize:
          model.generationConfig.contextWindowSize ?? tokenLimit(model.id),
        // `modalities` is auto-filled in `resolveModelConfig`, so it is
        // always defined on `ResolvedModelConfig` — no fallback needed here.
        //
        // 日本語
        // `modalities` は `resolveModelConfig` が自動補完します。
        // `ResolvedModelConfig` では常に値があるため、ここでのフォールバックは不要です。
        modalities: model.generationConfig.modalities,
        baseUrl: model.baseUrl,
        ...(model.registryBaseUrl !== undefined
          ? { registryBaseUrl: model.registryBaseUrl }
          : {}),
        envKey: model.envKey,
        fastOnly: model.fastOnly,
        voiceOnly: model.voiceOnly,
        visionOnly: model.visionOnly,
        supportsImageGeneration: model.supportsImageGeneration,
        imageOnly: model.imageOnly,
      }));
  }

  /**
   * Get model configuration by authType and modelId.
   * When baseUrl is provided, looks up the exact composite key, then a plain
   * entry whose resolved default baseUrl matches.
   * When baseUrl is omitted, tries the plain id first (backward compatible),
   * then scans all entries for the first match by model id.
   *
   * 日本語
   * authType と modelId でモデル設定を取得します。baseUrl を指定した場合は、まず完全一致の複合キーを検索し、次に解決済みの既定の baseUrl が一致する、ID だけで登録した項目を検索します。baseUrl を省略した場合は、後方互換性のため ID だけのキーを先に試し、続いて全項目からモデル ID が一致する最初の項目を探します。
   */
  getModel(
    authType: AuthType,
    modelId: string,
    baseUrl?: string | null,
  ): ResolvedModelConfig | undefined {
    const models = this.modelsByAuthType.get(authType);
    if (!models) return undefined;

    if (baseUrl !== undefined) {
      const exact = models.get(modelRegistryKey(modelId, baseUrl ?? undefined));
      if (exact) return exact;
      if (baseUrl === null) return undefined;
      const plain = models.get(modelId);
      return plain?.baseUrl === baseUrl ? plain : undefined;
    }

    // Try plain id key first (models registered without explicit baseUrl)
    //
    // 日本語
    // 先に ID だけで検索します。明示的な baseUrl なしで登録したモデルが対象です。
    const plain = models.get(modelId);
    if (plain) return plain;

    // Scan for the first entry with matching model id
    //
    // 日本語
    // モデル ID が一致する最初の項目を探します。
    for (const model of models.values()) {
      if (model.id === modelId) return model;
    }
    return undefined;
  }

  /**
   * Check if model exists for given authType.
   * When baseUrl is provided, checks the exact endpoint or matching default.
   * When baseUrl is omitted, checks plain id and scans by model id.
   *
   * 日本語
   * 指定の authType にモデルがあるか確かめます。baseUrl があれば完全一致するエンドポイントか、一致する既定値を確認します。省略した場合は ID だけのキーを調べ、その後モデル ID を使って走査します。
   */
  hasModel(authType: AuthType, modelId: string, baseUrl?: string): boolean {
    return this.getModel(authType, modelId, baseUrl) !== undefined;
  }

  /**
   * Get default model for an authType.
   * For qwen-oauth, returns the coder model.
   * For others, returns the first configured primary-capable model.
   *
   * 日本語
   * authType の既定のモデルを取得します。qwen-oauth では coder モデルを返します。他では、メインモデルに指定できる最初の設定済みモデルを返します。
   */
  getDefaultModelForAuthType(
    authType: AuthType,
  ): ResolvedModelConfig | undefined {
    if (authType === AuthType.QWEN_OAUTH) {
      return this.getModel(authType, DEFAULT_QWEN_MODEL);
    }
    const models = this.modelsByAuthType.get(authType);
    if (!models || models.size === 0) return undefined;
    return Array.from(models.values()).find(
      (model) => !model.imageOnly && !model.voiceOnly && !model.realtimeOnly,
    );
  }

  /**
   * Resolve model config by applying defaults
   *
   * 日本語
   * 既定値を適用してモデル設定を解決します。
   */
  private resolveModelConfig(
    config: ModelConfig,
    authType: AuthType,
  ): ResolvedModelConfig {
    this.validateModelConfig(config, authType);

    const generationConfig = { ...(config.generationConfig ?? {}) };
    // Auto-fill modalities from the model name when the provider didn't set
    // them explicitly. Without this, downstream consumers that read straight
    // from the registry (e.g. sub-agents via getResolvedModel) would inherit
    // the parent session's modalities instead of the agent's own.
    //
    // 日本語
    // プロバイダーが modalities を明示していない場合、モデル名から自動補完します。
    // これがなければ、レジストリの値を直接読む後続処理
    // （getResolvedModel を使うサブエージェントなど）は、エージェント自身の値の代わりに
    // 親セッションのモダリティーを継承します。
    if (
      generationConfig.modalities === undefined ||
      (authType !== AuthType.QWEN_SUBSCRIPTION &&
        shouldUseCanonicalModalities(config.id))
    ) {
      generationConfig.modalities = defaultModalities(config.id);
    }

    return {
      ...config,
      authType,
      name: config.name || config.id,
      baseUrl: config.baseUrl || this.getDefaultBaseUrl(authType),
      ...(config.baseUrl ? { registryBaseUrl: config.baseUrl } : {}),
      generationConfig,
      capabilities: config.capabilities || {},
    };
  }

  /**
   * Validate model configuration
   *
   * 日本語
   * モデル設定を検証します。
   */
  private validateModelConfig(config: ModelConfig, authType: AuthType): void {
    if (!config.id) {
      throw new Error(
        `Model config in authType '${authType}' missing required field: id`,
      );
    }
    const selectorOnlyCount = [
      config.fastOnly,
      config.voiceOnly,
      config.visionOnly,
      config.imageOnly,
      config.realtimeOnly,
    ].filter(Boolean).length;
    if (selectorOnlyCount > 1) {
      debugLogger.warn(
        `Model "${config.id}" in authType "${authType}" has multiple selector-only flags. It will be unreachable in at least one model selector.`,
      );
    }
  }

  setSubscriptionModels(
    ids: string[],
    modelMetadata?: SubscriptionModelMetadata[],
  ): void {
    const metadataById = new Map(
      modelMetadata?.map((entry) => [entry.id, entry]),
    );
    this.modelsByAuthType.delete(AuthType.QWEN_SUBSCRIPTION);
    this.registerAuthTypeModels(
      AuthType.QWEN_SUBSCRIPTION,
      ids.map((id) => {
        const metadata = metadataById.get(id);
        return {
          id,
          baseUrl: QWEN_SUBSCRIPTION_BASE_URL,
          generationConfig: {
            modalities: metadata?.modalities,
            contextWindowSize: metadata?.contextWindowSize ?? tokenLimit(id),
          },
        };
      }),
    );
  }

  /**
   * Reload models from updated configuration.
   * Clears existing user-configured models and re-registers from new config.
   * Preserves hard-coded qwen-oauth models.
   *
   *
   * 日本語
   * 更新した設定からモデルを読み直します。現在のユーザー設定のモデルを消去し、新しい設定から再登録します。固定の qwen-oauth モデルは保持します。
   * @param providerProtocolConfig - Updated provider->protocol map. `undefined`
   *   PRESERVES the existing map (so a reload carrying only modelProviders does
   *   not lose the mapping); any object value REPLACES it, so passing `{}`
   *   clears the mapping. Callers that want to preserve must omit the argument,
   *   not pass `settings.providerProtocol ?? {}`.
   *
   * 更新済みのプロバイダーとプロトコルの対応表です。`undefined` なら保存済みの対応表を保持するので、modelProviders だけを渡した再読み込みでもマッピングが失われません。オブジェクトを渡せば置き換わり、`{}` は対応表を消去します。保持する場合は引数を省略し、`settings.providerProtocol ?? {}` を渡さないでください。
   */
  reloadModels(
    modelProvidersConfig?: ModelProvidersConfig,
    providerProtocolConfig?: ProviderProtocolConfig,
  ): void {
    const reloaded = new ModelRegistry(
      modelProvidersConfig,
      providerProtocolConfig ?? this.providerProtocolConfig,
    );
    this.modelsByAuthType = reloaded.modelsByAuthType;
    this.providerProtocolConfig = reloaded.providerProtocolConfig;
    this.modelProvidersConfig = reloaded.modelProvidersConfig;
  }

  /** The raw providers config this registry was last built from. （このレジストリを最後に組み立てたときの、加工前のプロバイダー設定です。） */
  getModelProvidersConfig(): ModelProvidersConfig | undefined {
    return this.modelProvidersConfig;
  }

  getProviderProtocolConfig(): ProviderProtocolConfig {
    return this.providerProtocolConfig;
  }
}
