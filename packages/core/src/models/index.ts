/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: models モジュールの公開窓口（バレル: barrel ファイル）。
// 各ファイルの型・クラス・関数をまとめて再エクスポートし、packages/core/src/index.ts から
// `export ... from './models/index.js'` でパッケージ外へ公開される。
// `type X` 付きの再エクスポートは型のみで、コンパイル後の JS には残らない（verbatimModuleSyntax 対応）。
export {
  type ModelWireApi,
  type ModelCapabilities,
  type ModelGenerationConfig,
  type ModelConfig,
  type ModelProvidersConfig,
  type ProviderProtocolConfig,
  type ResolvedModelConfig,
  type AvailableModel,
  type ModelSwitchMetadata,
  type RuntimeModelSnapshot,
} from './types.js';

export {
  ModelRegistry,
  modelRegistryKey,
  resolveProviderProtocol,
  resolveModelProtocol,
  tryResolveModelProtocol,
  validateModelProvidersConfig,
  resolveModelSelectionAuthType,
} from './modelRegistry.js';

export { isImageGenerationCapable } from './image-generation-capability.js';

export {
  ModelsConfig,
  type ModelsConfigOptions,
  type OnModelChangeCallback,
} from './modelsConfig.js';

export { VERTEX_ADC_HINT } from './modelConfigErrors.js';

export {
  AUTH_ENV_MAPPINGS,
  CREDENTIAL_FIELDS,
  DEFAULT_MODELS,
  MODEL_GENERATION_CONFIG_FIELDS,
  PROVIDER_SOURCED_FIELDS,
  QWEN_OAUTH_ALLOWED_MODELS,
  QWEN_OAUTH_MODELS,
} from './constants.js';

// Model configuration resolver
//
// 日本語
// モデル設定の解決処理
export {
  resolveModelConfig,
  validateModelConfig,
  type ModelConfigSourcesInput,
  type ModelConfigCliInput,
  type ModelConfigSettingsInput,
  type ModelConfigResolutionResult,
  type ModelConfigValidationResult,
} from './modelConfigResolver.js';
