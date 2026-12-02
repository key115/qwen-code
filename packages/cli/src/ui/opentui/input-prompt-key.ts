/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenTUI の入力欄（input-prompt.tsx）のキー処理のうち、
// 状態を持たない判定・編集ロジックを切り出したもの。
//   - handleEditorKey(): 単語移動・選択・Undo/Redo・行頭/行末・行の削除などの編集キーを処理する。
//   - isUnmodifiedBackspaceSequence() / isDeleteWordBackwardSequence(): 生の stdin 入力の分類。
//   - isPrintableKeyInput(): そのまま挿入してよい文字入力かどうかの判定。
// 呼び出し元: input-prompt.tsx（各種キーハンドラー）、line-edit.ts（isDeleteWordBackwardSequence）、
// session-picker.tsx や dialogs-*.tsx などの各ダイアログ（isPrintableKeyInput）。
// 重要な前提: テキストの実体と Undo 履歴は ink 版と共通の TextBuffer（../components/shared/text-buffer.ts）が持ち、
// OpenTUI の TextareaRenderable（editor）は表示とネイティブの選択範囲のためだけに使われる。

import type { KeyEvent, TextareaRenderable } from '@opentui/core';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import { cpLen } from '../utils/textUtils.js';
import { toOriginalKey } from './key-map.js';
import {
  nativeOffsetToCodePoint,
  replaceNativeSelection,
} from './text-buffer-view.js';

/** Native selection is visual; all edits and undo remain in the Ink buffer. （ネイティブの選択は見た目だけのもので、編集と Undo はすべて Ink 側のバッファで行う） */
// 【補足】引数:
//   editor            … OpenTUI の textarea（表示・カーソル・選択範囲）
//   buffer            … テキストの実体（TextBuffer）
//   key               … OpenTUI のキーイベント
//   includeNavigation … true なら矢印キー・Backspace/Delete・改行も処理する（呼び出し文脈で切り替え）
//   screenReader      … スクリーンリーダーモードか
// 戻り値: 処理した（key.preventDefault() 済み）なら true、対象外なら false で呼び出し側に任せる。
// 判定順: 単語移動 → Shift 等によるネイティブ選択 → Undo/Redo → 行頭 → 行末 → Ctrl+K/U（行の右/左を削除）
// → Ctrl+Shift+D（行削除）→ 矢印移動 → 削除系 → 改行（linefeed）。
export function handleEditorKey(
  editor: TextareaRenderable,
  buffer: TextBuffer,
  key: KeyEvent,
  includeNavigation = false,
  screenReader = false,
): boolean {
  if (key.eventType === 'release') return false;
  const original = toOriginalKey(key);
  const name = original.name;
  // Shift+Up/Down is the screen-reader history scroll binding. Claiming it
  // here would select the whole draft, and the next keystroke would replace
  // that selection — preventDefault does not stop the app-level listener.
  // Shift+Up/Down はスクリーンリーダー用の履歴スクロールに割り当てられている。ここで
  // 処理してしまうと下書き全体が選択され、次のキー入力がその選択範囲を置き換えてしまう
  // （preventDefault ではアプリ全体のリスナーは止まらない）。
  if (screenReader && key.shift && (name === 'up' || name === 'down'))
    return false;
  // 【補足】単語単位の移動: Ctrl/Meta+←/→ に加え、Emacs 風の Meta+B / Meta+F も対象。
  // nativeSelection は Shift 付きの移動キー、または Super（macOS の Cmd 等）付きのキーで、
  // OpenTUI の textarea 自身に選択範囲を広げさせるケース。
  const wordLeft =
    ((original.ctrl || original.meta) && original.name === 'left') ||
    (original.meta && !original.ctrl && original.name === 'b');
  const wordRight =
    ((original.ctrl || original.meta) && original.name === 'right') ||
    (original.meta && !original.ctrl && original.name === 'f');
  const nativeSelection =
    (key.shift &&
      (['left', 'right', 'up', 'down', 'home', 'end'].includes(name) ||
        ((key.ctrl || key.meta) && ['a', 'e', 'b', 'f'].includes(name)))) ||
    (key.super && ['left', 'right', 'up', 'down', 'a'].includes(name));
  if (wordLeft || wordRight) {
    editor.clearSelection();
    buffer.move(wordLeft ? 'wordLeft' : 'wordRight');
  } else if (nativeSelection) {
    // These native bindings only move the caret or extend the selection.
    // これらのネイティブの割り当てはキャレットを動かすか選択範囲を広げるだけである。
    // 【補足】textarea 側で動いたカーソル位置（ネイティブ側のオフセット）をコードポイント単位に
    // 変換して TextBuffer のカーソルにも反映し、両者のカーソルを同期させる。
    if (!editor.handleKeyPress(key)) return false;
    buffer.moveToOffset(nativeOffsetToCodePoint(editor, editor.cursorOffset));
  } else if ((key.ctrl || key.super) && name === 'z') {
    editor.clearSelection();
    if (key.shift) buffer.redo();
    else buffer.undo();
  } else if (key.ctrl && (name === '-' || name === '.')) {
    editor.clearSelection();
    if (name === '.') buffer.redo();
    else buffer.undo();
  } else if (
    !key.shift &&
    ((!key.ctrl && name === 'home') || ((key.ctrl || key.meta) && name === 'a'))
  ) {
    const selection = editor.getSelection();
    if (selection)
      buffer.moveToOffset(nativeOffsetToCodePoint(editor, selection.start));
    else buffer.move('home');
    editor.clearSelection();
  } else if (
    !key.shift &&
    ((!key.ctrl && name === 'end') || ((key.ctrl || key.meta) && name === 'e'))
  ) {
    const selection = editor.getSelection();
    if (selection)
      buffer.moveToOffset(nativeOffsetToCodePoint(editor, selection.end));
    else buffer.move('end');
    editor.clearSelection();
  } else if (key.ctrl && !key.shift && name === 'k') {
    editor.clearSelection();
    buffer.killLineRight();
  } else if (key.ctrl && !key.shift && name === 'u') {
    editor.clearSelection();
    buffer.killLineLeft();
  } else if (key.ctrl && key.shift && name === 'd') {
    // 【補足】Ctrl+Shift+D: カーソル行を丸ごと削除する。次の行があれば「この行頭〜次の行頭」を、
    // 最終行なら「前の行末〜この行末」を消し、1 行しか無ければその行を空にする。
    editor.clearSelection();
    const {
      lines,
      cursor: [row],
    } = buffer;
    if (row + 1 < lines.length) {
      buffer.replaceRange(row, 0, row + 1, 0, '');
    } else if (row > 0) {
      buffer.replaceRange(
        row - 1,
        cpLen(lines[row - 1]),
        row,
        cpLen(lines[row]),
        '',
      );
    } else if (lines[0].length > 0) {
      buffer.replaceRange(0, 0, 0, cpLen(lines[0]), '');
    }
  } else if (
    includeNavigation &&
    ((!key.meta &&
      !key.ctrl &&
      ['left', 'right', 'up', 'down'].includes(name)) ||
      (key.ctrl && ['b', 'f'].includes(name)))
  ) {
    // 【補足】Ctrl+B/F は Emacs 風の ←/→。選択範囲がある状態で ←/→ を押したら、
    // 選択の始点/終点へカーソルを移して選択を解除する（一般的なエディタの挙動）。
    const direction = name === 'b' ? 'left' : name === 'f' ? 'right' : name;
    const selection = editor.getSelection();
    if (selection && (direction === 'left' || direction === 'right')) {
      buffer.moveToOffset(
        nativeOffsetToCodePoint(
          editor,
          direction === 'left' ? selection.start : selection.end,
        ),
      );
    } else {
      buffer.move(direction as 'left' | 'right' | 'up' | 'down');
    }
    editor.clearSelection();
  } else if (
    includeNavigation &&
    (['backspace', 'delete'].includes(name) ||
      (key.ctrl && ['h', 'd', 'w'].includes(name)) ||
      (key.meta && name === 'd'))
  ) {
    // 【補足】削除系キー: 選択範囲があればそれを空文字で置き換え（1 回の Undo 単位）、
    // 無ければ TextBuffer の通常のキー処理（1 文字削除・単語削除など）に任せる。
    if (!replaceNativeSelection(editor, buffer, ''))
      buffer.handleInput(original);
  } else if (includeNavigation && name === 'linefeed') {
    if (!replaceNativeSelection(editor, buffer, '\n')) buffer.newline();
  } else {
    return false;
  }
  key.preventDefault();
  return true;
}

