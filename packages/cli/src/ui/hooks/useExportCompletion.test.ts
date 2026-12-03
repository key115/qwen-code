/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CommandKind, type SlashCommand } from '../commands/types.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import type { Key } from './useKeypress.js';
import {
  CompletionMode,
  type UseCommandCompletionReturn,
} from './useCommandCompletion.js';
import {
  getExportFormatFromInput,
  getNextExportCompletionIndex,
  useExportCompletion,
} from './useExportCompletion.js';

// 【補足】このファイルの役割: `/export <形式>` 専用の補完フック useExportCompletion
// （./useExportCompletion.ts、呼び出し元は components/InputPrompt.tsx）と、その補助関数
// getExportFormatFromInput / getNextExportCompletionIndex の単体テスト。
// 【補足】用語: 「サイクル（cycling）」とは、入力が "/export md" のときに ↑↓ キーで
// md → json → jsonl → html … と形式を順送りに切り替える動作のこと（Phase 2）。
// Phase 1 は "/export" だけ入力して補完候補から形式を選ぶ段階。

// 【補足】テスト用の形式一覧。`as const` で readonly なリテラル型のタプルになる
// （Java の enum ほど厳密ではないが、値が書き換えられないことを型で保証する）。
const EXPORT_FORMATS = ['html', 'md', 'json', 'jsonl'] as const;

const exportSlashCommands: readonly SlashCommand[] = [
  {
    name: 'export',
    kind: CommandKind.BUILT_IN,
    description: 'Export conversation',
    subCommands: EXPORT_FORMATS.map((name) => ({
      name,
      kind: CommandKind.BUILT_IN,
      description: `Export ${name}`,
    })),
  },
];

// 【補足】本物の TextBuffer（入力欄の編集バッファ）の代わりに、text/lines/cursor と
// setText だけを持つ簡易スタブを作る。setText は vi.fn() なので呼び出しを検証でき、
// クロージャ変数 text を書き換えるため getter から最新値が読める。
function createTextBuffer(initialText: string): TextBuffer {
  let text = initialText;
  const buffer = {
    get text() {
      return text;
    },
    get lines() {
      return [text];
    },
    get cursor() {
      return [0, text.length] as [number, number];
    },
    setText: vi.fn((nextText: string) => {
      text = nextText;
    }),
  };

  return buffer as unknown as TextBuffer;
}

// 【補足】修飾キーなしの単純なキー入力イベントを作るヘルパー。
function createKey(name: string): Key {
  return {
    name,
    ctrl: false,
    meta: false,
    shift: false,
    paste: false,
    sequence: '',
  };
}

// 【補足】汎用補完フック useCommandCompletion の戻り値を模したスタブを作る。
// 既定値を並べたうえで、`...overrides`（スプレッド構文）でテストごとに一部だけ上書きする。
// Partial<T> は「T の全プロパティを省略可能にした型」。
function createCompletion(
  overrides: Partial<UseCommandCompletionReturn> = {},
): UseCommandCompletionReturn {
  return {
    suggestions: EXPORT_FORMATS.map((format) => ({
      label: format,
      value: format,
    })),
    activeSuggestionIndex: 0,
    visibleStartIndex: 0,
    showSuggestions: false,
    isLoadingSuggestions: false,
    isPerfectMatch: false,
    setActiveSuggestionIndex: vi.fn(),
    setShowSuggestions: vi.fn(),
    resetCompletionState: vi.fn(),
    dismissCompletion: vi.fn(),
    navigateUp: vi.fn(),
    navigateDown: vi.fn(),
    handleAutocomplete: vi.fn(),
    completionMode: CompletionMode.IDLE,
    midInputGhostText: null,
    activeCategory: 'all',
    availableCategories: ['all'],
    selectCategory: vi.fn(),
    switchCategory: vi.fn(),
    ...overrides,
  };
}

