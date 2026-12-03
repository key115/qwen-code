/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定画面などのリスト内で、1 項目の値をその場で編集する（インライン編集）ための
// 1 行テキスト入力バッファー。カーソル移動・削除・Emacs 風の行削除（KILL_*）・単語削除・文字挿入を
// reducer（editBufferReducer）で実装し、編集中はカーソルを 500ms ごとに点滅させる。
// 主な呼び出し元: packages/harness/cli/src/ui/components/shared/SettingsListPanel.tsx の useInlineEditBuffer({ onCommit })。
// cursorPos は UTF-16 単位ではなく「コードポイント単位」の位置。そのため cpLen / cpSlice を使って文字列を操作する。

import { useReducer, useCallback, useEffect, useState } from 'react';
import { cpSlice, cpLen, stripUnsafeCharacters } from '../utils/textUtils.js';
import { findPrevWordStartInLine } from '../components/shared/text-buffer.js';

// 【補足】editingKey は編集中の設定項目のキー（null なら編集していない）、buffer は編集中の文字列。
export interface EditBufferState {
  editingKey: string | null;
  buffer: string;
  cursorPos: number;
}

// 【補足】判別可能なユニオン型（discriminated union）。type フィールドの値で種類を区別し、
// switch (action.type) の各 case 内では TypeScript がその種類固有のフィールド（key, char など）を使えると推論する。
// Java の sealed interface + record を switch で分岐する書き方に近い。
export type EditBufferAction =
  | { type: 'START_EDIT'; key: string; initialValue: string }
  | { type: 'COMMIT_EDIT' }
  | { type: 'MOVE_LEFT' }
  | { type: 'MOVE_RIGHT' }
  | { type: 'HOME' }
  | { type: 'END' }
  | { type: 'DELETE_LEFT' }
  | { type: 'DELETE_RIGHT' }
  | { type: 'KILL_RIGHT' }
  | { type: 'KILL_LEFT' }
  | { type: 'DELETE_WORD_LEFT' }
  | { type: 'INSERT_CHAR'; char: string; isNumberType: boolean };

const initialState: EditBufferState = {
  editingKey: null,
  buffer: '',
  cursorPos: 0,
};