/**
 * Raw-input classification for the OpenTUI input prompt.
 *
 * Backspace is consumed at the renderer raw-input layer (before parsed-key
 * dispatch) so kitty-protocol encodings delete exactly once and never
 * double-fire through the focused editor. The recognized unmodified
 * Backspace encodings are exactly:
 *
 *  - legacy DEL (\x7f) and legacy BS (\x08, Ctrl+H);
 *  - kitty CSI 127u (press, no modifier parameter);
 *  - kitty CSI 127;1u (modifier 1 = no modifiers);
 *  - kitty CSI 127;1:1u (modifier 1, explicit press event);
 *  - kitty CSI 127;1:2u (modifier 1, repeat event).
 *
 * Release events, modified Backspace, and any other ordering or codepoint
 * are rejected. The printable-fallback predicate gates parsed keypresses
 * that the global handler inserts into the editor.
 *
 * 日本語
 * OpenTUI の入力プロンプト向けの生入力（raw input）の分類。
 *
 * Backspace は（解析済みキーの振り分けより前の）レンダラーの生入力層で消費されるので、
 * kitty プロトコルの符号化でもちょうど 1 回だけ削除され、フォーカス中のエディタを通じて
 * 二重に発火することはない。認識する修飾なしの Backspace の符号化は次のものに限る:
 *
 *  - 従来の DEL（\x7f）と従来の BS（\x08、Ctrl+H）;
 *  - kitty の CSI 127u（押下、修飾パラメータなし）;
 *  - kitty の CSI 127;1u（修飾 1 = 修飾キーなし）;
 *  - kitty の CSI 127;1:1u（修飾 1、明示的な押下イベント）;
 *  - kitty の CSI 127;1:2u（修飾 1、キーリピートイベント）。
 *
 * キーを離したイベント（release）、修飾付きの Backspace、およびその他の並びやコードポイントは
 * 拒否する。印字可能文字のフォールバック判定は、グローバルハンドラーがエディタに挿入する
 * 解析済みキー入力を絞り込むためのものである。
 * 【補足】kitty キーボードプロトコルは、修飾キーやキーの離しまで区別できる拡張的な
 * キー符号化方式。CSI は "ESC [" で始まる制御シーケンス。
 */

