/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import process from 'node:process';

import { AuthType } from '../core/contentGenerator.js';
import type { ContentGeneratorConfig } from '../core/contentGenerator.js';
import type { ContentGeneratorConfigSources } from '../core/contentGenerator.js';
import { DEFAULT_QWEN_MODEL } from '../config/models.js';
import { QWEN_SUBSCRIPTION_TOKEN_PLACEHOLDER } from '../qwen/oauth-config.js';
import { QwenSubscriptionSession } from '../qwen/subscription-session.js';
import { normalizeOpenAiWireBaseUrl } from '../core/openaiContentGenerator/constants.js';
import { tokenLimit } from '../core/tokenLimits.js';
import { defaultModalities } from '../core/modalityDefaults.js';
import {
  RUNTIME_SNAPSHOT_PREFIX,
  buildRuntimeSnapshotId,
} from '../utils/runtimeModelPrefix.js';
import { createDebugLogger } from '../utils/debugLogger.js';

import {
  ModelRegistry,
  resolveModelSelectionAuthType,
} from './modelRegistry.js';
import {
  type ModelProvidersConfig,
  type ProviderProtocolConfig,
  type ResolvedModelConfig,
  type AvailableModel,
  type ModelSwitchMetadata,
  type RuntimeModelSnapshot,
} from './types.js';
import {
  MODEL_GENERATION_CONFIG_FIELDS,
  CREDENTIAL_FIELDS,
  PROVIDER_SOURCED_FIELDS,
} from './constants.js';

export {
  MODEL_GENERATION_CONFIG_FIELDS,
  CREDENTIAL_FIELDS,
  PROVIDER_SOURCED_FIELDS,
};

const debugLogger = createDebugLogger('ModelsConfig');

/**
 * Callback for when the model changes.
 * Used by Config to refresh auth/ContentGenerator when needed.
 *
 * 日本語
 * モデル変更時のコールバックです。必要に応じて Config が認証情報と ContentGenerator を更新するために使います。
 */
export type OnModelChangeCallback = (
  authType: AuthType,
  requiresRefresh: boolean,
  initializeIfNeeded?: boolean,
) => Promise<void>;

export interface ModelSwitchOptions {
  requireCachedCredentials?: boolean;
  baseUrl?: string;
  initializeIfNeeded?: boolean;
}

/**
 * Options for creating ModelsConfig
 *
 * 日本語
 * ModelsConfig を作成するためのオプション
 */
export interface ModelsConfigOptions {
  /** Initial authType from settings （設定から取得した初期の authType） */
  initialAuthType?: AuthType;
  /** Model providers configuration （モデルプロバイダーの設定） */
  modelProvidersConfig?: ModelProvidersConfig;
  /** Maps custom provider ids to their SDK protocol (AuthType). （カスタムプロバイダー ID を対応する SDK プロトコル（AuthType）に割り当てます。） */
  providerProtocolConfig?: ProviderProtocolConfig;
  /** Generation config from CLI/settings （CLI または設定ファイルから取得した生成設定） */
  generationConfig?: Partial<ContentGeneratorConfig>;
  /** Source tracking for generation config （生成設定の値の出所を記録する情報） */
  generationConfigSources?: ContentGeneratorConfigSources;
  /** Exact initial registry baseUrl; null selects an implicit route. （初期状態でレジストリに指定する正確な baseUrl です。null の場合は暗黙の接続先を選びます。） */
  initialRegistryBaseUrl?: string | null;
  /** Callback when model changes require refresh （モデル変更に伴う更新が必要な場合のコールバック） */
  onModelChange?: OnModelChangeCallback;
}

/**
 * ModelsConfig manages all model selection logic and state.
 *
 * This class encapsulates:
 * - ModelRegistry for model configuration storage
 * - Current authType and modelId selection
 * - Generation config management
 * - Model switching logic
 *
 * Config uses this as a thin entry point for all model-related operations.
 *
 * 日本語
 * ModelsConfig はモデル選択の処理と状態を管理します。
 * モデル設定を保持する ModelRegistry、選択中の authType と modelId、生成設定の管理、およびモデル切り替えの処理をまとめます。Config はモデル関連の処理をこのクラスに委ね、呼び出し口だけを提供します。
 */
export class ModelsConfig {
  private readonly modelRegistry: ModelRegistry;

  // Current selection state
  //
  // 日本語
  // 現在の選択状態
  private currentAuthType: AuthType | undefined;
  private currentRegistryBaseUrl: string | null | undefined;

  // Generation config state
  //
  // 日本語
  // 生成設定の状態
  private _generationConfig: Partial<ContentGeneratorConfig>;
  private generationConfigSources: ContentGeneratorConfigSources;

  // Flag for strict model provider selection
  //
  // 日本語
  // モデルプロバイダーの厳密な選択を有効にするフラグ
  private strictModelProviderSelection: boolean = false;

  // One-shot flag for qwen-oauth credential caching
  //
  // 日本語
  // qwen-oauth の認証情報をキャッシュするための1回限りのフラグ
  private requireCachedQwenCredentialsOnce: boolean = false;

  // One-shot flag indicating credentials were manually set via updateCredentials()
  // When true, syncAfterAuthRefresh should NOT override these credentials with
  // modelProviders defaults (even if the model ID matches a registry entry).
  //
  // This must be persistent across auth refreshes, because refreshAuth() can be
  // triggered multiple times after a credential prompt flow. We only clear this
  // flag when we explicitly apply modelProvider defaults (i.e. when the user
  // switches to a registry model via switchModel).
  //
  // 日本語
  // updateCredentials() で認証情報を手動設定したことを示す1回限りのフラグです。
  // true の場合、モデル ID がレジストリの項目に一致しても、
  // syncAfterAuthRefresh は modelProviders の既定値で認証情報を上書きしません。
  //
  // 認証情報の入力を求める処理の後、refreshAuth() は複数回呼ばれることがあるため、
  // 認証の更新をまたいでこの値を維持する必要があります。
  // ユーザーが switchModel でレジストリのモデルに切り替え、
  // modelProvider の既定値を明示的に適用する場合にだけ、フラグを解除します。
  private hasManualCredentials: boolean = false;

  // Callback for notifying Config of model changes
  //
  // 日本語
  // モデル変更を Config に通知するためのコールバック
  private onModelChange?: OnModelChangeCallback;

  // Flag indicating whether authType was explicitly provided (not defaulted)
  //
  // 日本語
  // authType が既定値ではなく、明示的に指定されたことを示すフラグ
  private readonly authTypeWasExplicitlyProvided: boolean;

  /**
   * Runtime model snapshot storage.
   *
   * These snapshots store runtime-resolved model configurations that are NOT from
   * modelProviders registry (e.g., models with manually set credentials).
   *
   * Key: snapshotId (format: `$runtime|${authType}|${modelId}`)
   *   Uses `$runtime|` prefix since `$` and `|` are unlikely to appear in real model IDs.
   *   This prevents conflicts with model IDs containing `-` or `:` characters.
   * Value: RuntimeModelSnapshot containing the model's configuration
   *
   * Note: This is different from state snapshots used for rollback during model switching.
   * RuntimeModelSnapshot stores persistent model configurations, while state snapshots
   * are temporary and used only for error recovery.
   *
   * 日本語
   * 実行時のモデルのスナップショットの保存領域です。
   * 手動で認証情報を設定したモデルなど、modelProviders のレジストリ以外から実行時に解決した設定を保持します。
   * キーは snapshotId（`$runtime|${authType}|${modelId}` 形式）です。実際のモデル ID に `$` や `|` が含まれる可能性は低いため、`$runtime|` を接頭辞にします。これにより、`-` や `:` を含むモデル ID との衝突を防ぎます。値はモデル設定を保持する RuntimeModelSnapshot です。
   * モデル切り替え時のロールバックに使う状態のスナップショットとは用途が異なります。RuntimeModelSnapshot は継続して使うモデル設定を保持し、状態のスナップショットはエラー復旧にだけ使う一時データです。
   */
  private runtimeModelSnapshots: Map<string, RuntimeModelSnapshot> = new Map();

  /**
   * Currently active RuntimeModelSnapshot ID.
   *
   * When set, indicates that the current model is a runtime model (not from registry).
   * This ID is included in state snapshots for rollback purposes.
   *
   * 日本語
   * 現在有効な RuntimeModelSnapshot の ID です。設定されていれば、現在のモデルがレジストリ由来ではなく、実行時に設定されたモデルであることを示します。ロールバック用の状態のスナップショットにも、この ID を含めます。
   */
  private activeRuntimeModelSnapshotId: string | undefined;

  private static deepClone<T>(value: T): T {
    if (value === null || typeof value !== 'object') {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map((v) => ModelsConfig.deepClone(v)) as T;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      out[key] = ModelsConfig.deepClone(
        (value as Record<string, unknown>)[key],
      );
    }
    return out as T;
  }

  constructor(options: ModelsConfigOptions = {}) {
    this.modelRegistry = new ModelRegistry(
      options.modelProvidersConfig,
      options.providerProtocolConfig,
    );
    this.onModelChange = options.onModelChange;

    // Initialize generation config
    // Note: generationConfig.model should already be fully resolved by ModelConfigResolver
    // before ModelsConfig is instantiated, so we use it as the single source of truth
    //
    // 日本語
    // 生成設定を初期化します。
    // ModelsConfig を作る前に、ModelConfigResolver が generationConfig.model を
    // 完全に解決している前提なので、モデルの値はそこだけを参照します。
    this._generationConfig = {
      ...(options.generationConfig || {}),
    };
    this.generationConfigSources = options.generationConfigSources || {};

    // Track if authType was explicitly provided
    //
    // 日本語
    // authType が明示的に渡されたか記録します。
    this.authTypeWasExplicitlyProvided = options.initialAuthType !== undefined;

    // Initialize selection state
    //
    // 日本語
    // 選択状態を初期化します。
    const initialModelId = this._generationConfig.model;
    this.currentAuthType = options.initialAuthType
      ? resolveModelSelectionAuthType(
          options.initialAuthType,
          this.generationConfigSources['model']?.kind === 'default'
            ? undefined
            : initialModelId,
          options.modelProvidersConfig,
          options.providerProtocolConfig,
          options.initialRegistryBaseUrl,
        )
      : undefined;
    if (this.currentAuthType && initialModelId) {
      const initialModel = this.modelRegistry.getModel(
        this.currentAuthType,
        initialModelId,
        options.initialRegistryBaseUrl,
      );
      if (initialModel) {
        this.currentRegistryBaseUrl = initialModel.registryBaseUrl ?? null;
      }
    }
  }

