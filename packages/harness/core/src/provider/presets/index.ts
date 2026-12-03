/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: presets モジュールの公開窓口（バレルファイル、barrel）。
// 「プロバイダー接続ウィザード」（packages/harness/cli/src/ui/auth/AuthDialog.tsx 等）が使う
// プリセット定義（presets.ts）、settings エントリ生成（install.ts）、モデル一覧の自動取得
// （modelDiscovery.ts）、生成系モデルの判別（modelClassification.ts）をまとめて再エクスポートする。
// `export type { ... }` は型だけを再エクスポートする構文で、実行時のコードには残らない。

export type {
  BuildProviderEntryInput,
  PresetEndpoint,
  PresetGroup,
  PresetModel,
  PresetProtocol,
  PresetThinking,
  ProviderPreset,
  ProviderSettingsEntry,
} from './types.js';
export {
  ALIBABA_PRESETS,
  PROVIDER_PRESETS,
  QWENCLOUD_PRESETS,
  THIRD_PARTY_PRESETS,
  alibabaStandardPreset,
  codingPlanPreset,
  customProviderPreset,
  deepseekPreset,
  findPresetById,
  grokPreset,
  idealabPreset,
  minimaxPreset,
  modelscopePreset,
  moonshotPreset,
  openrouterPreset,
  qwencloudStandardPreset,
  qwencloudTokenPlanPreset,
  requestyPreset,
  tokenPlanPreset,
  zaiPreset,
} from './presets.js';
export {
  buildProviderSettingsEntry,
  providerIdForPreset,
  ProviderPresetError,
} from './install.js';
export { isGenerationModelId } from './modelClassification.js';
export {
  discoverProviderModels,
  type DiscoverProviderModelsOptions,
} from './modelDiscovery.js';
