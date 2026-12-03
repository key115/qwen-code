/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Content } from '@google/genai';
import { extractTextFromContents } from './extract-text-from-contents.js';

// 【補足】このファイルの役割: extractTextFromContents の単体テスト。この関数は Gemini 形式の
// Content（role と parts 配列を持つ会話メッセージ）またはその配列・素の文字列から、テキスト部分を
// 半角スペース区切りで連結して取り出す。主に埋め込み（embedding）API に渡す入力テキストを作るのに使われる。
// 連結規則（非テキスト part も空文字として区切りを生む等）を固定し、埋め込み結果がぶれないようにしている。
describe('extractTextFromContents', () => {
  it('extracts text from a single Content', () => {
    expect(
      extractTextFromContents({
        role: 'user',
        parts: [{ text: 'hello' }, { text: 'world' }],
      }),
    ).toBe('hello world');
  });

  it('extracts text across an array of Contents', () => {
    expect(
      extractTextFromContents([
        { role: 'user', parts: [{ text: 'hello' }] },
        { role: 'model', parts: [{ text: 'world' }] },
      ]),
    ).toBe('hello world');
  });

  it('passes through bare strings, in both the single and array forms', () => {
    expect(extractTextFromContents('plain')).toBe('plain');
    expect(extractTextFromContents(['a', 'b'])).toBe('a b');
  });

  it('yields empty strings for non-text parts rather than dropping them', () => {
    // The join is over every part, so a non-text part contributes '' and
    // still produces a separator -- pinning this keeps the embedding input
    // stable if the part-shape helper is ever rewritten.
    //
    // 日本語
    // 連結（join）はすべての part に対して行われるので、非テキストの part は '' として扱われ、
    // それでも区切り文字は生まれる。これを固定しておくことで、part の形を扱うヘルパーが
    // 将来書き直されても埋め込み（embedding）への入力が変わらない。
    // 【補足】そのため期待値は 'before  after'（スペース 2 つ）になる。
    expect(
      extractTextFromContents({
        role: 'user',
        parts: [
          { text: 'before' },
          { inlineData: { mimeType: 'image/png', data: 'BASE64' } },
          { text: 'after' },
        ],
      }),
    ).toBe('before  after');
  });

  it('treats a missing/empty text field as an empty string', () => {
    expect(
      extractTextFromContents({
        role: 'user',
        parts: [{ text: '' }, { text: 'kept' }],
      }),
    ).toBe(' kept');
  });

  it('returns the same text for one Content whether passed bare or wrapped in an array', () => {
    // Regression guard for the duplication this helper exists to remove: the
    // array branch and the single-content branch previously each carried
    // their own copy of the part->text lambda, and the pre-extraction code
    // had already let the two drift apart. Any future edit that touches only
    // one branch turns this red.
    //
    // 日本語
    // このヘルパーが解消するために作られた「重複」への回帰防止。以前は配列用の分岐と単一 Content 用の
    // 分岐がそれぞれ独自に part→テキスト変換のラムダを持っており、切り出し前のコードではすでに
    // 両者の挙動がずれていた。将来どちらか一方の分岐だけを修正すると、このテストが失敗（赤）になる。
    const content: Content = {
      role: 'user',
      parts: [
        { text: 'alpha' },
        { inlineData: { mimeType: 'image/png', data: 'BASE64' } },
        { text: '' },
        { text: 'omega' },
      ],
    };

    expect(extractTextFromContents([content])).toBe(
      extractTextFromContents(content),
    );
  });
});
