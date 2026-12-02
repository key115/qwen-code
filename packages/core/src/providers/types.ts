/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AuthType, InputModalities } from '../core/contentGenerator.js';
import type {
  ModelWireApi,
  ModelCapabilities,
  ModelConfig,
  ModelProvidersConfig,
  ProviderProtocolConfig,
} from '../models/types.js';

// Re-export for convenience
//
// 日本語
// 利便性のために再エクスポートします。
export type ProviderModelConfig = ModelConfig;

// ---------------------------------------------------------------------------
// Provider Config — declarative provider definition
// ---------------------------------------------------------------------------
//
// 日本語
// プロバイダーを宣言的に定義する設定

export type ProviderId = string;

export interface ModelSpec {
  id: string;
  capabilities?: ModelCapabilities;
  contextWindowSize?: number;
  enableThinking?: boolean;
  thinkingMandatory?: boolean;
  modalities?: InputModalities;
  description?: string;
  supportsImageGeneration?: boolean;
  imageOnly?: boolean;
}

export interface BaseUrlOption {
  id: string;
  label: string;
  url: string;
  documentationUrl?: string;
  apiKeyUrl?: string;
}

export interface ProviderConfig {
  id: string;
  label: string;
  description: string;

  /** Always fixed for current providers. （現在のプロバイダーでは常に固定です。） */
  protocol: AuthType;

  /**
   * - `string`            → fixed, skip UI step
   * - `BaseUrlOption[]`   → show option selector
   * - `undefined`         → user types freely (custom provider)
   *
   * 日本語
   * - `string` は固定値なので UI の手順を飛ばします。
   * - `BaseUrlOption[]` は選択肢を表示します。
   * - `undefined` はユーザーが自由に入力します（カスタムプロバイダー）。
   */
  baseUrl?: string | BaseUrlOption[];

  /** Environment variable key, or a function to generate one. （環境変数名、またはそれを生成する関数です。） */
  envKey: string | ((protocol: AuthType, baseUrl: string) => string);

  /**
   * - `ModelSpec[]`  → model definitions with optional per-model metadata
   * - `undefined`    → user must type all model IDs (custom provider)
   *
   * 日本語
   * - `ModelSpec[]` はモデル定義です。モデルごとのメタデータを任意で持ちます。
   * - `undefined` の場合、ユーザーがすべてのモデル ID を入力します（カスタムプロバイダー）。
   */
  models?: ModelSpec[];

  /**
   * Whether the user can add/remove models in the setup UI.
   * - `true`  → show model editing step; known IDs inherit their ModelSpec metadata
   * - `false` → skip model step; use models as-is
   * Defaults to `false` when `models` is set, ignored when `models` is `undefined`.
   *
   * 日本語
   * 設定画面でユーザーがモデルを追加または削除できるかを決めます。
   * - `true` の場合はモデルの編集手順を表示し、既知の ID は対応する ModelSpec のメタデータを引き継ぎます。
   * - `false` の場合はモデルの手順を飛ばし、指定されたモデルをそのまま使います。
   * `models` が設定されている場合の既定値は `false` です。`models` が `undefined` の場合はこの指定を無視します。
   */
  modelsEditable?: boolean;

  /** Load the account's current model recommendations from `/models`. （アカウントで現在推奨されているモデルを `/models` から読み込みます。） */
  supportsModelDiscovery?: boolean;

  /** Display name prefix for model entries, or a function of baseUrl. （モデル項目の表示名に付ける接頭辞、または baseUrl からそれを求める関数です。） */
  modelNamePrefix: string | ((baseUrl: string) => string);

  /**
   * Protocol options for manual selection (custom provider only).
   * If provided with >1 entry, shows a protocol selection step.
   *
   * 日本語
   * 手動選択用のプロトコルの候補です。カスタムプロバイダーに限ります。候補を2つ以上指定すると、プロトコルを選ぶ手順を表示します。
   */
  protocolOptions?: AuthType[];

  /** Show advanced config step (thinking, modalities). （思考やモダリティーの詳細設定の手順を表示します。） */
  showAdvancedConfig?: boolean;

  /** Validate the API key before submission. （送信前に API キーを検証します。） */
  validateApiKey?: (key: string, baseUrl: string) => string | null;

  /** API key input placeholder. （API キー入力欄のプレースホルダーです。） */
  apiKeyPlaceholder?: string;

  /**
   * Custom HTTP headers to send with every request to this provider.
   * Used for attribution headers (e.g. `HTTP-Referer`, `X-Title`) that
   * gateways like OpenRouter and Requesty expect. Merged into each model's
   * `generationConfig.customHeaders` at install time.
   *
   * 日本語
   * このプロバイダーへの全リクエストに含めるカスタム HTTP ヘッダーです。OpenRouter や Requesty などのゲートウェイが期待する、呼び出し元の識別用ヘッダー（`HTTP-Referer`、`X-Title` など）に使います。インストール時に各モデルの `generationConfig.customHeaders` にマージします。
   */
  customHeaders?: Record<string, string>;