// 【補足】入力文字列から形式名を取り出す関数のテスト。"/export <有効な形式>" ちょうどの
// 場合だけ形式名を返し、引数なし・未知の形式・余分な語・別コマンドは null になることを確認する。
// it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。%j は JSON 表記で埋め込む。
describe('getExportFormatFromInput', () => {
  it.each([
    ['', null],
    ['/export', null],
    ['/export ', null],
    ['/export yaml', null],
    ['/export md extra', null],
    ['/help md', null],
    ['/export md', 'md'],
    ['  /export jsonl  ', 'jsonl'],
  ])('parses %j as %j', (input, expected) => {
    expect(getExportFormatFromInput(input, EXPORT_FORMATS)).toBe(expected);
  });

  it('returns null when there are no valid formats', () => {
    expect(getExportFormatFromInput('/export md', [])).toBeNull();
  });
});

// 【補足】↑↓ で次に選ぶ形式のインデックスを計算する関数のテスト。
// 末尾→先頭・先頭→末尾の折り返し（ラップ）や、範囲外インデックスからの復帰を確認する。
describe('getNextExportCompletionIndex', () => {
  it('returns the current index for an empty format list', () => {
    expect(getNextExportCompletionIndex([], 3, 'down')).toBe(3);
  });

  it('wraps downward at the end of the list', () => {
    expect(getNextExportCompletionIndex(EXPORT_FORMATS, 3, 'down')).toBe(0);
  });

  it('wraps upward at the start of the list', () => {
    expect(getNextExportCompletionIndex(EXPORT_FORMATS, 0, 'up')).toBe(3);
  });

  it('moves from out-of-range indexes back into the cycle', () => {
    expect(getNextExportCompletionIndex(EXPORT_FORMATS, -1, 'down')).toBe(0);
    expect(getNextExportCompletionIndex(EXPORT_FORMATS, 99, 'down')).toBe(0);
    expect(getNextExportCompletionIndex(EXPORT_FORMATS, -1, 'up')).toBe(3);
  });

  it('keeps a single-item list on the only index', () => {
    expect(getNextExportCompletionIndex(['html'], 0, 'down')).toBe(0);
    expect(getNextExportCompletionIndex(['html'], 0, 'up')).toBe(0);
  });
});

