/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { withFileWriteFeedback } from './file-write-feedback.js';
import { editContract } from '../codemode/contracts.js';


import {
  FileWriteContentChangedError,
  withFileWriteLock,
  pinFileWriteTarget,
  resolveFileWritePath,
} from '../utils/fileWriteTarget.js';
import { fileReadPermission } from '../permissions/file-read.js';
import {
  isFullFileRead,
  normalizeFileStateContent,
  isSameFileContent,
  isFileContentInContext,
  readBaselineFor,
  type FileState,
  type FileStateCache,
} from '../utils/fileStateCache.js';
import * as fsPromises from 'node:fs/promises';
import fs from 'node:fs';
import * as path from 'node:path';
import * as Diff from 'diff';
import { formatFileSize } from '../utils/fileUtils.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type FileEditResult,
  type ToolInvocation,
  type ToolLocation,
  type ToolResult,
  type ToolResultDisplay,
} from './tools.js';
import { ToolErrorType } from './tool-error.js';
import {
  displayPathForWorkspace,
  shortenPath,
  expandPath,
} from '../utils/paths.js';
import { isNodeError } from '../utils/errors.js';
import type { Config } from '../config/config.js';
import type { ToolUseContext } from './tool-types.js';
import { validateAutoMemoryWriteScope } from '../memory/structured-memory-store.js';
import { resolvePlanModeWritePath } from './plan-mode-memory-write.js';
import { getSessionCwd } from '../utils/Shell.js';

import { DEFAULT_DIFF_OPTIONS, getDiffStat } from './diffOptions.js';
import { getStructuredPatch } from './diff-utils.js';
import {
  type ModifiableDeclarativeTool,
  type ModifyContext,
} from './modifiable-tool.js';

import {
  EDIT_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  EDIT_DISPLAY_NAME,
} from './tool-names.js';
import { runLogger } from '../utils/runLogger.js';
import { CORE_TOOL_SET } from './definitions/coreTools.js';
import { EDIT_PARAMETER_SCHEMA } from './definitions/edit-parameters.js';
import { activateConditionalSkillsForPath } from './jit-context.js';
import {
  FileNotTextError,
  notTextWriteRefusal,
  preserveBOM,
  readFileWithMetadata,
  writeTextContent,
  type LineEndingType,
  type NotTextReason,
} from '../utils/fileWriteUtils.js';
import { stripBOM } from '../utils/stripBom.js';
import {
  findSimilarFile,
  suggestPathUnderCwd,
  FILE_NOT_FOUND_CWD_NOTE,
} from '../utils/fileSuggestions.js';
import { resolvePromptBundleForModel } from '../prompts/bundle-resolver.js';
import { getReplaceDescription } from './definitions/tool-prompts/edit.js';

// 【補足】このファイルの役割:
// Edit ツール（ファイル内の文字列を old_string → new_string に完全一致で置換する）の実装。
// LLM がコードを書き換えるときに最もよく使うツールで、安全のため次の仕組みを持つ。
// 1. 事前の Read 必須: fileStateCache（Read 時のファイル内容と更新時刻の記録）に基づき、未読のファイルや
//    読んだ後に外部で変更されたファイルへの編集を拒否する（古い内容を前提にした上書き事故を防ぐ）。
// 2. 一意性の確認: old_string がファイル内に複数あれば replace_all なしでは拒否する。
// 3. 引用符の正規化: LLM が曲がった引用符（“ ” ‘ ’）とまっすぐな引用符（" '）を取り違えても一致させる。
// 4. 書き込み時のロックと内容の再確認（withFileWriteLock / pinFileWriteTarget）で並行書き込みの競合を防ぐ。
// 5. 改行コード（CRLF/LF）・BOM・文字エンコーディングを元ファイルに合わせて保持する。
// 6. 自動メモリ（auto-memory）のスコープや設定ファイルの妥当性など、書き込み内容の制約を検査する。
// 登録: config/config.ts のツール登録処理。説明文: definitions/tool-prompts/edit.ts、
// 引数スキーマ: definitions/edit-parameters.ts。
// ModifiableDeclarativeTool を実装しており、確認画面でユーザーが提案内容を手直しできる。

// ────────────────────────────────────────────────────────────────────────────
// File size limit (1 GiB)
// ファイルサイズの上限（1 GiB）
// ────────────────────────────────────────────────────────────────────────────

// V8/Bun string length limit is ~2^30 characters (~1 billion). For typical
// ASCII/Latin-1 files, 1 byte on disk = 1 character, so 1 GiB in stat bytes
// ≈ 1 billion characters ≈ the runtime string limit.
//
// 日本語
// V8/Bun（JavaScript 実行エンジン）の文字列長の上限は約 2^30 文字（約 10 億）。一般的な ASCII/Latin-1 の
// ファイルではディスク上の 1 バイト = 1 文字なので、stat で得た 1 GiB ≈ 10 億文字 ≈ 実行環境の文字列上限となる。
// 【補足】これを超えるファイルは文字列として読み込めず、メモリ不足やクラッシュの原因になるので事前に拒否する。
const MAX_EDIT_FILE_SIZE = 1024 * 1024 * 1024; // 1 GiB (stat bytes) （stat で得たバイト数）

/** Matches a frontmatter `type:` line — used to gate the auto-memory scope
 *  guard so that body-only edits never trigger it.
 *
 *  日本語
 *  フロントマター（ファイル先頭の YAML メタデータ部）の `type:` 行にマッチする正規表現。
 *  自動メモリのスコープ検査を、`type:` 行に触れる編集だけに限定するために使う（本文だけの編集では検査しない）。
 *  【補足】自動メモリ（auto-memory）は LLM が覚えた内容を Markdown ファイルとして保存する仕組みで、
 *  type（メモリの種類）によって置くべきディレクトリ（スコープ）が決まる。 */
const TYPE_LINE_REGEX = /(^|\n)type:\s*\S/;

// Permission UI edits can carry fields outside the model schema.
// 権限確認 UI でユーザーが編集した場合は、モデル向けスキーマには無いフィールドが付くことがある。
// 【補足】modified_by_user（ユーザーが提案を手直ししたか）と ai_proposed_content（AI の元の提案内容）。
// LLM には見せないが、検証時にはこれらを許可しないと additionalProperties: false で弾かれてしまう。
// 下の EditTool.parameterValidationSchema でこのスキーマが使われる。
const EDIT_PARAMETER_VALIDATION_SCHEMA = {
  ...EDIT_PARAMETER_SCHEMA,
  properties: {
    ...EDIT_PARAMETER_SCHEMA.properties,
    modified_by_user: { type: 'boolean' },
    ai_proposed_content: { type: 'string' },
  },
};

// ────────────────────────────────────────────────────────────────────────────
// Quote normalization
// 引用符の正規化
// ────────────────────────────────────────────────────────────────────────────

// 【補足】LLM はファイル中の曲がった引用符（‘ ’ “ ”、typographic quotes）をまっすぐな引用符（' "）で
// 書いてしまうことがある。そのままだと old_string が一致せず編集が失敗するので、
// 「正規化して探す → ファイル中の実際の文字列を使う → new_string も元の引用符スタイルに合わせる」処理を行う。
// 同様に、バックスラッシュ + u + 16 進 4 桁の Unicode エスケープ表記と、実際の文字との取り違えも吸収する。

const LEFT_SINGLE_CURLY_QUOTE = '\u2018';
const RIGHT_SINGLE_CURLY_QUOTE = '\u2019';
const LEFT_DOUBLE_CURLY_QUOTE = '\u201C';
const RIGHT_DOUBLE_CURLY_QUOTE = '\u201D';

/**
 * Normalizes quotes in a string by converting curly quotes to straight quotes.
 *
 * 日本語
 * 文字列中の曲がった引用符をまっすぐな引用符に変換して正規化する。
 */
