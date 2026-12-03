// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: line-edit.ts の useLineEdit() フックが持つ undo/redo（Ctrl+Z / Ctrl+Shift+Z）
// 履歴の挙動を検証する。useLineEdit は OpenTUI 版ダイアログの 1 行入力欄（dialogs-auth.tsx,
// dialogs-confirm.tsx, dialogs-permissions.tsx, ExtensionSourcesTab.tsx など）で使われる。
// 検証方針:
//   - 可能な箇所は ink 版の本物のリデューサー（components/shared/text-buffer.ts の textBufferReducer）にも
//     同じ操作を適用し、テキストとキャレット位置が一致すること（ink との互換性 parity）を確認する。
//   - 「所有者（owner）」= 値を state として持つダイアログ側が、入力を拒否・加工した場合でも
//     履歴が壊れないことを確認する（useDigitField で数字以外を捨てる所有者を再現）。
//   - settle()（送信後のラッチ）と mountKey（欄の再利用時の初期化）の挙動を確認する。
// 先頭の `@vitest-environment jsdom` は React フックを動かすために DOM 環境で実行する指定。
import { act, renderHook } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import {
  textBufferReducer,
  type TextBufferState,
} from '../components/shared/text-buffer.js';
import { cpLen } from '../utils/textUtils.js';
import { useLineEdit } from './line-edit.js';

// 【補足】Ctrl+Z（undo）のキー入力を作る。shift=true なら Ctrl+Shift+Z（redo）。
function historyKey(shift = false) {
  return { name: 'z', ctrl: true, meta: false, shift, sequence: '' };
}

// 【補足】入力をそのまま受け入れる所有者を再現するテスト用フック。
// useState で値を持ち、useLineEdit に value と setValue を渡す（実際のダイアログと同じ構成）。
function usePlainField(initial: string, mountKey: number) {
  const [value, setValue] = useState(initial);
  const line = useLineEdit(value, setValue, mountKey);
  return { value, setValue, line };
}

// 【補足】数字以外を取り除いてから保存する所有者を再現するテスト用フック。
// useLineEdit が提案した値を所有者が拒否・加工するケース（例: 'x' の挿入は無視される）を作るため。
function useDigitField() {
  const [value, setValue] = useState('');
  const line = useLineEdit(value, (next) =>
    setValue(next.replace(/[^0-9]/g, '')),
  );
  return { value, line };
}

// 【補足】ink 版テキストバッファの空の初期状態（比較対象として textBufferReducer に渡す）。
function inkState(): TextBufferState {
  return {
    lines: [''],
    cursorRow: 0,
    cursorCol: 0,
    preferredCol: null,
    undoStack: [],
    redoStack: [],
    clipboard: null,
    selectionAnchor: null,
    viewportWidth: 80,
    viewportHeight: 1,
    visualLayout: {
      visualLines: [''],
      logicalToVisualMap: [[[0, 0]]],
      visualToLogicalMap: [[0, 0]],
    },
  };
}

// 【補足】ink の状態（行配列 + 行/列カーソル）を、useLineEdit と比較できる
// 「全文テキスト + 先頭からのコードポイント単位キャレット位置」に変換する。
// 改行 1 文字分として各行に +1 し、cpLen で絵文字などのサロゲートペアも 1 文字と数える。
function inkView(state: TextBufferState) {
  return {
    text: state.lines.join('\n'),
    caret:
      state.lines
        .slice(0, state.cursorRow)
        .reduce((n, line) => n + cpLen(line) + 1, 0) + state.cursorCol,
  };
}