describe('useExportCompletion', () => {
  it('returns null display props outside export cycling', () => {
    const buffer = createTextBuffer('/export');
    const { result } = renderHook(() =>
      useExportCompletion(buffer, exportSlashCommands),
    );

    expect(result.current.shouldShowSuggestions).toBe(false);
    expect(result.current.suggestionDisplayProps).toBeNull();
  });

  // 【補足】バッファに "/export md" があるだけではサイクルを開始しない（キーを消費しない）こと。
  // 履歴呼び出しなどで偶然その文字列になった場合に、↑↓ キーを奪ってしまわないため。
  it('does not seed cycling state from buffer text alone', () => {
    const buffer = createTextBuffer('/export md');
    const completion = createCompletion();
    const { result } = renderHook(() =>
      useExportCompletion(buffer, exportSlashCommands),
    );

    let consumed = true;
    act(() => {
      consumed = result.current.handleExportInput(
        createKey('down'),
        completion,
      );
    });

    expect(consumed).toBe(false);
    expect(buffer.setText).not.toHaveBeenCalled();
  });

  // 【補足】markNextTextChangeAsUserInput() で「次のテキスト変更はユーザー入力」と印を付けて
  // から "/export md" にすると、サイクルが有効になる。↓ で "/export json" に書き換わり、
  // その際 onBufferReplace コールバックが 1 回呼ばれることを確認する。
  it('reports the buffer replacement a format cycle performs', () => {
    const buffer = createTextBuffer('');
    const completion = createCompletion();
    const onBufferReplace = vi.fn();
    const { result, rerender } = renderHook(
      ({ textBuffer }) =>
        useExportCompletion(textBuffer, exportSlashCommands, onBufferReplace),
      { initialProps: { textBuffer: buffer } },
    );

    act(() => {
      result.current.markNextTextChangeAsUserInput();
      buffer.setText('/export md');
    });
    rerender({ textBuffer: buffer });
    vi.mocked(buffer.setText).mockClear();

    let consumed = false;
    act(() => {
      consumed = result.current.handleExportInput(
        createKey('down'),
        completion,
      );
    });

    expect(consumed).toBe(true);
    expect(buffer.setText).toHaveBeenLastCalledWith('/export json');
    // The caller supersedes an in-flight clipboard read on this signal.
    // （呼び出し側はこの通知を受けて、実行中のクリップボード読み取りを無効化（上書き）する）
    expect(onBufferReplace).toHaveBeenCalledTimes(1);
  });

  it('seeds cycling state after a marked user text edit', () => {
    const buffer = createTextBuffer('');
    const completion = createCompletion();
    const { result, rerender } = renderHook(
      ({ textBuffer }) => useExportCompletion(textBuffer, exportSlashCommands),
      { initialProps: { textBuffer: buffer } },
    );

    act(() => {
      result.current.markNextTextChangeAsUserInput();
      buffer.setText('/export md');
    });
    rerender({ textBuffer: buffer });
    vi.mocked(buffer.setText).mockClear();

    let consumed = false;
    act(() => {
      consumed = result.current.handleExportInput(
        createKey('down'),
        completion,
      );
    });

    expect(consumed).toBe(true);
    expect(buffer.setText).toHaveBeenLastCalledWith('/export json');
  });

  // 【補足】reset() で ref（再描画をまたいで保持する可変値）とサイクル状態が初期化され、
  // 以降の ↓ キーが消費されないことを確認する。
  it('clears refs and cycling state on reset', () => {
    const buffer = createTextBuffer('/export md');
    const completion = createCompletion();
    const { result } = renderHook(() =>
      useExportCompletion(buffer, exportSlashCommands),
    );

    act(() => {
      result.current.navigatedRef.current = true;
      result.current.navigatedTextRef.current = '/memory';
      result.current.reset();
    });

    expect(result.current.navigatedRef.current).toBe(false);
    expect(result.current.navigatedTextRef.current).toBe('');

    let consumed = true;
    act(() => {
      consumed = result.current.handleExportInput(
        createKey('down'),
        completion,
      );
    });

    expect(consumed).toBe(false);
    expect(buffer.setText).not.toHaveBeenCalled();
  });

  // 【補足】Phase 1（"/export" の状態で補完候補が完全一致表示中）で ↓ を押した後、
  // export 専用の候補表示（形式一覧、選択位置 1）が出ることを確認する。
  it('shows export suggestions after phase-1 cycling updates the buffer', () => {
    const buffer = createTextBuffer('/export');
    const completion = createCompletion({
      showSuggestions: true,
      isPerfectMatch: true,
    });
    const { result, rerender } = renderHook(
      ({ textBuffer }) => useExportCompletion(textBuffer, exportSlashCommands),
      { initialProps: { textBuffer: buffer } },
    );

    act(() => {
      result.current.handleExportInput(createKey('down'), completion);
    });
    rerender({ textBuffer: buffer });

    expect(result.current.shouldShowSuggestions).toBe(true);
    expect(result.current.suggestionDisplayProps).toMatchObject({
      activeIndex: 1,
      isLoading: false,
      scrollOffset: 0,
    });
    expect(
      result.current.suggestionDisplayProps?.suggestions.map((s) => s.value),
    ).toEqual(['html', 'md', 'json', 'jsonl']);
  });

  // 【補足】依存値が変わらなければ戻り値オブジェクトが同一参照（useMemo）であること。
  // 参照が変わると、これを受け取るコンポーネントが不要に再描画される。
  it('keeps the returned object stable when dependencies do not change', () => {
    const buffer = createTextBuffer('');
    const { result, rerender } = renderHook(
      ({ textBuffer }) => useExportCompletion(textBuffer, exportSlashCommands),
      { initialProps: { textBuffer: buffer } },
    );
    const firstResult = result.current;

    rerender({ textBuffer: buffer });

    expect(result.current).toBe(firstResult);
  });
});
