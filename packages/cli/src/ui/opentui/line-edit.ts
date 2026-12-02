/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * One-line edit model for the OpenTUI dialog inputs.
 *
 * ink routes every dialog text field through `<TextInput>`, whose editing lives
 * in `useTextBuffer`. The OpenTUI port kept each field's value in the dialog's
 * own state and only ever appended to it, so the caret could not move: ←/→,
 * Home/End, and inserting or deleting in the middle of the string all fell off
 * the keyboard. This module is the single-line slice of that buffer — code-point
 * offsets, ink's own word segmentation, ink's key order — shared by every
 * OpenTUI dialog field.
 *
 * What the model holds is one string, while ink's buffer holds logical lines.
 * The two are equivalent for every operation mapped here, because a line break
 * is just another code point: ink's "join with the previous line" and its
 * "insert a new line" both reduce to adding or removing that character.
 *
 * Auth and Permissions explicitly route clear-input (ctrl+C); the app's
 * exit handler still receives the same key. Open-external-editor (ctrl+X) remains
 * unbound in dialog fields. ctrl+D is deliberately absent: the app's
 * global EXIT binding acts on it, and this reducer hands it back unhandled, so
 * no field ever edits on that key. Legacy dialog rows still render spans without column
 * windowing; catalog source and setting fields use `windowLineAtCaret`.
 * ink blinks the cursor cell every 530 ms, where a
 * steady cell keeps the dialog from repainting on a timer; and the cell carries
 * the theme accent, as the composer's cursor does, where ink paints a gray read
 * from the terminal background (and falls back to an underline where a block
 * would corrupt IME composition). A pasted multi-line value shows only the line
 * the caret is on, as ink's one-line viewport does.
 *
 * 日本語
 * OpenTUI のダイアログ入力欄用の 1 行編集モデル。
 *
 * ink はダイアログのテキスト欄をすべて `<TextInput>` 経由で扱い、その編集処理は `useTextBuffer` にある。
 * OpenTUI 移植版は各欄の値をダイアログ自身の state に持ち、末尾に追記するだけだったので、キャレット
 * （caret、テキストカーソル）を動かせなかった: ←/→、Home/End、文字列途中での挿入・削除がすべて
 * キーボードから行えなかった。このモジュールはそのバッファの 1 行分の切り出しであり（コードポイント単位の
 * オフセット、ink 自身の単語分割、ink のキー処理順）、OpenTUI のすべてのダイアログ欄で共有される。
 *
 * このモデルが保持するのは 1 つの文字列で、ink のバッファは論理行の配列を保持する。ここで対応付けた
 * すべての操作で両者は等価である。改行も単なる 1 つのコードポイントにすぎず、ink の「前の行と結合」や
 * 「新しい行を挿入」はどちらもその文字の追加・削除に帰着するからである。
 *
 * Auth と Permissions のダイアログは入力クリア（ctrl+C）を明示的に処理するが、アプリの終了ハンドラーも
 * 同じキーを受け取る。外部エディターを開く（ctrl+X）はダイアログ欄では未割り当てのまま。ctrl+D は意図的に
 * 扱わない: アプリのグローバル EXIT バインドがこれに反応し、このリデューサーは未処理として返すので、
 * どの欄もこのキーでは編集しない。従来のダイアログ行は列のウィンドウ処理なしで span を描画する。
 * カタログのソース欄と設定欄は `windowLineAtCaret` を使う。ink はカーソルのセルを 530ms ごとに点滅させるが、
 * ここでは点滅しないセルにしてタイマーでダイアログが再描画されないようにしている。またセルには入力欄（composer）の
 * カーソルと同様にテーマのアクセント色を付ける（ink は端末背景から読み取った灰色で塗り、ブロックカーソルが
 * IME の変換表示を壊す場合は下線にフォールバックする）。複数行の値を貼り付けた場合は、ink の 1 行ビューポートと
 * 同じくキャレットのある行だけを表示する。
 */

