/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DEFAULT_QWEN_MODEL, MAINLINE_CODER_MODEL } from '../config/models.js';
import { QWEN_SUBSCRIPTION_MODEL } from '../qwen/oauth-config.js';

import type { ModelConfig } from './types.js';

type AuthType = import('../core/contentGenerator.js').AuthType;
type ContentGeneratorConfig =
  import('../core/contentGenerator.js').ContentGeneratorConfig;

/**
 * The Kimi K3 generation's 1M window, matched across every id shape it is
 * served under: Moonshot's `kimi-k3` / `kimi-k3.1-pro`, and Kimi Code's bare
 * aliases (`k3.1-pro`, `k3.1-pro-highspeed`). The curated window table and the
 * catalog correction both read this one pattern, so a new sub-version needs no
 * second entry in either place.
 *
 * `k3-256k` shares the prefix but not the window: it serves 262,144 tokens,
 * so it is excluded here and named by its own row in the curated table.
 *
 * 日本語
 * Kimi K3 世代の100万トークンのウィンドウを、提供されているすべてのモデル ID の形式で照合します。Moonshot の `kimi-k3` と `kimi-k3.1-pro`、Kimi Code の接頭辞なしの別名（`k3.1-pro`、`k3.1-pro-highspeed`）が対象です。手動管理のウィンドウ表とカタログの補正処理が同じパターンを参照するので、新しい小バージョンが出ても表の別行は不要です。
 * `k3-256k` は接頭辞が共通ですが、262,144トークンでウィンドウが異なるため対象外にし、手動管理の表に専用の行を設けます。
 */
export const KIMI_K3_GENERATION = /^(?:kimi-)?k3(?!-256k)/;

/**
 * Field keys for model-scoped generation config.
 *
 * Kept in a small standalone module to avoid circular deps. The `import('...')`
 * usage is type-only and does not emit runtime imports.
 *
 * 日本語
 * モデル単位の生成設定のフィールド名です。循環依存を避けるため、独立した小さなモジュールに置きます。`import('...')` は型の参照に限り、実行時のインポートを生成しません。
 */
export const MODEL_GENERATION_CONFIG_FIELDS = [
  'samplingParams',
  'timeout',
  'streamIdleTimeoutMs',
  'maxRetries',
  'retryInitialDelayMs',
  'retryMaxDelayMs',
  'retryErrorCodes',
  'enableCacheControl',
  'enableRequestMetadata',
  'forceGlobalCacheScope',
  'cacheRetention',
  'cacheRetentionByBlock',
  'schemaCompliance',
  'reasoning',
  'contextWindowSize',
  'customHeaders',
  'extra_body',
  'thinkingMandatory',
  'modalities',
  'imageDetail',
  'splitToolMedia',
  'toolResultContentFormat',
] as const satisfies ReadonlyArray<keyof ContentGeneratorConfig>;

/**
 * Credential-related fields that are part of ContentGeneratorConfig
 * but not ModelGenerationConfig.
 *
 * 日本語
 * ContentGeneratorConfig に含まれ、ModelGenerationConfig には含まれない認証情報関連フィールドです。
 */
export const CREDENTIAL_FIELDS = [
  'model',
  'apiKey',
  'apiKeyEnvKey',
  'baseUrl',
] as const satisfies ReadonlyArray<keyof ContentGeneratorConfig>;

/**
 * All provider-sourced fields that need to be tracked for source attribution
 * and cleared when switching from provider to manual credentials.
 *
 * 日本語
 * プロバイダー由来として出所を記録し、プロバイダーの認証情報から手動指定の認証情報に切り替えた際に消去するすべてのフィールドです。
 */
export const PROVIDER_SOURCED_FIELDS = [
  ...CREDENTIAL_FIELDS,
  ...MODEL_GENERATION_CONFIG_FIELDS,
] as const;

/**
 * Environment variable mappings per authType.
 *
 * 日本語
 * authType ごとの環境変数の対応表です。
 */
export interface AuthEnvMapping {
  apiKey: string[];
  baseUrl: string[];
  model: string[];
}

export const AUTH_ENV_MAPPINGS = {
  openai: {
    apiKey: ['OPENAI_API_KEY'],
    baseUrl: ['OPENAI_BASE_URL'],
    model: ['OPENAI_MODEL', 'QWEN_MODEL'],
  },
  'openai-responses': {
    apiKey: ['OPENAI_API_KEY'],
    baseUrl: ['OPENAI_BASE_URL'],
    model: ['OPENAI_MODEL', 'QWEN_MODEL'],
  },
  anthropic: {
    apiKey: ['ANTHROPIC_API_KEY'],
    baseUrl: ['ANTHROPIC_BASE_URL'],
    model: ['ANTHROPIC_MODEL'],
  },
  gemini: {
    apiKey: ['GEMINI_API_KEY'],
    baseUrl: [],
    model: ['GEMINI_MODEL'],
  },
  'vertex-ai': {
    apiKey: ['GOOGLE_API_KEY'],
    baseUrl: [],
    model: ['GOOGLE_MODEL'],
  },
  'qwen-oauth': {
    apiKey: [],
    baseUrl: [],
    model: [],
  },
  'qwen-subscription': {
    apiKey: [],
    baseUrl: [],
    model: [],
  },
} as const satisfies Record<AuthType, AuthEnvMapping>;

export const DEFAULT_MODELS = {
  openai: MAINLINE_CODER_MODEL,
  'qwen-oauth': DEFAULT_QWEN_MODEL,
  'qwen-subscription': QWEN_SUBSCRIPTION_MODEL,
} as Partial<Record<AuthType, string>>;

/**
 * Hard-coded Qwen OAuth models that are always available.
 * These cannot be overridden by user configuration.
 *
 * 日本語
 * 常に利用できる Qwen OAuth モデルの固定リストです。ユーザー設定による上書きはできません。
 */
export const QWEN_OAUTH_MODELS: ModelConfig[] = [
  {
    id: 'coder-model',
    name: 'coder-model',
    description:
      'Qwen 3.7 Max — efficient hybrid model with leading coding performance',
    capabilities: { vision: true },
  },
];

/**
 * Derive allowed models from QWEN_OAUTH_MODELS for authorization.
 * This ensures single source of truth (SSOT).
 *
 * 日本語
 * 認可に使用する許可モデルを QWEN_OAUTH_MODELS から取得し、定義を一か所に保ちます。
 */
export const QWEN_OAUTH_ALLOWED_MODELS = QWEN_OAUTH_MODELS.map(
  (model) => model.id,
) as readonly string[];