// 【補足】ダイアログ入力欄の undo/redo と、値の所有者（ダイアログ側 state）との関係を検証するグループ。
describe('dialog field undo/redo ownership', () => {
  // 【補足】1 回の act() 内（＝1 回の stdin 読み取りで複数キーが届く状況）で挿入・undo・redo を行い、
  // 各時点で ink のリデューサーと同じテキスト/キャレットになることを確認する。
  // 再レンダーを待たずに連続処理しても正しいこと（ミラーによる同期更新）の確認でもある。
  it('matches the real Ink reducer for accepted edits and history in one read', () => {
    const { result } = renderHook(() => usePlainField('', 0));
    const field = result.current.line;
    let ink = inkState();
    act(() => {
      field.insert('a');
      ink = textBufferReducer(ink, { type: 'insert', payload: 'a' });
      field.insert('😀');
      ink = textBufferReducer(ink, { type: 'insert', payload: '😀' });
      expect(field.handleKey(historyKey())).toBe(true);
      ink = textBufferReducer(ink, { type: 'undo' });
      expect({ text: field.text, caret: field.caret }).toEqual(inkView(ink));
      expect(field.handleKey(historyKey(true))).toBe(true);
      ink = textBufferReducer(ink, { type: 'redo' });
      expect({ text: field.text, caret: field.caret }).toEqual(inkView(ink));
    });
    expect(result.current.value).toBe('a😀');
  });

  // 【補足】手順: 'a😀b'（末尾キャレット）→ ← で b の前へ → '中' を挿入 → undo。
  // undo でキャレットは挿入前の位置（2: コードポイント単位、絵文字も 1 と数える）に戻ること、
  // その後のキャレット移動だけではテキストが変わらないので redo 履歴が消えないことを確認する。
  it('restores code-point carets and preserves redo after a caret-only move', () => {
    const { result } = renderHook(() => usePlainField('a😀b', 0));
    act(() => {
      result.current.line.handleKey({
        name: 'left',
        ctrl: false,
        meta: false,
        shift: false,
        sequence: '',
      });
    });
    act(() => result.current.line.insert('中'));
    act(() => {
      result.current.line.handleKey(historyKey());
    });
    expect({
      text: result.current.line.text,
      caret: result.current.line.caret,
    }).toEqual({ text: 'a😀b', caret: 2 });
    act(() => {
      result.current.line.handleKey({
        name: 'left',
        ctrl: false,
        meta: false,
        shift: false,
        sequence: '',
      });
    });
    act(() => {
      result.current.line.handleKey(historyKey(true));
    });
    expect({
      text: result.current.line.text,
      caret: result.current.line.caret,
    }).toEqual({ text: 'a😀中b', caret: 3 });
    act(() => {
      result.current.line.handleKey(historyKey());
    });
    expect(result.current.line.caret).toBe(1);
  });

  // 【補足】改行を含む貼り付けは 1 回の undo でまとめて取り消せること、
  // undo 後に新しい文字を入力すると redo 履歴が破棄されること（一般的なエディタと同じ）を確認する。
  it('records a multiline paste as one edit and invalidates redo on new text', () => {
    const { result } = renderHook(() => usePlainField('seed', 0));
    act(() => result.current.line.insert('one\ntwo😀'));
    act(() => {
      result.current.line.handleKey(historyKey());
    });
    expect(result.current.value).toBe('seed');
    act(() => {
      result.current.line.handleKey(historyKey(true));
    });
    expect(result.current.value).toBe('seedone\ntwo😀');
    act(() => {
      result.current.line.handleKey(historyKey());
    });
    act(() => result.current.line.insert('!'));
    act(() => {
      result.current.line.handleKey(historyKey(true));
    });
    expect(result.current.value).toBe('seed!');
  });

  // 【補足】所有者が 'x' を拒否しても、それ以前に受理された '1','2','3' の履歴は残ること。
  // 拒否された編集が履歴に紛れ込むと undo の結果がずれてしまう。
  it('preserves prior accepted history when the owner rejects a new character', () => {
    const { result } = renderHook(() => useDigitField());
    for (const digit of '123') act(() => result.current.line.insert(digit));
    act(() => result.current.line.insert('x'));
    expect(result.current.value).toBe('123');
    act(() => {
      result.current.line.handleKey(historyKey());
    });
    expect(result.current.value).toBe('12');
    act(() => {
      result.current.line.handleKey(historyKey());
    });
    expect(result.current.value).toBe('1');
    act(() => {
      result.current.line.handleKey(historyKey(true));
    });
    expect(result.current.value).toBe('12');
  });

  // 【補足】undo 後に拒否される入力があっても、実際には値が変わっていないので redo は使えるままであること。
  it('does not discard redo when the owner rejects a proposal after Undo', () => {
    const { result } = renderHook(() => useDigitField());
    for (const digit of '123') act(() => result.current.line.insert(digit));
    act(() => {
      result.current.line.handleKey(historyKey());
    });
    expect(result.current.value).toBe('12');
    act(() => result.current.line.insert('x'));
    act(() => {
      result.current.line.handleKey(historyKey(true));
    });
    expect(result.current.value).toBe('123');
  });

  // 【補足】',4' の挿入は所有者により '1234' に加工されて受理される。この加工後の値が 1 件の編集として
  // 記録され（undo で '123' に戻る）、さらに古い履歴も保たれることを確認する。
  it('records a detectable filtered value once while keeping older accepted edits', () => {
    const { result } = renderHook(() => useDigitField());
    for (const digit of '123') act(() => result.current.line.insert(digit));
    act(() => result.current.line.insert(',4'));
    expect(result.current.value).toBe('1234');
    act(() => {
      result.current.line.handleKey(historyKey());
    });
    expect(result.current.value).toBe('123');
    act(() => {
      result.current.line.handleKey(historyKey());
    });
    expect(result.current.value).toBe('12');
  });

  // 【補足】空文字の挿入のようにテキストが変わらない操作では、履歴にも redo にも影響しないこと。
  it('keeps history and redo for no-op inserts', () => {
    const { result } = renderHook(() => usePlainField('', 0));
    act(() => result.current.line.insert('a'));
    act(() => result.current.line.insert('b'));
    act(() => {
      result.current.line.handleKey(historyKey());
    });
    expect(result.current.value).toBe('a');
    act(() => result.current.line.insert(''));
    act(() => {
      result.current.line.handleKey(historyKey(true));
    });
    expect(result.current.value).toBe('ab');
  });

  // 【補足】入力欄の外から値が置き換えられた場合（プリセット選択など、setValue を直接呼ぶ）、
  // それを 1 件の編集として扱い、undo で置換前の 'ab' に戻れることを確認する。
  it('treats a mounted external replacement as one accepted edit', () => {
    const { result } = renderHook(() => usePlainField('a', 0));
    act(() => result.current.line.insert('b'));
    act(() => result.current.setValue('external'));
    act(() => {
      result.current.line.handleKey(historyKey());
    });
    expect(result.current.value).toBe('ab');
    act(() => {
      result.current.line.handleKey(historyKey());
    });
    expect(result.current.value).toBe('a');
  });

  // 【補足】settle() 後（送信済み）はキー・挿入を受け付けない（handleKey は false を返しダイアログに委ねる）。
  // mountKey が変わると別の欄として扱われ、ラッチも履歴もリセットされる。
  // 手順: 'ab' で settle → キーと挿入が無視される → mountKey 変更 → 履歴が空なので undo しても 'ab' のまま
  // → 'c' 挿入後の undo で 'ab' に戻る（新しい履歴が動いている）。
  it('starts fresh history on mountKey change and blocks trailing settled keys', () => {
    const { result, rerender } = renderHook(
      ({ id }) => usePlainField('a', id),
      {
        initialProps: { id: 0 },
      },
    );
    act(() => result.current.line.insert('b'));
    act(() => {
      const field = result.current.line;
      field.settle();
      expect(field.handleKey(historyKey())).toBe(false);
      field.insert('ignored');
    });
    expect(result.current.value).toBe('ab');
    rerender({ id: 1 });
    act(() => {
      result.current.line.handleKey(historyKey());
    });
    expect(result.current.value).toBe('ab');
    act(() => result.current.line.insert('c'));
    act(() => {
      result.current.line.handleKey(historyKey());
    });
    expect(result.current.value).toBe('ab');
  });

  // 【補足】履歴の上限が ink と同じ 100 件であること。105 回入力して 105 回 undo しても
  // 100 件しか戻れないので 'xxxxx'（5 文字）が残る。上限が無いと長時間の入力でメモリが増え続ける。
  it('has the same 100-entry cap as Ink', () => {
    const { result } = renderHook(() => usePlainField('', 0));
    let ink = inkState();
    act(() => {
      const field = result.current.line;
      for (let i = 0; i < 105; i++) {
        field.insert('x');
        ink = textBufferReducer(ink, { type: 'insert', payload: 'x' });
      }
      for (let i = 0; i < 105; i++) {
        field.handleKey(historyKey());
        ink = textBufferReducer(ink, { type: 'undo' });
      }
      expect({ text: field.text, caret: field.caret }).toEqual(inkView(ink));
    });
    expect(result.current.value).toBe('xxxxx');
  });
});

