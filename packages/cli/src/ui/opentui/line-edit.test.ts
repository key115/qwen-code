/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: line-edit.ts の純粋関数群（キャレット移動・削除・挿入・キー割り当て）を検証する。
// line-edit.ts は OpenTUI 版ダイアログの 1 行入力欄（/auth の Base URL・API キー入力など）の編集ロジックで、
// ink 版 TextInput と同じ操作感にすることが目的。そのため多くのテストは、
// ink 版の本物のリデューサー（components/shared/text-buffer.ts の textBufferReducer）にも同じ操作を適用し、
// 1 手ごとにテキストとキャレット位置が一致することを確かめる（agreesWithInk）。
// キャレット位置は「コードポイント単位のオフセット」（絵文字 😀 も 1 と数える）。
// JS の string.length は UTF-16 単位なので絵文字は 2 になる点に注意（Java の String.length() と同じ）。
// モックは使わない。
import { describe, expect, it } from 'vitest';
import {
  textBufferReducer,
  type TextBufferAction,
  type TextBufferState,
} from '../components/shared/text-buffer.js';
import type { Key } from '../contexts/KeypressContext.js';
import { cpLen } from '../utils/textUtils.js';
import {
  applyLineKey,
  backspaceAtCaret,
  caretForAcceptedValue,
  caretSpans,
  clampCaret,
  deleteAtCaret,
  deleteWordLeftAtCaret,
  endOfLine,
  insertAtCaret,
  moveCaretEnd,
  moveCaretHome,
  moveCaretLeft,
  moveCaretLineEnd,
  moveCaretRight,
  type LineState,
} from './line-edit.js';

// 【補足】Pick<T, K> は T から指定フィールドだけを取り出した型。applyLineKey が見るキー情報のみ。
type LineKey = Pick<Key, 'name' | 'ctrl' | 'meta' | 'sequence'>;

const key = (
  name: string,
  modifiers: { ctrl?: boolean; meta?: boolean; sequence?: string } = {},
): LineKey => ({
  name,
  ctrl: modifiers.ctrl ?? false,
  meta: modifiers.meta ?? false,
  sequence: modifiers.sequence ?? '',
});

/**
 * ink's reducer state for a buffer holding `text` with the caret at code-point
 * `cursor`. The visual layout is the identity one `calculateLayout` produces
 * while every line fits the viewport, which is what these fixtures use.
 *
 * 日本語
 * `text` を保持し、キャレットがコードポイント位置 `cursor` にある ink リデューサーの状態を作る。
 * 表示レイアウト（visual layout）は、すべての行がビューポートに収まる場合に `calculateLayout` が作る
 * 恒等（1 論理行 = 1 表示行）のもので、ここでのテストデータはその前提を満たす。
 * 【補足】ループでは、キャレットが現在行の長さを超えている間、行長 + 改行 1 文字分を引いて次の行へ進み、
 * 1 次元のオフセットを ink の [行, 列] に変換している。
 */
function inkState(text: string, cursor: number): TextBufferState {
  const lines = text.length === 0 ? [''] : text.split('\n');
  let row = 0;
  let remaining = cursor;
  while (row < lines.length - 1 && remaining > cpLen(lines[row])) {
    remaining -= [...lines[row]].length + 1;
    row++;
  }
  return {
    lines,
    cursorRow: row,
    cursorCol: Math.min(remaining, [...lines[row]].length),
    preferredCol: null,
    undoStack: [],
    redoStack: [],
    clipboard: null,
    selectionAnchor: null,
    viewportWidth: 80,
    viewportHeight: 1,
    visualLayout: {
      visualLines: lines,
      logicalToVisualMap: lines.map(
        (_, i): Array<[number, number]> => [[i, 0]],
      ),
      visualToLogicalMap: lines.map((_, i): [number, number] => [i, 0]),
    },
  };
}

