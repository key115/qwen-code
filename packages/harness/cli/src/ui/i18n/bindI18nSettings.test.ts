/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { SettingScope } from '../../config/settings.js';
import { createMockSettings } from '../../test-utils/settings.js';
import { createTestI18nService } from '../../test-utils/i18n.js';
import { bindI18nSettings } from './bindI18nSettings.js';

// 【補足】このファイルの役割: bindI18nSettings.ts（設定 ui.language を I18nService に反映し、
// 変更を購読し続ける関数）を、React を介さずに直接検証する。
// createTestI18nService（test-utils/i18n.js）は CLI の翻訳カタログ登録済みのサービスを作る。

// 【補足】ユーザー設定で ui.language = 'zh-CN' を持つモック設定を作るヘルパー。
function chineseSettings() {
  return createMockSettings({
    user: {
      path: '/read-only/settings.json',
      readOnly: true,
      settings: { ui: { language: 'zh-CN' } },
      originalSettings: { ui: { language: 'zh-CN' } },
    },
  });
}
// 【補足】3 つの性質をまとめて検証する:
//   1. bind した直後（＝最初の描画前）に、既に中国語が反映されている（同期的に初回適用される）
//   2. 設定を en に変えるとサービスも追従する（購読が効いている）
//   3. 戻り値 stop() を呼んだ後は、設定を変えても反映されない（購読解除が効いている）
// 3 が無いと、プロジェクト切り替え等で bind し直したときに古い購読が残り、言語が勝手に戻る恐れがある。
it('configures before first render, follows settings and stops after cleanup', () => {
  const settings = chineseSettings();
  const service = createTestI18nService();
  const stop = bindI18nSettings(service, settings);
  expect(service.get('commands.empty')).toBe('没有可用命令。');
  settings.setValue(SettingScope.User, 'ui.language', 'en');
  expect(service.get('commands.empty')).toBe('No commands available.');
  stop();
  settings.setValue(SettingScope.User, 'ui.language', 'zh-CN');
  expect(service.locale).toBe('en');
});
// 【補足】セッション連携時のオプション（forcedLocale: 'en' / dynamicContentEnabled: false）を渡すと、
// 設定が中国語でも locale・preference とも 'en' に固定されることを検証。
it('forces bound sessions to English and disables locale completion', () => {
  const service = createTestI18nService();
  const stop = bindI18nSettings(service, chineseSettings(), {
    forcedLocale: 'en',
    dynamicContentEnabled: false,
  });
  expect(service.locale).toBe('en');
  expect(service.preference).toBe('en');
  expect(service.dynamicContentEnabled).toBe(false);
  stop();
});