  /** Documentation URL for the provider. （プロバイダーの文書の URL） */
  documentationUrl?: string | ((baseUrl: string) => string);

  /**
   * Custom ownership check — identifies models belonging to this provider.
   * Auto-derived from `envKey` (string) + `modelNamePrefix` (string) when omitted.
   * Only needed for providers with function-typed envKey/prefix or non-standard logic.
   *
   * 日本語
   * モデルがこのプロバイダーに属するかを独自に判定します。省略した場合は、文字列の `envKey` と `modelNamePrefix` から自動で求めます。envKey や接頭辞が関数型のプロバイダー、または独自の判定を使うプロバイダーだけに必要です。
   */
  ownsModel?: (model: ProviderModelConfig) => boolean;

  /**
   * Install-time merge behavior. When true, installs replace only incoming
   * model identities (id + baseUrl) instead of every model matched by
   * ownsModel. Useful for user-defined providers where multiple endpoints and
   * model IDs can coexist under one provider config.
   *
   * 日本語
   * インストール時のマージ方法です。true の場合は、ownsModel に一致する全モデルを置き換えず、受け取るモデルと識別情報（ID と baseUrl）が一致する項目だけを置き換えます。1つのプロバイダー設定に複数のエンドポイントとモデル ID を共存させられる、ユーザー定義のプロバイダーで使います。
   */
  mergeModelsByIdentity?: boolean;

  /**
   * Built-in `web_search` backend this provider can serve with the same
   * credentials as the main model, letting the tool register without any
   * `tools.webSearch` configuration.
   *
   * For a preset that pins its base URL, absence vetoes automatic activation.
   * Custom and unmatched endpoints carry no preset-level knowledge and still
   * pass through the automatic DashScope host check. Explicit configuration
   * requires a search model; an env-declared backend also requires that model.
   *
   * 日本語
   * メインモデルと同じ認証情報でこのプロバイダーが提供できる、組み込みの `web_search` 用バックエンドです。ツールを登録するために `tools.webSearch` を設定する必要がありません。
   * ベース URL を固定したプリセットでこの値がない場合は、自動で有効にしません。カスタムの接続先や既知のプリセットに一致しない接続先については、プリセットの情報がないため、引き続き DashScope ホストの自動確認を行います。明示的な設定でも環境変数でバックエンドを指定した場合でも、その検索モデルが必要です。
   */
  webSearch?: { backend: 'dashscope' };

  /**
   * UI grouping hint — used by AuthDialog to organize providers into sections.
   * Providers with the same `uiGroup` appear together under a shared heading.
   *
   * 日本語
   * AuthDialog がプロバイダーをセクションごとに整理するための分類です。同じ `uiGroup` のプロバイダーは同じ見出しに表示されます。
   */
  uiGroup?: string;

  /** Step label overrides for the UI. （UI の手順のラベルの上書き） */
  uiLabels?: {
    flowTitle?: string;
    baseUrlStepTitle?: string;
  };
}

// ---------------------------------------------------------------------------
// Provider Setup Inputs — collected from user during setup wizard
// ---------------------------------------------------------------------------
//
// 日本語
// プロバイダーの設定ウィザードでユーザーから受け取る入力値

export interface ProviderSetupInputs {
  /** Override protocol (only for custom provider). Defaults to config.protocol. （プロトコルを上書きします。カスタムプロバイダーに限り、既定は config.protocol です。） */
  protocol?: AuthType;
  wireApi?: ModelWireApi;
  baseUrl: string;
  apiKey: string;
  modelIds: string[];
  /** Pre-built model configs (e.g. OpenRouter fetches models from API). Overrides modelIds. （事前に組み立てたモデル設定です。OpenRouter は API からモデルを取得する一例です。modelIds より優先されます。） */
  prebuiltModels?: ProviderModelConfig[];
  advancedConfig?: {
    /** Replace all advanced form controls; omitted fields otherwise stay unchanged. （詳細フォームのすべての設定項目を置き換えます。この指定がなければ、省略したフィールドは保持します。） */
    replaceExisting?: boolean;
    purpose?: 'image' | 'voice';
    enableThinking?: boolean;
    multimodal?: InputModalities;
    contextWindowSize?: number;
    maxTokens?: number;
  };
}

// ---------------------------------------------------------------------------
// Provider Install Plan — output of buildInstallPlan
// ---------------------------------------------------------------------------
//
// 日本語
// buildInstallPlan が生成するプロバイダーのインストール計画