const UNMODIFIED_BACKSPACE_SEQUENCES: ReadonlySet<string> = new Set([
  '\x7f',
  '\x08',
  '\x1b[127u',
  '\x1b[127;1u',
  '\x1b[127;1:1u',
  '\x1b[127;1:2u',
]);

/** True when a raw stdin sequence is a plain or unmodified kitty Backspace. （生の stdin シーケンスが通常の Backspace、または修飾なしの kitty Backspace なら true） */
// 【補足】input-prompt.tsx の生入力ハンドラー（renderer.addInputHandler）から呼ばれる。
export function isUnmodifiedBackspaceSequence(sequence: string): boolean {
  return UNMODIFIED_BACKSPACE_SEQUENCES.has(sequence);
}

/**
 * Raw DELETE_WORD_BACKWARD sequences (keyBindings.ts parity). MinTTY (Git
 * Bash on Windows) emits the byte \x1f (ASCII Unit Separator) for
 * Ctrl+Backspace under its Ctrl-modifies-meta-keys convention; the same byte
 * is the historical Ctrl-mapping of Unit Separator on traditional ANSI/VT
 * terminals. Kitty-encoded modified Backspace (CSI 127;5u etc.) and parsed
 * ctrl/command+backspace keypresses are handled on the parsed-key path.
 *
 * 日本語
 * 生の DELETE_WORD_BACKWARD（直前の単語を削除）シーケンス（keyBindings.ts と同等）。
 * MinTTY（Windows の Git Bash）は「Ctrl がメタキーを修飾する」慣習の下で Ctrl+Backspace に
 * バイト \x1f（ASCII のユニット区切り文字 Unit Separator）を送る。同じバイトは、伝統的な
 * ANSI/VT 端末で Unit Separator に対応する Ctrl の割り当てとしても昔から使われている。
 * kitty で符号化された修飾付き Backspace（CSI 127;5u 等）や、解析済みの ctrl/command+backspace の
 * キー入力は、解析済みキーの経路で処理される。
 */
const DELETE_WORD_BACKWARD_SEQUENCES: ReadonlySet<string> = new Set(['\x1f']);

/** True when a raw stdin sequence is a legacy Ctrl+Backspace word delete. （生の stdin シーケンスが従来方式の Ctrl+Backspace による単語削除なら true） */
export function isDeleteWordBackwardSequence(sequence: string): boolean {
  return DELETE_WORD_BACKWARD_SEQUENCES.has(sequence);
}

/** The parsed-key fields the printable fallback decides on. （印字可能文字のフォールバック判定が参照する、解析済みキーのフィールド） */
// 【補足】OpenTUI の KeyEvent そのものではなく必要なフィールドだけのインターフェースにしているので、
// TS の構造的型付けにより OpenTUI の KeyEvent（session-picker.tsx や各ダイアログが渡す）でも、
// 必要なフィールドだけのオブジェクトリテラル（input-prompt-key.test.ts）でも渡せる。
export interface PrintableKeyInput {
  sequence: string;
  /** Shift-produced input stays printable; the flag never rejects. （Shift で生成された入力も印字可能のまま。このフラグで拒否することはない） */
  shift?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  option?: boolean;
  super?: boolean;
  hyper?: boolean;
  eventType?: 'press' | 'repeat' | 'release';
}

/**
 * True when a parsed key event carries plain insertable text. ASCII, CJK and
 * emoji pass (plain or Shift-produced); modifier keys, release events, C0
 * controls, DEL and escape-coded editing/navigation sequences do not.
 *
 * 日本語
 * 解析済みキーイベントが、そのまま挿入できるテキストを運んでいるなら true。ASCII・CJK
 * （日本語などの漢字・かな）・絵文字は通す（そのままでも Shift で生成されたものでも）。
 * 修飾キー付きの入力、キーを離したイベント、C0 制御文字、DEL、エスケープで符号化された
 * 編集/移動シーケンスは通さない。
 * 【補足】`for (const char of text)` は文字列をコードポイント単位で回す（サロゲートペアの
 * 絵文字も 1 文字として扱われる）。Java の String.codePoints() に近い。
 */
export function isPrintableKeyInput(key: PrintableKeyInput): boolean {
  if (key.ctrl || key.meta || key.option || key.super || key.hyper) {
    return false;
  }
  if (key.eventType === 'release') {
    return false;
  }
  const text = key.sequence;
  if (text.length === 0 || text.startsWith('\x1b')) {
    return false;
  }
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code === undefined || code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}
