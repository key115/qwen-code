/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A utility to manage writing text to stdout, ensuring that newlines
 * are handled consistently and robustly across the application.
 */
// アプリ全体で改行を一貫して確実に扱えるよう、標準出力へのテキストの書き込みを管理する。

import stripAnsi from 'strip-ansi';

// 【補足】このファイルの役割: 出力ストリーム（既定は process.stdout）への書き込みを包み、
// 「今カーソルが行頭にいるか」を追跡するクラス TextOutput を提供する。
// これにより「必要なときだけ改行を足す」ことができ、余分な空行や行の連結を防ぐ。
// 現時点で本パッケージ内の利用は textOutput.test.ts のみ（Ink を使わない
// 非対話的なテキスト出力向けの部品と思われる【推測】）。

export class TextOutput {
  // 【補足】最後に書いた可視文字が改行で終わっていれば true。初期状態は行頭とみなす。
  private atStartOfLine = true;
  private outputStream: NodeJS.WriteStream;

  constructor(outputStream: NodeJS.WriteStream = process.stdout) {
    this.outputStream = outputStream;
  }

  /**
   * Writes a string to stdout.
   * @param str The string to write.
   */
  // 文字列を標準出力に書き込む。
  // str は書き込む文字列。
  write(str: string): void {
    if (str.length === 0) {
      return;
    }
    this.outputStream.write(str);
    // 【補足】色付けなどの ANSI エスケープコードは画面上の文字ではないため除去してから判定する。
    // 除去後に空（色コードだけの書き込み）なら行頭状態は変えない。
    const strippedStr = stripAnsi(str);
    if (strippedStr.length > 0) {
      this.atStartOfLine = strippedStr.endsWith('\n');
    }
  }

  /**
   * Writes a string to stdout, ensuring it starts on a new line.
   * If the previous output did not end with a newline, one will be added.
   * This prevents adding extra blank lines if a newline already exists.
   * @param str The string to write.
   */
  // 新しい行の先頭から文字列を標準出力に書き込む。
  // 直前の出力の末尾に改行がなければ一つ追加し、既に改行があれば余分な空行を作らない。
  // str は書き込む文字列。
  writeOnNewLine(str: string): void {
    if (!this.atStartOfLine) {
      this.write('\n');
    }
    this.write(str);
  }

  /**
   * Ensures that the output ends with a newline. If the last character
   * written was not a newline, one will be added.
   */
  // 出力の末尾を改行で終える。
  // 直前に書き込んだ文字が改行でなければ、一つ追加する。
  ensureTrailingNewline(): void {
    if (!this.atStartOfLine) {
      this.write('\n');
    }
  }
}