  /**
   * Create a snapshot of the current ModelsConfig state for rollback purposes.
   * Used before model switching operations to enable recovery on errors.
   *
   * Note: This is different from RuntimeModelSnapshot which stores runtime model configs.
   *
   * 日本語
   * ロールバック用に、現在の ModelsConfig の状態のスナップショットを作ります。モデル切り替えの前に作り、エラーから回復できるようにします。実行時のモデル設定を保持する RuntimeModelSnapshot とは用途が異なります。
   */
  private createStateSnapshotForRollback(): {
    currentAuthType: AuthType | undefined;
    generationConfig: Partial<ContentGeneratorConfig>;
    generationConfigSources: ContentGeneratorConfigSources;
    strictModelProviderSelection: boolean;
    requireCachedQwenCredentialsOnce: boolean;
    hasManualCredentials: boolean;
    activeRuntimeModelSnapshotId: string | undefined;
    currentRegistryBaseUrl: string | null | undefined;
  } {
    return {
      currentAuthType: this.currentAuthType,
      generationConfig: ModelsConfig.deepClone(this._generationConfig),
      generationConfigSources: ModelsConfig.deepClone(
        this.generationConfigSources,
      ),
      strictModelProviderSelection: this.strictModelProviderSelection,
      requireCachedQwenCredentialsOnce: this.requireCachedQwenCredentialsOnce,
      hasManualCredentials: this.hasManualCredentials,
      activeRuntimeModelSnapshotId: this.activeRuntimeModelSnapshotId,
      currentRegistryBaseUrl: this.currentRegistryBaseUrl,
    };
  }

  /**
   * Restore ModelsConfig state from a previously created state snapshot.
   * Used for rollback when model switching operations fail.
   *
   *
   * 日本語
   * 作成済みの状態のスナップショットから ModelsConfig を復元します。モデル切り替えに失敗したときのロールバックに使います。
   * @param snapshot - The state snapshot to restore
   *
   * 復元する状態のスナップショット
   */
  private rollbackToStateSnapshot(
    snapshot: ReturnType<ModelsConfig['createStateSnapshotForRollback']>,
  ): void {
    this.currentAuthType = snapshot.currentAuthType;
    this._generationConfig = snapshot.generationConfig;
    this.generationConfigSources = snapshot.generationConfigSources;
    this.strictModelProviderSelection = snapshot.strictModelProviderSelection;
    this.requireCachedQwenCredentialsOnce =
      snapshot.requireCachedQwenCredentialsOnce;
    this.hasManualCredentials = snapshot.hasManualCredentials;
    this.activeRuntimeModelSnapshotId = snapshot.activeRuntimeModelSnapshotId;
    this.currentRegistryBaseUrl = snapshot.currentRegistryBaseUrl;
  }

  /**
   * Get current model ID
   *
   * 日本語
   * 現在のモデル ID を取得します。
   */
  getModel(): string {
    return this._generationConfig.model || DEFAULT_QWEN_MODEL;
  }

  /**
   * Get current authType
   *
   * 日本語
   * 現在の authType を取得します。
   */
  getCurrentAuthType(): AuthType | undefined {
    return this.currentAuthType;
  }

  clearAuth(): void {
    this.currentAuthType = undefined;
    this._generationConfig = {};
    this.generationConfigSources = {};
    this.currentRegistryBaseUrl = undefined;
    this.activeRuntimeModelSnapshotId = undefined;
    this.hasManualCredentials = false;
    this.strictModelProviderSelection = false;
    this.requireCachedQwenCredentialsOnce = false;
    this.modelRegistry.setSubscriptionModels([]);
  }

  getCurrentRegistryBaseUrl(): string | null | undefined {
    return this.currentRegistryBaseUrl;
  }

  /**
   * Check if authType was explicitly provided (via CLI or settings).
   * If false, no authType was provided yet (fresh user).
   *
   * 日本語
   * CLI または設定で authType が明示的に指定されたか確認します。false の場合は、まだ authType が指定されていない新規ユーザーです。
   */
  wasAuthTypeExplicitlyProvided(): boolean {
    return this.authTypeWasExplicitlyProvided;
  }

  async refreshSubscriptionModels(
    signal?: AbortSignal,
    cliVersion?: string,
  ): Promise<{ models: string[]; cached: boolean }> {
    const result = await new QwenSubscriptionSession().getModels(
      signal,
      cliVersion,
    );
    this.modelRegistry.setSubscriptionModels(
      result.models,
      result.modelMetadata,
    );
    return result;
  }

  /**
   * Get available models for current authType
   *
   * 日本語
   * 現在の authType で使用できるモデルを取得します。
   */
  getAvailableModels(): AvailableModel[] {
    return this.currentAuthType
      ? this.modelRegistry.getModelsForAuthType(this.currentAuthType)
      : [];
  }

  /**
   * Get available models for a specific authType
   *
   * 日本語
   * 指定した authType で使用できるモデルを取得します。
   */
  getAvailableModelsForAuthType(authType: AuthType): AvailableModel[] {
    return this.modelRegistry.getModelsForAuthType(authType);
  }

  /**
   * Get all configured models across authTypes.
   *
   * Notes:
   * - By default, returns models across all authTypes.
   * - qwen-oauth models are always ordered first.
   * - Runtime model option (if active) is included before registry models of the same authType.
   *
   * 日本語
   * authType をまたいで設定済みのモデルを取得します。既定ではすべての authType を対象にし、qwen-oauth のモデルを先頭に並べます。実行時のモデルが有効なら、同じ authType のレジストリのモデルより前に含めます。
   */
  getAllConfiguredModels(authTypes?: AuthType[]): AvailableModel[] {
    const inputAuthTypes =
      authTypes && authTypes.length > 0 ? authTypes : Object.values(AuthType);

    // De-duplicate while preserving the original order.
    //
    // 日本語
    // 元の順序を保って重複を除きます。
    const seen = new Set<AuthType>();
    const uniqueAuthTypes: AuthType[] = [];
    for (const authType of inputAuthTypes) {
      if (!seen.has(authType)) {
        seen.add(authType);
        uniqueAuthTypes.push(authType);
      }
    }

    // Force qwen-oauth to the front (if requested / defaulted in).
    //
    // 日本語
    // 明示指定または既定で含まれる qwen-oauth を先頭に移します。
    const orderedAuthTypes: AuthType[] = [];
    if (uniqueAuthTypes.includes(AuthType.QWEN_OAUTH)) {
      orderedAuthTypes.push(AuthType.QWEN_OAUTH);
    }
    for (const authType of uniqueAuthTypes) {
      if (authType !== AuthType.QWEN_OAUTH) {
        orderedAuthTypes.push(authType);
      }
    }

    // Get runtime model option
    //
    // 日本語
    // 実行時のモデルの選択肢を取得します。
    const runtimeOption = this.getRuntimeModelOption();

    const allModels: AvailableModel[] = [];
    for (const authType of orderedAuthTypes) {
      // Add runtime option first if it matches this authType
      //
      // 日本語
      // 実行時の選択肢の authType が一致すれば、先頭に追加します。
      if (runtimeOption && runtimeOption.authType === authType) {
        allModels.push(runtimeOption);
      }
      // Add registry models
      //
      // 日本語
      // レジストリのモデルを追加します。
      allModels.push(...this.modelRegistry.getModelsForAuthType(authType));
    }
    return allModels;
  }

  /**
   * Check if a model exists for the given authType
   *
   * 日本語
   * 指定された authType にモデルがあるか確認します。
   */
  hasModel(authType: AuthType, modelId: string): boolean {
    return this.modelRegistry.hasModel(authType, modelId);
  }

  /**
   * Get a fully resolved provider model config for the given authType/modelId.
   * Returns undefined for raw runtime models that are not present in the registry.
   *
   * 日本語
   * 指定された authType と modelId に対応する、完全に解決済みのプロバイダーのモデル設定を取得します。レジストリにない実行時のモデルには undefined を返します。
   */
  getResolvedModel(
    authType: AuthType,
    modelId: string,
    baseUrl?: string | null,
  ): ResolvedModelConfig | undefined {
    return this.modelRegistry.getModel(authType, modelId, baseUrl);
  }

  /**
   * Get the display name for a model by its id.
   * Looks up the model in the registry using the current authType and returns
   * its resolved name. Falls back to the raw model id when the model is not
   * found in the registry (e.g. runtime models or unknown models).
   *
   * 日本語
   * ID からモデルの表示名を取得します。現在の authType でレジストリを検索し、解決済みの名前を返します。モデルが登録されていない場合（実行時のモデルや未知のモデルなど）は、元のモデル ID を返します。
   */
  getModelDisplayName(modelId: string): string {
    if (!this.currentAuthType) return modelId;
    const resolved =
      (this.currentRegistryBaseUrl !== undefined
        ? this.modelRegistry.getModel(
            this.currentAuthType,
            modelId,
            this.currentRegistryBaseUrl,
          )
        : undefined) ??
      this.modelRegistry.getModel(this.currentAuthType, modelId);
    return resolved?.name ?? modelId;
  }

