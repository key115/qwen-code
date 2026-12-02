/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useReducer, useEffect, useRef } from 'react';
import type { Key } from './useKeypress.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import { useVimMode } from '../contexts/VimModeContext.js';
import { runLogger } from '@qwen-code/core';
import { Command } from '../key/keyMatchers.js';
import { useKeyMatchers } from './useKeyMatchers.js';
import { useRegisterKeyboardContext } from '../contexts/KeyboardContextRegistry.js';
import { useRegisterFallbackHandler } from '../contexts/ActionHandlerRegistry.js';
import { toCodePoints } from '../utils/textUtils.js';

export type VimMode = 'NORMAL' | 'INSERT';

// Constants
// 定数
const DIGIT_MULTIPLIER = 10;
const DEFAULT_COUNT = 1;
const DIGIT_1_TO_9 = /^[1-9]$/;
const DOUBLE_ESCAPE_TIMEOUT_MS = 500; // Timeout for double-escape to clear input（Esc の2回押しで入力を消去する際の、押下間隔の上限。）

// Command types
// コマンドの種類。
const CMD_TYPES = {
  DELETE_WORD_FORWARD: 'dw',
  DELETE_WORD_BACKWARD: 'db',
  DELETE_WORD_END: 'de',
  DELETE_BIG_WORD_FORWARD: 'dW',
  DELETE_BIG_WORD_BACKWARD: 'dB',
  DELETE_BIG_WORD_END: 'dE',
  CHANGE_WORD_FORWARD: 'cw',
  CHANGE_WORD_BACKWARD: 'cb',
  CHANGE_WORD_END: 'ce',
  CHANGE_BIG_WORD_FORWARD: 'cW',
  CHANGE_BIG_WORD_BACKWARD: 'cB',
  CHANGE_BIG_WORD_END: 'cE',
  DELETE_CHAR: 'x',
  DELETE_CHAR_BEFORE: 'X',
  TOGGLE_CASE: '~',
  REPLACE_CHAR: 'r',
  DELETE_LINE: 'dd',
  CHANGE_LINE: 'cc',
  DELETE_TO_EOL: 'D',
  CHANGE_TO_EOL: 'C',
  CHANGE_MOVEMENT: {
    LEFT: 'ch',
    DOWN: 'cj',
    UP: 'ck',
    RIGHT: 'cl',
  },
  DELETE_MOVEMENT: {
    LEFT: 'dh',
    DOWN: 'dj',
    UP: 'dk',
    RIGHT: 'dl',
  },
  DELETE_TO_SOL: 'd0',
  DELETE_TO_FIRST_NONWS: 'd^',
  CHANGE_TO_SOL: 'c0',
  CHANGE_TO_FIRST_NONWS: 'c^',
  DELETE_TO_FIRST_LINE: 'dgg',
  DELETE_TO_LAST_LINE: 'dG',
  CHANGE_TO_FIRST_LINE: 'cgg',
  CHANGE_TO_LAST_LINE: 'cG',
  YANK_LINE: 'yy',
  YANK_WORD_FORWARD: 'yw',
  YANK_BIG_WORD_FORWARD: 'yW',
  YANK_WORD_END: 'ye',
  YANK_BIG_WORD_END: 'yE',
  YANK_TO_EOL: 'y$',
  PASTE_AFTER: 'p',
  PASTE_BEFORE: 'P',
} as const;

type PendingFindOp = {
  op: 'f' | 'F' | 't' | 'T' | 'r';
  operator: 'd' | 'c' | undefined;
  count: number; // captured at keypress time, before CLEAR_PENDING_STATES resets it（CLEAR_PENDING_STATES でリセットされる前に、キーを押した時点の値を記録する。）
};

const createClearPendingState = () => ({
  count: 0,
  pendingOperator: null as 'g' | 'd' | 'c' | 'dg' | 'cg' | null,
  pendingFindOp: undefined as PendingFindOp | undefined,
});

type VimState = {
  mode: VimMode;
  count: number;
  pendingOperator: 'g' | 'd' | 'c' | 'y' | 'dg' | 'cg' | null;
  pendingFindOp: PendingFindOp | undefined;
  lastCommand: { type: string; count: number; char?: string } | null;
  lastFind: { op: 'f' | 'F' | 't' | 'T'; char: string } | undefined;
};

type VimAction =
  | { type: 'SET_MODE'; mode: VimMode }
  | { type: 'SET_COUNT'; count: number }
  | { type: 'INCREMENT_COUNT'; digit: number }
  | { type: 'CLEAR_COUNT' }
  | {
      type: 'SET_PENDING_OPERATOR';
      operator: 'g' | 'd' | 'c' | 'y' | 'dg' | 'cg' | null;
    }
  | { type: 'SET_PENDING_FIND_OP'; pendingFindOp: PendingFindOp | undefined }
  | {
      type: 'SET_LAST_FIND';
      find: { op: 'f' | 'F' | 't' | 'T'; char: string } | undefined;
    }
  | {
      type: 'SET_LAST_COMMAND';
      command: { type: string; count: number; char?: string } | null;
    }
  | { type: 'CLEAR_PENDING_STATES' }
  | { type: 'ESCAPE_TO_NORMAL' };

const initialVimState: VimState = {
  mode: 'INSERT',
  count: 0,
  pendingOperator: null,
  pendingFindOp: undefined,
  lastCommand: null,
  lastFind: undefined,
};

// Reducer function
// 状態を更新するリデューサー。
const vimReducer = (state: VimState, action: VimAction): VimState => {
  switch (action.type) {
    case 'SET_MODE':
      return { ...state, mode: action.mode };

    case 'SET_COUNT':
      return { ...state, count: action.count };

    case 'INCREMENT_COUNT':
      return { ...state, count: state.count * DIGIT_MULTIPLIER + action.digit };

    case 'CLEAR_COUNT':
      return { ...state, count: 0 };

    case 'SET_PENDING_OPERATOR':
      return { ...state, pendingOperator: action.operator };

    case 'SET_PENDING_FIND_OP':
      return { ...state, pendingFindOp: action.pendingFindOp };

    case 'SET_LAST_FIND':
      return { ...state, lastFind: action.find };

    case 'SET_LAST_COMMAND':
      return { ...state, lastCommand: action.command };

    case 'CLEAR_PENDING_STATES':
      return {
        ...state,
        ...createClearPendingState(),
      };

    case 'ESCAPE_TO_NORMAL':
      // Handle escape - clear all pending states (mode is updated via context)
      // Esc では保留中の状態をすべて消去する。
      // モードはコンテキスト経由で更新する。
      return {
        ...state,
        ...createClearPendingState(),
      };

    default:
      return state;
  }
};

