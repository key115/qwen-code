/**
 * @license
 * Copyright 2025 Qwen team
 * SPDX-License-Identifier: Apache-2.0
 */

import { OUTPUT_LANGUAGE_TABLE } from '@qwen-code/qwen-code-core/utils/output-language-table.js';

export type SupportedLanguage =
  | 'en'
  | 'zh'
  | 'zh-TW'
  | 'ru'
  | 'de'
  | 'ja'
  | 'pt'
  | 'fr'
  | 'ca'
  | string;

export interface LanguageDefinition {
  /** The internal locale code used by the i18n system (e.g., 'en', 'zh'). （翻訳処理が内部で使うロケールコード（'en'、'zh' など）。） */
  code: SupportedLanguage;
  /** The standard name used in UI settings (e.g., 'en-US', 'zh-CN'). （設定画面で使う標準のロケール名（'en-US'、'zh-CN' など）。） */
  id: string;
  /** The full English name of the language (e.g., 'English', 'Chinese'). （言語の正式な英語名（'English'、'Chinese' など）。） */
  fullName: string;
  /** The native name of the language (e.g., 'English', '中文'). （言語をその言語自身で表した名称（'English'、'中文' など）。） */
  nativeName?: string;
  /**
   * Whether tooling should require this locale to keep exact key parity with
   * en.js. Locales maintained in-tree can opt in as they reach full coverage.
   *
   * 日本語
   * en.js と同じキーがそろっていることを検査するかどうか。
   * リポジトリで管理するロケールでは、すべてのキーを網羅した時点でこの検査を有効にできる。
   */
  strictParity?: boolean;
}

/**
 * Locales maintained in-tree, whose coverage tooling pins to exact en.js key
 * parity. The rest of the list is data: it comes from the shared
 * output-language table in core, so the CLI's settings and the Goal
 * verifier's closed set can never drift apart.
 *
 * 日本語
 * リポジトリで管理し、en.js と同じキーがそろうことを検査するロケール。
 * ほかの情報はコアの応答言語一覧を参照する。これにより、CLI の設定と Goal の達成判定で選べる言語がずれない。
 */
const STRICT_PARITY_CODES = new Set<SupportedLanguage>(['zh', 'zh-TW']);

export const SUPPORTED_LANGUAGES: readonly LanguageDefinition[] =
  OUTPUT_LANGUAGE_TABLE.map((entry) => ({
    ...entry,
    ...(STRICT_PARITY_CODES.has(entry.code as SupportedLanguage)
      ? { strictParity: true }
      : {}),
  }));

function normalizeLanguageCandidate(input: string): string {
  return input.trim().replace(/_/g, '-').toLowerCase();
}

function matchesLocaleToken(candidate: string, token: string): boolean {
  return (
    candidate === token ||
    candidate.startsWith(`${token}-`) ||
    candidate.startsWith(`${token}.`) ||
    candidate.startsWith(`${token}@`)
  );
}

function getMatchedLocaleTokenLength(
  candidate: string,
  language: LanguageDefinition,
): number | undefined {
  const code = language.code.toLowerCase();
  const id = language.id.toLowerCase();

  if (matchesLocaleToken(candidate, id)) {
    return id.length;
  }

  if (matchesLocaleToken(candidate, code)) {
    return code.length;
  }

  return undefined;
}

/**
 * Resolves a language alias or locale ID to a supported canonical locale code.
 * Returns undefined for unsupported values so callers can preserve custom codes.
 *
 * 日本語
 * 言語の別名やロケール ID を、対応する標準のロケールコードに変換する。
 * 未対応の値は undefined を返し、呼び出し元が独自のコードをそのまま扱えるようにする。
 */
export function resolveSupportedLanguage(
  input: string,
): SupportedLanguage | undefined {
  const normalized = normalizeLanguageCandidate(input);
  if (!normalized) {
    return undefined;
  }

  let bestMatch: { code: SupportedLanguage; tokenLength: number } | undefined;

  for (const language of SUPPORTED_LANGUAGES) {
    if (
      normalized === language.fullName.toLowerCase() ||
      (language.nativeName && normalized === language.nativeName.toLowerCase())
    ) {
      return language.code;
    }

    const tokenLength = getMatchedLocaleTokenLength(normalized, language);
    if (
      tokenLength !== undefined &&
      (!bestMatch || tokenLength > bestMatch.tokenLength)
    ) {
      bestMatch = { code: language.code, tokenLength };
    }
  }

  return bestMatch?.code;
}

/**
 * Maps a locale code to its English language name.
 * Used for LLM output language instructions.
 *
 * 日本語
 * ロケールコードを英語名に変換する。
 * LLM の応答言語を指示する文面で使う。
 */
export function getLanguageNameFromLocale(locale: SupportedLanguage): string {
  const resolved = resolveSupportedLanguage(locale);
  const lang = resolved
    ? SUPPORTED_LANGUAGES.find((language) => language.code === resolved)
    : undefined;
  return lang?.fullName || 'English';
}

/**
 * Gets the language options for the settings schema.
 *
 * 日本語
 * 設定スキーマで使う言語の選択肢を取得する。
 */
export function getLanguageSettingsOptions(): Array<{
  value: string;
  label: string;
}> {
  return [
    { value: 'auto', label: 'Auto (detect from system)' },
    ...SUPPORTED_LANGUAGES.map((l) => ({
      value: l.code,
      label: l.nativeName
        ? `${l.nativeName} (${l.fullName})`
        : `${l.fullName} (${l.id})`,
    })),
  ];
}

/**
 * Gets a string containing all supported language IDs (e.g., "en-US|zh-CN").
 *
 * 日本語
 * 対応するすべての言語 ID を含む文字列を取得する（例 "en-US|zh-CN"）。
 */
export function getSupportedLanguageIds(separator = '|'): string {
  return SUPPORTED_LANGUAGES.map((l) => l.id).join(separator);
}