  /**
   * Set model programmatically (e.g., VLM auto-switch, fallback).
   * Supports both registry models and raw model IDs.
   *
   * 日本語
   * VLM への自動切り替えやフォールバックなど、プログラムからモデルを設定します。レジストリのモデルと未加工のモデル ID の両方に対応します。
   */
  async setModel(
    newModel: string,
    metadata?: ModelSwitchMetadata,
  ): Promise<void> {
    // Special case: qwen-oauth model switch - hot update in place
    // coder-model supports vision capabilities and can be hot-updated
    //
    // 日本語
    // qwen-oauth のモデル切り替えでは、その場で動作中の設定を更新します。
    // coder-model は画像入力に対応し、動作中に更新できます。
    if (
      this.currentAuthType === AuthType.QWEN_OAUTH &&
      newModel === DEFAULT_QWEN_MODEL
    ) {
      this.strictModelProviderSelection = false;
      this.currentRegistryBaseUrl = undefined;
      this._generationConfig.model = newModel;
      this.generationConfigSources['model'] = {
        kind: 'programmatic',
        detail: metadata?.reason || 'setModel',
      };
      // Refresh model-derived defaults (modalities, context window) for the new
      // model — otherwise the previous model's modalities linger and the vision
      // bridge gate misreads whether the current model accepts images.
      //
      // 日本語
      // モダリティーやコンテキストウィンドウなど、モデル由来の既定値を新しいモデルに合わせて更新します。
      // そうしないと、前のモデルのモダリティーが残り、
      // 視覚モデルへのブリッジが、現在のモデルで画像を受け付けるかを誤って判定します。
      this.applyRawModelDerivedDefaults(newModel);

      // Notify Config to update contentGeneratorConfig
      //
      // 日本語
      // contentGeneratorConfig を更新するよう Config に通知します。
      if (this.onModelChange) {
        await this.onModelChange(AuthType.QWEN_OAUTH, false);
      }
      return;
    }

    // If model exists in registry, use full switch logic
    //
    // 日本語
    // モデルがレジストリにあれば、通常の切り替え処理をすべて実行します。
    if (
      this.currentAuthType &&
      this.modelRegistry.hasModel(this.currentAuthType, newModel)
    ) {
      await this.switchModel(this.currentAuthType, newModel);
      return;
    }

    // The registry buckets each model under the wire its `wireApi` derives, which
    // may be the sibling OpenAI wire of the session's currentAuthType — probe
    // it before falling back to a raw override that would bind the model id to
    // the current wire's credentials and defaults.
    //
    // 日本語
    // レジストリは各モデルを `wireApi` で選ばれた通信形式で分類します。
    // セッションの currentAuthType と対になる別の OpenAI の通信形式の場合もあるので、そちらも検索します。
    // 検索せずモデル ID を直接上書きすると、
    // 現在の通信形式の認証情報や既定値がそのモデル ID に紐付きます。
    const siblingWire =
      this.currentAuthType === AuthType.USE_OPENAI
        ? AuthType.USE_OPENAI_RESPONSES
        : this.currentAuthType === AuthType.USE_OPENAI_RESPONSES
          ? AuthType.USE_OPENAI
          : undefined;
    if (siblingWire && this.modelRegistry.hasModel(siblingWire, newModel)) {
      await this.switchModel(siblingWire, newModel);
      return;
    }

    // Raw model override: update generation config in-place
    //
    // 日本語
    // モデル ID を直接上書きする場合は、生成設定をその場で更新します。
    const rollbackSnapshot = this.createStateSnapshotForRollback();
    try {
      this.strictModelProviderSelection = false;
      this.currentRegistryBaseUrl = undefined;
      this._generationConfig.model = newModel;
      this.generationConfigSources['model'] = {
        kind: 'programmatic',
        detail: metadata?.reason || 'setModel',
      };
      this.applyRawModelDerivedDefaults(newModel);

      if (this.onModelChange && this.currentAuthType) {
        await this.onModelChange(this.currentAuthType, true);
      }
    } catch (error) {
      this.rollbackToStateSnapshot(rollbackSnapshot);
      throw error;
    }
  }

  /**
   * Raw model switches keep the current credentials, but model-derived
   * generation defaults must follow the new model. Otherwise a switch from a
   * multimodal registry model to a text-only raw model can keep stale image
   * support and send unsupported inline media.
   *
   * 日本語
   * モデル ID を直接切り替えるときも、現在の認証情報は維持し、モデル由来の生成の既定値は新しいモデルに合わせます。そうしないと、レジストリのマルチモーダルモデルからテキスト専用の未登録モデルに切り替えたときに、古い画像対応の設定で非対応のインラインメディアを送ることがあります。
   */
  private applyRawModelDerivedDefaults(modelId: string): void {
    if (this.shouldUpdateModelDerivedDefault('modalities')) {
      this._generationConfig.modalities = defaultModalities(modelId);
      this.generationConfigSources['modalities'] = {
        kind: 'computed',
        detail: 'auto-detected from model',
      };
    }

    if (this.shouldUpdateModelDerivedDefault('contextWindowSize')) {
      this._generationConfig.contextWindowSize = tokenLimit(modelId, 'input');
      this.generationConfigSources['contextWindowSize'] = {
        kind: 'computed',
        detail: 'auto-detected from model',
      };
    }
  }

  private shouldUpdateModelDerivedDefault(
    field: 'modalities' | 'contextWindowSize',
  ): boolean {
    const source = this.generationConfigSources[field];
    return (
      source === undefined ||
      source.kind === 'computed' ||
      source.kind === 'default' ||
      source.kind === 'modelProviders' ||
      source.kind === 'programmatic' ||
      source.kind === 'unknown'
    );
  }

  /**
   * Switch model (and optionally authType).
   * Supports both registry-backed models and RuntimeModelSnapshots.
   *
   * For runtime models, the modelId can be:
   * - A RuntimeModelSnapshot ID (format: `$runtime|${authType}|${modelId}`)
   * - With explicit `$runtime|` prefix (format: `$runtime|${authType}|${modelId}`)
   *
   * When called from ACP integration, the modelId has already been parsed
   * by parseAcpModelOption, which strips any (${authType}) suffix.
   *
   * 日本語
   * モデルを切り替え、指定があれば authType も切り替えます。レジストリに登録されたモデルと RuntimeModelSnapshot の両方に対応します。
   * 実行時のモデルの modelId は、RuntimeModelSnapshot の ID、または `$runtime|` を明示した `$runtime|${authType}|${modelId}` 形式です。
   * ACP の統合処理から呼ばれた場合、modelId は parseAcpModelOption で解析済みで、(${authType}) の接尾辞は取り除かれています。
   */
  async switchModel(
    authType: AuthType,
    modelId: string,
    options?: ModelSwitchOptions,
  ): Promise<void> {
    // Check if this is a RuntimeModelSnapshot reference
    //
    // 日本語
    // RuntimeModelSnapshot への参照か確認します。
    const runtimeModelSnapshotId = this.extractRuntimeModelSnapshotId(modelId);
    if (runtimeModelSnapshotId) {
      await this.switchToRuntimeModel(
        runtimeModelSnapshotId,
        options?.initializeIfNeeded,
      );
      return;
    }

    const rollbackSnapshot = this.createStateSnapshotForRollback();
    if (authType === AuthType.QWEN_OAUTH && options?.requireCachedCredentials) {
      this.requireCachedQwenCredentialsOnce = true;
    }

    try {
      const isAuthTypeChange = authType !== this.currentAuthType;
      this.currentAuthType = authType;

      const model = this.modelRegistry.getModel(
        authType,
        modelId,
        options?.baseUrl,
      );
      if (!model) {
        throw new Error(
          `Model '${modelId}' not found for authType '${authType}'`,
        );
      }
      if (model.imageOnly || model.voiceOnly || model.realtimeOnly) {
        throw new Error(
          `${model.imageOnly ? 'Image' : model.voiceOnly ? 'Voice' : 'Realtime'}-only model '${modelId}' cannot be used as the primary model`,
        );
      }

      const previousModelId = rollbackSnapshot.generationConfig.model || '';
      const previousAuthType = rollbackSnapshot.currentAuthType;
      const previousModel =
        previousAuthType && previousModelId
          ? (this.modelRegistry.getModel(
              previousAuthType,
              previousModelId,
              rollbackSnapshot.currentRegistryBaseUrl,
            ) ?? this.modelRegistry.getModel(previousAuthType, previousModelId))
          : undefined;
      const sharesOpenAICredentials =
        (authType === AuthType.USE_OPENAI ||
          authType === AuthType.USE_OPENAI_RESPONSES) &&
        (previousAuthType === AuthType.USE_OPENAI ||
          previousAuthType === AuthType.USE_OPENAI_RESPONSES);
      const sameEndpoint = (a: string | undefined, b: string | undefined) =>
        a === b ||
        (isAuthTypeChange &&
          sharesOpenAICredentials &&
          normalizeOpenAiWireBaseUrl(a) === normalizeOpenAiWireBaseUrl(b));
      const canReusePreviousApiKey =
        authType !== AuthType.QWEN_OAUTH &&
        (!isAuthTypeChange ||
          (sharesOpenAICredentials &&
            sameEndpoint(
              rollbackSnapshot.generationConfig.baseUrl,
              model.baseUrl,
            ))) &&
        !!rollbackSnapshot.generationConfig.apiKey &&
        !!model.envKey &&
        previousModel !== undefined &&
        previousModel.envKey === model.envKey &&
        sameEndpoint(previousModel.baseUrl, model.baseUrl);
      const previousApiKey = canReusePreviousApiKey
        ? rollbackSnapshot.generationConfig.apiKey
        : undefined;
      const previousApiKeySource = canReusePreviousApiKey
        ? rollbackSnapshot.generationConfigSources['apiKey']
        : undefined;

      // Apply model defaults
      //
      // 日本語
      // モデルの既定値を適用します。
      this.applyResolvedModelDefaults(model);
      if (!this._generationConfig.apiKey && previousApiKey) {
        this._generationConfig.apiKey = previousApiKey;
        if (previousApiKeySource) {
          this.generationConfigSources['apiKey'] =
            ModelsConfig.deepClone(previousApiKeySource);
        }
      }

      // Clear active runtime model snapshot since we're now using a registry model
      //
      // 日本語
      // レジストリのモデルに切り替えたので、実行時のモデルのスナップショットの指定を解除します。
      this.activeRuntimeModelSnapshotId = undefined;

      const requiresRefresh = isAuthTypeChange
        ? true
        : this.checkRequiresRefresh(previousModelId);

      if (this.onModelChange) {
        await this.onModelChange(
          authType,
          requiresRefresh,
          options?.initializeIfNeeded,
        );
      }
    } catch (error) {
      // Rollback on error
      //
      // 日本語
      // エラーが起きたらロールバックします。
      this.rollbackToStateSnapshot(rollbackSnapshot);
      throw error;
    }
  }

