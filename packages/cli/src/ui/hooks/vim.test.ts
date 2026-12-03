/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】このファイルの役割: 入力欄の Vim モード（ui/hooks/vim.ts の useVim フック）の単体テスト。
// useVim はキー入力（Key）を受け取り、NORMAL/INSERT モードの切り替え、h/j/k/l・w/b/e などの移動、
// d/c/y オペレーター、数値カウント（例: 2dw）、. による繰り返し、p/P による貼り付けを解釈して、
// テキストバッファ（ui/components/shared/text-buffer.ts の TextBuffer）のメソッド呼び出しに変換する。
// 本番では ui/AppContainer.tsx が useVim(buffer, handleVimSubmit, ...) として使い、
// 戻り値の handleInput / ownsEscape で「Vim がキーを処理したか」「Esc を Vim が使ったか」を判定する。
// テストは大きく 3 種類:
// 1. モック版 TextBuffer（createMockBuffer）で「どのバッファメソッドが何の引数で呼ばれるか」を確認する
// 2. 本物の useTextBuffer と組み合わせ、最終的なテキストとカーソル位置を確認する
// 3. textBufferReducer（バッファの状態遷移関数）を直接呼び、Vim 用アクションの編集結果を確認する
// 先頭の `// @vitest-environment jsdom` は、React フックを動かすためにブラウザ相当の DOM 環境でこのファイルを実行する指定。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import { execFile, execFileSync } from 'child_process';
import { renderHook, act } from '@testing-library/react';
import type React from 'react';
import { useVim } from './vim.js';
import type { Key } from './useKeypress.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import {
  textBufferReducer,
  useTextBuffer,
} from '../components/shared/text-buffer.js';

// Prevent real system clipboard commands (clip, pbpaste, xclip, etc.) from
// spawning during tests — they hang or fail in headless CI environments.
// テスト中に本物のシステムクリップボード用コマンド（clip, pbpaste, xclip など）が
// 起動されないようにする — ヘッドレスな CI 環境ではハングしたり失敗したりするため。
// 【補足】vi.mock('child_process') は引数なしの自動モック（automock）で、execFile / execFileSync などが
// 何もしないモック関数に置き換わる。vim.ts の readClipboard() が p/P のたびに外部コマンドを呼ぶため必要。
// vi.mock はファイル先頭へ巻き上げ（hoist）られ、import より先に適用される。
vi.mock('child_process');

// 【補足】テスト用の Key オブジェクトを作るヘルパー。sequence は端末から届いた生の文字列、
// name は特殊キーの名前（'escape' や 'return' など。通常の文字なら空文字）。修飾キーはすべて false。
const makeKey = (sequence: string, name = ''): Key => ({
  sequence,
  name,
  ctrl: false,
  meta: false,
  shift: false,
  paste: false,
});

// Mock the VimModeContext
// VimModeContext をモックする。
// 【補足】本物の VimModeContext（ui/contexts/VimModeContext.tsx）は設定の読み書きを伴う React コンテキスト。
// テストでは単純なオブジェクト mockVimContext に置き換え、vimEnabled / vimMode を直接書き換えて
// 「Vim が無効化された」「外部からモードが変わった」といった状況を再現する（beforeEach で既定値に戻す）。
// `'NORMAL' as string` は型を文字列リテラル型 'NORMAL' ではなく string に広げ、後で 'INSERT' を代入できるようにするため。
const mockVimContext = {
  vimEnabled: true,
  vimMode: 'NORMAL' as string,
  toggleVimEnabled: vi.fn(),
  setVimMode: vi.fn(),
};

vi.mock('../contexts/VimModeContext.js', () => ({
  useVimModeState: () => ({
    vimEnabled: mockVimContext.vimEnabled,
    vimMode: mockVimContext.vimMode,
  }),
  useVimModeActions: () => ({
    toggleVimEnabled: mockVimContext.toggleVimEnabled,
    setVimMode: mockVimContext.setVimMode,
  }),
  useVimMode: () => mockVimContext,
  VimModeProvider: ({ children }: { children: React.ReactNode }) => children,
}));

// Test constants
// テスト用の定数
const TEST_SEQUENCES = {
  ESCAPE: makeKey('\u001b', 'escape'),
  LEFT: makeKey('h'),
  RIGHT: makeKey('l'),
  UP: makeKey('k'),
  DOWN: makeKey('j'),
  INSERT: makeKey('i'),
  APPEND: makeKey('a'),
  DELETE_CHAR: makeKey('x'),
  DELETE: makeKey('d'),
  CHANGE: makeKey('c'),
  WORD_FORWARD: makeKey('w'),
  WORD_BACKWARD: makeKey('b'),
  WORD_END: makeKey('e'),
  LINE_START: makeKey('0'),
  LINE_END: makeKey('$'),
  REPEAT: makeKey('.'),
};

