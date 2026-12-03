/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: textOutput.ts の TextOutput クラスの単体テスト。
// TextOutput は標準出力への書き込みを包み、「今カーソルが行頭にあるか」を覚えておくことで、
// 余計な空行や改行漏れを防ぐ（writeOnNewLine・ensureTrailingNewline）。
// ANSI エスケープ（色コード）は見た目の文字ではないので、行頭判定では除外する点も検証している。
// 下の /// <reference> は describe/it などをグローバル関数として型付けするための TypeScript 指示（import 不要になる）。

/// <reference types="vitest/globals" />

import { vi, type MockInstance } from 'vitest';
import { TextOutput } from './textOutput.js';

describe('TextOutput', () => {
  let stdoutSpy: MockInstance<typeof process.stdout.write>;
  let textOutput: TextOutput;

  // 【補足】process.stdout.write を spy（呼び出しを記録する偽物）に差し替え、実際には何も出力させない。
  // 書き込まれた内容は getWrittenOutput() で連結して取り出し、期待値と比較する。
  beforeEach(() => {
    stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    textOutput = new TextOutput();
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
  });

  const getWrittenOutput = () => stdoutSpy.mock.calls.map((c) => c[0]).join('');

  it('write() should call process.stdout.write', () => {
    textOutput.write('hello');
    expect(stdoutSpy).toHaveBeenCalledWith('hello');
  });

  // 【補足】空文字列は書き込まない（行頭状態も変えない）こと。
  it('write() should not call process.stdout.write for empty strings', () => {
    textOutput.write('');
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it('writeOnNewLine() should not add a newline if the last char was a newline', () => {
    // Default state starts at the beginning of a line
    // 既定の状態は行頭から始まる。
    textOutput.writeOnNewLine('hello');
    expect(getWrittenOutput()).toBe('hello');
  });

  // 【補足】直前の出力が行の途中で終わっていれば、改行を補ってから書くこと。
  it('writeOnNewLine() should add a newline if the last char was not a newline', () => {
    textOutput.write('previous');
    textOutput.writeOnNewLine('hello');
    expect(getWrittenOutput()).toBe('previous\nhello');
  });

  it('ensureTrailingNewline() should add a newline if one is missing', () => {
    textOutput.write('hello');
    textOutput.ensureTrailingNewline();
    expect(getWrittenOutput()).toBe('hello\n');
  });

  it('ensureTrailingNewline() should not add a newline if one already exists', () => {
    textOutput.write('hello\n');
    textOutput.ensureTrailingNewline();
    expect(getWrittenOutput()).toBe('hello\n');
  });

  // 【補足】複数の呼び出しを組み合わせた結果をスナップショット（__snapshots__ 内に保存された期待値）と比較する。
  it('should handle a sequence of calls correctly', () => {
    textOutput.write('first');
    textOutput.writeOnNewLine('second');
    textOutput.write(' part');
    textOutput.ensureTrailingNewline();
    textOutput.ensureTrailingNewline(); // second call should do nothing（二度目の呼び出しでは何もしないこと。）
    textOutput.write('third');

    expect(getWrittenOutput()).toMatchSnapshot();
  });

  // 【補足】色コードで囲まれた文字列でも、実際の最終文字（色コードを除いたもの）で行頭判定すること。
  // blue('\n') は「色コード + 改行 + 色リセット」なので、見た目上は改行で終わっている＝行頭扱い。
  it('should correctly handle ANSI escape codes when determining line breaks', () => {
    const blue = (s: string) => `\u001b[34m${s}\u001b[39m`;
    const bold = (s: string) => `\u001b[1m${s}\u001b[22m`;

    textOutput.write(blue('hello'));
    textOutput.writeOnNewLine(bold('world'));
    textOutput.write(blue('\n'));
    textOutput.writeOnNewLine('next');

    expect(getWrittenOutput()).toMatchSnapshot();
  });

  // 【補足】色コードだけの（見た目上空の）文字列は行頭状態を変えないこと。直前の 'hello' の続きと判断して改行を補う。
  it('should handle empty strings with ANSI codes', () => {
    textOutput.write('hello');
    textOutput.write('\u001b[34m\u001b[39m'); // Empty blue string（青の書式を指定した空文字列。）
    textOutput.writeOnNewLine('world');
    expect(getWrittenOutput()).toMatchSnapshot();
  });

  // 【補足】末尾が色コードで終わっていても、その前の実文字（'o'）で判定し、改行を補うこと。
  it('should handle ANSI codes that do not end with a newline', () => {
    textOutput.write('hello\u001b[34m');
    textOutput.writeOnNewLine('world');
    expect(getWrittenOutput()).toMatchSnapshot();
  });
});
