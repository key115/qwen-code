/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { UiLocale } from '../utils/locale.js';

// 【補足】このファイルの役割: UI 文言の多言語化（i18n）に関する型とインターフェースの定義のみ。
// 実装は default-i18n-service.ts（既定）や、harness/cli 側の製品向け実装にある。
// UI からは i18n/index.ts の getI18nService() 経由でこのインターフェースとして使われる。

// 【補足】テンプレート中の {name} に埋め込む値。Readonly<Record<...>> は読み取り専用の辞書型。
export type MessageParams = Readonly<Record<string, string | number>>;
// 【補足】ユーザー設定 ui.language の値。文字列リテラルのユニオン型で、Java の enum に近い。
// 'auto' は OS/環境変数のロケールから自動判定（ui-locale.ts の resolveUiLocale()）。
export type UiLanguagePreference = 'auto' | 'zh-CN' | 'en';
/** Immutable dictionary snapshot. （不変の辞書スナップショット。キーとロケールからテンプレート文字列を引く） */
export interface I18nCatalog {
  getTemplate(key: string, locale: UiLocale): string | undefined;
}
// 【補足】UI の言語状態。locale は実際に使う言語、preference は設定値、
// dynamicContentEnabled はサーバー配信の動的テキストを使うかどうか。
export interface I18nUiState {
  readonly locale: UiLocale;
  readonly preference: UiLanguagePreference;
  readonly dynamicContentEnabled: boolean;
}
// 【補足】UI に公開する状態のスナップショット。interface は複数の interface を同時に extends できる。
export interface I18nSnapshot extends DynamicTextSnapshot, I18nUiState {}

// 【補足】動的テキストのメタ情報。revision は変更のたびに増える番号で、UI の再描画判定に使う。
export interface DynamicTextSnapshot {
  readonly revision: number;
  readonly version: string;
  readonly namespace: string;
  readonly availableLocales: readonly UiLocale[];
}

// 【補足】subscribe()/getSnapshot() は React の useSyncExternalStore にそのまま渡せる形
// （外部ストアのパターン）。get() は get(key, params) で翻訳済み文字列を返す。
/** Text lookup, dynamic updates and lifecycle shared by static and product services. （文言の取得、動的更新、ライフサイクルを定めた、静的サービスと製品版サービスの共通インターフェース） */
export interface I18nService {
  readonly locale: UiLocale;
  readonly preference: UiLanguagePreference;
  readonly dynamicContentEnabled: boolean;
  readonly revision: number;

  get(key: string, params?: MessageParams): string;
  getTemplate(key: string): string;
  /** Install the complete dictionary, including any implementation-owned fallback. （実装側が持つフォールバックも含めた完全な辞書を設定する） */
  registerCatalog(catalog: I18nCatalog): void;
  configureUi(state: I18nUiState): void;
  formatDate(
    value: Date | number,
    options?: Intl.DateTimeFormatOptions,
  ): string;
  formatNumber(value: number, options?: Intl.NumberFormatOptions): string;
  initSync(): void;
  init(): Promise<void>;
  dispose(): void;
  getModelDescription(modelKey: string, locale?: UiLocale): string;
  hasModelDescription(modelKey: string, locale?: UiLocale): boolean;
  ensureLocale(locale: UiLocale): Promise<void>;
  subscribe(listener: () => void): () => void;
  getSnapshot(): I18nSnapshot;
  getErrorCodeMessage(
    code: string | number | undefined,
    defaultMessage?: string,
  ): string;
}
