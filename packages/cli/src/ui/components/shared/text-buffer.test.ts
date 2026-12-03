/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】このファイルの役割: 入力欄のテキスト編集エンジン text-buffer.ts（同ディレクトリ）の単体テスト。
// text-buffer.ts は、プロンプト入力欄（InputPrompt / BaseTextInput / TextInput）が使う複数行テキストバッファで、
// 次の 2 層で構成される:
//   - textBufferReducer: 純粋関数のリデューサー（状態 + アクション → 新しい状態）。挿入・削除・undo/redo・vim 操作など
//   - useTextBuffer: React フック。リデューサーを useReducer で包み、折り返し（visual lines）、ビューポートのスクロール、
//     貼り付け時のファイルパス変換（@path）、キー入力処理（handleInput）などを提供する
// テストは主に次を検証する: 1) リデューサー単体の各アクション 2) フック経由の編集・カーソル移動・折り返し
// 3) 貼り付け（ドラッグ＆ドロップ）されたファイルパスへの @ 付与とエスケープ 4) 入力のサニタイズ
// 5) オフセット ↔ (行, 列) 変換 6) Unicode / CJK（中国語・日本語・韓国語）の単語単位移動 7) 貼り付けの undo スナップショット。
// 【補足】toHaveOnlyValidCharacters() はテスト環境で追加されたカスタムマッチャーで、状態に制御文字などの
// 不正な文字が混入していないかを毎回確認する。
// 【補足】列（col）は UTF-16 の code unit ではなく Unicode のコードポイント単位で数える（cpLen）。
// Java の String.length() と違い、絵文字 '🐶' は 1 文字として扱われる点に注意。
import { describe, it, expect, beforeEach } from 'vitest';
import stripAnsi from 'strip-ansi';
import { renderHook, act } from '@testing-library/react';
import type {
  Viewport,
  TextBuffer,
  TextBufferState,
  TextBufferAction,
} from './text-buffer.js';
import {
  useTextBuffer,
  offsetToLogicalPos,
  logicalPosToOffset,
  textBufferReducer,
  findWordEndInLine,
  findNextWordStartInLine,
  isWordCharStrict,
  __resetWordSegmenter,
} from './text-buffer.js';
import { cpLen } from '../../utils/textUtils.js';

// 【補足】リデューサーテスト用の初期状態。lines は論理行の配列、cursorRow/cursorCol は論理カーソル位置、
// preferredCol は上下移動時に保持したい列（短い行を通過しても元の列に戻るため）、
// undoStack/redoStack は元に戻す/やり直しの履歴、selectionAnchor は選択範囲の起点。
const initialState: TextBufferState = {
  lines: [''],
  cursorRow: 0,
  cursorCol: 0,
  preferredCol: null,
  undoStack: [],
  redoStack: [],
  clipboard: null,
  selectionAnchor: null,
};

// 【補足】textBufferReducer（純粋関数）を直接呼び出して、各アクションの状態遷移を検証するテスト群。
// React を介さないので、入力状態 → 出力状態だけを見ればよく、高速かつ決定的。
describe('textBufferReducer', () => {
  beforeEach(() => {
    __resetWordSegmenter();
  });

  // 【補足】未知のアクションでは状態をそのまま返す（Java の switch の default で何もしないのと同じ）。
  it('should return the initial state if state is undefined', () => {
    const action = { type: 'unknown_action' } as unknown as TextBufferAction;
    const state = textBufferReducer(initialState, action);
    expect(state).toHaveOnlyValidCharacters();
    expect(state).toEqual(initialState);
  });

  // 【補足】set_text: テキスト全体を置き換える。カーソルは末尾へ移動し、既定で undo 履歴に積む。
  // pushToUndo=false で履歴に積まない、clearUndoHistory=true で undo/redo 履歴を消去できる（履歴呼び出し時などに使う）。
  describe('set_text action', () => {
    it('should set new text and move cursor to the end', () => {
      const action: TextBufferAction = {
        type: 'set_text',
        payload: 'hello\nworld',
      };
      const state = textBufferReducer(initialState, action);
      expect(state).toHaveOnlyValidCharacters();
      expect(state.lines).toEqual(['hello', 'world']);
      expect(state.cursorRow).toBe(1);
      expect(state.cursorCol).toBe(5);
      expect(state.undoStack.length).toBe(1);
    });

    it('should not create an undo snapshot if pushToUndo is false', () => {
      const action: TextBufferAction = {
        type: 'set_text',
        payload: 'no undo',
        pushToUndo: false,
      };
      const state = textBufferReducer(initialState, action);
      expect(state).toHaveOnlyValidCharacters();
      expect(state.lines).toEqual(['no undo']);
      expect(state.undoStack.length).toBe(0);
    });

    it('should clear undo and redo history when requested', () => {
      const stateWithHistory: TextBufferState = {
        ...initialState,
        lines: ['history-derived'],
        undoStack: [{ lines: ['draft'], cursorRow: 0, cursorCol: 5 }],
        redoStack: [{ lines: ['other'], cursorRow: 0, cursorCol: 5 }],
      };
      const state = textBufferReducer(stateWithHistory, {
        type: 'set_text',
        payload: '',
        clearUndoHistory: true,
      });

      expect(state.lines).toEqual(['']);
      expect(state.undoStack).toEqual([]);
      expect(state.redoStack).toEqual([]);
      expect(textBufferReducer(state, { type: 'undo' }).lines).toEqual(['']);
      expect(textBufferReducer(state, { type: 'redo' }).lines).toEqual(['']);
    });
  });

  // 【補足】insert: カーソル位置に文字列を挿入する。'\n' を挿入すると行が分割される。
  describe('insert action', () => {
    it('should insert a character', () => {
      const action: TextBufferAction = { type: 'insert', payload: 'a' };
      const state = textBufferReducer(initialState, action);
      expect(state).toHaveOnlyValidCharacters();
      expect(state.lines).toEqual(['a']);
      expect(state.cursorCol).toBe(1);
    });

    it('should insert a newline', () => {
      const stateWithText = { ...initialState, lines: ['hello'] };
      const action: TextBufferAction = { type: 'insert', payload: '\n' };
      const state = textBufferReducer(stateWithText, action);
      expect(state).toHaveOnlyValidCharacters();
      expect(state.lines).toEqual(['', 'hello']);
      expect(state.cursorRow).toBe(1);
      expect(state.cursorCol).toBe(0);
    });
  });

  // 【補足】backspace: カーソルの左の 1 文字を削除する。行頭なら前の行と結合する。
  describe('backspace action', () => {
    it('should remove a character', () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['a'],
        cursorRow: 0,
        cursorCol: 1,
      };
      const action: TextBufferAction = { type: 'backspace' };
      const state = textBufferReducer(stateWithText, action);
      expect(state).toHaveOnlyValidCharacters();
      expect(state.lines).toEqual(['']);
      expect(state.cursorCol).toBe(0);
    });

    it('should join lines if at the beginning of a line', () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['hello', 'world'],
        cursorRow: 1,
        cursorCol: 0,
      };
      const action: TextBufferAction = { type: 'backspace' };
      const state = textBufferReducer(stateWithText, action);
      expect(state).toHaveOnlyValidCharacters();
      expect(state.lines).toEqual(['helloworld']);
      expect(state.cursorRow).toBe(0);
      expect(state.cursorCol).toBe(5);
    });
  });

  // 【補足】kill_line_left: カーソルから行頭までを削除する（Ctrl+U 相当）。行頭にいる場合は前の行と結合する。
  describe('kill_line_left action', () => {
    it('should clear text to the left of cursor on the same line', () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['hello world'],
        cursorRow: 0,
        cursorCol: 5,
      };
      const action: TextBufferAction = { type: 'kill_line_left' };
      const state = textBufferReducer(stateWithText, action);
      expect(state).toHaveOnlyValidCharacters();
      expect(state.lines).toEqual([' world']);
      expect(state.cursorCol).toBe(0);
    });

    it('should join with previous line when cursor is at column 0', () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['hello', 'world'],
        cursorRow: 1,
        cursorCol: 0,
      };
      const action: TextBufferAction = { type: 'kill_line_left' };
      const state = textBufferReducer(stateWithText, action);
      expect(state).toHaveOnlyValidCharacters();
      expect(state.lines).toEqual(['helloworld']);
      expect(state.cursorRow).toBe(0);
      expect(state.cursorCol).toBe(5);
    });

    it('should do nothing when cursor is at the very beginning', () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['hello'],
        cursorRow: 0,
        cursorCol: 0,
      };
      const action: TextBufferAction = { type: 'kill_line_left' };
      const state = textBufferReducer(stateWithText, action);
      expect(state).toHaveOnlyValidCharacters();
      expect(state.lines).toEqual(['hello']);
      expect(state.cursorRow).toBe(0);
      expect(state.cursorCol).toBe(0);
    });

    it('should join multiple lines when pressing kill_line_left repeatedly', () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['line1', 'line2', 'line3'],
        cursorRow: 2,
        cursorCol: 0,
      };
      const action: TextBufferAction = { type: 'kill_line_left' };
      const state1 = textBufferReducer(stateWithText, action);
      expect(state1).toHaveOnlyValidCharacters();
      expect(state1.lines).toEqual(['line1', 'line2line3']);
      expect(state1.cursorRow).toBe(1);
      expect(state1.cursorCol).toBe(5);

      const stateAtCol0: TextBufferState = {
        ...state1,
        cursorCol: 0,
      };
      const state2 = textBufferReducer(stateAtCol0, action);
      expect(state2).toHaveOnlyValidCharacters();
      expect(state2.lines).toEqual(['line1line2line3']);
      expect(state2.cursorRow).toBe(0);
      expect(state2.cursorCol).toBe(5);
    });

    it('should undo a join operation', () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['hello', 'world'],
        cursorRow: 1,
        cursorCol: 0,
      };
      const action: TextBufferAction = { type: 'kill_line_left' };
      const joined = textBufferReducer(stateWithText, action);
      expect(joined.lines).toEqual(['helloworld']);

      const undone = textBufferReducer(joined, { type: 'undo' });
      expect(undone.lines).toEqual(['hello', 'world']);
      expect(undone.cursorRow).toBe(1);
      expect(undone.cursorCol).toBe(0);
    });
  });

  describe('undo/redo actions', () => {
    it('should undo and redo a change', () => {
      // 1. Insert text
      // 1. テキストを挿入
      const insertAction: TextBufferAction = {
        type: 'insert',
        payload: 'test',
      };
      const stateAfterInsert = textBufferReducer(initialState, insertAction);
      expect(stateAfterInsert).toHaveOnlyValidCharacters();
      expect(stateAfterInsert.lines).toEqual(['test']);
      expect(stateAfterInsert.undoStack.length).toBe(1);

      // 2. Undo
      // 2. 元に戻す（undo）
      const undoAction: TextBufferAction = { type: 'undo' };
      const stateAfterUndo = textBufferReducer(stateAfterInsert, undoAction);
      expect(stateAfterUndo).toHaveOnlyValidCharacters();
      expect(stateAfterUndo.lines).toEqual(['']);
      expect(stateAfterUndo.undoStack.length).toBe(0);
      expect(stateAfterUndo.redoStack.length).toBe(1);

      // 3. Redo
      // 3. やり直す（redo）
      const redoAction: TextBufferAction = { type: 'redo' };
      const stateAfterRedo = textBufferReducer(stateAfterUndo, redoAction);
      expect(stateAfterRedo).toHaveOnlyValidCharacters();
      expect(stateAfterRedo.lines).toEqual(['test']);
      expect(stateAfterRedo.undoStack.length).toBe(1);
      expect(stateAfterRedo.redoStack.length).toBe(0);
    });
  });

  // 【補足】create_undo_snapshot: 内容を変えずに現在の状態を undo 履歴に保存する（外部エディタ編集前などに使う）。
  describe('create_undo_snapshot action', () => {
    it('should create a snapshot without changing state', () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['hello'],
        cursorRow: 0,
        cursorCol: 5,
      };
      const action: TextBufferAction = { type: 'create_undo_snapshot' };
      const state = textBufferReducer(stateWithText, action);
      expect(state).toHaveOnlyValidCharacters();

      expect(state.lines).toEqual(['hello']);
      expect(state.cursorRow).toBe(0);
      expect(state.cursorCol).toBe(5);
      expect(state.undoStack.length).toBe(1);
      expect(state.undoStack[0].lines).toEqual(['hello']);
      expect(state.undoStack[0].cursorRow).toBe(0);
      expect(state.undoStack[0].cursorCol).toBe(5);
    });
  });

  // 【補足】delete_word_left: カーソルの左の 1 単語を削除する（Ctrl+W / Alt+Backspace 相当）。
  // 単語の区切りは Intl.Segmenter（ロケール対応の単語分割 API）で判定するので、'variable_name' は 1 単語、
  // 'path/to/file' は '/' で区切られる。
  describe('delete_word_left action', () => {
    it('should delete a simple word', () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['hello world'],
        cursorRow: 0,
        cursorCol: 11,
      };
      const action: TextBufferAction = { type: 'delete_word_left' };
      const state = textBufferReducer(stateWithText, action);
      expect(state.lines).toEqual(['hello ']);
      expect(state.cursorCol).toBe(6);
    });

    it('should delete a path segment', () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['path/to/file'],
        cursorRow: 0,
        cursorCol: 12,
      };
      const action: TextBufferAction = { type: 'delete_word_left' };
      const state = textBufferReducer(stateWithText, action);
      expect(state.lines).toEqual(['path/to/']);
      expect(state.cursorCol).toBe(8);
    });

    it('should delete a variable name as a single word (Intl.Segmenter behavior)', () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['variable_name'],
        cursorRow: 0,
        cursorCol: 13,
      };
      const action: TextBufferAction = { type: 'delete_word_left' };
      const state = textBufferReducer(stateWithText, action);
      // Intl.Segmenter treats 'variable_name' as a single word
      // Intl.Segmenter は 'variable_name' を 1 つの単語として扱う
      expect(state.lines).toEqual(['']);
      expect(state.cursorCol).toBe(0);
    });

    it('should act like backspace at the beginning of a line', () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['hello', 'world'],
        cursorRow: 1,
        cursorCol: 0,
      };
      const action: TextBufferAction = { type: 'delete_word_left' };
      const state = textBufferReducer(stateWithText, action);
      expect(state.lines).toEqual(['helloworld']);
      expect(state.cursorRow).toBe(0);
      expect(state.cursorCol).toBe(5);
    });
  });

  // 【補足】delete_word_right: カーソルの右の 1 単語を削除する（Alt+D 相当）。行末なら次の行と結合する。
  describe('delete_word_right action', () => {
    it('should delete a simple word', () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['hello world'],
        cursorRow: 0,
        cursorCol: 0,
      };
      const action: TextBufferAction = { type: 'delete_word_right' };
      const state = textBufferReducer(stateWithText, action);
      expect(state.lines).toEqual(['world']);
      expect(state.cursorCol).toBe(0);
    });

    it('should delete a path segment', () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['path/to/file'],
        cursorRow: 0,
        cursorCol: 0,
      };
      const action: TextBufferAction = { type: 'delete_word_right' };
      let state = textBufferReducer(stateWithText, action);
      expect(state.lines).toEqual(['/to/file']);
      state = textBufferReducer(state, action);
      expect(state.lines).toEqual(['to/file']);
    });

    it('should delete variable_name as a single word (Intl.Segmenter behavior)', () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['variable_name'],
        cursorRow: 0,
        cursorCol: 0,
      };
      const action: TextBufferAction = { type: 'delete_word_right' };
      const state = textBufferReducer(stateWithText, action);
      // Intl.Segmenter treats 'variable_name' as a single word
      // Intl.Segmenter は 'variable_name' を 1 つの単語として扱う
      expect(state.lines).toEqual(['']);
      expect(state.cursorCol).toBe(0);
    });

    it('should act like delete at the end of a line', () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['hello', 'world'],
        cursorRow: 0,
        cursorCol: 5,
      };
      const action: TextBufferAction = { type: 'delete_word_right' };
      const state = textBufferReducer(stateWithText, action);
      expect(state.lines).toEqual(['helloworld']);
      expect(state.cursorRow).toBe(0);
      expect(state.cursorCol).toBe(5);
    });
  });
});

