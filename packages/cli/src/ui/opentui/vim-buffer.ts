/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { VimBuffer } from '../hooks/vim.js';

// 【補足】このファイルの役割: Vim モード（../hooks/vim.ts の useVim）に渡す VimBuffer の
// 「転送用プロキシ」を作る。全プロパティ・メソッドを、呼ばれた時点で getBuffer() が返す
// 実バッファへ委譲する。
// 呼び出し元: ./start-opentui-ui.tsx（アプリ全体で 1 つの Vim 状態を持つ）、
// ./input-prompt.tsx（入力欄ごとのバッファ。handleInput 等を上書きして使う）。
// 【補足】入力欄（composer）がマウント/アンマウントで作り直されても、useVim 側が保持する
// オブジェクトは同じこのプロキシなので、Vim のパーサー状態（入力途中のコマンドなど）が失われない。
// `get text() {...}` はゲッター（getter）構文で、プロパティ参照のたびに最新の実バッファの値を返す。

/** Keep the entry's parser state while composers mount and unmount. （入力欄（composer）がマウント・アンマウントされても、入口側のパーサー状態を保持する） */
export function createVimBuffer(getBuffer: () => VimBuffer): VimBuffer {
  return {
    get text() {
      return getBuffer().text;
    },
    get lines() {
      return getBuffer().lines;
    },
    get cursor() {
      return getBuffer().cursor;
    },
    handleInput: (key) => getBuffer().handleInput(key),
    undo: () => getBuffer().undo(),
    replaceRange: (startRow, startCol, endRow, endCol, text) =>
      getBuffer().replaceRange(startRow, startCol, endRow, endCol, text),
    vimDeleteWordForward: (count) => getBuffer().vimDeleteWordForward(count),
    vimDeleteWordBackward: (count) => getBuffer().vimDeleteWordBackward(count),
    vimDeleteWordEnd: (count) => getBuffer().vimDeleteWordEnd(count),
    vimChangeWordForward: (count) => getBuffer().vimChangeWordForward(count),
    vimChangeWordBackward: (count) => getBuffer().vimChangeWordBackward(count),
    vimChangeWordEnd: (count) => getBuffer().vimChangeWordEnd(count),
    vimDeleteLine: (count) => getBuffer().vimDeleteLine(count),
    vimChangeLine: (count) => getBuffer().vimChangeLine(count),
    vimMoveLeft: (count) => getBuffer().vimMoveLeft(count),
    vimMoveRight: (count) => getBuffer().vimMoveRight(count),
    vimMoveUp: (count) => getBuffer().vimMoveUp(count),
    vimMoveDown: (count) => getBuffer().vimMoveDown(count),
    vimMoveWordForward: (count) => getBuffer().vimMoveWordForward(count),
    vimMoveWordBackward: (count) => getBuffer().vimMoveWordBackward(count),
    vimMoveWordEnd: (count) => getBuffer().vimMoveWordEnd(count),
    vimDeleteChar: (count) => getBuffer().vimDeleteChar(count),
    vimDeleteToEndOfLine: () => getBuffer().vimDeleteToEndOfLine(),
    vimChangeToEndOfLine: () => getBuffer().vimChangeToEndOfLine(),
    vimInsertAtCursor: () => getBuffer().vimInsertAtCursor(),
    vimAppendAtCursor: () => getBuffer().vimAppendAtCursor(),
    vimOpenLineBelow: () => getBuffer().vimOpenLineBelow(),
    vimOpenLineAbove: () => getBuffer().vimOpenLineAbove(),
    vimAppendAtLineEnd: () => getBuffer().vimAppendAtLineEnd(),
    vimInsertAtLineStart: () => getBuffer().vimInsertAtLineStart(),
    vimMoveToLineStart: () => getBuffer().vimMoveToLineStart(),
    vimMoveToLineEnd: () => getBuffer().vimMoveToLineEnd(),
    vimMoveToFirstNonWhitespace: () =>
      getBuffer().vimMoveToFirstNonWhitespace(),
    vimMoveToFirstLine: () => getBuffer().vimMoveToFirstLine(),
    vimMoveToLastLine: () => getBuffer().vimMoveToLastLine(),
    vimEscapeInsertMode: () => getBuffer().vimEscapeInsertMode(),
    vimChangeMovement: (movement, count) =>
      getBuffer().vimChangeMovement(movement, count),
    vimDeleteMovement: (movement, count) =>
      getBuffer().vimDeleteMovement(movement, count),
    vimMoveToLine: (lineNumber) => getBuffer().vimMoveToLine(lineNumber),
  };
}
