/**
 * @license
 * Copyright 2025 Qwen team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import { Storage, resolveBundleDir } from '@qwen-code/qwen-code-core';
import {
  type SupportedLanguage,
  SUPPORTED_LANGUAGES,
  getLanguageNameFromLocale,
  resolveSupportedLanguage,
} from './languages.js';
import {
  getTranslationModuleExport,
  isTranslationDict,
  type TranslationDict,
} from './translationDict.js';
export { MUST_TRANSLATE_KEYS } from './mustTranslateKeys.js';

export type { SupportedLanguage };
export { SUPPORTED_LANGUAGES, getLanguageNameFromLocale };

// State
//
// 日本語
// 現在の言語と辞書
let currentLanguage: SupportedLanguage = 'en';
let translations: TranslationDict = {};

const translationCache: Record<string, TranslationDict> = {};
const loadingPromises: Record<string, Promise<TranslationDict>> = {};

type TranslationLoadResult =
  | { translations: TranslationDict; error?: undefined }
  | { translations?: undefined; error: Error };

// Path helpers
//
// Anchor the bundled locales directory at the on-disk sibling of `cli.js`
// (i.e. `dist/locales/`, populated by `prepare-package.js`). See
// `resolveBundleDir` for the rationale behind stripping a trailing
// `chunks/` segment when this module is hoisted into a shared esbuild
// chunk.
//
// 日本語
// 辞書ファイルのパス
//
// 同梱辞書のディレクトリは、ディスク上で `cli.js` の隣に置く。
// 具体的には `prepare-package.js` が作る `dist/locales/` を指す。
// このモジュールを esbuild の共有チャンクにまとめると、パスに `chunks/` が付く。
// `resolveBundleDir` が末尾の `chunks/` を取り除くことで、
// チャンク内から呼び出しても同じ辞書ディレクトリを参照できる。
const getBuiltinLocalesDir = (): string =>
  path.join(resolveBundleDir(import.meta.url), 'locales');

const getUserLocalesDir = (): string =>
  path.join(Storage.getGlobalQwenDir(), 'locales');

/**
 * Get the path to the user's custom locales directory.
 * Users can place custom language packs (e.g., es.js, fr.js) in this directory.
 *
 * 日本語
 * ユーザーのカスタム辞書を置くディレクトリのパスを取得する。
 * es.js や fr.js などの言語パックをここに保存できる。
 * @returns The path to ~/.qwen/locales
 *
 * ~/.qwen/locales のパス
 */
export function getUserLocalesDirectory(): string {
  return getUserLocalesDir();
}

const getLocalePath = (
  lang: SupportedLanguage,
  useUserDir: boolean = false,
): string => {
  const baseDir = useUserDir ? getUserLocalesDir() : getBuiltinLocalesDir();
  return path.join(baseDir, `${lang}.js`);
};

// Language detection
export function detectSystemLanguage(): SupportedLanguage {
  const envLang = process.env['QWEN_CODE_LANG'] || process.env['LANG'];
  if (envLang) {
    const resolved = resolveSupportedLanguage(envLang);
    if (resolved) {
      return resolved;
    }
  }

  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale;
    const resolved = resolveSupportedLanguage(locale);
    if (resolved) {
      return resolved;
    }
  } catch {
    // Fallback to default
  }

  return 'en';
}