// Helper to get the state from the hook
// フックから状態を取り出すヘルパー
// 【補足】result.current は最新のフック戻り値。配列はコピーして、後続の更新でテスト中の値が変わらないようにする。
const getBufferState = (result: { current: TextBuffer }) => {
  expect(result.current).toHaveOnlyValidCharacters();
  return {
    text: result.current.text,
    lines: [...result.current.lines], // Clone for safety （安全のため複製）
    cursor: [...result.current.cursor] as [number, number],
    allVisualLines: [...result.current.allVisualLines],
    viewportVisualLines: [...result.current.viewportVisualLines],
    visualCursor: [...result.current.visualCursor] as [number, number],
    visualScrollRow: result.current.visualScrollRow,
    preferredCol: result.current.preferredCol,
  };
};

// 【補足】useTextBuffer フックを renderHook（React フックをテスト用コンポーネント内で動かすユーティリティ）で動かし、
// 公開 API（insert / move / backspace / handleInput など）経由の振る舞いを検証するテスト群。
// 状態変更は act() で包んで React の更新を確定させてから getBufferState で読み取る。
describe('useTextBuffer', () => {
  let viewport: Viewport;

  beforeEach(() => {
    viewport = { width: 10, height: 3 }; // Default viewport for tests （テスト用の既定ビューポート）
    __resetWordSegmenter();
  });

  // 【補足】初期化: 初期テキスト・初期カーソルオフセット・ビューポート幅による折り返し結果を確認する。
  describe('Initialization', () => {
    it('should initialize with empty text and cursor at (0,0) by default', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      const state = getBufferState(result);
      expect(state.text).toBe('');
      expect(state.lines).toEqual(['']);
      expect(state.cursor).toEqual([0, 0]);
      expect(state.allVisualLines).toEqual(['']);
      expect(state.viewportVisualLines).toEqual(['']);
      expect(state.visualCursor).toEqual([0, 0]);
      expect(state.visualScrollRow).toBe(0);
    });

    it('should initialize with provided initialText', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'hello',
          viewport,
          isValidPath: () => false,
        }),
      );
      const state = getBufferState(result);
      expect(state.text).toBe('hello');
      expect(state.lines).toEqual(['hello']);
      expect(state.cursor).toEqual([0, 0]); // Default cursor if offset not given（オフセットを指定しない場合の既定のカーソル。）
      expect(state.allVisualLines).toEqual(['hello']);
      expect(state.viewportVisualLines).toEqual(['hello']);
      expect(state.visualCursor).toEqual([0, 0]);
    });

    it('should initialize with initialText and initialCursorOffset', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'hello\nworld',
          initialCursorOffset: 7, // Should be at 'o' in 'world'（「world」の「o」の位置にあること。）
          viewport,
          isValidPath: () => false,
        }),
      );
      const state = getBufferState(result);
      expect(state.text).toBe('hello\nworld');
      expect(state.lines).toEqual(['hello', 'world']);
      expect(state.cursor).toEqual([1, 1]); // Logical cursor at 'o' in "world"（論理カーソルは「world」の「o」の位置。）
      expect(state.allVisualLines).toEqual(['hello', 'world']);
      expect(state.viewportVisualLines).toEqual(['hello', 'world']);
      expect(state.visualCursor[0]).toBe(1); // On the second visual line（折り返し後の 2 行目。）
      expect(state.visualCursor[1]).toBe(1); // At 'o' in "world" （「world」の「o」の位置）
    });

    it('should wrap visual lines', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'The quick brown fox jumps over the lazy dog.',
          initialCursorOffset: 2, // After '好' （【注意: 実装との差異】このテストは英文なので「好」は無関係。下のテストからのコピー）
          viewport: { width: 15, height: 4 },
          isValidPath: () => false,
        }),
      );
      const state = getBufferState(result);
      expect(state.allVisualLines).toEqual([
        'The quick',
        'brown fox',
        'jumps over the',
        'lazy dog.',
      ]);
    });

    it('should wrap visual lines with multiple spaces', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'The  quick  brown fox    jumps over the lazy dog.',
          viewport: { width: 15, height: 4 },
          isValidPath: () => false,
        }),
      );
      const state = getBufferState(result);
      // Including multiple spaces at the end of the lines like this is
      // consistent with Google docs behavior and makes it intuitive to edit
      // the spaces as needed.
      //
      // 日本語
      // このように行末に連続する空白を含めるのは Google ドキュメントの挙動と一致しており、
      // 必要に応じて空白を直感的に編集できる。
      expect(state.allVisualLines).toEqual([
        'The  quick ',
        'brown fox   ',
        'jumps over the',
        'lazy dog.',
      ]);
    });

    it('should wrap visual lines even without spaces', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: '123456789012345ABCDEFG', // 4 chars, 12 bytes （【注意: 実装との差異】実際は 22 文字の ASCII。下のテストからコピーされたコメント）
          viewport: { width: 15, height: 2 },
          isValidPath: () => false,
        }),
      );
      const state = getBufferState(result);
      // Including multiple spaces at the end of the lines like this is
      // consistent with Google docs behavior and makes it intuitive to edit
      // the spaces as needed.
      //
      // 日本語
      // （前のテストからコピーされたコメント。【注意: 実装との差異】このテストに空白は含まれず、
      // 空白なしでも幅 15 で強制的に折り返されることを確認している）
      // このように行末に連続する空白を含めるのは Google ドキュメントの挙動と一致しており、
      // 必要に応じて空白を直感的に編集できる。
      expect(state.allVisualLines).toEqual(['123456789012345', 'ABCDEFG']);
    });

    it('should initialize with multi-byte unicode characters and correct cursor offset', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: '你好世界', // 4 chars, 12 bytes （4 文字、UTF-8 で 12 バイト）
          initialCursorOffset: 2, // After '好' （「好」の後ろ）
          viewport: { width: 5, height: 2 },
          isValidPath: () => false,
        }),
      );
      const state = getBufferState(result);
      expect(state.text).toBe('你好世界');
      expect(state.lines).toEqual(['你好世界']);
      expect(state.cursor).toEqual([0, 2]);
      // Visual: "你好" (width 4), "世"界" (width 4) with viewport width 5
      // 表示上: 幅 5 のビューポートでは "你好"（表示幅 4）と "世界"（表示幅 4）の 2 行になる
      // 【補足】CJK の全角文字は端末上で 2 カラム幅なので、2 文字で幅 4 になる。カーソル（論理 [0,2]）は 2 行目の先頭 [1,0]。
      expect(state.allVisualLines).toEqual(['你好', '世界']);
      expect(state.visualCursor).toEqual([1, 0]);
    });
  });

  // 【補足】基本編集: insert / newline / backspace / del（Delete キー）の結果とカーソル位置を確認する。
  describe('Basic Editing', () => {
    it('insert: should insert a character and update cursor', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      act(() => result.current.insert('a'));
      let state = getBufferState(result);
      expect(state.text).toBe('a');
      expect(state.cursor).toEqual([0, 1]);
      expect(state.visualCursor).toEqual([0, 1]);

      act(() => result.current.insert('b'));
      state = getBufferState(result);
      expect(state.text).toBe('ab');
      expect(state.cursor).toEqual([0, 2]);
      expect(state.visualCursor).toEqual([0, 2]);
    });

    it('insert: should insert text in the middle of a line', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'abc',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.move('right'));
      act(() => result.current.insert('-NEW-'));
      const state = getBufferState(result);
      expect(state.text).toBe('a-NEW-bc');
      expect(state.cursor).toEqual([0, 6]);
    });

    it('newline: should create a new line and move cursor', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'ab',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.move('end')); // cursor at [0,2] （カーソルは [0,2]）
      act(() => result.current.newline());
      const state = getBufferState(result);
      expect(state.text).toBe('ab\n');
      expect(state.lines).toEqual(['ab', '']);
      expect(state.cursor).toEqual([1, 0]);
      expect(state.allVisualLines).toEqual(['ab', '']);
      expect(state.viewportVisualLines).toEqual(['ab', '']); // viewport height 3 （ビューポートの高さは 3）
      expect(state.visualCursor).toEqual([1, 0]); // On the new visual line（新しい表示行にある。）
    });

    it('backspace: should delete char to the left or merge lines', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'a\nb',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => {
        result.current.move('down');
      });
      act(() => {
        result.current.move('end'); // cursor to [1,1] (end of 'b') （カーソルを [1,1]（'b' の末尾）へ）
      });
      act(() => result.current.backspace()); // delete 'b' （'b' を削除）
      let state = getBufferState(result);
      expect(state.text).toBe('a\n');
      expect(state.cursor).toEqual([1, 0]);

      act(() => result.current.backspace()); // merge lines （行を結合）
      state = getBufferState(result);
      expect(state.text).toBe('a');
      expect(state.cursor).toEqual([0, 1]); // cursor after 'a' （カーソルは 'a' の後ろ）
      expect(state.allVisualLines).toEqual(['a']);
      expect(state.viewportVisualLines).toEqual(['a']);
      expect(state.visualCursor).toEqual([0, 1]);
    });

    it('del: should delete char to the right or merge lines', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'a\nb',
          viewport,
          isValidPath: () => false,
        }),
      );
      // cursor at [0,0]
      // カーソルは [0,0]
      act(() => result.current.del()); // delete 'a' （'a' を削除）
      let state = getBufferState(result);
      expect(state.text).toBe('\nb');
      expect(state.cursor).toEqual([0, 0]);

      act(() => result.current.del()); // merge lines (deletes newline) （行を結合（改行を削除））
      state = getBufferState(result);
      expect(state.text).toBe('b');
      expect(state.cursor).toEqual([0, 0]);
      expect(state.allVisualLines).toEqual(['b']);
      expect(state.viewportVisualLines).toEqual(['b']);
      expect(state.visualCursor).toEqual([0, 0]);
    });
  });

  // 【補足】ドラッグ＆ドロップ（端末へのファイルのドロップは「パスの貼り付け」として届く）の処理。
  // 貼り付け（paste: true）された文字列が有効なファイルパス（isValidPath で判定）なら、先頭に '@' を付けて
  // '@パス ' に変換する。'@' 付きパスは後で parseAllAtCommands が解釈し、ファイル内容を LLM へのプロンプトに添付する。
  // 複数パス（空白・改行区切り、引用符あり/なし）、空白や記号を含むパスのエスケープ、
  // 一部が無効なら変換せず原文を保持する（データ消失防止）、といった規則を検証する。
  // isValidPath はテストごとに差し替え、ファイルシステムに依存せずに判定結果を制御している。
  describe('Drag and Drop File Paths', () => {
    it('should prepend @ to a valid file path on insert', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => true }),
      );
      const filePath = '/path/to/a/valid/file.txt';
      act(() => result.current.insert(filePath, { paste: true }));
      expect(getBufferState(result).text).toBe(`@${filePath} `);
    });

    it('should not prepend @ to an invalid file path on insert', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      const notAPath = 'this is just some long text';
      act(() => result.current.insert(notAPath, { paste: true }));
      expect(getBufferState(result).text).toBe(notAPath);
    });

    it('should handle quoted paths', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => true }),
      );
      const filePath = "'/path/to/a/valid/file.txt'";
      act(() => result.current.insert(filePath, { paste: true }));
      expect(getBufferState(result).text).toBe(`@/path/to/a/valid/file.txt `);
    });

    it('should not prepend @ to short text that is not a path', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => true }),
      );
      const shortText = 'ab';
      act(() => result.current.insert(shortText, { paste: true }));
      expect(getBufferState(result).text).toBe(shortText);
    });

    it('should prepend @ to multiple quoted file paths separated by spaces', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => true }),
      );
      const filePaths =
        "'/path/to/file1.txt' '/path/to/file2.txt' '/path/to/file3.txt'";
      act(() => result.current.insert(filePaths, { paste: true }));
      expect(getBufferState(result).text).toBe(
        '@/path/to/file1.txt @/path/to/file2.txt @/path/to/file3.txt ',
      );
    });

    it('should prepend @ to multiple unquoted file paths separated by spaces', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: (p: string) =>
            p === '/path/to/file1.txt' ||
            p === '/path/to/file2.txt' ||
            p === '/path/to/file3.txt',
        }),
      );
      const filePaths =
        '/path/to/file1.txt /path/to/file2.txt /path/to/file3.txt';
      act(() => result.current.insert(filePaths, { paste: true }));
      expect(getBufferState(result).text).toBe(
        '@/path/to/file1.txt @/path/to/file2.txt @/path/to/file3.txt ',
      );
    });

    it('should prepend @ to multiple file paths separated by newlines', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => true }),
      );
      const filePaths =
        '/path/to/file1.txt\n/path/to/file2.txt\n/path/to/file3.txt';
      act(() => result.current.insert(filePaths, { paste: true }));
      expect(getBufferState(result).text).toBe(
        '@/path/to/file1.txt @/path/to/file2.txt @/path/to/file3.txt ',
      );
    });

    it('should prepend @ to multiple quoted file paths separated by newlines', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => true }),
      );
      const filePaths =
        "'/path/to/file1.txt'\n'/path/to/file2.txt'\n'/path/to/file3.txt'";
      act(() => result.current.insert(filePaths, { paste: true }));
      expect(getBufferState(result).text).toBe(
        '@/path/to/file1.txt @/path/to/file2.txt @/path/to/file3.txt ',
      );
    });

    it('should handle mixed quoted and unquoted file paths separated by spaces', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => true }),
      );
      const filePaths =
        "'/path/to/file1.txt' /path/to/file2.txt '/path/to/file3.txt'";
      act(() => result.current.insert(filePaths, { paste: true }));
      expect(getBufferState(result).text).toBe(
        '@/path/to/file1.txt @/path/to/file2.txt @/path/to/file3.txt ',
      );
    });

    it('should preserve original content when not all tokens are valid paths', () => {
      // When any token is not a valid path, preserve the original paste
      // to prevent silent data loss (wenshao #4544 review).
      // どれか 1 つでも有効なパスでないトークンがあれば、貼り付けた原文をそのまま保持する
      // （黙ってデータが失われるのを防ぐため。wenshao #4544 のレビュー指摘）。
      const { result: result2 } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: (path: string) =>
            path.includes('file1') || path.includes('file2'),
        }),
      );
      const filePaths =
        "'/path/to/file1.txt' '/path/to/invalid.txt' '/path/to/file2.txt'";
      act(() => result2.current.insert(filePaths, { paste: true }));
      // Content preserved unchanged because not all tokens are valid paths
      // すべてのトークンが有効なパスではないため、内容は変更されずに保持される
      expect(getBufferState(result2).text).toBe(filePaths);
    });

    it('should transform when all tokens are valid paths', () => {
      // When every token is a valid path, transform all of them
      // すべてのトークンが有効なパスであれば、すべてを変換する
      const { result: result3 } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: (path: string) =>
            path.includes('file1') ||
            path.includes('file2') ||
            path.includes('file3'),
        }),
      );
      const filePaths =
        "'/path/to/file1.txt' '/path/to/file2.txt' '/path/to/file3.txt'";
      act(() => result3.current.insert(filePaths, { paste: true }));
      expect(getBufferState(result3).text).toBe(
        '@/path/to/file1.txt @/path/to/file2.txt @/path/to/file3.txt ',
      );
    });

    it('should handle quoted paths with spaces via greedy matching', () => {
      // Critical 3: Test greedy multi-token matching and escapePath integration
      // Critical 3（レビュー指摘）: 複数トークンへの貪欲（greedy）マッチと escapePath の連携を検証
      // 【補足】空白を含むパスは escapePath により '\ ' にエスケープされる。
      const { result } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: (p: string) =>
            p === '/path/to/my file.txt' || p === '/path/to/another file.txt',
        }),
      );
      act(() =>
        result.current.insert(
          "'/path/to/my file.txt' '/path/to/another file.txt'",
          { paste: true },
        ),
      );
      expect(getBufferState(result).text).toBe(
        '@/path/to/my\\ file.txt @/path/to/another\\ file.txt ',
      );
    });

    it('should handle unquoted paths with spaces via greedy matching', () => {
      // Critical 3: Test unquoted paths with spaces
      // Critical 3: 引用符なしで空白を含むパスを検証
      const { result } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: (p: string) => p === '/path/to/my file.txt',
        }),
      );
      act(() => result.current.insert('/path/to/my file.txt', { paste: true }));
      expect(getBufferState(result).text).toBe('@/path/to/my\\ file.txt ');
    });

    it('should handle CRLF-separated paths', () => {
      // Suggestion 6: Test CRLF normalization
      // Suggestion 6: CRLF（\r\n）改行の正規化を検証
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => true }),
      );
      act(() =>
        result.current.insert('/a.txt\r\n/b.txt\r\n/c.txt', { paste: true }),
      );
      expect(getBufferState(result).text).toBe('@/a.txt @/b.txt @/c.txt ');
    });

    it('should preserve newline paste content when no valid paths found', () => {
      // Suggestion 6: Test null return from tryExtractFilePaths
      // Suggestion 6: tryExtractFilePaths が null を返す（有効なパスが無い）場合を検証
      const { result } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: () => false,
        }),
      );
      const text = 'line one\nline two';
      act(() => result.current.insert(text, { paste: true }));
      expect(getBufferState(result).text).toBe(text);
    });

    it('should preserve newline paste content in shell mode', () => {
      // Suggestion 6: Test shellModeActive + newline paste
      // Suggestion 6: シェルモード有効 + 改行を含む貼り付けを検証
      const { result } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: () => true,
          shellModeActive: true,
        }),
      );
      const text = '/a.txt\n/b.txt\n/c.txt';
      act(() => result.current.insert(text, { paste: true }));
      expect(getBufferState(result).text).toBe(text);
    });

    it('should escape commas in paths for parseAllAtCommands compatibility', () => {
      // Suggestion 7: Test comma escaping
      // Suggestion 7: カンマのエスケープを検証
      const { result } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: (p: string) => p === '/path/to/report,v2.txt',
        }),
      );
      act(() =>
        result.current.insert("'/path/to/report,v2.txt'", { paste: true }),
      );
      // Comma should be escaped so parseAllAtCommands doesn't truncate
      // カンマをエスケープしておかないと parseAllAtCommands がそこでパスを切ってしまう
      expect(getBufferState(result).text).toBe('@/path/to/report\\,v2.txt ');
    });

    it('should escape shell metacharacters like parentheses in paths', () => {
      // Suggestion 4 (wenshao #4544): Test shell metacharacters in paths
      // Suggestion 4 (wenshao #4544): パス中のシェルのメタ文字を検証
      const { result } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: (p: string) =>
            p === '/Downloads/report(v2).txt' ||
            p === '/data[2024].csv' ||
            p === '/report;v2.txt',
        }),
      );
      // Test parentheses
      // 丸括弧を検証
      act(() =>
        result.current.insert("'/Downloads/report(v2).txt'", { paste: true }),
      );
      expect(getBufferState(result).text).toBe(
        '@/Downloads/report\\(v2\\).txt ',
      );

      // Reset buffer and test brackets
      // バッファをリセットして角括弧を検証
      act(() => result.current.setText(''));
      act(() => result.current.insert("'/data[2024].csv'", { paste: true }));
      expect(getBufferState(result).text).toBe('@/data\\[2024\\].csv ');

      // Reset buffer and test semicolon
      // バッファをリセットしてセミコロンを検証
      act(() => result.current.setText(''));
      act(() => result.current.insert("'/report;v2.txt'", { paste: true }));
      expect(getBufferState(result).text).toBe('@/report\\;v2.txt ');
    });

    it('should handle relative paths like ./src/index.ts', () => {
      // Suggestion 1 (wenshao #4544): looksLikePath should support relative paths
      // Suggestion 1 (wenshao #4544): looksLikePath（パスらしさの判定）は相対パスにも対応すべき
      const { result } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: (p: string) =>
            p === './src/index.ts' ||
            p === '../lib/utils.ts' ||
            p === '~/notes.md',
        }),
      );
      const filePaths = './src/index.ts ../lib/utils.ts ~/notes.md';
      act(() => result.current.insert(filePaths, { paste: true }));
      // Paths with ~ are escaped by escapePath
      // ~ を含むパスは escapePath によってエスケープされる
      expect(getBufferState(result).text).toBe(
        '@./src/index.ts @../lib/utils.ts @\\~/notes.md ',
      );
    });

    it('should handle unquoted paths with spaces via longest-match-first greedy matching', () => {
      // Suggestion 2 (wenshao #4544): longest-match-first greedy matching
      // Suggestion 2 (wenshao #4544): 最長一致優先（longest-match-first）の貪欲マッチ
      const { result } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: (p: string) =>
            p === '/tmp/a b.txt' || p === '/tmp/a' || p === 'b.txt',
        }),
      );
      // Without longest-match-first, this would match "/tmp/a" + "b.txt" (invalid)
      // With longest-match-first, this matches "/tmp/a b.txt"
      //
      // 日本語
      // 最長一致優先でなければ "/tmp/a" + "b.txt" にマッチしてしまう（誤り）。
      // 最長一致優先なら "/tmp/a b.txt" 全体にマッチする。
      act(() => result.current.insert('/tmp/a b.txt', { paste: true }));
      expect(getBufferState(result).text).toBe('@/tmp/a\\ b.txt ');
    });

    it('should handle unquoted invalid paths without crashing', () => {
      // Suggestion 4 (wenshao #4544): cover the !found branch
      // Suggestion 4 (wenshao #4544): パスが見つからない（!found）分岐をカバーする
      const { result } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: (p: string) => p === '/valid/file.txt',
        }),
      );
      const filePaths = '/valid/file.txt /nonexistent/path';
      act(() => result.current.insert(filePaths, { paste: true }));
      // Content preserved unchanged because not all tokens are valid paths
      // すべてのトークンが有効なパスではないため、内容は変更されずに保持される
      expect(getBufferState(result).text).toBe(filePaths);
    });

    it('should handle Windows drive-letter paths', () => {
      // Suggestion 6 (wenshao #4544): test drive-letter branch of looksLikePath
      // Suggestion 6 (wenshao #4544): looksLikePath のドライブレター（C:\ など）分岐を検証
      const { result } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: (p: string) =>
            p === 'C:\\Users\\file.txt' || p === 'D:\\data\\report.csv',
        }),
      );
      act(() =>
        result.current.insert('C:\\Users\\file.txt D:\\data\\report.csv', {
          paste: true,
        }),
      );
      expect(getBufferState(result).text).toBe(
        '@C:\\Users\\file.txt @D:\\data\\report.csv ',
      );
    });

    it('should handle quoted Windows paths with spaces', () => {
      // Suggestion 3 (wenshao #4544): test quoted Windows paths
      // Suggestion 3 (wenshao #4544): 引用符で囲まれた Windows パスを検証
      const { result } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: (p: string) =>
            p === 'C:\\Users\\my file.txt' || p === 'D:\\data\\report.csv',
        }),
      );
      act(() =>
        result.current.insert(
          "'C:\\Users\\my file.txt' 'D:\\data\\report.csv'",
          {
            paste: true,
          },
        ),
      );
      // escapePath escapes spaces, so "my file" becomes "my\ file"
      // escapePath は空白をエスケープするので "my file" は "my\ file" になる
      expect(getBufferState(result).text).toBe(
        '@C:\\Users\\my\\ file.txt @D:\\data\\report.csv ',
      );
    });

    it('should prepend @ to a bare filename when isValidPath returns true', () => {
      // Suggestion 3 (wenshao #4544): test bare filename for single-token segments
      // Suggestion 3 (wenshao #4544): 単一トークンの場合の素のファイル名（README.md など）を検証
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: (p) => p === 'README.md' }),
      );
      act(() => result.current.insert('README.md', { paste: true }));
      expect(getBufferState(result).text).toBe('@README.md ');
    });
  });

  // 【補足】シェルモード（'!' で始まるシェルコマンド入力中）では、貼り付けたパスに '@' を付けない。
  // シェルコマンドの引数として生のパスが必要なため。
  describe('Shell Mode Behavior', () => {
    it('should not prepend @ to valid file paths when shellModeActive is true', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: () => true,
          shellModeActive: true,
        }),
      );
      const filePath = '/path/to/a/valid/file.txt';
      act(() => result.current.insert(filePath, { paste: true }));
      expect(getBufferState(result).text).toBe(filePath); // No @ prefix （@ は付かない）
    });

    it('should not prepend @ to quoted paths when shellModeActive is true', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: () => true,
          shellModeActive: true,
        }),
      );
      const quotedFilePath = "'/path/to/a/valid/file.txt'";
      act(() => result.current.insert(quotedFilePath, { paste: true }));
      expect(getBufferState(result).text).toBe(quotedFilePath); // No @ prefix, keeps quotes （@ は付かず、引用符も残る）
    });

    it('should behave normally with invalid paths when shellModeActive is true', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: () => false,
          shellModeActive: true,
        }),
      );
      const notAPath = 'this is just some text';
      act(() => result.current.insert(notAPath, { paste: true }));
      expect(getBufferState(result).text).toBe(notAPath);
    });

    it('should behave normally with short text when shellModeActive is true', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          viewport,
          isValidPath: () => true,
          shellModeActive: true,
        }),
      );
      const shortText = 'ls';
      act(() => result.current.insert(shortText, { paste: true }));
      expect(getBufferState(result).text).toBe(shortText); // No @ prefix for short text（短いテキストの先頭には @ が付かない。）
    });
  });

  // 【補足】カーソル移動: 折り返しで生じた表示行（visual line）をまたぐ左右移動、上下移動時の preferredCol（希望列）保持、
  // Home/End が論理行ではなく表示行の先頭/末尾へ移動することを確認する。
  // 論理座標 cursor は [論理行, 列]、表示座標 visualCursor は [折り返し後の行, 列]。
  describe('Cursor Movement', () => {
    it('move: left/right should work within and across visual lines (due to wrapping)', () => {
      // Text: "long line1next line2" (20 chars)
      // Viewport width 5. Word wrapping should produce:
      // "long " (5)
      // "line1" (5)
      // "next " (5)
      // "line2" (5)
      //
      // 日本語
      // テキスト: "long line1next line2"（20 文字）
      // ビューポート幅 5 で単語単位に折り返すと次のようになるはず:
      // "long "(5) / "line1"(5) / "next "(5) / "line2"(5)
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'long line1next line2', // Corrected: was 'long line1next line2' （修正済み: 元は 'long line1next line2'）
          viewport: { width: 5, height: 4 },
          isValidPath: () => false,
        }),
      );
      // Initial cursor [0,0] logical, visual [0,0] ("l" of "long ")
      //
      // 日本語
      // カーソルの初期位置は論理・表示座標ともに [0,0]（「long 」の「l」）。

      act(() => result.current.move('right')); // visual [0,1] ("o") （表示座標は [0,1]（"o" の位置））
      expect(getBufferState(result).visualCursor).toEqual([0, 1]);
      act(() => result.current.move('right')); // visual [0,2] ("n") （表示座標は [0,2]（"n" の位置））
      act(() => result.current.move('right')); // visual [0,3] ("g") （表示座標は [0,3]（"g" の位置））
      act(() => result.current.move('right')); // visual [0,4] (" ") （表示座標は [0,4]（" " の位置））
      expect(getBufferState(result).visualCursor).toEqual([0, 4]);

      act(() => result.current.move('right')); // visual [1,0] ("l" of "line1") （表示座標 [1,0]（"line1" の "l"））
      expect(getBufferState(result).visualCursor).toEqual([1, 0]);
      expect(getBufferState(result).cursor).toEqual([0, 5]); // logical cursor （論理カーソル）

      act(() => result.current.move('left')); // visual [0,4] (" " of "long ") （表示座標 [0,4]（"long " の " "））
      expect(getBufferState(result).visualCursor).toEqual([0, 4]);
      expect(getBufferState(result).cursor).toEqual([0, 4]); // logical cursor （論理カーソル）
    });

    // 【補足】preferredCol: 長い行 → 短い行 → 長い行と上下移動したとき、短い行で列が詰まっても
    // 元の列（5）に戻れるよう記憶しておく値。左右移動するとリセット（null）される。
    it('move: up/down should preserve preferred visual column', () => {
      const text = 'abcde\nxy\n12345';
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: text,
          viewport,
          isValidPath: () => false,
        }),
      );
      expect(result.current.allVisualLines).toEqual(['abcde', 'xy', '12345']);
      // Place cursor at the end of "abcde" -> logical [0,5]
      //
      // 日本語
      // カーソルを「abcde」の末尾に置くと、論理座標は [0,5]。
      act(() => {
        result.current.move('home'); // to [0,0] （[0,0] へ）
      });
      for (let i = 0; i < 5; i++) {
        act(() => {
          result.current.move('right'); // to [0,5] （[0,5] へ）
        });
      }
      expect(getBufferState(result).cursor).toEqual([0, 5]);
      expect(getBufferState(result).visualCursor).toEqual([0, 5]);

      // Set preferredCol by moving up then down to the same spot, then test.
      //
      // 日本語
      // 一度上に移動してから同じ位置に戻って preferredCol を設定し、その後に検証する。
      act(() => {
        result.current.move('down'); // to xy, logical [1,2], visual [1,2], preferredCol should be 5（xy に移動する。論理座標と表示座標はともに [1,2]、preferredCol は 5 であること。）
      });
      let state = getBufferState(result);
      expect(state.cursor).toEqual([1, 2]); // Logical cursor at end of 'xy'（論理カーソルは「xy」の末尾。）
      expect(state.visualCursor).toEqual([1, 2]); // Visual cursor at end of 'xy'（表示カーソルは「xy」の末尾。）
      expect(state.preferredCol).toBe(5);

      act(() => result.current.move('down')); // to '12345', preferredCol=5. （'12345' へ。preferredCol=5）
      state = getBufferState(result);
      expect(state.cursor).toEqual([2, 5]); // Logical cursor at end of '12345'（論理カーソルは「12345」の末尾。）
      expect(state.visualCursor).toEqual([2, 5]); // Visual cursor at end of '12345'（表示カーソルは「12345」の末尾。）
      expect(state.preferredCol).toBe(5); // Preferred col is maintained （希望列が維持される）

      act(() => result.current.move('left')); // preferredCol should reset （preferredCol はリセットされるはず）
      state = getBufferState(result);
      expect(state.preferredCol).toBe(null);
    });

    // 【補足】幅 5 で 'line one' が 'line' / 'one' に折り返されるので、Home/End は表示行 'one' の範囲内で動く。
    it('move: home/end should go to visual line start/end', () => {
      const initialText = 'line one\nsecond line';
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText,
          viewport: { width: 5, height: 5 },
          isValidPath: () => false,
        }),
      );
      expect(result.current.allVisualLines).toEqual([
        'line',
        'one',
        'secon',
        'd',
        'line',
      ]);
      // Initial cursor [0,0] (start of "line")
      //
      // 日本語
      // 初期のカーソルは [0,0]（「line」の先頭）。
      act(() => result.current.move('down')); // visual cursor from [0,0] to [1,0] ("o" of "one")（表示カーソルは [0,0] から [1,0]（「one」の「o」）に移る。）
      act(() => result.current.move('right')); // visual cursor to [1,1] ("n" of "one")（表示カーソルは [1,1]（「one」の「n」）に移る。）
      expect(getBufferState(result).visualCursor).toEqual([1, 1]);

      act(() => result.current.move('home')); // visual cursor to [1,0] (start of "one")（表示カーソルは [1,0]（「one」の先頭）に移る。）
      expect(getBufferState(result).visualCursor).toEqual([1, 0]);

      act(() => result.current.move('end')); // visual cursor to [1,3] (end of "one")（表示カーソルは [1,3]（「one」の末尾）に移る。）
      expect(getBufferState(result).visualCursor).toEqual([1, 3]); // "one" is 3 chars （"one" は 3 文字）
    });
  });

  // 【補足】表示レイアウト: 単語単位の折り返し、カーソルがビューポート外に出たときのスクロール（visualScrollRow）を確認する。
  describe('Visual Layout & Viewport', () => {
    it('should wrap long lines correctly into visualLines', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'This is a very long line of text.', // 33 chars （33 文字）
          viewport: { width: 10, height: 5 },
          isValidPath: () => false,
        }),
      );
      const state = getBufferState(result);
      // Expected visual lines with word wrapping (viewport width 10):
      // "This is a"
      // "very long"
      // "line of"
      // "text."
      //
      // 日本語
      // 幅 10 のビューポートで単語単位に折り返した場合の期待される表示行:
      // "This is a" / "very long" / "line of" / "text."
      expect(state.allVisualLines.length).toBe(4);
      expect(state.allVisualLines[0]).toBe('This is a');
      expect(state.allVisualLines[1]).toBe('very long');
      expect(state.allVisualLines[2]).toBe('line of');
      expect(state.allVisualLines[3]).toBe('text.');
    });

    // 【補足】ビューポートの高さ 3 行に対し 5 行のテキスト。カーソルが表示範囲外へ出たときだけ
    // visualScrollRow（表示の先頭行番号）が変わり、範囲内の移動ではスクロールしないことを確認する。
    it('should update visualScrollRow when visualCursor moves out of viewport', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'l1\nl2\nl3\nl4\nl5',
          viewport: { width: 5, height: 3 }, // Can show 3 visual lines （表示行を 3 行表示できる）
          isValidPath: () => false,
        }),
      );
      // Initial: l1, l2, l3 visible. visualScrollRow = 0. visualCursor = [0,0]
      // 初期状態: l1, l2, l3 が見えている。visualScrollRow = 0、visualCursor = [0,0]
      expect(getBufferState(result).visualScrollRow).toBe(0);
      expect(getBufferState(result).allVisualLines).toEqual([
        'l1',
        'l2',
        'l3',
        'l4',
        'l5',
      ]);
      expect(getBufferState(result).viewportVisualLines).toEqual([
        'l1',
        'l2',
        'l3',
      ]);

      act(() => result.current.move('down')); // vc=[1,0] （表示カーソル=[1,0]）
      act(() => result.current.move('down')); // vc=[2,0] (l3) （表示カーソル=[2,0]（l3））
      expect(getBufferState(result).visualScrollRow).toBe(0);

      act(() => result.current.move('down')); // vc=[3,0] (l4) - scroll should happen （表示カーソル=[3,0]（l4）。ここでスクロールが起きるはず）
      // Now: l2, l3, l4 visible. visualScrollRow = 1.
      // この時点で l2, l3, l4 が見えている。visualScrollRow = 1
      let state = getBufferState(result);
      expect(state.visualScrollRow).toBe(1);
      expect(state.allVisualLines).toEqual(['l1', 'l2', 'l3', 'l4', 'l5']);
      expect(state.viewportVisualLines).toEqual(['l2', 'l3', 'l4']);
      expect(state.visualCursor).toEqual([3, 0]);

      act(() => result.current.move('up')); // vc=[2,0] (l3) （表示カーソル=[2,0]（l3））
      act(() => result.current.move('up')); // vc=[1,0] (l2) （表示カーソル=[1,0]（l2））
      expect(getBufferState(result).visualScrollRow).toBe(1);

      act(() => result.current.move('up')); // vc=[0,0] (l1) - scroll up （表示カーソル=[0,0]（l1）。上へスクロール）
      // Now: l1, l2, l3 visible. visualScrollRow = 0
      // この時点で l1, l2, l3 が見えている。visualScrollRow = 0
      state = getBufferState(result); // Assign to the existing `state` variable（既存の state 変数に代入する。）
      expect(state.visualScrollRow).toBe(0);
      expect(state.allVisualLines).toEqual(['l1', 'l2', 'l3', 'l4', 'l5']);
      expect(state.viewportVisualLines).toEqual(['l1', 'l2', 'l3']);
      expect(state.visualCursor).toEqual([0, 0]);
    });

    // 【補足】空白の無い長い 1 行は幅 10 で強制的に折り返される（hard wrap）。高さ 1 のビューポートで
    // 2 行目の先頭から左へ移動すると、1 行目の末尾へ移り、表示もスクロールすることを確認する。
    it('moves left across a hard-wrapped single-line boundary', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: '1234567890ABCDE',
          initialCursorOffset: 10,
          viewport: { width: 10, height: 1 },
          isValidPath: () => false,
        }),
      );

      expect(getBufferState(result).viewportVisualLines).toEqual(['ABCDE']);

      act(() => result.current.move('left'));

      const state = getBufferState(result);
      expect(state.cursor).toEqual([0, 9]);
      expect(state.visualCursor).toEqual([0, 9]);
      expect(state.viewportVisualLines).toEqual(['1234567890']);
    });
  });

  // 【補足】フック経由の undo/redo で、テキストとカーソル位置が正しく戻る/進むことを確認する。
  describe('Undo/Redo', () => {
    it('should undo and redo an insert operation', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      act(() => result.current.insert('a'));
      expect(getBufferState(result).text).toBe('a');

      act(() => result.current.undo());
      expect(getBufferState(result).text).toBe('');
      expect(getBufferState(result).cursor).toEqual([0, 0]);

      act(() => result.current.redo());
      expect(getBufferState(result).text).toBe('a');
      expect(getBufferState(result).cursor).toEqual([0, 1]);
    });

    it('should undo and redo a newline operation', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'test',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.move('end'));
      act(() => result.current.newline());
      expect(getBufferState(result).text).toBe('test\n');

      act(() => result.current.undo());
      expect(getBufferState(result).text).toBe('test');
      expect(getBufferState(result).cursor).toEqual([0, 4]);

      act(() => result.current.redo());
      expect(getBufferState(result).text).toBe('test\n');
      expect(getBufferState(result).cursor).toEqual([1, 0]);
    });
  });

  // 【補足】マルチバイト文字（中国語・絵文字）がカーソル移動・削除で 1 文字単位として扱われることを確認する。
  // 絵文字 '🐶' は UTF-16 ではサロゲートペア（2 code unit）だが、コードポイント単位で 1 文字。
  describe('Unicode Handling', () => {
    it('insert: should correctly handle multi-byte unicode characters', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      act(() => result.current.insert('你好'));
      const state = getBufferState(result);
      expect(state.text).toBe('你好');
      expect(state.cursor).toEqual([0, 2]); // Cursor is 2 (char count) （カーソルは 2（文字数））
      expect(state.visualCursor).toEqual([0, 2]);
    });

    it('backspace: should correctly delete multi-byte unicode characters', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: '你好',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.move('end')); // cursor at [0,2] （カーソルは [0,2]）
      act(() => result.current.backspace()); // delete '好' （'好' を削除）
      let state = getBufferState(result);
      expect(state.text).toBe('你');
      expect(state.cursor).toEqual([0, 1]);

      act(() => result.current.backspace()); // delete '你' （'你' を削除）
      state = getBufferState(result);
      expect(state.text).toBe('');
      expect(state.cursor).toEqual([0, 0]);
    });

    it('move: left/right should treat multi-byte chars as single units for visual cursor', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: '🐶🐱',
          viewport: { width: 5, height: 1 },
          isValidPath: () => false,
        }),
      );
      // Initial: visualCursor [0,0]
      // 初期状態: visualCursor は [0,0]
      act(() => result.current.move('right')); // visualCursor [0,1] (after 🐶) （表示カーソル [0,1]（🐶 の後ろ））
      let state = getBufferState(result);
      expect(state.cursor).toEqual([0, 1]);
      expect(state.visualCursor).toEqual([0, 1]);

      act(() => result.current.move('right')); // visualCursor [0,2] (after 🐱) （表示カーソル [0,2]（🐱 の後ろ））
      state = getBufferState(result);
      expect(state.cursor).toEqual([0, 2]);
      expect(state.visualCursor).toEqual([0, 2]);

      act(() => result.current.move('left')); // visualCursor [0,1] (before 🐱 / after 🐶) （表示カーソル [0,1]（🐱 の前 / 🐶 の後ろ））
      state = getBufferState(result);
      expect(state.cursor).toEqual([0, 1]);
      expect(state.visualCursor).toEqual([0, 1]);
    });
  });

  // 【補足】handleInput: キー入力イベント（Key オブジェクト: name / ctrl / meta / shift / paste / sequence）を
  // 受け取り、対応する編集操作に振り分ける。KeypressContext から届く生のキー入力を処理する入口。
  // sequence は端末から実際に届いたバイト列（例: Enter は '\r'、Backspace は '\x7f'、左矢印は '\x1b[D'）。
  describe('handleInput', () => {
    it('should insert printable characters', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      act(() =>
        result.current.handleInput({
          name: 'h',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: 'h',
        }),
      );
      act(() =>
        result.current.handleInput({
          name: 'i',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: 'i',
        }),
      );
      expect(getBufferState(result).text).toBe('hi');
    });

    it('should handle "Enter" key as newline', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      act(() =>
        result.current.handleInput({
          name: 'return',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: '\r',
        }),
      );
      expect(getBufferState(result).lines).toEqual(['', '']);
    });

    it('should handle "Backspace" key', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'a',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.move('end'));
      act(() =>
        result.current.handleInput({
          name: 'backspace',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: '\x7f',
        }),
      );
      expect(getBufferState(result).text).toBe('');
    });

    // 【補足】1 回の act() 内で連続して handleInput を呼んでも、各呼び出しが直前の更新結果を基に処理されることを確認する
    // （古い状態を参照する「stale closure」問題が起きていないか）。
    it('should handle multiple delete characters in one input', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'abcde',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.move('end')); // cursor at the end （カーソルを末尾へ）
      expect(getBufferState(result).cursor).toEqual([0, 5]);

      act(() => {
        result.current.handleInput({
          name: 'backspace',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: '\x7f',
        });
        result.current.handleInput({
          name: 'backspace',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: '\x7f',
        });
        result.current.handleInput({
          name: 'backspace',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: '\x7f',
        });
      });
      expect(getBufferState(result).text).toBe('ab');
      expect(getBufferState(result).cursor).toEqual([0, 2]);
    });

    // 【補足】insert に DEL 文字（'\x7f'）が含まれていたら、挿入ではなく 1 文字削除として扱うことを確認する。
    // 端末によっては高速なキー入力がまとめて 1 つの文字列で届くため。
    it('should handle inserts that contain delete characters', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'abcde',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.move('end')); // cursor at the end （カーソルを末尾へ）
      expect(getBufferState(result).cursor).toEqual([0, 5]);

      act(() => {
        result.current.insert('\x7f\x7f\x7f');
      });
      expect(getBufferState(result).text).toBe('ab');
      expect(getBufferState(result).cursor).toEqual([0, 2]);
    });

    it('should handle inserts with a mix of regular and delete characters', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'abcde',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.move('end')); // cursor at the end （カーソルを末尾へ）
      expect(getBufferState(result).cursor).toEqual([0, 5]);

      act(() => {
        result.current.insert('\x7fI\x7f\x7fNEW');
      });
      expect(getBufferState(result).text).toBe('abcNEW');
      expect(getBufferState(result).cursor).toEqual([0, 6]);
    });

    it('should handle arrow keys for movement', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'ab',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.move('end')); // cursor [0,2] （カーソルは [0,2]）
      act(() =>
        result.current.handleInput({
          name: 'left',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: '\x1b[D',
        }),
      ); // cursor [0,1] （カーソルは [0,1]）
      expect(getBufferState(result).cursor).toEqual([0, 1]);
      act(() =>
        result.current.handleInput({
          name: 'right',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: '\x1b[C',
        }),
      ); // cursor [0,2] （カーソルは [0,2]）
      expect(getBufferState(result).cursor).toEqual([0, 2]);
    });

    // 【補足】貼り付けテキストに含まれる ANSI エスケープシーケンス（色付けなど '\x1B[31m'）を取り除くことを確認する。
    it('should strip ANSI escape codes when pasting text', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      const textWithAnsi = '\x1B[31mHello\x1B[0m \x1B[32mWorld\x1B[0m';
      // Simulate pasting by calling handleInput with a string longer than 1 char
      //
      // 日本語
      // handleInput に 1 文字より長い文字列を渡し、貼り付けを模擬する。
      act(() =>
        result.current.handleInput({
          name: '',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: textWithAnsi,
        }),
      );
      expect(getBufferState(result).text).toBe('Hello World');
    });

    it('should handle VSCode terminal Shift+Enter as newline', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      act(() =>
        result.current.handleInput({
          name: 'return',
          ctrl: false,
          meta: false,
          shift: true,
          paste: false,
          sequence: '\r',
        }),
      ); // Simulates Shift+Enter in VSCode terminal（VS Code の端末での Shift+Enter を模擬する。）
      expect(getBufferState(result).lines).toEqual(['', '']);
    });

    // 【補足】長文を 3 回続けて貼り付けても内容が欠けず、カーソルが末尾にあることを確認する。
    it('should correctly handle repeated pasting of long text', () => {
      const longText = `not only five centuries, but also the leap into electronic typesetting, remaining essentially unchanged. It was popularised in the 1960s with the release of Letraset sheets containing Lorem Ipsum passages, and more recently with desktop publishing software like Aldus PageMaker including versions of Lorem Ipsum.

Why do we use it?
It is a long established fact that a reader will be distracted by the readable content of a page when looking at its layout. The point of using Lorem Ipsum is that it has a more-or-less normal distribution of letters, as opposed to using 'Content here, content here', making it look like readable English. Many desktop publishing packages and web page editors now use Lorem Ipsum as their default model text, and a search for 'lorem ipsum' will uncover many web sites still in their infancy. Various versions have evolved over the years, sometimes by accident, sometimes on purpose (injected humour and the like).

Where does it come from?
Contrary to popular belief, Lorem Ipsum is not simply random text. It has roots in a piece of classical Latin literature from 45 BC, making it over 2000 years old. Richard McClintock, a Latin professor at Hampden-Sydney College in Virginia, looked up one of the more obscure Latin words, consectetur, from a Lore
`;
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );

      // Simulate pasting the long text multiple times
      //
      // 日本語
      // 長いテキストを繰り返し貼り付ける操作を模擬する。
      act(() => {
        result.current.insert(longText, { paste: true });
        result.current.insert(longText, { paste: true });
        result.current.insert(longText, { paste: true });
      });

      const state = getBufferState(result);
      // Check that the text is the result of three concatenations.
      // テキストが 3 回連結した結果になっていることを確認する。
      expect(state.lines).toStrictEqual(
        (longText + longText + longText).split('\n'),
      );
      const expectedCursorPos = offsetToLogicalPos(
        state.text,
        state.text.length,
      );
      expect(state.cursor).toEqual(expectedCursorPos);
    });
  });

  // More tests would be needed for:
  // - setText, replaceRange
  // - deleteWordLeft, deleteWordRight
  // - More complex undo/redo scenarios
  // - Selection and clipboard (copy/paste) - might need clipboard API mocks or internal state check
  // - openInExternalEditor (heavy mocking of fs, child_process, os)
  // - All edge cases for visual scrolling and wrapping with different viewport sizes and text content.
  //
  // 日本語
  // さらに必要なテスト:
  // - setText、replaceRange
  // - deleteWordLeft、deleteWordRight
  // - より複雑な undo/redo のシナリオ
  // - 選択範囲とクリップボード（コピー/貼り付け）— クリップボード API のモックか内部状態の確認が必要かもしれない
  // - openInExternalEditor（fs、child_process、os の大がかりなモックが必要）
  // - さまざまなビューポートサイズとテキスト内容での、表示スクロールと折り返しのあらゆる境界ケース
  // 【補足】このコメントは古い TODO。replaceRange はすぐ下、openInExternalEditor は
  // text-buffer-external-editor.test.ts、単語削除は上の textBufferReducer のテストで既にカバーされている。

  // 【補足】replaceRange(startRow, startCol, endRow, endCol, text): 指定範囲を text で置き換え、カーソルを置換後の末尾へ移す。
  // 補完（@ ファイル名やスラッシュコマンドの候補確定）で、入力途中の語を候補に差し替える際に使われる。
  // 範囲が逆転している（start > end）場合は何もしない。
  describe('replaceRange', () => {
    it('should replace a single-line range with single-line text', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: '@pac',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.replaceRange(0, 1, 0, 4, 'packages'));
      const state = getBufferState(result);
      expect(state.text).toBe('@packages');
      expect(state.cursor).toEqual([0, 9]); // cursor after 'typescript' （カーソルは置換後の末尾。【注意: 実装との差異】実際は 'typescript' ではなく 'packages' の後ろ）
    });

    it('should replace a multi-line range with single-line text', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'hello\nworld\nagain',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.replaceRange(0, 2, 1, 3, ' new ')); // replace 'llo\nwor' with ' new '（「llo\nwor」を「 new 」に置き換える。）
      const state = getBufferState(result);
      expect(state.text).toBe('he new ld\nagain');
      expect(state.cursor).toEqual([0, 7]); // cursor after ' new ' （カーソルは ' new ' の後ろ）
    });

    it('should delete a range when replacing with an empty string', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'hello world',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.replaceRange(0, 5, 0, 11, '')); // delete ' world' （' world' を削除）
      const state = getBufferState(result);
      expect(state.text).toBe('hello');
      expect(state.cursor).toEqual([0, 5]);
    });

    it('should handle replacing at the beginning of the text', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'world',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.replaceRange(0, 0, 0, 0, 'hello '));
      const state = getBufferState(result);
      expect(state.text).toBe('hello world');
      expect(state.cursor).toEqual([0, 6]);
    });

    it('should handle replacing at the end of the text', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'hello',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.replaceRange(0, 5, 0, 5, ' world'));
      const state = getBufferState(result);
      expect(state.text).toBe('hello world');
      expect(state.cursor).toEqual([0, 11]);
    });

    it('should handle replacing the entire buffer content', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'old text',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.replaceRange(0, 0, 0, 8, 'new text'));
      const state = getBufferState(result);
      expect(state.text).toBe('new text');
      expect(state.cursor).toEqual([0, 8]);
    });

    it('should correctly replace with unicode characters', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'hello *** world',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.replaceRange(0, 6, 0, 9, '你好'));
      const state = getBufferState(result);
      expect(state.text).toBe('hello 你好 world');
      expect(state.cursor).toEqual([0, 8]); // after '你好' （'你好' の後ろ）
    });

    it('should handle invalid range by returning false and not changing text', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'test',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => {
        result.current.replaceRange(0, 5, 0, 3, 'fail'); // startCol > endCol in same line（同じ行内で startCol が endCol を上回る。）
      });

      expect(getBufferState(result).text).toBe('test');

      act(() => {
        result.current.replaceRange(1, 0, 0, 0, 'fail'); // startRow > endRow （startRow が endRow を上回る）
      });
      expect(getBufferState(result).text).toBe('test');
    });

    it('replaceRange: multiple lines with a single character', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'first\nsecond\nthird',
          viewport,
          isValidPath: () => false,
        }),
      );
      act(() => result.current.replaceRange(0, 2, 2, 3, 'X')); // Replace 'rst\nsecond\nthi' （'rst\nsecond\nthi' を置き換える）
      const state = getBufferState(result);
      expect(state.text).toBe('fiXrd');
      expect(state.cursor).toEqual([0, 3]); // After 'X' （'X' の後ろ）
    });

    it('should replace a single-line range with multi-line text', () => {
      const { result } = renderHook(() =>
        useTextBuffer({
          initialText: 'one two three',
          viewport,
          isValidPath: () => false,
        }),
      );
      // Replace "two" with "new\nline"
      //
      // 日本語
      // 「two」を「new\nline」に置き換える。
      act(() => result.current.replaceRange(0, 4, 0, 7, 'new\nline'));
      const state = getBufferState(result);
      expect(state.lines).toEqual(['one new', 'line three']);
      expect(state.text).toBe('one new\nline three');
      expect(state.cursor).toEqual([1, 4]); // cursor after 'line' （カーソルは 'line' の後ろ）
    });
  });

  // 【補足】入力のサニタイズ（無害化）: 端末から届いた入力に含まれる ANSI エスケープシーケンスや
  // 制御文字（BEL・BS・VT・FF など）を取り除き、改行・通常文字・絵文字は残すことを確認する。
  // 制御文字がバッファに残ると、端末表示が崩れたり LLM へのプロンプトに不要な文字が混入したりする。
  // 5000 文字を超える大きな入力は別経路で処理されるため、そちらでも同様に除去されることを確認している。
  describe('Input Sanitization', () => {
    it('should strip ANSI escape codes from input', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      const textWithAnsi = '\x1B[31mHello\x1B[0m \x1B[32mWorld\x1B[0m';
      act(() =>
        result.current.handleInput({
          name: '',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: textWithAnsi,
        }),
      );
      expect(getBufferState(result).text).toBe('Hello World');
    });

    it('should strip control characters from input', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      const textWithControlChars = 'H\x07e\x08l\x0Bl\x0Co'; // BELL, BACKSPACE, VT, FF （BEL（ベル）、BS（後退）、VT（垂直タブ）、FF（改ページ））
      act(() =>
        result.current.handleInput({
          name: '',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: textWithControlChars,
        }),
      );
      expect(getBufferState(result).text).toBe('Hello');
    });

    it('should strip mixed ANSI and control characters from input', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      const textWithMixed = '\u001B[4mH\u001B[0mello';
      act(() =>
        result.current.handleInput({
          name: '',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: textWithMixed,
        }),
      );
      expect(getBufferState(result).text).toBe('Hello');
    });

    it('should not strip standard characters or newlines', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      const validText = 'Hello World\nThis is a test.';
      act(() =>
        result.current.handleInput({
          name: '',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: validText,
        }),
      );
      expect(getBufferState(result).text).toBe(validText);
    });

    it('should sanitize pasted text via handleInput', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      const pastedText = '\u001B[4mPasted\u001B[4m Text';
      act(() =>
        result.current.handleInput({
          name: '',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: pastedText,
        }),
      );
      expect(getBufferState(result).text).toBe('Pasted Text');
    });

    it('should sanitize large text (>5000 chars) and strip unsafe characters', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      const unsafeChars = '\x07\x08\x0B\x0C';
      const largeTextWithUnsafe =
        'safe text'.repeat(600) + unsafeChars + 'more safe text';

      expect(largeTextWithUnsafe.length).toBeGreaterThan(5000);

      act(() =>
        result.current.handleInput({
          name: '',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: largeTextWithUnsafe,
        }),
      );

      const resultText = getBufferState(result).text;
      expect(resultText).not.toContain('\x07');
      expect(resultText).not.toContain('\x08');
      expect(resultText).not.toContain('\x0B');
      expect(resultText).not.toContain('\x0C');
      expect(resultText).toContain('safe text');
      expect(resultText).toContain('more safe text');
    });

    it('should sanitize large ANSI text (>5000 chars) and strip escape codes', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      const largeTextWithAnsi =
        '\x1B[31m' +
        'red text'.repeat(800) +
        '\x1B[0m' +
        '\x1B[32m' +
        'green text'.repeat(200) +
        '\x1B[0m';

      expect(largeTextWithAnsi.length).toBeGreaterThan(5000);

      act(() =>
        result.current.handleInput({
          name: '',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: largeTextWithAnsi,
        }),
      );

      const resultText = getBufferState(result).text;
      expect(resultText).not.toContain('\x1B[31m');
      expect(resultText).not.toContain('\x1B[32m');
      expect(resultText).not.toContain('\x1B[0m');
      expect(resultText).toContain('red text');
      expect(resultText).toContain('green text');
    });

    it('should not strip popular emojis', () => {
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath: () => false }),
      );
      const emojis = '🐍🐳🦀🦄';
      act(() =>
        result.current.handleInput({
          name: '',
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          sequence: emojis,
        }),
      );
      expect(getBufferState(result).text).toBe(emojis);
    });
  });

  // 【補足】外部ライブラリ strip-ansi 自体の基本動作の確認（サニタイズ処理の前提となる挙動）。
  describe('stripAnsi', () => {
    it('should correctly strip ANSI escape codes', () => {
      const textWithAnsi = '\x1B[31mHello\x1B[0m World';
      expect(stripAnsi(textWithAnsi)).toBe('Hello World');
    });

    it('should handle multiple ANSI codes', () => {
      const textWithMultipleAnsi = '\x1B[1m\x1B[34mBold Blue\x1B[0m Text';
      expect(stripAnsi(textWithMultipleAnsi)).toBe('Bold Blue Text');
    });

    it('should not modify text without ANSI codes', () => {
      const plainText = 'Plain text';
      expect(stripAnsi(plainText)).toBe('Plain text');
    });

    it('should handle empty string', () => {
      expect(stripAnsi('')).toBe('');
    });
  });

  // 【補足】メモ化（memoization）: フックが返す関数（insert など）は useCallback により再レンダー間で同じ参照を保つ。
  // 参照が毎回変わると、それを依存配列に持つ子コンポーネントの effect が無駄に再実行されるため。
  // 一方で、古い参照を呼んでも最新の状態に対して動作する（stale closure にならない）ことも確認する。
  describe('Memoization', () => {
    it('should keep action references stable across re-renders', () => {
      // We pass a stable `isValidPath` so that callbacks that depend on it
      // are not recreated on every render.
      //
      // 日本語
      // 安定した（毎回同じ参照の）`isValidPath` を渡し、それに依存するコールバックが
      // 再レンダーのたびに作り直されないようにする。
      const isValidPath = () => false;
      const { result, rerender } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath }),
      );

      const initialInsert = result.current.insert;
      const initialBackspace = result.current.backspace;
      const initialMove = result.current.move;
      const initialHandleInput = result.current.handleInput;

      rerender();

      expect(result.current.insert).toBe(initialInsert);
      expect(result.current.backspace).toBe(initialBackspace);
      expect(result.current.move).toBe(initialMove);
      expect(result.current.handleInput).toBe(initialHandleInput);
    });

    it('should have memoized actions that operate on the latest state', () => {
      const isValidPath = () => false;
      const { result } = renderHook(() =>
        useTextBuffer({ viewport, isValidPath }),
      );

      // Store a reference to the memoized insert function.
      //
      // 日本語
      // メモ化した insert 関数への参照を保存する。
      const memoizedInsert = result.current.insert;

      // Update the buffer state.
      // バッファの状態を更新する。
      act(() => {
        result.current.insert('hello');
      });
      expect(getBufferState(result).text).toBe('hello');

      // Now, call the original memoized function reference.
      //
      // 日本語
      // 先に保存しておいた、メモ化した関数の参照を呼び出す。
      act(() => {
        memoizedInsert(' world');
      });

      // It should have operated on the updated state.
      //
      // 日本語
      // 更新後の状態に対して処理されたこと。
      expect(getBufferState(result).text).toBe('hello world');
    });
  });
});

