/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { parseThought } from './thoughtUtils.js';

// 【補足】このファイルの役割: ./thoughtUtils.ts の parseThought() の単体テスト。
// LLM の思考（thought / reasoning）テキストは `**件名** 本文` のような Markdown 形式で届くことが多い。
// parseThought() は最初の `**...**` を件名（subject）として取り出し、残りを説明（description）として返す。
// UI 側（packages/harness/cli/src/ui/utils/assistantStreamProjection.ts など）で思考の見出し表示に使われる。

describe('parseThought', () => {
  // 【補足】it.each はテーブル駆動テスト（JUnit の @ParameterizedTest に相当）。配列の各要素で 1 ケースずつ実行し、
  // テスト名の `$name` は各要素の name プロパティで置き換えられる。
  // 押さえている仕様: 前後の空白は除去 / 件名だけ・説明だけの入力 / 複数の `**` は最初の 1 組だけ件名扱い /
  // 件名の前後の文章は連結して説明にする / 閉じていない `**` や空の `****` は件名なしとして扱う。
  it.each([
    {
      name: 'a standard thought with subject and description',
      rawText: '**Subject:** This is the description.',
      expected: {
        subject: 'Subject:',
        description: 'This is the description.',
      },
    },
    {
      name: 'leading and trailing whitespace in the raw string',
      rawText: '  **Subject** description with spaces   ',
      expected: { subject: 'Subject', description: 'description with spaces' },
    },
    {
      name: 'whitespace surrounding the subject content',
      rawText: '** Subject  **',
      expected: { subject: 'Subject', description: '' },
    },
    {
      name: 'a thought with only a subject',
      rawText: '**Only Subject**',
      expected: { subject: 'Only Subject', description: '' },
    },
    {
      name: 'a thought with only a description (no subject)',
      rawText: 'This is just a description.',
      expected: { subject: '', description: 'This is just a description.' },
    },
    {
      name: 'an empty string input',
      rawText: '',
      expected: { subject: '', description: '' },
    },
    {
      name: 'newlines within the subject and description',
      rawText:
        '**Multi-line\nSubject**\nHere is a description\nspread across lines.',
      expected: {
        subject: 'Multi-line\nSubject',
        description: 'Here is a description\nspread across lines.',
      },
    },
    {
      name: 'only the first subject if multiple are present',
      rawText: '**First** some text **Second**',
      expected: { subject: 'First', description: 'some text **Second**' },
    },
    {
      name: 'text before and after the subject',
      rawText: 'Prefix text **Subject** Suffix text.',
      expected: {
        subject: 'Subject',
        description: 'Prefix text  Suffix text.',
      },
    },
    {
      name: 'an unclosed subject tag',
      rawText: 'Text with **an unclosed subject',
      expected: { subject: '', description: 'Text with **an unclosed subject' },
    },
    {
      name: 'an empty subject tag',
      rawText: 'A thought with **** in the middle.',
      expected: { subject: '', description: 'A thought with  in the middle.' },
    },
  ])('should correctly parse $name', ({ rawText, expected }) => {
    expect(parseThought(rawText)).toEqual(expected);
  });
});