// 【補足】clear()（Ctrl+C 等で入力欄を空にする操作）が 1 件の編集として履歴に残ることを検証するグループ。
describe('TextInput-owned clear transactions', () => {
  // 【補足】絵文字と改行を含むテキストをクリアし、undo/redo した結果が ink の set_text と一致すること。
  it('matches Ink setText clear and its Unicode multiline undo/redo in one read', () => {
    const { result } = renderHook(() => usePlainField('', 0));
    const field = result.current.line;
    let ink = inkState();
    act(() => {
      field.insert('a😀\nb');
      ink = textBufferReducer(ink, { type: 'insert', payload: 'a😀\nb' });
      field.clear();
      ink = textBufferReducer(ink, { type: 'set_text', payload: '' });
      expect({ text: field.text, caret: field.caret }).toEqual(inkView(ink));
      field.handleKey(historyKey());
      ink = textBufferReducer(ink, { type: 'undo' });
      expect({ text: field.text, caret: field.caret }).toEqual(inkView(ink));
      field.handleKey(historyKey(true));
      ink = textBufferReducer(ink, { type: 'redo' });
      expect({ text: field.text, caret: field.caret }).toEqual(inkView(ink));
    });
    expect(result.current.value).toBe('');
  });

  // 【補足】既に空の欄で clear() しても何も起きない（履歴を積まず redo も消さない）ことを確認する。
  // 手順: 'kept' 入力 → undo で空に（redo に 'kept'）→ 空のまま clear → redo で 'kept' に戻せる。
  it('does not spend history or discard redo when clearing an already empty field', () => {
    const { result } = renderHook(() => usePlainField('', 0));
    const field = result.current.line;
    act(() => {
      field.insert('kept');
      field.handleKey(historyKey());
      field.clear();
      field.handleKey(historyKey(true));
    });
    expect(result.current.value).toBe('kept');
  });

  // 【補足】settle 済みの欄は clear もできないが、mountKey が実際に変われば再びクリアできること。
  it('cannot clear a settled field but re-arms after an actual mount change', () => {
    const { result, rerender } = renderHook(
      ({ mountKey }) => usePlainField('kept', mountKey),
      { initialProps: { mountKey: 0 } },
    );
    act(() => {
      result.current.line.settle();
      result.current.line.clear();
    });
    expect(result.current.value).toBe('kept');
    rerender({ mountKey: 1 });
    act(() => result.current.line.clear());
    expect(result.current.value).toBe('');
  });
});