// 【補足】offsetToLogicalPos(text, offset): テキスト全体の先頭からの文字オフセット（コードポイント単位）を
// [行, 列] の論理座標に変換する純粋関数。範囲外のオフセットは末尾に丸められる。
// 初期カーソル位置（initialCursorOffset）の解釈などに使われる。
describe('offsetToLogicalPos', () => {
  it('should return [0,0] for offset 0', () => {
    expect(offsetToLogicalPos('any text', 0)).toEqual([0, 0]);
  });

  it('should handle single line text', () => {
    const text = 'hello';
    expect(offsetToLogicalPos(text, 0)).toEqual([0, 0]); // Start （先頭）
    expect(offsetToLogicalPos(text, 2)).toEqual([0, 2]); // Middle 'l' （中央の 'l'）
    expect(offsetToLogicalPos(text, 5)).toEqual([0, 5]); // End （末尾）
    expect(offsetToLogicalPos(text, 10)).toEqual([0, 5]); // Beyond end （末尾を超える）
  });

  it('should handle multi-line text', () => {
    const text = 'hello\nworld\n123';
    // "hello" (5) + \n (1) + "world" (5) + \n (1) + "123" (3)
    // h e l l o \n w o r l d \n 1 2 3
    // 0 1 2 3 4  5  6 7 8 9 0  1  2 3 4
    //
    // 日本語
    // "hello"(5) + \n(1) + "world"(5) + \n(1) + "123"(3)。上の 2 行は各文字とそのオフセットの対応表
    // （オフセットの 10 以降は下 1 桁だけを表示している）。
    // Line 0: "hello" (length 5)
    // 行 0 は "hello"（長さ 5）
    expect(offsetToLogicalPos(text, 0)).toEqual([0, 0]); // Start of 'hello' （'hello' の先頭）
    expect(offsetToLogicalPos(text, 3)).toEqual([0, 3]); // 'l' in 'hello' （'hello' の 'l'）
    expect(offsetToLogicalPos(text, 5)).toEqual([0, 5]); // End of 'hello' (before \n) （'hello' の末尾（\n の前））

    // Line 1: "world" (length 5)
    // 行 1 は "world"（長さ 5）
    expect(offsetToLogicalPos(text, 6)).toEqual([1, 0]); // Start of 'world' (after \n) （'world' の先頭（\n の後））
    expect(offsetToLogicalPos(text, 8)).toEqual([1, 2]); // 'r' in 'world' （'world' の 'r'）
    expect(offsetToLogicalPos(text, 11)).toEqual([1, 5]); // End of 'world' (before \n) （'world' の末尾（\n の前））

    // Line 2: "123" (length 3)
    // 行 2 は "123"（長さ 3）
    expect(offsetToLogicalPos(text, 12)).toEqual([2, 0]); // Start of '123' (after \n) （'123' の先頭（\n の後））
    expect(offsetToLogicalPos(text, 13)).toEqual([2, 1]); // '2' in '123' （'123' の '2'）
    expect(offsetToLogicalPos(text, 15)).toEqual([2, 3]); // End of '123' （'123' の末尾）
    expect(offsetToLogicalPos(text, 20)).toEqual([2, 3]); // Beyond end of text （テキスト末尾を超える）
  });

  it('should handle empty lines', () => {
    const text = 'a\n\nc'; // "a" (1) + \n (1) + "" (0) + \n (1) + "c" (1) （"a"(1) + \n(1) + ""(0) + \n(1) + "c"(1)）
    expect(offsetToLogicalPos(text, 0)).toEqual([0, 0]); // 'a' （'a'）
    expect(offsetToLogicalPos(text, 1)).toEqual([0, 1]); // End of 'a' （'a' の末尾）
    expect(offsetToLogicalPos(text, 2)).toEqual([1, 0]); // Start of empty line （空行の先頭）
    expect(offsetToLogicalPos(text, 3)).toEqual([2, 0]); // Start of 'c' （'c' の先頭）
    expect(offsetToLogicalPos(text, 4)).toEqual([2, 1]); // End of 'c' （'c' の末尾）
  });

  it('should handle text ending with a newline', () => {
    const text = 'hello\n'; // "hello" (5) + \n (1) （"hello" の 5 文字と \n の 1 文字）
    expect(offsetToLogicalPos(text, 5)).toEqual([0, 5]); // End of 'hello' （'hello' の末尾）
    expect(offsetToLogicalPos(text, 6)).toEqual([1, 0]); // Position on the new empty line after （後ろに続く新しい空行上の位置）

    expect(offsetToLogicalPos(text, 7)).toEqual([1, 0]); // Still on the new empty line （依然として新しい空行上）
  });

  it('should handle text starting with a newline', () => {
    const text = '\nhello'; // "" (0) + \n (1) + "hello" (5) （空文字列、\n の 1 文字、"hello" の 5 文字）
    expect(offsetToLogicalPos(text, 0)).toEqual([0, 0]); // Start of first empty line （最初の空行の先頭）
    expect(offsetToLogicalPos(text, 1)).toEqual([1, 0]); // Start of 'hello' （'hello' の先頭）
    expect(offsetToLogicalPos(text, 3)).toEqual([1, 2]); // 'l' in 'hello' （'hello' の 'l'）
  });

  it('should handle empty string input', () => {
    expect(offsetToLogicalPos('', 0)).toEqual([0, 0]);
    expect(offsetToLogicalPos('', 5)).toEqual([0, 0]);
  });

  it('should handle multi-byte unicode characters correctly', () => {
    const text = '你好\n世界'; // "你好" (2 chars) + \n (1) + "世界" (2 chars) （"你好"(2 文字) + \n(1) + "世界"(2 文字)）
    // Total "code points" for offset calculation: 2 + 1 + 2 = 5
    // オフセット計算上のコードポイント数の合計: 2 + 1 + 2 = 5
    expect(offsetToLogicalPos(text, 0)).toEqual([0, 0]); // Start of '你好' （'你好' の先頭）
    expect(offsetToLogicalPos(text, 1)).toEqual([0, 1]); // After '你', before '好' （'你' の後、'好' の前）
    expect(offsetToLogicalPos(text, 2)).toEqual([0, 2]); // End of '你好' （'你好' の末尾）
    expect(offsetToLogicalPos(text, 3)).toEqual([1, 0]); // Start of '世界' （'世界' の先頭）
    expect(offsetToLogicalPos(text, 4)).toEqual([1, 1]); // After '世', before '界' （'世' の後、'界' の前）
    expect(offsetToLogicalPos(text, 5)).toEqual([1, 2]); // End of '世界' （'世界' の末尾）
    expect(offsetToLogicalPos(text, 6)).toEqual([1, 2]); // Beyond end （末尾を超える）
  });

  it('should handle offset exactly at newline character', () => {
    const text = 'abc\ndef';
    // a b c \n d e f
    // 0 1 2  3  4 5 6
    // 各文字（上段）とそのオフセット（下段）の対応
    expect(offsetToLogicalPos(text, 3)).toEqual([0, 3]); // End of 'abc' （'abc' の末尾）
    // The next character is the newline, so an offset of 4 means the start of the next line.
    // 次の文字は改行なので、オフセット 4 は次の行の先頭を意味する。
    expect(offsetToLogicalPos(text, 4)).toEqual([1, 0]); // Start of 'def' （'def' の先頭）
  });

  it('should handle offset in the middle of a multi-byte character (should place at start of that char)', () => {
    // This scenario is tricky as "offset" is usually character-based.
    // Assuming cpLen and related logic handles this by treating multi-byte as one unit.
    // The current implementation of offsetToLogicalPos uses cpLen, so it should be code-point aware.
    //
    // 日本語
    // 「オフセット」は通常文字単位なので、このシナリオは扱いが難しい。
    // cpLen とその関連ロジックがマルチバイト文字を 1 単位として扱うことを前提としている。
    // 現在の offsetToLogicalPos の実装は cpLen を使うので、コードポイントを意識した動作になるはず。
    // 【補足】'🐶' は UTF-16 では 2 code unit だが、コードポイント単位なので文字の「途中」は存在しない。
    const text = '🐶🐱'; // 2 code points （2 コードポイント）
    expect(offsetToLogicalPos(text, 0)).toEqual([0, 0]);
    expect(offsetToLogicalPos(text, 1)).toEqual([0, 1]); // After 🐶 （🐶 の後ろ）
    expect(offsetToLogicalPos(text, 2)).toEqual([0, 2]); // After 🐱 （🐱 の後ろ）
  });
});

