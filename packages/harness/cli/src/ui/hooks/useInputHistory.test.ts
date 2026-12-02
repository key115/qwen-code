/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { renderHook } from '../../test-utils/render.js';
import { useInputHistory } from './useInputHistory.js';

describe('useInputHistory', () => {
  const mockOnSubmit = vi.fn();
  const mockOnChange = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  const userMessages = ['message 1', 'message 2', 'message 3'];

  it('should initialize with historyIndex -1 and empty originalQueryBeforeNav', async () => {
    const { result } = await renderHook(() =>
      useInputHistory({
        userMessages: [],
        onSubmit: mockOnSubmit,
        isActive: true,
        currentQuery: '',
        currentCursorOffset: 0,
        onChange: mockOnChange,
      }),
    );

    // Internal state is not directly testable, but we can infer from behavior.
    // Attempting to navigate down should do nothing if historyIndex is -1.
    // 内部状態は挙動から推定します。
    // historyIndex が -1 のときに下方向へ移動しても何も起きないはずです。
    act(() => {
      result.current.navigateDown();
    });
    expect(mockOnChange).not.toHaveBeenCalled();
  });

  describe('handleSubmit', () => {
    it('should call onSubmit with trimmed value and reset history', async () => {
      const { result } = await renderHook(() =>
        useInputHistory({
          userMessages,
          onSubmit: mockOnSubmit,
          isActive: true,
          currentQuery: '  test query  ',
          currentCursorOffset: 0,
          onChange: mockOnChange,
        }),
      );

      act(() => {
        result.current.handleSubmit('  submit value  ');
      });

      expect(mockOnSubmit).toHaveBeenCalledWith('submit value');
      // Check if history is reset (e.g., by trying to navigate down)
      // 下方向への移動を試すなどして、履歴の選択状態がリセットされたことを確認します。
      act(() => {
        result.current.navigateDown();
      });
      expect(mockOnChange).not.toHaveBeenCalled();
    });

    it('should not call onSubmit if value is empty after trimming', async () => {
      const { result } = await renderHook(() =>
        useInputHistory({
          userMessages,
          onSubmit: mockOnSubmit,
          isActive: true,
          currentQuery: '',
          currentCursorOffset: 0,
          onChange: mockOnChange,
        }),
      );

      act(() => {
        result.current.handleSubmit('   ');
      });

      expect(mockOnSubmit).not.toHaveBeenCalled();
    });
  });

  describe('navigateUp', () => {
    it('should not navigate if isActive is false', async () => {
      const { result } = await renderHook(() =>
        useInputHistory({
          userMessages,
          onSubmit: mockOnSubmit,
          isActive: false,
          currentQuery: 'current',
          currentCursorOffset: 0,
          onChange: mockOnChange,
        }),
      );
      act(() => {
        const navigated = result.current.navigateUp();
        expect(navigated).toBe(false);
      });
      expect(mockOnChange).not.toHaveBeenCalled();
    });

    it('should not navigate if userMessages is empty', async () => {
      const { result } = await renderHook(() =>
        useInputHistory({
          userMessages: [],
          onSubmit: mockOnSubmit,
          isActive: true,
          currentQuery: 'current',
          currentCursorOffset: 0,
          onChange: mockOnChange,
        }),
      );
      act(() => {
        const navigated = result.current.navigateUp();
        expect(navigated).toBe(false);
      });
      expect(mockOnChange).not.toHaveBeenCalled();
    });

    it('should call onChange with the last message when navigating up from initial state', async () => {
      const currentQuery = 'current query';
      const { result } = await renderHook(() =>
        useInputHistory({
          userMessages,
          onSubmit: mockOnSubmit,
          isActive: true,
          currentQuery,
          currentCursorOffset: 0,
          onChange: mockOnChange,
        }),
      );

      act(() => {
        result.current.navigateUp();
      });

      expect(mockOnChange).toHaveBeenCalledWith(userMessages[2], 'end'); // Last message（最後のメッセージです。）
    });

    it('should store currentQuery and currentCursorOffset as original state on first navigateUp', async () => {
      const currentQuery = 'original user input';
      const currentCursorOffset = 5;
      const { result } = await renderHook(() =>
        useInputHistory({
          userMessages,
          onSubmit: mockOnSubmit,
          isActive: true,
          currentQuery,
          currentCursorOffset,
          onChange: mockOnChange,
        }),
      );

      act(() => {
        result.current.navigateUp(); // historyIndex becomes 0（historyIndex が0になります。）
      });
      expect(mockOnChange).toHaveBeenCalledWith(userMessages[2], 'end');

      // Navigate down to restore original query and cursor position
      // 下方向へ移動して元の入力とカーソル位置を復元します。
      act(() => {
        result.current.navigateDown(); // historyIndex becomes -1（historyIndex が -1 になります。）
      });
      expect(mockOnChange).toHaveBeenCalledWith(
        currentQuery,
        currentCursorOffset,
      );
    });

    it('should navigate through history messages on subsequent navigateUp calls', async () => {
      const { result } = await renderHook(() =>
        useInputHistory({
          userMessages,
          onSubmit: mockOnSubmit,
          isActive: true,
          currentQuery: '',
          currentCursorOffset: 0,
          onChange: mockOnChange,
        }),
      );

      act(() => {
        result.current.navigateUp(); // Navigates to 'message 3'（'message 3' に移動します。）
      });
      expect(mockOnChange).toHaveBeenCalledWith(userMessages[2], 'end');

      act(() => {
        result.current.navigateUp(); // Navigates to 'message 2'（'message 2' に移動します。）
      });
      expect(mockOnChange).toHaveBeenCalledWith(userMessages[1], 'end');

      act(() => {
        result.current.navigateUp(); // Navigates to 'message 1'（'message 1' に移動します。）
      });
      expect(mockOnChange).toHaveBeenCalledWith(userMessages[0], 'end');
    });
  });

  describe('navigateDown', () => {
    it('should not navigate if isActive is false', async () => {
      const initialProps = {
        userMessages,
        onSubmit: mockOnSubmit,
        isActive: true, // Start active to allow setup navigation（テストの準備として履歴を移動できるよう、有効な状態で始めます。）
        currentQuery: 'current',
        currentCursorOffset: 0,
        onChange: mockOnChange,
      };
      const { result, rerender } = await renderHook(
        (props) => useInputHistory(props),
        {
          initialProps,
        },
      );

      // First navigate up to have something in history
      // まず上方向に移動して履歴を選択します。
      act(() => {
        result.current.navigateUp();
      });
      mockOnChange.mockClear(); // Clear calls from setup（準備中の呼び出し履歴を消去します。）

      // Set isActive to false for the actual test
      // 本テストでは isActive を false に設定します。
      rerender({ ...initialProps, isActive: false });

      act(() => {
        const navigated = result.current.navigateDown();
        expect(navigated).toBe(false);
      });
      expect(mockOnChange).not.toHaveBeenCalled();
    });

    it('should not navigate if historyIndex is -1 (not in history navigation)', async () => {
      const { result } = await renderHook(() =>
        useInputHistory({
          userMessages,
          onSubmit: mockOnSubmit,
          isActive: true,
          currentQuery: 'current',
          currentCursorOffset: 0,
          onChange: mockOnChange,
        }),
      );
      act(() => {
        const navigated = result.current.navigateDown();
        expect(navigated).toBe(false);
      });
      expect(mockOnChange).not.toHaveBeenCalled();
    });

    it('should restore cursor offset only when in middle of compose prompt', async () => {
      const originalQuery = 'my original input';
      const originalCursorOffset = 5; // Middle（途中の位置です。）
      const { result } = await renderHook(() =>
        useInputHistory({
          userMessages,
          onSubmit: mockOnSubmit,
          isActive: true,
          currentQuery: originalQuery,
          currentCursorOffset: originalCursorOffset,
          onChange: mockOnChange,
        }),
      );

      act(() => {
        result.current.navigateUp();
      });
      mockOnChange.mockClear();

      act(() => {
        result.current.navigateDown();
      });
      // Should restore middle offset
      // 途中のオフセットが復元されるはずです。
      expect(mockOnChange).toHaveBeenCalledWith(
        originalQuery,
        originalCursorOffset,
      );
    });

    it('should NOT restore cursor offset if it was at start or end of compose prompt', async () => {
      const originalQuery = 'my original input';
      const { result, rerender } = await renderHook(
        (props) => useInputHistory(props),
        {
          initialProps: {
            userMessages,
            onSubmit: mockOnSubmit,
            isActive: true,
            currentQuery: originalQuery,
            currentCursorOffset: 0, // Start（先頭です。）
            onChange: mockOnChange,
          },
        },
      );

      // Case 1: Start
      // ケース1は先頭です。
      act(() => {
        result.current.navigateUp();
      });
      mockOnChange.mockClear();
      act(() => {
        result.current.navigateDown();
      });
      // Should use 'end' default instead of 0
      // 0 ではなく既定の 'end' が使われるはずです。
      expect(mockOnChange).toHaveBeenCalledWith(originalQuery, 'end');

      // Case 2: End
      // ケース2は末尾です。
      rerender({
        userMessages,
        onSubmit: mockOnSubmit,
        isActive: true,
        currentQuery: originalQuery,
        currentCursorOffset: originalQuery.length, // End（末尾です。）
        onChange: mockOnChange,
      });
      act(() => {
        result.current.navigateUp();
      });
      mockOnChange.mockClear();
      act(() => {
        result.current.navigateDown();
      });
      // Should use 'end' default
      // 既定の 'end' が使われるはずです。
      expect(mockOnChange).toHaveBeenCalledWith(originalQuery, 'end');
    });

    it('should remember text edits but use default cursor when navigating between history items', async () => {
      const originalQuery = 'my original input';
      const originalCursorOffset = 5;
      const { result, rerender } = await renderHook(
        (props) => useInputHistory(props),
        {
          initialProps: {
            userMessages,
            onSubmit: mockOnSubmit,
            isActive: true,
            currentQuery: originalQuery,
            currentCursorOffset: originalCursorOffset,
            onChange: mockOnChange,
          },
        },
      );

      // 1. Navigate UP from compose prompt (-1 -> 0)
      // 1. 入力欄から上方向へ移動します（-1 → 0）。
      act(() => {
        result.current.navigateUp();
      });
      expect(mockOnChange).toHaveBeenCalledWith(userMessages[2], 'end');
      mockOnChange.mockClear();

      // Simulate being at History[0] ('message 3') and editing it
      // 履歴の先頭項目 History[0]（'message 3'）を選択し、編集する操作を再現します。
      const editedHistoryText = 'message 3 edited';
      const editedHistoryOffset = 5;
      rerender({
        userMessages,
        onSubmit: mockOnSubmit,
        isActive: true,
        currentQuery: editedHistoryText,
        currentCursorOffset: editedHistoryOffset,
        onChange: mockOnChange,
      });

      // 2. Navigate UP to next history item (0 -> 1)
      // 2. 上方向へ移動して次の履歴項目を選びます（0 → 1）。
      act(() => {
        result.current.navigateUp();
      });
      expect(mockOnChange).toHaveBeenCalledWith(userMessages[1], 'end');
      mockOnChange.mockClear();

      // 3. Navigate DOWN back to History[0] (1 -> 0)
      // 3. 下方向へ移動して History[0] に戻ります（1 → 0）。
      act(() => {
        result.current.navigateDown();
      });
      // Should restore edited text AND the offset because we just came from History[0]
      // 直前に History[0] から移動したため、編集したテキストとオフセットの両方が復元されるはずです。
      expect(mockOnChange).toHaveBeenCalledWith(
        editedHistoryText,
        editedHistoryOffset,
      );
      mockOnChange.mockClear();

      // Simulate being at History[0] (restored) and navigating DOWN to compose prompt (0 -> -1)
      // 復元した History[0] から下方向へ移動して入力欄に戻る操作を再現します（0 → -1）。
      rerender({
        userMessages,
        onSubmit: mockOnSubmit,
        isActive: true,
        currentQuery: editedHistoryText,
        currentCursorOffset: editedHistoryOffset,
        onChange: mockOnChange,
      });

      // 4. Navigate DOWN to compose prompt
      // 4. 下方向へ移動して入力欄に戻ります。
      act(() => {
        result.current.navigateDown();
      });
      // Level -1 should ALWAYS restore its offset if it was in the middle
      // レベル -1 のカーソルが途中にあった場合、オフセットは必ず復元されるはずです。
      expect(mockOnChange).toHaveBeenCalledWith(
        originalQuery,
        originalCursorOffset,
      );
    });

    it('should restore offset for history items ONLY if returning from them immediately', async () => {
      const originalQuery = 'my original input';
      const initialProps = {
        userMessages,
        onSubmit: mockOnSubmit,
        isActive: true,
        currentQuery: originalQuery,
        currentCursorOffset: 5,
        onChange: mockOnChange,
      };

      const { result, rerender } = await renderHook(
        (props) => useInputHistory(props),
        {
          initialProps,
        },
      );

      // -1 -> 0 ('message 3')
      // -1 から 0（'message 3'）へ移動します。
      act(() => {
        result.current.navigateUp();
      });
      expect(mockOnChange).toHaveBeenCalledWith(userMessages[2], 'end');
      const historyOffset = 4;
      // Manually update props to reflect current level
      // 現在のレベルに合わせて props を手動で更新します。
      rerender({
        ...initialProps,
        currentQuery: userMessages[2],
        currentCursorOffset: historyOffset,
      });

      // 0 -> 1 ('message 2')
      // 0 から 1（'message 2'）へ移動します。
      act(() => {
        result.current.navigateUp();
      });
      expect(mockOnChange).toHaveBeenCalledWith(userMessages[1], 'end');
      rerender({
        ...initialProps,
        currentQuery: userMessages[1],
        currentCursorOffset: 0,
      });

      // 1 -> 2 ('message 1')
      // 1 から 2（'message 1'）へ移動します。
      act(() => {
        result.current.navigateUp();
      });
      expect(mockOnChange).toHaveBeenCalledWith(userMessages[0], 'end');
      rerender({
        ...initialProps,
        currentQuery: userMessages[0],
        currentCursorOffset: 0,
      });

      mockOnChange.mockClear();

      // 2 -> 1 ('message 2')
      // 2 から 1（'message 2'）へ戻ります。
      act(() => {
        result.current.navigateDown();
      });
      // 2 -> 1 is immediate back-and-forth.
      // But Level 1 offset was 0 (not in middle), so use 'end' default.
      // 2 から 1 への移動は直前の項目に戻る操作です。
      // レベル1のオフセットは先頭の0だったため、既定の 'end' を使います。
      expect(mockOnChange).toHaveBeenCalledWith(userMessages[1], 'end');
      mockOnChange.mockClear();

      // Rerender to reflect Level 1 state
      // レベル1の状態を反映するために再描画します。
      rerender({
        ...initialProps,
        currentQuery: userMessages[1],
        currentCursorOffset: userMessages[1].length,
      });

      // 1 -> 0 ('message 3')
      // 1 から 0（'message 3'）へ戻ります。
      act(() => {
        result.current.navigateDown();
      });
      // 1 -> 0 is NOT immediate (Level 2 was the last jump point).
      // So Level 0 SHOULD use default 'end' even though it has a middle offset saved.
      // 1 から 0 への移動は、直前の移動元であるレベル2への復帰ではありません。
      // そのため、レベル0に途中のオフセットが保存されていても既定の 'end' を使います。
      expect(mockOnChange).toHaveBeenCalledWith(userMessages[2], 'end');
    });
  });
});
