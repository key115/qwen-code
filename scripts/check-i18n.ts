#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - CLI の UI 文言の多言語化（i18n）辞書 packages/cli/src/i18n/locales/<言語コード>.js を検査する。
// - ルートの `npm run check-i18n` → packages/cli の `tsx ../../scripts/check-i18n.ts` として実行され、
//   .github/workflows/ci.yml の CI ジョブでも走る。
// - 主な検査: (1) en.js のキーと値が一致しているか（英文そのものをキーにする方式のため）、
//   (2) 各言語のキー不足・余分なキー、(3) 必須キー（MUST_TRANSLATE_KEYS）が英語のままでないか、
//   (4) zh-TW（台湾華語）に簡体字や中国本土の語彙が混入していないか、(5) ソースで使われていないキー。
// - checkI18n() / printCheckI18nResult() は export され、scripts/tests/check-i18n.test.ts から
//   一時ディレクトリの辞書を渡してテストされる。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { glob } from 'glob';
import {
  MUST_TRANSLATE_KEYS,
  SUPPORTED_LANGUAGES,
} from '../packages/cli/src/i18n/index.js';
import type { LanguageDefinition } from '../packages/cli/src/i18n/languages.js';
import {
  getTranslationModuleExport,
  isTranslationDict,
  type TranslationDict,
} from '../packages/cli/src/i18n/translationDict.js';

// 【補足】言語ごとの集計結果。translatedKeys は「英語と異なる値になっているキー数」で、
// 進捗率（翻訳カバレッジ）の表示に使う。
export interface LocaleStats {
  code: string;
  id: string;
  totalKeys: number;
  translatedKeys: number;
  missingKeys: string[];
  extraKeys: string[];
  untranslatedMustKeys: string[];
}

// 【補足】checkI18n() の戻り値。errors が 1 件でもあれば CI 失敗、warnings は表示のみ。
export interface CheckResult {
  success: boolean;
  errors: string[];
  warnings: string[];
  stats: {
    totalKeys: number;
    unusedKeys: string[];
    unusedKeysOnlyInLocales?: string[];
    locales: LocaleStats[];
  };
}

// 【補足】テスト用の差し替え口。未指定なら実リポジトリの辞書・ソース・言語定義を使う。
// `?:` は省略可能プロパティ（Java でいえば null 許容のフィールド）を表す。
// `Pick<T, K>` は型 T から K のプロパティだけを抜き出す TypeScript のユーティリティ型。
export interface CheckI18nOptions {
  localesDir?: string;
  sourceDir?: string;
  supportedLanguages?: readonly Pick<
    LanguageDefinition,
    'code' | 'id' | 'strictParity'
  >[];
  mustTranslateKeys?: readonly string[];
  strictKeyParityLocales?: ReadonlySet<string>;
}

export interface PrintCheckI18nOptions {
  writeUnusedKeysJson?: boolean;
  unusedKeysOutputPath?: string;
}

// 【補足】ESM では CommonJS の __dirname が無いため、import.meta.url（このファイルの file:// URL）から自前で作る。
const __dirname = dirname(fileURLToPath(import.meta.url));
const WRITE_UNUSED_KEYS_FLAG = '--write-unused-locale-keys';
const WRITE_UNUSED_KEYS_ENV = 'QWEN_CHECK_I18N_WRITE_UNUSED_KEYS';
const EN_SEMANTIC_KEY_EXCEPTIONS: ReadonlySet<string> = new Set([
  // Multi-line copy is intentionally keyed by a stable identifier so wording
  // changes do not silently break locale lookup.
  // 日本語: 複数行の文言は、言い回しを変えたときに各言語の参照が黙って壊れないよう、
  // 英文ではなく安定した識別子をキーにしている（en.js でキー≠値を許す例外）。
  'auto_mode.entry_notice',
]);

// 【補足】未使用キーの JSON レポートを書き出すかどうか。CLI フラグ
// `--write-unused-locale-keys` か環境変数 QWEN_CHECK_I18N_WRITE_UNUSED_KEYS=1 で有効になる。
// 既定では CI で余計なファイルを作らないよう書き出さない。
export function shouldWriteUnusedKeysJson(): boolean {
  return (
    process.argv.includes(WRITE_UNUSED_KEYS_FLAG) ||
    process.env[WRITE_UNUSED_KEYS_ENV] === '1'
  );
}

