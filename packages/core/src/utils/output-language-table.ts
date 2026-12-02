/**
 * @license
 * Copyright 2025 Qwen team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM の出力言語として製品が認識する言語の一覧表と、
// `output-language.md` 内のマーカー（<!-- qwen-code:llm-output-language:xx -->）の解析・検証関数。
// 利用元: packages/cli/src/i18n/languages.ts（設定画面の選択肢）、
// packages/core/src/goals/goal-verifier.ts（ゴール検証時の出力言語判定）、
// packages/core/src/services/sessionTitle.ts（セッションタイトル生成時の言語判定）。

/**
 * The output-language designations the product knows about.
 *
 * This table is the single source of truth shared by two very different
 * consumers:
 *
 * - the CLI's i18n layer renders it as the language settings options;
 * - the Goal verifier must decide whether the marker value of an
 *   `output-language.md` file that it reads from disk is a language
 *   *designation* or an *instruction*.
 *
 * The verifier faces the untrusted case: `<cwd>/.qwen/output-language.md` is a
 * file a repository in the working tree can author, and it is read verbatim.
 * A character-class check cannot separate a language name from an
 * instruction written in the same script (a 13-character CJK sentence needs
 * no spaces and no punctuation), so the verifier accepts only a closed set:
 * `auto`, a designation from this table (any of its code/id/full name/native
 * name spellings), or a well-formed BCP-47 language tag. A designation the
 * product does not know simply does not localize the verdict — it is never
 * handed to the verifier as instruction material.
 *
 * 日本語
 * 製品が認識している出力言語の指定値。
 *
 * この表は、性質の大きく異なる 2 つの利用者が共有する唯一の情報源（single source of truth）:
 *
 * - CLI の i18n 層は、これを言語設定の選択肢として表示する。
 * - Goal 検証器は、ディスクから読んだ `output-language.md` ファイルのマーカー値が
 *   言語の「指定」なのか「指示（instruction）」なのかを判断しなければならない。
 *
 * 検証器は信頼できない入力を扱う: `<cwd>/.qwen/output-language.md` は作業ツリー内のリポジトリが
 * 作成できるファイルで、そのまま読み込まれる。文字種のチェックでは、同じ文字体系で書かれた言語名と
 * 指示文を区別できない（13 文字の CJK の文はスペースも句読点も不要）。そのため検証器は閉じた集合だけを
 * 受け付ける: `auto`、この表にある指定値（code/id/英語名/現地語名のいずれの綴りでも可）、または
 * 正しい形式の BCP-47 言語タグ。製品が知らない指定値は単に判定結果をローカライズしないだけで、
 * 指示文の材料として検証器に渡されることは決してない。
 * 【補足】これはプロンプトインジェクション対策。悪意あるリポジトリがマーカーに命令文を書いても、
 * LLM のプロンプトに混入しないようにする。
 */
export interface OutputLanguageEntry {
  /** The internal locale code used by the i18n system (e.g., 'en', 'zh'). （i18n システムが使う内部ロケールコード） */
  code: string;
  /** The standard name used in UI settings (e.g., 'en-US', 'zh-CN'). （UI の設定で使う標準名） */
  id: string;
  /** The full English name of the language (e.g., 'English', 'Chinese'). （言語の英語での正式名） */
  fullName: string;
  /** The native name of the language (e.g., 'English', '中文'). （その言語自身での名称） */
  nativeName?: string;
}

// 【補足】`readonly` 配列型なので push 等の破壊的操作はコンパイルエラーになる（要素自体の凍結ではない）。
export const OUTPUT_LANGUAGE_TABLE: readonly OutputLanguageEntry[] = [
  {
    code: 'en',
    id: 'en-US',
    fullName: 'English',
    nativeName: 'English',
  },
  {
    code: 'zh-TW',
    id: 'zh-TW',
    fullName: 'Traditional Chinese',
    nativeName: '繁體中文',
  },
  {
    code: 'zh',
    id: 'zh-CN',
    fullName: 'Chinese',
    nativeName: '中文',
  },
  {
    code: 'ru',
    id: 'ru-RU',
    fullName: 'Russian',
    nativeName: 'Русский',
  },
  {
    code: 'de',
    id: 'de-DE',
    fullName: 'German',
    nativeName: 'Deutsch',
  },
  {
    code: 'ja',
    id: 'ja-JP',
    fullName: 'Japanese',
    nativeName: '日本語',
  },
  {
    code: 'pt',
    id: 'pt-BR',
    fullName: 'Portuguese',
    nativeName: 'Português',
  },
  {
    code: 'fr',
    id: 'fr-FR',
    fullName: 'French',
    nativeName: 'Français',
  },
  {
    code: 'ca',
    id: 'ca-ES',
    fullName: 'Catalan',
    nativeName: 'Català',
  },
];