// 【補足】logicalPosToOffset(lines, row, col): offsetToLogicalPos の逆変換。[行, 列] を先頭からのオフセットに変換する。
// 範囲外の行・列は最終行・行末に丸められる。
describe('logicalPosToOffset', () => {
  it('should convert row/col position to offset correctly', () => {
    const lines = ['hello', 'world', '123'];

    // Line 0: "hello" (5 chars)
    // 行 0 は "hello"（5 文字）
    expect(logicalPosToOffset(lines, 0, 0)).toBe(0); // Start of 'hello' （'hello' の先頭）
    expect(logicalPosToOffset(lines, 0, 3)).toBe(3); // 'l' in 'hello' （'hello' の 'l'）
    expect(logicalPosToOffset(lines, 0, 5)).toBe(5); // End of 'hello' （'hello' の末尾）

    // Line 1: "world" (5 chars), offset starts at 6 (5 + 1 for newline)
    //
    // 日本語
    // 行 1 は「world」の 5 文字。開始オフセットは 6（前の 5 文字と改行 1 文字）。
    expect(logicalPosToOffset(lines, 1, 0)).toBe(6); // Start of 'world' （'world' の先頭）
    expect(logicalPosToOffset(lines, 1, 2)).toBe(8); // 'r' in 'world' （'world' の 'r'）
    expect(logicalPosToOffset(lines, 1, 5)).toBe(11); // End of 'world' （'world' の末尾）

    // Line 2: "123" (3 chars), offset starts at 12 (5 + 1 + 5 + 1)
    //
    // 日本語
    // 行 2 は「123」の 3 文字。開始オフセットは 12（5 + 1 + 5 + 1）。
    expect(logicalPosToOffset(lines, 2, 0)).toBe(12); // Start of '123' （'123' の先頭）
    expect(logicalPosToOffset(lines, 2, 1)).toBe(13); // '2' in '123' （'123' の '2'）
    expect(logicalPosToOffset(lines, 2, 3)).toBe(15); // End of '123' （'123' の末尾）
  });

  it('should handle empty lines', () => {
    const lines = ['a', '', 'c'];

    expect(logicalPosToOffset(lines, 0, 0)).toBe(0); // 'a' （'a'）
    expect(logicalPosToOffset(lines, 0, 1)).toBe(1); // End of 'a' （'a' の末尾）
    expect(logicalPosToOffset(lines, 1, 0)).toBe(2); // Empty line （空行の位置）
    expect(logicalPosToOffset(lines, 2, 0)).toBe(3); // 'c' （'c'）
    expect(logicalPosToOffset(lines, 2, 1)).toBe(4); // End of 'c' （'c' の末尾）
  });

  it('should handle single empty line', () => {
    const lines = [''];

    expect(logicalPosToOffset(lines, 0, 0)).toBe(0);
  });

  it('should be inverse of offsetToLogicalPos', () => {
    const lines = ['hello', 'world', '123'];
    const text = lines.join('\n');

    // Test round-trip conversion
    // 往復変換（offset → [行, 列] → offset）で元に戻ることを検証する
    for (let offset = 0; offset <= text.length; offset++) {
      const [row, col] = offsetToLogicalPos(text, offset);
      const convertedOffset = logicalPosToOffset(lines, row, col);
      expect(convertedOffset).toBe(offset);
    }
  });

  it('should handle out-of-bounds positions', () => {
    const lines = ['hello'];

    // Beyond end of line
    // 行末を超える位置
    expect(logicalPosToOffset(lines, 0, 10)).toBe(5); // Clamps to end of line（行末に収める。）

    // Beyond array bounds - should clamp to the last line
    //
    // 日本語
    // 配列の範囲外なら最終行に収めること。
    expect(logicalPosToOffset(lines, 5, 0)).toBe(0); // Clamps to start of last line (row 0)（最終行の先頭（行 0）に収める。）
    expect(logicalPosToOffset(lines, 5, 10)).toBe(5); // Clamps to end of last line（最終行の末尾に収める。）
  });
});