/**
 * Substrings that should not appear in zh-TW (Taiwan Traditional Chinese) values.
 *
 * Three categories of regressions we want to catch automatically:
 *   1. Variant Traditional characters that OpenCC s2t produces by default but
 *      Taiwan does not use as primary forms (e.g. 爲, 啓).
 *   2. Mainland-Chinese vocabulary whose characters are valid Traditional but
 *      the word itself is not used in Taiwan (e.g. 服務器, 菜單, 鏈接).
 *   3. Pure Simplified Chinese characters that would only appear if OpenCC
 *      was not run at all (e.g. 为, 启, 链).
 *
 * Deliberately excluded to avoid false positives:
 *   - 禁用 / 配置 / 設置 — standard in Taiwan.
 *   - 文件 — contextual (can legitimately mean "document").
 *   - 打開 — colloquially common in Taiwan even if 開啟 is preferred for UI.
 *   - Bare 鏈 — valid in 區塊鏈 etc.; only the bigram 鏈接 is flagged.
 *
 * Known limitation: matching is plain substring (`includes()`) and does not
 * respect Chinese word boundaries. Bigram patterns can therefore false-positive
 * across compound-word boundaries — e.g. `區塊鏈接口` (= `區塊鏈` + `接口`)
 * contains the substring `鏈接` even though neither word is wrong. When this
 * happens, add the affected translation key to ZH_TW_ALLOWED_EXCEPTIONS below
 * with a brief justification, rather than weakening the pattern list.
 *
 * 日本語
 * zh-TW（台湾の繁体字中国語）の訳文に含まれてはいけない部分文字列。
 *
 * 自動で検出したい退行（regression）は次の 3 種類:
 *   1. OpenCC（簡体→繁体変換ツール）の s2t が既定で出力するが、台湾では標準字形として
 *      使わない異体字（例: 爲, 啓）。
 *   2. 字自体は正しい繁体字だが、語として台湾では使われない中国本土の語彙（例: 服務器, 菜單, 鏈接）。
 *   3. OpenCC をまったく通さなかった場合にだけ現れる純粋な簡体字（例: 为, 启, 链）。
 *
 * 誤検出を避けるため、あえて除外しているもの:
 *   - 禁用 / 配置 / 設置 — 台湾でも標準的。
 *   - 文件 — 文脈次第（「文書」の意味で正当に使われうる）。
 *   - 打開 — UI では 開啟 が好まれるが、台湾の口語でもよく使われる。
 *   - 単独の 鏈 — 區塊鏈（ブロックチェーン）などで正当。二字の 鏈接 だけを検出する。
 *
 * 既知の制限: 照合は単純な部分文字列一致（`includes()`）で、中国語の単語境界を考慮しない。
 * そのため二字パターンが複合語の境界をまたいで誤検出することがある。例えば `區塊鏈接口`
 * （= `區塊鏈` + `接口`）はどちらの語も誤りではないのに部分文字列 `鏈接` を含む。
 * その場合はパターン一覧を弱めるのではなく、該当する翻訳キーを下の
 * ZH_TW_ALLOWED_EXCEPTIONS に短い理由付きで追加すること。
 */
const ZH_TW_FORBIDDEN_PATTERNS_RAW: ReadonlyArray<{
  pattern: string;
  preferred: string;
}> = [
  // Variant Traditional characters from OpenCC s2t output
  // 日本語: OpenCC s2t の出力に由来する異体字
  { pattern: '爲', preferred: '為' },
  { pattern: '啓', preferred: '啟' },
  // Mainland-Chinese vocabulary (valid Traditional chars, wrong word for Taiwan)
  // 日本語: 中国本土の語彙（字は正しい繁体字だが、台湾では使わない語）
  { pattern: '曆史', preferred: '歷史' },
  { pattern: '鏈接', preferred: '連結' },
  { pattern: '菜單', preferred: '選單' },
  { pattern: '服務器', preferred: '伺服器' },
  // Same Mainland vocabulary written in Simplified form
  // 日本語: 上と同じ本土語彙を簡体字で書いたもの
  { pattern: '菜单', preferred: '選單' },
  { pattern: '服务器', preferred: '伺服器' },
  { pattern: '链接', preferred: '連結' },
  { pattern: '历史', preferred: '歷史' },
  // Pure Simplified characters (no ambiguity with valid Traditional usage)
  // 日本語: 純粋な簡体字（正しい繁体字の用法と紛れる余地がないもの）
  { pattern: '为', preferred: '為' },
  { pattern: '启', preferred: '啟' },
  { pattern: '历', preferred: '歷' },
  { pattern: '链', preferred: '鏈/連' },
  { pattern: '选', preferred: '選' },
  { pattern: '删', preferred: '刪' },
  { pattern: '扩', preferred: '擴' },
  { pattern: '设', preferred: '設' },
  { pattern: '详', preferred: '詳' },
  { pattern: '认', preferred: '認' },
];

