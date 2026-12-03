/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI の UI 国際化（i18n）モジュールの公開窓口（バレルファイル）。
// 他のディレクトリからは '../i18n/index.js' 経由でここに並ぶ関数・型だけを使う想定。
// 主な構成:
// - I18nServiceContext / RichMessage: React からサービスを使うための Provider・フック・<T> コンポーネント
// - register: 英語/中国語の翻訳カタログをサービスへ登録
// - commandText / settingText / shortcutText / permissionText: 特定の UI 要素向けにキーを引く補助関数
// - locale: OS の言語検出と ui.language 設定値の解釈
// - types: 翻訳キーの型 UiMessageKey など
export { I18nServiceProvider, useI18nService } from './I18nServiceContext.js';
export { cliUiCatalog, registerCliUiMessages } from './register.js';

export { T } from './RichMessage.js';
export {
  formatLocalizedShortcutHint,
  type LocalizedShortcutHintId,
} from './shortcutText.js';
export {
  BUILTIN_COMMAND_DESCRIPTION_KEYS,
  getMissingBuiltinCommandDescriptionPaths,
  resolveCommandDescription,
} from './commandText.js';
export {
  getLocalizedScopeDescription,
  getLocalizedScopeLabel,
  getLocalizedScopeMessageForSetting,
  getLocalizedSettingOption,
  getLocalizedSettingText,
  SETTING_OPTION_KEYS,
  SETTING_TEXT_KEYS,
} from './settingText.js';
export {
  detectSystemUiLocale,
  isUiLanguagePreference,
  normalizeUiLanguagePreference,
  resolveUiLocale,
} from './locale.js';
export type {
  MessageParams,
  UiLanguagePreference,
  UiMessageKey,
} from './types.js';
export {
  getLocalizedPermissionModeShortTitle,
  getLocalizedPermissionModeTitle,
} from './permissionText.js';