// 【補足】このファイルの役割: ダイアログ内の 1 行テキスト欄の編集ロジック（純粋関数群）と、それを React の
// 状態に結び付けるフック useLineEdit を提供する。
// - LineState（text + cursor）に対する不変（immutable）な更新関数: insertAtCaret / backspaceAtCaret / applyLineKey など。
//   いずれも新しいオブジェクトを返し、変化が無ければ同じオブジェクトを返す（参照比較で変更検出できる）。
// - cursor は UTF-16 のインデックスではなく「コードポイント（code point）」単位。絵文字などサロゲートペアを
//   1 文字として扱うため、cpLen / cpSlice（../utils/textUtils.js）を使う（Java の String.codePointCount に相当）。
// 主な利用元: dialogs-auth.tsx、dialogs-permissions.tsx、dialogs-confirm.tsx、ExtensionSourcesTab.tsx、
// ExtensionDiscoverTab.tsx、ExtensionAcquisition.tsx。関連: packages/cli/src/ui/components/shared/text-buffer.ts（ink 側の本体）。

import { useRef, useState } from 'react';
import {
  applyWordDeletion,
  getWordMovePosition,
  offsetToLogicalPos,
  findPrevWordStart,
  findPrevWordStartInLine,
  getWordBoundaries,
} from '../components/shared/text-buffer.js';
import type { Key } from '../contexts/KeypressContext.js';
import {
  cpLen,
  cpSlice,
  getCachedStringWidth,
  stripUnsafeCharacters,
  toCodePoints,
  truncateToWidth,
} from '../utils/textUtils.js';
import { isDeleteWordBackwardSequence } from './input-prompt-key.js';

export interface LineState {
  /** The field's whole value, line breaks included. （改行を含む欄の値全体） */
  text: string;
  /** Caret position as a code-point offset into {@link text}. （{@link text} 内のコードポイント単位のキャレット位置） */
  cursor: number;
}

/** The state ink's TextInput starts a field in: value filled, caret at its end. （ink の TextInput が欄を開始する状態: 値が入り、キャレットは末尾） */
export function endOfLine(text: string): LineState {
  return { text, cursor: cpLen(text) };
}

/** Pull a caret that an externally replaced value left past the end back to it. （外部で値が置き換えられて末尾を超えたキャレットを末尾に引き戻す） */
export function clampCaret(state: LineState): LineState {
  const end = cpLen(state.text);
  const cursor = state.cursor < 0 ? 0 : Math.min(state.cursor, end);
  return cursor === state.cursor ? state : { text: state.text, cursor };
}

/**
 * Caret for a value the field's owner may have rewritten.
 *
 * The caret indexes the value the owner acknowledged, not the text this module
 * last proposed: an owner that refuses a character would otherwise leave the
 * caret one cell right of where the user put it, and the next Backspace would
 * delete a character the user never inserted.
 *
 * Walking the two texts together and charging the caret only for the code points
 * dropped ahead of it covers both shapes an owner refuses in. A single refused
 * keystroke drops one code point at the caret and leaves nothing behind it, and
 * an owner that filters the middle of a pasted value (`1,024` → `1024`) keeps the
 * caret following the accepted tail rather than stranding it on the first
 * character it removed. A value the walk cannot align — the owner inserted or
 * substituted instead of dropping — falls back to capping the caret at the code
 * points the two texts agree on. Both reduce to the clamp when they are equal.
 *
 * 日本語
 * 欄の所有者（ダイアログ）が値を書き換えたかもしれない場合のキャレット位置を求める。
 *
 * キャレットは、このモジュールが最後に提案したテキストではなく、所有者が受理した値を指す。そうしないと、
 * 所有者がある文字を拒否した場合にキャレットがユーザーの意図より 1 セル右に残り、次の Backspace で
 * ユーザーが入力していない文字を消してしまう。
 *
 * 2 つのテキストを並行して走査し、キャレットより前で落とされたコードポイントの分だけキャレットを戻すことで、
 * 所有者が拒否する 2 つの形の両方に対応できる。1 回のキー入力の拒否ではキャレット位置の 1 コードポイントが落ち、
 * その後ろには何も残らない。貼り付けた値の途中をフィルタする所有者（`1,024` → `1024`）の場合も、キャレットは
 * 最初に削除された文字に取り残されず、受理された末尾部分に追従する。走査で揃えられない値（所有者が削除ではなく
 * 挿入や置換をした）の場合は、2 つのテキストが一致する先頭部分のコードポイント数でキャレットを上限付けする。
 * 両者が等しければどちらもクランプ（範囲内への切り詰め）に帰着する。
 */
