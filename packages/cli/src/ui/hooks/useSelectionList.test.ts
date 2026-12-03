/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】このファイルの役割: 選択リスト（上下キーで項目を選び Enter で決定する UI）の
// 状態管理フック useSelectionList（./useSelectionList.ts）の単体テスト。
// - 呼び出し元: packages/cli/src/ui/components/shared/BaseSelectionList.tsx、MultiSelect.tsx など。
//   各種ダイアログ（モデル選択・権限確認など）の選択肢はこのフックで動いている。
// - 検証範囲: 初期位置の決定、無効（disabled）項目のスキップ、端での回り込み、
//   Enter による決定、数字キーによるクイック選択（タイマー付き）、フォーカス制御、
//   items が変わったときの追従、Vim 風キー（j/k）の無効化、クリックでの選択。
// - キー入力は useKeypress をモックし、フックが登録したハンドラーを直接呼んで再現する。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useEffect, useState } from 'react';
import { renderHook, act } from '@testing-library/react';
import {
  useSelectionList,
  type SelectionListItem,
} from './useSelectionList.js';
import { useKeypress } from './useKeypress.js';

import type { KeypressHandler, Key } from '../contexts/KeypressContext.js';

type UseKeypressMockOptions = { isActive: boolean };

// 【補足】useKeypress を自動モック化する（中身は beforeEach で差し替える）。
// 本物は端末の stdin からキー入力を受けるが、テストでは使えないため。
vi.mock('./useKeypress.js');

// 【補足】フックが「現在有効」として登録したキー入力ハンドラーを保持する。
// isActive: false で登録された場合は null（= キー入力を受け付けない状態）になる。
let activeKeypressHandler: KeypressHandler | null = null;