  /**
   * Build a RuntimeModelSnapshot ID from authType and modelId.
   * The format is: `$runtime|${authType}|${modelId}`
   *
   * This is the canonical way to construct snapshot IDs, ensuring
   * consistency across creation and lookup.
   *
   *
   * 日本語
   * authType と modelId から `$runtime|${authType}|${modelId}` 形式の RuntimeModelSnapshot の ID を作ります。スナップショット ID をこの共通の処理で組み立て、作成時と検索時で表記を揃えます。
   * @param authType - The authentication type
   *
   * 認証の種類
   * @param modelId - The model ID
   *
   * モデル ID
   * @returns The snapshot ID in format `$runtime|${authType}|${modelId}`
   *
   * `$runtime|${authType}|${modelId}` 形式のスナップショット ID
   */
  private buildRuntimeModelSnapshotId(
    authType: AuthType,
    modelId: string,
  ): string {
    return buildRuntimeSnapshotId(authType, modelId);
  }

  /**
   * Extract RuntimeModelSnapshot ID from modelId if it's a runtime model reference.
   *
   * Supports the following formats:
   * - Direct snapshot ID: `$runtime|${authType}|${modelId}` → returns as-is if exists in Map
   * - Direct snapshot ID match: returns if exists in Map
   *
   * Note: When called from ACP integration via setModel, the modelId has already
   * been parsed by parseAcpModelOption which strips any (${authType}) suffix.
   * So we don't need to handle ACP format here - the ACP layer handles that.
   *
   *
   * 日本語
   * modelId が実行時のモデルへの参照なら、RuntimeModelSnapshot の ID を取り出します。
   * `$runtime|${authType}|${modelId}` 形式の直接指定は、マップにあればそのまま返します。スナップショットの ID が直接一致する場合も、マップにあれば返します。
   * ACP 統合の setModel を経由する場合は、parseAcpModelOption がすでに modelId を解析し、(${authType}) の接尾辞を除去しています。その形式は ACP 層が扱うため、ここで対応する必要はありません。
   * @param modelId - The model ID to parse
   *
   * 解析するモデル ID
   * @returns The RuntimeModelSnapshot ID if found, undefined otherwise
   *
   * 見つかった場合は RuntimeModelSnapshot の ID。なければ undefined
   */
  private extractRuntimeModelSnapshotId(modelId: string): string | undefined {
    // Check if modelId starts with the runtime snapshot prefix
    //
    // 日本語
    // modelId が実行時スナップショットの接頭辞から始まるか確認します。
    if (modelId.startsWith(RUNTIME_SNAPSHOT_PREFIX)) {
      // Verify the snapshot exists
      //
      // 日本語
      // スナップショットが実在することを確認します。
      if (this.runtimeModelSnapshots.has(modelId)) {
        return modelId;
      }
      // Even with prefix, if it doesn't exist, don't return it
      //
      // 日本語
      // 接頭辞があっても、対応する項目がなければ返しません。
      return undefined;
    }

    // Check if modelId itself is a valid snapshot ID (exists in Map)
    //
    // 日本語
    // modelId 自体が有効なスナップショット ID であるか、マップの存在確認で判定します。
    if (this.runtimeModelSnapshots.has(modelId)) {
      return modelId;
    }

    return undefined;
  }

  /**
   * Get generation config for ContentGenerator creation
   *
   * 日本語
   * ContentGenerator の作成に使う生成設定を取得します。
   */
  getGenerationConfig(): Partial<ContentGeneratorConfig> {
    return this._generationConfig;
  }

  /**
   * Get generation config sources for debugging/UI
   *
   * 日本語
   * デバッグと UI 表示に使う、生成設定の値の出所を取得します。
   */
  getGenerationConfigSources(): ContentGeneratorConfigSources {
    return this.generationConfigSources;
  }