function normalizeQuotes(str: string): string {
  return str
    .replaceAll(LEFT_SINGLE_CURLY_QUOTE, "'")
    .replaceAll(RIGHT_SINGLE_CURLY_QUOTE, "'")
    .replaceAll(LEFT_DOUBLE_CURLY_QUOTE, '"')
    .replaceAll(RIGHT_DOUBLE_CURLY_QUOTE, '"');
}

/**
 * Finds the actual string in the file content that matches the search string,
 * accounting for quote normalization.
 *
 * 日本語
 * 引用符の正規化を考慮して、検索文字列に一致する「ファイル内の実際の文字列」を探す。
 *
 * 【補足】次の順に試し、最初に見つかったものを返す（見つからなければ null）:
 * 1. そのまま完全一致。
 * 2. 両方の引用符を正規化して一致する位置を探し、ファイル側の同じ位置・同じ長さの部分文字列を返す
 *    （引用符の置き換えは 1 文字 → 1 文字なので、位置と長さがずれない）。
 * 3. 検索文字列に Unicode エスケープ表記が含まれていれば、実際の文字にデコードして探す。
 * 4. 検索文字列に非 ASCII 文字が含まれていれば、ファイル側がそれをエスケープ表記で書いている可能性を正規表現で探す。
 */
function findActualString(
  fileContent: string,
  searchString: string,
): string | null {
  // First try exact match
  // まず完全一致を試す
  if (fileContent.includes(searchString)) {
    return searchString;
  }

  // Try with normalized quotes
  // 引用符を正規化して試す
  const normalizedSearch = normalizeQuotes(searchString);
  const normalizedFile = normalizeQuotes(fileContent);

  const searchIndex = normalizedFile.indexOf(normalizedSearch);
  if (searchIndex !== -1) {
    return fileContent.substring(
      searchIndex,
      searchIndex + searchString.length,
    );
  }

  if (/\\u[0-9a-fA-F]{4}/.test(searchString)) {
    const decoded = decodeUnicodeEscapes(searchString);
    if (fileContent.includes(decoded)) return decoded;
  }
  if (/[\u0080-\uffff]/.test(searchString)) {
    const match = new RegExp(unicodeEscapePattern(searchString)).exec(
      fileContent,
    );
    if (match) return match[0];
  }
  return null;
}

/** Only Unicode escape representation changes; never whitespace/semantic matching. （Unicode エスケープの表記だけを変換する。空白の違いや意味的な一致までは吸収しない） */
// 【補足】エスケープ表記（バックスラッシュ + u + 16 進 4 桁）を実際の 1 文字に変換する。ただし直前のバックスラッシュが
// 二重（エスケープされたバックスラッシュ）の場合はそのまま残し、「文字通りのバックスラッシュ + u」を誤ってデコードしない。
function decodeUnicodeEscapes(text: string): string {
  return text.replace(/(\\\\)|\\u([0-9a-fA-F]{4})/g, (match, doubled, hex) =>
    doubled ? match : String.fromCharCode(parseInt(hex, 16)),
  );
}
// 【補足】非 ASCII 文字を「ファイル中のエスケープ表記」にマッチする正規表現の文字列に変換する。
// 16 進数の a-f は `[aA]` のように大文字小文字どちらにもマッチさせ、ASCII 文字は正規表現の特殊文字をエスケープする。
// 例: "é"（U+00E9）は、ファイル中で小文字 00e9・大文字 00E9 のどちらで書かれたエスケープ表記にもマッチする。
function unicodeEscapePattern(text: string): string {
  return text
    .split('')
    .map((char) =>
      char.charCodeAt(0) >= 128
        ? '\\\\u' +
          char
            .charCodeAt(0)
            .toString(16)
            .padStart(4, '0')
            .replace(/[a-f]/g, (c) => `[${c}${c.toUpperCase()}]`)
        : char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('');
}
// 【補足】old_string がエスケープ表記の違いで一致した場合に、new_string も「ファイル側の表記」に合わせる。
// - LLM がエスケープ表記で書き、ファイルは実際の文字 → new_string もデコードして実際の文字にする。
// - LLM が実際の文字で書き、ファイルはエスケープ表記 → new_string の非 ASCII 文字をエスケープ表記にし、
//   16 進数の大文字/小文字もファイル側で多い方に合わせる（既存のエスケープはそのまま再利用する）。
function preserveUnicodeStyle(
  oldText: string,
  actualText: string,
  newText: string,
): string {
  if (oldText === actualText) return newText;
  if (
    /\\u[0-9a-fA-F]{4}/.test(oldText) &&
    decodeUnicodeEscapes(oldText) === actualText
  )
    return decodeUnicodeEscapes(newText);
  if (
    /[\u0080-\uffff]/.test(oldText) &&
    decodeUnicodeEscapes(actualText) === oldText
  ) {
    const escapes = actualText.match(/\\u[0-9a-fA-F]{4}/g) ?? [];
    const byChar = new Map(
      escapes.map((escape) => [decodeUnicodeEscapes(escape), escape]),
    );
    const digits = escapes.join('').replace(/\\u/g, '');
    const upper =
      (digits.match(/[A-F]/g)?.length ?? 0) >
      (digits.match(/[a-f]/g)?.length ?? 0);
    return newText
      .split('')
      .map((char) => {
        if (char.charCodeAt(0) < 128) return char;
        const hex = char.charCodeAt(0).toString(16).padStart(4, '0');
        return byChar.get(char) ?? '\\u' + (upper ? hex.toUpperCase() : hex);
      })
      .join('');
  }
  return newText;
}

// 【補足】位置 index の引用符が「開き」引用符かどうかを、直前の文字（先頭・空白・開き括弧・ダッシュ）で判定する。
function isOpeningContext(chars: string[], index: number): boolean {
  if (index === 0) {
    return true;
  }
  const prev = chars[index - 1];
  return (
    prev === ' ' ||
    prev === '\t' ||
    prev === '\n' ||
    prev === '\r' ||
    prev === '(' ||
    prev === '[' ||
    prev === '{' ||
    prev === '\u2014' || // em dash （長いダッシュ）
    prev === '\u2013' // en dash （やや短いダッシュ）
  );
}

// 【補足】まっすぐな二重引用符 " を、文脈に応じて開き “ / 閉じ ” に置き換える。
// `[...str]` はスプレッドでコードポイント単位の配列にする（サロゲートペアの文字を壊さないため）。
function applyCurlyDoubleQuotes(str: string): string {
  // eslint-disable-next-line @typescript-eslint/no-misused-spread
  const chars = [...str];
  const result: string[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '"') {
      result.push(
        isOpeningContext(chars, i)
          ? LEFT_DOUBLE_CURLY_QUOTE
          : RIGHT_DOUBLE_CURLY_QUOTE,
      );
    } else {
      result.push(chars[i]);
    }
  }
  return result.join('');
}

// 【補足】まっすぐな一重引用符 ' を曲がった引用符に置き換える。
// 前後が両方とも文字（\p{L} = 任意の言語の文字）なら、"don't" のようなアポストロフィとみなして ’ にする。
function applyCurlySingleQuotes(str: string): string {
  // eslint-disable-next-line @typescript-eslint/no-misused-spread
  const chars = [...str];
  const result: string[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === "'") {
      const prev = i > 0 ? chars[i - 1] : undefined;
      const next = i < chars.length - 1 ? chars[i + 1] : undefined;
      const prevIsLetter = prev !== undefined && /\p{L}/u.test(prev);
      const nextIsLetter = next !== undefined && /\p{L}/u.test(next);
      if (prevIsLetter && nextIsLetter) {
        result.push(RIGHT_SINGLE_CURLY_QUOTE);
      } else {
        result.push(
          isOpeningContext(chars, i)
            ? LEFT_SINGLE_CURLY_QUOTE
            : RIGHT_SINGLE_CURLY_QUOTE,
        );
      }
    } else {
      result.push(chars[i]);
    }
  }
  return result.join('');
}

