/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ContentListUnion, PartUnion } from '@google/genai';

// 【補足】このファイルの役割: Gemini 形式（@google/genai）のメッセージ内容からテキスト部分だけを取り出して
// 1 つの文字列にする。OpenAI 互換プロバイダーで埋め込み（embedding）API を呼ぶ際の入力作成に使う。
// `import type` は型情報だけを import し、コンパイル後の JS には残らない（実行時の依存を増やさない）。

/**
 * The one definition of how a `Part`'s text is shaped. Both branches below
 * route through it, so the array-input and single-input paths cannot drift
 * apart -- which the pre-extraction code had already let happen once.
 *
 * 日本語
 * `Part` のテキストをどう整形するかの唯一の定義。下の両分岐（配列入力・単一入力）はどちらも
 * これを経由するので、二つの経路の挙動がずれることはない。共通化前のコードでは実際に一度ずれていた。
 *
 * 【補足】PartUnion は文字列または Part オブジェクト。文字列ならそのまま、`text` プロパティを持つ
 * Part ならその text、画像などテキスト以外の Part は空文字にして、半角スペースで連結する。
 */
const textOfParts = (parts: PartUnion[]): string =>
  parts
    .map((part) =>
      typeof part === 'string'
        ? part
        : 'text' in part
          ? (part as { text?: string }).text || ''
          : '',
    )
    .join(' ');

/**
 * Extract the concatenated text of every text part across a `@google/genai`
 * `ContentListUnion`, used by the OpenAI-compatible generators' `embedContent`
 * to build the embedding input string. Shared so a change to how `Part` text
 * is shaped only needs to be made once -- this was previously duplicated
 * verbatim between `openaiContentGenerator.ts` and
 * `openaiResponsesContentGenerator/index.ts`.
 *
 * 日本語
 * `@google/genai` の `ContentListUnion` に含まれるすべてのテキスト Part の文字列を連結して取り出す。
 * OpenAI 互換ジェネレーターの `embedContent` が埋め込み（embedding）の入力文字列を作るのに使う。
 * `Part` テキストの整形方法を変えるときに 1 か所の修正で済むよう共通化した。以前は
 * `openaiContentGenerator.ts` と `openaiResponsesContentGenerator/index.ts` に同じコードが
 * そのまま重複していた。
 *
 * 【補足】ContentListUnion は「文字列 / Content / Content の配列 / Part の配列」などを許すユニオン型。
 * `'parts' in content` は in 演算子による型ガード（type guard）で、parts プロパティを持つ
 * Content 型に絞り込む（Java の instanceof に近いが、構造的型付けなのでプロパティの有無で判定する）。
 * 【補足】呼び出し元: packages/core/src/core/openaiContentGenerator/openaiContentGenerator.ts、
 * packages/core/src/core/openaiResponsesContentGenerator/index.ts。
 */
export function extractTextFromContents(contents: ContentListUnion): string {
  let text = '';
  if (Array.isArray(contents)) {
    text = contents
      .map((content) => {
        if (typeof content === 'string') return content;
        if ('parts' in content && content.parts) {
          return textOfParts(content.parts);
        }
        return '';
      })
      .join(' ');
  } else if (contents) {
    if (typeof contents === 'string') {
      text = contents;
    } else if ('parts' in contents && contents.parts) {
      text = textOfParts(contents.parts);
    }
  }
  return text;
}