// 【補足】例: proposed="1,0|24"（| がキャレット、caret0=3）、accepted="1024" の場合、
// ',' がキャレットより前で落とされたので dropped=1、cursor=2 となり "10|24" の位置に来る。
// 呼び出し元: 下の useLineEdit()（レンダー時に所有者から受け取った value とミラーを同期するとき）。
export function caretForAcceptedValue(
  state: LineState,
  accepted: string,
): LineState {
  if (accepted === state.text) return clampCaret(state);
  const proposed = toCodePoints(state.text);
  const current = toCodePoints(accepted);
  const caret0 = Math.min(state.cursor, proposed.length);
  let p = 0;
  let c = 0;
  let dropped = 0;
  while (p < proposed.length && c < current.length) {
    if (proposed[p] === current[c]) {
      p++;
      c++;
    } else if (p < caret0) {
      p++;
      dropped++;
    } else {
      break;
    }
  }
  let cursor = caret0 - dropped;
  if (c < current.length) {
    let shared = 0;
    while (
      shared < proposed.length &&
      shared < current.length &&
      proposed[shared] === current[shared]
    ) {
      shared++;
    }
    cursor = Math.min(state.cursor, shared);
  }
  return {
    text: accepted,
    cursor: Math.max(0, Math.min(cursor, current.length)),
  };
}

/** `[start, end)` code-point bounds of the line the caret sits on. （キャレットのある行の `[start, end)` コードポイント範囲） */
function lineBounds(
  text: string,
  cursor: number,
): { start: number; end: number; line: string } {
  const codePoints = toCodePoints(text);
  let start = cursor;
  while (start > 0 && codePoints[start - 1] !== '\n') start--;
  let end = cursor;
  while (end < codePoints.length && codePoints[end] !== '\n') end++;
  return { start, end, line: codePoints.slice(start, end).join('') };
}

/** The three pieces a caret splits the value into, for cursor rendering. （カーソル描画用に、キャレットで値を分割した 3 つの部分） */
// 【補足】before = キャレットより前、at = キャレット位置の 1 文字（反転表示などで描かれるセル）、after = 残り。
export function caretSpans(state: LineState): {
  before: string;
  at: string;
  after: string;
} {
  const clamped = clampCaret(state);
  // Only the line under the caret: these spans feed rows that hold one line,
  // and a bracketed paste can carry a newline into a value no keystroke can.
  // キャレットのある行だけを対象にする: これらの span は 1 行しか持たない行に渡されるが、
  // ブラケットペーストはキー入力では入れられない改行を値に持ち込みうるため。
  const { start, end } = lineBounds(clamped.text, clamped.cursor);
  return {
    before: cpSlice(clamped.text, start, clamped.cursor),
    at: cpSlice(
      clamped.text,
      clamped.cursor,
      Math.min(clamped.cursor + 1, end),
    ),
    after: cpSlice(clamped.text, clamped.cursor + 1, end),
  };
}

