/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Which words in the prompt input are worth spell checking.
 *
 * Deliberately timid. A false underline under a filename, a flag, or an API name
 * is worse than no underline at all, so anything that could be code, a path, an
 * identifier, or another script is skipped whole. What survives is prose.
 *
 * Offsets are code points, matching the buffer's coordinates rather than the
 * UTF-16 indices a regex reports.
 */
// プロンプトで綴りを検査する単語を慎重に選ぶ。
// ファイル名、フラグ、API 名に誤った下線を引くよりは下線がない方がよいので、コード、パス、識別子、他の文字体系の可能性がある部分は丸ごと除き、文章の単語だけを残す。
// 位置には正規表現が返す UTF-16 インデックスではなく、バッファーと同じコードポイントを使う。
//
// 【補足】このファイルの役割: 入力欄のスペルチェック（綴り誤りへの下線表示）で、辞書と照合すべき単語を
// 入力テキストから抜き出す。呼び出し元: ui/hooks/useSpellcheckHighlights.ts（抜き出した単語を辞書で
// 判定し、誤りの位置を入力欄のハイライトに反映する）。
// 日本語・中国語などラテン文字用の辞書で判定できない文字や、コードっぽい語は対象外にする。

import { runLogger } from '@qwen-code/core';

export interface ExtractedWord {
  word: string;
  /** Code-point offset into the text, inclusive. */
  // テキスト内の開始位置。
  // コードポイント単位で、この位置を含む。
  start: number;
  /** Code-point offset into the text, exclusive. */
  // テキスト内の終了位置。
  // コードポイント単位で、この位置は含まない。
  end: number;
}

/** Words are letters and marks, with apostrophes allowed inside. */
// 単語は文字と結合記号で構成し、内部のアポストロフィを許す。
const WORD_REGEX = /[\p{L}\p{M}]+(?:['’][\p{L}\p{M}]+)*/gu;

/** Inline code and fenced blocks, whose contents are never prose. */
// 行内コードとフェンスで囲まれたブロックは、中身を通常の文章として扱わない。
const CODE_SPAN_REGEX = /(``+)[\s\S]*?(?:\1|$)|`[^`\n]*(?:`|\n|$)/g;

const MIN_WORD_LENGTH = 2;
const MAX_WORD_LENGTH = 64;

/** Scripts a Latin dictionary cannot judge. */
// ラテン文字用の辞書では判定できない文字体系。
const UNCHECKABLE_SCRIPT_REGEX =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Khmer}]/u;

/**
 * A chunk that opens like a flag, a relative path, a dotted name, or a tag.
 */
// フラグ、相対パス、ドット区切りの名前、またはタグのように始まる部分。
const CODE_LIKE_PREFIX_REGEX = /^(?:-|\.[A-Za-z]|<[A-Za-z/!])/;

/**
 * A chunk carrying any of these is treated as code: digits, separators,
 * brackets, operators, or an inner dotted name.
 */
// 数字、区切り記号、括弧、演算子、途中にドットのある名前のいずれかを含む部分はコードとみなす。
const CODE_LIKE_CONTENT_REGEX = /[0-9_/\\@#=<>{}[\]()|~^$%*+:;`]|\.[A-Za-z]/;

/**
 * Quotes and prose punctuation stripped before judging a chunk.
 *
 * Parentheses are here because prose uses them; square and curly brackets are
 * not, because in this input they are far more often a placeholder
 * (`[Pasted Text: 6 lines]`) or code than an aside.
 */
// 判定前に取り除く引用符と句読記号。
// 丸括弧は文章にも使うので対象にする。
// 角括弧や波括弧は補足説明よりも貼り付け内容のプレースホルダーやコードで使うことが多いため対象外。
const CHUNK_TRIM_REGEX = /^["'“”‘’(,.!?;:]+|["'“”‘’),.!?;:]+$/g;

/**
 * Beyond this the input is not a prompt anyone is proofreading, and tokenizing
 * it on every keystroke would cost more than the feature is worth.
 */
// この長さを超えると、利用者が校正しているプロンプトとは考えにくく、キーを押すたびに字句解析する負荷が機能の利点を上回る。
export const MAX_SPELLCHECK_TEXT_LENGTH = 10_000;

// 【補足】長すぎる入力の警告をプロセス内で 1 回だけ出すためのフラグ（キー入力ごとにログが溢れないように）。
let warnedTooLong = false;

/** Test seam: the oversize warning is one-shot. */
// 入力が長すぎる場合の警告が一度だけ出ることをテストするための接点。
export function resetSpellcheckWordWarningsForTesting(): void {
  warnedTooLong = false;
}

/**
 * Map UTF-16 indices to code-point offsets in one pass.
 *
 * Everything downstream — the buffer, the highlight tokens, the cursor — counts
 * in code points, so a single emoji ahead of a word would otherwise shift its
 * underline one column left.
 */
// 一度の走査で UTF-16 インデックスをコードポイント位置に対応付ける。
// バッファー、強調用のトークン、カーソルはすべてコードポイント単位なので、変換しないと単語の手前に絵文字が一つあるだけで下線が 1 列左にずれる。
function buildCodePointIndex(text: string): (utf16Index: number) => number {
  // ASCII, the common case, needs no mapping at all.
  // よくある ASCII のみの場合は対応表が要らない。
  let hasAstral = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      hasAstral = true;
      break;
    }
  }
  if (!hasAstral) return (utf16Index) => utf16Index;

  // 【補足】サロゲートペア（絵文字など U+10000 以上の文字は UTF-16 で 2 単位）がある場合だけ、
  // 「UTF-16 位置 → コードポイント位置」の対応表を作る。例: "😀ab" では a の UTF-16 位置 2 → コードポイント位置 1。
  const codePointByUtf16 = new Int32Array(text.length + 1);
  let cp = 0;
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i)!;
    const width = code > 0xffff ? 2 : 1;
    for (let k = 0; k < width; k++) codePointByUtf16[i + k] = cp;
    i += width;
    cp += 1;
  }
  codePointByUtf16[text.length] = cp;
  return (utf16Index) => codePointByUtf16[utf16Index] ?? cp;
}