/**
 * When old_string matched via quote normalization, apply the same curly
 * quote style to new_string so the edit preserves the file's typography.
 *
 * 日本語
 * old_string が引用符の正規化によって一致した場合、new_string にも同じ曲がった引用符のスタイルを適用し、
 * 編集後もファイルの表記（タイポグラフィ）が保たれるようにする。
 * 【補足】ファイル側の一致部分に曲がった二重/一重引用符が含まれていたときだけ、その種類を変換する。
 */
function preserveQuoteStyle(
  oldString: string,
  actualOldString: string,
  newString: string,
): string {
  if (oldString === actualOldString) {
    return newString;
  }

  const hasDoubleQuotes =
    actualOldString.includes(LEFT_DOUBLE_CURLY_QUOTE) ||
    actualOldString.includes(RIGHT_DOUBLE_CURLY_QUOTE);
  const hasSingleQuotes =
    actualOldString.includes(LEFT_SINGLE_CURLY_QUOTE) ||
    actualOldString.includes(RIGHT_SINGLE_CURLY_QUOTE);

  if (!hasDoubleQuotes && !hasSingleQuotes) {
    return newString;
  }

  let result = newString;
  if (hasDoubleQuotes) {
    result = applyCurlyDoubleQuotes(result);
  }
  if (hasSingleQuotes) {
    result = applyCurlySingleQuotes(result);
  }
  return result;
}

// ────────────────────────────────────────────────────────────────────────────
// applyEditToFile (replacement with () => replace callback)
// applyEditToFile（() => replace コールバックを使った置換）
// ────────────────────────────────────────────────────────────────────────────

/**
 * Apply an edit to file content.
 * Uses () => replace callback to avoid $ interpretation issues.
 *
 * 日本語
 * ファイル内容に編集を適用する。
 * `$` の解釈問題を避けるため、置換文字列ではなく () => replace のコールバックを使う。
 *
 * 【補足】JS の String.replace(search, "文字列") は、置換文字列中の `$&`・`$1`・`$$` などを特殊パターンとして
 * 解釈してしまう（例: new_string に "$&" が含まれると一致部分に化ける）。関数を渡すと戻り値がそのまま
 * 使われるので、コード中の `$`（シェル変数やテンプレートリテラル）を安全に書き込める。
 * replaceAll が false なら最初の 1 か所だけ置換する。
 */
export function applyEditToFile(
  originalContent: string,
  oldString: string,
  newString: string,
  replaceAll: boolean = false,
): string {
  const f = replaceAll
    ? (content: string, search: string, replace: string) =>
        content.replaceAll(search, () => replace)
    : (content: string, search: string, replace: string) =>
        content.replace(search, () => replace);

  // Empty replacements must not consume content outside the matched string.
  // 空文字への置換（削除）でも、一致した文字列以外の内容を消してはならない。
  return f(originalContent, oldString, newString);
}

// ────────────────────────────────────────────────────────────────────────────
// Replacement calculation (exact match only + quote normalization)
// 置換結果の計算（完全一致のみ + 引用符の正規化）
// ────────────────────────────────────────────────────────────────────────────

// 【補足】ReplacementContext は calculateReplacement() への入力（引数・現在のファイル内容・中断シグナル）、
// ReplacementResult は出力（置換後の内容・一致件数・実際に使った old/new 文字列）。

interface ReplacementContext {
  params: EditToolParams;
  currentContent: string;
  abortSignal: AbortSignal;
}

interface ReplacementResult {
  newContent: string;
  occurrences: number;
  finalOldString: string;
  finalNewString: string;
}

// 【補足】単純な 1 か所置換。新規ファイルなら new_string がそのまま全内容になる。
// ファイルが存在しない（currentContent === null）場合、old_string が空なら new_string、そうでなければ空文字。
// old_string が空で既存ファイルなら何も変えない。EditTool.getModifyContext() の提案内容生成で使われる。
export function applyReplacement(
  currentContent: string | null,
  oldString: string,
  newString: string,
  isNewFile: boolean,
): string {
  if (isNewFile) {
    return newString;
  }
  if (currentContent === null) {
    return oldString === '' ? newString : '';
  }
  if (oldString === '' && !isNewFile) {
    return currentContent;
  }

  // Use replacement pattern with () => callback
  // () => コールバック方式で置換する（`$` の誤解釈を防ぐ）
  return currentContent.replace(oldString, () => newString);
}

// 【補足】置換結果を計算する（ファイルには書き込まない）。
// 処理: 1) CRLF を LF に正規化 → 2) old_string が空なら変更なし → 3) findActualString で実際の一致文字列を探す
// → 4) 一致件数を数え、replace_all でないのに 2 件以上なら置換せず件数だけ返す → 5) 引用符スタイルを保って置換。
// 呼び出し元: 下の _executeInternal() で、ユーザーが提案を手直しした場合に「AI の元の提案」を再現して
// 差分統計（getDiffStat）に使う。
export async function calculateReplacement(
  _config: Config,
  context: ReplacementContext,
): Promise<ReplacementResult> {
  const { currentContent, params } = context;
  const { old_string, new_string } = params;
  const normalizedSearch = old_string.replace(/\r\n/g, '\n');
  const normalizedReplace = new_string.replace(/\r\n/g, '\n');

  if (normalizedSearch === '') {
    return {
      newContent: currentContent,
      occurrences: 0,
      finalOldString: normalizedSearch,
      finalNewString: normalizedReplace,
    };
  }

  // Use findActualString (exact + quote normalization)
  // findActualString（完全一致 + 引用符の正規化）を使う
  const actualOldString = findActualString(currentContent, normalizedSearch);
  if (!actualOldString) {
    return {
      newContent: currentContent,
      occurrences: 0,
      finalOldString: normalizedSearch,
      finalNewString: normalizedReplace,
    };
  }

  // 【補足】split で分割した個数 - 1 = 出現回数（重ならない一致の数）。正規表現を使わないので特殊文字の心配がない。
  const occurrences = currentContent.split(actualOldString).length - 1;
  const replaceAll = params.replace_all === true;

  if (!replaceAll && occurrences > 1) {
    return {
      newContent: currentContent,
      occurrences,
      finalOldString: actualOldString,
      finalNewString: normalizedReplace,
    };
  }

  // Preserve curly quotes in new_string
  // new_string でも曲がった引用符を保つ
  const actualNewString = preserveQuoteStyle(
    normalizedSearch,
    actualOldString,
    normalizedReplace,
  );

  const newContent = applyEditToFile(
    currentContent,
    actualOldString,
    actualNewString,
    replaceAll,
  );

  return {
    newContent,
    occurrences,
    finalOldString: actualOldString,
    finalNewString: actualNewString,
  };
}

// 【補足】一致件数に応じたエラーを作る。0 件なら「見つからない」（Read で正確な文字列をコピーするよう案内。
// Unicode を含む場合は表記どおりにコピーするよう追加で案内）、replace_all なしで複数件なら「一意でない」。
// raw は LLM 向けの詳しい説明（どう直せばよいか）、display は UI 向けの短い文。
function getEditMatchError(
  params: EditToolParams,
  occurrences: number,
  replaceAll: boolean,
): CalculatedEdit['error'] {
  if (occurrences === 0) {
    const unicodeHint = /\\u[0-9a-fA-F]{4}|[\u0080-\uffff]/.test(params.old_string)
      ? ` For Unicode text, copy the characters or escape sequences as shown by ${READ_FILE_TOOL_NAME}.`
      : '';
    return {
      display: `Failed to edit, could not find the string to replace.`,
      raw: `Found 0 matches for old_string in ${params.file_path}. Use ${READ_FILE_TOOL_NAME} to inspect the target lines and copy the exact text into old_string, preserving tabs, spaces, and line breaks. Strip the line number and tab prefix from each line.${unicodeHint}`,
      type: ToolErrorType.EDIT_NO_OCCURRENCE_FOUND,
    };
  }
  if (!replaceAll && occurrences > 1) {
    return {
      display: `Failed to edit, expected 1 occurrence but found ${occurrences}.`,
      raw: `Found ${occurrences} matches for old_string in ${params.file_path}. To edit one occurrence, include enough surrounding context in old_string to make the match unique. To edit every occurrence, set replace_all to true.`,
      type: ToolErrorType.EDIT_EXPECTED_OCCURRENCE_MISMATCH,
    };
  }
  return undefined;
}

