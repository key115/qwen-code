/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AuthType,
  ContentGeneratorConfig,
  InputModalities,
} from '../core/contentGenerator.js';
import type { ConfigSources } from '../utils/configResolver.js';
import type { ModelReasoningOverride } from '../core/reasoning-overrides.js';
import type { ReasoningEffort } from '../core/reasoning-effort.js';

export type ModelReasoningCapabilities = (
  | { toggleOnly: true }
  | {
      toggleOnly?: false;
      efforts: readonly ReasoningEffort[];
      defaultEffort?: ReasoningEffort;
    }
) & {
  thinking: true;
  canDisable?: false;
  disableField: 'enable_thinking' | 'reasoning_effort' | 'thinking';
};

/**
 * Model capabilities configuration
 *
 * 日本語
 * モデルの能力の設定
 */
export interface ModelCapabilities {
  /** Supports image/vision inputs （画像などの視覚入力に対応します。） */
  vision?: boolean;
  /** Can run the normal agent tool loop, not only transcription requests. （文字起こしのリクエストに加え、通常のエージェントのツールループも実行できます。） */
  agent?: boolean;
  /** Declarative reasoning controls and wire behavior for this model route. （このモデルの接続先に対する、宣言的な推論制御と通信の挙動です。） */
  reasoning?: ModelReasoningCapabilities | ModelReasoningOverride;
}

/**
 * Model-scoped generation configuration.
 *
 * Keep this consistent with {@link ContentGeneratorConfig} so modelProviders can
 * feed directly into content generator resolution without shape conversion.
 *
 * 日本語
 * モデル単位の生成設定です。modelProviders から構造を変換せず直接コンテンツ生成設定の解決に渡せるよう、{@link ContentGeneratorConfig} と揃えます。
 */
export type ModelGenerationConfig = Pick<
  ContentGeneratorConfig,
  | 'samplingParams'
  | 'timeout'
  | 'streamIdleTimeoutMs'
  | 'maxRetries'
  | 'retryInitialDelayMs'
  | 'retryMaxDelayMs'
  | 'retryErrorCodes'
  | 'enableCacheControl'
  | 'enableRequestMetadata'
  | 'forceGlobalCacheScope'
  | 'cacheRetention'
  | 'cacheRetentionByBlock'
  | 'schemaCompliance'
  | 'reasoning'
  | 'customHeaders'
  | 'extra_body'
  | 'thinkingMandatory'
  | 'contextWindowSize'
  | 'modalities'
  | 'imageDetail'
  | 'splitToolMedia'
  | 'toolResultContentFormat'
>;

export type ModelWireApi = 'chat-completions' | 'responses';

/**
 * Model configuration for a single model within an authType
 *
 * 日本語
 * ある authType 内にある1つのモデルの設定
 */
export interface ModelConfig {
  /** Unique model ID within authType (e.g., "qwen-coder", "gpt-4-turbo") （authType 内で一意のモデル ID です（"qwen-coder"、"gpt-4-turbo" など）。） */
  id: string;
  /** OpenAI-compatible request API; omitted inherits the provider protocol. （OpenAI 互換のリクエスト用 API です。省略時はプロバイダーのプロトコルを引き継ぎます。） */
  wireApi?: ModelWireApi;
  /** Display name (defaults to id) （表示名です。既定値は id です。） */
  name?: string;
  /** Model description （モデルの説明） */
  description?: string;
  /** Environment variable name to read API key from (e.g., "OPENAI_API_KEY") （API キーを読み取る環境変数の名前です（"OPENAI_API_KEY" など）。） */
  envKey?: string;
  /** API endpoint override （API エンドポイントの上書き） */
  baseUrl?: string;
  /** Explicit model capabilities used for safe feature routing. （機能を安全に振り分けるために明示する、モデルの能力です。） */
  capabilities?: ModelCapabilities;
  /** Generation configuration (sampling parameters) （生成設定（サンプリングパラメーター）） */
  generationConfig?: ModelGenerationConfig;
  /** When true, this model only appears in the fast model selector, not the main model list （true の場合、高速モデルの選択画面にだけ表示し、メインモデルの一覧には表示しません。） */
  fastOnly?: boolean;
  /** When true, this model only appears in the voice model selector, not the main model list （true の場合、音声モデルの選択画面にだけ表示し、メインモデルの一覧には表示しません。） */
  voiceOnly?: boolean;
  /** When true, this model only appears in the vision model selector, not the main model list （true の場合、視覚モデルの選択画面にだけ表示し、メインモデルの一覧には表示しません。） */
  visionOnly?: boolean;
  /**
   * When true, this route speaks a bidirectional Realtime (speech-to-speech)
   * protocol and is only selectable as the Live Voice model, never as a chat
   * model.
   *
   * 日本語
   * true の場合、この接続先は双方向の Realtime（音声から音声）プロトコルを使います。Live Voice のモデルとしてだけ選択でき、チャットモデルとしては選択できません。
   */
  realtimeOnly?: boolean;
  /** Whether this route can be used by the built-in image_gen tool （組み込みの image_gen ツールが、この接続先を使用できるかどうかです。） */
  supportsImageGeneration?: boolean;
  /** When true, this model only appears in the image generation model selector （true の場合、画像生成モデルの選択画面にだけ表示します。） */
  imageOnly?: boolean;
}