// Sorted longest-first so that more specific patterns (e.g. `历史`) are matched
// before their constituent characters (`历`), avoiding duplicate findings on
// the same translation value.
// 日本語: 長いパターン順に並べ替え、より具体的なパターン（例: `历史`）をその構成文字（`历`）より
// 先に照合させる。同じ訳文に対して重複した指摘が出るのを防ぐため。
const ZH_TW_FORBIDDEN_PATTERNS = [...ZH_TW_FORBIDDEN_PATTERNS_RAW].sort(
  (a, b) => b.pattern.length - a.pattern.length,
);

/**
 * Translation keys whose zh-TW value is allowed to contain an otherwise
 * forbidden substring. Use this as an escape hatch when a legitimate
 * translation needs a normally-banned character or word — add the key here
 * with a comment explaining why, instead of weakening the global pattern list.
 *
 * Example:
 *   'Open block explorer for {{address}}': '...區塊鏈瀏覽器...', // 區塊鏈 = blockchain
 *
 * 日本語
 * zh-TW の値に、本来は禁止されている部分文字列を含めてよい翻訳キーの一覧。
 * 正当な翻訳がどうしても禁止文字・禁止語を必要とする場合の逃げ道（escape hatch）として使う。
 * グローバルなパターン一覧を弱めるのではなく、ここにキーを追加し、理由をコメントで書くこと。
 * （例は上の英語部分を参照）
 */
const ZH_TW_ALLOWED_EXCEPTIONS: ReadonlySet<string> = new Set<string>([
  // (empty — no legitimate exceptions today)
  // 日本語: （空 — 現時点で正当な例外はない）
]);

/**
 * Walk every translation value and report any value containing a forbidden
 * substring. Iterating over the parsed dict (rather than the raw file)
 * lets us report the offending key, and avoids matching characters inside
 * file-level comments or JS syntax.
 *
 * Only the longest matching pattern per value is reported, to keep CI output
 * focused on the most actionable fix.
 *
 * 日本語
 * すべての翻訳値を走査し、禁止部分文字列を含む値を報告する。生のファイルではなく
 * パース済みの辞書を走査することで、問題のキー名を報告でき、ファイル中のコメントや
 * JS 構文内の文字に誤って一致することも避けられる。
 *
 * CI の出力を最も対処しやすい修正に絞るため、1 つの値につき最長一致のパターンだけを報告する
 * （ZH_TW_FORBIDDEN_PATTERNS が長い順なので、最初に一致した時点で break する）。
 * 【補足】値が配列（複数形などで複数の文言を持つ場合）のときは各要素を検査する。
 */
export function findForbiddenZhTwPatterns(
  translations: TranslationDict,
): Array<{ key: string; pattern: string; preferred: string }> {
  const findings: Array<{ key: string; pattern: string; preferred: string }> =
    [];

  for (const [key, value] of Object.entries(translations)) {
    if (ZH_TW_ALLOWED_EXCEPTIONS.has(key)) continue;
    const candidates = Array.isArray(value) ? value : [value];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue;
      for (const { pattern, preferred } of ZH_TW_FORBIDDEN_PATTERNS) {
        if (candidate.includes(pattern)) {
          findings.push({ key, pattern, preferred });
          break;
        }
      }
    }
  }

  return findings;
}

// 【補足】言語ファイル（ESM モジュール）を動的 import で読み込み、辞書オブジェクトを取り出す。
// Windows でも import() できるよう、パスを file:// URL に変換している。
// export の形（default かどうか等）の差は getTranslationModuleExport()（translationDict.ts）が吸収する。
async function loadTranslationsFile(
  filePath: string,
): Promise<TranslationDict> {
  const fileUrl = pathToFileURL(filePath).href;
  const module = await import(fileUrl);
  const result = getTranslationModuleExport(module);

  if (!isTranslationDict(result)) {
    throw new Error(`Invalid locale module: ${filePath}`);
  }

  return result as TranslationDict;
}