describe('useVim hook', () => {
  let mockBuffer: Partial<TextBuffer>;
  let mockHandleFinalSubmit: Mock;

  // 【補足】TextBuffer のモックを作る。cursor は getter/setter 経由で cursorState.pos を読み書きするので、
  // 移動系のモック実装（vimMoveLeft など）が書き換えた位置をテスト側から buffer.cursor で確認できる。
  // 編集系メソッド（vimDeleteWordForward など）は中身のない vi.fn() で、「呼ばれたか・引数は何か」だけを検証する。
  // 引数 cursor の型 [number, number] は [行, 列] のタプル型（固定長・要素ごとに型が決まった配列）。
  const createMockBuffer = (
    text = 'hello world',
    cursor: [number, number] = [0, 5],
  ) => {
    const cursorState = { pos: cursor };
    const lines = text.split('\n');

    return {
      lines,
      get cursor() {
        return cursorState.pos;
      },
      set cursor(newPos: [number, number]) {
        cursorState.pos = newPos;
      },
      text,
      move: vi.fn().mockImplementation((direction: string) => {
        let [row, col] = cursorState.pos;
        const line = lines[row] || '';
        if (direction === 'left') {
          col = Math.max(0, col - 1);
        } else if (direction === 'right') {
          col = Math.min(line.length, col + 1);
        } else if (direction === 'home') {
          col = 0;
        } else if (direction === 'end') {
          col = line.length;
        }
        cursorState.pos = [row, col];
      }),
      del: vi.fn(),
      moveToOffset: vi.fn(),
      insert: vi.fn(),
      newline: vi.fn(),
      replaceRangeByOffset: vi.fn(),
      replaceRange: vi.fn(),
      handleInput: vi.fn(),
      setText: vi.fn(),
      undo: vi.fn(),
      redo: vi.fn(),
      // Vim-specific methods
      // Vim 専用のメソッド
      vimDeleteWordForward: vi.fn(),
      vimDeleteWordBackward: vi.fn(),
      vimDeleteWordEnd: vi.fn(),
      vimChangeWordForward: vi.fn(),
      vimChangeWordBackward: vi.fn(),
      vimChangeWordEnd: vi.fn(),
      vimDeleteLine: vi.fn(),
      vimChangeLine: vi.fn(),
      vimDeleteToEndOfLine: vi.fn(),
      vimChangeToEndOfLine: vi.fn(),
      vimChangeMovement: vi.fn(),
      vimDeleteMovement: vi.fn(),
      vimMoveLeft: vi.fn().mockImplementation((count = 1) => {
        const [row, col] = cursorState.pos;
        cursorState.pos = [row, Math.max(0, col - count)];
      }),
      vimMoveRight: vi.fn().mockImplementation((count = 1) => {
        const [row, col] = cursorState.pos;
        const line = lines[row] || '';
        cursorState.pos = [row, Math.min(line.length, col + count)];
      }),
      vimMoveUp: vi.fn().mockImplementation((count = 1) => {
        const [row, col] = cursorState.pos;
        cursorState.pos = [Math.max(0, row - count), col];
      }),
      vimMoveDown: vi.fn().mockImplementation((count = 1) => {
        const [row, col] = cursorState.pos;
        cursorState.pos = [Math.min(lines.length - 1, row + count), col];
      }),
      vimMoveWordForward: vi.fn(),
      vimMoveWordBackward: vi.fn(),
      vimMoveWordEnd: vi.fn(),
      vimDeleteChar: vi.fn(),
      vimInsertAtCursor: vi.fn(),
      vimAppendAtCursor: vi.fn().mockImplementation(() => {
        // Append moves cursor right (vim 'a' behavior - position after current char)
        //
        // 日本語
        // 追記では Vim の 'a' と同様に、カーソルを右の文字直後に移動します。
        const [row, col] = cursorState.pos;
        // In vim, 'a' moves cursor to position after current character
        // This allows inserting at the end of the line
        // Vim の 'a' は、カーソルを現在の文字の直後の位置へ移動する。
        // これにより行末への挿入が可能になる。
        cursorState.pos = [row, col + 1];
      }),
      vimOpenLineBelow: vi.fn(),
      vimOpenLineAbove: vi.fn(),
      vimAppendAtLineEnd: vi.fn(),
      vimInsertAtLineStart: vi.fn(),
      vimMoveToLineStart: vi.fn().mockImplementation(() => {
        const [row] = cursorState.pos;
        cursorState.pos = [row, 0];
      }),
      vimMoveToLineEnd: vi.fn().mockImplementation(() => {
        const [row] = cursorState.pos;
        const line = lines[row] || '';
        cursorState.pos = [row, line.length];
      }),
      vimMoveToFirstNonWhitespace: vi.fn().mockImplementation(() => {
        const [row] = cursorState.pos;
        const line = lines[row] || '';
        const match = line.match(/\S/);
        cursorState.pos = [row, match ? match.index! : 0];
      }),
      vimMoveToFirstLine: vi.fn().mockImplementation(() => {
        cursorState.pos = [0, 0];
      }),
      vimMoveToLastLine: vi.fn().mockImplementation(() => {
        cursorState.pos = [lines.length - 1, 0];
      }),
      vimMoveToLine: vi.fn().mockImplementation((lineNum: number) => {
        cursorState.pos = [
          Math.min(lines.length - 1, Math.max(0, lineNum - 1)),
          0,
        ];
      }),
      vimEscapeInsertMode: vi.fn().mockImplementation(() => {
        // Escape moves cursor left unless at beginning of line
        //
        // 日本語
        // 行頭以外で Esc を押すと、カーソルは左へ移動します。
        const [row, col] = cursorState.pos;
        if (col > 0) {
          cursorState.pos = [row, col - 1];
        }
      }),
    };
  };

  // 【補足】モック（または引数で渡した）バッファで useVim を描画するヘルパー。
  // renderHook は @testing-library/react の関数で、フックを仮のコンポーネント内で実行し、
  // 最新の戻り値を result.current で取り出せるようにする。
  const renderVimHook = (buffer?: Partial<TextBuffer>) =>
    renderHook(() =>
      useVim((buffer || mockBuffer) as TextBuffer, mockHandleFinalSubmit),
    );

  // 【補足】Esc キーを送って INSERT モードから NORMAL モードへ戻すヘルパー。
  // act() で包むのは、フック内の状態更新（setState）を確実に反映させてから次の検証に進むため。
  const exitInsertMode = (result: {
    current: {
      handleInput: (input: Key) => boolean;
    };
  }) => {
    act(() => {
      result.current.handleInput(makeKey('\u001b', 'escape'));
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockHandleFinalSubmit = vi.fn();
    mockBuffer = createMockBuffer();
    // Reset mock context to default state
    //
    // 日本語
    // モックのコンテキストを既定の状態へ戻します。
    mockVimContext.vimEnabled = true;
    mockVimContext.vimMode = 'NORMAL';
    mockVimContext.toggleVimEnabled.mockClear();
    mockVimContext.setVimMode.mockClear();
  });

  // 【補足】ここでは本物の useTextBuffer と useVim を組み合わせて検証する。
  // 端末では複数のキーが 1 回の入力イベントにまとまって届く（例: 速いタイピングや貼り付け）ことがあり、
  // その場合は React の再レンダーを挟まずに handleInput が連続で呼ばれる。
  // vim.ts は stateRef で最新の状態を保持してこれに対応しており、このブロックはその挙動を確かめる。
  describe('keys delivered before the next render', () => {
    const renderBuffer = (initialText: string) =>
      renderHook(() => {
        const buffer = useTextBuffer({
          initialText,
          initialCursorOffset: 0,
          viewport: { width: 80, height: 12 },
          isValidPath: () => false,
        });
        return { buffer, vim: useVim(buffer, mockHandleFinalSubmit) };
      });

    // 【補足】同じキー列を「1 回の act() でまとめて送る（batched）」場合と「1 キーずつ act() する（paced）」場合で、
    // 結果のテキスト・カーソル位置・モードが一致することを確認する。
    // 例: '2dw.' は「2 単語削除」を「.」で繰り返すので 4 単語が消えて 'five' が残る。
    // 'fx;' は x を探して移動し、; で次の x へ移動（列 6）。テキストは変わらない。
    // どのケースでも送信（mockHandleFinalSubmit）や外部コマンド（execFile）が呼ばれないことも確認する。
    it.each([
      { keys: '2dw', seed: 'one two three', text: 'three', col: 0 },
      { keys: '2dw.', seed: 'one two three four five', text: 'five', col: 0 },
      { keys: 'fx;', seed: 'a x b x c', text: 'a x b x c', col: 6 },
      { keys: 'iabc\u001b', seed: 'ZZ', text: 'abcZZ', col: 2 },
    ])('$keys has the same result in one batch and paced input', (scenario) => {
      for (const batched of [false, true]) {
        const { result, unmount } = renderBuffer(scenario.seed);
        const keys = [...scenario.keys].map((sequence) =>
          makeKey(sequence, sequence === '\u001b' ? 'escape' : ''),
        );
        const send = (key: Key) =>
          expect(result.current.vim.handleInput(key)).toBe(true);
        if (batched) act(() => keys.forEach(send));
        else for (const key of keys) act(() => send(key));

        expect(result.current.buffer.text).toBe(scenario.text);
        expect(result.current.buffer.cursor).toEqual([0, scenario.col]);
        expect(result.current.vim.mode).toBe('NORMAL');
        expect(mockHandleFinalSubmit).not.toHaveBeenCalled();
        expect(execFile).not.toHaveBeenCalled();
        unmount();
      }
    });

    // 【補足】r/f/F/t/T の直後は「次の 1 文字を待つ」状態。その間の Enter は送信ではなく待ち文字として扱われ
    // （テキストは変わらない）、Esc で待ち状態を解除した後の Enter で初めて送信されることを確認する。
    // toHaveBeenCalledExactlyOnceWith は「ちょうど 1 回、この引数で呼ばれた」ことを確かめるマッチャー。
    it.each(['r', 'f', 'F', 't', 'T'])(
      '%s keeps Enter inside the pending character read until Escape',
      (command) => {
        const { result } = renderBuffer('one two three');
        const handleInput = result.current.vim.handleInput;
        act(() => {
          expect(handleInput(makeKey(command))).toBe(true);
          expect(handleInput(makeKey('\r', 'return'))).toBe(true);
          expect(mockHandleFinalSubmit).not.toHaveBeenCalled();
          expect(result.current.buffer.text).toBe('one two three');
          expect(handleInput(TEST_SEQUENCES.ESCAPE)).toBe(true);
          expect(handleInput(makeKey('\r', 'return'))).toBe(true);
        });
        expect(mockHandleFinalSubmit).toHaveBeenCalledExactlyOnceWith(
          'one two three',
        );
        expect(result.current.buffer.text).toBe('one two three');
      },
    );

    // 【補足】Esc の「所有権（ownership）」のテスト。Esc キーは AppContainer.tsx のグローバル処理
    // （応答のキャンセル等）と入力欄（useVim）の両方に配信される。保留中のオペレーターや 1 文字待ちを
    // 解除する Esc は Vim が消費したものなので、ownsEscape(key) が true を返し、グローバル側は何もしてはならない。
    // 配信順序がグローバル先・入力欄先のどちらでも成り立つことを describe.each で確認する。
    // ownsEscape はキーオブジェクトの同一性（参照）で判定するため、別オブジェクトの nextEscape は所有されない。
    // その 2 回目の Esc は Vim では処理されず（false）、グローバル側に任される。
    describe.each(['global-first', 'composer-first'] as const)(
      'Escape ownership with %s subscribers',
      (order) => {
        it.each(['r', 'f', 'F', 't', 'T', 'd', 'c', 'y', 'g', '>', '<', 'i'])(
          '%s owns only the consumed Escape broadcast',
          (command) => {
            const { result } = renderBuffer('pending draft');
            const { handleInput, ownsEscape } = result.current.vim;
            const escape = makeKey('\u001b', 'escape');
            const nextEscape = makeKey('\u001b', 'escape');
            act(() => {
              expect(handleInput(makeKey(command))).toBe(true);
              expect(ownsEscape(makeKey('\r', 'return'))).toBe(false);
              const globalSubscriber = () =>
                expect(ownsEscape(escape)).toBe(true);
              const composerSubscriber = () =>
                expect(handleInput(escape)).toBe(true);
              const subscribers =
                order === 'global-first'
                  ? [globalSubscriber, composerSubscriber]
                  : [composerSubscriber, globalSubscriber];
              subscribers.forEach((subscriber) => subscriber());
              expect(ownsEscape(escape)).toBe(true);
              expect(ownsEscape(nextEscape)).toBe(false);
              expect(handleInput(nextEscape)).toBe(false);
              expect(ownsEscape(nextEscape)).toBe(false);
            });
            expect(result.current.buffer.text).toBe('pending draft');
            expect(result.current.vim.mode).toBe('NORMAL');
            expect(mockHandleFinalSubmit).not.toHaveBeenCalled();
          },
        );
      },
    );

    // 【補足】NORMAL モードで保留中の操作が無い Esc（カウント入力 '2' の後でも）は Vim では使わず、
    // グローバル処理（応答のキャンセル、二度押し Esc での入力クリアなど）に任せることを確認する。
    it.each(['', '2'])(
      'leaves bare NORMAL Escape with count %s to the global handler',
      (count) => {
        const { result } = renderBuffer('pending draft');
        const escape = makeKey('\u001b', 'escape');
        act(() => {
          if (count) {
            expect(result.current.vim.handleInput(makeKey(count))).toBe(true);
          }
          expect(result.current.vim.ownsEscape(escape)).toBe(false);
          expect(result.current.vim.handleInput(escape)).toBe(false);
          expect(result.current.vim.ownsEscape(escape)).toBe(false);
        });
        expect(result.current.buffer.text).toBe('pending draft');
      },
    );

    // 【補足】Vim を無効化（vimEnabled = false）して再レンダーした後は、直前に Vim が処理した Esc であっても
    // ownsEscape が false を返し、handleInput も Esc を処理しないことを確認する。
    it('does not own an Escape after Vim is disabled', () => {
      const { result, rerender } = renderBuffer('pending draft');
      const escape = makeKey('\u001b', 'escape');
      act(() => {
        result.current.vim.handleInput(makeKey('r'));
        expect(result.current.vim.handleInput(escape)).toBe(true);
      });
      expect(result.current.vim.ownsEscape(escape)).toBe(true);
      mockVimContext.vimEnabled = false;
      rerender();
      expect(result.current.vim.ownsEscape(escape)).toBe(false);
      expect(result.current.vim.handleInput(makeKey('\u001b', 'escape'))).toBe(
        false,
      );
      expect(result.current.buffer.text).toBe('pending draft');
    });

    // 【補足】外部（VimModeContext）でモードが INSERT に変わった場合、その同期処理を経て Esc が Vim の所有になり、
    // NORMAL に戻された後の新しい Esc は所有しないことを確認する。
    it('uses the existing external-mode synchronization for Escape ownership', () => {
      const { result, rerender } = renderBuffer('pending draft');
      mockVimContext.vimMode = 'INSERT';
      rerender();
      const escape = makeKey('\u001b', 'escape');
      expect(result.current.vim.ownsEscape(escape)).toBe(true);
      act(() => expect(result.current.vim.handleInput(escape)).toBe(true));
      expect(result.current.vim.ownsEscape(escape)).toBe(true);
      mockVimContext.vimMode = 'NORMAL';
      rerender();
      expect(result.current.vim.ownsEscape(makeKey('\u001b', 'escape'))).toBe(
        false,
      );
      expect(result.current.buffer.text).toBe('pending draft');
    });

    // 【補足】外部からモードを INSERT に変えた直後の入力バッチ 'a' → Esc → 'x' で、外部の変更が先に反映されることを確認する。
    // INSERT 中の 'a' は文字として入るはずだが、ここではテキストが 'ZZ' のまま。
    // 外部の INSERT が反映されていれば、a が挿入され（aZZ）、Esc で NORMAL に戻ってカーソルが a 上に移り、x がそれを削除して ZZ・列 0 に戻る。
    it('honors an external mode change before the next input batch', () => {
      const { result, rerender } = renderBuffer('ZZ');
      mockVimContext.vimMode = 'INSERT';
      rerender();
      act(() => {
        result.current.vim.handleInput(makeKey('a'));
        result.current.vim.handleInput(TEST_SEQUENCES.ESCAPE);
        result.current.vim.handleInput(makeKey('x'));
      });
      expect(result.current.buffer.text).toBe('ZZ');
      expect(result.current.buffer.cursor).toEqual([0, 0]);
      expect(result.current.vim.mode).toBe('NORMAL');
      expect(mockHandleFinalSubmit).not.toHaveBeenCalled();
    });
  });

  // 【補足】NORMAL/INSERT モードの切り替えの基本動作。
  // モード変更時は mockVimContext.setVimMode が呼ばれ、画面のモード表示などに伝わる。
  describe('Mode switching', () => {
    it('should start in NORMAL mode', () => {
      const { result } = renderVimHook();
      expect(result.current.mode).toBe('NORMAL');
    });

    it('should switch to INSERT mode with i command', () => {
      const { result } = renderVimHook();

      act(() => {
        result.current.handleInput(TEST_SEQUENCES.INSERT);
      });

      expect(result.current.mode).toBe('INSERT');
      expect(mockVimContext.setVimMode).toHaveBeenCalledWith('INSERT');
    });

    it('should switch back to NORMAL mode with Escape', () => {
      const { result } = renderVimHook();

      act(() => {
        result.current.handleInput(TEST_SEQUENCES.INSERT);
      });
      expect(result.current.mode).toBe('INSERT');

      exitInsertMode(result);
      expect(result.current.mode).toBe('NORMAL');
    });

    it('should properly handle escape followed immediately by a command', () => {
      const testBuffer = createMockBuffer('hello world test', [0, 6]);
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('i'));
      });
      expect(result.current.mode).toBe('INSERT');

      vi.clearAllMocks();

      exitInsertMode(result);
      expect(result.current.mode).toBe('NORMAL');

      act(() => {
        result.current.handleInput(makeKey('b'));
      });

      expect(testBuffer.vimMoveWordBackward).toHaveBeenCalledWith(1);
    });

    // 【補足】バッファが空のときの '?' は Vim コマンドとして扱わず false を返し、
    // 呼び出し側の通常処理（ショートカットのヘルプ表示など）に任せることを確認する。
    it('should pass through ? in NORMAL mode when the buffer is empty', () => {
      const emptyBuffer = createMockBuffer('', [0, 0]);
      emptyBuffer.lines = [''];
      emptyBuffer.text = '';
      const { result } = renderVimHook(emptyBuffer);

      let handled = true;
      act(() => {
        handled = result.current.handleInput(makeKey('?', ''));
      });

      expect(handled).toBe(false);
    });

    it('should still handle ? in NORMAL mode when the buffer is not empty', () => {
      const { result } = renderVimHook();

      let handled = false;
      act(() => {
        handled = result.current.handleInput(makeKey('?', ''));
      });

      expect(handled).toBe(true);
    });
  });

  // 【補足】h/l/j/k/0/$ の移動キーが、それぞれ対応するバッファの移動メソッドに変換されることを確認する。
  describe('Navigation commands', () => {
    it('should handle h (left movement)', () => {
      const { result } = renderVimHook();

      act(() => {
        result.current.handleInput(makeKey('h'));
      });

      expect(mockBuffer.vimMoveLeft).toHaveBeenCalledWith(1);
    });

    it('should handle l (right movement)', () => {
      const { result } = renderVimHook();

      act(() => {
        result.current.handleInput(makeKey('l'));
      });

      expect(mockBuffer.vimMoveRight).toHaveBeenCalledWith(1);
    });

    it('should handle j (down movement)', () => {
      const testBuffer = createMockBuffer('first line\nsecond line');
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('j'));
      });

      expect(testBuffer.vimMoveDown).toHaveBeenCalledWith(1);
    });

    it('should handle k (up movement)', () => {
      const testBuffer = createMockBuffer('first line\nsecond line');
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('k'));
      });

      expect(testBuffer.vimMoveUp).toHaveBeenCalledWith(1);
    });

    it('should handle 0 (move to start of line)', () => {
      const { result } = renderVimHook();

      act(() => {
        result.current.handleInput(makeKey('0'));
      });

      expect(mockBuffer.vimMoveToLineStart).toHaveBeenCalled();
    });

    it('should handle $ (move to end of line)', () => {
      const { result } = renderVimHook();

      act(() => {
        result.current.handleInput(makeKey('$'));
      });

      expect(mockBuffer.vimMoveToLineEnd).toHaveBeenCalled();
    });
  });

  // 【補足】a/A/o/O で INSERT モードへ入るコマンドの確認。
  describe('Mode switching commands', () => {
    it('should handle a (append after cursor)', () => {
      const { result } = renderVimHook();

      act(() => {
        result.current.handleInput(makeKey('a'));
      });

      expect(mockBuffer.vimAppendAtCursor).toHaveBeenCalled();
      expect(result.current.mode).toBe('INSERT');
    });

    it('should handle A (append at end of line)', () => {
      const { result } = renderVimHook();

      act(() => {
        result.current.handleInput(makeKey('A'));
      });

      expect(mockBuffer.vimAppendAtLineEnd).toHaveBeenCalled();
      expect(result.current.mode).toBe('INSERT');
    });

    it('should handle o (open line below)', () => {
      const { result } = renderVimHook();

      act(() => {
        result.current.handleInput(makeKey('o'));
      });

      expect(mockBuffer.vimOpenLineBelow).toHaveBeenCalled();
      expect(result.current.mode).toBe('INSERT');
    });

    it('should handle O (open line above)', () => {
      const { result } = renderVimHook();

      act(() => {
        result.current.handleInput(makeKey('O'));
      });

      expect(mockBuffer.vimOpenLineAbove).toHaveBeenCalled();
      expect(result.current.mode).toBe('INSERT');
    });
  });

  // 【補足】x（1 文字削除）や d の 1 打目など、編集コマンドの基本動作の確認。
  describe('Edit commands', () => {
    it('should handle x (delete character)', () => {
      const { result } = renderVimHook();
      vi.clearAllMocks();

      act(() => {
        result.current.handleInput(makeKey('x'));
      });

      expect(mockBuffer.vimDeleteChar).toHaveBeenCalledWith(1);
    });

    it('should move cursor left when deleting last character on line (vim behavior)', () => {
      const testBuffer = createMockBuffer('hello', [0, 4]);
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('x'));
      });

      expect(testBuffer.vimDeleteChar).toHaveBeenCalledWith(1);
    });

    it('should handle first d key (sets pending state)', () => {
      const { result } = renderVimHook();

      act(() => {
        result.current.handleInput(makeKey('d'));
      });

      expect(mockBuffer.replaceRangeByOffset).not.toHaveBeenCalled();
    });
  });

  // 【補足】数字キーで回数（カウント）を入力し、続くコマンドに引数として渡されることを確認する。
  // 例: 3h → vimMoveLeft(3)。カウント無しなら 1 が使われる。
  describe('Count handling', () => {
    it('should handle count input and return to count 0 after command', () => {
      const { result } = renderVimHook();

      act(() => {
        const handled = result.current.handleInput(makeKey('3'));
        expect(handled).toBe(true);
      });

      act(() => {
        const handled = result.current.handleInput(makeKey('h'));
        expect(handled).toBe(true);
      });

      expect(mockBuffer.vimMoveLeft).toHaveBeenCalledWith(3);
    });

    it('should only delete 1 character with x command when no count is specified', () => {
      const testBuffer = createMockBuffer();
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('x'));
      });

      expect(testBuffer.vimDeleteChar).toHaveBeenCalledWith(1);
    });
  });

  // 【補足】単語移動（w/b/e）と、d/c の保留状態（オペレーター待ち）の基本動作の確認。
  describe('Word movement', () => {
    it('should properly initialize vim hook with word movement support', () => {
      const testBuffer = createMockBuffer('cat elephant mouse', [0, 0]);
      const { result } = renderVimHook(testBuffer);

      expect(result.current.vimModeEnabled).toBe(true);
      expect(result.current.mode).toBe('NORMAL');
      expect(result.current.handleInput).toBeDefined();
    });

    it('should support vim mode and basic operations across multiple lines', () => {
      const testBuffer = createMockBuffer(
        'first line word\nsecond line word',
        [0, 11],
      );
      const { result } = renderVimHook(testBuffer);

      expect(result.current.vimModeEnabled).toBe(true);
      expect(result.current.mode).toBe('NORMAL');
      expect(result.current.handleInput).toBeDefined();
      expect(testBuffer.replaceRangeByOffset).toBeDefined();
      expect(testBuffer.moveToOffset).toBeDefined();
    });

    it('should handle w (next word)', () => {
      const testBuffer = createMockBuffer('hello world test');
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('w'));
      });

      expect(testBuffer.vimMoveWordForward).toHaveBeenCalledWith(1);
    });

    it('should handle b (previous word)', () => {
      const testBuffer = createMockBuffer('hello world test', [0, 6]);
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('b'));
      });

      expect(testBuffer.vimMoveWordBackward).toHaveBeenCalledWith(1);
    });

    it('should handle e (end of word)', () => {
      const testBuffer = createMockBuffer('hello world test');
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('e'));
      });

      expect(testBuffer.vimMoveWordEnd).toHaveBeenCalledWith(1);
    });

    it('should handle w when cursor is on the last word', () => {
      const testBuffer = createMockBuffer('hello world', [0, 8]);
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('w'));
      });

      expect(testBuffer.vimMoveWordForward).toHaveBeenCalledWith(1);
    });

    it('should handle first c key (sets pending change state)', () => {
      const { result } = renderVimHook();

      act(() => {
        result.current.handleInput(makeKey('c'));
      });

      expect(result.current.mode).toBe('NORMAL');
      expect(mockBuffer.del).not.toHaveBeenCalled();
    });

    it('should clear pending state on invalid command sequence (df)', () => {
      const { result } = renderVimHook();

      act(() => {
        result.current.handleInput(makeKey('d'));
        result.current.handleInput(makeKey('f'));
      });

      expect(mockBuffer.replaceRangeByOffset).not.toHaveBeenCalled();
      expect(mockBuffer.del).not.toHaveBeenCalled();
    });

    it('should clear pending state with Escape in NORMAL mode', () => {
      const { result } = renderVimHook();

      act(() => {
        result.current.handleInput(makeKey('d'));
      });

      exitInsertMode(result);

      expect(mockBuffer.replaceRangeByOffset).not.toHaveBeenCalled();
    });
  });

  // 【補足】Vim モードが無効なときは、どの Vim コマンドにも反応しない（handleInput が false）ことを確認する。
  describe('Disabled vim mode', () => {
    it('should not respond to vim commands when disabled', () => {
      mockVimContext.vimEnabled = false;
      const { result } = renderVimHook(mockBuffer);

      act(() => {
        result.current.handleInput(makeKey('h'));
      });

      expect(mockBuffer.move).not.toHaveBeenCalled();
    });
  });

  // These tests are no longer applicable at the hook level
  //
  // 日本語
  // これらのテストはフック単体では適用できなくなりました。

  // 【補足】. （ドット）による直前の変更コマンドの繰り返しの確認。
  // 繰り返しは「記録したときの位置」ではなく「現在のカーソル位置」から実行されるのが Vim の仕様。
  describe('Command repeat system', () => {
    it('should repeat x command from current cursor position', () => {
      const testBuffer = createMockBuffer('abcd\nefgh\nijkl', [0, 1]);
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('x'));
      });
      expect(testBuffer.vimDeleteChar).toHaveBeenCalledWith(1);

      testBuffer.cursor = [1, 2];

      act(() => {
        result.current.handleInput(makeKey('.'));
      });
      expect(testBuffer.vimDeleteChar).toHaveBeenCalledWith(1);
    });

    it('should repeat dd command from current position', () => {
      const testBuffer = createMockBuffer('line1\nline2\nline3', [1, 0]);
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('d'));
      });
      act(() => {
        result.current.handleInput(makeKey('d'));
      });
      expect(testBuffer.vimDeleteLine).toHaveBeenCalledTimes(1);

      testBuffer.cursor = [0, 0];

      act(() => {
        result.current.handleInput(makeKey('.'));
      });

      expect(testBuffer.vimDeleteLine).toHaveBeenCalledTimes(2);
    });

    it('should repeat ce command from current position', () => {
      const testBuffer = createMockBuffer('word', [0, 0]);
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('c'));
      });
      act(() => {
        result.current.handleInput(makeKey('e'));
      });
      expect(testBuffer.vimChangeWordEnd).toHaveBeenCalledTimes(1);

      // Exit INSERT mode to complete the command
      // コマンドを完了させるため INSERT モードを抜ける
      // 【補足】c 系コマンドは INSERT モードに入るので、Esc で抜けた時点で 1 つの変更として確定し、. の対象になる。
      exitInsertMode(result);

      testBuffer.cursor = [0, 2];

      act(() => {
        result.current.handleInput(makeKey('.'));
      });

      expect(testBuffer.vimChangeWordEnd).toHaveBeenCalledTimes(2);
    });

    it('should repeat cc command from current position', () => {
      const testBuffer = createMockBuffer('line1\nline2\nline3', [1, 2]);
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('c'));
      });
      act(() => {
        result.current.handleInput(makeKey('c'));
      });
      expect(testBuffer.vimChangeLine).toHaveBeenCalledTimes(1);

      // Exit INSERT mode to complete the command
      // コマンドを完了させるため INSERT モードを抜ける
      exitInsertMode(result);

      testBuffer.cursor = [0, 1];

      act(() => {
        result.current.handleInput(makeKey('.'));
      });

      expect(testBuffer.vimChangeLine).toHaveBeenCalledTimes(2);
    });

    it('should repeat cw command from current position', () => {
      const testBuffer = createMockBuffer('hello world test', [0, 6]);
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('c'));
      });
      act(() => {
        result.current.handleInput(makeKey('w'));
      });
      expect(testBuffer.vimChangeWordForward).toHaveBeenCalledTimes(1);

      // Exit INSERT mode to complete the command
      // コマンドを完了させるため INSERT モードを抜ける
      exitInsertMode(result);

      testBuffer.cursor = [0, 0];

      act(() => {
        result.current.handleInput(makeKey('.'));
      });

      expect(testBuffer.vimChangeWordForward).toHaveBeenCalledTimes(2);
    });

    it('should repeat D command from current position', () => {
      const testBuffer = createMockBuffer('hello world test', [0, 6]);
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('D'));
      });
      expect(testBuffer.vimDeleteToEndOfLine).toHaveBeenCalledTimes(1);

      testBuffer.cursor = [0, 2];
      vi.clearAllMocks(); // Clear all mocks instead of just one method（1つのメソッドだけでなく、すべてのモックを消去します。）

      act(() => {
        result.current.handleInput(makeKey('.'));
      });

      expect(testBuffer.vimDeleteToEndOfLine).toHaveBeenCalledTimes(1);
    });

    it('should repeat C command from current position', () => {
      const testBuffer = createMockBuffer('hello world test', [0, 6]);
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('C'));
      });
      expect(testBuffer.vimChangeToEndOfLine).toHaveBeenCalledTimes(1);

      // Exit INSERT mode to complete the command
      // コマンドを完了させるため INSERT モードを抜ける
      exitInsertMode(result);

      testBuffer.cursor = [0, 2];

      act(() => {
        result.current.handleInput(makeKey('.'));
      });

      expect(testBuffer.vimChangeToEndOfLine).toHaveBeenCalledTimes(2);
    });

    it('should repeat command after cursor movement', () => {
      const testBuffer = createMockBuffer('test text', [0, 0]);
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('x'));
      });
      expect(testBuffer.vimDeleteChar).toHaveBeenCalledWith(1);

      testBuffer.cursor = [0, 2];

      act(() => {
        result.current.handleInput(makeKey('.'));
      });
      expect(testBuffer.vimDeleteChar).toHaveBeenCalledWith(1);
    });

    // 【補足】'a' で INSERT に入るとカーソルは 1 つ右（列 11 = 行末）へ移動し、Esc で抜けると 1 つ左（列 10）に戻る
    // という Vim 本来の挙動を、モックの vimAppendAtCursor / vimEscapeInsertMode で再現して確認している。
    it('should move cursor to the correct position after exiting INSERT mode with "a"', () => {
      const testBuffer = createMockBuffer('hello world', [0, 10]);
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('a'));
      });
      expect(result.current.mode).toBe('INSERT');
      expect(testBuffer.cursor).toEqual([0, 11]);

      exitInsertMode(result);
      expect(result.current.mode).toBe('NORMAL');
      expect(testBuffer.cursor).toEqual([0, 10]);
    });
  });

  // 【補足】^（最初の非空白文字へ）、G / gg（最終行 / 先頭行へ）、カウント付き移動など、特殊なキーの確認。
  describe('Special characters and edge cases', () => {
    it('should handle ^ (move to first non-whitespace character)', () => {
      const testBuffer = createMockBuffer('   hello world', [0, 5]);
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('^'));
      });

      expect(testBuffer.vimMoveToFirstNonWhitespace).toHaveBeenCalled();
    });

    it('should handle G without count (go to last line)', () => {
      const testBuffer = createMockBuffer('line1\nline2\nline3', [0, 0]);
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('G'));
      });

      expect(testBuffer.vimMoveToLastLine).toHaveBeenCalled();
    });

    it('should handle gg (go to first line)', () => {
      const testBuffer = createMockBuffer('line1\nline2\nline3', [2, 0]);
      const { result } = renderVimHook(testBuffer);

      // First 'g' sets pending state
      // 1 つ目の 'g' で保留状態になる
      act(() => {
        result.current.handleInput(makeKey('g'));
      });

      // Second 'g' executes the command
      // 2 つ目の 'g' でコマンドが実行される
      act(() => {
        result.current.handleInput(makeKey('g'));
      });

      expect(testBuffer.vimMoveToFirstLine).toHaveBeenCalled();
    });

    it('should handle count with movement commands', () => {
      const testBuffer = createMockBuffer('hello world test', [0, 0]);
      const { result } = renderVimHook(testBuffer);

      act(() => {
        result.current.handleInput(makeKey('3'));
      });

      act(() => {
        result.current.handleInput(TEST_SEQUENCES.WORD_FORWARD);
      });

      expect(testBuffer.vimMoveWordForward).toHaveBeenCalledWith(3);
    });
  });

  // 【補足】単語単位の削除・変更（dw/de/db/cw/ce/cb/cc）のテスト。
  // 多くはモックで「どのバッファメソッドが呼ばれるか」を確認し、一部は textBufferReducer を直接使って
  // 実際の編集結果（残る文字列とカーソル位置）も確認している。
  describe('Vim word operations', () => {
    describe('dw (delete word forward)', () => {
      it('should delete from cursor to start of next word', () => {
        const testBuffer = createMockBuffer('hello world test', [0, 0]);
        const { result } = renderVimHook(testBuffer);

        act(() => {
          result.current.handleInput(makeKey('d'));
        });
        act(() => {
          result.current.handleInput(makeKey('w'));
        });

        expect(testBuffer.vimDeleteWordForward).toHaveBeenCalledWith(1);
      });

      it('should actually delete the complete word including trailing space', () => {
        // This test uses the real text-buffer reducer instead of mocks
        //
        // 日本語
        // このテストでは実際の text-buffer リデューサーを使います。
        const initialState = {
          lines: ['hello world test'],
          cursorRow: 0,
          cursorCol: 0,
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_delete_word_forward',
          payload: { count: 1 },
        });

        // Should delete "hello " (word + space), leaving "world test"
        //
        // 日本語
        // 単語と空白の "hello " が削除され、"world test" が残るはずです。
        expect(result.lines).toEqual(['world test']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(0);
      });

      it('should delete word from middle of word correctly', () => {
        const initialState = {
          lines: ['hello world test'],
          cursorRow: 0,
          cursorCol: 2, // cursor on 'l' in "hello" （"hello" の 'l' の上にカーソル）
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_delete_word_forward',
          payload: { count: 1 },
        });

        // Should delete "llo " (rest of word + space), leaving "he world test"
        //
        // 日本語
        // 単語の残りと空白の "llo " が削除され、"he world test" が残るはずです。
        // 【注意: 実装との差異】英語コメントでは "he world test" とあるが、期待値は 'heworld test'（空白なし）。
        // "llo " を空白ごと削除すると 'he' と 'world' が直接つながるため、期待値のほうが正しく、コメントの誤記と思われる。
        expect(result.lines).toEqual(['heworld test']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(2);
      });

      it('should handle dw at end of line', () => {
        const initialState = {
          lines: ['hello world'],
          cursorRow: 0,
          cursorCol: 6, // cursor on 'w' in "world" （"world" の 'w' の上にカーソル）
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_delete_word_forward',
          payload: { count: 1 },
        });

        // Should delete "world" (no trailing space at end), leaving "hello "
        // 単語 "world" を削除し（行末なので後ろに空白は無い）、"hello " が残るはず。
        expect(result.lines).toEqual(['hello ']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(6);
      });

      it('should delete multiple words with count', () => {
        const testBuffer = createMockBuffer('one two three four', [0, 0]);
        const { result } = renderVimHook(testBuffer);

        act(() => {
          result.current.handleInput(makeKey('2'));
        });
        act(() => {
          result.current.handleInput(makeKey('d'));
        });
        act(() => {
          result.current.handleInput(makeKey('w'));
        });

        expect(testBuffer.vimDeleteWordForward).toHaveBeenCalledWith(2);
      });

      it('should record command for repeat with dot', () => {
        const testBuffer = createMockBuffer('hello world test', [0, 0]);
        const { result } = renderVimHook(testBuffer);

        // Execute dw
        // dw を実行する
        act(() => {
          result.current.handleInput(makeKey('d'));
        });
        act(() => {
          result.current.handleInput(makeKey('w'));
        });

        vi.clearAllMocks();

        // Execute dot repeat
        // ドットで繰り返す
        act(() => {
          result.current.handleInput(makeKey('.'));
        });

        expect(testBuffer.vimDeleteWordForward).toHaveBeenCalledWith(1);
      });
    });

    describe('de (delete word end)', () => {
      it('should delete from cursor to end of current word', () => {
        const testBuffer = createMockBuffer('hello world test', [0, 1]);
        const { result } = renderVimHook(testBuffer);

        act(() => {
          result.current.handleInput(makeKey('d'));
        });
        act(() => {
          result.current.handleInput(makeKey('e'));
        });

        expect(testBuffer.vimDeleteWordEnd).toHaveBeenCalledWith(1);
      });

      it('should handle count with de', () => {
        const testBuffer = createMockBuffer('one two three four', [0, 0]);
        const { result } = renderVimHook(testBuffer);

        act(() => {
          result.current.handleInput(makeKey('3'));
        });
        act(() => {
          result.current.handleInput(makeKey('d'));
        });
        act(() => {
          result.current.handleInput(makeKey('e'));
        });

        expect(testBuffer.vimDeleteWordEnd).toHaveBeenCalledWith(3);
      });
    });

    describe('cw (change word forward)', () => {
      it('should change from cursor to start of next word and enter INSERT mode', () => {
        const testBuffer = createMockBuffer('hello world test', [0, 0]);
        const { result } = renderVimHook(testBuffer);

        act(() => {
          result.current.handleInput(makeKey('c'));
        });
        act(() => {
          result.current.handleInput(makeKey('w'));
        });

        expect(testBuffer.vimChangeWordForward).toHaveBeenCalledWith(1);
        expect(result.current.mode).toBe('INSERT');
        expect(mockVimContext.setVimMode).toHaveBeenCalledWith('INSERT');
      });

      it('should handle count with cw', () => {
        const testBuffer = createMockBuffer('one two three four', [0, 0]);
        const { result } = renderVimHook(testBuffer);

        act(() => {
          result.current.handleInput(makeKey('2'));
        });
        act(() => {
          result.current.handleInput(makeKey('c'));
        });
        act(() => {
          result.current.handleInput(makeKey('w'));
        });

        expect(testBuffer.vimChangeWordForward).toHaveBeenCalledWith(2);
        expect(result.current.mode).toBe('INSERT');
      });

      it('should be repeatable with dot', () => {
        const testBuffer = createMockBuffer('hello world test more', [0, 0]);
        const { result } = renderVimHook(testBuffer);

        // Execute cw
        // cw を実行する
        act(() => {
          result.current.handleInput(makeKey('c'));
        });
        act(() => {
          result.current.handleInput(makeKey('w'));
        });

        // Exit INSERT mode
        // INSERT モードを抜ける
        exitInsertMode(result);

        vi.clearAllMocks();
        mockVimContext.setVimMode.mockClear();

        // Execute dot repeat
        // ドットで繰り返す
        act(() => {
          result.current.handleInput(makeKey('.'));
        });

        expect(testBuffer.vimChangeWordForward).toHaveBeenCalledWith(1);
        expect(result.current.mode).toBe('INSERT');
      });
    });

    describe('ce (change word end)', () => {
      it('should change from cursor to end of word and enter INSERT mode', () => {
        const testBuffer = createMockBuffer('hello world test', [0, 1]);
        const { result } = renderVimHook(testBuffer);

        act(() => {
          result.current.handleInput(makeKey('c'));
        });
        act(() => {
          result.current.handleInput(makeKey('e'));
        });

        expect(testBuffer.vimChangeWordEnd).toHaveBeenCalledWith(1);
        expect(result.current.mode).toBe('INSERT');
      });

      it('should handle count with ce', () => {
        const testBuffer = createMockBuffer('one two three four', [0, 0]);
        const { result } = renderVimHook(testBuffer);

        act(() => {
          result.current.handleInput(makeKey('2'));
        });
        act(() => {
          result.current.handleInput(makeKey('c'));
        });
        act(() => {
          result.current.handleInput(makeKey('e'));
        });

        expect(testBuffer.vimChangeWordEnd).toHaveBeenCalledWith(2);
        expect(result.current.mode).toBe('INSERT');
      });
    });

    describe('cc (change line)', () => {
      it('should change entire line and enter INSERT mode', () => {
        const testBuffer = createMockBuffer('hello world\nsecond line', [0, 5]);
        const { result } = renderVimHook(testBuffer);

        act(() => {
          result.current.handleInput(makeKey('c'));
        });
        act(() => {
          result.current.handleInput(makeKey('c'));
        });

        expect(testBuffer.vimChangeLine).toHaveBeenCalledWith(1);
        expect(result.current.mode).toBe('INSERT');
      });

      it('should change multiple lines with count', () => {
        const testBuffer = createMockBuffer(
          'line1\nline2\nline3\nline4',
          [1, 0],
        );
        const { result } = renderVimHook(testBuffer);

        act(() => {
          result.current.handleInput(makeKey('3'));
        });
        act(() => {
          result.current.handleInput(makeKey('c'));
        });
        act(() => {
          result.current.handleInput(makeKey('c'));
        });

        expect(testBuffer.vimChangeLine).toHaveBeenCalledWith(3);
        expect(result.current.mode).toBe('INSERT');
      });

      it('should be repeatable with dot', () => {
        const testBuffer = createMockBuffer('line1\nline2\nline3', [0, 0]);
        const { result } = renderVimHook(testBuffer);

        // Execute cc
        // cc を実行する
        act(() => {
          result.current.handleInput(makeKey('c'));
        });
        act(() => {
          result.current.handleInput(makeKey('c'));
        });

        // Exit INSERT mode
        // INSERT モードを抜ける
        exitInsertMode(result);

        vi.clearAllMocks();
        mockVimContext.setVimMode.mockClear();

        // Execute dot repeat
        // ドットで繰り返す
        act(() => {
          result.current.handleInput(makeKey('.'));
        });

        expect(testBuffer.vimChangeLine).toHaveBeenCalledWith(1);
        expect(result.current.mode).toBe('INSERT');
      });
    });

    describe('db (delete word backward)', () => {
      it('should delete from cursor to start of previous word', () => {
        const testBuffer = createMockBuffer('hello world test', [0, 11]);
        const { result } = renderVimHook(testBuffer);

        act(() => {
          result.current.handleInput(makeKey('d'));
        });
        act(() => {
          result.current.handleInput(makeKey('b'));
        });

        expect(testBuffer.vimDeleteWordBackward).toHaveBeenCalledWith(1);
      });

      it('should handle count with db', () => {
        const testBuffer = createMockBuffer('one two three four', [0, 18]);
        const { result } = renderVimHook(testBuffer);

        act(() => {
          result.current.handleInput(makeKey('2'));
        });
        act(() => {
          result.current.handleInput(makeKey('d'));
        });
        act(() => {
          result.current.handleInput(makeKey('b'));
        });

        expect(testBuffer.vimDeleteWordBackward).toHaveBeenCalledWith(2);
      });
    });

    describe('cb (change word backward)', () => {
      it('should change from cursor to start of previous word and enter INSERT mode', () => {
        const testBuffer = createMockBuffer('hello world test', [0, 11]);
        const { result } = renderVimHook(testBuffer);

        act(() => {
          result.current.handleInput(makeKey('c'));
        });
        act(() => {
          result.current.handleInput(makeKey('b'));
        });

        expect(testBuffer.vimChangeWordBackward).toHaveBeenCalledWith(1);
        expect(result.current.mode).toBe('INSERT');
      });

      it('should handle count with cb', () => {
        const testBuffer = createMockBuffer('one two three four', [0, 18]);
        const { result } = renderVimHook(testBuffer);

        act(() => {
          result.current.handleInput(makeKey('3'));
        });
        act(() => {
          result.current.handleInput(makeKey('c'));
        });
        act(() => {
          result.current.handleInput(makeKey('b'));
        });

        expect(testBuffer.vimChangeWordBackward).toHaveBeenCalledWith(3);
        expect(result.current.mode).toBe('INSERT');
      });
    });

    // 【補足】保留状態（pendingOperator: d や c を押して次のモーションを待っている状態）が、
    // コマンドの完了や Esc で正しく解除されることを確認する。解除されないと、次の 'w' が移動ではなく削除になってしまう。
    describe('Pending state handling', () => {
      it('should clear pending delete state after dw', () => {
        const testBuffer = createMockBuffer('hello world', [0, 0]);
        const { result } = renderVimHook(testBuffer);

        // Press 'd' to enter pending delete state
        //
        // 日本語
        // 'd' を押して削除操作の続きを待つ状態にします。
        act(() => {
          result.current.handleInput(makeKey('d'));
        });

        // Complete with 'w'
        // 'w' で完了させる
        act(() => {
          result.current.handleInput(makeKey('w'));
        });

        // Next 'd' should start a new pending state, not continue the previous one
        //
        // 日本語
        // 次の 'd' では新たに続きの入力を待つはずです。前回の続きにはなりません。
        act(() => {
          result.current.handleInput(makeKey('d'));
        });

        // This should trigger dd (delete line), not an error
        //
        // 日本語
        // エラーになることなく dd（行の削除）が実行されるはずです。
        act(() => {
          result.current.handleInput(makeKey('d'));
        });

        expect(testBuffer.vimDeleteLine).toHaveBeenCalledWith(1);
      });

      it('should clear pending change state after cw', () => {
        const testBuffer = createMockBuffer('hello world', [0, 0]);
        const { result } = renderVimHook(testBuffer);

        // Execute cw
        // cw を実行する
        act(() => {
          result.current.handleInput(makeKey('c'));
        });
        act(() => {
          result.current.handleInput(makeKey('w'));
        });

        // Exit INSERT mode
        // INSERT モードを抜ける
        exitInsertMode(result);

        // Next 'c' should start a new pending state
        //
        // 日本語
        // 次の 'c' では新たに続きの入力を待つはずです。
        act(() => {
          result.current.handleInput(makeKey('c'));
        });
        act(() => {
          result.current.handleInput(makeKey('c'));
        });

        expect(testBuffer.vimChangeLine).toHaveBeenCalledWith(1);
      });

      it('should clear pending state with escape', () => {
        const testBuffer = createMockBuffer('hello world', [0, 0]);
        const { result } = renderVimHook(testBuffer);

        // Enter pending delete state
        // 削除の保留状態に入る
        act(() => {
          result.current.handleInput(makeKey('d'));
        });

        // Press escape to clear pending state
        //
        // 日本語
        // Esc を押して保留中の状態を解除します。
        act(() => {
          result.current.handleInput(makeKey('\u001b', 'escape'));
        });

        // Now 'w' should just move cursor, not delete
        //
        // 日本語
        // この時点で 'w' はカーソルを移動するだけで、削除は行わないはずです。
        act(() => {
          result.current.handleInput(makeKey('w'));
        });

        expect(testBuffer.vimDeleteWordForward).not.toHaveBeenCalled();
        // w should move to next word after clearing pending state
        //
        // 日本語
        // 保留状態を解除した後の w では、次の単語に移動するはずです。
        expect(testBuffer.vimMoveWordForward).toHaveBeenCalledWith(1);
      });
    });

    // 【補足】NORMAL モードでの Esc: 保留中の操作が無ければ処理せず false（グローバルの Esc 処理に任せる）、
    // 保留中の d があればそれを解除して true（Vim が消費した）を返すことを確認する。
    describe('NORMAL mode escape behavior', () => {
      it('should pass escape through when no pending operator is active', () => {
        mockVimContext.vimMode = 'NORMAL';
        const { result } = renderVimHook();

        const handled = result.current.handleInput(makeKey('\u001b', 'escape'));

        expect(handled).toBe(false);
      });

      it('should handle escape and clear pending operator', () => {
        mockVimContext.vimMode = 'NORMAL';
        const { result } = renderVimHook();

        act(() => {
          result.current.handleInput(makeKey('d'));
        });

        let handled: boolean | undefined;
        act(() => {
          handled = result.current.handleInput(makeKey('\u001b', 'escape'));
        });

        expect(handled).toBe(true);
      });
    });
  });

  // 【補足】INSERT モードでも、Ctrl+R（履歴の逆方向検索）や空バッファでの '!'（シェルモードへの切り替え）は
  // Vim が処理せず false を返して、アプリ側のショートカットに渡すことを確認する。
  // バッファに文字があるときの '!' は普通の文字としてバッファの handleInput に渡される。
  describe('Shell command pass-through', () => {
    it('should pass through ctrl+r in INSERT mode', () => {
      mockVimContext.vimMode = 'INSERT';
      const { result } = renderVimHook();

      const handled = result.current.handleInput({
        ...makeKey('r', 'r'),
        ctrl: true,
      });

      expect(handled).toBe(false);
    });

    it('should pass through ! in INSERT mode when buffer is empty', () => {
      mockVimContext.vimMode = 'INSERT';
      const emptyBuffer = createMockBuffer('');
      const { result } = renderVimHook(emptyBuffer);

      const handled = result.current.handleInput(makeKey('!'));

      expect(handled).toBe(false);
    });

    it('should handle ! as input in INSERT mode when buffer is not empty', () => {
      mockVimContext.vimMode = 'INSERT';
      const nonEmptyBuffer = createMockBuffer('not empty');
      const { result } = renderVimHook(nonEmptyBuffer);
      const key = makeKey('!', '!');

      act(() => {
        result.current.handleInput(key);
      });

      expect(nonEmptyBuffer.handleInput).toHaveBeenCalledWith(
        expect.objectContaining(key),
      );
    });
  });

  // Line operations (dd, cc) are tested in text-buffer.test.ts
  //
  // 日本語
  // 行単位の操作（dd、cc）は text-buffer.test.ts で検証しています。

  // 【補足】ここからは textBufferReducer（text-buffer.ts の純粋関数のリデューサー）を直接呼ぶ結合テスト。
  // initialState はバッファ状態の最小構成（行の配列、カーソル行・列、undo/redo スタック、表示領域の情報など）。
  // { type: 'vim_delete_word_end', payload: { count } } のようなアクションを渡し、返ってきた新しい状態を検証する。
  // リデューサーは元の状態を書き換えず新しい状態を返す（Redux と同じ不変更新の考え方）。
  describe('Reducer-based integration tests', () => {
    describe('de (delete word end)', () => {
      it('should delete from cursor to end of current word', () => {
        const initialState = {
          lines: ['hello world test'],
          cursorRow: 0,
          cursorCol: 1, // cursor on 'e' in "hello" （"hello" の 'e' の上にカーソル）
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_delete_word_end',
          payload: { count: 1 },
        });

        // Should delete "ello" (from cursor to end of word), leaving "h world test"
        // "ello"（カーソル位置から単語末まで）を削除し、"h world test" が残るはず。
        expect(result.lines).toEqual(['h world test']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(1);
      });

      it('should delete multiple word ends with count', () => {
        const initialState = {
          lines: ['hello world test more'],
          cursorRow: 0,
          cursorCol: 1, // cursor on 'e' in "hello" （"hello" の 'e' の上にカーソル）
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_delete_word_end',
          payload: { count: 2 },
        });

        // Should delete "ello world" (to end of second word), leaving "h test more"
        // "ello world"（2 つ目の単語末まで）を削除し、"h test more" が残るはず。
        expect(result.lines).toEqual(['h test more']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(1);
      });
    });

    describe('db (delete word backward)', () => {
      it('should delete from cursor to start of previous word', () => {
        const initialState = {
          lines: ['hello world test'],
          cursorRow: 0,
          cursorCol: 11, // cursor on 't' in "test" （"test" の 't' の上にカーソル）
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_delete_word_backward',
          payload: { count: 1 },
        });

        // Should delete "world" (previous word only), leaving "hello  test"
        // "world"（直前の単語のみ）を削除し、"hello  test" が残るはず。
        expect(result.lines).toEqual(['hello  test']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(6);
      });

      it('should delete multiple words backward with count', () => {
        const initialState = {
          lines: ['hello world test more'],
          cursorRow: 0,
          cursorCol: 17, // cursor on 'm' in "more" （"more" の 'm' の上にカーソル）
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_delete_word_backward',
          payload: { count: 2 },
        });

        // Should delete "world test " (two words backward), leaving "hello more"
        // "world test "（後方へ 2 単語）を削除し、"hello more" が残るはず。
        expect(result.lines).toEqual(['hello more']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(6);
      });
    });

    describe('cw (change word forward)', () => {
      it('should delete from cursor to start of next word', () => {
        const initialState = {
          lines: ['hello world test'],
          cursorRow: 0,
          cursorCol: 0, // cursor on 'h' in "hello" （"hello" の 'h' の上にカーソル）
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_change_word_forward',
          payload: { count: 1 },
        });

        // Should delete "hello " (word + space), leaving "world test"
        //
        // 日本語
        // 単語と空白の "hello " が削除され、"world test" が残るはずです。
        expect(result.lines).toEqual(['world test']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(0);
      });

      it('should change multiple words with count', () => {
        const initialState = {
          lines: ['hello world test more'],
          cursorRow: 0,
          cursorCol: 0,
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_change_word_forward',
          payload: { count: 2 },
        });

        // Should delete "hello world " (two words), leaving "test more"
        // "hello world "（2 単語）を削除し、"test more" が残るはず。
        expect(result.lines).toEqual(['test more']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(0);
      });
    });

    describe('ce (change word end)', () => {
      it('should change from cursor to end of current word', () => {
        const initialState = {
          lines: ['hello world test'],
          cursorRow: 0,
          cursorCol: 1, // cursor on 'e' in "hello" （"hello" の 'e' の上にカーソル）
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_change_word_end',
          payload: { count: 1 },
        });

        // Should delete "ello" (from cursor to end of word), leaving "h world test"
        // "ello"（カーソル位置から単語末まで）を削除し、"h world test" が残るはず。
        expect(result.lines).toEqual(['h world test']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(1);
      });

      it('should change multiple word ends with count', () => {
        const initialState = {
          lines: ['hello world test'],
          cursorRow: 0,
          cursorCol: 1, // cursor on 'e' in "hello" （"hello" の 'e' の上にカーソル）
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_change_word_end',
          payload: { count: 2 },
        });

        // Should delete "ello world" (to end of second word), leaving "h test"
        // "ello world"（2 つ目の単語末まで）を削除し、"h test" が残るはず。
        expect(result.lines).toEqual(['h test']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(1);
      });
    });

    describe('cb (change word backward)', () => {
      it('should change from cursor to start of previous word', () => {
        const initialState = {
          lines: ['hello world test'],
          cursorRow: 0,
          cursorCol: 11, // cursor on 't' in "test" （"test" の 't' の上にカーソル）
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_change_word_backward',
          payload: { count: 1 },
        });

        // Should delete "world" (previous word only), leaving "hello  test"
        // "world"（直前の単語のみ）を削除し、"hello  test" が残るはず。
        expect(result.lines).toEqual(['hello  test']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(6);
      });
    });

    describe('cc (change line)', () => {
      it('should clear the line and place cursor at the start', () => {
        const initialState = {
          lines: ['  hello world'],
          cursorRow: 0,
          cursorCol: 5, // cursor on 'o' （'o' の上にカーソル）
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_change_line',
          payload: { count: 1 },
        });

        expect(result.lines).toEqual(['']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(0);
      });
    });

    describe('dd (delete line)', () => {
      it('should delete the current line', () => {
        const initialState = {
          lines: ['line1', 'line2', 'line3'],
          cursorRow: 1,
          cursorCol: 2,
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_delete_line',
          payload: { count: 1 },
        });

        expect(result.lines).toEqual(['line1', 'line3']);
        expect(result.cursorRow).toBe(1);
        expect(result.cursorCol).toBe(0);
      });

      it('should delete multiple lines with count', () => {
        const initialState = {
          lines: ['line1', 'line2', 'line3', 'line4'],
          cursorRow: 1,
          cursorCol: 2,
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_delete_line',
          payload: { count: 2 },
        });

        // Should delete lines 1 and 2
        // 1 行目と 2 行目（0 始まりの行番号。'line2' と 'line3'）を削除するはず。
        expect(result.lines).toEqual(['line1', 'line4']);
        expect(result.cursorRow).toBe(1);
        expect(result.cursorCol).toBe(0);
      });

      it('should handle deleting last line', () => {
        const initialState = {
          lines: ['only line'],
          cursorRow: 0,
          cursorCol: 3,
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_delete_line',
          payload: { count: 1 },
        });

        // Should leave an empty line when deleting the only line
        // 唯一の行を削除した場合は、空行が 1 つ残るはず。
        expect(result.lines).toEqual(['']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(0);
      });
    });

    describe('D (delete to end of line)', () => {
      it('should delete from cursor to end of line', () => {
        const initialState = {
          lines: ['hello world test'],
          cursorRow: 0,
          cursorCol: 6, // cursor on 'w' in "world" （"world" の 'w' の上にカーソル）
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_delete_to_end_of_line',
        });

        // Should delete "world test", leaving "hello "
        // "world test" を削除し、"hello " が残るはず。
        expect(result.lines).toEqual(['hello ']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(6);
      });

      it('should handle D at end of line', () => {
        const initialState = {
          lines: ['hello world'],
          cursorRow: 0,
          cursorCol: 11, // cursor at end （カーソルは行末）
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_delete_to_end_of_line',
        });

        // Should not change anything when at end of line
        // 行末にいる場合は何も変わらないはず。
        expect(result.lines).toEqual(['hello world']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(11);
      });
    });

    describe('C (change to end of line)', () => {
      it('should change from cursor to end of line', () => {
        const initialState = {
          lines: ['hello world test'],
          cursorRow: 0,
          cursorCol: 6, // cursor on 'w' in "world" （"world" の 'w' の上にカーソル）
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_change_to_end_of_line',
        });

        // Should delete "world test", leaving "hello "
        // "world test" を削除し、"hello " が残るはず。
        expect(result.lines).toEqual(['hello ']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(6);
      });

      it('should handle C at beginning of line', () => {
        const initialState = {
          lines: ['hello world'],
          cursorRow: 0,
          cursorCol: 0,
          preferredCol: null,
          undoStack: [],
          redoStack: [],
          clipboard: null,
          selectionAnchor: null,
          viewportWidth: 80,
          viewportHeight: 24,
          visualLayout: {
            visualLines: [],
            logicalToVisualMap: [],
            visualToLogicalMap: [],
          },
        };

        const result = textBufferReducer(initialState, {
          type: 'vim_change_to_end_of_line',
        });

        // Should delete entire line content
        // 行の内容全体を削除するはず。
        expect(result.lines).toEqual(['']);
        expect(result.cursorRow).toBe(0);
        expect(result.cursorCol).toBe(0);
      });
    });
  });

  // 【補足】後から追加された Vim コマンド（u, r, ~, J, >>, <<, W/B/E, f/F/t/T, ;/,, y/Y, p/P, Enter）のテスト。
  // renderHook で useVim を直接描画し、モックバッファへの呼び出しやカーソル位置を検証する。
  // replaceRange(開始行, 開始列, 終了行, 終了列, 置換文字列) は範囲をまとめて置き換えるバッファのメソッド。
  describe('New vim commands', () => {
    describe('u (undo)', () => {
      it('should undo last operation', () => {
        const buffer = createMockBuffer('hello world');
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('x')));
        act(() => result.current.handleInput(makeKey('u')));

        // Undo should call buffer.undo()
        // undo は buffer.undo() を呼ぶはず。
        expect(buffer.undo).toHaveBeenCalled();
      });
    });

    describe('r (replace char)', () => {
      it('should replace character under cursor', () => {
        const buffer = createMockBuffer('hello world', [0, 0]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('r')));
        act(() => result.current.handleInput(makeKey('x')));

        // Should replace 'h' with 'x' using replaceRange
        // replaceRange で 'h' を 'x' に置き換えるはず。
        expect(buffer.replaceRange).toHaveBeenCalledWith(0, 0, 0, 1, 'x');
      });
    });

    describe('~ (toggle case)', () => {
      it('should toggle case of character under cursor', () => {
        const buffer = createMockBuffer('Hello', [0, 0]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('~')));

        // Should replace 'H' with 'h' and move cursor right
        // 'H' を 'h' に置き換え、カーソルを右へ移動するはず。
        expect(buffer.replaceRange).toHaveBeenCalledWith(0, 0, 0, 1, 'h');
      });
    });

    describe('J (join lines)', () => {
      it('should join current line with next line', () => {
        const buffer = createMockBuffer('hello\nworld', [0, 5]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('J')));

        // Should call replaceRange to join lines
        // replaceRange を呼んで 2 行を連結するはず。
        expect(buffer.replaceRange).toHaveBeenCalledWith(
          0,
          0,
          1,
          5,
          'hello world',
        );
      });
    });

    describe('>> (indent line)', () => {
      it('should indent current line', () => {
        const buffer = createMockBuffer('hello', [0, 0]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('>')));
        act(() => result.current.handleInput(makeKey('>')));

        // Should replace entire line with indented version (atomic operation)
        // 行全体をインデントした版に置き換えるはず（1 回の操作で行う＝undo 1 回で戻せる）。
        expect(buffer.replaceRange).toHaveBeenCalledWith(0, 0, 0, 5, '  hello');
      });
    });

    describe('<< (unindent line)', () => {
      it('should unindent current line', () => {
        const buffer = createMockBuffer('  hello', [0, 2]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('<')));
        act(() => result.current.handleInput(makeKey('<')));

        // Should replace entire line with outdented version (atomic operation)
        // 行全体をインデントを減らした版に置き換えるはず（1 回の操作で行う）。
        expect(buffer.replaceRange).toHaveBeenCalledWith(0, 0, 0, 7, 'hello');
      });
    });

    describe('W (big word forward)', () => {
      it('should move to next big word', () => {
        const buffer = createMockBuffer('hello.world test', [0, 0]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('W')));

        // Should move to start of 'test' (col 12)
        // 'test' の先頭（列 12）へ移動するはず。
        // 【補足】W は空白区切りの「大きな単語（WORD）」単位で移動するので、'.' を含む 'hello.world' は 1 単語扱い。
        // 実装は行頭へ移動してから目的の列まで右へ動かすため、vimMoveToLineStart と vimMoveRight(12) が呼ばれる。
        expect(buffer.vimMoveToLineStart).toHaveBeenCalled();
        expect(buffer.vimMoveRight).toHaveBeenCalledWith(12);
      });
    });

    describe('B (big word backward)', () => {
      it('should move to previous big word', () => {
        const buffer = createMockBuffer('hello.world test', [0, 12]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('B')));

        // Should move to start of 'hello.world' (col 0)
        // 'hello.world' の先頭（列 0）へ移動するはず。
        expect(buffer.vimMoveToLineStart).toHaveBeenCalled();
        expect(buffer.vimMoveRight).toHaveBeenCalledWith(0);
      });
    });

    describe('E (big word end)', () => {
      it('should move to end of big word', () => {
        const buffer = createMockBuffer('hello.world test', [0, 0]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('E')));

        // Should move to end of 'hello.world' (col 10)
        // 'hello.world' の末尾（列 10）へ移動するはず。
        expect(buffer.vimMoveToLineStart).toHaveBeenCalled();
        expect(buffer.vimMoveRight).toHaveBeenCalledWith(10);
      });
    });

    describe('f (find char forward)', () => {
      it('should find character forward on line', () => {
        const buffer = createMockBuffer('hello world', [0, 0]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('f')));
        act(() => result.current.handleInput(makeKey('o')));

        // Should set cursor to first 'o' (position 4)
        // 最初の 'o'（位置 4）にカーソルを置くはず。
        expect(buffer.cursor[1]).toBe(4);
      });
    });

    describe('F (find char backward)', () => {
      it('should find character backward on line', () => {
        const buffer = createMockBuffer('hello world', [0, 9]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('F')));
        act(() => result.current.handleInput(makeKey('o')));

        // Should set cursor to 'o' in 'world' (position 7)
        // 'world' 内の 'o'（位置 7）にカーソルを置くはず。
        expect(buffer.cursor[1]).toBe(7);
      });
    });

    describe('t (find char forward before)', () => {
      it('should find character forward and stop before it', () => {
        const buffer = createMockBuffer('hello world', [0, 0]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('t')));
        act(() => result.current.handleInput(makeKey('o')));

        // Should set cursor to position 3 (before 'o')
        // 位置 3（'o' の手前）にカーソルを置くはず。
        expect(buffer.cursor[1]).toBe(3);
      });
    });

    describe('T (find char backward after)', () => {
      it('should find character backward and stop after it', () => {
        const buffer = createMockBuffer('hello world', [0, 9]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('T')));
        act(() => result.current.handleInput(makeKey('o')));

        // Should set cursor to position 8 (after 'o' in world)
        // 位置 8（'world' 内の 'o' の直後）にカーソルを置くはず。
        expect(buffer.cursor[1]).toBe(8);
      });
    });

    describe('; (repeat find)', () => {
      it('should repeat last f command', () => {
        const buffer = createMockBuffer('hello world', [0, 0]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        // First find 'o'
        // まず 'o' を探す
        act(() => result.current.handleInput(makeKey('f')));
        act(() => result.current.handleInput(makeKey('o')));

        expect(buffer.cursor[1]).toBe(4);

        // Repeat find
        // 検索を繰り返す
        act(() => result.current.handleInput(makeKey(';')));

        // Should find next 'o' in 'world' (position 7)
        // 'world' 内の次の 'o'（位置 7）が見つかるはず。
        expect(buffer.cursor[1]).toBe(7);
      });
    });

    describe(', (reverse repeat find)', () => {
      it('should reverse repeat last f command', () => {
        const buffer = createMockBuffer('hello world', [0, 0]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        // First find 'o' forward (finds at position 4)
        // まず前方へ 'o' を探す（位置 4 で見つかる）
        act(() => result.current.handleInput(makeKey('f')));
        act(() => result.current.handleInput(makeKey('o')));

        expect(buffer.cursor[1]).toBe(4);

        // Reverse repeat find - should go back to previous 'o' (none before position 0, stays at 4)
        // 逆方向に検索を繰り返す — 前の 'o' へ戻るはずだが、位置 4 より前に 'o' は無いので 4 に留まる。
        act(() => result.current.handleInput(makeKey(',')));

        // No 'o' before position 0, so stays at 4
        // 前に 'o' は無いので、4 のまま。
        expect(buffer.cursor[1]).toBe(4);
      });
    });

    describe('y (yank)', () => {
      it('should yank line with yy for later paste', () => {
        const buffer = createMockBuffer('hello world', [0, 5]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('y')));
        act(() => result.current.handleInput(makeKey('y')));

        // Paste on last line should append at line end
        // 最終行での（行単位の）貼り付けは、行末に追加されるはず。
        // 【補足】yy でヤンクした内容は行単位（linewise）なので、p は「次の行」として '\nhello world' を行末に挿入する。
        act(() => result.current.handleInput(makeKey('p')));

        expect(buffer.replaceRange).toHaveBeenCalledWith(
          0,
          11,
          0,
          11,
          '\nhello world',
        );
      });
    });

    describe('Y (yank line)', () => {
      it('should yank entire line for later paste', () => {
        const buffer = createMockBuffer('hello world', [0, 5]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('Y')));

        // Paste should insert the yanked line above current line
        // 貼り付け（P）はヤンクした行を現在行の上に挿入するはず。
        act(() => result.current.handleInput(makeKey('P')));

        expect(buffer.replaceRange).toHaveBeenCalledWith(
          0,
          0,
          0,
          0,
          'hello world\n',
        );
      });
    });

    describe('p (paste after)', () => {
      // 【補足】useVim の第 3 引数 onPaste は、p/P で貼り付ける「直前」に呼ばれるコールバック。
      // AppContainer.tsx では invalidateSubmittedPromptProvenance（履歴などから取り込んだ入力の由来情報を無効化する処理）を渡している。
      // onPaste の中で replaceRange がまだ呼ばれていないことを確認し、「貼り付け前に無効化する」順序を保証している。
      it.each(['p', 'P'])(
        'invalidates imported text before %s inserts a register value',
        (key) => {
          const buffer = createMockBuffer('workflow history', [0, 0]);
          const onPaste = vi.fn(() => {
            expect(buffer.replaceRange).not.toHaveBeenCalled();
          });
          const { result } = renderHook(() =>
            useVim(
              buffer as unknown as TextBuffer,
              mockHandleFinalSubmit,
              onPaste,
            ),
          );
          act(() => result.current.handleInput(makeKey('y')));
          act(() => result.current.handleInput(makeKey('w')));
          expect(onPaste).not.toHaveBeenCalled();
          act(() => result.current.handleInput(makeKey(key)));
          expect(onPaste).toHaveBeenCalledOnce();
          expect(buffer.replaceRange).toHaveBeenCalledOnce();
        },
      );

      // 【補足】貼り付ける内容が空（レジスタもクリップボードも空）の場合は、何も変わらないので onPaste を呼ばないことを確認する。
      it.each(['p', 'P'])('does not invalidate an empty %s paste', (key) => {
        vi.mocked(execFileSync).mockReturnValue('');
        const onPaste = vi.fn();
        const { result } = renderHook(() =>
          useVim(mockBuffer as TextBuffer, mockHandleFinalSubmit, onPaste),
        );
        act(() => result.current.handleInput(makeKey(key)));
        expect(onPaste).not.toHaveBeenCalled();
      });

      it('should paste after cursor', () => {
        const buffer = createMockBuffer('hello world', [0, 0]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        // yw from col 0 yanks 'hello ' (word + trailing space)
        // 列 0 からの yw は 'hello '（単語 + 後ろの空白）をヤンクする
        act(() => result.current.handleInput(makeKey('y')));
        act(() => result.current.handleInput(makeKey('w')));

        // Paste after cursor at col 1 (col + 1)
        // カーソルの後ろ（列 0 + 1 = 列 1）に貼り付ける
        act(() => result.current.handleInput(makeKey('p')));

        expect(buffer.replaceRange).toHaveBeenCalledWith(0, 1, 0, 1, 'hello ');
        expect(buffer.vimMoveLeft).toHaveBeenCalledWith(1);
      });
    });

    describe('P (paste before)', () => {
      it('should paste before cursor', () => {
        const buffer = createMockBuffer('hello world', [0, 0]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        // yw from col 0 yanks 'hello '
        // 列 0 からの yw は 'hello ' をヤンクする
        act(() => result.current.handleInput(makeKey('y')));
        act(() => result.current.handleInput(makeKey('w')));

        // Paste before cursor at col 0
        // カーソルの前（列 0）に貼り付ける
        act(() => result.current.handleInput(makeKey('P')));

        expect(buffer.replaceRange).toHaveBeenCalledWith(0, 0, 0, 0, 'hello ');
      });
    });

    // 【補足】Windows でのシステムクリップボードからの貼り付けのテスト。vim.ts の readClipboard() は
    // win32 では PowerShell の Get-Clipboard を execFileSync で同期実行する。
    // Object.defineProperty で process.platform を 'win32' に偽装し（通常は読み取り専用のため）、afterEach で元に戻す。
    // execFileSync のモックの戻り値で「クリップボードの中身」を差し替えている。
    describe('system clipboard paste on Windows', () => {
      const realPlatform = process.platform;

      beforeEach(() => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        (execFileSync as unknown as Mock).mockReset();
      });

      afterEach(() => {
        Object.defineProperty(process, 'platform', { value: realPlatform });
      });

      it('pastes a single-line clipboard characterwise', () => {
        // Get-Clipboard renders the clipboard with a trailing CRLF.
        // Get-Clipboard はクリップボードの内容の末尾に CRLF を付けて出力する。
        (execFileSync as unknown as Mock).mockReturnValue('hello\r\n');
        const buffer = createMockBuffer('foo bar', [0, 3]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('p')));

        // Trailing CRLF stripped: pasted after the cursor, not as a new line.
        // 末尾の CRLF は取り除かれる: 新しい行としてではなく、カーソルの後ろに文字単位で貼り付けられる。
        expect(buffer.replaceRange).toHaveBeenCalledWith(0, 4, 0, 4, 'hello');
        expect(buffer.vimMoveLeft).toHaveBeenCalledWith(1);
      });

      // 【補足】CRLF を LF に正規化し、複数行の内容は行単位（linewise）で現在行の下に貼り付けることを確認する。
      it('normalizes CRLF and pastes a multi-line clipboard linewise', () => {
        (execFileSync as unknown as Mock).mockReturnValue('line1\r\nline2\r\n');
        const buffer = createMockBuffer('foo', [0, 0]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('p')));

        expect(buffer.replaceRange).toHaveBeenCalledWith(
          0,
          3,
          0,
          3,
          '\nline1\nline2',
        );
      });

      it('reads the clipboard with -NoProfile, pinned UTF-8 output, and a generous timeout', () => {
        (execFileSync as unknown as Mock).mockReturnValue('');
        const buffer = createMockBuffer('foo', [0, 0]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('p')));

        expect(execFileSync).toHaveBeenCalledWith(
          'powershell',
          [
            '-NoProfile',
            '-c',
            '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard',
          ],
          expect.objectContaining({ timeout: 5000 }),
        );
      });

      it('pastes a multi-line clipboard below the cursor line mid-buffer', () => {
        (execFileSync as unknown as Mock).mockReturnValue('line1\r\nline2\r\n');
        const buffer = createMockBuffer('top\nbottom', [0, 0]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('p')));

        expect(buffer.replaceRange).toHaveBeenCalledWith(
          1,
          0,
          1,
          0,
          'line1\nline2\n',
        );
        expect(buffer.vimMoveToLine).toHaveBeenCalledWith(2);
      });

      // 【補足】クリップボードの読み取りに一度失敗したら、その後は PowerShell を起動し直さないことを確認する。
      // 失敗を覚えるフラグ（win32ClipboardUnavailable）は vim.ts のモジュールレベル変数なので、
      // vi.resetModules() でモジュールのキャッシュを捨て、動的 import で新しく読み込んだ useVim を使ってフラグを初期状態から始めている。
      it('remembers a failed clipboard read and does not respawn powershell', async () => {
        vi.resetModules();
        const { useVim: freshUseVim } = await import('./vim.js');
        (execFileSync as unknown as Mock).mockImplementation(() => {
          throw new Error('spawn powershell ETIMEDOUT');
        });
        const buffer = createMockBuffer('foo', [0, 0]);
        const { result } = renderHook(() =>
          freshUseVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('p')));
        act(() => result.current.handleInput(makeKey('p')));

        expect(execFileSync).toHaveBeenCalledTimes(1);
      });

      // 【補足】クリップボードの読み取りが例外を投げても、例外を外に漏らさず（握りつぶし）、何も貼り付けないことを確認する。
      it('swallows a failing clipboard read and pastes nothing', () => {
        (execFileSync as unknown as Mock).mockImplementation(() => {
          throw new Error('spawn powershell ETIMEDOUT');
        });
        const buffer = createMockBuffer('foo', [0, 0]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        expect(() =>
          act(() => result.current.handleInput(makeKey('p'))),
        ).not.toThrow();
        expect(buffer.replaceRange).not.toHaveBeenCalled();
      });
    });

    // 【補足】NORMAL モードで Enter を押すと入力を送信する。空文字や空白だけの入力は送信しない。
    describe('Enter (submit in NORMAL mode)', () => {
      it('should submit text when Enter is pressed in NORMAL mode', () => {
        const buffer = createMockBuffer('hello world');
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('\r', 'return')));

        expect(mockHandleFinalSubmit).toHaveBeenCalledWith('hello world');
        expect(buffer.setText).not.toHaveBeenCalled();
      });

      it('should not submit empty text', () => {
        const buffer = createMockBuffer('');
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('\r', 'return')));

        expect(mockHandleFinalSubmit).not.toHaveBeenCalled();
      });

      it('should not submit whitespace-only text', () => {
        const buffer = createMockBuffer('   ');
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        act(() => result.current.handleInput(makeKey('\r', 'return')));

        expect(mockHandleFinalSubmit).not.toHaveBeenCalled();
      });
    });
  });

  // 【補足】d（削除オペレーター）の保留中に別のコマンドが実行された場合、保留状態が解除されることを確認する。
  // 各テストとも最後に 'w' を押し、削除（vimDeleteWordForward）ではなく単なる移動（vimMoveWordForward）になることで確認している。
  describe('Pending operator clearing', () => {
    it.each(['r', 'f', 'F', 't', 'T'] as const)(
      'should clear pending operator on Escape during char-read (%s)',
      (key) => {
        const buffer = createMockBuffer('hello world', [0, 0]);
        const { result } = renderHook(() =>
          useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
        );

        // Set pending operator d
        // 削除オペレーター d を保留にする
        act(() => result.current.handleInput(makeKey('d')));

        // Enter char-read mode
        // 1 文字待ちモードに入る
        act(() => result.current.handleInput(makeKey(key)));

        // Press Escape to cancel
        // Esc を押して取り消す
        act(() => result.current.handleInput(makeKey('\u001b', 'escape')));

        // Now w should just move cursor, not delete
        // ここで w は削除ではなく、カーソル移動だけになるはず
        act(() => result.current.handleInput(makeKey('w')));

        expect(buffer.vimDeleteWordForward).not.toHaveBeenCalled();
        expect(buffer.vimMoveWordForward).toHaveBeenCalledWith(1);
      },
    );

    it('should clear pending operator on ~ (toggle case)', () => {
      const buffer = createMockBuffer('Hello', [0, 0]);
      const { result } = renderHook(() =>
        useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
      );

      // Set pending operator d
      // 削除オペレーター d を保留にする
      act(() => result.current.handleInput(makeKey('d')));

      // Press ~ to toggle case
      // ~ を押して大文字・小文字を切り替える
      act(() => result.current.handleInput(makeKey('~')));

      // Now w should just move cursor, not delete
      // ここで w は削除ではなく、カーソル移動だけになるはず
      act(() => result.current.handleInput(makeKey('w')));

      expect(buffer.vimDeleteWordForward).not.toHaveBeenCalled();
      expect(buffer.vimMoveWordForward).toHaveBeenCalledWith(1);
    });

    it('should clear pending operator on u (undo)', () => {
      const buffer = createMockBuffer('Hello', [0, 0]);
      const { result } = renderHook(() =>
        useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
      );

      // Set pending operator d
      // 削除オペレーター d を保留にする
      act(() => result.current.handleInput(makeKey('d')));

      // Press u to undo
      // u を押して元に戻す（undo）
      act(() => result.current.handleInput(makeKey('u')));

      // Now w should just move cursor, not delete
      // ここで w は削除ではなく、カーソル移動だけになるはず
      act(() => result.current.handleInput(makeKey('w')));

      expect(buffer.vimDeleteWordForward).not.toHaveBeenCalled();
      expect(buffer.vimMoveWordForward).toHaveBeenCalledWith(1);
    });

    it('should clear pending operator on J (join lines)', () => {
      const buffer = createMockBuffer('hello\nworld', [0, 0]);
      const { result } = renderHook(() =>
        useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
      );

      // Set pending operator d
      // 削除オペレーター d を保留にする
      act(() => result.current.handleInput(makeKey('d')));

      // Press J to join lines
      // J を押して行を連結する
      act(() => result.current.handleInput(makeKey('J')));

      // Now w should just move cursor, not delete
      // ここで w は削除ではなく、カーソル移動だけになるはず
      act(() => result.current.handleInput(makeKey('w')));

      expect(buffer.vimDeleteWordForward).not.toHaveBeenCalled();
      expect(buffer.vimMoveWordForward).toHaveBeenCalledWith(1);
    });

    it('should clear pending operator on x (delete char)', () => {
      const buffer = createMockBuffer('hello world', [0, 0]);
      const { result } = renderHook(() =>
        useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
      );

      // Set pending operator d
      // 削除オペレーター d を保留にする
      act(() => result.current.handleInput(makeKey('d')));

      // Press x to delete char
      // x を押して 1 文字削除する
      act(() => result.current.handleInput(makeKey('x')));

      // Now w should just move cursor, not delete
      // ここで w は削除ではなく、カーソル移動だけになるはず
      act(() => result.current.handleInput(makeKey('w')));

      expect(buffer.vimDeleteWordForward).not.toHaveBeenCalled();
      expect(buffer.vimMoveWordForward).toHaveBeenCalledWith(1);
    });

    it('should clear pending operator on D (delete to EOL)', () => {
      const buffer = createMockBuffer('hello world', [0, 0]);
      const { result } = renderHook(() =>
        useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
      );

      // Set pending operator d
      // 削除オペレーター d を保留にする
      act(() => result.current.handleInput(makeKey('d')));

      // Press D to delete to EOL
      // D を押して行末まで削除する
      act(() => result.current.handleInput(makeKey('D')));

      // Now w should just move cursor, not delete
      // ここで w は削除ではなく、カーソル移動だけになるはず
      act(() => result.current.handleInput(makeKey('w')));

      expect(buffer.vimDeleteWordForward).not.toHaveBeenCalled();
      expect(buffer.vimMoveWordForward).toHaveBeenCalledWith(1);
    });

    it('should clear pending operator on C (change to EOL)', () => {
      const buffer = createMockBuffer('hello world', [0, 0]);
      const { result } = renderHook(() =>
        useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
      );

      // Set pending operator d
      // 削除オペレーター d を保留にする
      act(() => result.current.handleInput(makeKey('d')));

      // Press C to change to EOL (enters INSERT mode)
      // C を押して行末まで変更する（INSERT モードに入る）
      act(() => result.current.handleInput(makeKey('C')));

      // C enters INSERT mode, so pending operator should be cleared
      // We can verify by checking that vimDeleteWordForward was not called
      // (which would happen if pending d was still active)
      // C で INSERT モードに入るので、保留中のオペレーターは解除されるはず。
      // vimDeleteWordForward が呼ばれていないことで確認できる
      // （保留中の d がまだ有効なら呼ばれてしまうため）。
      expect(buffer.vimDeleteWordForward).not.toHaveBeenCalled();
    });

    it('should clear pending operator on Y (yank line)', () => {
      const buffer = createMockBuffer('hello world', [0, 0]);
      const { result } = renderHook(() =>
        useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
      );

      // Set pending operator d
      // 削除オペレーター d を保留にする
      act(() => result.current.handleInput(makeKey('d')));

      // Press Y to yank line
      // Y を押して行をヤンクする
      act(() => result.current.handleInput(makeKey('Y')));

      // Now w should just move cursor, not delete
      // ここで w は削除ではなく、カーソル移動だけになるはず
      act(() => result.current.handleInput(makeKey('w')));

      expect(buffer.vimDeleteWordForward).not.toHaveBeenCalled();
      expect(buffer.vimMoveWordForward).toHaveBeenCalledWith(1);
    });

    it('should clear pending operator on . (dot repeat)', () => {
      const buffer = createMockBuffer('hello world', [0, 0]);
      const { result } = renderHook(() =>
        useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
      );

      // Set pending operator d
      // 削除オペレーター d を保留にする
      act(() => result.current.handleInput(makeKey('d')));

      // Press . to repeat
      // . を押して繰り返す
      act(() => result.current.handleInput(makeKey('.')));

      // Now w should just move cursor, not delete
      // ここで w は削除ではなく、カーソル移動だけになるはず
      act(() => result.current.handleInput(makeKey('w')));

      expect(buffer.vimDeleteWordForward).not.toHaveBeenCalled();
      expect(buffer.vimMoveWordForward).toHaveBeenCalledWith(1);
    });
  });

  // 【補足】d + h/l/j/k（移動キーと組み合わせた削除）が、バッファの vimDeleteMovement(方向, 回数) に変換されることを確認する。
  describe('Delete movement (dh, dl, dj, dk)', () => {
    it('should delete character to the left with dh', () => {
      const buffer = createMockBuffer('hello world', [0, 5]);
      const { result } = renderHook(() =>
        useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
      );

      act(() => result.current.handleInput(makeKey('d')));
      act(() => result.current.handleInput(makeKey('h')));

      expect(buffer.vimDeleteMovement).toHaveBeenCalledWith('h', 1);
    });

    it('should delete character to the right with dl', () => {
      const buffer = createMockBuffer('hello world', [0, 5]);
      const { result } = renderHook(() =>
        useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
      );

      act(() => result.current.handleInput(makeKey('d')));
      act(() => result.current.handleInput(makeKey('l')));

      expect(buffer.vimDeleteMovement).toHaveBeenCalledWith('l', 1);
    });

    it('should delete current and next line with dj', () => {
      const buffer = createMockBuffer('line1\nline2\nline3', [0, 0]);
      const { result } = renderHook(() =>
        useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
      );

      act(() => result.current.handleInput(makeKey('d')));
      act(() => result.current.handleInput(makeKey('j')));

      expect(buffer.vimDeleteMovement).toHaveBeenCalledWith('j', 1);
    });

    it('should delete current and previous line with dk', () => {
      const buffer = createMockBuffer('line1\nline2\nline3', [1, 0]);
      const { result } = renderHook(() =>
        useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
      );

      act(() => result.current.handleInput(makeKey('d')));
      act(() => result.current.handleInput(makeKey('k')));

      expect(buffer.vimDeleteMovement).toHaveBeenCalledWith('k', 1);
    });
  });

  // 【補足】y + h/l/j/k（移動キーと組み合わせたヤンク）はテキストを変更しないので、
  // 削除系のバッファメソッドが呼ばれないことを確認する（内容は Vim 内部のレジスタに保存されるだけ）。
  describe('Yank movement (yh, yl, yj, yk)', () => {
    it('should yank character to the left with yh', () => {
      const buffer = createMockBuffer('hello world', [0, 5]);
      const { result } = renderHook(() =>
        useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
      );

      act(() => result.current.handleInput(makeKey('y')));
      act(() => result.current.handleInput(makeKey('h')));

      // Yank movement doesn't call buffer methods, just updates register
      // 移動を伴うヤンクはバッファのメソッドを呼ばず、レジスタを更新するだけ。
      expect(buffer.vimDeleteMovement).not.toHaveBeenCalled();
    });

    it('should yank character to the right with yl', () => {
      const buffer = createMockBuffer('hello world', [0, 5]);
      const { result } = renderHook(() =>
        useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
      );

      act(() => result.current.handleInput(makeKey('y')));
      act(() => result.current.handleInput(makeKey('l')));

      expect(buffer.vimDeleteMovement).not.toHaveBeenCalled();
    });

    it('should yank current and next line with yj', () => {
      const buffer = createMockBuffer('line1\nline2\nline3', [0, 0]);
      const { result } = renderHook(() =>
        useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
      );

      act(() => result.current.handleInput(makeKey('y')));
      act(() => result.current.handleInput(makeKey('j')));

      expect(buffer.vimDeleteMovement).not.toHaveBeenCalled();
    });

    it('should yank current and previous line with yk', () => {
      const buffer = createMockBuffer('line1\nline2\nline3', [1, 0]);
      const { result } = renderHook(() =>
        useVim(buffer as unknown as TextBuffer, mockHandleFinalSubmit),
      );

      act(() => result.current.handleInput(makeKey('y')));
      act(() => result.current.handleInput(makeKey('k')));

      expect(buffer.vimDeleteMovement).not.toHaveBeenCalled();
    });
  });
});
