/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { describe, expect, it } from 'vitest';
import sliceAnsi from './sliceAnsi.js';

// 【補足】このファイルの役割: stubs/sliceAnsi.ts（npm の slice-ansi の代替実装）のテスト。
// sliceAnsi(text, start, end) は、ANSI の装飾コード（SGR: ESC[...m）を含む文字列から、表示文字の位置で
// 部分文字列を切り出す。切り出し開始時点で有効な装飾を先頭に付け直し、見た目が変わらないようにするのが要点。
// 呼び出し元は ink/wrap-text.ts（切り詰め）・ink/wrapAnsi.ts（折り返し）・ink/output.ts（描画範囲の切り出し）。
describe('sliceAnsi', () => {
  // 【補足】装飾なしの基本動作。範囲は String.prototype.slice と同じ半開区間 [start, end) で、
  // 負の start は 0 に、範囲外の end は末尾に丸められる。
  it('slices plain text and handles empty or out-of-range bounds', () => {
    expect(sliceAnsi('', 0)).toBe('');
    expect(sliceAnsi('abcdef', 1, 4)).toBe('bcd');
    expect(sliceAnsi('abcdef', -2, 2)).toBe('ab');
    expect(sliceAnsi('abcdef', 2, 99)).toBe('cdef');
    expect(sliceAnsi('abcdef', 10)).toBe('');
  });

  // 【補足】切り出し開始位置で赤（ESC[31m）が有効なら、結果の先頭に赤の開始コードを付け直す。
  it('replays a style active at the slice start', () => {
    expect(sliceAnsi('\x1b[31mhello\x1b[0m', 1, 4)).toBe(
      '\x1b[31mell',
    );
  });

  // 【補足】範囲内のリセット（ESC[0m）は残し、太字＋下線のように重なった装飾は両方とも付け直す。
  it('preserves resets and consecutive active styles', () => {
    expect(sliceAnsi('\x1b[31mab\x1b[0mcd', 1, 3)).toBe(
      '\x1b[31mb\x1b[0mc',
    );
    expect(sliceAnsi('\x1b[1m\x1b[4mhello\x1b[0m', 2, 4)).toBe(
      '\x1b[1m\x1b[4mll',
    );
  });

  // 【補足】16 色（明るい色を含む）・256 色・True Color の前景/背景指定がすべて正しく付け直されること。
  it.each([
    ['3/4-bit foreground', '\x1b[94m', '\x1b[94mb'],
    ['3/4-bit background', '\x1b[104m', '\x1b[104mb'],
    ['256-color foreground', '\x1b[38;5;196m', '\x1b[38;5;196mb'],
    ['true-color background', '\x1b[48;2;1;2;3m', '\x1b[48;2;1;2;3mb'],
  ])('preserves %s styles', (_name, style, expected) => {
    expect(sliceAnsi(`${style}abc\x1b[0m`, 1, 2)).toBe(expected);
  });

  // 【補足】SGR 以外のエスケープシーケンス（ESC[?25l = カーソル非表示）は装飾として解釈せず、
  // 通常の文字（6 コード単位分）として数え、切り出し範囲に含まれればそのまま残す。
  it('keeps unrecognized escape sequences as visible code units', () => {
    const input = 'a\x1b[?25lb\x1b[31mc\x1b[0m';

    expect(sliceAnsi(input, 0)).toBe(input);
    expect(sliceAnsi(input, 1, 7)).toBe('\x1b[?25l');
  });

  // 【補足】位置は UTF-16 のコード単位で数える（Java の String.substring と同じ）。
  // 絵文字 😀 はサロゲートペアで 2 単位、中 は 1 単位。表示幅（全角 = 2 列）ではない点に注意。
  it('keeps the existing UTF-16 code-unit slicing semantics', () => {
    expect(sliceAnsi('A😀中B', 1, 3)).toBe('😀');
    expect(sliceAnsi('A😀中B', 3, 4)).toBe('中');
  });

  // 【補足】実装はモジュール共通の正規表現（sticky フラグ y 付き、lastIndex という状態を持つ）を使い回すため、
  // 前の呼び出しの lastIndex が残って次の呼び出しの結果が狂わないことを確認する。
  it('does not leak sticky regex state between calls', () => {
    expect(sliceAnsi('\x1b[31mred\x1b[0m', 1, 2)).toBe('\x1b[31me');
    expect(sliceAnsi('plain', 1, 4)).toBe('lai');
    expect(sliceAnsi('\x1b[?25ltext', 0)).toBe('\x1b[?25ltext');
    expect(sliceAnsi('\x1b[32mok\x1b[0m', 0, 2)).toBe(
      '\x1b[32mok\x1b[0m',
    );
  });

  // 【補足】性能の回帰テスト。256 KiB の装飾付き行を 1.5 秒以内に切り出せること（遅い CI を考慮した緩い上限）。
  it('slices a 256 KiB styled line within the regression budget', () => {
    const visibleLength = 256 * 1024;
    const input = `\x1b[31m${'x'.repeat(visibleLength)}\x1b[0m`;
    const start = performance.now();

    const result = sliceAnsi(input, 0, visibleLength);
    const elapsed = performance.now() - start;

    expect(result).toBe(input);
    expect(elapsed).toBeLessThan(1500);
  });
});