// 【補足】vim モード（設定で有効化）の操作をリデューサーで直接検証する。vim_delete_line は 'dd'（count 付きなら '3dd' など）に相当し、
// カーソル行から count 行を削除する。最後の 1 行は内容だけ消して行を残す、全行削除後も貼り付けが正しく動く、などの境界を確認する。
// 【補足】initialState に visualLines / viewport などリデューサーの状態型に無いフィールドが含まれるが、
// 【推測】古い状態型の名残で、テストの結果には影響しない。
describe('textBufferReducer vim operations', () => {
  describe('vim_delete_line', () => {
    it('should delete a single line including newline in multi-line text', () => {
      const initialState: TextBufferState = {
        lines: ['line1', 'line2', 'line3'],
        cursorRow: 1,
        cursorCol: 2,
        preferredCol: null,
        visualLines: [['line1'], ['line2'], ['line3']],
        visualScrollRow: 0,
        visualCursor: { row: 1, col: 2 },
        viewport: { width: 10, height: 5 },
        undoStack: [],
        redoStack: [],
      };

      const action: TextBufferAction = {
        type: 'vim_delete_line',
        payload: { count: 1 },
      };

      const result = textBufferReducer(initialState, action);
      expect(result).toHaveOnlyValidCharacters();

      // After deleting line2, we should have line1 and line3, with cursor on line3 (now at index 1)
      //
      // 日本語
      // line2 の削除後は line1 と line3 が残り、カーソルは line3（新しいインデックス 1）にあること。
      expect(result.lines).toEqual(['line1', 'line3']);
      expect(result.cursorRow).toBe(1);
      expect(result.cursorCol).toBe(0);
    });

    it('should delete multiple lines when count > 1', () => {
      const initialState: TextBufferState = {
        lines: ['line1', 'line2', 'line3', 'line4'],
        cursorRow: 1,
        cursorCol: 0,
        preferredCol: null,
        visualLines: [['line1'], ['line2'], ['line3'], ['line4']],
        visualScrollRow: 0,
        visualCursor: { row: 1, col: 0 },
        viewport: { width: 10, height: 5 },
        undoStack: [],
        redoStack: [],
      };

      const action: TextBufferAction = {
        type: 'vim_delete_line',
        payload: { count: 2 },
      };

      const result = textBufferReducer(initialState, action);
      expect(result).toHaveOnlyValidCharacters();

      // Should delete line2 and line3, leaving line1 and line4
      //
      // 日本語
      // line2 と line3 を削除し、line1 と line4 が残ること。
      expect(result.lines).toEqual(['line1', 'line4']);
      expect(result.cursorRow).toBe(1);
      expect(result.cursorCol).toBe(0);
    });

    it('should clear single line content when only one line exists', () => {
      const initialState: TextBufferState = {
        lines: ['only line'],
        cursorRow: 0,
        cursorCol: 5,
        preferredCol: null,
        visualLines: [['only line']],
        visualScrollRow: 0,
        visualCursor: { row: 0, col: 5 },
        viewport: { width: 10, height: 5 },
        undoStack: [],
        redoStack: [],
      };

      const action: TextBufferAction = {
        type: 'vim_delete_line',
        payload: { count: 1 },
      };

      const result = textBufferReducer(initialState, action);
      expect(result).toHaveOnlyValidCharacters();

      // Should clear the line content but keep the line
      //
      // 日本語
      // 行の内容を消しても、行自体は残ること。
      expect(result.lines).toEqual(['']);
      expect(result.cursorRow).toBe(0);
      expect(result.cursorCol).toBe(0);
    });

    it('should handle deleting the last line properly', () => {
      const initialState: TextBufferState = {
        lines: ['line1', 'line2'],
        cursorRow: 1,
        cursorCol: 0,
        preferredCol: null,
        visualLines: [['line1'], ['line2']],
        visualScrollRow: 0,
        visualCursor: { row: 1, col: 0 },
        viewport: { width: 10, height: 5 },
        undoStack: [],
        redoStack: [],
      };

      const action: TextBufferAction = {
        type: 'vim_delete_line',
        payload: { count: 1 },
      };

      const result = textBufferReducer(initialState, action);
      expect(result).toHaveOnlyValidCharacters();

      // Should delete the last line completely, not leave empty line
      //
      // 日本語
      // 最終行は空行を残さず完全に削除すること。
      expect(result.lines).toEqual(['line1']);
      expect(result.cursorRow).toBe(0);
      expect(result.cursorCol).toBe(0);
    });

    it('should handle deleting all lines and maintain valid state for subsequent paste', () => {
      const initialState: TextBufferState = {
        lines: ['line1', 'line2', 'line3', 'line4'],
        cursorRow: 0,
        cursorCol: 0,
        preferredCol: null,
        visualLines: [['line1'], ['line2'], ['line3'], ['line4']],
        visualScrollRow: 0,
        visualCursor: { row: 0, col: 0 },
        viewport: { width: 10, height: 5 },
        undoStack: [],
        redoStack: [],
      };

      // Delete all 4 lines with 4dd
      // 4dd（vim で 4 行削除）で 4 行すべてを削除する
      const deleteAction: TextBufferAction = {
        type: 'vim_delete_line',
        payload: { count: 4 },
      };

      const afterDelete = textBufferReducer(initialState, deleteAction);
      expect(afterDelete).toHaveOnlyValidCharacters();

      // After deleting all lines, should have one empty line
      //
      // 日本語
      // 全行削除後に一つの空行が残ること。
      expect(afterDelete.lines).toEqual(['']);
      expect(afterDelete.cursorRow).toBe(0);
      expect(afterDelete.cursorCol).toBe(0);

      // Now paste multiline content - this should work correctly
      //
      // 日本語
      // 続けて複数行の内容を貼り付け、正しく動作することを確認する。
      const pasteAction: TextBufferAction = {
        type: 'insert',
        payload: 'new1\nnew2\nnew3\nnew4',
      };

      const afterPaste = textBufferReducer(afterDelete, pasteAction);
      expect(afterPaste).toHaveOnlyValidCharacters();

      // All lines including the first one should be present
      //
      // 日本語
      // 最初の行を含むすべての行が存在すること。
      expect(afterPaste.lines).toEqual(['new1', 'new2', 'new3', 'new4']);
      expect(afterPaste.cursorRow).toBe(3);
      expect(afterPaste.cursorCol).toBe(4);
    });
  });
});