// 【補足】old_string と new_string が同じ（変更なし）のときのエラー。
// `NonNullable<T>` は T から null/undefined を除いた型を作るユーティリティ型。
function identicalReplacementError(
  filePath: string,
): NonNullable<CalculatedEdit['error']> {
  return {
    display: `No changes to apply. The old_string and new_string are identical.`,
    raw: `No changes to apply. The old_string and new_string are identical in file: ${filePath}`,
    type: ToolErrorType.EDIT_NO_CHANGE,
  };
}

// 【補足】一致件数エラーまたは「変更なし」エラーを返す。問題が無ければ undefined。
export function getErrorReplaceResult(
  params: EditToolParams,
  occurrences: number,
  finalOldString: string,
  finalNewString: string,
) {
  const matchError = getEditMatchError(
    params,
    occurrences,
    params.replace_all === true,
  );
  if (matchError) return matchError;
  return finalOldString === finalNewString
    ? identicalReplacementError(params.file_path)
    : undefined;
}

/**
 * Parameters for the Edit tool
 *
 * 日本語
 * Edit ツールのパラメータ。
 * 【補足】modified_by_user / ai_proposed_content は LLM が指定するものではなく、確認画面でユーザーが提案を
 * 手直ししたときに getModifyContext().createUpdatedParams() が設定する。
 */
export interface EditToolParams {
  file_path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
  modified_by_user?: boolean;
  ai_proposed_content?: string;
}

// 【補足】型ガード（type guard）関数。戻り値の型 `args is EditToolParams` により、true を返した分岐では
// TypeScript が args を EditToolParams として扱う（Java の instanceof + キャストを 1 つにしたもの）。
export function isEditToolParams(args: unknown): args is EditToolParams {
  if (typeof args !== 'object' || args === null) {
    return false;
  }
  return (
    'file_path' in args &&
    typeof args.file_path === 'string' &&
    'old_string' in args &&
    typeof args.old_string === 'string' &&
    'new_string' in args &&
    typeof args.new_string === 'string'
  );
}

// 【補足】calculateEdit() の結果。currentContent は編集前の内容（ファイルが無ければ null）、newContent は編集後の内容、
// error があれば編集不可（guardReason は Read 未実施 'read_required' / 読んだ後に変更 'stale_read' などの理由区分）。
// encoding / lineEndings は書き込み時に元ファイルの文字コード・改行コードを保つために使う。
// staleRecovered は「最後に読んだ後でファイルが変わっていたが、現在の内容に編集を適用できた」ことを示す。
interface CalculatedEdit {
  staleRecovered?: boolean;
  currentContent: string | null;
  newContent: string;
  occurrences: number;
  error?: { display: string; raw: string; type: ToolErrorType; guardReason?: string };
  isNewFile: boolean;
  encoding: BufferEncoding;
  lineEndings: LineEndingType;
}

// ────────────────────────────────────────────────────────────────────────────
// Sync file reader for edit
// 編集用の同期ファイル読み込み
// ────────────────────────────────────────────────────────────────────────────

// 【補足】ファイルを同期的に読み、内容・文字コード・改行コード・テキストでない理由（バイナリ等）を返す。
// ファイルが存在しない（ENOENT）場合は例外にせず fileExists: false を返す。それ以外のエラーは再スローする。

function readFileForEdit(absoluteFilePath: string): {
  content: string;
  fileExists: boolean;
  encoding: BufferEncoding;
  lineEndings: LineEndingType;
  notText?: NotTextReason;
} {
  try {
    const meta = readFileWithMetadata(absoluteFilePath);
    return {
      content: meta.content,
      fileExists: true,
      encoding: meta.encoding,
      lineEndings: meta.lineEndings,
      notText: meta.notText,
    };
  } catch (e) {
    if (isNodeError(e) && e.code === 'ENOENT') {
      return {
        content: '',
        fileExists: false,
        encoding: 'utf8',
        lineEndings: 'LF',
      };
    }
    throw e;
  }
}

