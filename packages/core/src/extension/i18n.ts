/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能マニフェスト（qwen-extension.json）の多言語対応（i18n）。
// description / displayName / 設定の説明を、文字列またはロケール別マップ（{ en: ..., ja: ... }）で
// 書けるようにし、実行時の言語に合わせて 1 つの文字列に解決する。
// 主な呼び出し元: extensionManager.ts（読み込み時の resolveExtensionConfigLocale()）、
// packages/cli/src/ui/components/extensions/steps/ExtensionListStep.tsx などの表示処理
// （getExtensionDisplayName() で表示時に現在の言語へ解決し直す）。

import type { ExtensionConfig } from './extensionManager.js';
import type { ExtensionSetting } from './extensionSettings.js';

/**
 * A string field that can be either a plain string or a locale map.
 * Keys in the record are locale codes (e.g., 'en', 'zh', 'zh-TW', 'ja').
 *
 * 日本語
 * 通常の文字列、またはロケール別マップのどちらでもよい文字列フィールド。
 * マップのキーはロケールコード（例: 'en', 'zh', 'zh-TW', 'ja'）。
 * 【補足】`string | Record<string, string>` はユニオン型。利用側は typeof で分岐して扱う。
 */
export type LocalizableString = string | Record<string, string>;

/**
 * Raw shape of qwen-extension.json before locale resolution.
 * `description`, `displayName`, and setting descriptions may be locale maps.
 *
 * 日本語
 * ロケール解決前の qwen-extension.json の生の形。
 * `description`、`displayName`、設定項目の説明はロケール別マップであってもよい。
 * 【補足】`Omit<T, K>` は型 T から指定プロパティを除いた新しい型を作るユーティリティ型。
 * ここでは ExtensionConfig の該当フィールドを外し、LocalizableString 版で定義し直している。
 */
export interface RawExtensionConfig
  extends Omit<ExtensionConfig, 'description' | 'displayName' | 'settings'> {
  description?: LocalizableString;
  displayName?: LocalizableString;
  settings?: RawExtensionSetting[];
}

// 【補足】ロケール解決前の設定項目（description がロケール別マップでもよい版）。
export interface RawExtensionSetting
  extends Omit<ExtensionSetting, 'description'> {
  description: LocalizableString;
}

/**
 * Resolves a LocalizableString to a plain string for the given locale.
 *
 * Fallback chain:
 *   exact match (e.g., 'zh-TW') → base language (e.g., 'zh') → 'en' → first value
 *
 * 日本語
 * LocalizableString を指定ロケール用の通常の文字列に解決する。
 *
 * フォールバックの順序:
 *   完全一致（例: 'zh-TW'）→ 基本言語（例: 'zh'）→ 'en' → 最初の値
 * 【補足】空文字の値は「無い」とみなして次の候補へ進む。`value[baseLang!]` の `!` は
 * 非 null アサーション（コンパイラに「undefined ではない」と伝えるだけで実行時チェックはしない）。
 */
export function resolveLocalizableString(
  value: LocalizableString | undefined,
  locale: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;

  const baseLang = locale.split('-')[0];
  const prioritized = [
    value[locale],
    baseLang !== locale ? value[baseLang!] : undefined,
    value['en'],
  ];
  for (const v of prioritized) {
    if (typeof v === 'string' && v) return v;
  }
  return Object.values(value).find(
    (v): v is string => typeof v === 'string' && v.length > 0,
  );
}

/**
 * Resolves all localizable fields in a raw extension config to plain strings.
 *
 * 日本語
 * 生の拡張機能設定に含まれるローカライズ可能なフィールドをすべて通常の文字列に解決する。
 * 【補足】displayName / description がマップだった場合は、元のマップを `_rawLocalizable` に保存しておく。
 * これにより UI の言語が後から変わっても、getExtensionDisplayName() 等で再解決できる。
 * 冒頭の `const { a, b, ...rest } = obj` は分割代入（destructuring）で、a・b 以外を rest にまとめる。
 */
export function resolveExtensionConfigLocale(
  rawConfig: RawExtensionConfig,
  locale: string,
): ExtensionConfig {
  const {
    displayName,
    description,
    settings: rawSettings,
    ...rest
  } = rawConfig;

  const hasLocalizableFields =
    (typeof displayName === 'object' && displayName !== null) ||
    (typeof description === 'object' && description !== null);

  const resolved: ExtensionConfig = {
    ...rest,
    displayName: resolveLocalizableString(displayName, locale),
    description: resolveLocalizableString(description, locale),
    ...(hasLocalizableFields
      ? { _rawLocalizable: { displayName, description } }
      : {}),
  };

  if (rawSettings) {
    resolved.settings = rawSettings.map(
      (setting): ExtensionSetting => ({
        ...setting,
        description:
          resolveLocalizableString(setting.description, locale) ?? '',
      }),
    );
  }

  return resolved;
}

/**
 * Resolves extension displayName for the given locale at display time.
 * Falls back to the pre-resolved value, then to extension name.
 *
 * 日本語
 * 表示時に、指定ロケールで拡張機能の表示名（displayName）を解決する。
 * 解決できなければ事前解決済みの値、さらに無ければ拡張機能名を使う。
 */
export function getExtensionDisplayName(
  ext: { name: string; displayName?: string; config?: ExtensionConfig },
  locale: string,
): string {
  const raw = ext.config?._rawLocalizable?.displayName;
  if (raw) return resolveLocalizableString(raw, locale) ?? ext.name;
  return ext.displayName ?? ext.name;
}

/**
 * Resolves extension description for the given locale at display time.
 *
 * 日本語
 * 表示時に、指定ロケールで拡張機能の説明（description）を解決する。
 */
export function getExtensionDescription(
  ext: { config?: ExtensionConfig; description?: string },
  locale: string,
): string | undefined {
  const raw = ext.config?._rawLocalizable?.description;
  if (raw) return resolveLocalizableString(raw, locale);
  const desc = ext.config?.description;
  return typeof desc === 'string' ? desc : undefined;
}
