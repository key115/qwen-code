/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { WorkflowKeywordRequestAttachment } from '../models/workflow-attachments.js';
import type {
  Attachment,
  AttachmentExternalContext,
} from '../types.js';
import { WORKFLOW_TOOL_NAME } from '../../tools/tool-names.js';

// 【補足】このファイルの役割:
// - ローカル TUI のプロンプトに単独の「ultracode」というキーワードが含まれ、かつ Workflow ツールが
//   有効なとき、workflow_keyword_request 添付を出してモデルにワークフロー（多段の自動作業）の利用を促す。
// - getWorkflowKeywordReminderAttachments() は attachments/get-attachments.ts の getAttachments()
//   （isTuiPrompt のときのみ）から、findStandaloneUltracodeRanges() は harness/cli の
//   InputPrompt.tsx（入力欄でのキーワード表示用【推測】）から呼ばれる。
// - コード片・パス・引用符内・プロパティ風の識別子（ultracode.foo 等）に含まれる単語は、
//   ユーザーの明示的な依頼とはみなさない（誤発動を防ぐため）。

// 【補足】`\b` は単語境界、`g` は全件検索、`i` は大文字小文字を区別しない。
const ULTRACODE_KEYWORD_PATTERN = /\bultracode\b/gi;

// 【補足】「無視する領域」の開き記号 → 閉じ記号の対応表。バッククォート・引用符・各種括弧・
// HTML/XML 風タグの中にあるキーワードは無視する。
// `keyof typeof X` は「オブジェクト X のキー名のユニオン型」を表す TypeScript の型演算。
const IGNORED_REGION_CLOSE = {
  '`': '`',
  '"': '"',
  "'": "'",
  '(': ')',
  '[': ']',
  '{': '}',
  '<': '>',
} as const;

type IgnoredRegionOpen = keyof typeof IGNORED_REGION_CLOSE;

type IgnoredRegion = {
  start: number;
  end: number;
};

// 【補足】input が null（ツール後の継続）またはキーワードが無ければ何もしない。
// Workflow ツールが無効なら促しても使えないので出さない。
export function getWorkflowKeywordReminderAttachments(
  input: string | null,
  externalContext?: AttachmentExternalContext,
): Attachment[] {
  if (input === null || !containsStandaloneUltracode(input)) {
    return [];
  }
  if (!externalContext?.toolRegistry?.hasToolEnabled(WORKFLOW_TOOL_NAME)) {
    return [];
  }
  return [
    new WorkflowKeywordRequestAttachment({
      type: 'workflow_keyword_request',
    }),
  ];
}

/**
 * Match the local-TUI UltraCode keyword without treating code, paths, quoted
 * data, or property-like identifiers as an opt-in request.
 *
 * 日本語
 * ローカル TUI の UltraCode キーワードにマッチさせる。ただし、コード・パス・引用されたデータ・
 * プロパティ風の識別子の中にあるものは、利用の意思表示（opt-in）とはみなさない。
 */
export function containsStandaloneUltracode(input: string): boolean {
  return findStandaloneUltracodeRanges(input).length > 0;
}

export interface UltracodeKeywordRange {
  start: number;
  end: number;
}

// 【補足】判定手順:
//   1. `/` で始まる入力（スラッシュコマンド）は対象外。
//   2. 引用符・括弧・タグ等で囲まれた領域を collectIgnoredRegions() で求め、その中のマッチは除外する。
//   3. 直前が `/` `\` `-`、直後が `/` `\` `-` `?` のもの（パスやオプション、疑問形）は除外する。
//   4. 直後が `.` で、その次が単語文字（`ultracode.ts` など）なら除外する。文末の「.」は許す。
// 位置は JS の UTF-16 インデックスではなく、Array.from で数えたコードポイント単位に変換して返す
// （絵文字などのサロゲートペアがあっても表示側の位置とずれないようにするため）。
/** Returns every opt-in keyword range using Unicode code-point offsets. （利用の意思表示となるキーワードの範囲をすべて、Unicode コードポイント単位の位置で返す） */
export function findStandaloneUltracodeRanges(
  input: string,
): UltracodeKeywordRange[] {
  if (input.startsWith('/')) return [];

  const ignored = collectIgnoredRegions(input);
  const matches: UltracodeKeywordRange[] = [];
  for (const match of input.matchAll(ULTRACODE_KEYWORD_PATTERN)) {
    const index = match.index;
    const end = index + match[0].length;

    if (ignored.some((region) => index >= region.start && index < region.end)) {
      continue;
    }

    const previous = input[index - 1];
    const next = input[end];
    if (previous === '/' || previous === '\\' || previous === '-') continue;
    if (next === '/' || next === '\\' || next === '-' || next === '?') {
      continue;
    }
    if (next === '.' && isWordCharacter(input[end + 1])) continue;
    matches.push({
      start: Array.from(input.slice(0, index)).length,
      end: Array.from(input.slice(0, end)).length,
    });
  }
  return matches;
}

// 【補足】入力を 1 文字ずつ走査する簡易な状態機械。開き記号を見つけたら active にし、
// 対応する閉じ記号で領域を確定する（入れ子は扱わない）。閉じられないまま終わった領域は無視対象にならない。
// 特例: `[` の中で再び `[` が来たら開始位置を更新する（`[[...]]` 形式への対応【推測】）。
// `'` は直後が単語文字なら閉じとみなさない（don't のようなアポストロフィを閉じ引用符と誤認しないため）。
function collectIgnoredRegions(input: string): IgnoredRegion[] {
  const ignored: IgnoredRegion[] = [];
  let active: IgnoredRegionOpen | undefined;
  let start = 0;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (active) {
      if (active === '[' && char === '[') {
        start = i;
        continue;
      }
      if (char !== IGNORED_REGION_CLOSE[active]) continue;
      if (active === "'" && isWordCharacter(input[i + 1])) continue;
      ignored.push({ start, end: i + 1 });
      active = undefined;
      continue;
    }

    if (isIgnoredRegionStart(char, input[i - 1], input[i + 1])) {
      active = char;
      start = i;
    }
  }
  return ignored;
}

// 【補足】無視領域の開始記号かを判定する。戻り値の型 `char is IgnoredRegionOpen` は型ガードで、
// true を返した場合、呼び出し側では char が開き記号のユニオン型として扱える。
// `<` は直後が英字か `/` のとき（タグらしいとき）だけ、`'` は直前が単語文字でないとき
// （単語中のアポストロフィでないとき）だけ開始とみなす。
function isIgnoredRegionStart(
  char: string,
  previous: string | undefined,
  next: string | undefined,
): char is IgnoredRegionOpen {
  if (char === '<') {
    return /[a-zA-Z/]/.test(next ?? '');
  }
  if (char === "'") {
    return !isWordCharacter(previous);
  }
  return (
    char !== '<' &&
    char !== "'" &&
    Object.prototype.hasOwnProperty.call(IGNORED_REGION_CLOSE, char)
  );
}

// 【補足】`\p{L}`（あらゆる言語の文字）・`\p{N}`（数字）・`_` を単語文字とみなす。`u` フラグで Unicode プロパティを有効化。
function isWordCharacter(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}_]/u.test(char);
}