// 【補足】表示幅 width（端末の列数）に収まるよう、キャレット周辺を切り出す。キャレットのセルは必ず表示し、
// 右側（after）には残り幅の半分まで割り当て、左側（before）は先頭から削って収める。全角文字の幅は
// getCachedStringWidth で計算する（コードポイント数と表示幅は一致しない）。
// 利用元: ExtensionSourcesTab.tsx、ExtensionAcquisition.tsx、dialogs-permissions.tsx など列幅の限られた欄。
export function windowLineAtCaret(
  state: LineState,
  width: number,
): { before: string; at: string; after: string } {
  if (width < 1) return { before: '', at: '', after: '' };
  const spans = caretSpans(state);
  const at = spans.at || ' ';
  const atWidth = getCachedStringWidth(at);
  if (atWidth > width) return { before: '', at: ' ', after: '' };
  const afterWidth = Math.min(
    getCachedStringWidth(spans.after),
    Math.floor((width - atWidth) / 2),
  );
  let before = spans.before;
  while (before && getCachedStringWidth(before) + atWidth + afterWidth > width)
    before = cpSlice(before, 1);
  return {
    before,
    at,
    after: truncateToWidth(
      spans.after,
      Math.max(0, width - getCachedStringWidth(before + at)),
    ),
  };
}

// 【補足】キャレット位置に文字列を挿入する。CRLF/CR を LF に正規化し、制御文字などの危険な文字を
// stripUnsafeCharacters で除去してから挿入する（貼り付けた端末エスケープシーケンスの混入対策）。
export function insertAtCaret(state: LineState, inserted: string): LineState {
  const { text, cursor } = clampCaret(state);
  const clean = stripUnsafeCharacters(
    inserted.replace(/\r\n/g, '\n').replace(/\r/g, '\n'),
  );
  const width = cpLen(clean);
  if (width === 0) return state;
  return {
    text: cpSlice(text, 0, cursor) + clean + cpSlice(text, cursor),
    cursor: cursor + width,
  };
}

export function backspaceAtCaret(state: LineState): LineState {
  const { text, cursor } = clampCaret(state);
  if (cursor === 0) return state;
  return {
    text: cpSlice(text, 0, cursor - 1) + cpSlice(text, cursor),
    cursor: cursor - 1,
  };
}

export function deleteAtCaret(state: LineState): LineState {
  const { text, cursor } = clampCaret(state);
  if (cursor >= cpLen(text)) return state;
  return {
    text: cpSlice(text, 0, cursor) + cpSlice(text, cursor + 1),
    cursor,
  };
}

export function moveCaretLeft(state: LineState): LineState {
  const { cursor } = clampCaret(state);
  return cursor === 0 ? state : { ...state, cursor: cursor - 1 };
}

export function moveCaretRight(state: LineState): LineState {
  const clamped = clampCaret(state);
  return clamped.cursor >= cpLen(clamped.text)
    ? clamped
    : { ...clamped, cursor: clamped.cursor + 1 };
}

/** To the first code point of the caret's line. （キャレットのある行の先頭コードポイントへ移動） */
export function moveCaretHome(state: LineState): LineState {
  const clamped = clampCaret(state);
  return {
    text: clamped.text,
    cursor: lineBounds(clamped.text, clamped.cursor).start,
  };
}

/**
 * Past the last code point of the caret's line. ink's bare End key falls
 * through to its reducer, whose `end` move is to the end of the line.
 *
 * 日本語
 * キャレットのある行の最後のコードポイントの後ろへ移動する。ink では修飾なしの End キーはリデューサーまで
 * 素通りし、そこでの `end` 移動は行末への移動である。
 */
export function moveCaretLineEnd(state: LineState): LineState {
  const clamped = clampCaret(state);
  return {
    text: clamped.text,
    cursor: lineBounds(clamped.text, clamped.cursor).end,
  };
}

/**
 * Past the last code point of the value. ink reaches this only through its
 * ctrl+E binding: `TextInput` dispatches the line-end move and then jumps to
 * `cpLen(text)`, so the two differ once a paste leaves the caret on an earlier
 * line. The bare End key stops at the line end instead — see
 * {@link moveCaretLineEnd}.
 *
 * 日本語
 * 値全体の最後のコードポイントの後ろへ移動する。ink では ctrl+E のバインド経由でのみここに到達する:
 * `TextInput` は行末移動をディスパッチした後で `cpLen(text)` へジャンプするので、貼り付けによって
 * キャレットが前の行に残っている場合に両者は異なる。修飾なしの End キーは代わりに行末で止まる —
 * {@link moveCaretLineEnd} を参照。
 */