/** ink's `[row, col]` cursor flattened to a code-point offset in joined text. （ink の `[行, 列]` カーソルを、行を連結したテキスト上のコードポイントオフセットに平坦化する） */
function inkOffset(state: TextBufferState): number {
  let offset = 0;
  for (let i = 0; i < state.cursorRow; i++) {
    offset += [...(state.lines[i] ?? '')].length + 1;
  }
  return offset + state.cursorCol;
}

// 【補足】1 つの編集操作を「ink 版でのやり方」と「line-edit 版でのやり方」の組で表す。
// agreesWithInk() が両方に同じ操作列を適用して結果を比較するために使う。
interface Op {
  ink: (state: TextBufferState) => TextBufferState;
  line: (state: LineState) => LineState;
}

const step = (
  state: TextBufferState,
  action: TextBufferAction,
): TextBufferState => textBufferReducer(state, action);

// 【補足】以下は操作の定義（文字入力、Home、End、←、→、Backspace、Delete、単語削除）。
const typed = (text: string): Op => ({
  ink: (state) => step(state, { type: 'insert', payload: text }),
  line: (state) => insertAtCaret(state, text),
});
const moveHome: Op = {
  ink: (state) => step(state, { type: 'move', payload: { dir: 'home' } }),
  line: moveCaretHome,
};
// ink's END binding is this pair: TextInput dispatches the line-end move and
// then jumps to the end of the whole value.
// ink の END バインド（Ctrl+E）はこの 2 段の組み合わせ: TextInput は行末への移動を発行し、
// その後で値全体の末尾へジャンプする。
const moveEnd: Op = {
  ink: (state) =>
    step(step(state, { type: 'move', payload: { dir: 'end' } }), {
      type: 'move_to_offset',
      payload: { offset: cpLen(inkText(state)) },
    }),
  line: moveCaretEnd,
};
// ink's bare End key is not that binding: it falls through to the reducer's
// own line-end move, so it stops at the caret's line.
// ink の素の End キーはそのバインドではない: リデューサー自身の行末移動にそのまま渡るので、
// キャレットのある行の末尾で止まる。
const bareEnd: Op = {
  ink: (state) => step(state, { type: 'move', payload: { dir: 'end' } }),
  line: moveCaretLineEnd,
};
const stepLeft: Op = {
  ink: (state) => step(state, { type: 'move', payload: { dir: 'left' } }),
  line: moveCaretLeft,
};
const stepRight: Op = {
  ink: (state) => step(state, { type: 'move', payload: { dir: 'right' } }),
  line: moveCaretRight,
};
const eraseBack: Op = {
  ink: (state) => step(state, { type: 'backspace' }),
  line: backspaceAtCaret,
};
const eraseForward: Op = {
  ink: (state) => step(state, { type: 'delete' }),
  line: deleteAtCaret,
};
const eraseWord: Op = {
  ink: (state) => step(state, { type: 'delete_word_left' }),
  line: deleteWordLeftAtCaret,
};

/** Apply every op to both models and compare after each one, not just at the end. （すべての操作を両方のモデルに適用し、最後だけでなく 1 手ごとに比較する） */
// 【補足】比較オブジェクトに step 番号を含めているので、失敗時に「何手目でずれたか」が分かる。
function agreesWithInk(initial: string, ops: Op[]): void {
  let line = endOfLine(initial);
  let ink = inkState(initial, initial.length);
  for (const [i, op] of ops.entries()) {
    line = op.line(line);
    ink = op.ink(ink);
    expect({ step: i, text: inkText(ink), cursor: inkOffset(ink) }).toEqual({
      step: i,
      text: line.text,
      cursor: line.cursor,
    });
  }
}

const inkText = (state: TextBufferState): string => state.lines.join('\n');

