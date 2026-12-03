/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { UiLocale } from '../utils/locale.js';
import type { I18nCatalog } from './i18n-service.js';

// 【補足】このファイルの役割: 組み込み（ビルド時に同梱された）翻訳辞書を I18nCatalog として
// 提供する最小実装。I18nService.registerCatalog() に渡され、UiTextStore.getTemplate() から
// キー → テンプレート文字列の解決に使われる。

/** Immutable built-in dictionary. Other catalog implementations own their storage. （不変の組み込み辞書。他のカタログ実装はそれぞれ自前で保存領域を持つ） */
export class DefaultI18nCatalog implements I18nCatalog {
  private readonly messages = new Map<string, ReadonlyMap<string, string>>();

  // 【補足】{ 'zh-CN': { key: text, ... }, en: {...} } 形式のオブジェクトを受け取り、
  // ロケール → (キー → 文字列) の 2 段 Map に変換して保持する。Partial<Record<...>> なので
  // すべてのロケールを揃える必要はない。
  constructor(
    messages: Partial<Record<UiLocale, Readonly<Record<string, string>>>>,
  ) {
    for (const [locale, entries] of Object.entries(messages)) {
      this.messages.set(locale, new Map(Object.entries(entries)));
    }
  }

  // 【補足】指定ロケールで探し、無ければ英語（en）にフォールバックする。それでも無ければ undefined
  // （その場合 UiTextStore 側でキー文字列そのものが表示される）。
  getTemplate(key: string, locale: UiLocale): string | undefined {
    return (
      this.messages.get(locale)?.get(key) ?? this.messages.get('en')?.get(key)
    );
  }
}