export function moveCaretEnd(state: LineState): LineState {
  const clamped = clampCaret(state);
  const end = cpLen(clamped.text);
  return clamped.cursor === end ? clamped : { text: clamped.text, cursor: end };
}

export function deleteWordLeftAtCaret(state: LineState): LineState {
  const { text, cursor } = clampCaret(state);
  const { start, line } = lineBounds(text, cursor);
  const col = cursor - start;
  // Column 0 of the first line deletes nothing; on a later line the caret sits
  // after that line's break, so deleting it joins the lines — ink's own
  // delete-word-left fallback.
  // 最初の行の列 0 では何も消さない。後続の行ではキャレットはその行の改行の直後にあるので、
  // 改行を消すと行が結合される — ink 自身の「左の単語を削除」のフォールバック動作。
  if (col === 0) return cursor === 0 ? state : backspaceAtCaret(state);
  const boundary = findPrevWordStart(getWordBoundaries(line), col);
  const fallback = findPrevWordStartInLine(line, col);
  // 【補足】単語境界が見つかればそれを、無ければ行内の簡易判定、それも無ければ行頭（0）まで削除する。
  const target = start + (boundary ?? fallback ?? 0);
  return {
    text: cpSlice(text, 0, target) + cpSlice(text, cursor),
    cursor: target,
  };
}

/**
 * ink's `TextBuffer#handleInput` order, restricted to the keys a one-line
 * dialog field can receive. `null` means the field leaves the key to the
 * dialog: Enter, the option-list navigation keys, and every modifier combo
 * this port does not bind.
 *
 * 日本語
 * ink の `TextBuffer#handleInput` の処理順を、1 行のダイアログ欄が受け取りうるキーに限定して再現する。
 * `null` は欄がそのキーをダイアログに委ねることを意味する: Enter、選択肢リストのナビゲーションキー、
 * およびこの移植で割り当てていないすべての修飾キーの組み合わせ。
 */