// 【補足】content の startPos にある引用符から始まる文字列リテラルを読み取り、
// エスケープ（\\, \n, \t, \r, 引用符）を解釈した値と閉じ引用符の位置を返す。
// 閉じ引用符が見つからなければ null。TypeScript のパーサーを使わない簡易字句解析。
function extractStringLiteral(
  content: string,
  startPos: number,
  quote: string,
): { value: string; endPos: number } | null {
  let pos = startPos + 1;
  let value = '';
  let escaped = false;

  while (pos < content.length) {
    const char = content[pos];

    if (escaped) {
      if (char === '\\') {
        value += '\\';
      } else if (char === quote) {
        value += quote;
      } else if (char === 'n') {
        value += '\n';
      } else if (char === 't') {
        value += '\t';
      } else if (char === 'r') {
        value += '\r';
      } else {
        value += char;
      }
      escaped = false;
    } else if (char === '\\') {
      escaped = true;
    } else if (char === quote) {
      return { value, endPos: pos };
    } else {
      value += char;
    }

    pos++;
  }

  return null;
}

// 【補足】ソースコード中で実際に使われている翻訳キーを集める。
// 手順:
// 1. sourceDir 配下の .ts/.tsx（テスト・dist・node_modules を除く）を列挙する。
// 2. 正規表現 `\bta?\s*\(` で `t(` または `ta(`（翻訳関数呼び出し）を探す。
// 3. 括弧の直後（空白を飛ばして）が ' か " の文字列リテラルなら、その値をキーとして記録する。
// テンプレートリテラルや変数を渡している呼び出しは検出できない（未使用と誤判定されうる）。
async function extractUsedKeys(sourceDir: string): Promise<Set<string>> {
  const usedKeys = new Set<string>();

  const files = await glob('**/*.{ts,tsx}', {
    cwd: sourceDir,
    ignore: [
      '**/node_modules/**',
      '**/dist/**',
      '**/*.test.ts',
      '**/*.test.tsx',
    ],
  });

  for (const file of files) {
    const filePath = path.join(sourceDir, file);

    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      const tCallRegex = /\bta?\s*\(/g;
      let match: RegExpExecArray | null;

      while ((match = tCallRegex.exec(content)) !== null) {
        let pos = match.index + match[0].length;

        while (pos < content.length && /\s/.test(content[pos])) {
          pos++;
        }

        if (pos >= content.length) {
          continue;
        }

        const char = content[pos];
        if (char === "'" || char === '"') {
          const result = extractStringLiteral(content, pos, char);
          if (result) {
            usedKeys.add(result.value);
          }
        }
      }
    } catch {
      continue;
    }
  }

  return usedKeys;
}

// 【補足】このプロジェクトの i18n は「英文そのものをキーにする」方式なので、en.js では
// キーと値が同一でなければならない（例外は EN_SEMANTIC_KEY_EXCEPTIONS のみ）。配列値は対象外。
function checkKeyValueConsistency(enTranslations: TranslationDict): string[] {
  const errors: string[] = [];

  for (const [key, value] of Object.entries(enTranslations)) {
    if (Array.isArray(value)) {
      continue;
    }

    if (key !== value && !EN_SEMANTIC_KEY_EXCEPTIONS.has(key)) {
      errors.push(`Key-value mismatch in en.js: "${key}" !== "${value}"`);
    }
  }

  return errors;
}