// 【補足】純粋関数の reducer。state を直接書き換えず、常に新しいオブジェクトを返す（React が変更を検知できるように）。
// 変化が無い場合は同じ state をそのまま返し、不要な再レンダーを避ける。
function editBufferReducer(
  state: EditBufferState,
  action: EditBufferAction,
): EditBufferState {
  switch (action.type) {
    case 'START_EDIT':
      return {
        editingKey: action.key,
        buffer: action.initialValue,
        cursorPos: cpLen(action.initialValue),
      };

    case 'COMMIT_EDIT':
      return initialState;

    case 'MOVE_LEFT':
      return {
        ...state,
        cursorPos: Math.max(0, state.cursorPos - 1),
      };

    case 'MOVE_RIGHT':
      return {
        ...state,
        cursorPos: Math.min(cpLen(state.buffer), state.cursorPos + 1),
      };

    case 'HOME':
      return { ...state, cursorPos: 0 };

    case 'END':
      return { ...state, cursorPos: cpLen(state.buffer) };

    case 'DELETE_LEFT': {
      if (state.cursorPos === 0) return state;
      const before = cpSlice(state.buffer, 0, state.cursorPos - 1);
      const after = cpSlice(state.buffer, state.cursorPos);
      return {
        ...state,
        buffer: before + after,
        cursorPos: state.cursorPos - 1,
      };
    }

    case 'DELETE_RIGHT': {
      if (state.cursorPos === cpLen(state.buffer)) return state;
      const before = cpSlice(state.buffer, 0, state.cursorPos);
      const after = cpSlice(state.buffer, state.cursorPos + 1);
      return {
        ...state,
        buffer: before + after,
      };
    }

    case 'KILL_RIGHT': {
      // Delete from cursor to end of line; cursor stays put.
      // カーソルから行末までを削除する。
      // カーソル位置は変えない。
      if (state.cursorPos >= cpLen(state.buffer)) return state;
      return {
        ...state,
        buffer: cpSlice(state.buffer, 0, state.cursorPos),
      };
    }

    case 'KILL_LEFT': {
      // Delete from start of line to cursor; cursor moves to 0.
      // 行頭からカーソルまでを削除し、カーソルを 0 に戻す。
      if (state.cursorPos === 0) return state;
      return {
        ...state,
        buffer: cpSlice(state.buffer, state.cursorPos),
        cursorPos: 0,
      };
    }

    case 'DELETE_WORD_LEFT': {
      // Delete the word left of the cursor using engine B's boundary rule so
      // the two engines agree (see text-buffer.ts findPrevWordStartInLine).
      // 両方のエンジンが同じ境界を使うよう、エンジン B の規則でカーソルの左の単語を削除する。
      // text-buffer.ts の findPrevWordStartInLine を参照。
      const start = findPrevWordStartInLine(state.buffer, state.cursorPos);
      if (start === null) return state;
      const before = cpSlice(state.buffer, 0, start);
      const after = cpSlice(state.buffer, state.cursorPos);
      return {
        ...state,
        buffer: before + after,
        cursorPos: start,
      };
    }

    case 'INSERT_CHAR': {
      let ch = action.char;

      if (action.isNumberType) {
        // Number fields: only accept digits, sign, and decimal point
        // 数値欄では数字、符号、小数点だけを受け付ける。
        const filtered = ch.replace(/[^0-9\-+.]/g, '');
        if (filtered.length === 0) return state;
        ch = filtered;
      } else {
        // String fields: strip unsafe characters, reject if empty
        // 文字列欄では不適切な文字を取り除き、空になったら受け付けない。
        ch = stripUnsafeCharacters(ch);
        if (ch.length === 0) return state;
        // Reject remaining control characters (code point < 32)
        // while preserving multi-character IME input (e.g. CJK)
        // コードポイントが 32 未満の制御文字が残っていれば拒否する。
        // 日中韓文字などの IME による複数文字の入力は保持する。
        // 【補足】Intl.Segmenter は文字列を「見た目上の 1 文字（書記素クラスタ）」単位に分割する標準 API。
        // 結合文字や絵文字を壊さずに 1 文字ずつ判定できる。
        const segmenter = new Intl.Segmenter();
        const cps = Array.from(segmenter.segment(ch), (s) => s.segment).filter(
          (c) => (c.codePointAt(0) ?? 0) >= 32,
        );
        if (cps.length === 0) return state;
        ch = cps.join('');
      }

      const insertedCpLen = cpLen(ch);
      const before = cpSlice(state.buffer, 0, state.cursorPos);
      const after = cpSlice(state.buffer, state.cursorPos);
      return {
        ...state,
        buffer: before + ch + after,
        cursorPos: state.cursorPos + insertedCpLen,
      };
    }

    default:
      return state;
  }
}

// 【補足】onCommit は確定時に呼ばれ、false を返すと確定を拒否して編集状態を維持する（入力値の検証失敗など）。
export interface UseEditBufferProps {
  onCommit: (key: string, value: string) => boolean | void;
}

export function useInlineEditBuffer({ onCommit }: UseEditBufferProps) {
  const [state, dispatch] = useReducer(editBufferReducer, initialState);
  const [cursorVisible, setCursorVisible] = useState(true);

  // 【補足】カーソル点滅。入力やカーソル移動のたびに依存配列が変わってタイマーが張り直され、
  // 操作直後はカーソルが必ず表示される（打鍵中に消えて見えなくなるのを防ぐ）。
  useEffect(() => {
    if (!state.editingKey) {
      setCursorVisible(true);
      return;
    }
    setCursorVisible(true);
    const interval = setInterval(() => {
      setCursorVisible((v) => !v);
    }, 500);
    return () => clearInterval(interval);
  }, [state.editingKey, state.buffer, state.cursorPos]);

  const startEditing = useCallback((key: string, initialValue: string) => {
    dispatch({ type: 'START_EDIT', key, initialValue });
  }, []);

  const commitEdit = useCallback(() => {
    if (state.editingKey) {
      const committed = onCommit(state.editingKey, state.buffer);
      if (committed === false) return false;
    }
    dispatch({ type: 'COMMIT_EDIT' });
    return true;
  }, [state.editingKey, state.buffer, onCommit]);

  return {
    editState: state,
    editDispatch: dispatch,
    startEditing,
    commitEdit,
    cursorVisible,
  };
}