// 【補足】`...` や ```...``` で囲まれた範囲（UTF-16 位置の [開始, 終了)）を列挙する。閉じていない場合は行末・文末まで。
// 空一致で無限ループしないよう、長さ 0 の一致では lastIndex を 1 進める。
function findCodeSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  CODE_SPAN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CODE_SPAN_REGEX.exec(text)) !== null) {
    spans.push([match.index, match.index + match[0].length]);
    if (match[0].length === 0) CODE_SPAN_REGEX.lastIndex += 1;
  }
  return spans;
}

/** Expand a word to the whitespace-delimited chunk around it. */
// 対象の単語を、前後の空白までのまとまりに広げる。
function chunkAround(text: string, start: number, end: number): string {
  let left = start;
  while (left > 0 && !/\s/.test(text[left - 1]!)) left -= 1;
  let right = end;
  while (right < text.length && !/\s/.test(text[right]!)) right += 1;
  return text.slice(left, right);
}

/**
 * The prose words in `text`.
 *
 * @returns Words in document order, with code-point offsets.
 */
// text から文章の単語を取り出し、コードポイント位置を添えて文書順に返す。
export function extractWords(text: string): ExtractedWord[] {
  if (text === '') return [];

  if ([...text].length > MAX_SPELLCHECK_TEXT_LENGTH) {
    if (!warnedTooLong) {
      warnedTooLong = true;
      runLogger.debug(
        `[spellcheck] input longer than ${MAX_SPELLCHECK_TEXT_LENGTH} ` +
          'characters is not checked',
      );
    }
    return [];
  }

  // 【補足】単語ごとの除外判定（すべて通過したものだけを返す）:
  // 1. コードスパン内にある  2. 2 文字未満または 64 文字超  3. 2 文字目以降に大文字がある（CamelCase・略語）
  // 4. 漢字・かな・ハングルなどを含む  5. 単語を含む空白区切りのまとまり（例: "--verbose"、"src/main.ts"）がコードっぽい
  // 5 の判定結果は同じまとまりについて chunkVerdicts にキャッシュして、同じ語の繰り返しで再計算しない。
  const toCodePoint = buildCodePointIndex(text);
  const codeSpans = findCodeSpans(text);
  const chunkVerdicts = new Map<string, boolean>();
  const words: ExtractedWord[] = [];

  WORD_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WORD_REGEX.exec(text)) !== null) {
    const raw = match[0];
    const startUtf16 = match.index;
    const endUtf16 = startUtf16 + raw.length;

    if (codeSpans.some(([from, to]) => startUtf16 < to && endUtf16 > from)) {
      continue;
    }

    const length = [...raw].length;
    if (length < MIN_WORD_LENGTH || length > MAX_WORD_LENGTH) continue;

    // An interior capital means CamelCase, an acronym, or an API name.
    // 語の途中の大文字は、キャメルケース、略語、または API 名であることを示す。
    const tail = raw.slice(1);
    if (tail !== tail.toLowerCase()) continue;

    if (UNCHECKABLE_SCRIPT_REGEX.test(raw)) continue;

    const chunk = chunkAround(text, startUtf16, endUtf16);
    let chunkIsCode = chunkVerdicts.get(chunk);
    if (chunkIsCode === undefined) {
      const trimmed = chunk.replace(CHUNK_TRIM_REGEX, '');
      chunkIsCode =
        CODE_LIKE_PREFIX_REGEX.test(trimmed) ||
        CODE_LIKE_CONTENT_REGEX.test(trimmed);
      chunkVerdicts.set(chunk, chunkIsCode);
    }
    if (chunkIsCode) continue;

    words.push({
      word: raw,
      start: toCodePoint(startUtf16),
      end: toCodePoint(endUtf16),
    });
  }

  return words;
}
