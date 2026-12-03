/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./a11y-plain-text.ts のアクセシビリティ（a11y）用テキスト変換の単体テスト。
// スクリーンリーダーに読ませる文字列から、端末制御シーケンス（ANSI エスケープ）や
// Markdown の記号（#, **, `, [](), ``` など）を取り除いて素のテキストにする。
// 記号が残ると「アスタリスク アスタリスク」のように読み上げられて聞き取りにくいため。
// テスト名の (R1-1) 等はレビュー指摘番号と思われ、過去に見つかった不具合の再発防止用【推測】。
// '\x1b' は ESC 文字（16 進 1B）で、端末制御シーケンスの先頭に付く。
import { describe, it, expect } from 'vitest';
import { markdownToPlainText, stripAnsi } from './a11y-plain-text.js';

// 【補足】stripAnsi: 端末制御シーケンスの除去を検証する。
describe('stripAnsi', () => {
  // 【補足】SGR（色・太字などの文字装飾）シーケンスの除去。38:5:208 はコロン区切りの拡張色指定。
  it('removes SGR color and attribute sequences', () => {
    expect(stripAnsi('\x1b[31mred\x1b[0m')).toBe('red');
    expect(stripAnsi('\x1b[1;33mbold yellow\x1b[0m')).toBe('bold yellow');
    expect(stripAnsi('\x1b[38:5:208mext\x1b[0m')).toBe('ext');
  });

  // 【補足】カーソル移動・画面消去・カーソル表示切替のシーケンスの除去。
  it('removes cursor movement and erase sequences', () => {
    expect(stripAnsi('\x1b[2K\x1b[1Atext\x1b[2J')).toBe('text');
    expect(stripAnsi('\x1b[?25lhidden cursor\x1b[?25h')).toBe('hidden cursor');
  });

  // 【補足】OSC（ハイパーリンクやウィンドウタイトル設定）シーケンスの除去。終端は BEL(\x07) か ST(ESC \)。
  it('removes OSC sequences with BEL or ST terminators', () => {
    expect(stripAnsi('\x1b]8;;https://example.com\x07link\x1b]8;;\x07')).toBe(
      'link',
    );
    expect(stripAnsi('\x1b]0;window title\x1b\\body')).toBe('body');
  });

  it('leaves plain text untouched', () => {
    expect(stripAnsi('hello world')).toBe('hello world');
    expect(stripAnsi('')).toBe('');
  });

  // 【補足】マウス報告やカーソル位置の保存/復元など、機器由来のシーケンスの除去。
  it('removes device escape sequences (R2-10)', () => {
    // SGR mouse reports and DEC save/restore cursor leaked past the old
    // hand-rolled pattern.
    // 日本語: SGR マウス報告と DEC のカーソル保存/復元シーケンスは、以前の手書き正規表現では除去できず漏れていた。
    expect(stripAnsi('\x1b[<0;5;1Mclick')).toBe('click');
    expect(stripAnsi('\x1b7x\x1b8')).toBe('x');
  });
});

