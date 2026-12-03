/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { normalizeLocale, type UiLocale } from '../utils/locale.js';
import { runLogger } from '../utils/runLogger.js';
import type { UiLanguagePreference } from './i18n-service.js';
// 【補足】このファイルの役割: 設定 ui.language の値を検証し、実際に使う UI ロケールを決める。
// 各 Framework の起動時に I18nService.configureUi() へ渡すロケールの算出に使われる。

// 【補足】型ガード。戻り値 `value is UiLanguagePreference` により、true のとき呼び出し側で
// value がその型に絞り込まれる（Java の instanceof + キャストを 1 回で済ませるイメージ）。
export function isUiLanguagePreference(
  value: unknown,
): value is UiLanguagePreference {
  return value === 'auto' || value === 'zh-CN' || value === 'en';
}

// 【補足】不正値は 'en' に丸める。
export function normalizeUiLanguagePreference(
  value: unknown,
): UiLanguagePreference {
  return isUiLanguagePreference(value) ? value : 'en';
}

// 【補足】UI ロケールの決定手順:
//   1. 'zh-CN' / 'en' が明示されていればそれを使う
//   2. 未設定（undefined）なら 'en'
//   3. 'auto' 以外の不正値は警告して 'en'
//   4. 'auto' の場合: 引数 systemLocale → 環境変数 LC_ALL / LC_MESSAGES / LANG / LANGUAGE
//      （POSIX の優先順）→ Intl が返す実行環境のロケール、の順で探して normalizeLocale() で正規化
//   5. どれも取れなければ 'en'
// env を引数で受け取るのはテストで任意の環境変数を差し込めるようにするため。
export function resolveUiLocale(
  preference: unknown,
  env: NodeJS.ProcessEnv = process.env,
  systemLocale?: string,
): UiLocale {
  if (preference === 'zh-CN' || preference === 'en') {
    return preference;
  }

  if (preference === undefined) {
    return 'en';
  }

  if (preference !== 'auto') {
    runLogger.warn('Invalid ui.language setting; falling back to English.');
    return 'en';
  }

  if (systemLocale?.trim()) {
    return normalizeLocale(systemLocale);
  }

  const raw = [
    env['LC_ALL'],
    env['LC_MESSAGES'],
    env['LANG'],
    env['LANGUAGE'],
  ].find((value) => value?.trim());
  if (raw) {
    return normalizeLocale(raw);
  }

  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
    return intlLocale ? normalizeLocale(intlLocale) : 'en';
  } catch {
    return 'en';
  }
}