// 【補足】Unicode を考慮した単語境界ヘルパー関数（findWordEndInLine / findNextWordStartInLine / isWordCharStrict）と
// cpLen の単体テスト。結合文字（基底文字 + アクセント記号の 2 コードポイントで 1 文字に見えるもの）や
// アラビア語・中国語などの非ラテン文字でも、単語の開始・終了位置を正しく求められることを確認する。
describe('Unicode helper functions', () => {
  describe('findWordEndInLine with Unicode', () => {
    it('should handle combining characters', () => {
      // café with combining accent
      // 結合文字のアクセント（e + U+0301）を使った café
      const cafeWithCombining = 'cafe\u0301';
      const result = findWordEndInLine(cafeWithCombining + ' test', 0);
      expect(result).toBe(3); // End of 'café' at base character 'e', not combining accent（「café」の末尾は結合アクセント記号ではなく、基底文字の e の位置。）
    });

    it('should handle precomposed characters with diacritics', () => {
      // café with precomposed é (U+00E9)
      // 合成済みの é（U+00E9）を使った café
      const cafePrecomposed = 'café';
      const result = findWordEndInLine(cafePrecomposed + ' test', 0);
      expect(result).toBe(3); // End of 'café' at precomposed character 'é'（「café」の末尾は合成済みの文字 é の位置。）
    });

    it('should return null when no word end found', () => {
      const result = findWordEndInLine('   ', 0);
      expect(result).toBeNull(); // No word end found in whitespace-only string string（空白だけの文字列には単語の末尾が見つからない。）
    });
  });

  describe('findNextWordStartInLine with Unicode', () => {
    it('should handle right-to-left text', () => {
      const result = findNextWordStartInLine('hello مرحبا world', 0);
      expect(result).toBe(6); // Start of Arabic word （アラビア語の単語の先頭）
    });

    it('should handle Chinese characters', () => {
      const result = findNextWordStartInLine('hello 你好 world', 0);
      expect(result).toBe(6); // Start of Chinese word （中国語の単語の先頭）
    });

    it('should return null at end of line', () => {
      const result = findNextWordStartInLine('hello', 10);
      expect(result).toBeNull();
    });

    it('should handle combining characters', () => {
      // café with combining accent + next word
      //
      // 日本語
      // 結合アクセント記号を使った café と後続の単語。
      const textWithCombining = 'cafe\u0301 test';
      const result = findNextWordStartInLine(textWithCombining, 0);
      expect(result).toBe(6); // Start of 'test' after 'café ' (combining char makes string longer)（「café 」に続く「test」の先頭。結合文字がある分、文字列が長くなる。）
    });

    it('should handle precomposed characters with diacritics', () => {
      // café with precomposed é + next word
      // 合成済みの é を使った café と後続の単語
      const textPrecomposed = 'café test';
      const result = findNextWordStartInLine(textPrecomposed, 0);
      expect(result).toBe(5); // Start of 'test' after 'café ' （'café ' に続く 'test' の先頭）
    });
  });

  // 【補足】isWordCharStrict: 単語を構成する文字か（英数字・アンダースコア・非ラテン文字は true、句読点・空白は false）。
  describe('isWordCharStrict with Unicode', () => {
    it('should return true for ASCII word characters', () => {
      expect(isWordCharStrict('a')).toBe(true);
      expect(isWordCharStrict('Z')).toBe(true);
      expect(isWordCharStrict('0')).toBe(true);
      expect(isWordCharStrict('_')).toBe(true);
    });

    it('should return false for punctuation', () => {
      expect(isWordCharStrict('.')).toBe(false);
      expect(isWordCharStrict(',')).toBe(false);
      expect(isWordCharStrict('!')).toBe(false);
    });

    it('should return true for non-Latin scripts', () => {
      expect(isWordCharStrict('你')).toBe(true); // Chinese character （中国語の文字）
      expect(isWordCharStrict('م')).toBe(true); // Arabic character （アラビア語の文字）
    });

    it('should return false for whitespace', () => {
      expect(isWordCharStrict(' ')).toBe(false);
      expect(isWordCharStrict('\t')).toBe(false);
    });
  });

  // 【補足】cpLen: 文字列のコードポイント数。結合文字は別のコードポイントとして数えられる点に注意（'e\u0301' は 2）。
  describe('cpLen with Unicode', () => {
    it('should handle combining characters', () => {
      expect(cpLen('é')).toBe(1); // Precomposed （合成済み文字）
      expect(cpLen('e\u0301')).toBe(2); // e + combining acute （e + 結合用アキュート・アクセント）
    });

    it('should handle Chinese and Arabic text', () => {
      expect(cpLen('hello 你好 world')).toBe(14); // 5 + 1 + 2 + 1 + 5 = 14 （5 + 1 + 2 + 1 + 5 = 14）
      expect(cpLen('hello مرحبا world')).toBe(17);
    });
  });
});

