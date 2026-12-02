/**
 * @license
 * Copyright 2025 Qwen team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Utilities for managing the LLM output language rule file.
 * This file handles the creation and maintenance of ~/.qwen/output-language.md
 * which instructs the LLM to respond in the user's preferred language.
 *
 * 日本語
 * LLM の応答言語を指定するルールファイルを扱う補助処理。
 * ~/.qwen/output-language.md を作成・管理し、利用者が指定した言語で応答するよう LLM に伝える。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core';
import { getLanguageNameFromLocale } from './index.js';
import { SUPPORTED_LANGUAGES } from './languages.js';

const LLM_OUTPUT_LANGUAGE_RULE_FILENAME = 'output-language.md';
const LLM_OUTPUT_LANGUAGE_MARKER_PREFIX = 'qwen-code:llm-output-language:';

/** Special value meaning "follow the user's input language" （ユーザーが入力した言語に合わせることを示す値。） */
export const OUTPUT_LANGUAGE_AUTO = 'auto';

/**
 * Checks if a value represents the "auto" setting.
 *
 * 日本語
 * 設定値が `auto` を表すかどうかを判定する。
 */
export function isAutoLanguage(value: string | undefined | null): boolean {
  return !value || value.toLowerCase() === OUTPUT_LANGUAGE_AUTO;
}

/**
 * Normalizes a language input to its canonical form.
 * Converts known locale codes (e.g., "zh", "ru") to full names (e.g., "Chinese", "Russian").
 * Unknown inputs are returned as-is to support any language name.
 *
 * 日本語
 * 入力された言語名・コードを標準の表記にそろえる。
 * `zh` や `ru` などの既知のコードを `Chinese`、`Russian` などの正式名に変換する。
 * 任意の言語名を指定できるよう、登録されていない入力はそのまま返す。
 */
export function normalizeOutputLanguage(language: string): string {
  const normalized = language.trim().replace(/_/g, '-').toLowerCase();
  const knownLanguageName = SUPPORTED_LANGUAGES.find(
    (supportedLanguage) =>
      supportedLanguage.fullName.toLowerCase() === normalized,
  );
  if (knownLanguageName) {
    return knownLanguageName.fullName;
  }

  const knownLocaleCode = SUPPORTED_LANGUAGES.some((supportedLanguage) => {
    const code = supportedLanguage.code.toLowerCase();
    const id = supportedLanguage.id.toLowerCase();
    return (
      normalized === code ||
      normalized === id ||
      normalized.startsWith(`${code}-`) ||
      normalized.startsWith(`${id}-`) ||
      normalized.startsWith(`${code}.`) ||
      normalized.startsWith(`${id}.`) ||
      normalized.startsWith(`${code}@`) ||
      normalized.startsWith(`${id}@`)
    );
  });
  if (!knownLocaleCode) {
    return language;
  }

  return getLanguageNameFromLocale(normalized);
}

/**
 * Resolves an explicit output language to its canonical form.
 *
 * 日本語
 * 明示的に指定した応答言語を標準の表記にそろえる。
 */
export function resolveOutputLanguage(value: string): string {
  if (isAutoLanguage(value)) {
    throw new Error(
      'resolveOutputLanguage does not accept auto; use resolveOutputLanguageOrPreserveAuto instead.',
    );
  }
  return normalizeOutputLanguage(value);
}

/**
 * Preserves 'auto' as the dynamic same-language mode, otherwise resolves an
 * explicit language to its canonical form.
 *
 * 日本語
 * 'auto' を保持し、入力に応じて言語を切り替える。
 * 明示された言語名は標準の表記にそろえる。
 */
export function resolveOutputLanguageOrPreserveAuto(
  value: string | undefined | null,
): string {
  return isAutoLanguage(value)
    ? OUTPUT_LANGUAGE_AUTO
    : resolveOutputLanguage(value!);
}

/**
 * Returns the path to the LLM output language rule file (~/.qwen/output-language.md).
 *
 * 日本語
 * LLM の応答言語ルールファイル（~/.qwen/output-language.md）のパスを返す。
 */
export function getOutputLanguageFilePath(): string {
  return path.join(
    Storage.getGlobalQwenDir(),
    LLM_OUTPUT_LANGUAGE_RULE_FILENAME,
  );
}

/**
 * Sanitizes a language string for use in an HTML comment marker.
 * Removes characters that could break HTML comment syntax.
 *
 * 日本語
 * 言語名を HTML コメントのマーカーで使える形式にする。
 * コメントの構文を壊すおそれがある文字は取り除く。
 */
function sanitizeForMarker(language: string): string {
  return language
    .replace(/[\r\n]/g, ' ')
    .replace(/--!?>/g, '')
    .replace(/--/g, '');
}

/**
 * Generates the content for the LLM output language rule file.
 *
 * 日本語
 * LLM の応答言語ルールファイルの本文を組み立てる。
 */
