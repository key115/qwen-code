/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CONFIG_DIR,
  getUserConfigDisplayPath,
  type UiLocale,
} from '@qwen-code/core';
import {
  getLoadableSettingScopes,
  SettingScope,
  type LoadableSettingScope,
  type Settings,
} from '../../config/settings.js';
import type { SettingDefinition } from '../../config/settingsSchema.js';
import {
  type DialogSettingOption,
  getEffectiveValue,
  isInSettingsScope,
} from '../../utils/settingsUtils.js';
import type { SettingsState } from '../contexts/SettingsContext.js';
import type { I18nService } from '@qwen-code/core';
import type { UiMessageKey } from './types.js';

// 【補足】このファイルの役割: 設定ダイアログ（/settings、packages/harness/cli/src/ui/components/SettingsDialog.tsx）
// に表示する文言を現在の UI 言語で返す。具体的には
//   - 各設定項目のラベル・説明文（getLocalizedSettingText）
//   - 選択肢の表示名（getLocalizedSettingOption）
//   - 保存先スコープ（ユーザー設定 / プロジェクト設定）の名前・説明
//   - 「プロジェクト設定で上書きされています」等のスコープ注記（getLocalizedScopeMessageForSetting）
// 英語のラベル・説明は設定スキーマ（config/settingsSchema.ts）側にあるので、英語ロケールではそれを使い、
// それ以外のロケールでだけ翻訳キーを引く。

// 【補足】設定項目 1 つ分のラベルと説明文の翻訳キー。
type SettingTextKeys = { label: UiMessageKey; description: UiMessageKey };

// 【補足】設定パス（ドット区切り、例: 'general.vimMode'）→ 翻訳キーの対応表。
// ほとんどは settingKeys() で規則的に 'settings.<path>.label' / '.description' を作る。
// 'ui.language' だけは既存キー名が規則と異なるため個別に指定している。
// ここに無い設定項目は翻訳されず、スキーマの英語表示のままになる。
export const SETTING_TEXT_KEYS: Readonly<Record<string, SettingTextKeys>> = {
  autoMemoryEnabled: settingKeys('autoMemoryEnabled'),
  autoMemoryUserScopeEnabled: settingKeys('autoMemoryUserScopeEnabled'),
  promptSuggestionEnabled: settingKeys('promptSuggestionEnabled'),
  'dream.enabled': settingKeys('dream.enabled'),
  'codeMode.mode': settingKeys('codeMode.mode'),
  respondToBashCommands: settingKeys('respondToBashCommands'),
  'general.vimMode': settingKeys('general.vimMode'),
  'general.defaultPermissionMode': settingKeys('general.defaultPermissionMode'),
  'general.enableAutoUpdate': settingKeys('general.enableAutoUpdate'),
  'general.plan.enabled': settingKeys('general.plan.enabled'),
  'ui.language': {
    label: 'settings.language.label',
    description: 'settings.language.description',
  },
  'ui.inlineThinkingMode': settingKeys('ui.inlineThinkingMode'),
  'ui.maxTurns': settingKeys('ui.maxTurns'),
  'ui.escapePastedAtSymbols': settingKeys('ui.escapePastedAtSymbols'),
  'ui.showShortcutsHint': settingKeys('ui.showShortcutsHint'),
  'ui.copyFullResponse': settingKeys('ui.copyFullResponse'),
  'privacy.usageStatisticsEnabled': settingKeys('privacy.usageStatisticsEnabled'),
  'context.loadMemoryFromIncludeDirectories': settingKeys(
    'context.loadMemoryFromIncludeDirectories',
  ),
  'security.folderTrust.enabled': settingKeys('security.folderTrust.enabled'),
  'advanced.useProxyFromEnvironment': settingKeys(
    'advanced.useProxyFromEnvironment',
  ),
  'experimental.useOSC52Paste': settingKeys('experimental.useOSC52Paste'),
  'experimental.useOSC52Copy': settingKeys('experimental.useOSC52Copy'),
  'skills.loadFromAgentsDirectory': settingKeys(
    'skills.loadFromAgentsDirectory',
  ),
  agentsMdExcludes: settingKeys('agentsMdExcludes'),
};

