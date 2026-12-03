/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/// <reference types="vitest/globals" />

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Assertion } from 'vitest';
import { expect } from 'vitest';
import type { TextBuffer } from '../ui/components/shared/text-buffer.js';

// 【補足】このファイルの役割: Vitest の expect にカスタムマッチャー
// `toHaveOnlyValidCharacters()` を追加する。入力欄のテキストバッファ（TextBuffer、
// ../ui/components/shared/text-buffer.ts）の各行に改行・バックスペース・ANSI エスケープが
// 紛れ込んでいないかを検証する。packages/cli/test-setup.ts で import されるため、
// 全テストで `expect(buffer).toHaveOnlyValidCharacters()` と書ける。
// 先頭の `/// <reference types="vitest/globals" />` は、Vitest のグローバル型を読み込む
// TypeScript の三重スラッシュ指令（triple-slash directive）。

// RegExp to detect invalid characters: backspace, and ANSI escape codes
// 不正な文字（バックスペース \b と、ANSI エスケープコードの先頭 ESC \x1b）を検出する正規表現。
// eslint-disable-next-line no-control-regex
const invalidCharsRegex = /[\b\x1b]/;

// 【補足】マッチャー本体。`this` には Vitest のアサーション文脈が入る（TypeScript では
// 第 1 引数に `this: 型` と書いて this の型を宣言できる。実引数ではない）。
// `isNot` は `.not.toHaveOnlyValidCharacters()` と否定で呼ばれたかどうか。
// 戻り値の pass/message/actual/expected は Vitest が失敗メッセージや差分表示に使う。
function toHaveOnlyValidCharacters(this: Assertion, buffer: TextBuffer) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { isNot } = this as any;
  let pass = true;
  const invalidLines: Array<{ line: number; content: string }> = [];

  for (let i = 0; i < buffer.lines.length; i++) {
    const line = buffer.lines[i];
    if (line.includes('\n')) {
      pass = false;
      invalidLines.push({ line: i, content: line });
      break; // Fail fast on newlines （改行が見つかったら即座に打ち切る）
    }
    if (invalidCharsRegex.test(line)) {
      pass = false;
      invalidLines.push({ line: i, content: line });
    }
  }

  // 【補足】下の message 内の `/* This line was changed */` は「この行は変更された」という意味の古い作業メモ。
  return {
    pass,
    message: () =>
      `Expected buffer ${isNot ? 'not ' : ''}to have only valid characters, but found invalid characters in lines:\n${invalidLines
        .map((l) => `  [${l.line}]: "${l.content}"`) /* This line was changed */
        .join('\n')}`,
    actual: buffer.lines,
    expected: 'Lines with no line breaks, backspaces, or escape codes.',
  };
}

expect.extend({
  toHaveOnlyValidCharacters,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
} as any);

// Extend Vitest's `expect` interface with the custom matcher's type definition.
// Vitest の `expect` インターフェースにカスタムマッチャーの型定義を追加する。
// 【補足】`declare module` はモジュール拡張（module augmentation）。既存ライブラリの型に
// 後からメソッド宣言を足す TypeScript の仕組みで、これが無いと呼び出し側で型エラーになる。
declare module 'vitest' {
  interface Assertion<T> {
    toHaveOnlyValidCharacters(): T;
  }
  interface AsymmetricMatchersContaining {
    toHaveOnlyValidCharacters(): void;
  }
}