/**
 * React hook that provides vim-style editing functionality for text input.
 *
 * Features:
 * - Modal editing (INSERT/NORMAL modes)
 * - Navigation: h,j,k,l,w,b,e,0,$,^,gg,G with count prefixes
 * - Editing: x,a,i,o,O,A,I,d,c,D,C with count prefixes
 * - Complex operations: dd,cc,dw,cw,db,cb,de,ce
 * - Command repetition (.)
 * - Settings persistence
 *
 * @param buffer - TextBuffer instance for text manipulation
 * @param onSubmit - Optional callback for command submission
 * @returns Object with vim state and input handler
 */
// 主な機能
export function useVim(buffer: TextBuffer, onSubmit?: (value: string) => void) {
  const keyMatchers = useKeyMatchers();
  const { vimEnabled, vimMode, setVimMode } = useVimMode();
  const [state, dispatch] = useReducer(vimReducer, initialVimState);

  // ─── Keyboard Context Registration (Phase 1) ───
  // フェーズ1のキーボードコンテキスト登録。
  useRegisterKeyboardContext('VimNormal', vimEnabled && vimMode === 'NORMAL');

  // Track last escape timestamp for double-escape detection
  // Esc の2回押しを検出するため、最後に押した時刻を記録する。
  const lastEscapeTimestampRef = useRef<number>(0);

  const resetEscapeHistory = useCallback(() => {
    lastEscapeTimestampRef.current = 0;
  }, []);

  // Sync vim mode from context to local state
  // コンテキストの Vim モードをローカルの状態に同期する。
  useEffect(() => {
    dispatch({ type: 'SET_MODE', mode: vimMode });
  }, [vimMode]);

  // Helper to update mode in both reducer and context
  // リデューサーとコンテキストの両方でモードを更新する補助関数。
  const updateMode = useCallback(
    (mode: VimMode) => {
      setVimMode(mode);
      dispatch({ type: 'SET_MODE', mode });
    },
    [setVimMode],
  );

  // Helper functions using the reducer state
  // リデューサーの状態を使う補助関数。
  const getCurrentCount = useCallback(
    () => state.count || DEFAULT_COUNT,
    [state.count],
  );

  // Returns true if two escapes occurred within DOUBLE_ESCAPE_TIMEOUT_MS.
  // DOUBLE_ESCAPE_TIMEOUT_MS の時間内に Esc が2回押された場合は true を返す。
  const checkDoubleEscape = useCallback((): boolean => {
    const now = Date.now();
    const lastEscape = lastEscapeTimestampRef.current;
    lastEscapeTimestampRef.current = now;

    if (now - lastEscape <= DOUBLE_ESCAPE_TIMEOUT_MS) {
      lastEscapeTimestampRef.current = 0;
      return true;
    }
    return false;
  }, []);

  /** Executes common commands to eliminate duplication in dot (.) repeat command */
  // ドットによる繰り返しで処理が重複しないよう、共通のコマンドを実行する。
  const executeCommand = useCallback(
    (cmdType: string, count: number, char?: string) => {
      switch (cmdType) {
        case CMD_TYPES.DELETE_WORD_FORWARD: {
          buffer.vimDeleteWordForward(count);
          break;
        }

        case CMD_TYPES.DELETE_WORD_BACKWARD: {
          buffer.vimDeleteWordBackward(count);
          break;
        }

        case CMD_TYPES.DELETE_WORD_END: {
          buffer.vimDeleteWordEnd(count);
          break;
        }

        case CMD_TYPES.DELETE_BIG_WORD_FORWARD: {
          buffer.vimDeleteBigWordForward(count);
          break;
        }

        case CMD_TYPES.DELETE_BIG_WORD_BACKWARD: {
          buffer.vimDeleteBigWordBackward(count);
          break;
        }

        case CMD_TYPES.DELETE_BIG_WORD_END: {
          buffer.vimDeleteBigWordEnd(count);
          break;
        }

        case CMD_TYPES.CHANGE_WORD_FORWARD: {
          buffer.vimChangeWordForward(count);
          updateMode('INSERT');
          break;
        }

        case CMD_TYPES.CHANGE_WORD_BACKWARD: {
          buffer.vimChangeWordBackward(count);
          updateMode('INSERT');
          break;
        }

        case CMD_TYPES.CHANGE_WORD_END: {
          buffer.vimChangeWordEnd(count);
          updateMode('INSERT');
          break;
        }

        case CMD_TYPES.CHANGE_BIG_WORD_FORWARD: {
          buffer.vimChangeBigWordForward(count);
          updateMode('INSERT');
          break;
        }

        case CMD_TYPES.CHANGE_BIG_WORD_BACKWARD: {
          buffer.vimChangeBigWordBackward(count);
          updateMode('INSERT');
          break;
        }

        case CMD_TYPES.CHANGE_BIG_WORD_END: {
          buffer.vimChangeBigWordEnd(count);
          updateMode('INSERT');
          break;
        }

        case CMD_TYPES.DELETE_CHAR: {
          buffer.vimDeleteChar(count);
          break;
        }

        case CMD_TYPES.DELETE_CHAR_BEFORE: {
          buffer.vimDeleteCharBefore(count);
          break;
        }

        case CMD_TYPES.TOGGLE_CASE: {
          buffer.vimToggleCase(count);
          break;
        }

        case CMD_TYPES.REPLACE_CHAR: {
          if (char) buffer.vimReplaceChar(char, count);
          break;
        }

        case CMD_TYPES.DELETE_LINE: {
          buffer.vimDeleteLine(count);
          break;
        }

        case CMD_TYPES.CHANGE_LINE: {
          buffer.vimChangeLine(count);
          updateMode('INSERT');
          break;
        }

        case CMD_TYPES.CHANGE_MOVEMENT.LEFT:
        case CMD_TYPES.CHANGE_MOVEMENT.DOWN:
        case CMD_TYPES.CHANGE_MOVEMENT.UP:
        case CMD_TYPES.CHANGE_MOVEMENT.RIGHT: {
          const movementMap: Record<string, 'h' | 'j' | 'k' | 'l'> = {
            [CMD_TYPES.CHANGE_MOVEMENT.LEFT]: 'h',
            [CMD_TYPES.CHANGE_MOVEMENT.DOWN]: 'j',
            [CMD_TYPES.CHANGE_MOVEMENT.UP]: 'k',
            [CMD_TYPES.CHANGE_MOVEMENT.RIGHT]: 'l',
          };
          const movementType = movementMap[cmdType];
          if (movementType) {
            buffer.vimChangeMovement(movementType, count);
            updateMode('INSERT');
          }
          break;
        }

        case CMD_TYPES.DELETE_TO_EOL: {
          buffer.vimDeleteToEndOfLine(count);
          break;
        }

        case CMD_TYPES.DELETE_TO_SOL: {
          buffer.vimDeleteToStartOfLine();
          break;
        }

        case CMD_TYPES.DELETE_MOVEMENT.LEFT:
        case CMD_TYPES.DELETE_MOVEMENT.DOWN:
        case CMD_TYPES.DELETE_MOVEMENT.UP:
        case CMD_TYPES.DELETE_MOVEMENT.RIGHT: {
          const movementMap: Record<string, 'h' | 'j' | 'k' | 'l'> = {
            [CMD_TYPES.DELETE_MOVEMENT.LEFT]: 'h',
            [CMD_TYPES.DELETE_MOVEMENT.DOWN]: 'j',
            [CMD_TYPES.DELETE_MOVEMENT.UP]: 'k',
            [CMD_TYPES.DELETE_MOVEMENT.RIGHT]: 'l',
          };
          const movementType = movementMap[cmdType];
          if (movementType) {
            buffer.vimChangeMovement(movementType, count);
          }
          break;
        }

        case CMD_TYPES.CHANGE_TO_EOL: {
          buffer.vimChangeToEndOfLine(count);
          updateMode('INSERT');
          break;
        }

        case CMD_TYPES.DELETE_TO_FIRST_NONWS: {
          buffer.vimDeleteToFirstNonWhitespace();
          break;
        }

        case CMD_TYPES.CHANGE_TO_SOL: {
          buffer.vimChangeToStartOfLine();
          updateMode('INSERT');
          break;
        }

        case CMD_TYPES.CHANGE_TO_FIRST_NONWS: {
          buffer.vimChangeToFirstNonWhitespace();
          updateMode('INSERT');
          break;
        }

        case CMD_TYPES.DELETE_TO_FIRST_LINE: {
          buffer.vimDeleteToFirstLine(count);
          break;
        }

        case CMD_TYPES.DELETE_TO_LAST_LINE: {
          buffer.vimDeleteToLastLine(count);
          break;
        }

        case CMD_TYPES.CHANGE_TO_FIRST_LINE: {
          buffer.vimDeleteToFirstLine(count);
          updateMode('INSERT');
          break;
        }

        case CMD_TYPES.CHANGE_TO_LAST_LINE: {
          buffer.vimDeleteToLastLine(count);
          updateMode('INSERT');
          break;
        }

        case CMD_TYPES.YANK_LINE: {
          buffer.vimYankLine(count);
          break;
        }

        case CMD_TYPES.YANK_WORD_FORWARD: {
          buffer.vimYankWordForward(count);
          break;
        }

        case CMD_TYPES.YANK_BIG_WORD_FORWARD: {
          buffer.vimYankBigWordForward(count);
          break;
        }

        case CMD_TYPES.YANK_WORD_END: {
          buffer.vimYankWordEnd(count);
          break;
        }

        case CMD_TYPES.YANK_BIG_WORD_END: {
          buffer.vimYankBigWordEnd(count);
          break;
        }

        case CMD_TYPES.YANK_TO_EOL: {
          buffer.vimYankToEndOfLine(count);
          break;
        }

        case CMD_TYPES.PASTE_AFTER: {
          buffer.vimPasteAfter(count);
          break;
        }

        case CMD_TYPES.PASTE_BEFORE: {
          buffer.vimPasteBefore(count);
          break;
        }

        default:
          return false;
      }
      return true;
    },
    [buffer, updateMode],
  );

  /**
   * Handles key input in INSERT mode
   * @param normalizedKey - The normalized key input
   * @returns boolean indicating if the key was handled
   */
  // 挿入モードで正規化済みのキー入力を処理し、処理したかを真偽値で返す。
  const handleInsertModeInput = useCallback(
    (normalizedKey: Key): boolean => {
      if (keyMatchers[Command.ESCAPE](normalizedKey)) {
        // Record for double-escape detection (clearing happens in NORMAL mode)
        // Esc の2回押しの判定用に記録する。
        // 実際の消去はノーマルモードで行う。
        checkDoubleEscape();
        buffer.vimEscapeInsertMode();
        dispatch({ type: 'ESCAPE_TO_NORMAL' });
        updateMode('NORMAL');
        return true;
      }

      // In INSERT mode, let InputPrompt handle completion keys and special commands
      // 挿入モードでは、補完キーと特殊なコマンドを InputPrompt に任せる。
      if (
        normalizedKey.name === 'tab' ||
        (normalizedKey.name === 'enter' && !normalizedKey.ctrl) ||
        normalizedKey.name === 'up' ||
        normalizedKey.name === 'down' ||
        (normalizedKey.ctrl && normalizedKey.name === 'r')
      ) {
        return false; // Let InputPrompt handle completion（補完は InputPrompt で処理する。）
      }

      // Let InputPrompt handle Ctrl+U (kill line left) and Ctrl+K (kill line right)
      // Ctrl+U による行の左側の削除と、Ctrl+K による右側の削除は InputPrompt で処理する。
      if (
        normalizedKey.ctrl &&
        (normalizedKey.name === 'u' || normalizedKey.name === 'k')
      ) {
        return false;
      }

      // Let InputPrompt handle Ctrl+V for clipboard image pasting
      // クリップボードの画像を貼り付ける Ctrl+V は InputPrompt で処理する。
      if (normalizedKey.ctrl && normalizedKey.name === 'v') {
        return false; // Let InputPrompt handle clipboard functionality（クリップボード操作は InputPrompt に任せる。）
      }

      // Let InputPrompt handle shell commands
      // シェルコマンドは InputPrompt で処理する。
      if (normalizedKey.sequence === '!' && buffer.text.length === 0) {
        return false;
      }

      // Special handling for Enter key to allow command submission (lower priority than completion)
      // Enter でコマンドを送信できるよう個別に扱う。
      // 優先順位は補完の方が高い。
      if (
        normalizedKey.name === 'enter' &&
        !normalizedKey.alt &&
        !normalizedKey.ctrl &&
        !normalizedKey.cmd
      ) {
        if (buffer.text.trim() && onSubmit) {
          // Handle command submission directly
          // コマンド送信を直接処理する。
          const submittedValue = buffer.text;
          buffer.setText('');
          onSubmit(submittedValue);
          return true;
        }
        return true; // Handled by vim (even if no onSubmit callback)（onSubmit コールバックがなくても Vim 側で処理済みとする。）
      }

      return buffer.handleInput(normalizedKey);
    },
    [buffer, dispatch, updateMode, onSubmit, checkDoubleEscape, keyMatchers],
  );

  /**
   * Normalizes key input to ensure all required properties are present
   * @param key - Raw key input
   * @returns Normalized key with all properties
   */
  // 生のキー入力を正規化し、必要なプロパティがすべてそろったキーを返す。
  const normalizeKey = useCallback(
    (key: Key): Key => ({
      name: key.name || '',
      sequence: key.sequence || '',
      shift: key.shift || false,
      alt: key.alt || false,
      ctrl: key.ctrl || false,
      cmd: key.cmd || false,
      insertable: key.insertable || false,
    }),
    [],
  );

  /**
   * Handles change movement commands (ch, cj, ck, cl)
   * @param movement - The movement direction
   * @returns boolean indicating if command was handled
   */
  // 指定方向に対する変更コマンド（ch、cj、ck、cl）を処理し、処理したかを真偽値で返す。
  const handleChangeMovement = useCallback(
    (movement: 'h' | 'j' | 'k' | 'l'): boolean => {
      const count = getCurrentCount();
      dispatch({ type: 'CLEAR_COUNT' });
      buffer.vimChangeMovement(movement, count);
      updateMode('INSERT');

      const cmdTypeMap = {
        h: CMD_TYPES.CHANGE_MOVEMENT.LEFT,
        j: CMD_TYPES.CHANGE_MOVEMENT.DOWN,
        k: CMD_TYPES.CHANGE_MOVEMENT.UP,
        l: CMD_TYPES.CHANGE_MOVEMENT.RIGHT,
      };

      dispatch({
        type: 'SET_LAST_COMMAND',
        command: { type: cmdTypeMap[movement], count },
      });
      dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
      return true;
    },
    [getCurrentCount, dispatch, buffer, updateMode],
  );

  /**
   * Handles delete movement commands (dh, dj, dk, dl)
   * @param movement - The movement direction
   * @returns boolean indicating if command was handled
   */
  // 指定方向に対する削除コマンド（dh、dj、dk、dl）を処理し、処理したかを真偽値で返す。
  const handleDeleteMovement = useCallback(
    (movement: 'h' | 'j' | 'k' | 'l'): boolean => {
      const count = getCurrentCount();
      dispatch({ type: 'CLEAR_COUNT' });
      // Note: vimChangeMovement performs the same deletion operation as what we need.
      // The only difference between 'change' and 'delete' is that 'change' enters
      // INSERT mode after deletion, which is handled here (we simply don't call updateMode).
      // 必要な削除操作は vimChangeMovement と共通。
      // 変更操作だけが削除後に挿入モードへ入る。
      // この違いは、ここでは updateMode を呼ばないことで表す。
      buffer.vimChangeMovement(movement, count);

      const cmdTypeMap = {
        h: CMD_TYPES.DELETE_MOVEMENT.LEFT,
        j: CMD_TYPES.DELETE_MOVEMENT.DOWN,
        k: CMD_TYPES.DELETE_MOVEMENT.UP,
        l: CMD_TYPES.DELETE_MOVEMENT.RIGHT,
      };

      dispatch({
        type: 'SET_LAST_COMMAND',
        command: { type: cmdTypeMap[movement], count },
      });
      dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
      return true;
    },
    [getCurrentCount, dispatch, buffer],
  );

  /**
   * Handles operator-motion commands (dw/cw, db/cb, de/ce)
   * @param operator - The operator type ('d' for delete, 'c' for change)
   * @param motion - The motion type ('w', 'b', 'e')
   * @returns boolean indicating if command was handled
   */
  // オペレーター（削除の d または変更の c）と移動（w、b、e）を組み合わせたコマンドを処理し、処理したかを真偽値で返す。
  const handleOperatorMotion = useCallback(
    (
      operator: 'd' | 'c',
      motion: 'w' | 'b' | 'e' | 'W' | 'B' | 'E',
    ): boolean => {
      const count = getCurrentCount();

      const commandMap = {
        d: {
          w: CMD_TYPES.DELETE_WORD_FORWARD,
          b: CMD_TYPES.DELETE_WORD_BACKWARD,
          e: CMD_TYPES.DELETE_WORD_END,
          W: CMD_TYPES.DELETE_BIG_WORD_FORWARD,
          B: CMD_TYPES.DELETE_BIG_WORD_BACKWARD,
          E: CMD_TYPES.DELETE_BIG_WORD_END,
        },
        c: {
          w: CMD_TYPES.CHANGE_WORD_FORWARD,
          b: CMD_TYPES.CHANGE_WORD_BACKWARD,
          e: CMD_TYPES.CHANGE_WORD_END,
          W: CMD_TYPES.CHANGE_BIG_WORD_FORWARD,
          B: CMD_TYPES.CHANGE_BIG_WORD_BACKWARD,
          E: CMD_TYPES.CHANGE_BIG_WORD_END,
        },
      };

      const cmdType = commandMap[operator][motion];
      executeCommand(cmdType, count);

      dispatch({
        type: 'SET_LAST_COMMAND',
        command: { type: cmdType, count },
      });
      dispatch({ type: 'CLEAR_COUNT' });
      dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });

      return true;
    },
    [getCurrentCount, executeCommand, dispatch],
  );

  const handleInput = useCallback(
    (key: Key): boolean => {
      if (!vimEnabled) {
        return false; // Let InputPrompt handle it（InputPrompt に処理を任せる。）
      }

      let normalizedKey: Key;
      try {
        normalizedKey = normalizeKey(key);
      } catch (error) {
        // Handle malformed key inputs gracefully
        // 形式が不正なキー入力でも処理が破綻しないようにする。
        runLogger.warn('Malformed key input in vim mode:', key, error);
        return false;
      }

      // Let InputPrompt handle Ctrl+C for clearing input (works in all modes)
      // 入力を消去する Ctrl+C は全モードで InputPrompt に処理を任せる。
      if (keyMatchers[Command.CLEAR_INPUT](normalizedKey)) {
        return false;
      }

      // Handle INSERT mode
      // 挿入モードでの処理。
      if (state.mode === 'INSERT') {
        return handleInsertModeInput(normalizedKey);
      }

      // Handle NORMAL mode
      // ノーマルモードでの処理。
      if (state.mode === 'NORMAL') {
        if (keyMatchers[Command.ESCAPE](normalizedKey)) {
          if (state.pendingOperator || state.pendingFindOp) {
            dispatch({ type: 'CLEAR_PENDING_STATES' });
            lastEscapeTimestampRef.current = 0;
            return true; // Handled by vim（Vim 側で処理済み。）
          }

          // Check for double-escape to clear buffer
          // Esc が2回押され、バッファを消去する条件に該当するか調べる。
          if (checkDoubleEscape()) {
            buffer.setText('');
            return true;
          }

          // First escape in NORMAL mode - pass through for UI feedback
          // ノーマルモードの最初の Esc は、操作の反応を画面に表示できるよう後続に渡す。
          return false;
        }

        // Handle count input (numbers 1-9, and 0 if count > 0)
        // 回数の入力を処理する。
        // 1～9 は常に受け付け、すでに正の回数を入力していれば 0 も受け付ける。
        if (
          DIGIT_1_TO_9.test(normalizedKey.sequence) ||
          (normalizedKey.sequence === '0' && state.count > 0)
        ) {
          dispatch({
            type: 'INCREMENT_COUNT',
            digit: parseInt(normalizedKey.sequence, 10),
          });
          return true; // Handled by vim（Vim 側で処理済み。）
        }

        const repeatCount = getCurrentCount();

        // Handle pending find/till/replace — consume the next char as the target
        // 文字検索やその直前・直後への移動、文字置換が保留中なら、次の文字をその対象として受け取る。
        if (state.pendingFindOp !== undefined) {
          const targetChar = normalizedKey.sequence;
          const { op, operator, count: findCount } = state.pendingFindOp;
          dispatch({ type: 'SET_PENDING_FIND_OP', pendingFindOp: undefined });
          dispatch({ type: 'CLEAR_COUNT' });
          if (targetChar && toCodePoints(targetChar).length === 1) {
            if (op === 'r') {
              buffer.vimReplaceChar(targetChar, findCount);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: {
                  type: CMD_TYPES.REPLACE_CHAR,
                  count: findCount,
                  char: targetChar,
                },
              });
            } else {
              const isBackward = op === 'F' || op === 'T';
              const isTill = op === 't' || op === 'T';
              if (operator === 'd' || operator === 'c') {
                const del = isBackward
                  ? buffer.vimDeleteToCharBackward
                  : buffer.vimDeleteToCharForward;
                del(targetChar, findCount, isTill);
                if (operator === 'c') updateMode('INSERT');
              } else {
                const find = isBackward
                  ? buffer.vimFindCharBackward
                  : buffer.vimFindCharForward;
                find(targetChar, findCount, isTill);
                dispatch({
                  type: 'SET_LAST_FIND',
                  find: { op, char: targetChar },
                });
              }
            }
          }
          return true;
        }

        switch (normalizedKey.sequence) {
          case 'h': {
            // Check if this is part of a delete or change command (dh/ch)
            // 削除または変更コマンド（dh または ch）の一部か調べる。
            if (state.pendingOperator === 'd') {
              return handleDeleteMovement('h');
            }
            if (state.pendingOperator === 'c') {
              return handleChangeMovement('h');
            }

            // Normal left movement
            // 通常の左への移動。
            buffer.vimMoveLeft(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'j': {
            // Check if this is part of a delete or change command (dj/cj)
            // 削除または変更コマンド（dj または cj）の一部か調べる。
            if (state.pendingOperator === 'd') {
              return handleDeleteMovement('j');
            }
            if (state.pendingOperator === 'c') {
              return handleChangeMovement('j');
            }

            // Normal down movement
            // 通常の下への移動。
            buffer.vimMoveDown(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'k': {
            // Check if this is part of a delete or change command (dk/ck)
            // 削除または変更コマンド（dk または ck）の一部か調べる。
            if (state.pendingOperator === 'd') {
              return handleDeleteMovement('k');
            }
            if (state.pendingOperator === 'c') {
              return handleChangeMovement('k');
            }

            // Normal up movement
            // 通常の上への移動。
            buffer.vimMoveUp(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'l': {
            // Check if this is part of a delete or change command (dl/cl)
            // 削除または変更コマンド（dl または cl）の一部か調べる。
            if (state.pendingOperator === 'd') {
              return handleDeleteMovement('l');
            }
            if (state.pendingOperator === 'c') {
              return handleChangeMovement('l');
            }

            // Normal right movement
            // 通常の右への移動。
            buffer.vimMoveRight(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'w': {
            // Check if this is part of a delete or change command (dw/cw)
            // 削除または変更コマンド（dw または cw）の一部か調べる。
            if (state.pendingOperator === 'd') {
              return handleOperatorMotion('d', 'w');
            }
            if (state.pendingOperator === 'c') {
              return handleOperatorMotion('c', 'w');
            }
            if (state.pendingOperator === 'y') {
              const count = getCurrentCount();
              executeCommand(CMD_TYPES.YANK_WORD_FORWARD, count);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.YANK_WORD_FORWARD, count },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              return true;
            }

            // Normal word movement
            // 通常の単語単位の移動。
            buffer.vimMoveWordForward(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'W': {
            // Check if this is part of a delete or change command (dW/cW)
            // 削除または変更コマンド（dW または cW）の一部か調べる。
            if (state.pendingOperator === 'd') {
              return handleOperatorMotion('d', 'W');
            }
            if (state.pendingOperator === 'c') {
              return handleOperatorMotion('c', 'W');
            }
            if (state.pendingOperator === 'y') {
              const count = getCurrentCount();
              executeCommand(CMD_TYPES.YANK_BIG_WORD_FORWARD, count);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.YANK_BIG_WORD_FORWARD, count },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              return true;
            }

            // Normal big word movement
            // 通常の空白区切りの語単位の移動。
            buffer.vimMoveBigWordForward(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'b': {
            // Check if this is part of a delete or change command (db/cb)
            // 削除または変更コマンド（db または cb）の一部か調べる。
            if (state.pendingOperator === 'd') {
              return handleOperatorMotion('d', 'b');
            }
            if (state.pendingOperator === 'c') {
              return handleOperatorMotion('c', 'b');
            }

            // Normal backward word movement
            // 通常の単語単位の後方移動。
            buffer.vimMoveWordBackward(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'B': {
            // Check if this is part of a delete or change command (dB/cB)
            // 削除または変更コマンド（dB または cB）の一部か調べる。
            if (state.pendingOperator === 'd') {
              return handleOperatorMotion('d', 'B');
            }
            if (state.pendingOperator === 'c') {
              return handleOperatorMotion('c', 'B');
            }

            // Normal backward big word movement
            // 通常の空白区切りの語単位の後方移動。
            buffer.vimMoveBigWordBackward(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'e': {
            // Check if this is part of a delete or change command (de/ce)
            // 削除または変更コマンド（de または ce）の一部か調べる。
            if (state.pendingOperator === 'd') {
              return handleOperatorMotion('d', 'e');
            }
            if (state.pendingOperator === 'c') {
              return handleOperatorMotion('c', 'e');
            }
            if (state.pendingOperator === 'y') {
              const count = getCurrentCount();
              executeCommand(CMD_TYPES.YANK_WORD_END, count);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.YANK_WORD_END, count },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              return true;
            }

            // Normal word end movement
            // 通常の単語の末尾への移動。
            buffer.vimMoveWordEnd(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'E': {
            // Check if this is part of a delete or change command (dE/cE)
            // 削除または変更コマンド（dE または cE）の一部か調べる。
            if (state.pendingOperator === 'd') {
              return handleOperatorMotion('d', 'E');
            }
            if (state.pendingOperator === 'c') {
              return handleOperatorMotion('c', 'E');
            }
            if (state.pendingOperator === 'y') {
              const count = getCurrentCount();
              executeCommand(CMD_TYPES.YANK_BIG_WORD_END, count);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.YANK_BIG_WORD_END, count },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              return true;
            }

            // Normal big word end movement
            // 通常の空白区切りの語の末尾への移動。
            buffer.vimMoveBigWordEnd(repeatCount);
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'x': {
            // Delete character under cursor
            // カーソル位置の文字を削除する。
            buffer.vimDeleteChar(repeatCount);
            dispatch({
              type: 'SET_LAST_COMMAND',
              command: { type: CMD_TYPES.DELETE_CHAR, count: repeatCount },
            });
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'X': {
            buffer.vimDeleteCharBefore(repeatCount);
            dispatch({
              type: 'SET_LAST_COMMAND',
              command: {
                type: CMD_TYPES.DELETE_CHAR_BEFORE,
                count: repeatCount,
              },
            });
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case '~': {
            buffer.vimToggleCase(repeatCount);
            dispatch({
              type: 'SET_LAST_COMMAND',
              command: { type: CMD_TYPES.TOGGLE_CASE, count: repeatCount },
            });
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'r': {
            // Replace char: next keypress is the replacement. Not composable with d/c.
            // 次のキー入力を置換後の文字にする。
            // d や c とは組み合わせない。
            dispatch({ type: 'CLEAR_PENDING_STATES' });
            dispatch({
              type: 'SET_PENDING_FIND_OP',
              pendingFindOp: {
                op: 'r',
                operator: undefined,
                count: repeatCount,
              },
            });
            return true;
          }

          case 'f':
          case 'F':
          case 't':
          case 'T': {
            const op = normalizedKey.sequence;
            const operator =
              state.pendingOperator === 'd' || state.pendingOperator === 'c'
                ? state.pendingOperator
                : undefined;
            dispatch({ type: 'CLEAR_PENDING_STATES' });
            dispatch({
              type: 'SET_PENDING_FIND_OP',
              pendingFindOp: { op, operator, count: repeatCount },
            });
            return true;
          }

          case ';':
          case ',': {
            if (state.lastFind) {
              const { op, char } = state.lastFind;
              const isForward = op === 'f' || op === 't';
              const isTill = op === 't' || op === 'T';
              const reverse = normalizedKey.sequence === ',';
              const shouldMoveForward = reverse ? !isForward : isForward;
              if (shouldMoveForward) {
                buffer.vimFindCharForward(char, repeatCount, isTill);
              } else {
                buffer.vimFindCharBackward(char, repeatCount, isTill);
              }
            }
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'i': {
            buffer.vimInsertAtCursor();
            updateMode('INSERT');
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'a': {
            // Enter INSERT mode after current position
            // カーソル位置の直後で挿入モードに入る。
            buffer.vimAppendAtCursor();
            updateMode('INSERT');
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'o': {
            // Insert new line after current line and enter INSERT mode
            // 現在の行の後に新しい行を挿入し、挿入モードに入る。
            buffer.vimOpenLineBelow();
            updateMode('INSERT');
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'O': {
            // Insert new line before current line and enter INSERT mode
            // 現在の行の前に新しい行を挿入し、挿入モードに入る。
            buffer.vimOpenLineAbove();
            updateMode('INSERT');
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case '0': {
            // Check if this is part of a delete command (d0)
            // 削除コマンド d0 の一部か調べる。
            if (state.pendingOperator === 'd') {
              buffer.vimDeleteToStartOfLine();
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.DELETE_TO_SOL, count: 1 },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              return true;
            }
            // Check if this is part of a change command (c0)
            // 変更コマンド c0 の一部か調べる。
            if (state.pendingOperator === 'c') {
              buffer.vimChangeToStartOfLine();
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.CHANGE_TO_SOL, count: 1 },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              updateMode('INSERT');
              return true;
            }

            // Move to start of line
            // 行頭へ移動する。
            buffer.vimMoveToLineStart();
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case '$': {
            // Check if this is part of a delete command (d$)
            // 削除コマンド d$ の一部か調べる。
            if (state.pendingOperator === 'd') {
              buffer.vimDeleteToEndOfLine(repeatCount);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.DELETE_TO_EOL, count: repeatCount },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              return true;
            }
            // Check if this is part of a change command (c$)
            // 変更コマンド c$ の一部か調べる。
            if (state.pendingOperator === 'c') {
              buffer.vimChangeToEndOfLine(repeatCount);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.CHANGE_TO_EOL, count: repeatCount },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              updateMode('INSERT');
              return true;
            }
            // Check if this is part of a yank command (y$)
            // ヤンクコマンド y$ の一部か調べる。
            if (state.pendingOperator === 'y') {
              executeCommand(CMD_TYPES.YANK_TO_EOL, repeatCount);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.YANK_TO_EOL, count: repeatCount },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              return true;
            }

            // Move to end of line (with count, move down count-1 lines first)
            // 行末へ移動する。
            // 回数指定がある場合は先に count−1 行下へ移動する。
            if (repeatCount > 1) {
              buffer.vimMoveDown(repeatCount - 1);
            }
            buffer.vimMoveToLineEnd();
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case '^': {
            // Check if this is part of a delete command (d^)
            // 削除コマンド d^ の一部か調べる。
            if (state.pendingOperator === 'd') {
              buffer.vimDeleteToFirstNonWhitespace();
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.DELETE_TO_FIRST_NONWS, count: 1 },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              return true;
            }
            // Check if this is part of a change command (c^)
            // 変更コマンド c^ の一部か調べる。
            if (state.pendingOperator === 'c') {
              buffer.vimChangeToFirstNonWhitespace();
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.CHANGE_TO_FIRST_NONWS, count: 1 },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              updateMode('INSERT');
              return true;
            }

            // Move to first non-whitespace character
            // 行頭側の最初の空白以外の文字へ移動する。
            buffer.vimMoveToFirstNonWhitespace();
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'g': {
            if (state.pendingOperator === 'd') {
              // 'dg' - need another 'g' for 'dgg' command
              // dg まで入力されたので、dgg を完結する次の g を待つ。
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: 'dg' });
              return true;
            }
            if (state.pendingOperator === 'c') {
              // 'cg' - need another 'g' for 'cgg' command
              // cg まで入力されたので、cgg を完結する次の g を待つ。
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: 'cg' });
              return true;
            }
            if (state.pendingOperator === 'dg') {
              // 'dgg' command - delete from first line (or line N) to current line
              // Pass state.count directly (0 means first line, N means line N)
              // dgg は先頭行または N 行目から現在の行までを削除する。
              // state.count をそのまま渡し、0 なら先頭行、N なら N 行目とする。
              buffer.vimDeleteToFirstLine(state.count);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: {
                  type: CMD_TYPES.DELETE_TO_FIRST_LINE,
                  count: state.count,
                },
              });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              dispatch({ type: 'CLEAR_COUNT' });
              return true;
            }
            if (state.pendingOperator === 'cg') {
              // 'cgg' command - change from first line (or line N) to current line
              // cgg は先頭行または N 行目から現在の行までを変更する。
              buffer.vimDeleteToFirstLine(state.count);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: {
                  type: CMD_TYPES.CHANGE_TO_FIRST_LINE,
                  count: state.count,
                },
              });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              dispatch({ type: 'CLEAR_COUNT' });
              updateMode('INSERT');
              return true;
            }
            if (state.pendingOperator === 'g') {
              // Second 'g' - go to line N (gg command), or first line if no count
              // 2つ目の g で gg を実行する。
              // 回数 N の指定があれば N 行目、なければ先頭行へ移動する。
              if (state.count > 0) {
                buffer.vimMoveToLine(state.count);
              } else {
                buffer.vimMoveToFirstLine();
              }
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              dispatch({ type: 'CLEAR_COUNT' });
            } else {
              // First 'g' - wait for second g (don't clear count yet)
              // 最初の g では回数を消さず、2つ目の g を待つ。
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: 'g' });
            }
            return true;
          }

          case 'G': {
            // Check if this is part of a delete command (dG)
            // 削除コマンド dG の一部か調べる。
            if (state.pendingOperator === 'd') {
              // Pass state.count directly (0 means last line, N means line N)
              // state.count をそのまま渡し、0 なら最終行、N なら N 行目を表す。
              buffer.vimDeleteToLastLine(state.count);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: {
                  type: CMD_TYPES.DELETE_TO_LAST_LINE,
                  count: state.count,
                },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              return true;
            }
            // Check if this is part of a change command (cG)
            // 変更コマンド cG の一部か調べる。
            if (state.pendingOperator === 'c') {
              buffer.vimDeleteToLastLine(state.count);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: {
                  type: CMD_TYPES.CHANGE_TO_LAST_LINE,
                  count: state.count,
                },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
              updateMode('INSERT');
              return true;
            }

            if (state.count > 0) {
              // Go to specific line number (1-based) when a count was provided
              // 回数が指定されていれば、1 から数えたその行番号へ移動する。
              buffer.vimMoveToLine(state.count);
            } else {
              // Go to last line when no count was provided
              // 回数指定がなければ最終行へ移動する。
              buffer.vimMoveToLastLine();
            }
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'I': {
            // Enter INSERT mode at start of line (first non-whitespace)
            // 行頭側の最初の空白以外の文字の位置で挿入モードに入る。
            buffer.vimInsertAtLineStart();
            updateMode('INSERT');
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'A': {
            // Enter INSERT mode at end of line
            // 行末で挿入モードに入る。
            buffer.vimAppendAtLineEnd();
            updateMode('INSERT');
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'd': {
            if (state.pendingOperator === 'd') {
              // Second 'd' - delete N lines (dd command)
              // 2つ目の d で dd がそろい、N 行を削除する。
              const repeatCount = getCurrentCount();
              executeCommand(CMD_TYPES.DELETE_LINE, repeatCount);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.DELETE_LINE, count: repeatCount },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            } else {
              // First 'd' - wait for movement command
              // 最初の d では移動コマンドを待つ。
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: 'd' });
            }
            return true;
          }

          case 'c': {
            if (state.pendingOperator === 'c') {
              // Second 'c' - change N entire lines (cc command)
              // 2つ目の c で cc がそろい、N 行全体を変更する。
              const repeatCount = getCurrentCount();
              executeCommand(CMD_TYPES.CHANGE_LINE, repeatCount);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.CHANGE_LINE, count: repeatCount },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            } else {
              // First 'c' - wait for movement command
              // 最初の c では移動コマンドを待つ。
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: 'c' });
            }
            return true;
          }

          case 'y': {
            if (state.pendingOperator === 'y') {
              // Second 'y' - yank N lines (yy command)
              // 2つ目の y で yy がそろい、N 行をヤンクする。
              const repeatCount = getCurrentCount();
              executeCommand(CMD_TYPES.YANK_LINE, repeatCount);
              dispatch({
                type: 'SET_LAST_COMMAND',
                command: { type: CMD_TYPES.YANK_LINE, count: repeatCount },
              });
              dispatch({ type: 'CLEAR_COUNT' });
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: null });
            } else if (state.pendingOperator === null) {
              // First 'y' - wait for motion
              // 最初の y では移動の指定を待つ。
              dispatch({ type: 'SET_PENDING_OPERATOR', operator: 'y' });
            } else {
              // Another operator is pending; clear it
              // 別のオペレーターが保留中なので、解除する。
              dispatch({ type: 'CLEAR_PENDING_STATES' });
            }
            return true;
          }

          case 'Y': {
            // Y yanks from cursor to end of line (equivalent to y$)
            // Y は y$ と同じく、カーソルから行末までをヤンクする。
            const repeatCount = getCurrentCount();
            executeCommand(CMD_TYPES.YANK_TO_EOL, repeatCount);
            dispatch({
              type: 'SET_LAST_COMMAND',
              command: { type: CMD_TYPES.YANK_TO_EOL, count: repeatCount },
            });
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'p': {
            executeCommand(CMD_TYPES.PASTE_AFTER, repeatCount);
            dispatch({
              type: 'SET_LAST_COMMAND',
              command: { type: CMD_TYPES.PASTE_AFTER, count: repeatCount },
            });
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'P': {
            executeCommand(CMD_TYPES.PASTE_BEFORE, repeatCount);
            dispatch({
              type: 'SET_LAST_COMMAND',
              command: { type: CMD_TYPES.PASTE_BEFORE, count: repeatCount },
            });
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'D': {
            // Delete from cursor to end of line (with count, delete to end of N lines)
            // カーソルから行末までを削除する。
            // 回数 N が指定されていれば N 行目の末尾までを対象にする。
            executeCommand(CMD_TYPES.DELETE_TO_EOL, repeatCount);
            dispatch({
              type: 'SET_LAST_COMMAND',
              command: { type: CMD_TYPES.DELETE_TO_EOL, count: repeatCount },
            });
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'C': {
            // Change from cursor to end of line (with count, change to end of N lines)
            // カーソルから行末までを変更する。
            // 回数 N が指定されていれば N 行目の末尾までを対象にする。
            executeCommand(CMD_TYPES.CHANGE_TO_EOL, repeatCount);
            dispatch({
              type: 'SET_LAST_COMMAND',
              command: { type: CMD_TYPES.CHANGE_TO_EOL, count: repeatCount },
            });
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case 'u': {
            // Undo last change
            // 最後の変更を取り消す。
            for (let i = 0; i < repeatCount; i++) {
              buffer.undo();
            }
            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          case '.': {
            // Repeat last command (use current count if provided, otherwise use original count)
            // 直前のコマンドを繰り返す。
            // 今回の回数指定があればそれを使い、なければ元の回数を使う。
            if (state.lastCommand) {
              const cmdData = state.lastCommand;
              const count = state.count > 0 ? state.count : cmdData.count;

              // All repeatable commands are now handled by executeCommand
              // 繰り返し可能なコマンドはすべて executeCommand で処理する。
              executeCommand(cmdData.type, count, cmdData.char);
            }

            dispatch({ type: 'CLEAR_COUNT' });
            return true;
          }

          default: {
            // Check for arrow keys (they have different sequences but known names)
            // シーケンスは異なってもキー名で判別できるので、矢印キーかを調べる。
            if (normalizedKey.name === 'left') {
              // Left arrow - same as 'h'
              // 左矢印は h と同じ動作。
              if (state.pendingOperator === 'd') {
                return handleDeleteMovement('h');
              }
              if (state.pendingOperator === 'c') {
                return handleChangeMovement('h');
              }

              // Normal left movement (same as 'h')
              // h と同じ通常の左への移動。
              buffer.vimMoveLeft(repeatCount);
              dispatch({ type: 'CLEAR_COUNT' });
              return true;
            }

            if (normalizedKey.name === 'down') {
              // Down arrow - same as 'j'
              // 下矢印は j と同じ動作。
              if (state.pendingOperator === 'd') {
                return handleDeleteMovement('j');
              }
              if (state.pendingOperator === 'c') {
                return handleChangeMovement('j');
              }

              // Normal down movement (same as 'j')
              // j と同じ通常の下への移動。
              buffer.vimMoveDown(repeatCount);
              dispatch({ type: 'CLEAR_COUNT' });
              return true;
            }

            if (normalizedKey.name === 'up') {
              // Up arrow - same as 'k'
              // 上矢印は k と同じ動作。
              if (state.pendingOperator === 'd') {
                return handleDeleteMovement('k');
              }
              if (state.pendingOperator === 'c') {
                return handleChangeMovement('k');
              }

              // Normal up movement (same as 'k')
              // k と同じ通常の上への移動。
              buffer.vimMoveUp(repeatCount);
              dispatch({ type: 'CLEAR_COUNT' });
              return true;
            }

            if (normalizedKey.name === 'right') {
              // Right arrow - same as 'l'
              // 右矢印は l と同じ動作。
              if (state.pendingOperator === 'd') {
                return handleDeleteMovement('l');
              }
              if (state.pendingOperator === 'c') {
                return handleChangeMovement('l');
              }

              // Normal right movement (same as 'l')
              // l と同じ通常の右への移動。
              buffer.vimMoveRight(repeatCount);
              dispatch({ type: 'CLEAR_COUNT' });
              return true;
            }

            // Unknown command, clear count and pending states
            // 未知のコマンドなら、回数と保留中の状態を消去する。
            dispatch({ type: 'CLEAR_PENDING_STATES' });

            // Not handled by vim so allow other handlers to process it.
            // Vim 側では処理しないため、ほかのハンドラーが処理できるようにする。
            return false;
          }
        }
      }

      return false; // Not handled by vim（Vim 側では処理しない。）
    },
    [
      vimEnabled,
      normalizeKey,
      handleInsertModeInput,
      state.mode,
      state.count,
      state.pendingOperator,
      state.pendingFindOp,
      state.lastCommand,
      state.lastFind,
      dispatch,
      getCurrentCount,
      handleChangeMovement,
      handleDeleteMovement,
      handleOperatorMotion,
      buffer,
      executeCommand,
      updateMode,
      checkDoubleEscape,
      keyMatchers,
    ],
  );

  // ─── VimNormal Fallback Handler (Phase 2, Step 2.7 — Bug B4 fix) ───
  // Delegates all VimNormal key handling to the existing stateful handleInput.
  // The vim state machine (pending operators, counts, find targets) is too
  // complex to split into individual action handlers. The key win: with context
  // routing, Global penetrating bindings (Ctrl+C) resolve BEFORE VimNormal,
  // so they can never be blocked by vim's greedy key consumption.
  // フェーズ2、手順2.7の B4 修正で追加した VimNormal のフォールバック。
  // 保留中のオペレーター、回数、検索先を持つ状態機械を個別のアクションハンドラーに分けるのは複雑なため、VimNormal のすべてのキーを既存の状態付き handleInput に任せる。
  // コンテキストによる振り分けで Global の最優先キー（Ctrl+C）が VimNormal より先に解決され、Vim が先にキーを消費して遮ることがなくなる。
  useRegisterFallbackHandler(
    'VimNormal',
    useCallback((key: Key) => handleInput(key) || false, [handleInput]),
    vimEnabled && vimMode === 'NORMAL',
  );

  return {
    mode: state.mode,
    vimModeEnabled: vimEnabled,
    handleInput, // Expose the input handler for InputPrompt to use（InputPrompt から使えるよう入力ハンドラーを公開する。）
    resetEscapeHistory,
  };
}