// 【補足】規則に従ってキーを組み立てる。テンプレートリテラルで作った文字列は型上ただの string なので、
// `as UiMessageKey` で型アサーション（Java のキャストに近いが実行時検査は無い）している。
// 実在しないキーになっても型では検出できない点に注意（その場合 getTemplate はキー文字列をそのまま返す）。
function settingKeys(path: string): SettingTextKeys {
  return {
    label: `settings.${path}.label` as UiMessageKey,
    description: `settings.${path}.description` as UiMessageKey,
  };
}

// 【補足】選択肢の表示名の対応表。キーは '<設定パス>:<設定値>' 形式。
// 例: 'general.defaultPermissionMode:bypass_permissions' → 「YOLO」系の表示名キー。
// 設定値（snake_case）と翻訳キー名（camelCase など）が一致しないものがあるので明示的に対応付けている。
export const SETTING_OPTION_KEYS: Readonly<Record<string, UiMessageKey>> = {
  'codeMode.mode:off': 'settings.codeMode.mode.option.off',
  'codeMode.mode:on': 'settings.codeMode.mode.option.on',
  'codeMode.mode:only': 'settings.codeMode.mode.option.only',
  'general.defaultPermissionMode:default':
    'settings.general.defaultPermissionMode.option.default',
  'general.defaultPermissionMode:accept_edits':
    'settings.general.defaultPermissionMode.option.acceptEdits',
  'general.defaultPermissionMode:auto':
    'settings.general.defaultPermissionMode.option.auto',
  'general.defaultPermissionMode:bypass_permissions':
    'settings.general.defaultPermissionMode.option.yolo',
  'general.defaultPermissionMode:dont_ask':
    'settings.general.defaultPermissionMode.option.dontAsk',
  'ui.language:auto': 'settings.language.option.auto',
  'ui.language:zh-CN': 'settings.language.option.zhCN',
  'ui.language:en': 'settings.language.option.en',
  'ui.inlineThinkingMode:off': 'settings.ui.inlineThinkingMode.option.off',
  'ui.inlineThinkingMode:full': 'settings.ui.inlineThinkingMode.option.full',
  'ui.maxTurns:1000': 'settings.ui.maxTurns.option.1000',
  'ui.maxTurns:2000': 'settings.ui.maxTurns.option.2000',
  'ui.maxTurns:3000': 'settings.ui.maxTurns.option.3000',
  'ui.maxTurns:unlimited': 'settings.ui.maxTurns.option.unlimited',
};

// 【補足】設定項目のラベルと説明文を返す。
// 英語ならスキーマ定義（definition）の label/description、定義も無ければ設定キー名そのものを使う。
// 非英語なら対応表のキーで翻訳し、対応表に無ければ英語の定義にフォールバック。
export function getLocalizedSettingText(
  settingKey: string,
  definition: SettingDefinition | undefined,
  t: I18nService['get'],
  locale: UiLocale,
): { label: string; description?: string } {
  if (locale === 'en') {
    return {
      label: definition?.label ?? settingKey,
      description: definition?.description,
    };
  }
  const keys = SETTING_TEXT_KEYS[settingKey];
  return {
    label: keys ? t(keys.label) : (definition?.label ?? settingKey),
    description: keys ? t(keys.description) : definition?.description,
  };
}

// 【補足】選択肢 1 つの表示名を返す。option.value を文字列化して '<設定パス>:<値>' のキーを作り引く。
export function getLocalizedSettingOption(
  settingKey: string,
  option: DialogSettingOption | undefined,
  t: I18nService['get'],
  locale: UiLocale,
): string | undefined {
  if (!option) return undefined;
  if (locale === 'en') return option.label;
  const key = SETTING_OPTION_KEYS[`${settingKey}:${String(option.value)}`];
  return key ? t(key) : option.label;
}

// 【補足】設定の保存先スコープの名前（「ユーザー設定」/「プロジェクト設定」）。
export function getLocalizedScopeLabel(
  scope: LoadableSettingScope,
  t: I18nService['get'],
): string {
  return scope === SettingScope.Project
    ? t('settings.scope.project.label')
    : t('settings.scope.user.label');
}