// 【補足】1 回の Edit 呼び出しを表すクラス。主な流れ:
// 1. コンストラクタでパスを解決（~ 展開・相対パス → 絶対パス・プランモード時の書き込み先変換）して固定する。
// 2. validateBeforePermission(): 権限確認ダイアログを出す前に calculateEdit() で事前検査し、明らかに失敗する編集は弾く。
// 3. execute() / executeWithContext() → _executeInternal(): 書き込みロックを取って calculateEdit() をやり直し、
//    書き込み、fileReadState（読み取り状態キャッシュ）を更新し、差分と結果メッセージを返す。
class EditToolInvocation
  extends BaseToolInvocation<EditToolParams, ToolResult>
  implements ToolInvocation<EditToolParams, ToolResult>
{
  private readonly resolvedPath: string;
  private readonly cwd: string;

  constructor(
    private readonly config: Config,
    params: EditToolParams,
    toolName?: string,
    displayName?: string,
  ) {
    super(params, toolName, displayName);
    this.cwd = getSessionCwd(this.config);
    this.resolvedPath = resolvePlanModeWritePath(
      this.config,
      this.params.file_path,
      () => expandPath(this.params.file_path, this.cwd),
    );
    // Keep permission checks, hooks and execution on the same pinned target.
    // 権限チェック・フック・実行のすべてが、固定した同じ対象パスを使うようにする。
    // 【補足】params 自体を解決済みの絶対パスで上書きするので、以降の権限ルール照合やフックにも同じパスが渡る。
    this.params.file_path = this.resolvedPath;
  }

  override toolLocations(): ToolLocation[] {
    return [{ path: this.resolvedPath }];
  }

  // 【補足】CalculatedEdit のエラーを ToolResult（LLM には詳しい raw、UI には短い display）に変換する。
  private editErrorResult(error: NonNullable<CalculatedEdit['error']>, _editData?: CalculatedEdit): ToolResult {
    return {
      llmContent: error.raw,
      returnDisplay: `Error: ${error.display}`,
      error: {
        message: error.raw,
        type: error.type,
      },
    };
  }

  // 【補足】calculateEdit() が例外を投げた場合（読み取り権限がない等）の ToolResult を作る。
  private editPreparationFailure(error: unknown): ToolResult {
    const errorMsg = error instanceof Error ? error.message : String(error);
    return {
      llmContent: `Error preparing edit: ${errorMsg}`,
      returnDisplay: `Error preparing edit: ${errorMsg}`,
      error: {
        message: errorMsg,
        type: ToolErrorType.EDIT_PREPARATION_FAILURE,
      },
    };
  }

  /**
   * Reject edits with invalid runtime preconditions before write permission is
   * requested. calculateEdit() is intentionally run again during execution so
   * files changed while waiting for permission are still rejected safely.
   *
   * 日本語
   * 書き込み権限を求める前に、実行時の前提条件を満たさない編集を拒否する。
   * calculateEdit() は実行時にもあえてもう一度実行するので、権限の確認待ちの間にファイルが変わっても安全に拒否できる。
   * 【補足】ここで弾いておくと、ユーザーに「どうせ失敗する編集」の承認を求めずに済む。
   * 中断（abort）された場合は例外をそのまま投げ直し、エラー結果に変換しない。
   */
  async validateBeforePermission(
    ctx: ToolUseContext,
  ): Promise<ToolResult | undefined> {
    try {
      const editData = await this.calculateEdit(
        this.params,
        ctx.fileReadState ?? this.config.fileReadState,
        ctx,
      );
      return editData.error ? this.editErrorResult(editData.error, editData) : undefined;
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      return this.editPreparationFailure(error);
    }
  }

  /**
   * Calculates the potential outcome of an edit operation.
   * Sync read, staleness check via readFileState, quote normalization,
   * no LLM self-correction, no fuzzy/flex/regex matching.
   *
   * 日本語
   * 編集操作を行った場合の結果を計算する（まだ書き込まない）。
   * 同期読み込み、readFileState による「古い読み取り（stale）」の検査、引用符の正規化を行う。
   * LLM による自己修正や、あいまい一致・柔軟一致・正規表現一致は行わない。
   *
   * 【補足】検査の順序（どこかで error 付きの結果を返したら終了）:
   * 1. 読み取り権限の確認（拒否されたら例外）。
   * 2. ファイルサイズが 1 GiB を超えないか。
   * 3. ファイル読み込み。テキストでなければ拒否。
   * 4. ファイルが無い場合: old_string が空なら新規作成、そうでなければ「見つからない」（似たパスを提案）。
   * 5. old_string が空で既存ファイルの場合: 中身が空のときだけ許可（中身を new_string にする）。
   * 6. 事前に Read しているか、読んだ後に変更されていないか（auto 許可されたパスは免除）。
   * 7. 一致件数の確認、引用符・Unicode 表記の保持、「変更なし」の検出。
   * 8. フロントマターの type: 行に触れる場合は自動メモリのスコープを検査。
   */
  private async calculateEdit(
    params: EditToolParams,
    fileReadState: FileStateCache = this.config.fileReadState,
    ctx?: ToolUseContext,
  ): Promise<CalculatedEdit> {
    const readPermission = await fileReadPermission(
      {
        signal: ctx?.signal ?? new AbortController().signal,
        ...ctx,
        config: this.config,
      },
      this.resolvedPath,
    );
    if (readPermission.denied) {
      throw new Error('Read permission denied for this file.');
    }
    // File size limit check before reading
    // 読み込む前にファイルサイズの上限を確認する
    try {
      const stat = fs.statSync(this.resolvedPath);
      if (stat.size > MAX_EDIT_FILE_SIZE) {
        return {
          currentContent: null,
          newContent: '',
          occurrences: 0,
          isNewFile: false,
          error: {
            display: `File is too large to edit (${formatFileSize(stat.size)}).`,
            raw: `File is too large to edit (${formatFileSize(stat.size)}). Maximum editable file size is ${formatFileSize(MAX_EDIT_FILE_SIZE)}.`,
            type: ToolErrorType.FILE_NOT_FOUND, // reuse closest type （最も近いエラー種別を流用）
          },
          encoding: 'utf8',
          lineEndings: 'LF',
        };
      }
    } catch (e) {
      if (!isNodeError(e) || e.code !== 'ENOENT') {
        // ENOENT is fine — file doesn't exist yet; other errors propagate
        // ENOENT（ファイルが存在しない）は問題ない（新規作成の可能性）。それ以外のエラーは呼び出し元へ伝える。
        if (isNodeError(e)) throw e;
      }
    }

    // Sync read
    // 同期読み込み
    const {
      content: originalFileContents,
      fileExists,
      encoding,
      lineEndings,
      notText,
    } = readFileForEdit(this.resolvedPath);

    if (notText) {
      const refusal = notTextWriteRefusal(notText);
      return {
        currentContent: originalFileContents,
        newContent: originalFileContents,
        occurrences: 0,
        isNewFile: false,
        error: {
          display: refusal,
          raw: refusal,
          type: ToolErrorType.FILE_NOT_TEXT,
        },
        encoding,
        lineEndings,
      };
    }

    if (!fileExists) {
      // File not found — suggest similar file
      // ファイルが見つからない — 似た名前のファイルを提案する
      // 【補足】カレントディレクトリ配下の候補（suggestPathUnderCwd）を優先し、なければ似たファイル名（findSimilarFile）を示す。
      if (params.old_string !== '') {
        const similarFile = findSimilarFile(this.resolvedPath);
        const cwdSuggestion = await suggestPathUnderCwd(
          this.resolvedPath,
          this.cwd,
        );
        let message = `File does not exist. ${FILE_NOT_FOUND_CWD_NOTE} ${this.cwd}.`;
        if (cwdSuggestion) {
          message += ` Did you mean ${cwdSuggestion}?`;
        } else if (similarFile) {
          message += ` Did you mean ${similarFile}?`;
        }
        return {
          currentContent: null,
          newContent: '',
          occurrences: 0,
          isNewFile: false,
          error: {
            display: `File not found. Cannot apply edit. Use an empty old_string to create a new file.`,
            raw: message,
            type: ToolErrorType.FILE_NOT_FOUND,
          },
          encoding,
          lineEndings,
        };
      }
      // Empty old_string on nonexistent file → new file creation
      // 存在しないファイルに対して old_string が空 → 新規ファイルの作成
      return {
        currentContent: null,
        newContent: params.new_string,
        occurrences: 1,
        isNewFile: true,
        error: undefined,
        encoding,
        lineEndings,
      };
    }

    // Empty old_string on existing file — only reject if file has content
    // 既存ファイルに対して old_string が空 — ファイルに中身がある場合だけ拒否する
    if (params.old_string === '') {
      if (originalFileContents.trim() !== '') {
        return {
          currentContent: originalFileContents,
          newContent: originalFileContents,
          occurrences: 0,
          isNewFile: false,
          error: {
            display: `Failed to edit. Attempted to create a file that already exists.`,
            raw: `File already exists, cannot create: ${this.resolvedPath}`,
            type: ToolErrorType.ATTEMPT_TO_CREATE_EXISTING_FILE,
          },
          encoding,
          lineEndings,
        };
      }
      // Empty file with empty old_string is valid — replacing empty with content
      // 空のファイルに対して old_string が空なのは有効 — 空の内容を new_string で置き換える
      // 【補足】preserveBOM は、元ファイルが BOM（ファイル先頭のバイト順マーク）付きなら新しい内容にも BOM を付ける。
      return {
        currentContent: originalFileContents,
        newContent: preserveBOM(originalFileContents, params.new_string),
        occurrences: 1,
        isNewFile: false,
        error: undefined,
        encoding,
        lineEndings,
      };
    }

    // Staleness check via readFileState
    // readFileState を使った「古い読み取り（staleness）」の検査
    // 【補足】2 段階で確認する:
    // (a) まだ読んでいない、または一部だけ読んだ（isPartialView）なら拒否（'read_required'）。
    // (b) 最後に読んだ時刻より後にファイルの更新時刻（mtime）が新しくなっていて、かつ「全体を読んでいない」か
    //     「内容が変わっている」なら拒否（'stale_read'）。mtime だけ変わって内容が同じなら許可する。
    // readPermission.autoAllowed（読み取りが自動許可されたパス）の場合はどちらも免除される。
    // readBaselineFor() は ctx.resultConsumption（ツール結果の消費状況）を考慮して比較の基準となる読み取り記録を選ぶ。
    if (fileExists) {
      const fileStateCache = fileReadState;
      const lastRead = readBaselineFor(
        fileStateCache.get(this.resolvedPath),
        ctx?.resultConsumption,
      );
      if (
        (!lastRead || lastRead.isPartialView) &&
        !readPermission.autoAllowed
      ) {
        return {
          currentContent: originalFileContents,
          newContent: originalFileContents,
          occurrences: 0,
          isNewFile: false,
          error: {
            display: `File has not been read yet. Read it first before editing.`,
            raw: `File has not been read yet. Read it first before writing to it.`,
            type: ToolErrorType.FILE_UNEXPECTEDLY_MODIFIED,
            guardReason: 'read_required',
          },
          encoding,
          lineEndings,
        };
      }

      if (lastRead)
        try {
          const lastWriteTime = Math.floor(
            fs.statSync(this.resolvedPath).mtimeMs,
          );
          if (lastWriteTime > lastRead.timestamp) {
            const isFullRead = isFullFileRead(lastRead);
            if (
              (!isFullRead ||
                !isSameFileContent(lastRead, originalFileContents)) &&
              !readPermission.autoAllowed
            ) {
              return {
                currentContent: originalFileContents,
                newContent: originalFileContents,
                occurrences: 0,
                isNewFile: false,
                error: {
                  display: `File has been modified since last read. Read it again before editing.`,
                  raw: `File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.`,
                  type: ToolErrorType.FILE_UNEXPECTEDLY_MODIFIED,
                  guardReason: 'stale_read',
                },
                encoding,
                lineEndings,
              };
            }
          }
        } catch {
          // stat failure is non-fatal for staleness check
          // stat に失敗しても staleness 検査にとっては致命的ではない（検査をスキップして続行）
        }
    }

    // findActualString (exact + quote normalization)
    // findActualString（完全一致 + 引用符の正規化）
    // 【補足】`||` で、見つからなかった（null）場合は元の old_string を使う → 一致件数 0 としてエラーになる。
    const actualOldString =
      findActualString(originalFileContents, params.old_string) ||
      params.old_string;

    const occurrences = originalFileContents.split(actualOldString).length - 1;
    const replaceAll = params.replace_all === true;
    const matchError = getEditMatchError(params, occurrences, replaceAll);

    if (matchError) {
      return {
        currentContent: originalFileContents,
        newContent: originalFileContents,
        occurrences,
        isNewFile: false,
        error: matchError,
        encoding,
        lineEndings,
      };
    }

    // Preserve curly quotes in new_string
    // new_string でも曲がった引用符を保つ（さらに Unicode エスケープ表記もファイル側に合わせる）
    const actualNewString = preserveUnicodeStyle(
      params.old_string,
      actualOldString,
      preserveQuoteStyle(params.old_string, actualOldString, params.new_string),
    );

    if (actualOldString === actualNewString) {
      return {
        currentContent: originalFileContents,
        newContent: originalFileContents,
        occurrences,
        isNewFile: false,
        error: identicalReplacementError(this.resolvedPath),
        encoding,
        lineEndings,
      };
    }

    // Apply the edit using applyEditToFile
    // applyEditToFile で編集を適用する（BOM も保持）
    const newContent = preserveBOM(originalFileContents, applyEditToFile(
      originalFileContents,
      actualOldString,
      actualNewString,
      replaceAll,
    ));

    // Layer-two scope guard, but only when the edit actually touches a
    // frontmatter `type:` line (editing the body must not trigger it). When it
    // does, validate the resulting content against the file's memory root.
    //
    // 日本語
    // 第 2 層のスコープ検査。ただし編集が実際にフロントマターの `type:` 行に触れる場合だけ行う
    // （本文の編集で発動してはならない）。発動した場合は、編集後の内容がそのファイルのメモリルート
    // （置き場所のディレクトリ）と整合しているかを検証する。
    // 【補足】「第 1 層」はファイル作成時などの別の検査。type を書き換えて、種類に合わない場所に
    // メモリを置いてしまうことをここで防ぐ。
    if (
      TYPE_LINE_REGEX.test(actualOldString) ||
      TYPE_LINE_REGEX.test(actualNewString)
    ) {
      const scopeError = validateAutoMemoryWriteScope(
        this.resolvedPath,
        stripBOM(newContent),
        this.config,
      );
      if (scopeError) {
        return {
          currentContent: originalFileContents,
          newContent: originalFileContents,
          occurrences,
          isNewFile: false,
          error: {
            display: `Memory written to the wrong scope directory.`,
            raw: scopeError,
            type: ToolErrorType.EDIT_NO_CHANGE,
          },
          encoding,
          lineEndings,
        };
      }
    }

    return {
      currentContent: originalFileContents,
      newContent,
      occurrences,
      isNewFile: false,
      error: undefined,
      encoding,
      lineEndings,
    };
  }

  getDescription(): string {
    return shortenPath(
      displayPathForWorkspace(this.resolvedPath, this.config.getTargetDir()),
    );
  }

  /**
   * Executes the edit operation.
   * Sync read, quote normalization, writeTextContent with
   * encoding/line-ending preservation, readFileState update.
   *
   * 日本語
   * 編集操作を実行する。
   * 同期読み込み、引用符の正規化、文字コード・改行コードを保った writeTextContent での書き込み、readFileState の更新を行う。
   * 【補足】activateConditionalSkillsForPath は、編集対象パスに応じて条件付きスキル（特定パス向けの手順）を有効化する。
   * executeWithContext() はツール実行コンテキスト（中断シグナル・読み取り状態・ファイル履歴など）付きの入口で、
   * executeToolWithHooks から呼ばれる優先の入口（tools.ts の ToolInvocation.executeWithContext の説明より）。
   */
  async execute(signal: AbortSignal): Promise<ToolResult> {
    activateConditionalSkillsForPath(this.config, this.resolvedPath);
    const result = await this._executeInternal(signal);
    return result;
  }

  override async executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    activateConditionalSkillsForPath(this.config, this.resolvedPath);
    return this._executeInternal(ctx.signal, ctx);
  }

  // 【補足】実処理。大まかな手順:
  // 1. calculateEdit() で編集内容を計算（エラーなら終了）。
  // 2. 設定ファイル（settings.json 等）なら、もともと有効だった内容を無効にする編集を拒否する。
  // 3. ファイル履歴（巻き戻し用）に記録し、書き込みロック内で calculateEdit() をやり直してから書き込む。
  // 4. 書き込み直前のコールバックで「中断されていないか」「ファイルが準備中に変わっていないか」を再確認する。
  // 5. fileReadState を更新し、FileChanged フックを発火し、差分・統計・LLM 向けメッセージを組み立てて返す。
  private async _executeInternal(
    signal: AbortSignal,
    ctx?: ToolUseContext,
  ): Promise<ToolResult> {
    const fileReadState = ctx?.fileReadState ?? this.config.fileReadState;
    let editData: CalculatedEdit;
    try {
      editData = await this.calculateEdit(this.params, fileReadState, ctx);
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      return this.editPreparationFailure(error);
    }

    if (editData.error) {
      return this.editErrorResult(editData.error, editData);
    }

    // Block edits that would break a previously-valid settings file.
    // それまで有効だった設定ファイルを壊してしまう編集を阻止する。
    // 【補足】validateSettingsContent は問題があればエラー文字列、なければ falsy を返す。
    // 「編集後がエラー」かつ「編集前はエラーなし」のときだけ拒否する（もともと壊れていたファイルの修正は許す）。
    if (editData.currentContent !== null) {
      const afterError = this.config.validateSettingsContent(
        this.resolvedPath,
        editData.newContent,
      );
      if (
        afterError &&
        !this.config.validateSettingsContent(
          this.resolvedPath,
          editData.currentContent,
        )
      ) {
        return {
          llmContent: `Settings validation failed:\n${afterError}`,
          returnDisplay: `Error: Settings validation failed.`,
          error: {
            message: afterError,
            type: ToolErrorType.SETTINGS_VALIDATION_FAILED,
          },
        };
      }
    }

    try {
      // 【補足】書き込み先の実体パス（シンボリックリンク解決後など）を記録しておき、ロック取得後に
      // pinFileWriteTarget で「途中で差し替えられていないか」を確認する。
      // fileHistory.trackEdit は、後で変更を巻き戻せるよう編集前の状態をメッセージ ID と紐づけて保存する。
      const expectedPath = resolveFileWritePath(this.resolvedPath);
      if (ctx?.fileHistory && ctx.messageId) {
        await ctx.fileHistory.trackEdit(this.resolvedPath, ctx.messageId);
      }

      let writtenState: FileState | undefined;
      // 【補足】同じファイルへの並行書き込みを防ぐ排他ロック内で処理する。コールバックがエラーオブジェクトを
      // 返すとそれが writeError になり、例外を投げると外側の catch で処理される。
      const writeError = await withFileWriteLock(
        this.resolvedPath,
        signal,
        async () => {
          const target = pinFileWriteTarget(this.resolvedPath, expectedPath);
          const previous = fileReadState.get(this.resolvedPath);
          editData = await this.calculateEdit(this.params, fileReadState, ctx);
          if (editData.error) return editData.error;
          const afterError = this.config.validateSettingsContent(
            this.resolvedPath,
            editData.newContent,
          );
          if (
            afterError &&
            (editData.currentContent === null ||
              !this.config.validateSettingsContent(
                this.resolvedPath,
                editData.currentContent,
              ))
          )
            throw new Error(afterError);
          // 【補足】前回の読み取り後にファイルが変わっていた（mtime が新しく内容も違う）が、
          // それでも現在の内容に編集を適用できたケースを記録する。LLM への結果メッセージで注意を促すのに使う。
          editData.staleRecovered =
            !editData.isNewFile &&
            !!previous &&
            Math.floor(fs.statSync(this.resolvedPath).mtimeMs) >
              previous.timestamp &&
            !isSameFileContent(previous, editData.currentContent ?? '');
          // Ensure parent directory exists
          // 親ディレクトリが存在することを保証する（新規ファイル作成時に必要）
          await this.ensureParentDirectoriesExistAsync(this.resolvedPath);

          // Write using writeTextContent with encoding + line ending preservation
          // 文字コードと改行コードを保ったまま writeTextContent で書き込む
          // 【補足】第 5 引数のコールバックは書き込み直前に呼ばれる最終確認。中断されていないか、書き込み先が
          // 差し替えられていないか、テキストのままか、内容が計算時から変わっていないかを確認し、問題があれば例外を投げる。
          await writeTextContent(
            target.ioPath,
            editData.newContent,
            editData.encoding,
            editData.lineEndings,
            () => {
              signal.throwIfAborted();
              target.recheckBeforeWrite();
              const beforeWrite = readFileForEdit(this.resolvedPath);
              if (beforeWrite.notText)
                throw new FileNotTextError(beforeWrite.notText);
              if (
                beforeWrite.fileExists !== (editData.currentContent !== null) ||
                (beforeWrite.fileExists &&
                  beforeWrite.content !== editData.currentContent)
              )
                throw new FileWriteContentChangedError(
                  'File changed while preparing the edit. Read it again before editing.',
                );
            },
          );

          // Update readFileState after write
          // 書き込み後に readFileState を更新する
          // 【補足】次の Edit で「読んだ後に変更された」と誤判定されないよう、書き込んだ内容と新しい mtime を記録する。
          // contentNotInModelContext は「この内容を LLM はまだ正確には見ていない」ことを示すフラグ。ユーザーやフックが
          // 内容を変えた場合や、LLM の知らない変更を含むファイルに編集を適用した場合に true にする。
          try {
            const postWriteStat = await fsPromises.stat(this.resolvedPath);
            const fileStateCache = fileReadState;
            fileStateCache.set(this.resolvedPath, {
              content: normalizeFileStateContent(editData.newContent),
              contentNotInModelContext:
                this.params.modified_by_user === true ||
                ctx?.inputModifiedByHook === true ||
                (!editData.isNewFile &&
                  (!isFileContentInContext(previous) ||
                    editData.staleRecovered)),
              timestamp: Math.floor(postWriteStat.mtimeMs),
              offset: undefined,
              limit: undefined,
            });
            writtenState = fileReadState.get(this.resolvedPath);
          } catch {
            fileReadState.delete(this.resolvedPath);
            // Non-fatal: stat after write may fail
            // 致命的ではない: 書き込み後の stat は失敗することがある（その場合はキャッシュを消して再読み込みを促す）
          }

          return undefined;
        },
      );

      if (writeError) return { ...this.editErrorResult(writeError, editData), returnDisplay: writeError.display };
      // Fire FileChanged hook (fire-and-forget, observability only)
      // FileChanged フックを発火する（結果を待たない fire-and-forget。観測目的のみ）
      // 【補足】`void` は Promise を意図的に待たないことを示す。失敗してもデバッグログに出すだけで編集結果には影響しない。
      void this.config
        .getHookSystem()
        ?.fireFileChangedEvent(
          this.resolvedPath,
          editData.isNewFile ? 'add' : 'change',
        )
        .catch((err) => runLogger.debug(`FileChanged hook error: ${err}`));
      let displayResult: ToolResultDisplay;
      let proposedContent = editData.newContent;
      if (editData.isNewFile) {
        displayResult = `Created ${shortenPath(displayPathForWorkspace(this.resolvedPath, this.config.getTargetDir()))}`;

        // For new files: if modified_by_user with ai_proposed_content, track
        // the AI's original proposal rather than the user-modified content.
        //
        // 日本語
        // 新規ファイルの場合: ユーザーが修正していて ai_proposed_content があるなら、ユーザーが修正した内容ではなく
        // AI の元の提案を記録する。
        proposedContent =
          this.params.modified_by_user &&
          this.params.ai_proposed_content !== undefined
            ? this.params.ai_proposed_content
            : editData.newContent;
      } else {
        const fileName = path.basename(this.resolvedPath);
        const fileDiff = Diff.createPatch(
          fileName,
          editData.currentContent ?? '',
          editData.newContent,
          'Current',
          'Proposed',
          DEFAULT_DIFF_OPTIONS,
        );

        // 【補足】ユーザーが提案を手直しした場合、AI の元の new_string（ai_proposed_content）で置換をやり直して
        // 「AI が提案したファイル全体」を再現する。これにより getDiffStat で AI の変更量とユーザーの変更量を分けて集計できる。
        let fullAiProposedContent = proposedContent;
        if (
          this.params.modified_by_user &&
          this.params.ai_proposed_content !== undefined
        ) {
          try {
            const aiReplacement = await calculateReplacement(this.config, {
              params: {
                ...this.params,
                new_string: this.params.ai_proposed_content,
              },
              currentContent: editData.currentContent ?? '',
              abortSignal: signal,
            });
            fullAiProposedContent = aiReplacement.newContent;
          } catch (error) {
            const errorMsg =
              error instanceof Error ? error.message : String(error);
            runLogger.log(`AI replacement fallback: ${errorMsg}`);
            fullAiProposedContent = editData.newContent;
          }
        }

        proposedContent = fullAiProposedContent;

        const diffStat = getDiffStat(
          fileName,
          editData.currentContent ?? '',
          fullAiProposedContent,
          editData.newContent,
        );
        displayResult = {
          fileDiff,
          fileName,
          filePath: this.resolvedPath,
          originalContent: editData.currentContent,
          newContent: editData.newContent,
          diffStat,
          isNewFile: editData.isNewFile,
        };
      }

      // 【補足】LLM 向けの成功メッセージ。ユーザーやフックが内容を変えた場合、または古い読み取りから回復した場合は、
      // 「関係するコードを読み直してから前提にすること」という注意を追加する（LLM の思い込みによる誤編集を防ぐ）。
      const llmSuccessMessageParts = [
        editData.isNewFile
          ? `Created new file: ${this.resolvedPath} with provided content.`
          : `Successfully modified file: ${this.resolvedPath} (${editData.occurrences} replacements).`,
      ];

      if (this.params.modified_by_user) {
        llmSuccessMessageParts.push(
          'The user modified your proposed changes. Read the affected code before relying on its contents.',
        );
      }
      if (ctx?.inputModifiedByHook) {
        llmSuccessMessageParts.push(
          'A hook modified the edit parameters. Read the affected code before relying on its contents.',
        );
      }

      if (editData.staleRecovered)
        llmSuccessMessageParts.push(
          'The file changed since your last read. Your edit was applied to the current contents; read it before relying on surrounding changes you have not seen.',
        );
      const llmContent = llmSuccessMessageParts.join(' ');
      const originalFile = editData.currentContent ?? '';
      const toolUseResult: FileEditResult = {
        filePath: this.resolvedPath,
        oldString: this.params.old_string,
        newString: this.params.new_string,
        originalFile,
        structuredPatch: getStructuredPatch(
          path.basename(this.resolvedPath),
          originalFile,
          editData.newContent,
        ),
        userModified: this.params.modified_by_user ?? false,
        replaceAll: this.params.replace_all === true,
      };

      // 【補足】withFileWriteFeedback（file-write-feedback.ts）は、書き込んだ内容がすでに LLM のコンテキストにある場合に
      // 「読み直さなくてよい」というヒントを llmContent に付け足す。書き込み直後の無駄な Read を防ぐため。
      return withFileWriteFeedback(
        {
          llmContent,
          returnDisplay: displayResult,
          toolUseResult,
          fileWrite: {
            filePath: this.resolvedPath,
            workspacePath: this.config.getTargetDir(),
            originalContent: originalFile,
            proposedContent,
            writtenContent: editData.newContent,
          },
        },
        fileReadState,
        this.resolvedPath,
        writtenState,
      );
    } catch (error) {
      // 【補足】中断された場合は例外をそのまま上へ。それ以外は例外の種類に応じたエラー種別で結果を返す
      // （準備中にファイルが変わった → FILE_UNEXPECTEDLY_MODIFIED、テキストでない → FILE_NOT_TEXT、その他 → 書き込み失敗）。
      if (signal.aborted) throw error;
      const errorMsg = error instanceof Error ? error.message : String(error);
      return {
        llmContent: error instanceof FileNotTextError
          ? errorMsg
          : `Error executing edit: ${errorMsg}`,
        returnDisplay: `Error writing file: ${errorMsg}`,
        error: {
          message: errorMsg,
          type:
            error instanceof FileWriteContentChangedError
              ? ToolErrorType.FILE_UNEXPECTEDLY_MODIFIED
              : error instanceof FileNotTextError
                ? ToolErrorType.FILE_NOT_TEXT
                : ToolErrorType.FILE_WRITE_FAILURE,
        },
      };
    }
  }

  private async ensureParentDirectoriesExistAsync(
    filePath: string,
  ): Promise<void> {
    const dirName = path.dirname(filePath);
    try {
      await fsPromises.access(dirName);
    } catch {
      await fsPromises.mkdir(dirName, { recursive: true });
    }
  }
}

