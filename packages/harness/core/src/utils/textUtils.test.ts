/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  safeLiteralReplace,
  truncateString,
  safeTemplateReplace,
} from './textUtils.js';

// 【補足】このファイルの役割: ./textUtils.ts の文字列ユーティリティ 3 つの単体テスト。
//   - safeLiteralReplace: 文字列を「文字どおりに」置換する。JS の String.prototype.replace は置換文字列中の
//     `$&`（一致部分）・`$'`（一致より後ろ）・`` $` ``（一致より前）・`$1`（キャプチャ）を特殊解釈するため、
//     LLM が生成したコード片をファイル編集で挿入するとき `$` が勝手に化けてしまう。それを防ぐ関数
//     （同名関数が packages/core/src/tools/edit.ts の編集ツールでも使われている）。
//   - truncateString: 最大長で切り詰め、サロゲートペアや結合文字を途中で切らない。
//   - safeTemplateReplace: `{{key}}` 形式のプレースホルダーを 1 回だけ置換する（二重展開を防ぐ）。

describe('safeLiteralReplace', () => {
  it('returns original string when oldString empty or not found', () => {
    expect(safeLiteralReplace('abc', '', 'X')).toBe('abc');
    expect(safeLiteralReplace('abc', 'z', 'X')).toBe('abc');
  });

  it('fast path when newString has no $', () => {
    expect(safeLiteralReplace('abc', 'b', 'X')).toBe('aXc');
  });

  it('treats $ literally', () => {
    expect(safeLiteralReplace('foo', 'foo', "bar$'baz")).toBe("bar$'baz");
  });

  it("does not interpret replacement patterns like $&, $', $` and $1", () => {
    expect(safeLiteralReplace('hello', 'hello', '$&-replacement')).toBe(
      '$&-replacement',
    );
    expect(safeLiteralReplace('mid', 'mid', 'new$`content')).toBe(
      'new$`content',
    );
    expect(safeLiteralReplace('test', 'test', '$1$2value')).toBe('$1$2value');
  });

  it('preserves end-of-line $ in regex-like text', () => {
    const current = "| select('match', '^[sv]d[a-z]$')";
    const oldStr = "'^[sv]d[a-z]$'";
    const newStr = "'^[sv]d[a-z]$' # updated";
    const expected = "| select('match', '^[sv]d[a-z]$' # updated)";
    expect(safeLiteralReplace(current, oldStr, newStr)).toBe(expected);
  });

  it('handles multiple $ characters', () => {
    expect(safeLiteralReplace('x', 'x', '$$$')).toBe('$$$');
  });

  it('preserves pre-escaped $$ literally', () => {
    expect(safeLiteralReplace('x', 'x', '$$value')).toBe('$$value');
  });

  // 【補足】PR #7871 で報告された、置換パターンを悪用した入力の回帰テスト。
  // 通常の replace なら `$&` は 'PRICE'、`$'` は '.' に展開されてしまうが、そのまま残ることを確認する。
  it('handles complex malicious patterns from PR #7871', () => {
    const original = 'The price is PRICE.';
    const result = safeLiteralReplace(
      original,
      'PRICE',
      "$& Wow, that's a lot! $'",
    );
    expect(result).toBe("The price is $& Wow, that's a lot! $'.");
  });

  it('handles multiple replacements correctly', () => {
    const text = 'Replace FOO and FOO again';
    const result = safeLiteralReplace(text, 'FOO', '$100');
    expect(result).toBe('Replace $100 and $100 again');
  });

  it('preserves $ at different positions', () => {
    expect(safeLiteralReplace('test', 'test', '$')).toBe('$');
    expect(safeLiteralReplace('test', 'test', 'prefix$')).toBe('prefix$');
    expect(safeLiteralReplace('test', 'test', '$suffix')).toBe('$suffix');
  });

  it('handles edge case with $$$$', () => {
    expect(safeLiteralReplace('x', 'x', '$$$$')).toBe('$$$$');
  });

  it('handles newString with only dollar signs', () => {
    expect(safeLiteralReplace('abc', 'b', '$$')).toBe('a$$c');
  });
});

