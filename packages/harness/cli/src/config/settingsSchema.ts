/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定スキーマ（どの設定キーがあり、型・既定値・説明は何か）の
// CLI 側の入口。スキーマ本体は @qwen-code/resource の SettingsService が持ち、ここでは
// CLI/core の定数（既定の最大ターン数、シェルツール名など）を SETTINGS_DEFAULTS として渡して
// 具体的なスキーマを得る。settings.ts・settings-validation.ts・createCliSettingsService.ts・
// ui/components/SettingsDialog.tsx などから参照される。

// --------------------------------------------------------------------------
// IMPORTANT: After adding or updating settings, run `npm run schema:settings`
// to regenerate the settings JSON schema.
// --------------------------------------------------------------------------
// 設定を追加・更新した後は、`npm run schema:settings` で
// 設定の JSON スキーマを再生成すること。

import {
  DEFAULT_MAX_TURNS,
  DEFAULT_CHAT_MODEL_MAX_ATTEMPTS,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
  DEFAULT_CONTEXT_FILENAME,
  SHELL_TOOL_NAME,
  BRAND_IGNORE_FILE,
  BRAND_CLI_NAME,
  REMOVED_PROVIDER_MODEL_FIELDS,
  REMOVED_MODEL_GENERATION_FIELDS,
} from '@qwen-code/core';
import { DEFAULT_MIN_RETENTION } from '../utils/sessionCleanup.js';

import {
  SettingsService,
  type SettingsSchema,
  type SettingsSchemaDefaults,
  type SettingsSchemaType,
} from '@qwen-code/resource';
export { TOGGLE_TYPES, MergeStrategy } from '@qwen-code/resource';
export type {
  Settings,
  MergedSettings,
  SettingsType,
  SettingsValue,
  SettingEnumOption,
  SettingCollectionDefinition,
  SettingDefinition,
  SettingsSchema,
  SettingsSchemaType,
  SettingsJsonSchemaDefinition,
  MemoryImportFormat,
  DnsResolutionOrder,
  CrossSessionInboundSetting,
  DialogExpirySetting,
  SpellcheckCheckerSetting,
  CustomProviderModelSetting,
  CustomProviderSetting,
} from '@qwen-code/resource';

// 【補足】スキーマ生成に必要な既定値の注入口。resource パッケージは core に依存しない設計のため、
// core 側の定数をここで集めて渡す（依存性注入）。getCliName を関数にしているのは、
// ブランド名を必要になった時点で評価するため【推測】。
export const SETTINGS_DEFAULTS: SettingsSchemaDefaults = {
  DEFAULT_MAX_TURNS,
  DEFAULT_CHAT_MODEL_MAX_ATTEMPTS,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
  DEFAULT_CONTEXT_FILENAME,
  SHELL_TOOL_NAME,
  getCliName: () => BRAND_CLI_NAME,
  BRAND_IGNORE_FILE,
  DEFAULT_MIN_RETENTION,
  REMOVED_PROVIDER_MODEL_FIELDS,
  REMOVED_MODEL_GENERATION_FIELDS,
};
export const SETTINGS_SCHEMA_REFERENCES =
  SettingsService.getDefaultSchemaReferences(SETTINGS_DEFAULTS);
export const SETTINGS_SCHEMA_DEFINITIONS =
  SETTINGS_SCHEMA_REFERENCES.definitions;
/** Public schema for callers without a configured service. */
// 設定済みのサービスを持たない呼び出し元向けの公開スキーマ。
export function getSettingsSchema(): SettingsSchemaType {
  return SettingsService.getDefaultSchema(SETTINGS_DEFAULTS);
}

export function getConfiguredSettingsSchema(
  service?: SettingsService,
): SettingsSchema | undefined {
  // CLI services store the full schema in the adopted definition. The
  // Resource layer only needs its narrower merge-time view.
  // CLI のサービスは採用した定義にスキーマ全体を保存する。
  // Resource 層に必要なのは、マージ時に使う部分だけ。
  return service?.getDefinition()?.schema as SettingsSchema | undefined;
}