// 【補足】markdownToPlainText: Markdown の記法を取り除き、読み上げ用の素のテキストにする処理を検証する。
describe('markdownToPlainText', () => {
  it('strips heading markers', () => {
    expect(markdownToPlainText('# Title')).toBe('Title');
    expect(markdownToPlainText('### Deep heading')).toBe('Deep heading');
  });

  it('strips emphasis and inline code markers', () => {
    expect(markdownToPlainText('**bold** and *em* and _u_')).toBe(
      'bold and em and u',
    );
    expect(markdownToPlainText('run `npm test` now')).toBe('run npm test now');
    expect(markdownToPlainText('__strong__ ~~gone~~')).toBe('strong gone');
  });

  it('reduces links and images to their text', () => {
    expect(markdownToPlainText('see [docs](https://x.dev) now')).toBe(
      'see docs now',
    );
    expect(markdownToPlainText('logo ![alt text](img.png) end')).toBe(
      'logo alt text end',
    );
  });

  it('keeps fenced code bodies, dropping the fences', () => {
    const md = ['```ts', 'const a = 1;', '```'].join('\n');
    expect(markdownToPlainText(md)).toBe('const a = 1;');
  });

  it('drops blockquote prefixes and horizontal rules', () => {
    expect(markdownToPlainText('> quoted line')).toBe('quoted line');
    expect(markdownToPlainText('a\n---\nb')).toBe('a\n\nb');
  });

  it('keeps bullet markers and plain lines', () => {
    expect(markdownToPlainText('- first\n- second')).toBe('- first\n- second');
    expect(markdownToPlainText('just text')).toBe('just text');
  });

  // 【補足】Python の __init__ や snake_case のような識別子中のアンダースコアを強調記法と誤認しないことを検証。
  it('leaves dunders and snake_case identifiers untouched', () => {
    expect(markdownToPlainText('def __init__(self):')).toBe(
      'def __init__(self):',
    );
    expect(markdownToPlainText('use snake_case_name here')).toBe(
      'use snake_case_name here',
    );
    // Boundary-guarded underscore emphasis still works.
    // 日本語: 前後が単語境界のアンダースコア強調（_important_）は引き続き記号が除去される。
    expect(markdownToPlainText('really _important_ now')).toBe(
      'really important now',
    );
  });

  // 【補足】``` で開いたブロック内の ~~~（およびその逆）はコード本文として残すことを検証。
  it('keeps fence-like lines inside a block opened by the other character (R1-47/48)', () => {
    // CommonMark: a fence only closes on the same character.
    // 日本語: CommonMark の仕様では、フェンス（コードブロックの囲み）は同じ文字でしか閉じない。
    expect(markdownToPlainText('~~~\n```\nbody\n~~~\nafter')).toBe(
      '```\nbody\nafter',
    );
    expect(markdownToPlainText('```\n~~~\nbody\n```\nafter')).toBe(
      '~~~\nbody\nafter',
    );
  });

  it('recognizes headings inside blockquotes (R1-1)', () => {
    expect(markdownToPlainText('> # Title')).toBe('Title');
  });

  // 【補足】インラインコード（`...`）の中身はリンクや強調として解釈せずそのまま残すことを検証。
  it('keeps code-span contents literal — no link/emphasis consumption (R1-1)', () => {
    expect(markdownToPlainText('`[a](b)`')).toBe('[a](b)');
    expect(markdownToPlainText('`**not bold**`')).toBe('**not bold**');
  });

  // 【補足】フェンスの長さを追跡し、開いたときより短い ``` では閉じないことを検証。
  it('tracks fence length — a shorter run does not close a longer fence (R2-10)', () => {
    expect(
      markdownToPlainText('````\ncode\n```\nstill code\n````\nafter'),
    ).toBe('code\n```\nstill code\nafter');
  });

  it('keeps fence-like quoted lines inside a fence literal (R2-10)', () => {
    // A de-quoted ``` inside a fenced body must not flip fence state.
    // 日本語: フェンス本文内の、引用記号を外すと ``` になる行で、フェンスの開閉状態を反転させてはならない。
    expect(markdownToPlainText('```\n> ```\n```\nafter **bold**')).toBe(
      '> ```\nafter bold',
    );
  });

  // 【補足】`` で囲んだコードスパン内の単独バッククォートを残すことを検証。
  it('keeps inner backticks in multi-backtick code spans (R2-10)', () => {
    expect(markdownToPlainText('a ``b ` c`` d')).toBe('a b ` c d');
  });

  it('a fence line with info text does not close an open fence (R3-3)', () => {
    // CommonMark: a closing fence cannot carry info text, so ```js inside
    // an open block is literal body — not an early close that drops the
    // block and inverts parse state for the rest of the document.
    // 日本語
    // CommonMark では閉じフェンスに情報文字列（言語名など）を付けられない。したがって開いた
    // ブロック内の ```js は本文の一部であり、早期に閉じたと誤認するとブロックが失われ、
    // 文書の残り全体でパース状態が反転してしまう。
    expect(markdownToPlainText('```\n```js\nbody\n```\nafter **x**')).toBe(
      '```js\nbody\nafter x',
    );
  });
});