function generateOutputLanguageFileContent(language: string): string {
  const safeLanguage = sanitizeForMarker(language);
  if (isAutoLanguage(language)) {
    return `# Output language preference: ${OUTPUT_LANGUAGE_AUTO}
<!-- ${LLM_OUTPUT_LANGUAGE_MARKER_PREFIX} ${OUTPUT_LANGUAGE_AUTO} -->

## Rule
Respond in the same language as the user's input.

## Exception
If the user **explicitly** requests a response in a specific language (e.g., "please reply in English"), switch to the user's requested language for the remainder of the conversation.

## Mixed-language input
If the user mixes languages, use the language that best matches the user's main request.

## Keep technical artifacts unchanged
Do **not** translate or rewrite:
- Code blocks, CLI commands, file paths, stack traces, logs, JSON keys, identifiers
- Exact quoted text from the user (keep quotes verbatim)

## Tool / system outputs
Raw tool/system outputs may contain fixed-format English. Preserve them verbatim, and if needed, add a short explanation in the user's language below.
`;
  }

  return `# Output language preference: ${language}
<!-- ${LLM_OUTPUT_LANGUAGE_MARKER_PREFIX} ${safeLanguage} -->

## Rule
You MUST always respond in **${language}** regardless of the user's input language.
This is a mandatory requirement, not a preference.

## Exception
If the user **explicitly** requests a response in a specific language (e.g., "please reply in English", "用中文回答"), switch to the user's requested language for the remainder of the conversation.

## Keep technical artifacts unchanged
Do **not** translate or rewrite:
- Code blocks, CLI commands, file paths, stack traces, logs, JSON keys, identifiers
- Exact quoted text from the user (keep quotes verbatim)

## Tool / system outputs
Raw tool/system outputs may contain fixed-format English. Preserve them verbatim, and if needed, add a short **${language}** explanation below.
`;
}

/**
 * Extracts the language from the content of an output language rule file.
 * Supports both the new marker format and legacy heading format.
 *
 * 日本語
 * 応答言語ルールファイルの本文から言語を取得する。
 * 現行のマーカーと旧形式の見出しの両方に対応する。
 */
function parseOutputLanguageFromContent(content: string): string | null {
  // Primary: machine-readable marker (e.g., <!-- qwen-code:llm-output-language: 中文 -->)
  //
  // 日本語
  // まず機械で読み取るマーカーを確認する（例 `<!-- qwen-code:llm-output-language: 中文 -->`）。
  const markerRegex = new RegExp(
    String.raw`<!--\s*${LLM_OUTPUT_LANGUAGE_MARKER_PREFIX}\s*(.*?)\s*-->`,
    'i',
  );
  const markerMatch = content.match(markerRegex);
  if (markerMatch?.[1]?.trim()) {
    return markerMatch[1].trim();
  }

  // Fallback: legacy heading format (e.g., # CRITICAL: Chinese Output Language Rule)
  //
  // 日本語
  // マーカーがなければ旧形式の見出しを探す（例 `# CRITICAL: Chinese Output Language Rule`）。
  const headingMatch = content.match(
    /^#.*?CRITICAL:\s*(.*?)\s+Output Language Rule\b/im,
  );
  if (headingMatch?.[1]?.trim()) {
    return headingMatch[1].trim();
  }

  return null;
}

/**
 * Reads the current output-language file content.
 *
 * 日本語
 * 現在の応答言語ルールファイルの本文を読み取る。
 */
function readOutputLanguageFileContent(): string | null {
  const filePath = getOutputLanguageFilePath();
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}

