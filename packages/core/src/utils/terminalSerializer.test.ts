/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { Terminal } from '@xterm/headless';
import {
  serializeTerminalToObject,
  serializeTerminalToText,
  convertColorToHex,
  ColorMode,
} from './terminalSerializer.js';

// 【補足】このファイルの役割: terminalSerializer.ts の単体テスト。シェルコマンドを擬似端末（PTY）で
// 実行したときの出力は、ヘッドレスの仮想端末（@xterm/headless の Terminal、画面を持たない xterm.js）に
// 書き込まれる。その画面バッファを
//   - serializeTerminalToObject: 書式付きトークンの行配列（TUI のライブ表示用）
//   - serializeTerminalToText: プレーンテキスト（LLM に返すトランスクリプト用）
// に変換できるかを、実物の Terminal に ANSI エスケープ付き文字列を書き込んで検証する（モックは使わない）。
// 【補足】RED_FG は「前景色を赤に」、RESET は「書式をリセット」する ANSI エスケープシーケンス。

const RED_FG = '\x1b[31m';
const RESET = '\x1b[0m';

// 【補足】Terminal.write は非同期に解析されるため、書き込み完了コールバックを Promise に包んで
// await できるようにするヘルパー（これを待たずに読むと内容が空のことがある）。
function writeToTerminal(terminal: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => {
    terminal.write(data, resolve);
  });
}