describe('useSelectionList', () => {
  const mockOnSelect = vi.fn();
  const mockOnHighlight = vi.fn();

  // 【補足】共通のテストデータ。B だけ無効（disabled）なので、上下移動では B を飛ばして
  // A(0) → C(2) → D(3) と動くのが期待値になる。
  const items: Array<SelectionListItem<string>> = [
    { value: 'A', key: 'A' },
    { value: 'B', disabled: true, key: 'B' },
    { value: 'C', key: 'C' },
    { value: 'D', key: 'D' },
  ];

  // 【補足】各テストの前に useKeypress のモック実装を設定し直す。フックが isActive: true で
  // 呼んだときだけハンドラーを activeKeypressHandler に保存し、テストから直接呼べるようにする。
  beforeEach(() => {
    activeKeypressHandler = null;
    vi.mocked(useKeypress).mockImplementation(
      (handler: KeypressHandler, options?: UseKeypressMockOptions) => {
        if (options?.isActive) {
          activeKeypressHandler = handler;
        } else {
          activeKeypressHandler = null;
        }
      },
    );
    mockOnSelect.mockClear();
    mockOnHighlight.mockClear();
  });

  // 【補足】キー押下を再現するヘルパー。Key オブジェクトを組み立てて登録済みハンドラーに渡す。
  // ハンドラーが未登録（フォーカスが無い・リストが空）なら例外にして、テストの前提ミスを早く気付けるようにする。
  // overrides で ctrl などの修飾キーを上書きできる（Partial<Key> は Key の全プロパティを省略可能にした型）。
  const pressKey = (
    name: string,
    sequence: string = name,
    overrides: Partial<Key> = {},
  ) => {
    act(() => {
      if (activeKeypressHandler) {
        const key: Key = {
          name,
          sequence,
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
          ...overrides,
        };
        activeKeypressHandler(key);
      } else {
        throw new Error(
          `Test attempted to press key (${name}) but the keypress handler is not active. Ensure the hook is focused (isFocused=true) and the list is not empty.`,
        );
      }
    });
  };

  // 【補足】初期の選択位置（activeIndex）の決め方を検証する。
  // initialIndex が無効項目なら下方向に次の有効項目を探し（末尾まで無ければ先頭へ回り込む）、
  // 範囲外なら 0、全項目が無効なら指定位置のまま、というルール。
  describe('Initialization', () => {
    it('should initialize with the default index (0) if enabled', () => {
      const { result } = renderHook(() =>
        useSelectionList({ items, onSelect: mockOnSelect }),
      );
      expect(result.current.activeIndex).toBe(0);
    });

    it('should initialize with the provided initialIndex if enabled', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items,
          initialIndex: 2,
          onSelect: mockOnSelect,
        }),
      );
      expect(result.current.activeIndex).toBe(2);
    });

    it('should handle an empty list gracefully', () => {
      const { result } = renderHook(() =>
        useSelectionList({ items: [], onSelect: mockOnSelect }),
      );
      expect(result.current.activeIndex).toBe(0);
    });

    it('should find the next enabled item (downwards) if initialIndex is disabled', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items,
          initialIndex: 1,
          onSelect: mockOnSelect,
        }),
      );
      expect(result.current.activeIndex).toBe(2);
    });

    it('should wrap around to find the next enabled item if initialIndex is disabled', () => {
      const wrappingItems = [
        { value: 'A', key: 'A' },
        { value: 'B', disabled: true, key: 'B' },
        { value: 'C', disabled: true, key: 'C' },
      ];
      const { result } = renderHook(() =>
        useSelectionList({
          items: wrappingItems,
          initialIndex: 2,
          onSelect: mockOnSelect,
        }),
      );
      expect(result.current.activeIndex).toBe(0);
    });

    it('should default to 0 if initialIndex is out of bounds', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items,
          initialIndex: 10,
          onSelect: mockOnSelect,
        }),
      );
      expect(result.current.activeIndex).toBe(0);

      const { result: resultNeg } = renderHook(() =>
        useSelectionList({
          items,
          initialIndex: -1,
          onSelect: mockOnSelect,
        }),
      );
      expect(resultNeg.current.activeIndex).toBe(0);
    });

    it('should stick to the initial index if all items are disabled', () => {
      const allDisabled = [
        { value: 'A', disabled: true, key: 'A' },
        { value: 'B', disabled: true, key: 'B' },
      ];
      const { result } = renderHook(() =>
        useSelectionList({
          items: allDisabled,
          initialIndex: 1,
          onSelect: mockOnSelect,
        }),
      );
      expect(result.current.activeIndex).toBe(1);
    });
  });

  // 【補足】上下移動のキー操作。矢印キーに加えて Vim 風の j/k、readline（bash などの行編集）
  // 風の Ctrl+N/Ctrl+P でも動くこと、無効項目のスキップ、端での回り込み、
  // 位置が変わったときだけ onHighlight（ハイライト変更通知）が呼ばれることを確認する。
  describe('Keyboard Navigation (Up/Down/J/K)', () => {
    it('should move down with "j" and "down" keys, skipping disabled items', () => {
      const { result } = renderHook(() =>
        useSelectionList({ items, onSelect: mockOnSelect }),
      );
      expect(result.current.activeIndex).toBe(0);
      pressKey('j');
      expect(result.current.activeIndex).toBe(2);
      pressKey('down');
      expect(result.current.activeIndex).toBe(3);
    });

    it('should move up with "k" and "up" keys, skipping disabled items', () => {
      const { result } = renderHook(() =>
        useSelectionList({ items, initialIndex: 3, onSelect: mockOnSelect }),
      );
      expect(result.current.activeIndex).toBe(3);
      pressKey('k');
      expect(result.current.activeIndex).toBe(2);
      pressKey('up');
      expect(result.current.activeIndex).toBe(0);
    });

    it('should move with Ctrl+P and Ctrl+N readline aliases', () => {
      const { result } = renderHook(() =>
        useSelectionList({ items, onSelect: mockOnSelect }),
      );
      expect(result.current.activeIndex).toBe(0);

      // 【補足】'\u000E' / '\u0010' は端末が Ctrl+N / Ctrl+P で送る制御文字。
      pressKey('n', '\u000E', { ctrl: true });
      expect(result.current.activeIndex).toBe(2);

      pressKey('p', '\u0010', { ctrl: true });
      expect(result.current.activeIndex).toBe(0);
    });

    it('should wrap navigation correctly', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items,
          initialIndex: items.length - 1,
          onSelect: mockOnSelect,
        }),
      );
      expect(result.current.activeIndex).toBe(3);
      pressKey('down');
      expect(result.current.activeIndex).toBe(0);

      pressKey('up');
      expect(result.current.activeIndex).toBe(3);
    });

    it('should call onHighlight when index changes', () => {
      renderHook(() =>
        useSelectionList({
          items,
          onSelect: mockOnSelect,
          onHighlight: mockOnHighlight,
        }),
      );
      pressKey('down');
      expect(mockOnHighlight).toHaveBeenCalledTimes(1);
      expect(mockOnHighlight).toHaveBeenCalledWith('C');
    });

    it('should not move or call onHighlight if navigation results in the same index (e.g., single item)', () => {
      const singleItem = [{ value: 'A', key: 'A' }];
      const { result } = renderHook(() =>
        useSelectionList({
          items: singleItem,
          onSelect: mockOnSelect,
          onHighlight: mockOnHighlight,
        }),
      );
      pressKey('down');
      expect(result.current.activeIndex).toBe(0);
      expect(mockOnHighlight).not.toHaveBeenCalled();
    });

    it('should not move or call onHighlight if all items are disabled', () => {
      const allDisabled = [
        { value: 'A', disabled: true, key: 'A' },
        { value: 'B', disabled: true, key: 'B' },
      ];
      const { result } = renderHook(() =>
        useSelectionList({
          items: allDisabled,
          onSelect: mockOnSelect,
          onHighlight: mockOnHighlight,
        }),
      );
      const initialIndex = result.current.activeIndex;
      pressKey('down');
      expect(result.current.activeIndex).toBe(initialIndex);
      expect(mockOnHighlight).not.toHaveBeenCalled();
    });
  });

  // 【補足】Enter（キー名 'return'）での決定。無効項目の上では onSelect を呼ばないこと。
  describe('Selection (Enter)', () => {
    it('should call onSelect when "return" is pressed on enabled item', () => {
      renderHook(() =>
        useSelectionList({
          items,
          initialIndex: 2,
          onSelect: mockOnSelect,
        }),
      );
      pressKey('return');
      expect(mockOnSelect).toHaveBeenCalledTimes(1);
      expect(mockOnSelect).toHaveBeenCalledWith('C');
    });

    it('should not call onSelect if the active item is disabled', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items,
          onSelect: mockOnSelect,
        }),
      );

      act(() => result.current.setActiveIndex(1));

      pressKey('return');
      expect(mockOnSelect).not.toHaveBeenCalled();
    });
  });

  // 【補足】素早い連続入力でも「古い state（stale state）」を参照しないことを検証する。
  // React の state 更新は次の描画まで反映されないため、ハンドラーが描画時点の activeIndex を
  // クロージャで掴んでいると、連打したときに古い位置（A）で Enter が処理されてしまう。
  // フック側は ref や reducer で最新値を参照してこれを防いでいる。
  describe('Keyboard Navigation Robustness (Rapid Input)', () => {
    it('should handle rapid navigation and selection robustly (avoiding stale state)', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items, // A, B(disabled), C, D. Initial index 0 (A). （A、B（無効）、C、D。初期位置は 0（A）。）
          onSelect: mockOnSelect,
          onHighlight: mockOnHighlight,
        }),
      );

      // Simulate rapid inputs with separate act blocks to allow effects to run
      // 素早い入力を再現する。effect が実行できるよう、act ブロックは押下ごとに分ける。
      // 【補足】ハンドラーは最初に取得したものを使い続ける（再描画で差し替わったハンドラーを使わない）。
      // 実際の端末でも、再描画が追いつく前に同じハンドラーへ複数のキーが届きうるため。
      if (!activeKeypressHandler) throw new Error('Handler not active');

      const handler = activeKeypressHandler;

      const press = (name: string) => {
        const key: Key = {
          name,
          sequence: name,
          ctrl: false,
          meta: false,
          shift: false,
          paste: false,
        };
        handler(key);
      };

      // 1. Press Down. Should move 0 (A) -> 2 (C).
      // 1. 下矢印を押す。0（A）から 2（C）へ移動するはず。
      act(() => {
        press('down');
      });
      // 2. Press Down again. Should move 2 (C) -> 3 (D).
      //
      // 日本語
      // 2. もう一度下矢印を押します。2（C）から3（D）に移動するはずです。
      act(() => {
        press('down');
      });
      // 3. Press Enter. Should select D.
      // 3. Enter を押す。D が選択されるはず。
      act(() => {
        press('return');
      });

      expect(result.current.activeIndex).toBe(3);

      expect(mockOnHighlight).toHaveBeenCalledTimes(2);
      expect(mockOnHighlight).toHaveBeenNthCalledWith(1, 'C');
      expect(mockOnHighlight).toHaveBeenNthCalledWith(2, 'D');

      expect(mockOnSelect).toHaveBeenCalledTimes(1);
      expect(mockOnSelect).toHaveBeenCalledWith('D');
      expect(mockOnSelect).not.toHaveBeenCalledWith('A');
    });

    it('should handle ultra-rapid input (multiple presses in single act) without stale state', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items, // A, B(disabled), C, D. Initial index 0 (A). （A、B（無効）、C、D。初期位置は 0（A）。）
          onSelect: mockOnSelect,
          onHighlight: mockOnHighlight,
        }),
      );

      // Simulate ultra-rapid inputs where all keypresses happen faster than React can re-render
      // React が再描画するより速く、すべてのキー押下が起きる超高速入力を再現する
      act(() => {
        if (!activeKeypressHandler) throw new Error('Handler not active');

        const handler = activeKeypressHandler;

        const press = (name: string) => {
          const key: Key = {
            name,
            sequence: name,
            ctrl: false,
            meta: false,
            shift: false,
            paste: false,
          };
          handler(key);
        };

        // All presses happen in same render cycle - React batches the state updates
        // すべての押下が同じ描画サイクル内で起きる — React は state 更新をまとめて（バッチ処理して）反映する
        press('down'); // Should move 0 (A) -> 2 (C) （0（A）→ 2（C）へ移動するはず）
        press('down'); // Should move 2 (C) -> 3 (D) （2（C）→ 3（D）へ移動するはず）
        press('return'); // Should select D （D が選択されるはず）
      });

      expect(result.current.activeIndex).toBe(3);

      expect(mockOnHighlight).toHaveBeenCalledWith('D');
      expect(mockOnSelect).toHaveBeenCalledTimes(1);
      expect(mockOnSelect).toHaveBeenCalledWith('D');
    });
  });

  // 【補足】isFocused とリストの空/非空に応じて、キー入力ハンドラーが有効/無効になることを検証する。
  // 画面に複数のリストがあるとき、フォーカスの無いリストがキー入力を奪わないようにするため。
  describe('Focus Management (isFocused)', () => {
    it('should activate the keypress handler when focused (default) and items exist', () => {
      const { result } = renderHook(() =>
        useSelectionList({ items, onSelect: mockOnSelect }),
      );
      expect(activeKeypressHandler).not.toBeNull();
      pressKey('down');
      expect(result.current.activeIndex).toBe(2);
    });

    it('should not activate the keypress handler when isFocused is false', () => {
      renderHook(() =>
        useSelectionList({ items, onSelect: mockOnSelect, isFocused: false }),
      );
      expect(activeKeypressHandler).toBeNull();
      expect(() => pressKey('down')).toThrow(/keypress handler is not active/);
    });

    it('should not activate the keypress handler when items list is empty', () => {
      renderHook(() =>
        useSelectionList({
          items: [],
          onSelect: mockOnSelect,
          isFocused: true,
        }),
      );
      expect(activeKeypressHandler).toBeNull();
      expect(() => pressKey('down')).toThrow(/keypress handler is not active/);
    });

    it('should activate/deactivate when isFocused prop changes', () => {
      const { result, rerender } = renderHook(
        (props: { isFocused: boolean }) =>
          useSelectionList({ items, onSelect: mockOnSelect, ...props }),
        { initialProps: { isFocused: false } },
      );

      expect(activeKeypressHandler).toBeNull();

      rerender({ isFocused: true });
      expect(activeKeypressHandler).not.toBeNull();
      pressKey('down');
      expect(result.current.activeIndex).toBe(2);

      rerender({ isFocused: false });
      expect(activeKeypressHandler).toBeNull();
      expect(() => pressKey('down')).toThrow(/keypress handler is not active/);
    });
  });

  // 【補足】showNumbers: true のとき、数字キーで「n 番目の項目」を直接選べる機能のテスト。
  // 仕組み:
  // 1. 押された数字をバッファーに貯め、該当項目をハイライトする。
  // 2. その数字の後ろにさらに桁を足すと別の項目になりうる（例: 15 件中の「1」→「10〜15」）なら、
  //    1000ms（NUMBER_INPUT_TIMEOUT_MS）待ってから決定する。
  // 3. これ以上桁を足しても範囲外（例: 4 件中の「3」→「30」は無い）なら即座に決定する。
  // タイマーを扱うため vi.useFakeTimers() で時間を手動で進める。
  describe('Numeric Quick Selection (showNumbers=true)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const shortList = items;
    const longList: Array<SelectionListItem<string>> = Array.from(
      { length: 15 },
      (_, i) => ({ value: `Item ${i + 1}`, key: `Item ${i + 1}` }),
    );

    const pressNumber = (num: string) => pressKey(num, num);

    it('should not respond to numbers if showNumbers is false (default)', () => {
      const { result } = renderHook(() =>
        useSelectionList({ items: shortList, onSelect: mockOnSelect }),
      );
      pressNumber('1');
      expect(result.current.activeIndex).toBe(0);
      expect(mockOnSelect).not.toHaveBeenCalled();
    });

    it('should select item immediately if the number cannot be extended (unambiguous)', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items: shortList,
          onSelect: mockOnSelect,
          onHighlight: mockOnHighlight,
          showNumbers: true,
        }),
      );
      pressNumber('3');

      expect(result.current.activeIndex).toBe(2);
      expect(mockOnHighlight).toHaveBeenCalledWith('C');
      expect(mockOnSelect).toHaveBeenCalledTimes(1);
      expect(mockOnSelect).toHaveBeenCalledWith('C');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('should highlight and wait for timeout if the number can be extended (ambiguous)', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items: longList,
          initialIndex: 1, // Start at index 1 so pressing "1" (index 0) causes a change（"1"（インデックス0）を押すと選択位置が変わるよう、インデックス1から始めます。）
          onSelect: mockOnSelect,
          onHighlight: mockOnHighlight,
          showNumbers: true,
        }),
      );

      pressNumber('1');

      expect(result.current.activeIndex).toBe(0);
      expect(mockOnHighlight).toHaveBeenCalledWith('Item 1');

      expect(mockOnSelect).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);

      act(() => {
        vi.advanceTimersByTime(1000);
      });

      expect(mockOnSelect).toHaveBeenCalledTimes(1);
      expect(mockOnSelect).toHaveBeenCalledWith('Item 1');
    });

    it('should handle multi-digit input correctly', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items: longList,
          onSelect: mockOnSelect,
          showNumbers: true,
        }),
      );

      pressNumber('1');
      expect(mockOnSelect).not.toHaveBeenCalled();

      pressNumber('2');

      expect(result.current.activeIndex).toBe(11);

      expect(mockOnSelect).toHaveBeenCalledTimes(1);
      expect(mockOnSelect).toHaveBeenCalledWith('Item 12');
    });

    it('should reset buffer if input becomes invalid (out of bounds)', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items: shortList,
          onSelect: mockOnSelect,
          showNumbers: true,
        }),
      );

      // 【補足】4 件しかないリストで「5」は範囲外なので、バッファーは破棄され何も起きない。
      pressNumber('5');

      expect(result.current.activeIndex).toBe(0);
      expect(mockOnSelect).not.toHaveBeenCalled();

      pressNumber('3');
      expect(result.current.activeIndex).toBe(2);
      expect(mockOnSelect).toHaveBeenCalledWith('C');
    });

    it('should allow "0" as subsequent digit, but ignore as first digit', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items: longList,
          onSelect: mockOnSelect,
          showNumbers: true,
        }),
      );

      pressNumber('0');
      expect(result.current.activeIndex).toBe(0);
      expect(mockOnSelect).not.toHaveBeenCalled();
      // Timer should be running to clear the '0' input buffer
      //
      // 日本語
      // 入力バッファーの '0' を消去するタイマーが動いているはずです。
      expect(vi.getTimerCount()).toBe(1);

      // Press '1', then '0' (Item 10, index 9)
      // '1'、続けて '0' を押す（Item 10、インデックス 9）
      pressNumber('1');
      pressNumber('0');

      expect(result.current.activeIndex).toBe(9);
      expect(mockOnSelect).toHaveBeenCalledWith('Item 10');
    });

    it('should clear the initial "0" input after timeout', () => {
      renderHook(() =>
        useSelectionList({
          items: longList,
          onSelect: mockOnSelect,
          showNumbers: true,
        }),
      );

      pressNumber('0');
      act(() => vi.advanceTimersByTime(1000)); // Timeout the '0' input （'0' の入力をタイムアウトさせる）

      pressNumber('1');
      expect(mockOnSelect).not.toHaveBeenCalled(); // Should be waiting for second digit（2桁目の入力を待っているはずです。）

      act(() => vi.advanceTimersByTime(1000)); // Timeout '1' （'1' をタイムアウトさせる）
      expect(mockOnSelect).toHaveBeenCalledWith('Item 1');
    });

    it('should highlight but not select a disabled item (immediate selection case)', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items: shortList, // B (index 1, number 2) is disabled （B（インデックス 1、番号 2）は無効）
          onSelect: mockOnSelect,
          onHighlight: mockOnHighlight,
          showNumbers: true,
        }),
      );

      pressNumber('2');

      expect(result.current.activeIndex).toBe(1);
      expect(mockOnHighlight).toHaveBeenCalledWith('B');

      // Should not select immediately, even though 20 > 4
      //
      // 日本語
      // 20 が4を超えていても、即座には選択されないはずです。
      expect(mockOnSelect).not.toHaveBeenCalled();
    });

    it('should highlight but not select a disabled item (timeout case)', () => {
      // Create a list where the ambiguous prefix points to a disabled item
      //
      // 日本語
      // 複数桁の先頭にもなり得る入力が、無効な項目を指すリストを作成します。
      const disabledAmbiguousList = [
        { value: 'Item 1 Disabled', disabled: true, key: 'Item 1 Disabled' },
        ...longList.slice(1),
      ];

      const { result } = renderHook(() =>
        useSelectionList({
          items: disabledAmbiguousList,
          onSelect: mockOnSelect,
          showNumbers: true,
        }),
      );

      pressNumber('1');
      expect(result.current.activeIndex).toBe(0);
      expect(vi.getTimerCount()).toBe(1);

      act(() => {
        vi.advanceTimersByTime(1000);
      });

      // Should not select after timeout
      //
      // 日本語
      // タイムアウト後も選択されないはずです。
      expect(mockOnSelect).not.toHaveBeenCalled();
    });

    it('should clear the number buffer if a non-numeric key (e.g., navigation) is pressed', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items: longList,
          onSelect: mockOnSelect,
          showNumbers: true,
        }),
      );

      pressNumber('1');
      expect(vi.getTimerCount()).toBe(1);

      pressKey('down');

      expect(result.current.activeIndex).toBe(1);
      expect(vi.getTimerCount()).toBe(0);

      pressNumber('3');
      // Should select '3', not '13'
      // '13' ではなく '3' が選ばれるはず
      expect(result.current.activeIndex).toBe(2);
    });

    it('should clear the number buffer if "return" is pressed', () => {
      renderHook(() =>
        useSelectionList({
          items: longList,
          onSelect: mockOnSelect,
          showNumbers: true,
        }),
      );

      pressNumber('1');

      // 【補足】Enter で即決定し、保留中のタイマーも消えるので、時間が経っても二重に onSelect されない。
      pressKey('return');
      expect(mockOnSelect).toHaveBeenCalledTimes(1);

      expect(vi.getTimerCount()).toBe(0);

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(mockOnSelect).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】props（initialIndex や items）が後から変わったときの追従を検証する。
  // - initialIndex が変われば、ユーザー操作後でも新しい値に合わせる。
  // - items が「内容は同じだが別の配列」で渡されても選択位置をリセットしない（深い比較で判定）。
  //   呼び出し側が描画ごとに配列を作り直すのはよくあるため、これが無いと操作のたびに選択が戻ってしまう。
  // - items の内容が変われば、範囲外・無効化に応じて位置を補正する。
  describe('Reactivity (Dynamic Updates)', () => {
    it('should update activeIndex when initialIndex prop changes', () => {
      const { result, rerender } = renderHook(
        ({ initialIndex }: { initialIndex: number }) =>
          useSelectionList({
            items,
            onSelect: mockOnSelect,
            initialIndex,
          }),
        { initialProps: { initialIndex: 0 } },
      );

      rerender({ initialIndex: 2 });
      expect(result.current.activeIndex).toBe(2);
    });

    it('should respect a new initialIndex even after user interaction', () => {
      const { result, rerender } = renderHook(
        ({ initialIndex }: { initialIndex: number }) =>
          useSelectionList({
            items,
            onSelect: mockOnSelect,
            initialIndex,
          }),
        { initialProps: { initialIndex: 0 } },
      );

      // User navigates, changing the active index
      //
      // 日本語
      // ユーザーが移動操作を行い、現在のインデックスが変わります。
      pressKey('down');
      expect(result.current.activeIndex).toBe(2);

      // The component re-renders with a new initial index
      //
      // 日本語
      // 新しい初期インデックスでコンポーネントが再描画されます。
      rerender({ initialIndex: 3 });

      // The hook should now respect the new initial index
      //
      // 日本語
      // フックは新しい初期インデックスを反映するはずです。
      expect(result.current.activeIndex).toBe(3);
    });

    it('should validate index when initialIndex prop changes to a disabled item', () => {
      const { result, rerender } = renderHook(
        ({ initialIndex }: { initialIndex: number }) =>
          useSelectionList({
            items,
            onSelect: mockOnSelect,
            initialIndex,
          }),
        { initialProps: { initialIndex: 0 } },
      );

      rerender({ initialIndex: 1 });

      expect(result.current.activeIndex).toBe(2);
    });

    it('should adjust activeIndex if items change and the initialIndex is now out of bounds', () => {
      const { result, rerender } = renderHook(
        ({ items: testItems }: { items: Array<SelectionListItem<string>> }) =>
          useSelectionList({
            onSelect: mockOnSelect,
            initialIndex: 3,
            items: testItems,
          }),
        { initialProps: { items } },
      );

      expect(result.current.activeIndex).toBe(3);

      const shorterItems = [
        { value: 'X', key: 'X' },
        { value: 'Y', key: 'Y' },
      ];
      rerender({ items: shorterItems }); // Length 2 （長さ 2）

      // The useEffect syncs based on the initialIndex (3) which is now out of bounds. It defaults to 0.
      //
      // 日本語
      // useEffect は initialIndex に合わせて状態を更新します。現在の3は範囲外なので、既定値の0を使用します。
      expect(result.current.activeIndex).toBe(0);
    });

    it('should adjust activeIndex if items change and the initialIndex becomes disabled', () => {
      const initialItems = [
        { value: 'A', key: 'A' },
        { value: 'B', key: 'B' },
        { value: 'C', key: 'C' },
      ];
      const { result, rerender } = renderHook(
        ({ items: testItems }: { items: Array<SelectionListItem<string>> }) =>
          useSelectionList({
            onSelect: mockOnSelect,
            initialIndex: 1,
            items: testItems,
          }),
        { initialProps: { items: initialItems } },
      );

      expect(result.current.activeIndex).toBe(1);

      const newItems = [
        { value: 'A', key: 'A' },
        { value: 'B', disabled: true, key: 'B' },
        { value: 'C', key: 'C' },
      ];
      rerender({ items: newItems });

      expect(result.current.activeIndex).toBe(2);
    });

    it('should reset to 0 if items change to an empty list', () => {
      const { result, rerender } = renderHook(
        ({ items: testItems }: { items: Array<SelectionListItem<string>> }) =>
          useSelectionList({
            onSelect: mockOnSelect,
            initialIndex: 2,
            items: testItems,
          }),
        { initialProps: { items } },
      );

      rerender({ items: [] });
      expect(result.current.activeIndex).toBe(0);
    });

    it('should not reset activeIndex when items are deeply equal', () => {
      const initialItems = [
        { value: 'A', key: 'A' },
        { value: 'B', disabled: true, key: 'B' },
        { value: 'C', key: 'C' },
        { value: 'D', key: 'D' },
      ];

      const { result, rerender } = renderHook(
        ({ items: testItems }: { items: Array<SelectionListItem<string>> }) =>
          useSelectionList({
            onSelect: mockOnSelect,
            onHighlight: mockOnHighlight,
            initialIndex: 2,
            items: testItems,
          }),
        { initialProps: { items: initialItems } },
      );

      expect(result.current.activeIndex).toBe(2);

      act(() => {
        result.current.setActiveIndex(3);
      });
      expect(result.current.activeIndex).toBe(3);

      mockOnHighlight.mockClear();

      // Create new array with same content (deeply equal but not identical)
      //
      // 日本語
      // 同じ内容で参照だけが異なる新しい配列を作ります。
      const newItems = [
        { value: 'A', key: 'A' },
        { value: 'B', disabled: true, key: 'B' },
        { value: 'C', key: 'C' },
        { value: 'D', key: 'D' },
      ];

      rerender({ items: newItems });

      // Active index should remain the same since items are deeply equal
      //
      // 日本語
      // 項目の内容が深い比較で等しいので、現在のインデックスは変わらないはずです。
      expect(result.current.activeIndex).toBe(3);
      // onHighlight should NOT be called since the index didn't change
      //
      // 日本語
      // インデックスが変わっていないため、onHighlight は呼ばれないはずです。
      expect(mockOnHighlight).not.toHaveBeenCalled();
    });

    it('should update activeIndex when items change structurally', () => {
      const initialItems = [
        { value: 'A', key: 'A' },
        { value: 'B', disabled: true, key: 'B' },
        { value: 'C', key: 'C' },
        { value: 'D', key: 'D' },
      ];

      const { result, rerender } = renderHook(
        ({ items: testItems }: { items: Array<SelectionListItem<string>> }) =>
          useSelectionList({
            onSelect: mockOnSelect,
            onHighlight: mockOnHighlight,
            initialIndex: 3,
            items: testItems,
          }),
        { initialProps: { items: initialItems } },
      );

      expect(result.current.activeIndex).toBe(3);
      mockOnHighlight.mockClear();

      // Change item values (not deeply equal)
      //
      // 日本語
      // 項目の値を変更し、深い比較で等しくないようにします。
      const newItems = [
        { value: 'X', key: 'X' },
        { value: 'Y', key: 'Y' },
        { value: 'Z', key: 'Z' },
      ];

      rerender({ items: newItems });

      // Active index should update based on initialIndex and new items
      //
      // 日本語
      // 初期インデックス initialIndex と新しい項目に合わせて、現在のインデックスが更新されるはずです。
      expect(result.current.activeIndex).toBe(0);
    });

    it('should handle partial changes in items array', () => {
      const initialItems = [
        { value: 'A', key: 'A' },
        { value: 'B', key: 'B' },
        { value: 'C', key: 'C' },
      ];

      const { result, rerender } = renderHook(
        ({ items: testItems }: { items: Array<SelectionListItem<string>> }) =>
          useSelectionList({
            onSelect: mockOnSelect,
            initialIndex: 1,
            items: testItems,
          }),
        { initialProps: { items: initialItems } },
      );

      expect(result.current.activeIndex).toBe(1);

      // Change only one item's disabled status
      //
      // 日本語
      // 1項目だけ無効状態を切り替えます。
      const newItems = [
        { value: 'A', key: 'A' },
        { value: 'B', disabled: true, key: 'B' },
        { value: 'C', key: 'C' },
      ];

      rerender({ items: newItems });

      // Should find next valid index since current became disabled
      //
      // 日本語
      // 現在の項目が無効になったため、次に有効なインデックスが選ばれるはずです。
      expect(result.current.activeIndex).toBe(2);
    });

    it('should update selection when a new item is added to the start of the list', () => {
      const initialItems = [
        { value: 'A', key: 'A' },
        { value: 'B', key: 'B' },
        { value: 'C', key: 'C' },
      ];

      const { result, rerender } = renderHook(
        ({ items: testItems }: { items: Array<SelectionListItem<string>> }) =>
          useSelectionList({
            onSelect: mockOnSelect,
            items: testItems,
          }),
        { initialProps: { items: initialItems } },
      );

      pressKey('down');
      expect(result.current.activeIndex).toBe(1);

      const newItems = [
        { value: 'D', key: 'D' },
        { value: 'A', key: 'A' },
        { value: 'B', key: 'B' },
        { value: 'C', key: 'C' },
      ];

      rerender({ items: newItems });

      // 【補足】先頭に D が追加されて既存項目が 1 つずつ後ろにずれたので、
      // 選択中だった A（旧 1）も新しい位置 2 に移る。
      // フックは移動後の項目を key（activeKey）で追跡し、items が変わっても同じ項目を選び続ける。
      expect(result.current.activeIndex).toBe(2);
    });

    // 【補足】描画のたびに同じ内容の items 配列を新規作成しても、無限再描画や選択位置のリセットが
    // 起きないことを確認する。useEffect で tick を 1 回だけ進めて再描画を強制している。
    it('should handle equivalent items regenerated on each render', () => {
      const { result } = renderHook(() => {
        const [tick, setTick] = useState(0);
        const regeneratedItems = [
          { value: 'A', key: 'A' },
          { value: 'B', disabled: true, key: 'B' },
          { value: 'C', key: 'C' },
        ];

        const selection = useSelectionList({
          items: regeneratedItems,
          onSelect: mockOnSelect,
          initialIndex: 0,
        });

        useEffect(() => {
          if (tick === 0) {
            setTick(1);
          }
        }, [tick]);

        return {
          tick,
          activeIndex: selection.activeIndex,
        };
      });

      expect(result.current.tick).toBe(1);
      expect(result.current.activeIndex).toBe(0);
    });
  });

  describe('Manual Control', () => {
    it('should allow manual setting of active index via setActiveIndex', () => {
      const { result } = renderHook(() =>
        useSelectionList({ items, onSelect: mockOnSelect }),
      );

      act(() => {
        result.current.setActiveIndex(3);
      });
      expect(result.current.activeIndex).toBe(3);

      act(() => {
        result.current.setActiveIndex(1);
      });
      expect(result.current.activeIndex).toBe(1);
    });
  });

  // 【補足】アンマウント（コンポーネントが画面から消える）時に、数字入力の待機タイマーが
  // 解除されることを確認する。解除しないと、消えたダイアログに対して後から onSelect が発火してしまう。
  describe('Cleanup', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should clear timeout on unmount when timer is active', () => {
      const longList: Array<SelectionListItem<string>> = Array.from(
        { length: 15 },
        (_, i) => ({ value: `Item ${i + 1}`, key: `Item ${i + 1}` }),
      );

      const { unmount } = renderHook(() =>
        useSelectionList({
          items: longList,
          onSelect: mockOnSelect,
          showNumbers: true,
        }),
      );

      pressKey('1', '1');

      expect(vi.getTimerCount()).toBe(1);

      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(mockOnSelect).not.toHaveBeenCalled();

      unmount();

      expect(vi.getTimerCount()).toBe(0);

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(mockOnSelect).not.toHaveBeenCalled();
    });
  });

  // 【補足】disableVimNav: true のとき、修飾キー無しの j/k による移動を無効にする。
  // 文字入力を伴う画面（検索欄付きのリストなど）で j/k を文字として入力できるようにするため。
  // Ctrl+N や矢印キーでの移動は引き続き使えることも確認する。
  describe('disableVimNav', () => {
    it('bare j does NOT dispatch MOVE_DOWN when disableVimNav is true', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items,
          onSelect: mockOnSelect,
          disableVimNav: true,
        }),
      );
      expect(result.current.activeIndex).toBe(0);
      pressKey('j');
      expect(result.current.activeIndex).toBe(0);
    });

    it('bare k does NOT dispatch MOVE_UP when disableVimNav is true', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items,
          onSelect: mockOnSelect,
          initialIndex: 2,
          disableVimNav: true,
        }),
      );
      expect(result.current.activeIndex).toBe(2);
      pressKey('k');
      expect(result.current.activeIndex).toBe(2);
    });

    it('Ctrl+N still dispatches MOVE_DOWN when disableVimNav is true', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items,
          onSelect: mockOnSelect,
          disableVimNav: true,
        }),
      );
      expect(result.current.activeIndex).toBe(0);
      pressKey('n', 'n', { ctrl: true });
      expect(result.current.activeIndex).toBe(2);
    });

    it('arrow keys still work when disableVimNav is true', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items,
          onSelect: mockOnSelect,
          disableVimNav: true,
        }),
      );
      expect(result.current.activeIndex).toBe(0);
      pressKey('down');
      expect(result.current.activeIndex).toBe(2);
      pressKey('up');
      expect(result.current.activeIndex).toBe(0);
    });
  });

  // 【補足】selectIndex はマウスクリックなどで「その行を選んで即決定」するための API。
  // 無効項目を指定した場合は移動も決定もしない。
  describe('selectIndex (click-to-choose)', () => {
    it('moves the active index to the target and selects it', () => {
      const { result } = renderHook(() =>
        useSelectionList({
          items,
          onSelect: mockOnSelect,
          onHighlight: mockOnHighlight,
        }),
      );
      act(() => {
        result.current.selectIndex(2);
      });
      expect(result.current.activeIndex).toBe(2);
      expect(mockOnSelect).toHaveBeenCalledWith('C');
    });

    it('selects the already-active row when targeted again', () => {
      const { result } = renderHook(() =>
        useSelectionList({ items, onSelect: mockOnSelect }),
      );
      expect(result.current.activeIndex).toBe(0);
      act(() => {
        result.current.selectIndex(0);
      });
      expect(result.current.activeIndex).toBe(0);
      expect(mockOnSelect).toHaveBeenCalledWith('A');
    });

    it('ignores a disabled target (no move, no select)', () => {
      const { result } = renderHook(() =>
        useSelectionList({ items, onSelect: mockOnSelect }),
      );
      act(() => {
        result.current.selectIndex(1); // 'B' is disabled （'B' は無効）
      });
      expect(result.current.activeIndex).toBe(0);
      expect(mockOnSelect).not.toHaveBeenCalled();
    });
  });
});