// 【補足】スコープの説明文。保存先ファイルのパスを {path} に埋め込む。
// プロジェクトは './<CONFIG_DIR>/settings.json'（通常 './.qwen/settings.json'）、ユーザーはホーム配下の表示用パス。
export function getLocalizedScopeDescription(
  scope: LoadableSettingScope,
  t: I18nService['get'],
): string {
  return scope === SettingScope.Project
    ? t('settings.scope.project.description', {
        path: `./${CONFIG_DIR}/settings.json`,
      })
    : t('settings.scope.user.description', {
        path: getUserConfigDisplayPath('settings.json'),
      });
}

// 【補足】設定ダイアログで項目の横に出す「他のスコープでも設定されている」旨の注記を返す。
// 設定は「ユーザー設定」と「プロジェクト設定」の 2 層があり、プロジェクト側が優先してマージされる。
// そのため、いま編集しているスコープの値が実際には効いていない場合などをユーザーに知らせる必要がある。
// 判定手順:
//   1. modifiedScopes = 選択中以外のスコープのうち、この設定キーが明示的に書かれているもの。
//      無ければ注記なし（空文字）。
//   2. also = 選択中のスコープにもこの設定が書かれているか。
//   3. ユーザー設定を編集中で、プロジェクト側にも値がある → 「プロジェクト設定で上書きされています」
//      （ui.language の場合は実際に効いている値も併記）
//   4. プロジェクト設定を編集中で、ユーザー側にも値がある → 「ユーザー設定を上書きしています」
//      （ui.language の場合はユーザー側の値も併記）
//   5. それ以外 → 「(Also) modified in <スコープ名一覧>」を表示
export function getLocalizedScopeMessageForSetting(
  settingKey: string,
  selectedScope: LoadableSettingScope,
  settings: SettingsState,
  t: I18nService['get'],
): string {
  const modifiedScopes = getLoadableSettingScopes()
    .filter((scope) => scope !== selectedScope)
    .filter((scope) =>
      isInSettingsScope(settingKey, settings.forScope(scope).settings),
    );
  if (modifiedScopes.length === 0) return '';

  const also = isInSettingsScope(
    settingKey,
    settings.forScope(selectedScope).settings,
  );
  const isModifiedInUser = modifiedScopes.includes(SettingScope.User);
  const isModifiedInProject = modifiedScopes.includes(SettingScope.Project);

  if (also && selectedScope === SettingScope.User && isModifiedInProject) {
    const effectiveValue = getLocalizedScopeValue(
      settingKey,
      settings.merged,
      t,
    );
    return effectiveValue
      ? t('settings.scope.overriddenByProjectWithEffectiveValue', {
          value: effectiveValue,
        })
      : t('settings.scope.overriddenByProject');
  }

  if (also && selectedScope === SettingScope.Project && isModifiedInUser) {
    const userValue = getLocalizedScopeValue(
      settingKey,
      settings.forScope(SettingScope.User).settings,
      t,
    );
    return userValue
      ? t('settings.scope.overridesUserWithValue', { value: userValue })
      : t('settings.scope.overridesUser');
  }

  const scopes = modifiedScopes
    .map((scope) =>
      scope === SettingScope.Project
        ? t('settings.scope.project.short')
        : t('settings.scope.user.short'),
    )
    .join(', ');
  return t(
    also ? 'settings.scope.alsoModifiedIn' : 'settings.scope.modifiedIn',
    { scopes },
  );
}

// 【補足】注記に併記する「値の表示名」を求める。現状は ui.language のみ対応（他の設定は undefined を返し、
// 値なしの注記になる）。getEffectiveValue でそのスコープの値（未設定なら既定値）を取り、選択肢の表示名に変換する。
function getLocalizedScopeValue(
  settingKey: string,
  scopeSettings: Settings,
  t: I18nService['get'],
): string | undefined {
  if (settingKey !== 'ui.language') return undefined;
  const value = getEffectiveValue(settingKey, scopeSettings);
  const optionKey = SETTING_OPTION_KEYS[`${settingKey}:${String(value)}`];
  return optionKey ? t(optionKey) : undefined;
}