// 【補足】Emacs 風のキーバインド（ctrl+A/E/B/F/K/U/W, meta+B/F/D）もここで処理する。
// `Pick<Key, 'name' | ...>` は Key 型から指定プロパティだけを抜き出したユーティリティ型。
// 呼び出し元: 下の useLineEdit().handleKey。
export function applyLineKey(
  state: LineState,
  key: Pick<Key, 'name' | 'ctrl' | 'meta' | 'sequence'>,
): LineState | null {
  const { name, ctrl, meta, sequence } = key;
  const modified = ctrl || meta;
  const next = clampCaret(state);

  const wordMove =
    (modified && name === 'left') || (meta && !ctrl && name === 'b')
      ? 'wordLeft'
      : (modified && name === 'right') || (meta && !ctrl && name === 'f')
        ? 'wordRight'
        : null;
  const deleteWordRight =
    (meta && !ctrl && name === 'd') || (modified && name === 'delete');
  // 【補足】単語単位の移動・右削除は ink の text-buffer.ts の関数（複数行の lines/row/col 形式）を再利用するため、
  // いったん行配列と (行, 列) に変換し、結果を 1 本の文字列とオフセットに戻している。
  if (wordMove || deleteWordRight) {
    const lines = next.text.split('\n');
    const [cursorRow, cursorCol] = offsetToLogicalPos(next.text, next.cursor);
    const geometry = { lines, cursorRow, cursorCol, preferredCol: null };
    const target = wordMove
      ? getWordMovePosition(lines, cursorRow, cursorCol, wordMove)
      : null;
    const edited = target
      ? { ...geometry, cursorRow: target.row, cursorCol: target.col }
      : applyWordDeletion(geometry, 'delete_word_right', (current) => current);
    return {
      text: edited.lines.join('\n'),
      cursor:
        edited.lines
          .slice(0, edited.cursorRow)
          .reduce((offset, line) => offset + cpLen(line) + 1, 0) +
        edited.cursorCol,
    };
  }

  if (name === 'left' && !modified) return moveCaretLeft(next);
  if (ctrl && name === 'b') return moveCaretLeft(next);
  if (name === 'right' && !modified) return moveCaretRight(next);
  if (ctrl && name === 'f') return moveCaretRight(next);
  if (name === 'home' || (ctrl && name === 'a')) return moveCaretHome(next);
  if (name === 'end') return moveCaretLineEnd(next);
  if (ctrl && name === 'e') return moveCaretEnd(next);
  // 【補足】ctrl+K: キャレットから行末まで削除（行末にいれば改行を削除して次行と結合）。
  if (ctrl && name === 'k') {
    const { end } = lineBounds(next.text, next.cursor);
    return next.cursor === end
      ? deleteAtCaret(next)
      : {
          text: cpSlice(next.text, 0, next.cursor) + cpSlice(next.text, end),
          cursor: next.cursor,
        };
  }
  // 【補足】ctrl+U: 行頭からキャレットまで削除（行頭にいれば直前の改行を削除）。
  if (ctrl && name === 'u') {
    const { start } = lineBounds(next.text, next.cursor);
    return next.cursor === start
      ? backspaceAtCaret(next)
      : {
          text: cpSlice(next.text, 0, start) + cpSlice(next.text, next.cursor),
          cursor: start,
        };
  }
  if (ctrl && name === 'w') return deleteWordLeftAtCaret(next);
  if (
    isDeleteWordBackwardSequence(sequence) ||
    (modified && (name === 'backspace' || sequence === '\x7f'))
  ) {
    return deleteWordLeftAtCaret(next);
  }
  if (name === 'backspace' || sequence === '\x7f' || (ctrl && name === 'h')) {
    return backspaceAtCaret(next);
  }
  if (name === 'delete' && !modified) return deleteAtCaret(next);
  return null;
}

/**
 * Caret for a dialog field that keeps its value in the dialog's own state.
 *
 * The mirror exists for the same reason ink's buffer does: a key-event batch
 * sees the render that registered the handler, whose `value` prop is already
 * stale by the second keystroke. Writing it synchronously lets each event edit
 * what the previous one produced, and re-syncing it during render keeps a value
 * replaced from elsewhere (a preset, a go-back) from stranding the caret, or one
 * the owner refused a character of, from leaving that character's trace behind.
 *
 * 日本語
 * 値をダイアログ自身の state に保持するダイアログ欄のためのキャレット管理フック。
 *
 * ミラー（mirror）は ink のバッファと同じ理由で存在する: キーイベントのバッチは、ハンドラーを登録した
 * レンダーの時点を見ており、その `value` プロップは 2 回目のキー入力の時点で既に古くなっている。
 * ミラーに同期的に書き込むことで、各イベントが直前のイベントの結果を編集できる。また、レンダー中に
 * 再同期することで、他所から置き換えられた値（プリセットや「戻る」操作）でキャレットが取り残されたり、
 * 所有者が 1 文字拒否した値でその文字の痕跡が残ったりするのを防ぐ。
 */