// 【補足】CJK（中国語・日本語・韓国語）テキストの単語単位の削除・移動（Ctrl+W、Alt+←/→ など）を検証する。
// CJK は空白で単語を区切らないため、Intl.Segmenter（ロケール対応の単語分割）に頼って単語境界を求める。
// 各テストの前に __resetWordSegmenter() で Segmenter と単語境界キャッシュを初期化し、テスト間の干渉を防ぐ。
describe('CJK word navigation', () => {
  beforeEach(() => {
    __resetWordSegmenter();
  });

  describe('delete_word_left with CJK', () => {
    it('should delete CJK word to the left', () => {
      const state: TextBufferState = {
        lines: ['你好世界'],
        cursorRow: 0,
        cursorCol: 4, // At end （末尾）
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const newState = textBufferReducer(state, { type: 'delete_word_left' });
      expect(newState).toHaveOnlyValidCharacters();
      // '世界' is one word, deletes from col 4 to col 2
      // '世界' は 1 つの単語なので、列 4 から列 2 までを削除する
      expect(newState.cursorCol).toBe(2);
      expect(newState.lines[0]).toBe('你好');
    });

    it('should delete mixed CJK/Latin word to the left', () => {
      const state: TextBufferState = {
        lines: ['hello你好'],
        cursorRow: 0,
        cursorCol: 7, // After 你好 （你好 の後ろ）
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const newState = textBufferReducer(state, { type: 'delete_word_left' });
      expect(newState).toHaveOnlyValidCharacters();
      // '你好' is one word at col 5-7, deletes to col 5
      // '你好' は列 5〜7 の 1 単語なので、列 5 まで削除する
      expect(newState.cursorCol).toBe(5);
      expect(newState.lines[0]).toBe('hello');
    });
  });

  describe('delete_word_right with CJK', () => {
    it('should delete CJK word to the right', () => {
      const state: TextBufferState = {
        lines: ['你好世界'],
        cursorRow: 0,
        cursorCol: 2, // In middle (after 你好) （中央（你好 の後ろ））
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const newState = textBufferReducer(state, { type: 'delete_word_right' });
      expect(newState).toHaveOnlyValidCharacters();
      // '世界' is one word at col 2-4, deletes it
      // '世界' は列 2〜4 の 1 単語なので、それを削除する
      expect(newState.lines[0]).toBe('你好');
    });

    it('should delete mixed CJK/Latin word to the right', () => {
      const state: TextBufferState = {
        lines: ['你好world'],
        cursorRow: 0,
        cursorCol: 2, // After 你好 （你好 の後ろ）
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const newState = textBufferReducer(state, { type: 'delete_word_right' });
      expect(newState).toHaveOnlyValidCharacters();
      // 'world' is one word at col 2-7, deletes it
      // 'world' は列 2〜7 の 1 単語なので、それを削除する
      expect(newState.cursorCol).toBe(2);
      expect(newState.lines[0]).toBe('你好');
    });
  });

  describe('wordLeft/wordRight navigation with CJK', () => {
    it('should navigate wordLeft through CJK text', () => {
      const state: TextBufferState = {
        lines: ['hello你好world'],
        cursorRow: 0,
        cursorCol: 14, // At end （末尾）
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const newState = textBufferReducer(state, {
        type: 'move',
        payload: { dir: 'wordLeft' },
      });
      expect(newState).toHaveOnlyValidCharacters();
      // 'world' ends at 14, wordLeft skips whitespace and lands at '你好' end = 7
      // 'world' は 14 で終わる。wordLeft は空白を飛ばし、'你好' の末尾 = 7 に止まる
      // 【補足】Intl.Segmenter は文字種の境目（ラテン文字 ↔ CJK）で単語を区切るため、'hello你好world' は 3 単語になる。
      expect(newState.cursorCol).toBe(7);
    });

    it('should navigate wordRight through CJK text', () => {
      const state: TextBufferState = {
        lines: ['hello你好world'],
        cursorRow: 0,
        cursorCol: 5, // After 'hello' （'hello' の後ろ）
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const newState = textBufferReducer(state, {
        type: 'move',
        payload: { dir: 'wordRight' },
      });
      expect(newState).toHaveOnlyValidCharacters();
      // '你好' ends at 7, skips whitespace (none) → lands at 'world' start = 7
      // Then skips whitespace → lands at 'world' start = 7
      // Actually: cjkEnd = 7, then while whitespace → no whitespace → end = 7
      //
      // 日本語
      // '你好' は 7 で終わり、空白を飛ばす（空白は無い）→ 'world' の先頭 = 7 に止まる。
      // 次に空白を飛ばす → 'world' の先頭 = 7 に止まる。
      // 実際には: cjkEnd = 7、続いて空白をスキップする while ループ → 空白なし → end = 7
      expect(newState.cursorCol).toBe(7);
    });

    it('should handle pure CJK text navigation with wordLeft', () => {
      const state: TextBufferState = {
        lines: ['你好世界'],
        cursorRow: 0,
        cursorCol: 4, // At end （末尾）
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const newState = textBufferReducer(state, {
        type: 'move',
        payload: { dir: 'wordLeft' },
      });
      expect(newState).toHaveOnlyValidCharacters();
      // '世界' is one word at col 2-4, wordLeft lands at its start = 2
      // '世界' は列 2〜4 の 1 単語なので、wordLeft はその先頭 = 2 に止まる
      expect(newState.cursorCol).toBe(2);
    });

    it('should handle pure CJK text navigation with wordRight', () => {
      const state: TextBufferState = {
        lines: ['你好世界'],
        cursorRow: 0,
        cursorCol: 0, // At start （先頭）
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const newState = textBufferReducer(state, {
        type: 'move',
        payload: { dir: 'wordRight' },
      });
      expect(newState).toHaveOnlyValidCharacters();
      // '你好' ends at 2, skips whitespace (none) → end = 2
      // '你好' は 2 で終わり、空白を飛ばす（空白は無い）→ end = 2
      expect(newState.cursorCol).toBe(2);
    });
  });

  // 【補足】フォールバックと境界ケース: 1500 文字（SEGMENTER_LENGTH_LIMIT）を超える長い行では、
  // 性能のため Intl.Segmenter を使わず 1 文字ずつ判定するフォールバックになる。
  // 空行・1 文字・文書の先頭/末尾・複数の空行といった端でカーソルが不正な位置へ動かないことも確認する。
  describe('fallback and edge cases', () => {
    it('should use char-by-char fallback for long lines (>1500 chars)', () => {
      const longText = '你'.repeat(2000);
      const state: TextBufferState = {
        lines: [longText],
        cursorRow: 0,
        cursorCol: 2000,
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const newState = textBufferReducer(state, {
        type: 'move',
        payload: { dir: 'wordLeft' },
      });
      expect(newState).toHaveOnlyValidCharacters();
      // Each CJK char is its own "word" in fallback mode
      // フォールバックモードでは CJK の各文字がそれぞれ 1 つの「単語」になる
      expect(newState.cursorCol).toBe(1999);
    });

    it('should handle word navigation on empty line', () => {
      const state: TextBufferState = {
        lines: [''],
        cursorRow: 0,
        cursorCol: 0,
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const leftState = textBufferReducer(state, {
        type: 'move',
        payload: { dir: 'wordLeft' },
      });
      expect(leftState).toHaveOnlyValidCharacters();
      expect(leftState.cursorCol).toBe(0); // No movement at start （先頭なので移動しない）

      const rightState = textBufferReducer(state, {
        type: 'move',
        payload: { dir: 'wordRight' },
      });
      expect(rightState).toHaveOnlyValidCharacters();
      expect(rightState.cursorCol).toBe(0); // No movement on empty line （空行なので移動しない）
    });

    it('should handle word navigation on single character', () => {
      const state: TextBufferState = {
        lines: ['a'],
        cursorRow: 0,
        cursorCol: 0,
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const rightState = textBufferReducer(state, {
        type: 'move',
        payload: { dir: 'wordRight' },
      });
      expect(rightState).toHaveOnlyValidCharacters();
      expect(rightState.cursorCol).toBe(1); // Jump to end of single char word （1 文字の単語の末尾へ移動）

      const fromEnd = textBufferReducer(
        { ...state, cursorCol: 1 },
        { type: 'move', payload: { dir: 'wordLeft' } },
      );
      expect(fromEnd).toHaveOnlyValidCharacters();
      expect(fromEnd.cursorCol).toBe(0); // Jump to start of single char word （1 文字の単語の先頭へ移動）
    });

    it('should handle wordLeft at absolute start of document', () => {
      const state: TextBufferState = {
        lines: ['hello'],
        cursorRow: 0,
        cursorCol: 0,
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const newState = textBufferReducer(state, {
        type: 'move',
        payload: { dir: 'wordLeft' },
      });
      expect(newState).toHaveOnlyValidCharacters();
      expect(newState.cursorCol).toBe(0); // No movement at start （先頭なので移動しない）
    });

    it('should handle wordRight at absolute end of document', () => {
      const state: TextBufferState = {
        lines: ['hello'],
        cursorRow: 0,
        cursorCol: 5,
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const newState = textBufferReducer(state, {
        type: 'move',
        payload: { dir: 'wordRight' },
      });
      expect(newState).toHaveOnlyValidCharacters();
      expect(newState.cursorCol).toBe(5); // No movement at end （末尾なので移動しない）
    });

    it('should handle word navigation across multiple empty lines', () => {
      const state: TextBufferState = {
        lines: ['', ''],
        cursorRow: 0,
        cursorCol: 0,
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const rightState = textBufferReducer(state, {
        type: 'move',
        payload: { dir: 'wordRight' },
      });
      expect(rightState).toHaveOnlyValidCharacters();
      // Should move to next line start
      // 次の行の先頭へ移動するはず
      expect(rightState.cursorRow).toBe(1);
      expect(rightState.cursorCol).toBe(0);
    });
  });

  // 【補足】単語移動の細かな規則: wordRight は単語の後の空白も飛ばす、'Intl.Segmenter' のような
  // ドット区切りの識別子は '.' を境に止まる、同じ単語が繰り返されてもキャッシュ等の影響で位置がずれない、ことを確認する。
  describe('word navigation edge cases', () => {
    it('should skip whitespace after word in wordRight', () => {
      const state: TextBufferState = {
        lines: ['hello world'],
        cursorRow: 0,
        cursorCol: 0,
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const newState = textBufferReducer(state, {
        type: 'move',
        payload: { dir: 'wordRight' },
      });
      expect(newState).toHaveOnlyValidCharacters();
      expect(newState.cursorCol).toBe(6);
    });

    it('should navigate consistently through dotted identifiers', () => {
      const state: TextBufferState = {
        lines: ['Intl.Segmenter'],
        cursorRow: 0,
        cursorCol: 14,
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const leftState = textBufferReducer(state, {
        type: 'move',
        payload: { dir: 'wordLeft' },
      });
      expect(leftState).toHaveOnlyValidCharacters();
      expect(leftState.cursorCol).toBe(5);

      const dotState: TextBufferState = {
        lines: ['Intl.Segmenter'],
        cursorRow: 0,
        cursorCol: 4,
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const rightState = textBufferReducer(dotState, {
        type: 'move',
        payload: { dir: 'wordRight' },
      });
      expect(rightState).toHaveOnlyValidCharacters();
      expect(rightState.cursorCol).toBe(5);
    });

    it('should navigate through repeated identical words', () => {
      const state: TextBufferState = {
        lines: ['variable_name variable_name'],
        cursorRow: 0,
        cursorCol: 0,
        preferredCol: null,
        undoStack: [],
        redoStack: [],
        clipboard: null,
        selectionAnchor: null,
      };
      const newState = textBufferReducer(state, {
        type: 'move',
        payload: { dir: 'wordRight' },
      });
      expect(newState).toHaveOnlyValidCharacters();
      expect(newState.cursorCol).toBe(14);
    });
  });
});

// 【補足】pasteHistory オプション（opt-in）のテスト。長い貼り付けは入力欄に '[Pasted Content 1500 chars]' のような
// プレースホルダーで表示され、実際の本文は呼び出し側（opentui/input-prompt.tsx）の Map に保持される。
// undo/redo でテキストを戻したとき、この Map も一緒に戻さないと、プレースホルダーだけ復活して本文が失われる。
// そこで useTextBuffer は履歴を積むたびに capture() で Map の複製を保存し、undo/redo 時に restore() で戻す。
// setup() はテスト用ハーネスで、insert（貼り付けを模擬: トークン挿入 + Map 登録）、
// discard（全文を置換で削除 + Map を空に）、clearDraft（setText('') + Map を空に）を提供する。
describe('opt-in paste snapshots on the actual undo history', () => {
  function setup() {
    let pastes = new Map<string, string>();
    const { result } = renderHook(() =>
      useTextBuffer({
        viewport: { width: 80, height: 8 },
        isValidPath: () => false,
        pasteHistory: {
          capture: () => pastes,
          restore: (snapshot) => {
            pastes = new Map(snapshot);
          },
        },
      }),
    );
    return {
      result,
      get pastes() {
        return pastes;
      },
      insert(body: string) {
        act(() => {
          result.current.insert('[Pasted Content 1500 chars]');
          pastes.set('[Pasted Content 1500 chars]', body);
        });
      },
      discard() {
        act(() => {
          result.current.replaceRangeByOffset(
            0,
            [...result.current.text].length,
            '',
          );
          pastes.clear();
        });
      },
      clearDraft() {
        act(() => {
          result.current.setText('');
          pastes.clear();
        });
      },
    };
  }

  // 【補足】削除後に undo するとトークンと本文が両方戻り、redo すると両方消えることを確認する。
  it('clones the outgoing live paste map and restores it for undo and redo', () => {
    const h = setup();
    h.insert('y'.repeat(1500));
    h.discard();
    expect(h.pastes.size).toBe(0);
    act(() => h.result.current.undo());
    expect(h.result.current.text).toBe('[Pasted Content 1500 chars]');
    expect(h.pastes.get('[Pasted Content 1500 chars]')).toBe('y'.repeat(1500));
    act(() => h.result.current.redo());
    expect(h.result.current.text).toBe('');
    expect(h.pastes.size).toBe(0);
  });

  // 【補足】同じトークン文字列が別々の本文に再利用されても、履歴の各時点に正しい本文が対応付けられることを確認する
  // （Map を参照ではなく複製で保存していないと、後の変更で過去の履歴まで書き換わってしまう）。
  it('keeps two different bodies behind one reused token across both history directions', () => {
    const h = setup();
    const token = '[Pasted Content 1500 chars]';
    h.insert('a'.repeat(1500));
    h.discard();
    h.insert('b'.repeat(1500));
    act(() => h.result.current.undo());
    expect(h.result.current.text).toBe('');
    expect(h.pastes.size).toBe(0);
    act(() => h.result.current.undo());
    expect(h.result.current.text).toBe(token);
    expect(h.pastes.get(token)).toBe('a'.repeat(1500));
    act(() => h.result.current.redo());
    expect(h.result.current.text).toBe('');
    expect(h.pastes.size).toBe(0);
    act(() => h.result.current.redo());
    expect(h.result.current.text).toBe(token);
    expect(h.pastes.get(token)).toBe('b'.repeat(1500));
  });

  // 【補足】何もない状態での undo やカーソル移動は履歴を積まないことを確認する（無駄な undo 段数が増えないように）。
  it('keeps no-op undo and movement out of the history', () => {
    const h = setup();
    act(() => h.result.current.undo());
    h.insert('a'.repeat(1500));
    act(() => h.result.current.move('home'));
    act(() => h.result.current.move('end'));
    act(() => h.result.current.undo());
    expect(h.result.current.text).toBe('');
    expect(h.pastes.size).toBe(0);
  });

  // 【補足】setText('') による入力欄のクリアも、既存の undo 履歴で戻せ、そのとき本文も復元されることを確認する。
  it('restores matching paste data when the existing text history undoes a clear', () => {
    const h = setup();
    h.insert('a'.repeat(1500));
    h.clearDraft();
    act(() => h.result.current.undo());
    expect(h.result.current.text).toBe('[Pasted Content 1500 chars]');
    expect(h.pastes.get('[Pasted Content 1500 chars]')).toBe('a'.repeat(1500));
    act(() => h.result.current.redo());
    expect(h.result.current.text).toBe('');
    expect(h.pastes.size).toBe(0);
  });

  // 【補足】clearUndoHistory: true を指定した場合は従来どおり履歴が消え、undo しても何も戻らないことを確認する。
  it('keeps the existing explicit clearUndoHistory contract', () => {
    const h = setup();
    h.insert('a'.repeat(1500));
    act(() => {
      h.result.current.setText('', { clearUndoHistory: true });
      h.pastes.clear();
    });
    act(() => h.result.current.undo());
    expect(h.result.current.text).toBe('');
    expect(h.pastes.size).toBe(0);
  });

  it('keeps the original unconfigured reducer snapshot shape', () => {
    const changed = textBufferReducer(initialState, {
      type: 'set_text',
      payload: 'plain',
    });
    expect(changed).not.toHaveProperty('pasteHistory');
    expect(changed.undoStack).toEqual([
      { lines: [''], cursorRow: 0, cursorCol: 0 },
    ]);
    const undone = textBufferReducer(changed, { type: 'undo' });
    expect(undone).not.toHaveProperty('pasteHistory');
    expect(undone.redoStack).toEqual([
      { lines: ['plain'], cursorRow: 0, cursorCol: 5 },
    ]);
  });
});
