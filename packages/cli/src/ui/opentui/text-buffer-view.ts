/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  resolveRenderLib,
  type TextareaRenderable,
  type WidthMethod,
} from '@opentui/core';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import { cpLen, cpSlice } from '../utils/textUtils.js';

// 【補足】このファイルの役割: 入力欄の「論理的な編集状態」を持つ ink 共通の TextBuffer
// （components/shared/text-buffer.ts、位置はコードポイント単位）と、OpenTUI ネイティブの
// TextareaRenderable（位置は表示幅＝セル単位、全角文字は幅 2）の間で位置を相互変換する橋渡し。
// 主な呼び出し元: input-prompt.tsx（描画時の projectTextBuffer、選択範囲の置換）、
// input-prompt-key.ts（キー入力時のカーソル同期で nativeOffsetToCodePoint、選択範囲の削除・改行置換で
// replaceNativeSelection を使う）。

// 【補足】TextBuffer の内容とカーソルを TextareaRenderable に反映する（一方向: TextBuffer → 表示）。
// 手順: (1) テキストが違えば丸ごと差し替え、(2) カーソル行の先頭からカーソル位置までの文字列を
// ネイティブライブラリで Unicode エンコードして表示幅を合計し、(3) 表示上のカーソル位置が違えば更新する。
/** Native widths are only a view projection, never the logical edit position. （ネイティブ側の表示幅はあくまで表示への投影であり、論理的な編集位置ではない） */
export function projectTextBuffer(
  editor: TextareaRenderable,
  buffer: Pick<TextBuffer, 'text' | 'lines' | 'cursor'>,
  widthMethod: WidthMethod,
): void {
  if (editor.plainText !== buffer.text) editor.setText(buffer.text);
  const [row, col] = buffer.cursor;
  const prefix = cpSlice(buffer.lines[row] ?? '', 0, col);
  const lib = resolveRenderLib();
  const encoded = lib.encodeUnicode(prefix, widthMethod);
  if (!encoded) throw new Error('Could not measure the input cursor');
  let displayCol: number;
  // 【補足】encodeUnicode はネイティブ（FFI）側でメモリを確保するため、例外時も finally で必ず解放する。
  try {
    displayCol = encoded.data.reduce((width, char) => width + char.width, 0);
  } finally {
    lib.freeUnicode(encoded);
  }
  const cursor = editor.logicalCursor;
  if (cursor.row !== row || cursor.col !== displayCol)
    editor.setCursor(row, displayCol);
}

/** Read a native mouse/selection boundary against the already projected text. （ネイティブ側のマウス位置・選択範囲の境界オフセットを、投影済みテキスト上のコードポイント位置として読み取る） */
export function nativeOffsetToCodePoint(
  editor: TextareaRenderable,
  offset: number,
): number {
  return cpLen(editor.editBuffer.getTextRange(0, offset));
}

// 【補足】選択が無い・空なら false を返し、呼び出し側は通常の文字入力/削除処理にフォールバックする。
// 選択があれば TextBuffer.replaceRangeByOffset で置換し true を返す（undo 履歴は TextBuffer 側で管理）。
/** Replace a visible selection as one existing Ink undo transaction. （表示中の選択範囲を、既存の Ink 側 undo 単位 1 回分として置き換える） */
export function replaceNativeSelection(
  editor: TextareaRenderable,
  buffer: TextBuffer,
  text: string,
): boolean {
  const selection = editor.getSelection();
  if (!selection || selection.start === selection.end) return false;
  const start = nativeOffsetToCodePoint(editor, selection.start);
  const end = nativeOffsetToCodePoint(editor, selection.end);
  editor.clearSelection();
  buffer.replaceRangeByOffset(start, end, text);
  return true;
}