/**
 * Model providers configuration grouped by provider id.
 *
 * The key is a provider identity. For built-in providers it equals a
 * public provider protocol (e.g. `openai`, `gemini`); custom providers may use any
 * id (e.g. `idealab`) as long as a {@link ProviderProtocolConfig} entry maps it
 * to an SDK protocol. Released `openai-responses` declarations remain readable;
 * configure Responses models under `openai` with `wireApi: 'responses'`.
 *
 * 日本語
 * プロバイダー ID ごとにグループ化したモデルプロバイダー設定です。
 * キーはプロバイダーの識別子です。組み込みプロバイダーでは `openai` や `gemini` などの公開プロトコルと同じです。カスタムプロバイダーでは、{@link ProviderProtocolConfig} により SDK プロトコルに対応付ければ、`idealab` など任意の ID を使えます。公開済みの `openai-responses` 宣言は引き続き読み取れます。Responses のモデルは `openai` 内で `wireApi: 'responses'` を指定してください。
 */
export type ModelProvidersConfig = {
  [providerId: string]: ModelConfig[];
};

/**
 * Maps a `modelProviders` provider id to the SDK protocol that should route its
 * requests. The value is a public protocol string (e.g. `openai`, `gemini`,
 * `anthropic`). Lets a custom provider id (e.g. `idealab`) declare which built-in
 * protocol it speaks, decoupling provider identity from SDK routing without
 * changing the `modelProviders` array shape. Both OpenAI wires map to `openai`;
 * released `openai-responses` mappings remain readable.
 *
 * 日本語
 * `modelProviders` のプロバイダー ID を、リクエストの転送に使う SDK プロトコルに対応付けます。値は `openai`、`gemini`、`anthropic` などの公開プロトコル名です。`idealab` などのカスタム ID が対応する組み込みプロトコルを宣言できます。`modelProviders` の配列の形を変えず、プロバイダー識別子と SDK の振り分けを分離します。OpenAI の両方の通信形式は `openai` に対応し、公開済みの `openai-responses` の対応付けも引き続き読み取れます。
 */
export type ProviderProtocolConfig = {
  [providerId: string]: string;
};

/**
 * Resolved model config with all defaults applied
 *
 * 日本語
 * すべての既定値を適用した解決済みモデル設定
 */