describe('terminalSerializer', () => {
  describe('serializeTerminalToObject', () => {
    it('should handle an empty terminal', () => {
      const terminal = new Terminal({
        cols: 80,
        rows: 24,
        allowProposedApi: true,
      });
      const result = serializeTerminalToObject(terminal);
      expect(result).toHaveLength(24);
      result.forEach((line) => {
        // Expect each line to be either empty or contain a single token with spaces
        // 各行は空か、空白だけのトークン 1 つであるはず
        if (line.length > 0) {
          expect(line[0].text.trim()).toBe('');
        }
      });
    });

    it('should serialize a single line of text', async () => {
      const terminal = new Terminal({
        cols: 80,
        rows: 24,
        allowProposedApi: true,
      });
      await writeToTerminal(terminal, 'Hello, world!');
      const result = serializeTerminalToObject(terminal);
      expect(result[0][0].text).toContain('Hello, world!');
    });

    // 【補足】列幅 7 のため 'Line 1' の後ろに空白 1 個が付いた状態で行が読み出される。
    it('should serialize multiple lines of text', async () => {
      const terminal = new Terminal({
        cols: 7,
        rows: 24,
        allowProposedApi: true,
      });
      await writeToTerminal(terminal, 'Line 1\r\nLine 2');
      const result = serializeTerminalToObject(terminal);
      expect(result[0][0].text).toBe('Line 1 ');
      expect(result[1][0].text).toBe('Line 2');
    });

    it('should handle bold text', async () => {
      const terminal = new Terminal({
        cols: 80,
        rows: 24,
        allowProposedApi: true,
      });
      await writeToTerminal(terminal, '\x1b[1mBold text\x1b[0m');
      const result = serializeTerminalToObject(terminal);
      expect(result[0][0].bold).toBe(true);
      expect(result[0][0].text).toBe('Bold text');
    });

    it('should handle italic text', async () => {
      const terminal = new Terminal({
        cols: 80,
        rows: 24,
        allowProposedApi: true,
      });
      await writeToTerminal(terminal, '\x1b[3mItalic text\x1b[0m');
      const result = serializeTerminalToObject(terminal);
      expect(result[0][0].italic).toBe(true);
      expect(result[0][0].text).toBe('Italic text');
    });

    it('should handle underlined text', async () => {
      const terminal = new Terminal({
        cols: 80,
        rows: 24,
        allowProposedApi: true,
      });
      await writeToTerminal(terminal, '\x1b[4mUnderlined text\x1b[0m');
      const result = serializeTerminalToObject(terminal);
      expect(result[0][0].underline).toBe(true);
      expect(result[0][0].text).toBe('Underlined text');
    });

    it('should handle dim text', async () => {
      const terminal = new Terminal({
        cols: 80,
        rows: 24,
        allowProposedApi: true,
      });
      await writeToTerminal(terminal, '\x1b[2mDim text\x1b[0m');
      const result = serializeTerminalToObject(terminal);
      expect(result[0][0].dim).toBe(true);
      expect(result[0][0].text).toBe('Dim text');
    });

    it('should handle inverse text', async () => {
      const terminal = new Terminal({
        cols: 80,
        rows: 24,
        allowProposedApi: true,
      });
      await writeToTerminal(terminal, '\x1b[7mInverse text\x1b[0m');
      const result = serializeTerminalToObject(terminal);
      expect(result[0][0].inverse).toBe(true);
      expect(result[0][0].text).toBe('Inverse text');
    });

    // 【補足】ここから色の検証。16 色パレットの色は '#800000'（暗い赤）のような 16 進表記に変換される。
    it('should handle foreground colors', async () => {
      const terminal = new Terminal({
        cols: 80,
        rows: 24,
        allowProposedApi: true,
      });
      await writeToTerminal(terminal, `${RED_FG}Red text${RESET}`);
      const result = serializeTerminalToObject(terminal);
      expect(result[0][0].fg).toBe('#800000');
      expect(result[0][0].text).toBe('Red text');
    });

    it('should handle background colors', async () => {
      const terminal = new Terminal({
        cols: 80,
        rows: 24,
        allowProposedApi: true,
      });
      await writeToTerminal(terminal, '\x1b[42mGreen background\x1b[0m');
      const result = serializeTerminalToObject(terminal);
      expect(result[0][0].bg).toBe('#008000');
      expect(result[0][0].text).toBe('Green background');
    });

    it('should handle RGB colors', async () => {
      const terminal = new Terminal({
        cols: 80,
        rows: 24,
        allowProposedApi: true,
      });
      await writeToTerminal(terminal, '\x1b[38;2;100;200;50mRGB text\x1b[0m');
      const result = serializeTerminalToObject(terminal);
      expect(result[0][0].fg).toBe('#64c832');
      expect(result[0][0].text).toBe('RGB text');
    });

    it('should handle a combination of styles', async () => {
      const terminal = new Terminal({
        cols: 80,
        rows: 24,
        allowProposedApi: true,
      });
      await writeToTerminal(terminal, '\x1b[1;31;42mStyled text\x1b[0m');
      const result = serializeTerminalToObject(terminal);
      expect(result[0][0].bold).toBe(true);
      expect(result[0][0].fg).toBe('#800000');
      expect(result[0][0].bg).toBe('#008000');
      expect(result[0][0].text).toBe('Styled text');
    });

    // 【補足】ソフトラップ（端末幅を超えて自動的に折り返された行）を、unwrapWrappedLines オプションで
    // 1 行に戻せることの確認。幅 8 の端末で 'abcdefghijkl' は 2 行に折り返されるが、論理的には 1 行。
    // ライブ出力の前回・今回比較で、折り返し位置の違いを「別の内容」と誤認しないために必要。
    it('can unwrap soft-wrapped ANSI rows for live output comparison', async () => {
      const terminal = new Terminal({
        cols: 8,
        rows: 4,
        allowProposedApi: true,
        scrollback: 100,
        convertEol: true,
      });

      await writeToTerminal(terminal, 'abcdefghijkl\nshort\n');

      const result = serializeTerminalToObject(terminal, 0, {
        unwrapWrappedLines: true,
      });
      const visibleText = result
        .map((line) =>
          line
            .map((token) => token.text)
            .join('')
            .trimEnd(),
        )
        .filter(Boolean);

      expect(visibleText).toEqual(['abcdefghijkl', 'short']);
      expect(result[0]).toHaveLength(1);
    });
  });

  // 【補足】トランスクリプト（LLM へ返すテキスト）では、折り返しは連結し、明示的な改行（\n）は残す。
  describe('serializeTerminalToText', () => {
    it('unwraps soft-wrapped narrow terminal lines for transcript text', async () => {
      const terminal = new Terminal({
        cols: 10,
        rows: 4,
        allowProposedApi: true,
        scrollback: 100,
        convertEol: true,
      });

      await writeToTerminal(terminal, 'abcdefghijklmnopqrstuvwxyz\n');

      expect(serializeTerminalToText(terminal)).toBe(
        'abcdefghijklmnopqrstuvwxyz',
      );
    });

    it('keeps explicit newlines while unwrapping visual continuation rows', async () => {
      const terminal = new Terminal({
        cols: 8,
        rows: 4,
        allowProposedApi: true,
        scrollback: 100,
        convertEol: true,
      });

      await writeToTerminal(terminal, 'abcdefghijkl\nshort\n');

      expect(serializeTerminalToText(terminal)).toBe('abcdefghijkl\nshort');
    });

    // 【補足】途中で端末幅を 12 → 6 に縮める（resize）と、xterm は既存行を再折り返し（reflow）する。
    // それによって同じ内容が重複してテキストに現れないことを確認する。
    it('does not treat resize reflow as duplicated transcript lines', async () => {
      const terminal = new Terminal({
        cols: 12,
        rows: 4,
        allowProposedApi: true,
        scrollback: 100,
        convertEol: true,
      });

      await writeToTerminal(terminal, 'abcdefghijklmnopqrstuvwxyz\n123456\n');
      terminal.resize(6, 4);
      await writeToTerminal(terminal, 'done\n');

      expect(serializeTerminalToText(terminal)).toBe(
        'abcdefghijklmnopqrstuvwxyz\n123456\ndone',
      );
    });
  });

  // 【補足】xterm の色表現（RGB は 24bit 整数、PALETTE は 0〜255 の番号、DEFAULT は既定色）を
  // '#rrggbb' に変換する関数のテスト。範囲外のパレット番号は既定色に倒す。
  describe('convertColorToHex', () => {
    it('should convert RGB color to hex', () => {
      // 【補足】R=100, G=200, B=50 をビット演算で 1 つの整数にまとめる（0x64C832）。
      const color = (100 << 16) | (200 << 8) | 50;
      const hex = convertColorToHex(color, ColorMode.RGB, '#000000');
      expect(hex).toBe('#64c832');
    });

    it('should convert palette color to hex', () => {
      const hex = convertColorToHex(1, ColorMode.PALETTE, '#000000');
      expect(hex).toBe('#800000');
    });

    it('should return default color for ColorMode.DEFAULT', () => {
      const hex = convertColorToHex(0, ColorMode.DEFAULT, '#ffffff');
      expect(hex).toBe('#ffffff');
    });

    it('should return default color for invalid palette index', () => {
      const hex = convertColorToHex(999, ColorMode.PALETTE, '#000000');
      expect(hex).toBe('#000000');
    });
  });
});