  /**
   * Merge settings generation config, preserving existing values.
   * Used when provider-sourced config is cleared but settings should still apply.
   *
   * 日本語
   * 既存の値を維持しながら、設定ファイルの生成設定をマージします。プロバイダー由来の設定を消去した後も、設定ファイルの値を適用する場合に使います。
   */
  mergeSettingsGenerationConfig(
    settingsGenerationConfig?: Partial<ContentGeneratorConfig>,
  ): void {
    if (!settingsGenerationConfig) {
      return;
    }

    for (const field of MODEL_GENERATION_CONFIG_FIELDS) {
      if (
        !(field in this._generationConfig) &&
        field in settingsGenerationConfig
      ) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (this._generationConfig as any)[field] =
          settingsGenerationConfig[field];
        this.generationConfigSources[field] = {
          kind: 'settings',
          detail: `model.generationConfig.${field}`,
        };
      }
    }
  }

  /**
   * Update credentials in generation config.
   * Sets a flag to prevent syncAfterAuthRefresh from overriding these credentials.
   *
   * When credentials are manually set, we clear all provider-sourced configuration
   * to maintain provider atomicity (either fully applied or not at all).
   * Other layers (CLI, env, settings, defaults) will participate in resolve.
   *
   * Also updates or creates a RuntimeModelSnapshot when credentials form a complete config
   * for a model not in the registry. This allows the runtime model to be reused later.
   *
   *
   * 日本語
   * 生成設定の認証情報を更新します。syncAfterAuthRefresh が認証情報を上書きしないよう、フラグを設定します。
   * 認証情報を手動設定すると、プロバイダー由来の設定はすべて適用するかすべて外すかに揃えるため、その設定をすべて消去します。解決には CLI、環境変数、設定ファイル、既定値の各層も関与します。
   * 認証情報がレジストリにないモデルの完全な設定を構成する場合は、RuntimeModelSnapshot を更新または作成します。これにより、実行時のモデルを後から再利用できます。
   * @param settingsGenerationConfig Optional generation config from settings.json
   *                                  to merge after clearing provider-sourced config.
   *                                  This ensures settings.model.generationConfig fields
   *                                  (e.g., samplingParams, timeout) are preserved.
   *
   * プロバイダー由来の設定を消去した後に追加する、settings.json の任意の生成設定です。settings.model.generationConfig の samplingParams や timeout などを保持できます。
   */
  updateCredentials(
    credentials: {
      apiKey?: string;
      baseUrl?: string;
      model?: string;
    },
    settingsGenerationConfig?: Partial<ContentGeneratorConfig>,
  ): void {
    /**
     * If any fields are updated here, we treat the resulting config as manually overridden
     * and avoid applying modelProvider defaults during the next auth refresh.
     *
     * Clear all provider-sourced configuration to maintain provider atomicity.
     * This ensures that when user manually sets credentials, the provider config
     * is either fully applied (via switchModel) or not at all.
     *
     * 日本語
     * ここで何らかのフィールドを更新した場合、結果の設定は手動の上書きと扱い、次の認証更新で modelProvider の既定値を適用しません。
     * プロバイダーの設定は一括で扱うため、プロバイダー由来の設定をすべて消去します。手動で認証情報を設定した場合でも、プロバイダー設定は switchModel で全体を適用するか、まったく適用しないかのどちらかになります。
     */
    if (credentials.apiKey || credentials.baseUrl || credentials.model) {
      this.hasManualCredentials = true;
      this.currentRegistryBaseUrl = undefined;
      this.clearProviderSourcedConfig();
    }

    if (credentials.apiKey) {
      this._generationConfig.apiKey = credentials.apiKey;
      this.generationConfigSources['apiKey'] = {
        kind: 'programmatic',
        detail: 'updateCredentials',
      };
    }
    if (credentials.baseUrl) {
      this._generationConfig.baseUrl = credentials.baseUrl;
      this.generationConfigSources['baseUrl'] = {
        kind: 'programmatic',
        detail: 'updateCredentials',
      };
    }
    if (credentials.model) {
      this._generationConfig.model = credentials.model;
      this.generationConfigSources['model'] = {
        kind: 'programmatic',
        detail: 'updateCredentials',
      };
    }
    // When credentials are manually set, disable strict model provider selection
    // so validation doesn't require envKey-based credentials
    //
    // 日本語
    // 認証情報を手動で設定した場合は、モデルプロバイダーの厳密な選択を無効にします。
    // 検証で envKey による認証情報を必須にしないためです。
    this.strictModelProviderSelection = false;
    // Clear apiKeyEnvKey to prevent validation from requiring environment variable
    //
    // 日本語
    // 検証で環境変数を必須にしないよう、apiKeyEnvKey を消去します。
    this._generationConfig.apiKeyEnvKey = undefined;

    // After clearing provider-sourced config, merge settings.model.generationConfig
    // to ensure fields like samplingParams, timeout, etc. are preserved.
    // This follows the resolution strategy where settings.model.generationConfig
    // has lower priority than programmatic overrides but should still be applied.
    //
    // 日本語
    // プロバイダー由来の設定を消去した後、settings.model.generationConfig をマージします。
    // samplingParams や timeout などのフィールドを保持するためです。
    // settings.model.generationConfig の優先順位はプログラムからの上書きより低いものの、
    // その設定も適用する、という解決規則に従います。
    if (settingsGenerationConfig) {
      this.mergeSettingsGenerationConfig(settingsGenerationConfig);
    }

    // Sync with runtime model snapshot if we have a complete configuration
    //
    // 日本語
    // 完全な設定が揃っていれば、実行時のモデルのスナップショットと同期します。
    this.syncRuntimeModelSnapshotWithCredentials();
  }

  /**
   * Sync RuntimeModelSnapshot with current credentials.
   *
   * Creates or updates a RuntimeModelSnapshot when current credentials form a complete
   * configuration for a model not in the registry. This enables:
   * - Reusing the runtime model configuration later
   * - Showing the runtime model as an available option in model lists
   *
   * Only creates snapshots for models NOT in the registry (to avoid duplication).
   *
   * 日本語
   * 現在の認証情報を RuntimeModelSnapshot と同期します。
   * レジストリにないモデルの完全な設定が現在の認証情報から得られる場合、RuntimeModelSnapshot を作成または更新します。これにより、後から実行時のモデルの設定を再利用し、モデル一覧にも選択肢として表示できます。重複を避けるため、スナップショットを作るのはレジストリにないモデルだけです。
   */
  private syncRuntimeModelSnapshotWithCredentials(): void {
    const currentAuthType = this.currentAuthType;
    const { model, apiKey, baseUrl } = this._generationConfig;

    // Early return if missing required fields
    //
    // 日本語
    // 必須フィールドが欠けている場合は処理を終了します。
    if (!model || !currentAuthType || !apiKey || !baseUrl) {
      return;
    }

    // Check if model exists in registry - if so, don't create RuntimeModelSnapshot
    //
    // 日本語
    // モデルがレジストリにあるか確認し、ある場合は RuntimeModelSnapshot を作りません。
    if (this.modelRegistry.hasModel(currentAuthType, model, baseUrl)) {
      return;
    }

    // If we have an active snapshot, update it
    //
    // 日本語
    // 有効なスナップショットがあれば更新します。
    if (
      this.activeRuntimeModelSnapshotId &&
      this.runtimeModelSnapshots.has(this.activeRuntimeModelSnapshotId)
    ) {
      const snapshot = this.runtimeModelSnapshots.get(
        this.activeRuntimeModelSnapshotId,
      )!;

      // Update snapshot with current values (already verified to exist above)
      //
      // 日本語
      // 現在の値でスナップショットを更新します。値があることは上で確認済みです。
      snapshot.apiKey = apiKey;
      snapshot.baseUrl = baseUrl;
      snapshot.modelId = model;

      // Update ID if model changed
      //
      // 日本語
      // モデルが変わった場合は ID も更新します。
      const newSnapshotId = this.buildRuntimeModelSnapshotId(
        snapshot.authType,
        snapshot.modelId,
      );
      if (newSnapshotId !== snapshot.id) {
        this.runtimeModelSnapshots.delete(snapshot.id);
        snapshot.id = newSnapshotId;
        this.runtimeModelSnapshots.set(newSnapshotId, snapshot);
        this.activeRuntimeModelSnapshotId = newSnapshotId;
      }

      snapshot.createdAt = Date.now();
    } else {
      // Create new snapshot
      //
      // 日本語
      // 新しいスナップショットを作成します。
      this.detectAndCaptureRuntimeModel();
    }
  }

  /**
   * Clear configuration fields that were sourced from modelProviders.
   * This ensures provider config atomicity when user manually sets credentials.
   * Other layers (CLI, env, settings, defaults) will participate in resolve.
   *
   * 日本語
   * modelProviders から取得した設定フィールドを消去します。ユーザーが認証情報を手動設定したとき、プロバイダー設定が一部だけ残らないようにします。CLI、環境変数、設定ファイル、既定値は引き続き解決に使われます。
   */
  private clearProviderSourcedConfig(): void {
    for (const field of PROVIDER_SOURCED_FIELDS) {
      const source = this.generationConfigSources[field];
      if (source?.kind === 'modelProviders') {
        // Clear the value - let other layers resolve it
        //
        // 日本語
        // 値を消去し、他の設定層で解決できるようにします。
        delete (this._generationConfig as Record<string, unknown>)[field];
        delete this.generationConfigSources[field];
      }
    }
  }

  /**
   * Get whether strict model provider selection is enabled
   *
   * 日本語
   * モデルプロバイダーの厳密な選択が有効か確認します。
   */
  isStrictModelProviderSelection(): boolean {
    return this.strictModelProviderSelection;
  }

  /**
   * Reset strict model provider selection flag
   *
   * 日本語
   * モデルプロバイダーの厳密な選択を示すフラグをリセットします。
   */
  resetStrictModelProviderSelection(): void {
    this.strictModelProviderSelection = false;
  }

  /**
   * Check and consume the one-shot cached credentials flag
   *
   * 日本語
   * キャッシュ済みの認証情報を使う1回限りのフラグを確認し、消費します。
   */
  consumeRequireCachedCredentialsFlag(): boolean {
    const value = this.requireCachedQwenCredentialsOnce;
    this.requireCachedQwenCredentialsOnce = false;
    return value;
  }

  /**
   * Apply resolved model config to generation config
   *
   * 日本語
   * 解決したモデル設定を生成設定へ適用します。
   */
  private applyResolvedModelDefaults(model: ResolvedModelConfig): void {
    this.strictModelProviderSelection = true;
    this.currentRegistryBaseUrl = model.registryBaseUrl ?? null;
    // We're explicitly applying modelProvider defaults now, so manual overrides
    // should no longer block syncAfterAuthRefresh from applying provider defaults.
    //
    // 日本語
    // ここで modelProvider の既定値を明示的に適用するため、
    // syncAfterAuthRefresh がプロバイダーの既定値を適用するのを、手動の上書きで止める必要はありません。
    this.hasManualCredentials = false;

    this._generationConfig.model = model.id;
    this.generationConfigSources['model'] = {
      kind: 'modelProviders',
      authType: model.authType,
      modelId: model.id,
      detail: 'model.id',
    };

    // Clear credentials to avoid reusing previous model's API key
    //
    // 日本語
    // 前のモデルの API キーを再利用しないよう、認証情報を消去します。

    // For Qwen authentication, apiKey must be a placeholder. It will be dynamically
    // replaced when building requests. Do not preserve any previous key or read
    // from envKey.
    //
    // (OpenAI client instantiation requires an apiKey even though it will be
    // replaced later.)
    //
    // 日本語
    // Qwen 認証では apiKey に仮の値を使い、リクエストを組み立てる時点で
    // 動的に差し替えます。以前のキーを保持したり、
    // envKey の環境変数から読み取ったりしません。
    //
    // 後から置き換える場合も、OpenAI クライアントを生成するには
    // apiKey が必要です。
    if (
      this.currentAuthType === AuthType.QWEN_OAUTH ||
      this.currentAuthType === AuthType.QWEN_SUBSCRIPTION
    ) {
      this._generationConfig.apiKey =
        this.currentAuthType === AuthType.QWEN_SUBSCRIPTION
          ? QWEN_SUBSCRIPTION_TOKEN_PLACEHOLDER
          : 'QWEN_OAUTH_DYNAMIC_TOKEN';
      this.generationConfigSources['apiKey'] = {
        kind: 'computed',
        detail:
          this.currentAuthType === AuthType.QWEN_SUBSCRIPTION
            ? 'Qwen Subscription placeholder token'
            : 'Qwen OAuth placeholder token',
      };
      this._generationConfig.apiKeyEnvKey = undefined;
      delete this.generationConfigSources['apiKeyEnvKey'];
    } else {
      this._generationConfig.apiKey = undefined;
      this._generationConfig.apiKeyEnvKey = undefined;
    }

    // Read API key from environment variable if envKey is specified
    //
    // 日本語
    // envKey が指定されていれば、その環境変数から API キーを読み取ります。
    if (model.envKey !== undefined) {
      const apiKey = process.env[model.envKey];
      if (apiKey) {
        this._generationConfig.apiKey = apiKey;
        this.generationConfigSources['apiKey'] = {
          kind: 'env',
          envKey: model.envKey,
          via: {
            kind: 'modelProviders',
            authType: model.authType,
            modelId: model.id,
            detail: 'envKey',
          },
        };
      } else {
        debugLogger.debug(
          `No API key found for model "${model.id}": ` +
            `process.env["${model.envKey}"] is ${apiKey === '' ? 'empty string' : 'not set'}. ` +
            `Run /auth or set ${model.envKey} in your environment.`,
        );
      }
      this._generationConfig.apiKeyEnvKey = model.envKey;
      this.generationConfigSources['apiKeyEnvKey'] = {
        kind: 'modelProviders',
        authType: model.authType,
        modelId: model.id,
        detail: 'envKey',
      };
    }

    // Base URL
    //
    // 日本語
    // ベース URL の設定
    this._generationConfig.baseUrl = model.baseUrl;
    this.generationConfigSources['baseUrl'] = {
      kind: 'modelProviders',
      authType: model.authType,
      modelId: model.id,
      detail: 'baseUrl',
    };

    // Generation config: apply all fields from MODEL_GENERATION_CONFIG_FIELDS
    //
    // 日本語
    // 生成設定には MODEL_GENERATION_CONFIG_FIELDS のすべてのフィールドを適用します。
    const gc = model.generationConfig;
    for (const field of MODEL_GENERATION_CONFIG_FIELDS) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (this._generationConfig as any)[field] = gc[field];
      this.generationConfigSources[field] = {
        kind: 'modelProviders',
        authType: model.authType,
        modelId: model.id,
        detail: `generationConfig.${field}`,
      };
    }

    // contextWindowSize fallback: auto-detect from model when not set by provider
    //
    // 日本語
    // contextWindowSize のフォールバックです。プロバイダーが設定していなければ、モデルから自動検出します。
    if (gc.contextWindowSize === undefined) {
      this._generationConfig.contextWindowSize = tokenLimit(model.id, 'input');
      this.generationConfigSources['contextWindowSize'] = {
        kind: 'computed',
        detail: 'auto-detected from model',
      };
    }

    // modalities fallback: auto-detect from model when not set by provider
    //
    // 日本語
    // modalities のフォールバックです。プロバイダーが設定していなければ、モデルから自動検出します。
    if (gc.modalities === undefined) {
      this._generationConfig.modalities = defaultModalities(model.id);
      this.generationConfigSources['modalities'] = {
        kind: 'computed',
        detail: 'auto-detected from model',
      };
    }
  }

  /**
   * Check if model switch requires ContentGenerator refresh.
   *
   * Note: This method is ONLY called by switchModel() for same-authType model switches.
   * Cross-authType switches use switchModel(authType, modelId), which always requires full refresh.
   *
   * When this method is called:
   * - this.currentAuthType is already the target authType
   * - We're checking if switching between two models within the SAME authType needs refresh
   *
   * Examples:
   * - Qwen OAuth: coder-model switches (same authType, hot-update safe)
   * - OpenAI: model-a -> model-b with same envKey (same authType, hot-update safe)
   * - OpenAI: gpt-4 -> deepseek-chat with different envKey (same authType, needs refresh)
   *
   * Cross-authType scenarios:
   * - OpenAI -> Qwen OAuth: handled by switchModel(authType, modelId), always refreshes
   * - Qwen OAuth -> OpenAI: handled by switchModel(authType, modelId), always refreshes
   *
   * 日本語
   * モデルを切り替える際に ContentGenerator を更新する必要があるか確認します。
   * このメソッドを呼ぶのは、switchModel() が同じ authType 内でモデルを切り替える場合だけです。authType が変わる場合は switchModel(authType, modelId) で処理し、常に全体の更新が必要です。
   * 呼び出し時点で this.currentAuthType は切り替え後の authType です。同じ authType の2つのモデル間で、更新が必要か確認します。
   * - Qwen OAuth の coder-model の切り替えは同じ authType 内であり、稼働中に設定を更新できます。
   * - OpenAI の model-a から model-b への切り替えで envKey が同じなら、同じ authType 内なので稼働中に更新できます。
   * - OpenAI の gpt-4 から deepseek-chat への切り替えで envKey が異なる場合、同じ authType 内でも再作成が必要です。
   * OpenAI と Qwen OAuth の間の切り替えは、どちら向きも switchModel(authType, modelId) が処理し、常に全体を更新します。
   */
  private checkRequiresRefresh(previousModelId: string): boolean {
    // Defensive: this method is only called after switchModel() sets currentAuthType,
    // but keep type safety for any future callsites.
    //
    // 日本語
    // 呼び出されるのは switchModel() が currentAuthType を設定した後だけですが、
    // 将来の呼び出し箇所のために型の安全性を維持します。
    const authType = this.currentAuthType;
    if (!authType) {
      return true;
    }

    // For Qwen OAuth, model switches within the same authType can always be hot-updated
    // (coder-model supports vision capabilities and doesn't require ContentGenerator recreation)
    //
    // 日本語
    // Qwen OAuth では、同じ authType 内なら常に稼働中にモデルの設定を更新できます。
    // coder-model は視覚入力に対応しており、ContentGenerator を作り直す必要がないためです。
    if (authType === AuthType.QWEN_OAUTH) {
      return false;
    }

    // Get previous and current model configs.
    // Use current baseUrl to disambiguate when multiple models share the same id.
    //
    // 日本語
    // 切り替え前と現在のモデルの設定を取得します。
    // 同じ ID のモデルが複数ある場合、現在の baseUrl で区別します。
    const currentModel = this.modelRegistry.getModel(
      authType,
      this._generationConfig.model || '',
      this._generationConfig.baseUrl || undefined,
    );
    const previousModel = this.modelRegistry.getModel(
      authType,
      previousModelId,
    );

    // If either model is not in registry, require refresh to be safe
    //
    // 日本語
    // どちらかのモデルがレジストリにない場合は、安全のため更新を必須にします。
    if (!previousModel || !currentModel) {
      return true;
    }

    // Check if critical fields changed that require ContentGenerator recreation
    //
    // 日本語
    // ContentGenerator の再作成を要する重要なフィールドが変わったか確認します。
    const criticalFieldsChanged =
      previousModel.envKey !== currentModel.envKey ||
      previousModel.baseUrl !== currentModel.baseUrl;

    if (criticalFieldsChanged) {
      return true;
    }

    // For other auth types with strict model provider selection,
    // if no critical fields changed, we can still hot-update
    // (e.g., switching between two OpenAI models with same envKey and baseUrl)
    //
    // 日本語
    // モデルプロバイダーの厳密な選択を使う、その他の認証方式では、
    // 重要なフィールドが変わらなければ稼働中に設定を更新できます。
    // たとえば、同じ envKey と baseUrl の2つの OpenAI モデル間の切り替えが該当します。
    return false;
  }

  /**
   * Sync state after auth refresh with fallback strategy:
   * 1. If modelId can be found in modelRegistry, use the config from modelRegistry.
   * 2. Otherwise, if existing credentials exist in resolved generationConfig from other sources
   *    (not modelProviders), preserve them and update authType/modelId only.
   * 3. Otherwise, fall back to default model for the authType.
   * 4. If no default is available, leave the generationConfig incomplete and let
   *    resolveContentGeneratorConfigWithSources throw exceptions as expected.
   *
   * 日本語
   * 認証を更新した後、次の優先順位で状態を同期します。
   * 1. modelId が modelRegistry にあれば、modelRegistry の設定を使います。
   * 2. そうでなければ、解決済みの generationConfig に modelProviders 以外から得た認証情報がある場合、その認証情報を維持し、authType と modelId だけを更新します。
   * 3. どちらにも該当しなければ、authType の既定モデルを使います。
   * 4. 既定モデルがなければ generationConfig を不完全な状態のままにし、resolveContentGeneratorConfigWithSources が想定どおり例外を返せるようにします。
   */
  syncAfterAuthRefresh(
    authType: AuthType,
    modelId?: string,
    providerBaseUrlOverride?: string,
  ): void {
    const previousAuthType = this.currentAuthType;

    // Step 1: If modelId exists in registry, always use config from modelRegistry
    // Manual credentials won't have a modelId that matches a provider model (the /auth provider-setup flow prevents it),
    // so if modelId exists in registry, we should always use provider config.
    // This handles provider switching even within the same authType.
    // Prefer exact match (id+baseUrl) when the current baseUrl was set by a
    // model provider switch; fall back to any model with the same id.
    //
    // 日本語
    // 手順1。modelId がレジストリにあれば、常に modelRegistry の設定を使います。
    // /auth のプロバイダー設定フローで防いでいるため、手動の認証情報にプロバイダーのモデルと一致する modelId は付きません。
    // したがって、modelId がレジストリにあれば、常にプロバイダーの設定を使います。
    // 同じ authType 内でのプロバイダー切り替えにも対応します。
    // 現在の baseUrl がモデルプロバイダーの切り替えで設定された場合は、ID と baseUrl の完全一致を優先します。
    // 見つからなければ、同じ ID の任意のモデルを使います。
    const providerBaseUrl =
      providerBaseUrlOverride ??
      (previousAuthType === authType &&
      this.currentRegistryBaseUrl !== undefined
        ? this.currentRegistryBaseUrl
        : this.generationConfigSources['baseUrl']?.kind === 'modelProviders'
          ? this._generationConfig.baseUrl
          : undefined);
    const wasRegistered =
      (authType === AuthType.USE_OPENAI ||
        authType === AuthType.USE_OPENAI_RESPONSES) &&
      previousAuthType === authType &&
      this.currentRegistryBaseUrl !== undefined &&
      modelId === this._generationConfig.model;
    const resolved = modelId
      ? (this.modelRegistry.getModel(authType, modelId, providerBaseUrl) ??
        this.modelRegistry.getModel(authType, modelId))
      : undefined;
    if (wasRegistered && !resolved) {
      throw new Error(
        `Model '${modelId}' is no longer configured for authType '${authType}'. Select an available model.`,
      );
    }
    if (resolved?.imageOnly || resolved?.voiceOnly || resolved?.realtimeOnly) {
      throw new Error(
        `${resolved.imageOnly ? 'Image' : resolved.voiceOnly ? 'Voice' : 'Realtime'}-only model '${modelId}' cannot be used as the primary model`,
      );
    }

    this.strictModelProviderSelection = false;
    this.currentAuthType = authType;
    if (resolved) {
      // When authType and modelId haven't changed (startup/restart scenario),
      // the current apiKey was already correctly resolved by
      // resolveCliGenerationConfig. Save it so we can restore it if
      // applyResolvedModelDefaults clears it (i.e. process.env[envKey] is
      // absent). For cross-provider switches (different modelId), we must
      // NOT preserve the previous key — it may belong to a different
      // service. Also detect hot-reload scenarios where the provider
      // config changed in place (same modelId, different envKey/baseUrl)
      // by comparing fields that applyResolvedModelDefaults sets. Use
      // baseUrl source === 'modelProviders' as the "has been applied"
      // signal — it covers both envKey and no-envKey models, and avoids
      // false positives when startup baseUrl differs from registry
      // default. (See #3417)
      //
      // 日本語
      // 起動や再起動など、authType と modelId が変わっていない場合、
      // 現在の apiKey は resolveCliGenerationConfig ですでに
      // 正しく解決されています。process.env[envKey] がなく、
      // applyResolvedModelDefaults が apiKey を消去した場合に復元できるよう、保持します。
      // 異なる modelId へのプロバイダー切り替えでは、以前のキーは
      // 別のサービスのものかもしれないため、保持しません。
      // プロバイダー設定がその場で読み直された場合も、modelId が同じでも
      // envKey や baseUrl が異なる可能性があるため、
      // applyResolvedModelDefaults が設定するフィールドを比較して検出します。
      // baseUrl の出所が 'modelProviders' であることを、適用済みの印にします。
      // envKey の有無の両方に対応でき、起動時の baseUrl がレジストリの
      // 既定値と異なる場合の誤検出を避けられます。
      // #3417 を参照してください。
      const hasBeenApplied =
        this.generationConfigSources['baseUrl']?.kind === 'modelProviders';
      const isProviderChanged =
        hasBeenApplied &&
        (this._generationConfig.apiKeyEnvKey !== resolved.envKey ||
          this._generationConfig.baseUrl !== resolved.baseUrl);
      const isUnchanged =
        previousAuthType === authType &&
        this._generationConfig.model === modelId &&
        !isProviderChanged;
      const savedApiKey = isUnchanged
        ? this._generationConfig.apiKey
        : undefined;
      const savedApiKeySource = isUnchanged
        ? this.generationConfigSources['apiKey']
          ? { ...this.generationConfigSources['apiKey'] }
          : undefined
        : undefined;
      const baseUrlSource = this.generationConfigSources['baseUrl'];
      const shouldPreserveResolvedBaseUrl =
        isUnchanged &&
        !!this._generationConfig.baseUrl &&
        (baseUrlSource?.kind === 'cli' ||
          baseUrlSource?.kind === 'env' ||
          baseUrlSource?.kind === 'settings');
      const savedBaseUrl = shouldPreserveResolvedBaseUrl
        ? this._generationConfig.baseUrl
        : undefined;
      const savedBaseUrlSource = shouldPreserveResolvedBaseUrl
        ? baseUrlSource
          ? { ...baseUrlSource }
          : undefined
        : undefined;

      this.applyResolvedModelDefaults(resolved);

      // Restore the previously-resolved apiKey if applyResolvedModelDefaults
      // cleared it (env var not found) and this is the same model.
      //
      // 日本語
      // applyResolvedModelDefaults が環境変数を見つけられず apiKey を消去した場合は、
      // 同じモデルであることを確認して、解決済みの apiKey を復元します。
      if (isUnchanged && !this._generationConfig.apiKey && savedApiKey) {
        this._generationConfig.apiKey = savedApiKey;
        if (savedApiKeySource) {
          this.generationConfigSources['apiKey'] = savedApiKeySource;
        }
      }
      if (savedBaseUrl) {
        this._generationConfig.baseUrl = savedBaseUrl;
        if (savedBaseUrlSource) {
          this.generationConfigSources['baseUrl'] = savedBaseUrlSource;
        }
      }

      this.strictModelProviderSelection = true;
      // Clear active runtime model snapshot since we're now using a registry model
      //
      // 日本語
      // レジストリのモデルに切り替えたので、実行時のモデルのスナップショットの指定を解除します。
      this.activeRuntimeModelSnapshotId = undefined;
      return;
    }

    // Step 2: Check if there are existing credentials from other sources (not modelProviders)
    //
    // 日本語
    // 手順2。modelProviders 以外から得た認証情報があるか確認します。
    const apiKeySource = this.generationConfigSources['apiKey'];
    const baseUrlSource = this.generationConfigSources['baseUrl'];
    const hasExistingCredentials =
      (this._generationConfig.apiKey &&
        apiKeySource?.kind !== 'modelProviders') ||
      (this._generationConfig.baseUrl &&
        baseUrlSource?.kind !== 'modelProviders');

    // Only preserve credentials if:
    // 1. AuthType hasn't changed (credentials are authType-specific), AND
    // 2. The modelId doesn't exist in the registry (if it did, we would have used provider config in Step 1), AND
    // 3. Either:
    //    a. We have manual credentials (set via updateCredentials), OR
    //    b. We have existing credentials
    // Note: Even if authType hasn't changed, switching to a different provider model (that exists in registry)
    // will use provider config (Step 1), not preserve old credentials. This ensures credentials change when
    // switching providers, independent of authType changes.
    //
    // 日本語
    // 次の条件をすべて満たす場合だけ、認証情報を維持します。
    // 1. authType が変わっていないこと。認証情報は authType に固有です。
    // 2. modelId がレジストリにないこと。あれば手順1でプロバイダーの設定を使います。
    // 3. 次のいずれかを満たすこと。
    // a. updateCredentials で設定した手動の認証情報がある。
    // b. 既存の認証情報がある。
    // authType が同じでも、レジストリにある別のプロバイダーのモデルに切り替える場合は、
    // 手順1のプロバイダー設定を適用し、古い認証情報は維持しません。
    // こうすることで、authType が変わらなくても、プロバイダーの切り替えに合わせて認証情報が変わります。
    const isAuthTypeChange = previousAuthType !== authType;
    const shouldPreserveCredentials =
      !isAuthTypeChange &&
      (modelId === undefined ||
        !this.modelRegistry.hasModel(authType, modelId)) &&
      (this.hasManualCredentials || hasExistingCredentials);

    if (shouldPreserveCredentials) {
      this.currentRegistryBaseUrl = undefined;
      // Preserve existing credentials, just update authType and modelId if provided
      //
      // 日本語
      // 既存の認証情報を維持し、値が渡されていれば authType と modelId だけを更新します。
      if (modelId) {
        this._generationConfig.model = modelId;
        if (!this.generationConfigSources['model']) {
          this.generationConfigSources['model'] = {
            kind: 'programmatic',
            detail: 'auth refresh (preserved credentials)',
          };
        }
      }
      return;
    }

    // Step 3: Fall back to default model for the authType
    //
    // 日本語
    // 手順3。authType の既定のモデルにフォールバックします。
    const defaultModel =
      this.modelRegistry.getDefaultModelForAuthType(authType);
    if (defaultModel) {
      this.applyResolvedModelDefaults(defaultModel);
      // Clear active runtime model snapshot since we're now using a registry model
      //
      // 日本語
      // レジストリのモデルに切り替えたので、実行時のモデルのスナップショットの指定を解除します。
      this.activeRuntimeModelSnapshotId = undefined;
      return;
    }

    // Step 4: No default available - leave generationConfig incomplete
    // resolveContentGeneratorConfigWithSources will throw exceptions as expected
    //
    // 日本語
    // 手順4。既定モデルがないので、generationConfig を不完全なままにします。
    // resolveContentGeneratorConfigWithSources が想定どおり例外を返します。
    if (modelId) {
      this.currentRegistryBaseUrl = undefined;
      this._generationConfig.model = modelId;
      if (!this.generationConfigSources['model']) {
        this.generationConfigSources['model'] = {
          kind: 'programmatic',
          detail: 'auth refresh (no default model)',
        };
      }
    }
  }

  /**
   * Update callback for model changes
   *
   * 日本語
   * モデル変更時のコールバックを更新します。
   */
  setOnModelChange(callback: OnModelChangeCallback): void {
    this.onModelChange = callback;
  }

  /**
   * Detect and capture RuntimeModelSnapshot during initialization.
   *
   * Checks if the current configuration represents a runtime model (not from
   * modelProviders registry) and captures it as a RuntimeModelSnapshot.
   *
   * This enables runtime models to persist across sessions and appear in model lists.
   *
   *
   * 日本語
   * 初期化中に RuntimeModelSnapshot の対象を検出し、スナップショットを取ります。現在の設定が modelProviders のレジストリにない実行時のモデルを表す場合、その設定を RuntimeModelSnapshot として保持します。これにより実行時のモデルをセッションをまたいで保持し、モデル一覧に表示できます。
   * @returns Created snapshot ID, or undefined if current config is a registry model
   *
   * 作成したスナップショットの ID。現在の設定がレジストリのモデルなら undefined
   */
  detectAndCaptureRuntimeModel(): string | undefined {
    const {
      model: currentModel,
      apiKey,
      baseUrl,
      apiKeyEnvKey,
      ...generationConfig
    } = this._generationConfig;
    const currentAuthType = this.currentAuthType;

    if (!currentModel || !currentAuthType) {
      return undefined;
    }

    // Check if model exists in registry - if so, it's not a runtime model
    //
    // 日本語
    // モデルがレジストリにあるか確認します。ある場合は実行時に設定したモデルとして扱いません。
    if (this.modelRegistry.hasModel(currentAuthType, currentModel, baseUrl)) {
      // Current is a registry model, clear any previous RuntimeModelSnapshot for this authType
      //
      // 日本語
      // 現在はレジストリのモデルなので、この authType の以前の RuntimeModelSnapshot を消去します。
      this.clearRuntimeModelSnapshotForAuthType(currentAuthType);
      return undefined;
    }

    // Check if we have valid credentials (apiKey + baseUrl)
    //
    // 日本語
    // 有効な認証情報（apiKey と baseUrl）が揃っているか確認します。
    const hasValidCredentials =
      this._generationConfig.apiKey && this._generationConfig.baseUrl;

    if (!hasValidCredentials) {
      return undefined;
    }

    // Create or update RuntimeModelSnapshot
    //
    // 日本語
    // RuntimeModelSnapshot を作成または更新します。
    const snapshotId = this.buildRuntimeModelSnapshotId(
      currentAuthType,
      currentModel,
    );
    const snapshot: RuntimeModelSnapshot = {
      id: snapshotId,
      authType: currentAuthType,
      modelId: currentModel,
      apiKey,
      baseUrl,
      apiKeyEnvKey,
      generationConfig,
      sources: { ...this.generationConfigSources },
      createdAt: Date.now(),
    };

    this.runtimeModelSnapshots.set(snapshotId, snapshot);
    this.activeRuntimeModelSnapshotId = snapshotId;
    this.currentRegistryBaseUrl = undefined;

    // Enforce per-authType limit
    //
    // 日本語
    // authType ごとの上限を適用します。
    this.cleanupOldRuntimeModelSnapshots();

    return snapshotId;
  }

  /**
   * Get the currently active RuntimeModelSnapshot.
   *
   *
   * 日本語
   * 現在有効な RuntimeModelSnapshot を取得します。
   * @returns The active RuntimeModelSnapshot, or undefined if no runtime model is active
   *
   * 有効な RuntimeModelSnapshot。実行時のモデルが有効でなければ undefined
   */
  getActiveRuntimeModelSnapshot(): RuntimeModelSnapshot | undefined {
    if (!this.activeRuntimeModelSnapshotId) {
      return undefined;
    }
    return this.runtimeModelSnapshots.get(this.activeRuntimeModelSnapshotId);
  }

  /**
   * Get the ID of the currently active RuntimeModelSnapshot.
   *
   *
   * 日本語
   * 現在有効な RuntimeModelSnapshot の ID を取得します。
   * @returns The active snapshot ID, or undefined if no runtime model is active
   *
   * 有効なスナップショットの ID。実行時のモデルが有効でなければ undefined
   */
  getActiveRuntimeModelSnapshotId(): string | undefined {
    return this.activeRuntimeModelSnapshotId;
  }

  /**
   * Switch to a RuntimeModelSnapshot.
   *
   * Applies the configuration from a previously captured RuntimeModelSnapshot.
   * Uses state rollback pattern: creates a state snapshot before switching and
   * restores it on error.
   *
   *
   * 日本語
   * RuntimeModelSnapshot に切り替えます。保存済みの RuntimeModelSnapshot の設定を適用します。切り替え前に状態のスナップショットを作り、エラー時に復元します。
   * @param snapshotId - The ID of the RuntimeModelSnapshot to switch to
   *
   * 切り替え先の RuntimeModelSnapshot の ID
   */
  async switchToRuntimeModel(
    snapshotId: string,
    initializeIfNeeded?: boolean,
  ): Promise<void> {
    const runtimeModelSnapshot = this.runtimeModelSnapshots.get(snapshotId);
    if (!runtimeModelSnapshot) {
      throw new Error(`Runtime model snapshot '${snapshotId}' not found`);
    }

    const rollbackSnapshot = this.createStateSnapshotForRollback();

    try {
      const isAuthTypeChange =
        runtimeModelSnapshot.authType !== this.currentAuthType;
      this.currentAuthType = runtimeModelSnapshot.authType;
      this.activeRuntimeModelSnapshotId = snapshotId;
      this.currentRegistryBaseUrl = undefined;

      // Apply runtime configuration
      //
      // 日本語
      // 実行時の設定を適用します。
      this.strictModelProviderSelection = false;
      this.hasManualCredentials = true; // Mark as manual to prevent provider override（プロバイダーによる上書きを防ぐため、手動設定として印を付けます。）

      this._generationConfig.model = runtimeModelSnapshot.modelId;
      this.generationConfigSources['model'] = {
        kind: 'programmatic',
        detail: 'runtimeModelSwitch',
      };

      if (runtimeModelSnapshot.apiKey) {
        this._generationConfig.apiKey = runtimeModelSnapshot.apiKey;
        this.generationConfigSources['apiKey'] = runtimeModelSnapshot.sources[
          'apiKey'
        ] || {
          kind: 'programmatic',
          detail: 'runtimeModelSwitch',
        };
      }

      if (runtimeModelSnapshot.baseUrl) {
        this._generationConfig.baseUrl = runtimeModelSnapshot.baseUrl;
        this.generationConfigSources['baseUrl'] = runtimeModelSnapshot.sources[
          'baseUrl'
        ] || {
          kind: 'programmatic',
          detail: 'runtimeModelSwitch',
        };
      }

      if (runtimeModelSnapshot.apiKeyEnvKey) {
        this._generationConfig.apiKeyEnvKey = runtimeModelSnapshot.apiKeyEnvKey;
      }

      // Apply generation config
      //
      // 日本語
      // 生成設定を適用します。
      if (runtimeModelSnapshot.generationConfig) {
        Object.assign(
          this._generationConfig,
          runtimeModelSnapshot.generationConfig,
        );
      }

      const requiresRefresh = isAuthTypeChange;

      if (this.onModelChange) {
        await this.onModelChange(
          runtimeModelSnapshot.authType,
          requiresRefresh,
          initializeIfNeeded,
        );
      }
    } catch (error) {
      this.rollbackToStateSnapshot(rollbackSnapshot);
      throw error;
    }
  }

  /**
   * Get the active RuntimeModelSnapshot as an AvailableModel option.
   *
   * Converts the active RuntimeModelSnapshot to an AvailableModel format for display
   * in model lists. Returns undefined if no runtime model is active.
   *
   *
   * 日本語
   * 有効な RuntimeModelSnapshot を AvailableModel の選択肢として取得します。モデル一覧に表示できるように、RuntimeModelSnapshot を AvailableModel 形式に変換します。有効な実行時のモデルがなければ undefined を返します。
   * @returns The runtime model as an AvailableModel option, or undefined
   *
   * AvailableModel の選択肢にした実行時のモデル、または undefined
   */
  private getRuntimeModelOption(): AvailableModel | undefined {
    const snapshot = this.getActiveRuntimeModelSnapshot();
    if (!snapshot) {
      return undefined;
    }

    return {
      id: snapshot.modelId,
      label: snapshot.modelId,
      authType: snapshot.authType,
      /**
       * `isVision` is for automatic switching of qwen-oauth vision model.
       * Runtime models are basically specified via CLI arguments, env variables,
       * or settings for other auth types.
       *
       * 日本語
       * `isVision` は qwen-oauth の視覚モデルへ自動で切り替えるための指定です。他の認証方式では、実行時のモデルは基本的に CLI 引数、環境変数、設定ファイルで指定します。
       */
      isVision: false,
      contextWindowSize: snapshot.generationConfig?.contextWindowSize,
      isRuntimeModel: true,
      runtimeSnapshotId: snapshot.id,
    };
  }

  /**
   * Clear all RuntimeModelSnapshots for a specific authType.
   *
   * Removes all RuntimeModelSnapshots associated with the given authType.
   * Called when switching to a registry model to avoid stale RuntimeModelSnapshots.
   *
   *
   * 日本語
   * 指定された authType の RuntimeModelSnapshot をすべて消去します。指定の authType に紐付く項目をすべて削除します。レジストリのモデルへ切り替えたとき、古い RuntimeModelSnapshot が残らないように呼び出します。
   * @param authType - The authType whose snapshots should be cleared
   *
   * スナップショットを消去する authType
   */
  private clearRuntimeModelSnapshotForAuthType(authType: AuthType): void {
    for (const [id, snapshot] of this.runtimeModelSnapshots.entries()) {
      if (snapshot.authType === authType) {
        this.runtimeModelSnapshots.delete(id);
        if (this.activeRuntimeModelSnapshotId === id) {
          this.activeRuntimeModelSnapshotId = undefined;
        }
      }
    }
  }

  /**
   * Cleanup old RuntimeModelSnapshots to enforce per-authType limit.
   *
   * Keeps only the latest RuntimeModelSnapshot for each authType.
   * Older snapshots are removed to prevent unbounded growth.
   *
   * 日本語
   * authType ごとの上限を守るため、古い RuntimeModelSnapshot を削除します。各 authType で最新の RuntimeModelSnapshot だけを保持し、無制限に増えないようにします。
   */
  private cleanupOldRuntimeModelSnapshots(): void {
    const snapshotsByAuthType = new Map<AuthType, RuntimeModelSnapshot>();

    for (const snapshot of this.runtimeModelSnapshots.values()) {
      const existing = snapshotsByAuthType.get(snapshot.authType);
      if (!existing || snapshot.createdAt > existing.createdAt) {
        snapshotsByAuthType.set(snapshot.authType, snapshot);
      }
    }

    this.runtimeModelSnapshots.clear();
    for (const snapshot of snapshotsByAuthType.values()) {
      this.runtimeModelSnapshots.set(snapshot.id, snapshot);
    }

    // Update active snapshot ID if it was removed
    //
    // 日本語
    // 有効なスナップショットを削除した場合は、その ID を更新します。
    if (
      this.activeRuntimeModelSnapshotId &&
      !this.runtimeModelSnapshots.has(this.activeRuntimeModelSnapshotId)
    ) {
      this.activeRuntimeModelSnapshotId = undefined;
    }
  }

  /**
   * Reload model providers configuration at runtime.
   * This enables hot-reloading of modelProviders settings without restarting the CLI.
   *
   *
   * 日本語
   * 実行中にモデルプロバイダーの設定を再読み込みします。CLI を再起動せずに modelProviders の設定を再読み込みできます。
   * @param modelProvidersConfig - The updated model providers configuration
   *
   * 更新されたモデルプロバイダー設定
   * @param providerProtocolConfig - Updated provider->protocol map; `undefined`
   *   preserves the existing map (see {@link ModelRegistry.reloadModels}).
   *
   * 更新されたプロバイダーとプロトコルの対応表です。`undefined` の場合は現在の対応表を維持します（{@link ModelRegistry.reloadModels} を参照）。
   */
  reloadModelProvidersConfig(
    modelProvidersConfig?: ModelProvidersConfig,
    providerProtocolConfig?: ProviderProtocolConfig,
  ): void {
    this.modelRegistry.reloadModels(
      modelProvidersConfig,
      providerProtocolConfig,
    );
  }

  /** The raw providers config the registry was last built from. （レジストリを最後に組み立てたときの、加工前のプロバイダー設定です。） */
  getModelProvidersConfig(): ModelProvidersConfig | undefined {
    return this.modelRegistry.getModelProvidersConfig();
  }

  getProviderProtocolConfig(): ProviderProtocolConfig {
    return this.modelRegistry.getProviderProtocolConfig();
  }
}
