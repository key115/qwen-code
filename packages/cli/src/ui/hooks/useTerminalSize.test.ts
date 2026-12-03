/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useTerminalSize } from './useTerminalSize.js';

// 【補足】このファイルの役割: useTerminalSize.ts のフック useTerminalSize() が端末の列数・行数を
// 返し、端末リサイズ（stdout の 'resize' イベント）に追随するかを検証する。
// このフックは Ink の UI 部品（AppContainer.tsx など多数）から呼ばれ、レイアウト幅の計算に使われる。
// 実装は「複数のコンポーネントが使っても resize リスナーは 1 つだけ共有する」設計なので、
// リスナー数が増えないこと（MaxListenersExceededWarning 対策）も確認している。

// The hook reads terminal dimensions from `process.stdout`, which is not a TTY
// under vitest (columns/rows are inherited from the prototype as undefined).
// Override them with own-properties for the duration of a test and restore the
// original descriptor afterward so an override never leaks into a later test
// file via the module-level snapshot.
//
// 日本語
// フックは `process.stdout` から端末サイズを読むが、vitest 実行中の stdout は TTY ではない
// （columns/rows はプロトタイプから継承された undefined になる）。
// そこでテスト中だけ自前プロパティ（own-property）で上書きし、終了後に元のプロパティ記述子
// （property descriptor）を戻す。こうしないと上書きがモジュール単位のスナップショット経由で
// 後続のテストファイルへ漏れてしまう。
let originalColumns: PropertyDescriptor | undefined;
let originalRows: PropertyDescriptor | undefined;

// 【補足】Object.defineProperty で stdout.columns / rows を任意の値に差し替えるヘルパー。
// configurable: true にしておくことで後から削除・再定義できる。
function setStdoutProp(name: 'columns' | 'rows', value: number | undefined) {
  Object.defineProperty(process.stdout, name, { value, configurable: true });
}

// 【補足】退避した記述子があれば戻し、元々自前プロパティが無かった場合は削除して
// プロトタイプの値（undefined）が見える状態に戻す。
function restoreStdoutProp(
  name: 'columns' | 'rows',
  original: PropertyDescriptor | undefined,
) {
  if (original) {
    Object.defineProperty(process.stdout, name, original);
  } else {
    delete (process.stdout as unknown as Record<string, unknown>)[name];
  }
}

describe('useTerminalSize', () => {
  beforeEach(() => {
    originalColumns = Object.getOwnPropertyDescriptor(
      process.stdout,
      'columns',
    );
    originalRows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  });

  afterEach(() => {
    restoreStdoutProp('columns', originalColumns);
    restoreStdoutProp('rows', originalRows);
  });

  // 【補足】マウント直後に stdout の現在サイズをそのまま返すこと。
  it('returns the current terminal size on mount', () => {
    setStdoutProp('columns', 123);
    setStdoutProp('rows', 45);

    const { result } = renderHook(() => useTerminalSize());

    expect(result.current).toEqual({ columns: 123, rows: 45 });
  });

  // 【補足】TTY でないとき（columns/rows が undefined）の既定値 80x24 にフォールバックすること。
  it('falls back to 80x24 when the terminal size is unavailable', () => {
    setStdoutProp('columns', undefined);
    setStdoutProp('rows', undefined);

    const { result } = renderHook(() => useTerminalSize());

    expect(result.current).toEqual({ columns: 80, rows: 24 });
  });

  // 【補足】15 個のフックをマウントしても resize リスナーは 1 つだけ追加され、
  // Node.js の警告（同一イベントに 10 個超のリスナーで出る MaxListenersExceededWarning）が
  // 出ないこと、全アンマウント後にリスナーが外れることを確認する。
  it('attaches exactly one resize listener no matter how many hooks mount', () => {
    const baseline = process.stdout.listenerCount('resize');
    const emitWarning = vi.spyOn(process, 'emitWarning');

    const hooks = Array.from({ length: 15 }, () =>
      renderHook(() => useTerminalSize()),
    );

    // A single shared listener backs all 15 consumers, so the count never
    // grows past one and Node's MaxListenersExceededWarning cannot fire.
    //
    // 日本語
    // 15 個の利用者すべてを 1 つの共有リスナーが支えるので、リスナー数は 1 より増えず、
    // Node の MaxListenersExceededWarning も発生し得ない。
    expect(process.stdout.listenerCount('resize')).toBe(baseline + 1);
    expect(
      emitWarning.mock.calls.some(
        ([warning]) =>
          warning instanceof Error &&
          warning.name === 'MaxListenersExceededWarning',
      ),
    ).toBe(false);

    hooks.forEach(({ unmount }) => unmount());

    // The last unmount drains the subscriber set and detaches the listener.
    // 最後のアンマウントで購読者集合が空になり、リスナーが取り外される。
    expect(process.stdout.listenerCount('resize')).toBe(baseline);

    emitWarning.mockRestore();
  });

  // 【補足】resize イベントが発生すると、マウント中のすべてのフックに新しいサイズが伝わること。
  // act() は React の状態更新を反映させてから検証するためのラッパー。
  it('propagates a resize to every mounted consumer', () => {
    setStdoutProp('columns', 100);
    setStdoutProp('rows', 40);

    const first = renderHook(() => useTerminalSize());
    const second = renderHook(() => useTerminalSize());

    expect(first.result.current).toEqual({ columns: 100, rows: 40 });
    expect(second.result.current).toEqual({ columns: 100, rows: 40 });

    setStdoutProp('columns', 200);
    setStdoutProp('rows', 60);
    act(() => {
      process.stdout.emit('resize');
    });

    expect(first.result.current).toEqual({ columns: 200, rows: 60 });
    expect(second.result.current).toEqual({ columns: 200, rows: 60 });
  });

  // 【補足】複数の利用者のうち 1 つがアンマウントされても、残りがいる間は共有リスナーが
  // 残って動き続けること（参照カウント的な管理が正しいこと）を確認する。
  it('keeps the shared listener working after one of several consumers unmounts', () => {
    setStdoutProp('columns', 100);
    setStdoutProp('rows', 40);

    const baseline = process.stdout.listenerCount('resize');
    const first = renderHook(() => useTerminalSize());
    const second = renderHook(() => useTerminalSize());

    first.unmount();

    // One consumer remains, so the shared listener stays attached.
    // 利用者が 1 つ残っているので、共有リスナーは付いたままになる。
    expect(process.stdout.listenerCount('resize')).toBe(baseline + 1);

    setStdoutProp('columns', 175);
    setStdoutProp('rows', 55);
    act(() => {
      process.stdout.emit('resize');
    });

    expect(second.result.current).toEqual({ columns: 175, rows: 55 });

    second.unmount();
    expect(process.stdout.listenerCount('resize')).toBe(baseline);
  });
});
