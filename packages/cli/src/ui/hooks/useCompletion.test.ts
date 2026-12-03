/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useCompletion } from './useCompletion.js';

// 【補足】このファイルの役割: 補完ポップアップの共通状態を管理する基礎フック useCompletion
// （./useCompletion.ts）の単体テスト。useCompletion は useCommandCompletion.tsx（/ や @ の補完）や
// useReverseSearchCompletion.tsx（履歴の逆検索）の内部で使われ、候補一覧・選択位置・表示開始位置・
// 「ユーザーが閉じた（dismissed）」フラグ・カテゴリタブ（all / file / session など）を保持する。
// 【補足】重要な仕組み skipNextClearRef: 通常はクエリ（入力中の文字列）が変わると dismissed を
// false に戻して補完を再表示する。ただし候補を確定（dismissCompletion）するとバッファが書き換わって
// クエリも変わるため、その直後の 1 回だけはクリアをスキップし、確定直後に補完が再び開くのを防ぐ。

describe('useCompletion', () => {
  describe('initial state', () => {
    it('starts with dismissed = false', () => {
      const { result } = renderHook(() => useCompletion());

      expect(result.current.dismissed).toBe(false);
    });

    it('starts with no suggestions and hidden dropdown', () => {
      const { result } = renderHook(() => useCompletion());

      expect(result.current.suggestions).toEqual([]);
      expect(result.current.showSuggestions).toBe(false);
      expect(result.current.isLoadingSuggestions).toBe(false);
      expect(result.current.isPerfectMatch).toBe(false);
      expect(result.current.activeSuggestionIndex).toBe(-1);
    });
  });

  // 【補足】dismissCompletion（補完を閉じる／確定する）の挙動。
  describe('dismissCompletion', () => {
    it('sets dismissed to true and clears suggestions', () => {
      const { result } = renderHook(() => useCompletion());

      act(() => {
        result.current.setSuggestions([{ label: 'test', value: 'test' }]);
        result.current.setShowSuggestions(true);
      });

      act(() => {
        result.current.dismissCompletion();
      });

      expect(result.current.dismissed).toBe(true);
      expect(result.current.suggestions).toEqual([]);
      expect(result.current.showSuggestions).toBe(false);
    });

    it('prevents the first query change from clearing dismissed (skipNextClearRef)', () => {
      const { result, rerender } = renderHook(
        ({ query }: { query?: string | null }) => useCompletion({ query }),
        { initialProps: { query: undefined as string | null | undefined } },
      );

      act(() => {
        result.current.dismissCompletion();
      });
      expect(result.current.dismissed).toBe(true);

      // First query change should be skipped
      // （最初のクエリ変化ではクリアがスキップされるべき）
      rerender({ query: 'new-query' });
      expect(result.current.dismissed).toBe(true);

      // Second query change should clear dismissed
      // （2 回目のクエリ変化で dismissed がクリアされるべき）
      rerender({ query: 'another-query' });
      expect(result.current.dismissed).toBe(false);
    });
  });

  describe('resetCompletionState', () => {
    it('clears dismissed', () => {
      const { result } = renderHook(() => useCompletion());

      act(() => {
        result.current.dismissCompletion();
      });
      expect(result.current.dismissed).toBe(true);

      act(() => {
        result.current.resetCompletionState();
      });
      expect(result.current.dismissed).toBe(false);
    });

    it('clears all suggestion state', () => {
      const { result } = renderHook(() => useCompletion());

      act(() => {
        result.current.setSuggestions([{ label: 'test', value: 'test' }]);
        result.current.setShowSuggestions(true);
        result.current.setIsLoadingSuggestions(true);
        result.current.setIsPerfectMatch(true);
        result.current.setActiveSuggestionIndex(2);
        result.current.setVisibleStartIndex(3);
      });

      act(() => {
        result.current.resetCompletionState();
      });

      expect(result.current.suggestions).toEqual([]);
      expect(result.current.showSuggestions).toBe(false);
      expect(result.current.isLoadingSuggestions).toBe(false);
      expect(result.current.isPerfectMatch).toBe(false);
      expect(result.current.activeSuggestionIndex).toBe(-1);
      expect(result.current.visibleStartIndex).toBe(0);
      expect(result.current.activeCategory).toBe('all');
    });

    // 【補足】resetCompletionState は skipNextClearRef をリセットしないこと。Enter で候補を確定した
    // 直後にリセットが走っても、「確定直後のクエリ変化で補完が再表示されない」修正が保たれるようにする。
    it('does NOT reset skipNextClearRef, preserving the fix for Enter-accept', () => {
      const { result, rerender } = renderHook(
        ({ query }: { query?: string | null }) => useCompletion({ query }),
        { initialProps: { query: undefined as string | null | undefined } },
      );

      act(() => {
        result.current.dismissCompletion();
      });
      expect(result.current.dismissed).toBe(true);

      // resetCompletionState sets dismissed back to false, but
      // skipNextClearRef must still be true.  The next query change
      // should consume the skip (not clear dismissed, which is already
      // false).  After consuming the skip, a subsequent dismiss+query
      // cycle should work correctly.
      //
      // 日本語
      // resetCompletionState は dismissed を false に戻すが、skipNextClearRef は true のままで
      // なければならない。次のクエリ変化はそのスキップを消費する（dismissed はすでに false なので
      // クリアはしない）。スキップを消費した後は、その後の「閉じる→クエリ変化」の流れが正しく動くべき。
      // 【注意: 実装との差異】このテストの本文では resetCompletionState() を実際には呼んでいない。
      // 上のコメントが説明する「reset 後も skipNextClearRef が残る」ことは直接は検証されておらず、
      // 実際に確認しているのは「dismiss を 2 回続けた後の最初のクエリ変化がスキップされる」ことだけ。

      // Prove skipNextClearRef was NOT consumed by the reset:
      // dismiss again, then query change should be skipped.
      // （skipNextClearRef がリセットで消費されていないことを示す: もう一度閉じ、その後のクエリ変化がスキップされるべき）
      act(() => {
        result.current.dismissCompletion();
      });
      expect(result.current.dismissed).toBe(true);

      rerender({ query: 'post-dismiss-query' });
      // First query change after dismiss is skipped
      // （閉じた後の最初のクエリ変化はスキップされる）
      expect(result.current.dismissed).toBe(true);
    });
  });

  // 【補足】クエリ変化を監視する useEffect の挙動。renderHook の rerender で props の query を
  // 変えることで「ユーザーが入力を続けた」状況を再現している。
  describe('query-change effect', () => {
    it('clears dismissed on normal query change (no prior dismiss)', () => {
      const { result, rerender } = renderHook(
        ({ query }: { query?: string | null }) => useCompletion({ query }),
        { initialProps: { query: undefined as string | null | undefined } },
      );

      // Simulate dismissed being set externally (e.g. via a previous cycle)
      // but without skipNextClearRef set — this tests the normal clear path.
      // Since we can't set dismissed directly without skipNextClearRef,
      // we use dismissCompletion then consume the skip.
      //
      // 日本語
      // dismissed が外部から（例: 前回のサイクルで）設定され、かつ skipNextClearRef は立っていない
      // 状況を再現する。これは通常のクリア経路の検証。skipNextClearRef を立てずに dismissed だけを
      // 直接設定する手段は無いので、dismissCompletion を呼んでからスキップを 1 回消費させる。
      act(() => {
        result.current.dismissCompletion();
      });
      rerender({ query: 'first-change' });
      // skip consumed, dismissed still true
      // （スキップを消費。dismissed はまだ true）
      expect(result.current.dismissed).toBe(true);

      rerender({ query: 'second-change' });
      // Now dismissed should be cleared
      // （ここで dismissed がクリアされるべき）
      expect(result.current.dismissed).toBe(false);
    });

    it('does not fire on initial render (query is undefined)', () => {
      const { result } = renderHook(() => useCompletion({ query: undefined }));

      expect(result.current.dismissed).toBe(false);
    });

    // 【補足】query が null（補完対象外）になる変化でもスキップが 1 回消費され、その次の変化で
    // dismissed がクリアされること。
    it('handles null query transition correctly', () => {
      const { result, rerender } = renderHook(
        ({ query }: { query?: string | null }) => useCompletion({ query }),
        { initialProps: { query: 'initial' as string | null | undefined } },
      );

      act(() => {
        result.current.dismissCompletion();
      });
      rerender({ query: null });
      expect(result.current.dismissed).toBe(true);

      rerender({ query: 'new-query' });
      expect(result.current.dismissed).toBe(false);
    });
  });

  describe('navigateUp / navigateDown', () => {
    it('navigateUp does nothing when no suggestions', () => {
      const { result } = renderHook(() => useCompletion());

      act(() => {
        result.current.navigateUp();
      });

      expect(result.current.activeSuggestionIndex).toBe(-1);
    });

    it('navigateDown does nothing when no suggestions', () => {
      const { result } = renderHook(() => useCompletion());

      act(() => {
        result.current.navigateDown();
      });

      expect(result.current.activeSuggestionIndex).toBe(-1);
    });

    it('navigates through suggestions with wrap-around', () => {
      const { result } = renderHook(() => useCompletion());

      act(() => {
        result.current.setSuggestions([
          { label: 'a', value: 'a' },
          { label: 'b', value: 'b' },
          { label: 'c', value: 'c' },
        ]);
        result.current.setActiveSuggestionIndex(0);
      });

      act(() => {
        result.current.navigateDown();
      });
      expect(result.current.activeSuggestionIndex).toBe(1);

      act(() => {
        result.current.navigateDown();
      });
      expect(result.current.activeSuggestionIndex).toBe(2);

      // Wrap-around
      // （末尾から先頭へ折り返す）
      act(() => {
        result.current.navigateDown();
      });
      expect(result.current.activeSuggestionIndex).toBe(0);
    });
  });

  // 【補足】カテゴリタブ機能のテスト。候補に category（file / session など）が付いていると、
  // 'all' に加えてカテゴリごとのタブが現れ、Tab キーなどで切り替えて候補を絞り込める。
  // 公開される suggestions は「現在のタブで絞り込んだ後」の一覧になる。
  describe('category tabs', () => {
    const mixed = [
      { label: 'a.ts', value: 'a.ts', category: 'file' as const },
      { label: 'b.ts', value: 'b.ts', category: 'file' as const },
      { label: 'S1', value: 'session:1', category: 'session' as const },
      { label: 'S2', value: 'session:2', category: 'session' as const },
    ];

    it('derives availableCategories from present categories', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
      });
      expect(result.current.availableCategories).toEqual([
        'all',
        'file',
        'session',
      ]);
      expect(result.current.activeCategory).toBe('all');
    });

    it('keeps a single "all" tab for a single-category set', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions([mixed[0]]);
      });
      expect(result.current.availableCategories).toEqual(['all']);
    });

    it('cycles the active category and resets the active index', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
        result.current.setActiveSuggestionIndex(1);
        result.current.setVisibleStartIndex(1);
      });
      act(() => result.current.switchCategory(1));
      expect(result.current.activeCategory).toBe('file');
      expect(result.current.activeSuggestionIndex).toBe(0);
      expect(result.current.visibleStartIndex).toBe(0);
    });

    it('selects an exact category and resets active and scroll indices', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
        result.current.setActiveSuggestionIndex(1);
        result.current.setVisibleStartIndex(1);
      });

      act(() => result.current.selectCategory('session'));

      expect(result.current.activeCategory).toBe('session');
      expect(result.current.activeSuggestionIndex).toBe(0);
      expect(result.current.visibleStartIndex).toBe(0);
      expect(result.current.suggestions).toEqual([mixed[2], mixed[3]]);
    });

    it('preserves indices when re-selecting the active category', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
        result.current.setActiveSuggestionIndex(1);
        result.current.setVisibleStartIndex(1);
      });

      act(() => result.current.selectCategory('all'));

      expect(result.current.activeCategory).toBe('all');
      expect(result.current.activeSuggestionIndex).toBe(1);
      expect(result.current.visibleStartIndex).toBe(1);
    });

    // 【補足】存在しないカテゴリを selectCategory しても無視され、タブも選択位置も変わらないこと。
    it('ignores a category that is not available', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions([mixed[0]]);
      });
      act(() => {
        result.current.setActiveSuggestionIndex(1);
        result.current.setVisibleStartIndex(1);
      });

      expect(result.current.availableCategories).toEqual(['all']);
      act(() => result.current.selectCategory('session'));

      expect(result.current.activeCategory).toBe('all');
      expect(result.current.activeSuggestionIndex).toBe(1);
      expect(result.current.visibleStartIndex).toBe(1);
    });

    it('cycles backwards with direction -1 and wraps from all to last', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
      });
      // availableCategories = ['all', 'file', 'session']
      // （利用可能なカテゴリ。direction -1 は逆方向への切り替え）
      act(() => result.current.switchCategory(-1)); // 'all' -> 'session' (wrap) （先頭から末尾へ折り返し）
      expect(result.current.activeCategory).toBe('session');
      expect(result.current.activeSuggestionIndex).toBe(0);
    });

    it('wraps around backwards through all categories', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
      });
      act(() => result.current.switchCategory(-1)); // 'all' -> 'session' （all から session へ）
      expect(result.current.activeCategory).toBe('session');
      act(() => result.current.switchCategory(-1)); // 'session' -> 'file' （session から file へ）
      expect(result.current.activeCategory).toBe('file');
      act(() => result.current.switchCategory(-1)); // 'file' -> 'all' （file から all へ）
      expect(result.current.activeCategory).toBe('all');
    });

    it('filters the exposed suggestions to the active category', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
      });
      act(() => result.current.switchCategory(1)); // → file （file タブへ）
      expect(result.current.suggestions).toEqual([mixed[0], mixed[1]]);
      act(() => result.current.switchCategory(1)); // → session （session タブへ）
      expect(result.current.suggestions).toEqual([mixed[2], mixed[3]]);
    });

    // 【補足】以下 2 件: 候補が入れ替わって現在のタブのカテゴリが消えたら 'all' に戻り、
    // 選択位置・表示開始位置も 0 にリセットされること（存在しないタブに留まると候補が空に見えるため）。
    // 【補足】`2 as 1` は switchCategory の引数型（1 | -1）に合わせるための型キャストで、
    // 実行時には 2 つ先（all → session）へ進む。
    it('falls back to "all" when the active tab disappears', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
      });
      act(() => result.current.switchCategory(2 as 1)); // → session （session タブへ）
      expect(result.current.activeCategory).toBe('session');
      act(() => {
        // new set no longer has a session category
        // （新しい候補には session カテゴリが無い）
        result.current.setSuggestions([mixed[0]]);
      });
      expect(result.current.activeCategory).toBe('all');
    });

    it('resets activeSuggestionIndex and visibleStartIndex when the active tab disappears', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
      });
      act(() => result.current.switchCategory(2 as 1)); // → session （session タブへ）
      act(() => {
        result.current.setActiveSuggestionIndex(3);
        result.current.setVisibleStartIndex(2);
      });
      expect(result.current.activeSuggestionIndex).toBe(3);
      expect(result.current.visibleStartIndex).toBe(2);

      act(() => {
        result.current.setSuggestions([mixed[0]]);
      });
      expect(result.current.activeCategory).toBe('all');
      expect(result.current.activeSuggestionIndex).toBe(0);
      expect(result.current.visibleStartIndex).toBe(0);
    });

    // 【補足】以下 2 件: 候補が減ったとき、選択位置・表示開始位置が範囲外のまま残らないよう
    // 有効な範囲に丸められる（clamp）こと。範囲外のままだと何も選択されていない表示になる。
    it('clamps activeSuggestionIndex when the suggestion list shrinks', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions([
          { label: 'a', value: 'a', category: 'file' as const },
          { label: 'b', value: 'b', category: 'file' as const },
          { label: 'c', value: 'c', category: 'file' as const },
        ]);
        result.current.setActiveSuggestionIndex(2);
      });
      expect(result.current.activeSuggestionIndex).toBe(2);

      act(() => {
        result.current.setSuggestions([
          { label: 'a', value: 'a', category: 'file' as const },
        ]);
      });
      expect(result.current.activeSuggestionIndex).toBe(0);
    });

    it('clamps visibleStartIndex when the suggestion list shrinks', () => {
      const { result } = renderHook(() => useCompletion());
      const many = Array.from({ length: 12 }, (_, i) => ({
        label: `f${i}`,
        value: `f${i}`,
        category: 'file' as const,
      }));
      act(() => {
        result.current.setSuggestions(many);
        result.current.setVisibleStartIndex(8);
        result.current.setActiveSuggestionIndex(10);
      });
      expect(result.current.visibleStartIndex).toBe(8);

      act(() => {
        result.current.setSuggestions(many.slice(0, 2));
      });
      expect(result.current.activeSuggestionIndex).toBe(1);
      expect(result.current.visibleStartIndex).toBe(0);
    });
  });
});
