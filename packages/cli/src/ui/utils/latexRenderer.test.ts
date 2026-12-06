/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./latexRenderer.ts の renderInlineLatex() のテスト。LaTeX の数式を
// 端末で読める Unicode のプレーンテキストに簡易変換する（例: \frac{a}{b} → a/b、x^2 → x²）。
// MarkdownDisplay.tsx / InlineMarkdownRenderer.tsx が `$...$` の数式を表示するときに使う。
import { describe, expect, it } from 'vitest';
import { renderInlineLatex } from './latexRenderer.js';

describe('latexRenderer', () => {
  // 【補足】分数・平方根・上付き/下付き文字・Σ などの代表的な記号の変換結果を確認する。
  it('renders common fractions, roots, scripts, and symbols', () => {
    expect(renderInlineLatex(String.raw`\frac{a}{b} + \sqrt{x^2}`)).toBe(
      'a/b + √(x²)',
    );
    expect(renderInlineLatex(String.raw`\sum_{i=1}^{n} x_i`)).toBe('Σᵢ₌₁ⁿ xᵢ');
  });

  // 【補足】入れ子の分数と、`\left.` `\right.`（「.」は見えない括弧を意味する）の扱い。
  it('renders nested fractions and invisible left/right delimiters', () => {
    expect(renderInlineLatex(String.raw`\frac{\frac{1}{2}}{3}`)).toBe('1/2/3');
    expect(renderInlineLatex(String.raw`\left.\frac{a}{b}\right.`)).toBe('a/b');
  });

  // 【補足】対応表に無いコマンドは \ を消して中身だけにするのではなく、原文のまま残す
  // （中途半端に変換すると意味が変わって読み手を誤解させるため）。
  it('preserves unknown commands instead of stripping command markers', () => {
    expect(renderInlineLatex(String.raw`\mathcal{O}(n)`)).toBe(
      String.raw`\mathcal{O}(n)`,
    );
    expect(renderInlineLatex(String.raw`\mathbb{E}[X]`)).toBe(
      String.raw`\mathbb{E}[X]`,
    );
  });

  // 【補足】20 段の入れ子でも例外にならず、深さ上限を超えた部分は原文のまま残る
  // （再帰が深すぎてスタックを使い果たすのを防ぐ）。
  it('bounds nested command rendering depth', () => {
    const nested = String.raw`\frac{`.repeat(20) + 'x' + '}{1}'.repeat(20);

    expect(() => renderInlineLatex(nested)).not.toThrow();
    expect(renderInlineLatex(nested)).toContain(String.raw`\frac`);
  });
});