// Translation loading
//
// 日本語
// 辞書の読み込み
async function tryImportTranslations(
  moduleSpecifier: string,
): Promise<TranslationLoadResult> {
  try {
    const module = await import(moduleSpecifier);
    const result = getTranslationModuleExport(module);
    if (isTranslationDict(result)) {
      return { translations: result };
    }

    return {
      error: new Error('Module loaded but result is empty or invalid'),
    };
  } catch (error) {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

async function tryImportBundledTranslations(
  lang: SupportedLanguage,
): Promise<TranslationLoadResult> {
  try {
    const module = await import(`./locales/${lang}.js`);
    const result = getTranslationModuleExport(module);
    if (isTranslationDict(result)) {
      return { translations: result };
    }

    return {
      error: new Error('Module loaded but result is empty or invalid'),
    };
  } catch (error) {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

async function loadTranslationsAsync(
  lang: SupportedLanguage,
): Promise<TranslationDict> {
  if (translationCache[lang]) {
    return translationCache[lang];
  }

  const existingPromise = loadingPromises[lang];
  if (existingPromise) {
    return existingPromise;
  }

  const loadPromise = (async () => {
    const userJsPath = getLocalePath(lang, true);
    if (fs.existsSync(getUserLocalesDir()) && fs.existsSync(userJsPath)) {
      const userResult = await tryImportTranslations(
        pathToFileURL(userJsPath).href,
      );
      if (userResult.translations) {
        translationCache[lang] = userResult.translations;
        return userResult.translations;
      }

      writeStderrLine(
        `Failed to load translations from user directory for ${lang}: ${userResult.error.message}`,
      );
    }

    const builtinJsPath = getLocalePath(lang, false);
    const builtinModuleSpecifiers: string[] = [];
    if (fs.existsSync(getBuiltinLocalesDir()) && fs.existsSync(builtinJsPath)) {
      builtinModuleSpecifiers.push(pathToFileURL(builtinJsPath).href);
    }

    let lastBuiltinError: Error | undefined;
    for (const moduleSpecifier of builtinModuleSpecifiers) {
      const builtinResult = await tryImportTranslations(moduleSpecifier);
      if (builtinResult.translations) {
        translationCache[lang] = builtinResult.translations;
        return builtinResult.translations;
      }

      lastBuiltinError = builtinResult.error;
    }

    const bundledBuiltinResult = await tryImportBundledTranslations(lang);
    if (bundledBuiltinResult.translations) {
      translationCache[lang] = bundledBuiltinResult.translations;
      return bundledBuiltinResult.translations;
    }

    lastBuiltinError = bundledBuiltinResult.error;

    if (lastBuiltinError) {
      writeStderrLine(
        `Failed to load JS translations for ${lang}: ${lastBuiltinError.message}`,
      );
    }

    // Return empty object if both directories fail
    // Cache it to avoid repeated failed attempts
    //
    // 日本語
    // 両方のディレクトリから読み込めなければ空のオブジェクトを返す。
    // 失敗を繰り返さないよう、その結果もキャッシュする。
    translationCache[lang] = {};
    return {};
  })();

  loadingPromises[lang] = loadPromise;

  // Clean up promise after completion to allow retry on next call if needed
  //
  // 日本語
  // 読み込みが終わったら Promise を取り除き、必要に応じて次回の呼び出しで再試行できるようにする。
  loadPromise.finally(() => {
    delete loadingPromises[lang];
  });

  return loadPromise;
}

function loadTranslations(lang: SupportedLanguage): TranslationDict {
  // Only return from cache (JS files require async loading)
  //
  // 日本語
  // JavaScript ファイルは非同期で読み込むため、ここではキャッシュだけを参照する。
  return translationCache[lang] || {};
}

// String interpolation
//
// 日本語
// 文字列への値の差し込み
function interpolate(
  template: string,
  params?: Record<string, string>,
): string {
  if (!params) return template;
  return template.replace(
    /\{\{(\w+)\}\}/g,
    (match, key) => params[key] ?? match,
  );
}

// Language setting helpers
//
// 日本語
// 言語設定の補助処理
export function resolveLanguage(
  lang: SupportedLanguage | 'auto',
): SupportedLanguage {
  if (lang === 'auto') {
    return detectSystemLanguage();
  }

  return resolveSupportedLanguage(lang) ?? lang;
}

// Public API
//
// 日本語
// 公開 API
export function setLanguage(lang: SupportedLanguage | 'auto'): void {
  const resolvedLang = resolveLanguage(lang);
  currentLanguage = resolvedLang;

  // Try to load translations synchronously (from cache only)
  //
  // 日本語
  // キャッシュにあれば辞書を同期的に読み込む。
  const loaded = loadTranslations(resolvedLang);
  translations = loaded;

  // Warn if translations are empty and JS file exists (requires async loading)
  //
  // 日本語
  // 辞書が空で JavaScript ファイルが存在する場合は、非同期読み込みが必要であることを警告する。
  if (Object.keys(loaded).length === 0) {
    const userJsPath = getLocalePath(resolvedLang, true);
    const builtinJsPath = getLocalePath(resolvedLang, false);
    if (fs.existsSync(userJsPath) || fs.existsSync(builtinJsPath)) {
      writeStderrLine(
        `Language file for ${resolvedLang} requires async loading. ` +
          `Use setLanguageAsync() instead, or call initializeI18n() first.`,
      );
    }
  }
}

export async function setLanguageAsync(
  lang: SupportedLanguage | 'auto',
): Promise<void> {
  const resolved = resolveLanguage(lang);
  const loaded = await loadTranslationsAsync(resolved);
  // Assigned together: a reader that sees the new language while `t()` still
  // returns the old strings would reseed its dedupe state against the wrong
  // dictionary and replay everything once the swap lands.
  //
  // 日本語
  // 言語と辞書は同時に切り替える。新しい言語を取得できるのに `t()` が古い文言を返すと、
  // 呼び出し側は誤った辞書を使って読み上げの重複排除状態を初期化し、
  // 辞書の切り替え後に会話全体がもう一度読み上げられる。
  currentLanguage = resolved;
  translations = loaded;
}

export function getCurrentLanguage(): SupportedLanguage {
  return currentLanguage;
}

export function t(key: string, params?: Record<string, string>): string {
  const translation = translations[key] ?? key;
  if (Array.isArray(translation)) {
    return key;
  }
  const template =
    typeof translation === 'function' ? translation(params ?? {}) : translation;
  return interpolate(template, params);
}

/**
 * Locale-aware tool display name for chat-stream badges. Looks up the
 * `toolDisplayName.<English display name>` key so tool labels never collide
 * with same-spelled generic UI strings (e.g. a standalone "Shell" label that
 * intentionally stays English). Falls back to the English display name when the
 * active locale has no entry, so English and untranslated tools are unaffected.
 *
 * 日本語
 * チャットのバッジに使うツール名を、現在の表示言語で取得する。
 * `toolDisplayName.<English display name>` を参照し、単独の「Shell」のように同じ綴りを持つ一般 UI のラベルとの衝突を防ぐ。
 * 現在のロケールに訳がなければ英語名を返す。英語表示と未翻訳のツールは今までと同じ表記になる。
 */
export function localizeToolDisplayName(displayName: string): string {
  const key = `toolDisplayName.${displayName}`;
  const translated = t(key);
  return translated === key ? displayName : translated;
}

/**
 * Get a translation that is an array of strings.
 *
 * 日本語
 * 文字列の配列として定義した訳文を取得する。
 * @param key The translation key
 *
 * 翻訳キー
 * @returns The array of strings, or an empty array if not found or not an array
 *
 * 文字列の配列。キーがないか、訳文が配列でない場合は空の配列
 */
export function ta(key: string): string[] {
  const translation = translations[key];
  if (Array.isArray(translation)) {
    return translation;
  }
  return [];
}

export async function initializeI18n(
  lang?: SupportedLanguage | 'auto',
): Promise<void> {
  await setLanguageAsync(lang ?? 'auto');
}

/**
 * Resolves the language setting from env / settings / auto-detect.
 * Shared by initializer.ts and extension commands that run before full init.
 *
 * 日本語
 * 環境変数、設定、自動判定を基に表示言語を解決する。
 * initializer.ts と、初期化完了前に動く拡張機能のコマンドで共用する。
 */
export function resolveLanguageSetting(
  settingsLanguage?: string,
): SupportedLanguage | 'auto' {
  return (process.env['QWEN_CODE_LANG'] || settingsLanguage || 'auto') as
    | SupportedLanguage
    | 'auto';
}