// 【補足】値は文字列または文字列配列なので、JSON 文字列化して深い比較を簡易に行う。
function translationValuesMatch(
  left: TranslationValue | undefined,
  right: TranslationValue | undefined,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// 【補足】英語と異なる値になっているキーの数＝実質的に翻訳済みのキー数を数える。
function countTranslatedKeys(
  enTranslations: TranslationDict,
  localeTranslations: TranslationDict,
): number {
  let translatedKeys = 0;

  for (const [key, enValue] of Object.entries(enTranslations)) {
    if (
      key in localeTranslations &&
      !translationValuesMatch(localeTranslations[key], enValue)
    ) {
      translatedKeys++;
    }
  }

  return translatedKeys;
}

function findUnusedKeys(allKeys: Set<string>, usedKeys: Set<string>): string[] {
  return Array.from(allKeys)
    .filter((key) => !usedKeys.has(key))
    .sort();
}

function saveKeysOnlyInLocalesToJson(
  keysOnlyInLocales: string[],
  outputPath: string,
): void {
  try {
    const data = {
      keys: keysOnlyInLocales,
      count: keysOnlyInLocales.length,
    };
    fs.writeFileSync(outputPath, `${JSON.stringify(data, null, 2)}\n`);
    console.log(`Keys that exist only in locale files saved to: ${outputPath}`);
  } catch (error) {
    console.error(`Failed to save keys to JSON file: ${error}`);
  }
}

// 【補足】未使用キーのうち、言語ファイル以外のソースのどこにも文字列として現れないものを返す。
// extractUsedKeys() は `t('...')` 形式しか拾えないので、定数経由などで参照されているキーを
// 「削除してよい」と誤判定しないための二次チェック。結果は削除候補として表示される。
async function findKeysOnlyInLocales(
  unusedKeys: string[],
  sourceDir: string,
  localesDir: string,
): Promise<string[]> {
  if (unusedKeys.length === 0) {
    return [];
  }

  const keysOnlyInLocales: string[] = [];
  const localesDirName = path.basename(localesDir);

  const files = await glob('**/*.{ts,tsx}', {
    cwd: sourceDir,
    ignore: [
      '**/node_modules/**',
      '**/dist/**',
      '**/*.test.ts',
      '**/*.test.tsx',
      `**/${localesDirName}/**`,
    ],
  });

  const foundKeys = new Set<string>();

  for (const file of files) {
    const filePath = path.join(sourceDir, file);

    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      for (const key of unusedKeys) {
        if (!foundKeys.has(key) && content.includes(key)) {
          foundKeys.add(key);
        }
      }
    } catch {
      continue;
    }
  }

  for (const key of unusedKeys) {
    if (!foundKeys.has(key)) {
      keysOnlyInLocales.push(key);
    }
  }

  return keysOnlyInLocales;
}

