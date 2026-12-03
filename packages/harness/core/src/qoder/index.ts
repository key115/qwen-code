/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: qoder/ 配下と、もともと qoder/ にあった周辺機能（認証リゾルバー型・モデル型・i18n・
// カスタムプロバイダー・業務情報など）を再エクスポートするバレル（barrel）ファイル。
// packages/harness/core/src/index.ts から `export * from './qoder/index.js'` で公開される。
// 実体の多くは別ディレクトリに移っており、既存の利用者のために同じ名前でここから公開し続けている。

// 中立读面契约，归 core/src/auth/；经本 barrel 继续对外同名导出。
// 中立的な読み取り側の契約（型）。実体は core/src/auth/ にあり、このバレル経由で同じ名前のまま外部に公開し続ける。
export type { ApiKeyResolver } from '../auth/apiKeyResolver.js';
export type { BearerResolver } from '../auth/bearerResolver.js';

// Model types
// モデル関連の型
export type {
  ModelStrategy,
  ContextConfig,
  ContextWindowConfigEntry,
  ThinkingConfig,
  ThinkingConfigDisabled,
  ThinkingConfigEnabled,
  EffortConfigEntry,
  LocalizedModelText,
  ServerModelJson,
  ServerModelJsonValue,
  ServerModelListEntry,
} from './models/types.js';

export * from '../host-action/store.js';

// Quota display types
// 利用枠（クォータ）表示用の型
export type {
  QoderQuotaDisplayLabel,
  QoderDedicatedResourcePackage,
} from './types.js';

export { redactTextForDebug } from './log-redaction.js';
export {
  isCustomProviderModel,
  isDirectConnectionModel,
  isQwenServerModel,
} from './models/qoder-model-fields.js';
export type {
  QoderListedModel,
  QoderModelFields,
} from './models/qoder-model-fields.js';

// Custom Providers used by SDK-facing provider configuration management.
// SDK 向けのプロバイダー設定管理で使うカスタムプロバイダー関連。
export {
  parseCustomProviderSettings,
  supportsCustomProviderModelThinking,
} from '../provider/custom/index.js';
export type {
  CustomProviderRuntime,
  CustomProviderValidationIssue,
} from '../provider/custom/index.js';

// I18n — dynamic model descriptions with remote fetch + file cache
// 国際化（I18n）— リモート取得とファイルキャッシュによる、動的なモデル説明文
export {
  getI18nService,
  getStaticI18nService,
  initializeI18nService,
  installI18nService,
  DefaultI18nService,
  resetI18nService,
  parseMarkdownDescription,
} from '../i18n/index.js';
export type {
  I18nService,
  DynamicTextSnapshot,
  I18nSnapshot,
  I18nUiState,
  MessageParams,
  UiLanguagePreference,
  I18nCatalog,
} from '../i18n/index.js';
export {
  formatMessage,
  tokenizeMessage,
  getPlaceholderNames,
} from '../i18n/index.js';

// Business tracking context
// 業務（課金）追跡のコンテキスト
export {
  BusinessProductCLI,
  BusinessTypeAgent,
  BusinessTypeCodeReview,
  BusinessStageInit,
  BusinessStageStart,
  BusinessStageProcessing,
  BusinessStageComplete,
  BusinessStageAbort,
  BusinessStageError,
} from './business-info.js';
export type {
  BusinessInfo,
  BusinessProduct,
  BusinessType,
  BusinessStage,
} from './business-info.js';
export {
  isUiLanguagePreference,
  normalizeUiLanguagePreference,
  resolveUiLocale,
} from '../i18n/index.js';
export type { MessageToken } from '../i18n/index.js';

export { DefaultI18nCatalog } from '../i18n/default-i18n-catalog.js';
