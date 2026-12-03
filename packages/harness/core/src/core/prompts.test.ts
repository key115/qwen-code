/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: prompts.ts の formatCompactSummary() / parseCompactSummary() を検証するテスト。
// 会話圧縮（compaction）では、モデルに <analysis>（下書き）と <summary>（要約本体）のタグ付きで要約を出させる。
// これらの関数はモデル出力から <analysis> を取り除き、<summary> を「Summary:\n本文」の形に整える。
// 呼び出し元: packages/harness/core/src/compression-v2/compact-utils.ts。
import { describe, expect, it } from 'vitest';
import { formatCompactSummary, parseCompactSummary } from './prompts.js';

describe('formatCompactSummary', () => {
  // Expected outputs follow the compact formatter, including its
  // permissive handling of incomplete markup and first-match regex behavior.
  //
  // 日本語
  // 期待値は圧縮用フォーマッターの実際の挙動に合わせている。不完全なタグに寛容であることや、
  // 正規表現が「最初に一致したもの」だけを処理する挙動も含む。
  // 【補足】例: <analysis> が 2 つあれば最初の 1 つだけ消える、<summary> が 2 つあれば最初の 1 つだけ整形される、
  // 大文字タグ（<SUMMARY>）は対象外、3 つ以上の連続改行は空行 1 つにまとめる、など。
  it.each([
    ['plain text', '  Useful summary  ', 'Useful summary'],
    [
      'missing closing tag',
      '<summary>Useful summary',
      '<summary>Useful summary',
    ],
    [
      'missing opening tag',
      'Useful summary</summary>',
      'Useful summary</summary>',
    ],
    [
      'analysis then text',
      '<analysis>draft</analysis>\nUseful summary',
      'Useful summary',
    ],
    [
      'multiple analysis blocks',
      '<analysis>first</analysis><analysis>second</analysis>Body',
      '<analysis>second</analysis>Body',
    ],
    [
      'complete summary',
      '<analysis>draft</analysis>\n<summary> Body </summary>',
      'Summary:\nBody',
    ],
    [
      'uppercase tags',
      '<ANALYSIS>draft</ANALYSIS><SUMMARY>Body</SUMMARY>',
      '<ANALYSIS>draft</ANALYSIS><SUMMARY>Body</SUMMARY>',
    ],
    ['incomplete uppercase tags', '<SUMMARY>Body', '<SUMMARY>Body'],
    ['blank lines', 'First\n\n\n\nSecond', 'First\n\nSecond'],
    [
      'outside text',
      'Before\n<summary>Body</summary>\nAfter',
      'Before\nSummary:\nBody\nAfter',
    ],
    ['empty paired summary', '<summary></summary>', 'Summary:'],
    ['whitespace summary', '<summary> \n </summary>', 'Summary:'],
    ['empty tags then text', '<summary></summary>Body', 'Summary:\nBody'],
    ['analysis only', '<analysis>draft</analysis>', ''],
    ['empty analysis', '<analysis></analysis>', ''],
    [
      'unclosed analysis',
      '<analysis>unfinished draft',
      '<analysis>unfinished draft',
    ],
    [
      'unclosed analysis then summary',
      '<analysis>draft\n<summary>Body</summary>',
      '<analysis>draft\nSummary:\nBody',
    ],
    [
      'analysis containing summary',
      '<analysis><summary>draft</summary></analysis>',
      '',
    ],
    [
      'analysis then empty summary',
      '<analysis>draft</analysis><summary></summary>',
      'Summary:',
    ],
    ['opening tag only', '<summary>', '<summary>'],
    ['closing tag only', '</summary>', '</summary>'],
    [
      'only first summary formatted',
      '<summary>One</summary><summary>Two</summary>',
      'Summary:\nOne<summary>Two</summary>',
    ],
    [
      'paired literal after draft',
      '<analysis>draft</analysis><summary>Keep `<analysis>example</analysis>`.</summary>',
      'Summary:\nKeep `<analysis>example</analysis>`.',
    ],
    [
      'paired literal without draft',
      '<summary>Keep `<analysis>example</analysis>`.</summary>',
      'Summary:\nKeep ``.',
    ],
    [
      'later closing analysis',
      '<analysis>draft\n<summary>Before </analysis> after</summary>',
      'after</summary>',
    ],
  ])('formats %s', (_name, raw, expected) => {
    expect(formatCompactSummary(raw)).toBe(expected);
  });

  // 【補足】過去に要約が途中で切れた不具合（truncation incident）の回帰テスト。要約本文の中に
  // `<analysis>` や `<summary>` という文字列がリテラルとして含まれていても、本文末尾（Pending: …）まで失われないことを確認する。
  it('preserves literal opening tags and the summary tail from the truncation incident', () => {
    const body =
      '当前消息要求仅输出 `<analysis>` 与 `<summary>` 文本，不调用任何工具。\nPending: 修复 A';
    expect(
      formatCompactSummary(
        `<analysis>draft</analysis>\n<summary>${body}</summary>`,
      ),
    ).toBe(`Summary:\n${body}`);
  });

  // 【補足】空文字・空白のみの出力は「要約なし」として null を返す（呼び出し側は圧縮失敗として扱う）。
  it.each(['', ' \n\t '])('rejects blank raw text: %j', (raw) => {
    expect(formatCompactSummary(raw)).toBeNull();
  });
});

describe('parseCompactSummary', () => {
  // 【補足】parseCompactSummary の mode（タグの状態の分類）を検証する。paired=開閉タグが揃う、
  // open_only=開始タグのみ、close_only=終了タグのみ、plain=タグなし、empty=空。
  // 分類は記録用で、タグが無くてもエラーにはしない（without enforcing tags）。
  it.each([
    ['<summary>Body</summary>', 'paired'],
    ['<summary>Body', 'open_only'],
    ['Body</summary>', 'close_only'],
    ['Body', 'plain'],
    ['<summary></summary>', 'paired'],
    ['<analysis>draft</analysis>', 'plain'],
    ['<analysis>unfinished draft', 'plain'],
    ['<SUMMARY>Body</SUMMARY>', 'plain'],
    ['', 'empty'],
  ] as const)('classifies %s as %s without enforcing tags', (raw, mode) => {
    expect(parseCompactSummary(raw).mode).toBe(mode);
  });

  // 【補足】入力が空でなければ、整形後に本文が空文字になっても null ではなく '' を返す（empty と区別する）。
  it('accepts nonempty raw text even when formatting removes all text', () => {
    expect(parseCompactSummary('<analysis>draft</analysis>')).toEqual({
      summary: '',
      mode: 'plain',
    });
  });
});