export interface ProviderModelProvidersPatch {
  authType: AuthType;
  models: ProviderModelConfig[];
  mergeStrategy: 'prepend-and-remove-owned' | 'replace-owned' | 'append';
  ownsModel?: (model: ProviderModelConfig) => boolean;
}

/**
 * Arbitrary key-value metadata to persist alongside a provider install.
 * Each top-level key becomes a settings path prefix (e.g. `codingPlan.version`).
 * A field value of `undefined` deletes the persisted key — settings adapters
 * treat `undefined` as unset — used to retire metadata a previous install
 * recorded when the current install's shape cannot be version-tracked.
 *
 * 日本語
 * プロバイダーのインストールに合わせて保存する任意のキーと値のメタデータです。各最上位キーは `codingPlan.version` のような設定パスの接頭辞になります。`undefined` は設定アダプターで未設定として扱われ、保存済みのキーを削除します。現在のインストールの形式でバージョンを追跡できない場合に、以前のインストールで記録したメタデータを取り除くために使います。
 */
export type ProviderInstallState = Record<
  string,
  Record<string, string | string[] | undefined>
>;

export interface ProviderInstallPlan {
  providerId: ProviderId;
  authType: AuthType;
  env?: Record<string, string>;
  legacyCredentials?: {
    apiKey?: string;
    baseUrl?: string;
  };
  modelSelection?: {
    modelId: string;
    baseUrl?: string;
  };
  modelProviders?: ProviderModelProvidersPatch[];
  providerState?: ProviderInstallState;
  display?: {
    successMessage?: string;
    nextSteps?: string[];
  };
}

// ---------------------------------------------------------------------------
// Provider Settings Adapter — abstraction for settings read/write
// ---------------------------------------------------------------------------
//
// 日本語
// 設定の読み取りと書き込みを抽象化するプロバイダー設定アダプター

export interface ProviderSettingsAdapter {
  /** Get a value by dotted key path (e.g. 'security.auth.selectedType'). （ドットで区切ったキーのパス（'security.auth.selectedType' など）から値を取得します。） */
  getValue(key: string): unknown;
  /**
   * Set a value by dotted key path.
   *
   * IMPORTANT: implementations MAY flush to disk on every call (the CLI's
   * LoadedSettings-backed adapter does — each setValue triggers a
   * saveSettings). Callers must therefore NOT assume the on-disk file is
   * untouched until `persist()`; if the process crashes mid-sequence, disk
   * can hold a partial write. `backup()`/`restore()` are the rollback path
   * for that, not deferred persistence. Don't insert new pre-persist steps
   * assuming atomicity.
   *
   * 日本語
   * ドットで区切ったキーのパスに値を設定します。
   * 実装によっては呼び出しのたびにディスクへ書き込みます。CLI の LoadedSettings を使うアダプターでは、setValue のたびに saveSettings が呼ばれます。したがって、`persist()` まではディスク上のファイルが変更されないと仮定できません。処理の途中でプロセスが停止すると、一部の書き込みだけが残る場合があります。その場合は `backup()` と `restore()` でロールバックします。永続化を遅らせる仕組みではないため、書き込みが一括であると仮定して persist の前に手順を追加してはいけません。
   */
  setValue(key: string, value: unknown): void;
  /** Get the current model providers config. （現在のモデルプロバイダーの設定を取得します。） */
  getModelProviders(): ModelProvidersConfig;
  /** Scope-owned entries and routing; omitted by unscoped adapters. （スコープに属する項目と振り分け情報です。スコープを扱わないアダプターでは省略します。） */
  getModelProvidersForWrite?(): {
    modelProviders: ModelProvidersConfig;
    providerProtocol?: ProviderProtocolConfig;
    shadowedProviders: string[];
  };
  /**
   * Flush changes to disk. NOTE: this may be a no-op for adapters whose
   * `setValue` already persists eagerly (see the warning on `setValue`).
   * It remains in the contract as the explicit commit point for adapters
   * that *do* buffer (e.g. the VS Code file adapter writes here).
   *
   * 日本語
   * 変更をディスクへ書き込みます。`setValue` がすぐに永続化するアダプターでは、この処理は何もしない場合があります。`setValue` の注意を参照してください。変更をバッファーするアダプターが明示的に確定する処理として残しています。たとえば VS Code のファイルアダプターはここで書き込みます。
   */
  persist(): void;
  /** Create a backup before making changes (for rollback on error). （エラー時にロールバックできるよう、変更前にバックアップを作成します。） */
  backup?(): void;
  /** Restore from backup (on error). （エラー時にバックアップから復元します。） */
  restore?(): void;
  /** Clean up backup after successful operation. （処理が成功したらバックアップを片付けます。） */
  cleanupBackup?(): void;
}