/**
 * Implementation of the Edit tool logic
 *
 * 日本語
 * Edit ツールのロジックの実装（ツール定義クラス）。
 * 【補足】programmatic（editContract）は CodeMode のスクリプトから呼ぶときの入出力契約。
 * ModifiableDeclarativeTool を実装することで、確認画面でユーザーが外部エディタ等で提案を修正できる。
 */
export class EditTool
  extends BaseDeclarativeTool<EditToolParams, ToolResult>
  implements ModifiableDeclarativeTool<EditToolParams>
{
  static readonly Name = EDIT_TOOL_NAME;
  override get programmatic() {
    return editContract;
  }

  constructor(private readonly config: Config) {
    super(
      EditTool.Name,
      EDIT_DISPLAY_NAME,
      CORE_TOOL_SET.Edit.description!,
      Kind.Edit,
      CORE_TOOL_SET.Edit.parametersJsonSchema,
      true, // isOutputMarkdown （出力を Markdown として描画する）
      false, // canUpdateOutput （実行中の途中経過を更新しない）
    );
  }

  // 【補足】モデルに応じてプロンプトの版（full / lean）を選び、説明文だけ差し替える。
  override getSchema(modelId?: string) {
    return {
      ...CORE_TOOL_SET.Edit,
      description: getReplaceDescription(resolvePromptBundleForModel(modelId)),
    };
  }

  protected override get parameterValidationSchema() {
    return EDIT_PARAMETER_VALIDATION_SCHEMA;
  }

  /**
   * Validation: same-string check (before file read), path access check.
   * Staleness/readFileState/findActualString/uniqueness checks are done
   * in calculateEdit() before permission and again during execution.
   *
   * 日本語
   * 検証: 同一文字列のチェック（ファイルを読む前に行う）と、パスに関するチェック。
   * 古い読み取り・readFileState・findActualString・一意性のチェックは calculateEdit() で行い、
   * 権限確認の前と実行時の 2 回実施する。
   */
  protected override validateToolParamValues(
    params: EditToolParams,
  ): string | null {
    if (!params.file_path) {
      return "The 'file_path' parameter must be non-empty.";
    }

    // old_string === new_string check BEFORE file read
    // ファイルを読む前に old_string === new_string を確認する
    if (params.old_string === params.new_string) {
      return 'No changes to make: old_string and new_string are exactly the same.';
    }

    const resolvedPath = resolvePlanModeWritePath(
      this.config,
      params.file_path,
      () => expandPath(params.file_path, getSessionCwd(this.config)),
    );

    // .ipynb files should use NotebookEditTool
    // .ipynb ファイルには NotebookEditTool を使うべき
    // 【補足】Notebook は JSON 構造なので、文字列置換で壊さないよう専用ツールへ誘導する。
    if (path.extname(resolvedPath) === '.ipynb') {
      return 'File must be a Jupyter notebook (.ipynb file). Use the NotebookEdit tool to edit notebook files.';
    }

    return null;
  }

  protected createInvocation(
    params: EditToolParams,
  ): ToolInvocation<EditToolParams, ToolResult> {
    return new EditToolInvocation(
      this.config,
      params,
      this.name,
      this.displayName,
    );
  }

  // 【補足】ファイルを書き換えるので並行実行は安全でなく（false）、破壊的操作（true）として扱う。
  // これらはツール実行器の並列化判断や、権限判定に使われる。
  override isConcurrencySafe(_input?: EditToolParams): boolean {
    return false;
  }

  override isDestructive(_input?: EditToolParams): boolean {
    return true;
  }

  // === Permission Pipeline methods ===
  // === 権限パイプライン関連のメソッド ===

  // 【補足】確認画面で「提案を修正する」を選んだときに使うコンテキスト（ModifiableDeclarativeTool の契約）。
  // - getCurrentContent: 現在のファイル内容（無ければ空文字）。
  // - getProposedContent: 編集を適用した後の内容（UI でユーザーが修正する元になる）。
  // - createUpdatedParams: ユーザーが修正した結果から新しい引数を作る。ファイル全体を old_string / new_string にし、
  //   AI の元の new_string を ai_proposed_content に、modified_by_user を true にする。
  getModifyContext(_: AbortSignal): ModifyContext<EditToolParams> {
    return {
      getFilePath: (params: EditToolParams) => params.file_path,
      getCurrentContent: async (params: EditToolParams): Promise<string> => {
        try {
          return await this.config
            .getFileSystemService()
            .readTextFile(params.file_path);
        } catch (err) {
          if (!isNodeError(err) || err.code !== 'ENOENT') throw err;
          return '';
        }
      },
      getProposedContent: async (params: EditToolParams): Promise<string> => {
        try {
          const currentContent = await this.config
            .getFileSystemService()
            .readTextFile(params.file_path);
          if (params.old_string && params.replace_all === true) {
            return applyEditToFile(
              currentContent,
              params.old_string,
              params.new_string,
              true,
            );
          }
          return applyReplacement(
            currentContent,
            params.old_string,
            params.new_string,
            params.old_string === '' && currentContent === '',
          );
        } catch (err) {
          if (!isNodeError(err) || err.code !== 'ENOENT') throw err;
          return '';
        }
      },
      createUpdatedParams: (
        oldContent: string,
        modifiedProposedContent: string,
        originalParams: EditToolParams,
      ): EditToolParams => {
        const content = originalParams.new_string;
        return {
          ...originalParams,
          ai_proposed_content: content,
          old_string: oldContent,
          new_string: modifiedProposedContent,
          modified_by_user: true,
        };
      },
    };
  }
}
