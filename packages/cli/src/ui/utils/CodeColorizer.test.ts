/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { looksLikeDiagramOrArt } from './CodeColorizer.js';

// 【補足】このファイルの役割: CodeColorizer.tsx の looksLikeDiagramOrArt(line) の単体テスト。
// この関数は、言語指定の無いコードブロックの 1 行が「図・ASCII アート・CJK（中国語/日本語/韓国語）文章」
// のように見えるかを判定する。true の行は lowlight の highlightAuto（言語自動判定ハイライト）を使わず
// プレーンテキストで描画する。罫線や CJK 文字が自動判定を混乱させ、異常な構文木を生んで
// 描画（Yoga レイアウト計算中）をクラッシュさせることがあったための対策。
// 判定基準: 構造的な罫線文字（│ ├ └ ┌ など）を含む、または CJK 文字の割合が 30% を超える。
// 逆に普通のコード（JS/TS/Python/HTML/シェル）や横線 ─ だけの行は false でなければならない。

describe('looksLikeDiagramOrArt', () => {
  describe('structural box-drawing characters', () => {
    it('returns true for lines with structural box-drawing characters', () => {
      expect(looksLikeDiagramOrArt('│  ├─ step1')).toBe(true);
      expect(looksLikeDiagramOrArt('└─ final step')).toBe(true);
      expect(looksLikeDiagramOrArt('┌──────────┐')).toBe(true);
    });

    it('returns true for ASCII art timeline lines', () => {
      const timelineLine = '      ├─ acpAgent.newSession()';
      expect(looksLikeDiagramOrArt(timelineLine)).toBe(true);
    });

    it('returns true for lines with box frames', () => {
      expect(looksLikeDiagramOrArt('┌─────────────────────────────────┐')).toBe(
        true,
      );
      expect(looksLikeDiagramOrArt('│ await tryGenerateSessionTitle() │')).toBe(
        true,
      );
      expect(looksLikeDiagramOrArt('└─────────────────────────────────┘')).toBe(
        true,
      );
    });

    it('returns true for lines with tree structure chars', () => {
      expect(looksLikeDiagramOrArt('  ├─ child node')).toBe(true);
      expect(looksLikeDiagramOrArt('  └─ last child')).toBe(true);
      expect(looksLikeDiagramOrArt('│  vertical line')).toBe(true);
    });
  });

  describe('CJK characters', () => {
    it('returns true for lines with high CJK ratio', () => {
      expect(looksLikeDiagramOrArt('这是一个中文句子')).toBe(true);
      expect(looksLikeDiagramOrArt('初始化项目上下文')).toBe(true);
    });

    it('returns false for lines with low CJK ratio', () => {
      expect(looksLikeDiagramOrArt('testing 测试 testing')).toBe(false);
    });
  });

  describe('regular code', () => {
    it('returns false for typical JavaScript code', () => {
      expect(looksLikeDiagramOrArt('const x = 42;')).toBe(false);
      expect(looksLikeDiagramOrArt('function hello() {')).toBe(false);
      expect(looksLikeDiagramOrArt('  return result;')).toBe(false);
    });

    it('returns false for typical TypeScript code', () => {
      expect(looksLikeDiagramOrArt('interface User {')).toBe(false);
      expect(looksLikeDiagramOrArt('  name: string;')).toBe(false);
      expect(looksLikeDiagramOrArt('}')).toBe(false);
    });

    it('returns false for typical Python code', () => {
      expect(looksLikeDiagramOrArt('def hello():')).toBe(false);
      expect(looksLikeDiagramOrArt('    print("world")')).toBe(false);
    });

    it('returns false for HTML/XML code', () => {
      expect(looksLikeDiagramOrArt('<div class="container">')).toBe(false);
      expect(looksLikeDiagramOrArt('  <p>Hello</p>')).toBe(false);
      expect(looksLikeDiagramOrArt('</div>')).toBe(false);
    });

    it('returns false for shell commands', () => {
      expect(looksLikeDiagramOrArt('$ npm install')).toBe(false);
      expect(looksLikeDiagramOrArt('git commit -m "fix"')).toBe(false);
    });

    it('returns false for code with horizontal line chars (─)', () => {
      // The horizontal line char (─) alone is not a strong signal
      // because it can appear in ASCII art used for decoration in code output
      // 横線文字（─）単体は強い判定材料にならない。コード出力の中で装飾用の ASCII アートとして
      // 現れることがあるため。
      expect(looksLikeDiagramOrArt('──────────')).toBe(false);
    });
  });

  describe('edge cases', () => {
    it('returns false for empty lines', () => {
      expect(looksLikeDiagramOrArt('')).toBe(false);
      expect(looksLikeDiagramOrArt('   ')).toBe(false);
      expect(looksLikeDiagramOrArt('\t')).toBe(false);
    });

    it('returns false for lines with only whitespace', () => {
      expect(looksLikeDiagramOrArt('    ')).toBe(false);
    });

    it('handles lines with few special characters', () => {
      // A code line with a single CJK char should not trigger
      // CJK 文字が少しだけ含まれるコード行では判定が発動してはならない
      expect(looksLikeDiagramOrArt('const 名前 = "test";')).toBe(false);
    });

    it('handles code with comments containing CJK', () => {
      // Code line with CJK comment - ratio is low
      // CJK のコメントが付いたコード行。CJK の割合は低い
      expect(looksLikeDiagramOrArt('const x = 42; // 这是注释')).toBe(false);
    });
  });

  // 【補足】CJK 割合のしきい値（30%）の境界付近の振る舞いを確認する。割合は空白以外の文字数に対する比率。
  describe('threshold behavior', () => {
    it('returns true when CJK ratio > 30%', () => {
      // 4 CJK chars out of 10 non-whitespace = 40%
      // 空白以外の 10 文字中 CJK 文字が 4 つ = 40%
      // 【注意: 実装との差異】'test 测试测试 test' の空白以外の文字数は実際には 12 文字
      // （4/12 ≒ 33%）。コメントの数値は正確ではないが、30% を超えて true になる点は同じ。
      expect(looksLikeDiagramOrArt('test 测试测试 test')).toBe(true);
    });

    it('returns false when CJK ratio <= 30%', () => {
      // 2 CJK chars out of 10 non-whitespace = 20%
      // 空白以外の 10 文字中 CJK 文字が 2 つ = 20%
      // 【注意: 実装との差異】'testing 测试 testing' の空白以外の文字数は実際には 16 文字
      // （2/16 = 12.5%）であり、コメントの「10 文字中」は正確ではない。結論（30% 以下で false）は変わらない。
      expect(looksLikeDiagramOrArt('testing 测试 testing')).toBe(false);
    });
  });
});