/**
 * Well-formed BCP-47 language tag: a 2-3 letter primary subtag, an optional
 * 4-letter script, an optional region (2 letters or 3 digits), and up to two
 * variant subtags in the grammar's two shapes (5-8 alphanumeric, or a digit
 * followed by 3-4 alphanumeric). No spaces, punctuation, or digits beyond
 * the fixed subtag shapes, and no scripts outside the basic Latin alphabet —
 * so a sentence in any other script, or in English with spaces, can never
 * match, and a malformed pseudo-code like "pt-BR-2" or "en@US" does not.
 *
 * 日本語
 * 正しい形式の BCP-47 言語タグ: 2〜3 文字の主言語サブタグ、任意の 4 文字の文字体系（script）、
 * 任意の地域（2 文字または 3 桁の数字）、そして文法上の 2 つの形（5〜8 文字の英数字、または
 * 数字 1 つ＋英数字 3〜4 文字）の variant サブタグを最大 2 つ。固定のサブタグ形以外のスペース・
 * 句読点・数字は許さず、基本ラテン文字以外の文字体系も許さない。そのため他の文字体系の文や
 * スペースを含む英文は決してマッチせず、"pt-BR-2" や "en@US" のような不正な疑似コードもマッチしない。
 */
const BCP47_TAG =
  /^[a-z]{2,3}(?:-[a-z]{4})?(?:-[a-z]{2}|-\d{3})?(?:-(?:[a-z0-9]{5,8}|\d[a-z0-9]{3,4})){0,2}$/i;

/**
 * Whether the value is one of the designations the product itself writes:
 * a known language's code, settings id, full English name, or native name
 * (case-insensitive).
 *
 * 日本語
 * 値が製品自身の書き出す指定値のいずれか（既知の言語の code・設定 id・英語名・現地語名。
 * 大文字小文字は区別しない）であるかどうか。
 */
export function isKnownOutputLanguageDesignation(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return OUTPUT_LANGUAGE_TABLE.some(
    (entry) =>
      normalized === entry.code.toLowerCase() ||
      normalized === entry.id.toLowerCase() ||
      normalized === entry.fullName.toLowerCase() ||
      (entry.nativeName !== undefined &&
        normalized === entry.nativeName.toLowerCase()),
  );
}

/** Whether the value is a well-formed BCP-47 language tag (e.g., `ru-RU`). （値が正しい形式の BCP-47 言語タグかどうか） */
export function isBcp47LanguageTag(value: string): boolean {
  return BCP47_TAG.test(value.trim());
}

// Stop at the next '<' so an unterminated marker cannot scan past another
// comment opener.
// 次の '<' で止めることで、閉じられていないマーカーが別のコメント開始を越えて走査しないようにする。
// 【補足】`g` フラグ付きなので matchAll で全マーカーを順に取り出せる。`i` は大文字小文字を無視。
const OUTPUT_LANGUAGE_MARKER =
  /<!--\s*qwen-code:llm-output-language:([^<]*?)-->/gi;

/** Read the first single-line marker token from `output-language.md`. （`output-language.md` から最初の単一行マーカーのトークンを読む。改行を含むトークンは飛ばす） */
export function parseOutputLanguageMarker(content: string): string | undefined {
  for (const match of content.matchAll(OUTPUT_LANGUAGE_MARKER)) {
    const token = match[1]?.trim();
    if (token !== undefined && !/[\r\n\u2028\u2029]/.test(token)) return token;
  }
  return undefined;
}
