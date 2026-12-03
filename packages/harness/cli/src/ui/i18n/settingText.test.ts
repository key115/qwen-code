/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  getDialogSettingKeys,
  getDialogSettingOptions,
  getSettingDefinition,
} from '../../utils/settingsUtils.js';
import { SettingScope } from '../../config/settings.js';
import { createMockSettings } from '../../test-utils/settings.js';
import { DefaultI18nService, type UiLocale } from '@qwen-code/core';
import { registerCliUiMessages } from './register.js';
// 【補足】このファイルの役割: settingText.ts（/settings ダイアログに出す設定名・説明・選択肢・
// スコープ表示の翻訳）を検証する。CLI の翻訳カタログを登録した実サービスで英語訳を引いて比較する。

// 【補足】ロケールを切り替えてから、そのロケールの生テンプレートを返すヘルパー（commandText.test.ts と同じ形）。
const service = new DefaultI18nService();
registerCliUiMessages(service);
function getMessageTemplate(locale: UiLocale, key: string): string {
  service.configureUi({
    locale,
    preference: locale,
    dynamicContentEnabled: false,
  });
  return service.getTemplate(key);
}
import { formatMessage } from './formatMessage.js';
import {
  getLocalizedScopeMessageForSetting,
  SETTING_OPTION_KEYS,
  SETTING_TEXT_KEYS,
} from './settingText.js';
import type { I18nService } from '@qwen-code/core';
import type { UiMessageKey } from './types.js';

// 【補足】英語固定の翻訳関数（本物の t 関数と同じ型 I18nService['get']）。
const enT: I18nService['get'] = (key, params) =>
  formatMessage(getMessageTemplate('en', key as UiMessageKey), params);

describe('setting text', () => {
  // 【補足】設定ダイアログに表示される全設定項目について、SETTING_TEXT_KEYS に翻訳キーがあること、
  // さらに列挙型（enum）設定の各選択肢に SETTING_OPTION_KEYS（'<設定パス>:<値>' 形式）の
  // キーがあることを検証。新しい設定を追加したのに訳を足し忘れると、ここで失敗する。
  it('covers every setting and enum option visible in the dialog', () => {
    const visibleKeys = getDialogSettingKeys();
    expect(visibleKeys.filter((key) => !SETTING_TEXT_KEYS[key])).toEqual([]);

    const missingOptions = visibleKeys.flatMap((key) => {
      const definition = getSettingDefinition(key);
      // The unset choice is only a cycle stop; the dialog shows the resolved value instead.
      // 未設定は選択肢を循環する際の一つの位置にすぎない。
      // ダイアログには実際に解決した値を表示する。
      return getDialogSettingOptions(definition)
        .filter((option) => option.value !== undefined)
        .map((option) => `${key}:${String(option.value)}`)
        .filter((optionKey) => !SETTING_OPTION_KEYS[optionKey]);
    });
    expect(missingOptions).toEqual([]);
  });

  // 【補足】同じ設定がユーザー（zh-CN）とプロジェクト（en）の両方にある場合の注記文を検証。
  // - User スコープ側を見ているとき: 「プロジェクト設定に上書きされている・実効値は English」
  // - Project スコープ側を見ているとき: 「ユーザー設定（簡体中文）を上書きしている」
  // 値はキー（'en'）ではなく表示名（English）に変換されていることも確認している。
  it('describes the override direction and effective display language', () => {
    const settings = createMockSettings({
      user: {
        path: '/user/settings.json',
        settings: { ui: { language: 'zh-CN' } },
        originalSettings: { ui: { language: 'zh-CN' } },
      },
      project: {
        path: '/project/.qwen/settings.json',
        settings: { ui: { language: 'en' } },
        originalSettings: { ui: { language: 'en' } },
      },
    });

    expect(
      getLocalizedScopeMessageForSetting(
        'ui.language',
        SettingScope.User,
        settings,
        enT,
      ),
    ).toBe('(Overridden by Project Settings · Effective: English)');
    expect(
      getLocalizedScopeMessageForSetting(
        'ui.language',
        SettingScope.Project,
        settings,
        enT,
      ),
    ).toBe('(Overrides User Settings: Simplified Chinese)');
  });
});