describe('line-edit', () => {
  it("produces ink's textBufferReducer results, keystroke by keystroke", () => {
    // A URL typed into the /auth base-URL field, then corrected in place.
    // /auth の Base URL 欄に URL を入力し、その場で修正していく操作を再現する。
    agreesWithInk('', [
      typed('api.openai.com'),
      moveHome,
      typed('https://'),
      stepLeft,
      stepLeft,
      typed('x'),
      eraseBack,
      eraseWord,
      moveEnd,
      eraseBack,
      eraseForward,
    ]);
  });

  // 【補足】貼り付けに含まれる \r\n や \r は \n に正規化される。改行をまたいだ移動・削除でも
  // ink と同じ結果になることを確認する。
  it('agrees with ink across the line break a multi-line paste leaves behind', () => {
    agreesWithInk('', [
      typed('first\r\nsecond\rthird'),
      stepLeft,
      stepLeft,
      typed('!'),
      eraseBack,
      eraseWord,
      moveHome,
      typed('#'),
      moveEnd,
      eraseForward,
    ]);
    agreesWithInk('first\nsecond', [
      stepLeft,
      stepLeft,
      typed('fourth\n'),
      moveHome,
      eraseForward,
      eraseBack,
    ]);
  });

  it('agrees with ink when delete-word-left meets a line break at column 0', () => {
    // The caret sits after the break and before its own line's first
    // character, so that line holds no word to its left: the key joins the
    // lines instead, which is ink's own fallback. At the value's start there is
    // no break to join either, and the key deletes nothing.
    // キャレットが改行の直後、その行の最初の文字の前にあるとき、その行には左側に単語が無い。
    // そのためキーは行を連結する（ink 自身のフォールバック動作）。値の先頭では連結すべき改行も無いので、
    // 何も削除しない。
    agreesWithInk('one\ntwo', [stepLeft, stepLeft, stepLeft, eraseWord]);
    agreesWithInk('one\ntwo', [moveHome, eraseWord]);
    expect(deleteWordLeftAtCaret({ text: 'one\ntwo', cursor: 4 })).toEqual({
      text: 'onetwo',
      cursor: 3,
    });
    expect(deleteWordLeftAtCaret({ text: 'one\ntwo', cursor: 0 })).toEqual({
      text: 'one\ntwo',
      cursor: 0,
    });
  });

  // 【補足】Ctrl+E は値全体の末尾へ、Home と素の End は自分の行の先頭/末尾までしか動かない、
  // という ink の非対称な挙動を再現していることの確認。
  it('follows ink in jumping ctrl+E past a line break, Home and bare End only to their own', () => {
    expect(moveCaretEnd({ text: 'ab\ncd', cursor: 0 })).toEqual({
      text: 'ab\ncd',
      cursor: 5,
    });
    expect(moveCaretLineEnd({ text: 'ab\ncd', cursor: 0 })).toEqual({
      text: 'ab\ncd',
      cursor: 2,
    });
    expect(moveCaretHome({ text: 'ab\ncd', cursor: 5 })).toEqual({
      text: 'ab\ncd',
      cursor: 3,
    });
    agreesWithInk('ab\ncd', [
      stepLeft,
      stepLeft,
      moveEnd,
      moveHome,
      typed('z'),
      eraseBack,
      eraseBack,
    ]);
    // A paste that leaves the caret on an earlier line is where the two
    // readings of End part: the bare key takes the caret to its own line end,
    // and the next character lands there rather than at the value's.
    // 貼り付けでキャレットが前の行に残った場合が、End の 2 通りの解釈が分かれるところ:
    // 素のキーはキャレットを自分の行末へ移し、次の文字は値の末尾ではなくそこに入る。
    agreesWithInk('ab\ncd', [
      moveHome,
      stepLeft,
      stepLeft,
      bareEnd,
      typed('z'),
      eraseBack,
    ]);
    expect(
      applyLineKey({ text: 'ab\ncd', cursor: 0 }, key('end'))?.cursor,
    ).toEqual(
      inkOffset(
        step(inkState('ab\ncd', 0), { type: 'move', payload: { dir: 'end' } }),
      ),
    );
  });

  // 【補足】絵文字（😀）や CJK 文字（中）は端末上で 2 セル幅だが、キャレットはコードポイント単位で
  // 1 文字として動く。幅の違う文字が混在しても ink と一致することを確認する。
  it('agrees with ink over code points ink weighs as one cell or two', () => {
    agreesWithInk('sk-abc123', [
      stepLeft,
      stepLeft,
      typed('😀'),
      eraseWord,
      moveHome,
      typed('a😀b中c'),
      eraseWord,
      stepRight,
      eraseBack,
    ]);
  });

  // 【補足】先頭/末尾（壁 wall）で更に移動・削除しようとしても例外にならず、ink と同じく何も起きないこと。
  it('agrees with ink when the caret is already at a wall', () => {
    agreesWithInk('', [
      eraseBack,
      eraseForward,
      stepLeft,
      stepRight,
      eraseWord,
    ]);
    agreesWithInk('ab', [
      moveHome,
      stepLeft,
      eraseBack,
      moveEnd,
      stepRight,
      eraseForward,
      moveEnd,
      eraseWord,
      moveHome,
      eraseWord,
    ]);
  });

  // 【補足】ベル文字（\x07）などの制御文字は ink と同様に除去し、改行コードは \n に統一する。
  it("strips what ink strips and normalizes a paste's line endings", () => {
    expect(insertAtCaret(endOfLine('a'), 'b\x07c')).toEqual({
      text: 'abc',
      cursor: 3,
    });
    expect(insertAtCaret(endOfLine('a'), 'b\r\nc\rd')).toEqual({
      text: 'ab\nc\nd',
      cursor: 6,
    });
  });

  // 【補足】初期キャレットは値の末尾。外部で値が短くなってキャレットがはみ出した場合は末尾に収める（clamp）。
  // 既に範囲内なら同じオブジェクトを返す（toBe = 参照の同一性。無駄な再描画を避けるため）。
  it('starts with the caret past the value and clamps one an outside edit left behind', () => {
    expect(endOfLine('a😀b')).toEqual({ text: 'a😀b', cursor: 3 });
    expect(clampCaret({ text: 'ab', cursor: 9 })).toEqual({
      text: 'ab',
      cursor: 2,
    });
    const alreadyInside: LineState = { text: 'ab', cursor: 1 };
    expect(clampCaret(alreadyInside)).toBe(alreadyInside);
  });

  it('lets a value the owner refused leave no trace of its own', () => {
    // The owner's text is what the caret indexes, so a character the field's
    // setter strips back the caret to the last offset that text agrees with.
    // キャレットが指すのは所有者（ダイアログ側 state）のテキストなので、欄のセッターが除去した文字は、
    // キャレットをそのテキストと一致する最後のオフセットまで戻す。
    // 【補足】例: 数字のみ受け付ける欄で '129' の後に 'x' を入力 → 所有者は '12934' を採用 → キャレットは 3。
    expect(
      caretForAcceptedValue({ text: '129x34', cursor: 4 }, '12934'),
    ).toEqual({ text: '12934', cursor: 3 });
    // Repeated refusals cannot walk the caret right: each starts from a state
    // the accepted value already owns.
    // 拒否が繰り返されてもキャレットが右へずれていくことはない: 各回は受理済みの値に基づく状態から始まるため。
    expect(
      caretForAcceptedValue({ text: '12934', cursor: 3 }, '12934'),
    ).toEqual({ text: '12934', cursor: 3 });
    // An unrelated value replaces the text, so the caret restarts at its front.
    // 無関係な値に置き換わった場合はテキストごと入れ替わるので、キャレットは先頭から始め直す。
    expect(caretForAcceptedValue({ text: 'abcdef', cursor: 6 }, 'xy')).toEqual({
      text: 'xy',
      cursor: 0,
    });
    // Same text: the plain clamp of an externally shortened value applies.
    // テキストが同じ場合: 外部で短くなった値に対する通常のクランプが適用される。
    expect(caretForAcceptedValue({ text: 'ab', cursor: 9 }, 'ab')).toEqual({
      text: 'ab',
      cursor: 2,
    });
  });

  it('follows the accepted tail of a value the owner filtered in the middle', () => {
    // A paste into a field whose setter strips characters out of the middle is
    // not a refusal at the caret. Capping the caret at the shared prefix strands
    // it on the first code point the owner dropped, so the next digit lands
    // ahead of the tail the user pasted and the next Backspace eats a real one.
    // セッターが値の途中から文字を除去する欄への貼り付けは、キャレット位置での拒否ではない。
    // キャレットを共通接頭辞の長さで頭打ちにすると、所有者が落とした最初のコードポイントの位置に取り残され、
    // 次の数字はユーザーが貼り付けた末尾より前に入り、次の Backspace は本物の文字を消してしまう。
    // 【補足】そのため、末尾側の一致（共通接尾辞）を使ってキャレットを受理後の値の対応位置へ移す。
    // 例: '1,024'（キャレット末尾 5）→ 所有者が ',' を除去して '1024' → キャレット 4（末尾のまま）。
    expect(caretForAcceptedValue({ text: '1,024', cursor: 5 }, '1024')).toEqual(
      {
        text: '1024',
        cursor: 4,
      },
    );
    expect(
      caretForAcceptedValue(
        { text: 'context window: 32768', cursor: 21 },
        '32768',
      ),
    ).toEqual({ text: '32768', cursor: 5 });
    // A caret ahead of the dropped code point keeps its own offset: nothing was
    // removed before it, so there is nothing to charge it for.
    // 除去されたコードポイントより前にあるキャレットは自分のオフセットを保つ: その前では何も
    // 除去されていないので、ずらす理由が無い。
    expect(caretForAcceptedValue({ text: '1,024', cursor: 1 }, '1024')).toEqual(
      {
        text: '1024',
        cursor: 1,
      },
    );
  });

  // 【補足】caretSpans はカーソル描画用に「キャレット前 / キャレット位置の 1 文字 / キャレット後」に分割する。
  // at の文字を反転表示することでカーソルを描く。末尾では at は空文字（呼び出し側で空白セルを描く）。
  it('splits the value at the caret for cursor rendering', () => {
    expect(caretSpans({ text: 'abc', cursor: 1 })).toEqual({
      before: 'a',
      at: 'b',
      after: 'c',
    });
    expect(caretSpans({ text: 'abc', cursor: 3 })).toEqual({
      before: 'abc',
      at: '',
      after: '',
    });
    expect(caretSpans({ text: 'ab', cursor: 7 })).toEqual({
      before: 'ab',
      at: '',
      after: '',
    });
    // A bracketed paste is the only way a newline reaches these values, and the
    // rows they feed hold one line: the caret's line is what the spans cover.
    // 改行がこれらの値に入る経路はブラケットペーストだけで、表示先の行は 1 行しか持たない。
    // そのため分割対象はキャレットのある行だけになる。
    expect(caretSpans({ text: 'a\nbc', cursor: 3 })).toEqual({
      before: 'b',
      at: 'c',
      after: '',
    });
    expect(caretSpans({ text: 'a\nbc', cursor: 1 })).toEqual({
      before: 'a',
      at: '',
      after: '',
    });
  });

  // 【補足】applyLineKey: キー入力 1 つを編集操作に変換する。欄が扱わないキーは null を返し、
  // 呼び出し側（ダイアログ）に処理を委ねる（Enter で確定、↑↓でリスト移動など）。
  describe('applyLineKey', () => {
    const mid: LineState = { text: 'ab_cd', cursor: 2 };

    // 【補足】←/→ と、Emacs 風の Ctrl+B / Ctrl+F が同じ移動になること。
    it('moves the caret with the arrows and their ctrl bindings', () => {
      expect(applyLineKey(mid, key('left'))).toEqual({ ...mid, cursor: 1 });
      expect(applyLineKey(mid, key('b', { ctrl: true }))).toEqual({
        ...mid,
        cursor: 1,
      });
      expect(applyLineKey(mid, key('right'))).toEqual({ ...mid, cursor: 3 });
      expect(applyLineKey(mid, key('f', { ctrl: true }))).toEqual({
        ...mid,
        cursor: 3,
      });
    });

    it('jumps to the ends of the line by key name and by ctrl+A/ctrl+E', () => {
      expect(applyLineKey(mid, key('home'))).toEqual({ ...mid, cursor: 0 });
      expect(applyLineKey(mid, key('a', { ctrl: true }))).toEqual({
        ...mid,
        cursor: 0,
      });
      expect(applyLineKey(mid, key('end'))).toEqual({ ...mid, cursor: 5 });
      expect(applyLineKey(mid, key('e', { ctrl: true }))).toEqual({
        ...mid,
        cursor: 5,
      });
      // A value with no break in it cannot tell the two end keys apart — both
      // land at 5 above — so routing ctrl+E to the line-end move would leave
      // this case green. The pair below is where they part.
      // 改行を含まない値では 2 つの End 系キーの区別がつかない（上ではどちらも 5 に着地する）ので、
      // Ctrl+E を行末移動に割り当ててしまってもこのケースは通ってしまう。違いが出るのは下の組み合わせ。
      const broken: LineState = { text: 'ab\ncd', cursor: 0 };
      expect(applyLineKey(broken, key('end'))).toEqual({
        text: 'ab\ncd',
        cursor: 2,
      });
      expect(applyLineKey(broken, key('e', { ctrl: true }))).toEqual({
        text: 'ab\ncd',
        cursor: 5,
      });
    });

    // 【補足】削除はキャレット位置基準（末尾ではない）。Backspace は端末によって \x7f や Ctrl+H として届くので
    // それらも同じ扱いになることを確認する。
    it('erases relative to the caret, not the end of the value', () => {
      expect(applyLineKey(mid, key('backspace'))).toEqual({
        text: 'a_cd',
        cursor: 1,
      });
      expect(applyLineKey(mid, key('', { sequence: '\x7f' }))).toEqual({
        text: 'a_cd',
        cursor: 1,
      });
      expect(applyLineKey(mid, key('h', { ctrl: true }))).toEqual({
        text: 'a_cd',
        cursor: 1,
      });
      expect(applyLineKey(mid, key('delete'))).toEqual({
        text: 'abcd',
        cursor: 2,
      });
      expect(applyLineKey({ text: 'ab_cd', cursor: 1 }, key('delete'))).toEqual(
        { text: 'a_cd', cursor: 1 },
      );
    });

    // 【補足】単語削除の各種キー。古い端末は Ctrl+Backspace を \x1f（name は 'unknown'）として送るため、
    // sequence でも判定している。'https://openai' から 'openai' だけが消えることを確認。
    it('deletes a word from ctrl+W, a modified backspace, and the byte a legacy terminal sends for it', () => {
      for (const k of [
        key('w', { ctrl: true }),
        key('backspace', { ctrl: true }),
        key('backspace', { meta: true }),
        key('unknown', { sequence: '\x1f' }),
      ]) {
        expect(applyLineKey({ text: 'https://openai', cursor: 14 }, k)).toEqual(
          {
            text: 'https://',
            cursor: 8,
          },
        );
      }
    });

    // 【補足】it.each はテーブル駆動テスト（JUnit の @ParameterizedTest に相当）。
    // Ctrl+K（行末まで削除）と Ctrl+U（行頭まで削除）を、絵文字・改行・境界値を含む複数の状態で
    // ink のリデューサーと比較する。
    it.each([
      ['k', 'kill_line_right'],
      ['u', 'kill_line_left'],
    ] as const)(
      'matches Ink kill-line behavior for Ctrl+%s',
      (name, action) => {
        for (const state of [
          { text: 'abc', cursor: 1 },
          { text: 'a😀中b', cursor: 2 },
          { text: 'abc\ndefghi', cursor: 6 },
          { text: 'abc\ndef', cursor: 3 },
          { text: 'abc\ndef', cursor: 4 },
          { text: 'abc', cursor: 0 },
          { text: 'abc', cursor: 3 },
          { text: '', cursor: 0 },
        ]) {
          const expected = step(inkState(state.text, state.cursor), {
            type: action,
          });
          expect(applyLineKey(state, key(name, { ctrl: true }))).toEqual({
            text: inkText(expected),
            cursor: inkOffset(expected),
          });
        }
      },
    );

    // 【補足】単語単位の移動・削除キー（Ctrl/Meta+←→、Meta+B/F、Meta+D、Ctrl/Meta+Delete）を
    // 様々な状態で ink と比較する。%j はテスト名に引数を JSON で埋め込む指定。
    it.each([
      [
        key('left', { ctrl: true }),
        { type: 'move', payload: { dir: 'wordLeft' } },
      ],
      [
        key('left', { meta: true }),
        { type: 'move', payload: { dir: 'wordLeft' } },
      ],
      [
        key('b', { meta: true }),
        { type: 'move', payload: { dir: 'wordLeft' } },
      ],
      [
        key('right', { ctrl: true }),
        { type: 'move', payload: { dir: 'wordRight' } },
      ],
      [
        key('right', { meta: true }),
        { type: 'move', payload: { dir: 'wordRight' } },
      ],
      [
        key('f', { meta: true }),
        { type: 'move', payload: { dir: 'wordRight' } },
      ],
      [key('d', { meta: true }), { type: 'delete_word_right' }],
      [key('delete', { ctrl: true }), { type: 'delete_word_right' }],
      [key('delete', { meta: true }), { type: 'delete_word_right' }],
    ] as const)('matches Ink for word-edit key %j', (binding, action) => {
      for (const state of [
        { text: 'one two_three', cursor: 4 },
        { text: 'a😀中文 b', cursor: 2 },
        { text: '😀a\n中文 b', cursor: 3 },
        { text: 'abc\ndef', cursor: 3 },
        { text: 'abc\ndef', cursor: 4 },
        { text: 'abc', cursor: 0 },
        { text: 'abc', cursor: 3 },
        { text: '', cursor: 0 },
      ]) {
        const expected = step(inkState(state.text, state.cursor), action);
        expect(applyLineKey(state, binding)).toEqual({
          text: inkText(expected),
          cursor: inkOffset(expected),
        });
      }
    });

    // 【補足】Ctrl と Meta が同時に報告された場合、Meta+B/F（単語移動）ではなく
    // Ctrl+B/F（1 文字移動）が優先されること。
    it('keeps Ctrl+B/F precedence when both Ctrl and Meta are reported', () => {
      expect(applyLineKey(mid, key('b', { ctrl: true, meta: true }))).toEqual({
        ...mid,
        cursor: mid.cursor - 1,
      });
      expect(applyLineKey(mid, key('f', { ctrl: true, meta: true }))).toEqual({
        ...mid,
        cursor: mid.cursor + 1,
      });
    });

    // 【補足】Ctrl+D はアプリ全体の終了ハンドラーのもの。Meta が付いていても Meta+D（単語削除）として
    // 欄が奪わず、null を返してダイアログ／グローバル側に渡すこと。
    it('keeps Ctrl+D owned by the global exit handler with Meta too', () => {
      expect(
        applyLineKey(mid, key('d', { ctrl: true, meta: true })),
      ).toBeNull();
    });

    // 【補足】Enter・↑↓・Tab・Ctrl+D・Ctrl+Z は欄では処理しない（Ctrl+Z は useLineEdit 側の undo が扱う）。
    it('hands every other key back to the dialog', () => {
      for (const k of [
        key('return'),
        key('up'),
        key('down'),
        key('tab'),
        key('d', { ctrl: true }),
        key('z', { ctrl: true }),
      ]) {
        expect(applyLineKey(mid, k)).toBeNull();
      }
    });
  });
});