// 【補足】React の「クロージャが古い state を見る（stale closure）」問題への対策が中心。
// useRef はレンダーをまたいで保持される可変の箱（{ current }）で、更新しても再レンダーは起きない。
// そのため、キャレットのみの移動では useState の repaint で明示的に再描画を要求している。
// また ctrl+Z / ctrl+Shift+Z による undo/redo（最大 100 件）もここで管理する。
// 戻り値の text / caret / settled は getter で、アクセスのたびに最新の ref 値を読む。
export function useLineEdit(
  value: string,
  onChange: (next: string) => void,
  /**
   * Change it to treat the field as freshly mounted: the caret starts past the
   * value, which is where ink's TextInput puts it on mount.
   *
   * 日本語
   * これを変えると欄を新しくマウントされたものとして扱う: キャレットは値の末尾から始まり、
   * これは ink の TextInput がマウント時に置く位置と同じ。
   */
  mountKey?: unknown,
): {
  /**
   * The field's value as the keystroke being handled sees it. Read per access,
   * because the handler a burst runs in belongs to a render that predates it.
   *
   * 日本語
   * 処理中のキー入力から見た欄の値。アクセスのたびに読み直す。連続入力（burst）を処理するハンドラーは
   * それより前のレンダーに属しているため。
   */
  readonly text: string;
  /** Caret offset to render. Read per access, as {@link text} is. （描画するキャレットのオフセット。{@link text} と同じくアクセスごとに読む） */
  readonly caret: number;
  /**
   * ink's TextInput key handling. `false` means the field leaves the key to the
   * dialog — Enter, list navigation, and every combo this port doesn't bind.
   *
   * 日本語
   * ink の TextInput のキー処理。`false` は欄がそのキーをダイアログに委ねることを意味する —
   * Enter、リストのナビゲーション、この移植で割り当てていないすべての組み合わせ。
   */
  handleKey: (
    key: Pick<Key, 'name' | 'ctrl' | 'meta' | 'shift' | 'sequence'>,
  ) => boolean;
  /** Clears a TextInput-owned field as one edit. （TextInput が所有する欄を 1 回の編集としてクリアする） */
  clear: () => void;
  /** Inserts at the caret: a paste, or a printable key. （キャレット位置に挿入する: 貼り付け、または印字可能なキー） */
  insert: (text: string) => void;
  /**
   * The field submitted and its owner moved on. Keys and pastes handled from here
   * would land in the row this read already left, because one stdin read keeps
   * dispatching to the handler of the render that armed it — and the render the
   * submit itself schedules can leave the row mounted and focused.
   *
   * 日本語
   * 欄が送信され、所有者は次へ進んだ。ここから処理されるキーや貼り付けは、この読み取りが既に離れた行に
   * 入ってしまう。1 回の stdin 読み取りは、それを準備したレンダーのハンドラーへディスパッチし続けるうえ、
   * 送信自体がスケジュールするレンダーでもその行がマウント・フォーカスされたまま残りうるからである。
   */
  settle: () => void;
  /**
   * Whether {@link settle} was called on this field. Holds across renders until
   * `mountKey` re-seeds it, so a submit's own re-render does not disarm the latch.
   *
   * 日本語
   * この欄で {@link settle} が呼ばれたかどうか。`mountKey` で再初期化されるまでレンダーをまたいで保持されるので、
   * 送信自体の再レンダーでラッチ（latch）が解除されることはない。
   */
  readonly settled: boolean;
} {
  const [, repaint] = useState(0);
  // A ref, not a per-render binding: the render a successful submit schedules
  // would otherwise clear the latch, and in the question dialog that render
  // leaves the submitted row mounted and focused for the whole 150 ms pause, so
  // the next stdin read would keep editing an answer already recorded. Clearing
  // it where the mirror is re-seeded re-arms the field exactly when its owner
  // moves on to another row. A field whose submit was rejected stays editable,
  // because only `settle` arms this and every consumer calls it after success.
  //
  // 日本語
  // レンダーごとの変数ではなく ref にしている: そうしないと、送信成功がスケジュールするレンダーがラッチを
  // 解除してしまう。質問ダイアログではそのレンダーが送信済みの行を 150ms の待機中ずっとマウント・フォーカス
  // したまま残すので、次の stdin 読み取りが既に記録済みの回答を編集し続けてしまう。ミラーを再初期化する箇所で
  // クリアすることで、所有者が別の行へ移ったちょうどそのときに欄を再び有効化できる。送信が拒否された欄は
  // 編集可能なままである。これを設定するのは `settle` だけで、すべての利用側は成功後にのみそれを呼ぶから。
  const settledRef = useRef(false);
  const mirror = useRef<LineState>(endOfLine(value));
  const undo = useRef<LineState[]>([]);
  const redo = useRef<LineState[]>([]);
  const accepted = useRef({
    state: mirror.current,
    undo: undo.current,
    redo: redo.current,
  });
  // 【補足】accepted は「最後のレンダーで所有者が受理した状態と undo/redo スタック」のスナップショット。
  // 所有者が値を拒否・変更した場合に、ミラーの履歴をここまで巻き戻すために使う。
  const mounted = useRef<unknown>(mountKey);
  // 【補足】レンダー中の同期処理:
  // 1. mountKey が変わったら（別の欄として再利用）ミラー・undo/redo・settle ラッチを初期化する。
  // 2. そうでなく value がミラーと異なれば（所有者が拒否／外部で置換）、undo/redo を受理時点に戻し、
  //    外部置換なら直前の受理状態を undo に積む。最後に caretForAcceptedValue でキャレットを合わせる。
  if (mounted.current !== mountKey) {
    mounted.current = mountKey;
    mirror.current = endOfLine(value);
    settledRef.current = false;
    undo.current = [];
    redo.current = [];
  } else {
    if (value !== mirror.current.text) {
      undo.current = accepted.current.undo;
      redo.current = accepted.current.redo;
      if (value !== accepted.current.state.text) {
        undo.current = [...undo.current, accepted.current.state].slice(-100);
        redo.current = [];
      }
    }
    mirror.current = caretForAcceptedValue(mirror.current, value);
  }
  accepted.current = {
    state: mirror.current,
    undo: undo.current,
    redo: redo.current,
  };
  const publish = (next: LineState) => {
    const changed = next.text !== mirror.current.text;
    mirror.current = next;
    // A caret-only move changes no text, so it needs its own repaint.
    // キャレットだけの移動はテキストを変えないので、独自に再描画を要求する必要がある。
    repaint((frame) => frame + 1);
    if (changed) onChange(next.text);
  };
  // 【補足】commit はテキストが変わる編集で undo スタックに現在状態を積んでから publish する。
  // undo/redo 自体は publish を直接呼ぶ（履歴を二重に積まないため）。
  const commit = (next: LineState) => {
    if (next.text !== mirror.current.text) {
      undo.current = [...undo.current, mirror.current].slice(-100);
      redo.current = [];
    }
    publish(next);
  };
  return {
    get text() {
      return mirror.current.text;
    },
    get caret() {
      return mirror.current.cursor;
    },
    handleKey: (key) => {
      if (settledRef.current) return false;
      if (key.ctrl && key.name === 'z') {
        const from = key.shift ? redo : undo;
        const to = key.shift ? undo : redo;
        const previous = from.current.at(-1);
        if (previous) {
          from.current = from.current.slice(0, -1);
          to.current = [...to.current, mirror.current].slice(-100);
          publish(previous);
        }
        return true;
      }
      const edited = applyLineKey(mirror.current, key);
      if (!edited) return false;
      commit(edited);
      return true;
    },
    clear: () => {
      if (settledRef.current || !mirror.current.text) return;
      commit(endOfLine(''));
    },
    insert: (text) => {
      // Enforced here rather than at each call site: a bracketed paste arrives as
      // its own event on the same still-registered handler, so a latch only the
      // keyboard branch checks would let a paste trailing the step-leaving Enter
      // edit a field the wizard has already left.
      // 各呼び出し箇所ではなくここで強制する: ブラケットペーストは、まだ登録されたままの同じハンドラーに
      // 独立したイベントとして届くので、キーボード側だけが確認するラッチでは、ステップを離れる Enter の
      // 直後に続く貼り付けが、ウィザードが既に離れた欄を編集できてしまう。
      if (settledRef.current) return;
      const edited = insertAtCaret(mirror.current, text);
      if (edited !== mirror.current) commit(edited);
    },
    settle: () => {
      settledRef.current = true;
    },
    get settled() {
      return settledRef.current;
    },
  };
}
