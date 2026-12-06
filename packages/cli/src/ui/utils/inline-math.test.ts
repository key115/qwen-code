/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./inline-math.ts のテスト。Markdown 中のインライン数式 `$...$`（LaTeX）を
// 検出する処理が、通貨（$20）、シェル変数（$HOME）、エスケープされた \$、インラインコード内の $ などを
// 数式と誤認しないことを検証する。誤検出すると普通の文章が数式として描画されて壊れるため、
// 判定は保守的（迷ったら数式扱いしない）になっている。
// 利用元: InlineMarkdownRenderer.tsx（端末でのインライン描画）、commands/copyCommand.ts など。
// String.raw`...` はバックスラッシュをエスケープ文字として解釈せず、そのまま文字列にするタグ付きテンプレート。
import { describe, expect, it } from 'vitest';
import {
  findInlineMathExpressions,
  INLINE_MATH_MAX_CHARS,
  readInlineMathSpanAt,
  unescapeMarkdownBeforeMath,
  unescapeMarkdownDollars,
} from './inline-math.js';

describe('inline math recognition', () => {
  // 【補足】1 文字の数式や、日本語・中国語の句読点に隣接した数式も認識する。
  it('recognizes single-character and CJK-adjacent formulas', () => {
    expect(findInlineMathExpressions('Values $x$、$α$。')).toEqual(['x', 'α']);
  });

  // 【補足】数式と認識してはいけないケース: \$ のエスケープ、価格、シェル変数、`$a$$b$` のような
  // 隣接（$$ はブロック数式の区切りと紛らわしい）。
  it('preserves escaped dollars, prices, variables, and adjacent spans', () => {
    expect(
      findInlineMathExpressions(String.raw`Literal \$xy$ and \$\alpha$`),
    ).toEqual([]);
    expect(findInlineMathExpressions('Price $20 and $30')).toEqual([]);
    expect(findInlineMathExpressions('Use $HOME and ${PATH}')).toEqual([]);
    expect(findInlineMathExpressions('$a$$b$')).toEqual([]);
  });

  // 【補足】閉じ側の $ が \$ でエスケープされていれば、閉じ記号ではないので数式不成立。
  it('rejects formulas whose closing dollar is escaped', () => {
    expect(findInlineMathExpressions(String.raw`A $x\$ B`)).toEqual([]);
    expect(findInlineMathExpressions(String.raw`Total $a b\$ end`)).toEqual([]);
  });

  // 【補足】数式の中や直前直後にエスケープされた文字としての $ があっても、正しく境界を見つける。
  it('recognizes literal dollars inside and next to formulas', () => {
    expect(findInlineMathExpressions(String.raw`Formula $x + \$5$`)).toEqual([
      String.raw`x + \$5`,
    ]);
    expect(
      findInlineMathExpressions(String.raw`Literal then math: \$$x^2$`),
    ).toEqual(['x^2']);
    expect(
      findInlineMathExpressions(String.raw`Math then literal: $x^2\$$`),
    ).toEqual([String.raw`x^2\$`]);
  });

  // 【補足】$ の直前のバックスラッシュの個数が奇数ならエスケープ、偶数（\\ = 文字としての \）なら
  // エスケープではない。連続するバックスラッシュ全体の偶奇で判定すること。
  it('uses the full backslash-run parity around delimiters', () => {
    expect(findInlineMathExpressions(String.raw`Odd \$x$; even \\$y$`)).toEqual(
      ['y'],
    );
    expect(findInlineMathExpressions(String.raw`Odd $x\$; even $y\\$`)).toEqual(
      [String.raw`y\\`],
    );
  });

  // 【補足】インラインコード（`...` や ``...``）内の $ は数式ではない。閉じられていない $ も無視する。
  it('ignores inline code spans and unclosed formulas', () => {
    expect(findInlineMathExpressions('Use `$xy$` then $z$ and $open')).toEqual([
      'z',
    ]);
    expect(findInlineMathExpressions('Use ``a `$x$` b`` then $y$')).toEqual([
      'y',
    ]);
    expect(findInlineMathExpressions('Use `a `` $x$ `` b` then $y$')).toEqual([
      'y',
    ]);
  });

  // 【補足】中身が INLINE_MATH_MAX_CHARS 文字までなら数式、それを超えたら数式とみなさない。
  it('bounds formula length', () => {
    const maximum = 'x'.repeat(INLINE_MATH_MAX_CHARS);
    const tooLong = 'x'.repeat(INLINE_MATH_MAX_CHARS + 1);

    expect(findInlineMathExpressions(`$${maximum}$`)).toHaveLength(1);
    expect(findInlineMathExpressions(`$${tooLong}$`)).toEqual([]);
  });

  // 【補足】readInlineMathSpanAt(text, offset): 指定位置から始まる数式だけを読み取る。
  // その位置の $ がエスケープされている場合は null。
  it('reads a span only at the requested offset', () => {
    expect(readInlineMathSpanAt('A $x$ B', 2)).toBe('$x$');
    expect(readInlineMathSpanAt(String.raw`A \$x$ B`, 3)).toBeNull();
    expect(readInlineMathSpanAt(String.raw`\$$x$`, 2)).toBe('$x$');
  });

  // 【補足】表示用に Markdown のエスケープを外す。`\$` → `$`、`\\$` → `\$`（偶奇で判定）。
  it('removes Markdown escaping from literal dollars by parity', () => {
    expect(unescapeMarkdownDollars(String.raw`\$ \\$ \\\$`)).toBe(
      String.raw`$ \$ \$`,
    );
    expect(unescapeMarkdownBeforeMath(String.raw`prefix \\`)).toBe('prefix \\');
  });
});
