/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getFrameController,
  type FrameController,
  type ReadonlyFrame,
  type ScreenSelection,
} from 'ink';

// 【補足】このファイルの役割: Ink 版 UI のテキスト選択（マウスドラッグでのコピー）機能のため、
// Ink が合成（composite）した最新フレーム（画面全体の文字セルの 2 次元配列）を読み取り、
// 選択範囲を Ink のレンダラーへ渡す橋渡し（bridge）を提供する。
// getFrameController / ReadonlyFrame / ScreenSelection は素の Ink 7 にはない API で、
// リポジトリ直下の patches/ink+7.0.3.patch で追加されたもの。
// 呼び出し元: ./use-text-selection.tsx、../context-menu/ContentMouseController.tsx、
// ../components/HistoryItemDisplay.tsx（getScreenBuffer を使用）。

/** A single addressable cell of the composited screen. （合成済み画面の、位置指定できる 1 つのセル） */
export interface ScreenCell {
  /** The character in this cell; empty string for a wide-character spacer. （このセルの文字。全角文字の 2 列目（スペーサー）では空文字列） */
  value: string;
  /** Whether this cell holds the leading half of a wide (2-column) character. （全角（2 列幅）文字の前半を保持するセルかどうか） */
  fullWidth: boolean;
}

/**
 * Read side of the frame-buffer bridge. Wraps Ink's {@link FrameController} to
 * answer "what character is at (x, y)" against the latest composited frame and
 * to push a selection range that the renderer highlights before serialization.
 *
 * This is the foundation the selection state machine (M1) builds on; it does
 * not itself own any mouse or keyboard handling.
 *
 * 日本語
 * フレームバッファブリッジの読み取り側。Ink の {@link FrameController} をラップし、
 * 最新の合成フレームに対して「(x, y) にある文字は何か」に答え、レンダラーがシリアライズ
 * （端末への出力文字列化）の前にハイライトする選択範囲を渡す。
 *
 * これは選択ステートマシン（M1）の土台であり、自身はマウスやキーボードの処理を一切持たない。
 *
 * 【補足】`constructor(private readonly controller: ...)` は TypeScript のパラメータプロパティ構文で、
 * 引数宣言と同時に private readonly フィールドを定義・代入する（Java でフィールド宣言と
 * コンストラクタでの this.controller = controller を一度に書くのと同じ）。
 */
export class ScreenBuffer {
  constructor(private readonly controller: FrameController) {}

  get frame(): ReadonlyFrame | null {
    return this.controller.getFrame();
  }

  get dimensions(): { width: number; height: number } {
    const frame = this.frame;
    return { width: frame?.width ?? 0, height: frame?.height ?? 0 };
  }

  getCellAt(x: number, y: number): ScreenCell | null {
    const cell = this.frame?.cells[y]?.[x];
    return cell ? { value: cell.value, fullWidth: cell.fullWidth } : null;
  }

  /** Visual text of a row, with trailing padding trimmed. （1 行分の見た目どおりのテキスト。末尾の余白は削る） */
  lineText(y: number): string {
    const row = this.frame?.cells[y];
    if (!row) {
      return '';
    }
    return row
      .map((cell) => cell.value)
      .join('')
      .replace(/\s+$/u, '');
  }

  // 【補足】選択範囲を Ink に渡すと次の描画でハイライトされる。null で選択解除。
  // subscribe はフレーム更新のたびに呼ばれるリスナーを登録し、解除関数を返す。
  setSelection(selection: ScreenSelection | null): void {
    this.controller.setSelection(selection);
  }

  subscribe(listener: (frame: ReadonlyFrame) => void): () => void {
    return this.controller.subscribe(listener);
  }
}

/**
 * Returns the screen buffer for the given output stream, or `undefined` if no
 * Ink instance is rendering to it (e.g. non-TTY or before render).
 *
 * 日本語
 * 指定した出力ストリームのスクリーンバッファを返す。そのストリームに描画している Ink インスタンスが
 * なければ `undefined`（例: 非 TTY の場合や、render より前の場合）。
 */
export function getScreenBuffer(
  stdout: NodeJS.WriteStream,
): ScreenBuffer | undefined {
  const controller = getFrameController(stdout);
  return controller ? new ScreenBuffer(controller) : undefined;
}