function isGeneratedFixedOutputLanguageFileContent(
  content: string,
  language: string,
): boolean {
  const normalizedContent = content.replace(/\r\n/g, '\n');
  const headings = normalizedContent.match(/^#{1,2}\s+.+$/gm) ?? [];

  return (
    normalizedContent.includes(
      `<!-- ${LLM_OUTPUT_LANGUAGE_MARKER_PREFIX} ${sanitizeForMarker(language)} -->`,
    ) &&
    headings.length === 5 &&
    headings[0] === `# Output language preference: ${language}` &&
    headings.includes('## Rule') &&
    headings.includes('## Exception') &&
    headings.includes('## Keep technical artifacts unchanged') &&
    headings.includes('## Tool / system outputs') &&
    normalizedContent.includes(`**${language}**`) &&
    normalizedContent.includes('You MUST always respond')
  );
}

/**
 * Writes the output language rule file with the given language.
 *
 *
 * 日本語
 * 指定の言語で応答言語ルールファイルを書き込む。
 * @param targetPath - When provided, write to this path instead of the
 *   global default.  Callers should pass `config.getOutputLanguageFilePath()`
 *   so the file that the session actually reads is the one being updated.
 *
 * 指定時はグローバルの既定パスに代わって使う。
 *   実際にセッションが読むファイルを更新するため、呼び出し元は `config.getOutputLanguageFilePath()` の値を渡す。
 */
export function writeOutputLanguageFile(
  language: string,
  targetPath?: string,
): void {
  const filePath = targetPath ?? getOutputLanguageFilePath();
  const content = generateOutputLanguageFileContent(language);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
}

/**
 * Updates the LLM output language rule file based on the setting value.
 * Preserves 'auto' as a dynamic same-language rule, and resolves explicit
 * languages before writing.
 *
 *
 * 日本語
 * 設定値を基に LLM の応答言語ルールファイルを更新する。
 * 'auto' はその都度入力と同じ言語を選ぶ応答ルールとして保存し、明示した言語は書き込む前に標準表記にそろえる。
 * @param targetPath - Forwarded to {@link writeOutputLanguageFile}.
 *
 * {@link writeOutputLanguageFile} にそのまま渡す。
 */
export function updateOutputLanguageFile(
  settingValue: string,
  targetPath?: string,
): void {
  const resolved = resolveOutputLanguageOrPreserveAuto(settingValue);
  writeOutputLanguageFile(resolved, targetPath);
}

/**
 * Writes the output-language file to the correct (config-bound) path and,
 * when no path was known yet (first-time creation), registers the global
 * default on the config so subsequent reads are consistent.
 *
 * This encapsulates the get-path → write → register-fallback sequence
 * that was previously duplicated across acpAgent, languageCommand, and
 * SettingsDialog.
 *
 * 日本語
 * 設定に紐付いたパスへ応答言語ルールファイルを書き込む。
 * 初回の作成でパスがまだ不明な場合は、以降も同じファイルを読めるよう、グローバルの既定パスを設定に登録する。
 * パスの取得、書き込み、代替パスの登録をここにまとめる。以前は acpAgent、languageCommand、SettingsDialog に同じ処理があった。
 */
export function writeOutputLanguageAndRegisterPath(
  settingValue: string,
  config?: {
    getOutputLanguageFilePath(): string | undefined;
    setOutputLanguageFilePath(p: string): void;
  } | null,
): void {
  const targetPath = config?.getOutputLanguageFilePath();
  updateOutputLanguageFile(settingValue, targetPath);
  if (!targetPath) {
    config?.setOutputLanguageFilePath(getOutputLanguageFilePath());
  }
}

/**
 * Initializes the LLM output language rule file on application startup.
 *
 *
 * 日本語
 * アプリ起動時に LLM の応答言語ルールファイルを初期化する。
 * @param outputLanguage - The output language setting value (e.g., 'auto', 'Chinese', etc.)
 *
 * Behavior:
 * - If the rule file already exists and contains a valid language setting, do nothing (preserve user modifications)
 * - If the setting resolves to 'auto' but the rule file contains a generated fixed-language rule from the old auto behavior, migrate it to the same-language rule
 * - If the rule file doesn't exist, create it with the configured rule ('auto' -> same-language rule, explicit language -> fixed-language rule)
 *
 * 応答言語の設定値（'auto'、'Chinese' など）
 * - ファイルに有効な言語設定があれば、利用者の編集を保持する。
 * - 現在の設定が 'auto' で、ファイルが旧方式で自動生成された固定言語のルールなら、入力と同じ言語で答えるルールに移行する。
 * - ファイルがなければ、'auto' なら入力と同じ言語で答えるルールを、言語が明記されていれば固定言語のルールを作る。
 */
export function initializeLlmOutputLanguage(outputLanguage?: string): void {
  // Check if the file already exists and has valid content
  //
  // 日本語
  // 既存ファイルに有効な設定があるかを調べる。
  const currentFileContent = readOutputLanguageFileContent();
  const currentFileLanguage =
    currentFileContent === null
      ? null
      : parseOutputLanguageFromContent(currentFileContent);
  const shouldMigrateFixedFileToAuto =
    isAutoLanguage(outputLanguage) &&
    currentFileLanguage !== null &&
    !isAutoLanguage(currentFileLanguage) &&
    currentFileContent !== null &&
    isGeneratedFixedOutputLanguageFileContent(
      currentFileContent,
      currentFileLanguage,
    );

  // If file exists with valid language, preserve it unless auto needs migration.
  //
  // 日本語
  // 有効な設定は保持する。旧方式の自動設定を移行する場合だけ書き換える。
  if (currentFileLanguage) {
    if (shouldMigrateFixedFileToAuto) {
      try {
        const resolved = resolveOutputLanguageOrPreserveAuto(outputLanguage);
        writeOutputLanguageFile(resolved);
      } catch {
        // Migration is best-effort: the existing rule file is still valid.
        //
        // 日本語
        // 移行は可能な範囲で行う。既存のルールファイルは移行に失敗しても有効である。
      }
    }
    return;
  }

  // File doesn't exist or has invalid content, create it with configured language behavior
  //
  // 日本語
  // ファイルがないか内容が無効なので、設定に合った応答言語ルールを作る。
  const resolved = resolveOutputLanguageOrPreserveAuto(outputLanguage);
  try {
    writeOutputLanguageFile(resolved);
  } catch {
    // Creation is best-effort, like the migration above: the rule file is
    // advisory, so an unwritable global dir must not crash startup.
    //
    // 日本語
    // 移行と同様、作成は可能な範囲で行う。ルールの役割は応答言語の指定なので、
    // グローバルディレクトリに書き込めなくても起動を続ける。
  }
}
