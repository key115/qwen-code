/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: spellcheckWords.ts の extractWords() の単体テスト。
// extractWords() はプロンプト入力欄の文字列から「スペルチェックする価値のある単語」と
// その位置（start/end）を取り出す。誤った下線（ファイル名・フラグ・API 名への赤線）は
// ユーザーの邪魔になるため、「怪しいものは検査しない（控えめに倒す）」ルール群を 1 つずつ固定している。

import { beforeEach, describe, expect, it } from 'vitest';
import {
  extractWords,
  MAX_SPELLCHECK_TEXT_LENGTH,
  resetSpellcheckWordWarningsForTesting,
} from './spellcheckWords.js';

/** Just the words, for assertions about what survives the filters. */
// 選別を通過した単語を検証できるよう、単語だけを取り出す。
function wordsIn(text: string): string[] {
  return extractWords(text).map((word) => word.word);
}

describe('extractWords', () => {
  // 【補足】モジュール内に「警告を一度だけ出す」ための状態があるため、テストごとに初期化して独立させる。
  beforeEach(() => {
    resetSpellcheckWordWarningsForTesting();
  });

  // 【補足】通常の英文から単語と文字位置（end は排他的＝含まない）を取り出せること。
  // 位置は入力欄で下線を引く列の計算に使われる。
  it('takes prose words with their offsets', () => {
    expect(extractWords('hello there')).toEqual([
      { word: 'hello', start: 0, end: 5 },
      { word: 'there', start: 6, end: 11 },
    ]);
  });

  // 【補足】don't のような短縮形で単語を分割しないこと（ASCII の ' と全角風の ’ の両方）。
  it('keeps an apostrophe inside a word', () => {
    expect(wordsIn("don't stop")).toEqual(["don't", 'stop']);
    expect(wordsIn('it’s fine')).toEqual(['it’s', 'fine']);
  });

  // 【補足】バッククォートのインラインコードや ``` のコードブロック内は検査対象外。
  it('skips words inside inline code and fences', () => {
    expect(wordsIn('run `mispeled` now')).toEqual(['run', 'now']);
    expect(wordsIn('up ```\nmispeled code\n``` down')).toEqual(['up', 'down']);
  });

  // 【補足】1 文字の単語や、極端に長い（ここでは 71 文字）単語は検査しない。
  it('skips words that are too short or too long', () => {
    expect(wordsIn('a be')).toEqual(['be']);
    expect(wordsIn(`x${'a'.repeat(70)} ok`)).toEqual(['ok']);
  });

  // 【補足】単語の途中に大文字があるもの（getUserName, HTTP）は識別子とみなして除外する。
  it('skips anything with an interior capital', () => {
    // CamelCase, acronyms and API names are not dictionary words.
    // キャメルケースの識別子、頭字語、API 名は辞書の単語には数えない。
    expect(wordsIn('the getUserName helper')).toEqual(['the', 'helper']);
    expect(wordsIn('an HTTP request')).toEqual(['an', 'request']);
    // A leading capital is just a sentence starting.
    // 先頭の大文字は単に文の始まりを表す。
    expect(wordsIn('Hello there')).toEqual(['Hello', 'there']);
  });

  // 【補足】中国語・日本語などラテン文字以外の単語は英語辞書で判定できないので除外する。
  it('skips words in scripts a Latin dictionary cannot judge', () => {
    expect(wordsIn('这是 中文 text')).toEqual(['text']);
    expect(wordsIn('こんにちは world')).toEqual(['world']);
  });

  // 【補足】空白区切りの塊（chunk）がパス・URL・メールアドレス・CLI フラグ・関数呼び出し・数字混じり・
  // HTML タグのように見えたら、その塊全体を検査対象から外す。
  it('skips the whole chunk when it looks like code', () => {
    expect(wordsIn('see src/some/path.ts here')).toEqual(['see', 'here']);
    expect(wordsIn('visit https://example.com/page now')).toEqual([
      'visit',
      'now',
    ]);
    expect(wordsIn('mail someone@example.com today')).toEqual([
      'mail',
      'today',
    ]);
    expect(wordsIn('pass --some-flag along')).toEqual(['pass', 'along']);
    expect(wordsIn('call fn(arg) later')).toEqual(['call', 'later']);
    expect(wordsIn('the value2 thing')).toEqual(['the', 'thing']);
    expect(wordsIn('tag <div> here')).toEqual(['tag', 'here']);
  });

  // 【補足】[Pasted Text: 6 lines] や [Image shot.png] は、貼り付けや画像添付を表すプレースホルダー。
  it('skips the bracketed parts of a placeholder', () => {
    // A placeholder is rendered as its own highlight token, so the renderer
    // never underlines inside one whatever comes back from here. What this
    // rule buys is not asking about the brackets in the first place; an
    // ordinary word between them ("Text") is checked like any other prose.
    // プレースホルダーは専用の強調トークンとして描画されるため、この処理の戻り値にかかわらず内側に下線を引くことはない。
    // このルールによって括弧そのものを検査せずに済み、括弧内の通常の単語（「Text」など）は他の文中の単語と同じように調べる。
    expect(wordsIn('before [Pasted Text: 6 lines] after')).toEqual([
      'before',
      'Text',
      'after',
    ]);
    expect(wordsIn('before [Image shot.png] after')).toEqual([
      'before',
      'after',
    ]);
  });

  // 【補足】逆に、カンマ・ピリオド・引用符・丸括弧といった普通の文章の記号ではコード扱いにしないこと。
  it('keeps prose punctuation from disqualifying a chunk', () => {
    expect(wordsIn('hello, world.')).toEqual(['hello', 'world']);
    expect(wordsIn('"quoted" and (parenthetical)')).toEqual([
      'quoted',
      'and',
      'parenthetical',
    ]);
  });

  // 【補足】JavaScript の文字列は UTF-16 なので、'🙂'.length は 2 になる（Java の String も同様）。
  // 位置はコードポイント単位で返す必要がある。
  it('reports code-point offsets, not UTF-16 indices', () => {
    // The emoji is one code point but two UTF-16 units; a raw regex index
    // would put the underline one column to the left.
    // 絵文字は 1 コードポイントだが UTF-16 では 2 コード単位を使う。
    // 正規表現が返すインデックスをそのまま使うと、下線が 1 列左にずれる。
    const [word] = extractWords('🙂 helo');
    expect(word).toEqual({ word: 'helo', start: 2, end: 6 });
  });

  // 【補足】上限（MAX_SPELLCHECK_TEXT_LENGTH）を超える入力は丸ごと諦めて空配列を返す。
  // 巨大な貼り付けのたびに重い処理が走ってキー入力が遅くなるのを防ぐため。
  it('gives up on input too large to be worth checking', () => {
    const long = 'word '.repeat(MAX_SPELLCHECK_TEXT_LENGTH / 2);
    expect(long.length).toBeGreaterThan(MAX_SPELLCHECK_TEXT_LENGTH);
    expect(extractWords(long)).toEqual([]);
  });

  it('handles an empty buffer', () => {
    expect(extractWords('')).toEqual([]);
  });
});