// 【補足】検査のメイン関数。処理の流れ:
// 1. 設定（辞書ディレクトリ・ソース・言語一覧・必須キー・厳密一致が必要な言語）を決める。
// 2. EN_SEMANTIC_KEY_EXCEPTIONS が必須キーにも登録されているか確認する。
// 3. 各言語ファイルを読み込み（失敗はエラーとして記録）、en が読めなければ即終了。
// 4. en のキー＝値チェック、各言語の不足/余分/英語のままの必須キーを検査する。
//    strictParity の言語は不足・余分がすべてエラー、それ以外は必須キーだけエラーで残りは警告。
// 5. zh-TW の語彙チェック、未使用キーの検出を行い、結果をまとめて返す。
export async function checkI18n(
  options: CheckI18nOptions = {},
): Promise<CheckResult> {
  const errors: string[] = [];
  const warnings: string[] = [];

  const localesDir =
    options.localesDir ??
    path.join(__dirname, '../packages/cli/src/i18n/locales');
  const sourceDir =
    options.sourceDir ?? path.join(__dirname, '../packages/cli/src');
  const supportedLanguages = options.supportedLanguages ?? SUPPORTED_LANGUAGES;
  const mustTranslateKeys = options.mustTranslateKeys ?? MUST_TRANSLATE_KEYS;
  const mustTranslateKeySet = new Set(mustTranslateKeys);
  const strictKeyParityLocales =
    options.strictKeyParityLocales ??
    new Set(
      supportedLanguages
        .filter((language) => language.strictParity)
        .map((language) => language.code),
    );

  const builtinMustTranslateKeySet = new Set(MUST_TRANSLATE_KEYS);
  // 【補足】キー≠値の例外キーは英語のままだと意味をなさない（識別子が表示される）ので、
  // 必ず各言語で翻訳される必須キーにも入っていることを要求する。
  for (const key of EN_SEMANTIC_KEY_EXCEPTIONS) {
    if (!builtinMustTranslateKeySet.has(key)) {
      errors.push(
        `English semantic key exception must be listed in MUST_TRANSLATE_KEYS: "${key}"`,
      );
    }
  }

  const localeDefinitions = supportedLanguages.map((language) => ({
    code: language.code,
    id: language.id,
    path: path.join(localesDir, `${language.code}.js`),
  }));

  const localeTranslations = new Map<string, TranslationDict>();

  for (const locale of localeDefinitions) {
    try {
      localeTranslations.set(
        locale.code,
        await loadTranslationsFile(locale.path),
      );
    } catch (error) {
      errors.push(
        `Failed to load ${locale.code}.js: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const enTranslations = localeTranslations.get('en');
  // 【補足】基準となる en が読めないと以降の比較ができないので、ここで失敗結果を返す。
  if (!enTranslations) {
    return {
      success: false,
      errors,
      warnings,
      stats: {
        totalKeys: 0,
        unusedKeys: [],
        locales: [],
      },
    };
  }

  errors.push(...checkKeyValueConsistency(enTranslations));

  const enKeys = new Set(Object.keys(enTranslations));
  const localeStats: LocaleStats[] = [];

  for (const locale of localeDefinitions) {
    if (locale.code === 'en') {
      continue;
    }

    const translations = localeTranslations.get(locale.code);
    if (!translations) {
      continue;
    }

    const localeKeys = new Set(Object.keys(translations));
    const missingKeys = Array.from(enKeys)
      .filter((key) => !localeKeys.has(key))
      .sort();
    const extraKeys = Array.from(localeKeys)
      .filter((key) => !enKeys.has(key))
      .sort();
    const untranslatedMustKeys = mustTranslateKeys.filter((key) => {
      const value = translations[key];
      return (
        value === undefined ||
        translationValuesMatch(value, enTranslations[key])
      );
    });
    const translatedKeys = countTranslatedKeys(enTranslations, translations);

    localeStats.push({
      code: locale.code,
      id: locale.id,
      totalKeys: enKeys.size,
      translatedKeys,
      missingKeys,
      extraKeys,
      untranslatedMustKeys,
    });

    const requiresStrictKeyParity = strictKeyParityLocales.has(locale.code);
    // 【補足】strictParity（キー完全一致必須）の言語かどうかで、不足・余分キーをエラーにするか警告にするかを切り替える。

    if (missingKeys.length > 0) {
      if (requiresStrictKeyParity) {
        for (const key of missingKeys) {
          errors.push(`Missing translation in ${locale.code}.js: "${key}"`);
        }
      } else {
        const missingRequiredKeys = missingKeys.filter((key) =>
          mustTranslateKeySet.has(key),
        );
        const missingOptionalKeyCount =
          missingKeys.length - missingRequiredKeys.length;

        for (const key of missingRequiredKeys) {
          errors.push(
            `Missing required translation in ${locale.code}.js: "${key}"`,
          );
        }

        if (missingOptionalKeyCount > 0) {
          warnings.push(
            `${locale.code}.js is missing ${missingOptionalKeyCount} non-required translation keys`,
          );
        }
      }
    }

    if (extraKeys.length > 0) {
      if (requiresStrictKeyParity) {
        for (const key of extraKeys) {
          errors.push(
            `Extra key in ${locale.code}.js (not in en.js): "${key}"`,
          );
        }
      } else {
        warnings.push(
          `${locale.code}.js has ${extraKeys.length} keys not present in en.js`,
        );
      }
    }

    for (const key of untranslatedMustKeys) {
      errors.push(
        `Required translation still falls back to English in ${locale.code}.js: "${key}"`,
      );
    }
  }

  // Check zh-TW.js for Taiwan-vocabulary regressions (raw OpenCC output,
  // Mainland-Chinese vocabulary, or Simplified characters slipping in).
  // 日本語: zh-TW.js に台湾語彙としての退行（OpenCC の生出力、中国本土の語彙、簡体字の混入）がないか検査する。
  const zhTWTranslations = localeTranslations.get('zh-TW');
  if (zhTWTranslations) {
    for (const { key, pattern, preferred } of findForbiddenZhTwPatterns(
      zhTWTranslations,
    )) {
      errors.push(
        `Non-Taiwan vocabulary in zh-TW.js at "${key}": "${pattern}" should be "${preferred}"`,
      );
    }
  }

  const usedKeys = await extractUsedKeys(sourceDir);
  // 【補足】実リポジトリでの実行時（sourceDir 未指定）は、core パッケージの utils でも
  // 翻訳キーが使われているため、そこも使用キーに含める。
  if (options.sourceDir === undefined) {
    const sharedKeys = await extractUsedKeys(
      path.join(__dirname, '../packages/core/src/utils'),
    );
    for (const key of sharedKeys) usedKeys.add(key);
  }
  const unusedKeys = findUnusedKeys(enKeys, usedKeys);
  const unusedKeysOnlyInLocales =
    unusedKeys.length > 0
      ? await findKeysOnlyInLocales(unusedKeys, sourceDir, localesDir)
      : [];

  if (unusedKeys.length > 0) {
    warnings.push(`Found ${unusedKeys.length} unused translation keys`);
  }

  return {
    success: errors.length === 0,
    errors,
    warnings,
    stats: {
      totalKeys: enKeys.size,
      unusedKeys,
      unusedKeysOnlyInLocales,
      locales: localeStats,
    },
  };
}

// 【補足】checkI18n() の結果を人が読める形でコンソールに出す（言語別カバレッジ、警告、
// 未使用キー最大 10 件、言語ファイルにしか存在しないキー）。必要なら JSON レポートも書き出す。
// errors の表示は main() 側で行う。
export function printCheckI18nResult(
  result: CheckResult,
  options: PrintCheckI18nOptions = {},
): void {
  console.log('\n=== i18n Check Results ===\n');
  console.log(`Total keys: ${result.stats.totalKeys}\n`);
  console.log('Locale coverage:');

  for (const locale of result.stats.locales) {
    const coverage =
      locale.totalKeys > 0
        ? ((locale.translatedKeys / locale.totalKeys) * 100).toFixed(1)
        : '0.0';

    console.log(
      `  - ${locale.id} (${locale.code}): ${locale.translatedKeys}/${locale.totalKeys} translated (${coverage}%)`,
    );
  }

  console.log();

  if (result.warnings.length > 0) {
    console.log('⚠️  Warnings:');
    result.warnings.forEach((warning) => console.log(`  - ${warning}`));

    if (
      result.stats.unusedKeys.length > 0 &&
      result.stats.unusedKeys.length <= 10
    ) {
      console.log('\nUnused keys:');
      result.stats.unusedKeys.forEach((key) => console.log(`  - "${key}"`));
    } else if (result.stats.unusedKeys.length > 10) {
      console.log(
        `\nUnused keys (showing first 10 of ${result.stats.unusedKeys.length}):`,
      );
      result.stats.unusedKeys
        .slice(0, 10)
        .forEach((key) => console.log(`  - "${key}"`));
    }

    if (
      result.stats.unusedKeysOnlyInLocales &&
      result.stats.unusedKeysOnlyInLocales.length > 0
    ) {
      console.log(
        '\n⚠️  The following keys exist ONLY in locale files and nowhere else in the codebase:',
      );
      console.log(
        '   Please review these keys - they might be safe to remove.',
      );
      result.stats.unusedKeysOnlyInLocales.forEach((key) =>
        console.log(`  - "${key}"`),
      );

      if (options.writeUnusedKeysJson) {
        const outputPath =
          options.unusedKeysOutputPath ??
          path.join(__dirname, 'unused-keys-only-in-locales.json');
        saveKeysOnlyInLocalesToJson(
          result.stats.unusedKeysOnlyInLocales,
          outputPath,
        );
      } else {
        console.log(
          `\nJSON report not written. Re-run with ${WRITE_UNUSED_KEYS_FLAG} or ${WRITE_UNUSED_KEYS_ENV}=1 to update it.`,
        );
      }
    }

    console.log();
  }
}

// 【補足】CLI エントリポイント。エラーがあれば一覧を出して終了コード 1（CI 失敗）にする。
async function main() {
  const result = await checkI18n();

  printCheckI18nResult(result, {
    writeUnusedKeysJson: shouldWriteUnusedKeysJson(),
  });

  if (result.errors.length > 0) {
    console.log('❌ Errors:');
    result.errors.forEach((error) => console.log(`  - ${error}`));
    console.log();
    process.exit(1);
  }

  console.log('✅ All checks passed!\n');
}

// 【補足】直接実行されたときだけ main() を走らせる（テストから import した場合は実行しない）。
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error('❌ Fatal error:', error);
    process.exit(1);
  });
}