export interface ResolvedModelConfig extends ModelConfig {
  /** AuthType this model belongs to (always present from map key) （モデルが属する AuthType です。マップのキーから常に設定されます。） */
  authType: AuthType;
  /** Display name (always present, defaults to id) （表示名です。常に設定され、既定値は id です。） */
  name: string;
  /** Environment variable name to read API key from (optional, provider-specific) （API キーを読み取る環境変数の名前です。任意指定で、プロバイダーによって異なります。） */
  envKey?: string;
  /** API base URL (always present, has default per authType) （API のベース URL です。常に設定され、authType ごとに既定値があります。） */
  baseUrl: string;
  /** Exact optional baseUrl used in the registry key, before defaults. （既定値を適用する前に、レジストリのキーに使った任意の baseUrl の正確な値です。） */
  registryBaseUrl?: string;
  /** Generation config (always present, merged with defaults) （生成設定です。常に設定され、既定値とマージされます。） */
  generationConfig: ModelGenerationConfig;
  /** Capabilities (always present, defaults to {}) （モデルの能力です。常に設定され、既定値は {} です。） */
  capabilities: ModelCapabilities;
}

/**
 * Model info for UI display
 *
 * 日本語
 * UI に表示するモデル情報
 */
export interface AvailableModel {
  id: string;
  label: string;
  description?: string;
  capabilities?: ModelCapabilities;
  authType: AuthType;
  isVision?: boolean;
  contextWindowSize?: number;
  modalities?: InputModalities;
  baseUrl?: string;
  /** Exact optional baseUrl used in the model registry key, before defaults. （既定値を適用する前に、モデルレジストリのキーに使った任意の baseUrl の正確な値です。） */
  registryBaseUrl?: string;
  envKey?: string;

  /** When true, this model only appears in the fast model selector （true の場合、高速モデルの選択画面にだけ表示します。） */
  fastOnly?: boolean;
  /** When true, this model only appears in the voice model selector （true の場合、音声モデルの選択画面にだけ表示します。） */
  voiceOnly?: boolean;
  /** When true, this model only appears in the vision model selector （true の場合、視覚モデルの選択画面にだけ表示します。） */
  visionOnly?: boolean;
  /** Whether this route can be used by the built-in image_gen tool （組み込みの image_gen ツールが、この接続先を使用できるかどうかです。） */
  supportsImageGeneration?: boolean;
  /** When true, this model only appears in the image generation model selector （true の場合、画像生成モデルの選択画面にだけ表示します。） */
  imageOnly?: boolean;

  /** Whether this is a runtime model (not from modelProviders) （modelProviders から来たモデルではなく、実行時のモデルかどうかです。） */
  isRuntimeModel?: boolean;

  /** Runtime model snapshot ID (if isRuntimeModel is true) （実行時のモデルのスナップショット ID です。isRuntimeModel が true の場合に設定します。） */
  runtimeSnapshotId?: string;
}

/**
 * Metadata for model switch operations
 *
 * 日本語
 * モデル切り替え操作のメタデータ
 */
export interface ModelSwitchMetadata {
  /** Reason for the switch （切り替えの理由） */
  reason?: string;
  /** Additional context （追加のコンテキスト） */
  context?: string;
}

/**
 * Runtime model snapshot - captures complete model configuration from non-modelProviders sources
 *
 * 日本語
 * 実行時のモデルのスナップショットです。modelProviders 以外の入力元から得たモデル設定全体を保持します。
 */
export interface RuntimeModelSnapshot {
  /** Snapshot unique identifier （スナップショットに固有の識別子） */
  id: string;

  /** Associated AuthType （対応する AuthType） */
  authType: AuthType;

  /** Model ID （モデルの ID） */
  modelId: string;

  /** API Key (may come from env/cli/manual input) （API キーです。環境変数、CLI、手動入力から得られる場合があります。） */
  apiKey?: string;

  /** Base URL (may come from env/cli/settings/credentials) （ベース URL です。環境変数、CLI、設定、認証情報から得られる場合があります。） */
  baseUrl?: string;

  /** Environment variable name (if apiKey comes from env) （apiKey を環境変数から得た場合の、その環境変数名です。） */
  apiKeyEnvKey?: string;

  /** Generation config (sampling parameters, etc.) （生成設定（サンプリングパラメーターなど）） */
  generationConfig?: ModelGenerationConfig;

  /** Configuration source tracking （設定値の出所の追跡情報） */
  sources: ConfigSources;

  /** Snapshot creation timestamp （スナップショットの作成時刻） */
  createdAt: number;
}