// 【補足】truncateString(str, maxLength, suffix?) の検証。長さは UTF-16 コード単位（JS の string.length）で数え、
// 超過時は suffix（既定 '...[TRUNCATED]'）を付ける。suffix の長さは maxLength に含めない。
describe('truncateString', () => {
  // 【補足】テスト名（中国語）の訳: 複数行の内容を切り詰めるとき、改行を保持しつつ改行も長さに数える。
  it('截断多行内容时保留换行并计入长度', () => {
    expect(truncateString('ab\ncd\r\nef', 6, '...')).toBe('ab\ncd\r...');
  });

  it('should not truncate string shorter than maxLength', () => {
    expect(truncateString('abc', 5)).toBe('abc');
  });

  it('should not truncate string equal to maxLength', () => {
    expect(truncateString('abcde', 5)).toBe('abcde');
  });

  it('should truncate string longer than maxLength and append default suffix', () => {
    expect(truncateString('abcdef', 5)).toBe('abcde...[TRUNCATED]');
  });

  it('should truncate string longer than maxLength and append custom suffix', () => {
    expect(truncateString('abcdef', 5, '...')).toBe('abcde...');
  });

  it('should handle empty string', () => {
    expect(truncateString('', 5)).toBe('');
  });

  // 【補足】絵文字などの BMP 外の文字は UTF-16 では 2 コード単位（サロゲートペア, surrogate pair）で表される。
  // 途中で切ると不正な文字列（文字化け）になるため、ペアごと残すか捨てるかのどちらかにする。
  it('should not slice surrogate pairs', () => {
    const emoji = '😭'; // \uD83D\uDE2D, length 2 （長さ 2）
    const str = 'a' + emoji; // length 3 （長さ 3）

    // We expect 'a' (len 1). Adding the emoji (len 2) would make it 3, exceeding maxLength 2.
    // 期待値は 'a'（長さ 1）。絵文字（長さ 2）を足すと 3 になり maxLength 2 を超えるため。
    expect(truncateString(str, 2, '')).toBe('a');
    expect(truncateString(str, 1, '')).toBe('a');
    expect(truncateString(emoji, 1, '')).toBe('');
    expect(truncateString(emoji, 2, '')).toBe(emoji);
  });

  it('should handle pre-existing dangling high surrogates at the cut point', () => {
    // \uD83D is a high surrogate without a following low surrogate
    // \uD83D は、後ろに下位サロゲート（low surrogate）が続かない孤立した上位サロゲート（high surrogate）
    const str = 'a\uD83Db';
    // 'a' (1) + '\uD83D' (1) = 2.
    // BUT our function should strip the dangling surrogate for safety.
    //
    // 日本語
    // 'a'（1）+ '\uD83D'（1）= 2 で長さ的には収まる。
    // しかし安全のため、切断位置にぶら下がった孤立サロゲートは取り除くべきである。
    expect(truncateString(str, 2, '')).toBe('a');
  });

  it('should handle multi-code-point grapheme clusters like combining marks', () => {
    // FORCE Decomposed form (NFD) to ensure 'e' + 'accent' are separate code units
    // This ensures the test behaves the same on Linux and Mac.
    //
    // 日本語
    // 分解形（NFD）を強制し、'e' とアクセント記号（結合文字, combining mark）を別々のコード単位にする。
    // これで Linux と Mac でテストの挙動が同じになる。
    // 【補足】é のように見た目 1 文字（書記素クラスタ, grapheme cluster）でも複数コードポイントから成る場合、
    // 途中で切ると 'e' だけが残りアクセントが失われる。書記素単位で切ることを確認している。
    const combinedChar = 'e\u0301'.normalize('NFD');

    // In NFD, combinedChar.length is 2.
    // NFD では combinedChar.length は 2。
    const str = 'a' + combinedChar; // 'a' + 'e' + '\u0301' (length 3) （長さ 3）

    // Truncating at 2: 'a' (1) + 'e\u0301' (2) = 3. Too long, should stay at 'a'.
    // 長さ 2 で切る: 'a'(1) + 'e\u0301'(2) = 3 で長すぎるので 'a' のままになるべき。
    expect(truncateString(str, 2, '')).toBe('a');
    expect(truncateString(str, 1, '')).toBe('a');

    // Truncating combinedChar (len 2) at maxLength 1: too long, should be empty.
    // combinedChar（長さ 2）を maxLength 1 で切る: 長すぎるので空文字になるべき。
    expect(truncateString(combinedChar, 1, '')).toBe('');

    // Truncating combinedChar (len 2) at maxLength 2: fits perfectly.
    // combinedChar（長さ 2）を maxLength 2 で切る: ちょうど収まる。
    expect(truncateString(combinedChar, 2, '')).toBe(combinedChar);
  });
});

describe('safeTemplateReplace', () => {
  it('replaces all occurrences of known keys', () => {
    const tmpl = 'Hello {{name}}, welcome to {{place}}. {{name}} is happy.';
    const replacements = { name: 'Alice', place: 'Wonderland' };
    expect(safeTemplateReplace(tmpl, replacements)).toBe(
      'Hello Alice, welcome to Wonderland. Alice is happy.',
    );
  });

  it('ignores keys not present in replacements', () => {
    const tmpl = 'Hello {{name}}, welcome to {{unknown}}.';
    const replacements = { name: 'Bob' };
    expect(safeTemplateReplace(tmpl, replacements)).toBe(
      'Hello Bob, welcome to {{unknown}}.',
    );
  });

  it('ignores extra keys in replacements', () => {
    const tmpl = 'Hello {{name}}';
    const replacements = { name: 'Charlie', age: '30' };
    expect(safeTemplateReplace(tmpl, replacements)).toBe('Hello Charlie');
  });

  it('handles empty template', () => {
    expect(safeTemplateReplace('', { key: 'val' })).toBe('');
  });

  it('handles template with no placeholders', () => {
    expect(safeTemplateReplace('No keys here', { key: 'val' })).toBe(
      'No keys here',
    );
  });

  // 【補足】セキュリティ上重要なテスト。ユーザー入力に `{{secret}}` が含まれていても、置換後の値を再度展開しない
  // （1 パスで置換する）ため、他のキーの値（秘密情報など）が漏れない。
  it('prevents double interpolation (security check)', () => {
    const tmpl = 'User said: {{userInput}}';
    const replacements = {
      userInput: '{{secret}}',
      secret: 'super_secret_value',
    };
    expect(safeTemplateReplace(tmpl, replacements)).toBe(
      'User said: {{secret}}',
    );
  });

  it('handles values with $ signs correctly (no regex group substitution)', () => {
    const tmpl = 'Price: {{price}}';
    const replacements = { price: '$100' };
    expect(safeTemplateReplace(tmpl, replacements)).toBe('Price: $100');
  });

  it('treats special replacement patterns (e.g. "$&") as literal strings', () => {
    const tmpl = 'Value: {{val}}';
    const replacements = { val: '$&' };
    expect(safeTemplateReplace(tmpl, replacements)).toBe('Value: $&');
  });
});
