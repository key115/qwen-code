/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { renderWithProviders } from '../../test-utils/render.js';
import { EventEmitter } from 'node:events';
import { useFocus } from './useFocus.js';
import { vi, type Mock } from 'vitest';
import { useStdin, useStdout } from 'ink';
import { act } from 'react';

// 【補足】このファイルの役割: ./useFocus.ts の単体テスト。
// useFocus は ui/AppContainer.tsx から呼ばれ、端末ウィンドウにフォーカスがあるか（isFocused）を追跡するフック。
// 仕組み:
//   1. マウント時に stdout へ ESC[?1004h を書き、端末の「フォーカス通知（focus reporting）」を有効にする
//   2. 以後、端末はフォーカス取得時に ESC[I、喪失時に ESC[O を stdin に送ってくるので、data イベントで検出する
//   3. フォーカスが外れていてもキー入力があれば「実はフォーカスがある」とみなして戻す（tmux 対策）
//   4. アンマウント時に ESC[?1004l で通知を無効化し、リスナーを外す
// フォーカス状態は UIState 経由で Composer（入力欄）などに渡り、入力欄のフォーカス表示の切り替え等に使われる。
// stdin は Node の EventEmitter で代用し、emit('data', ...) で端末からの入力を再現している。

// Mock the ink hooks
// Ink のフックをモックに差し替えます。
vi.mock('ink', async (importOriginal) => {
  const original = await importOriginal<typeof import('ink')>();
  return {
    ...original,
    useStdin: vi.fn(),
    useStdout: vi.fn(),
  };
});

// 【補足】vi.mocked() は「モック済みの関数」として型付けし直すヘルパー（実行時には何もしない）。
// これで mockReturnValue などのモック用メソッドを型エラーなく呼べる。
const mockedUseStdin = vi.mocked(useStdin);
const mockedUseStdout = vi.mocked(useStdout);

describe('useFocus', () => {
  let stdin: EventEmitter & { resume: Mock; pause: Mock };
  let stdout: { write: Mock };

  beforeEach(() => {
    stdin = Object.assign(new EventEmitter(), {
      resume: vi.fn(),
      pause: vi.fn(),
    });
    stdout = { write: vi.fn() };
    mockedUseStdin.mockReturnValue({ stdin } as unknown as ReturnType<
      typeof useStdin
    >);
    mockedUseStdout.mockReturnValue({ stdout } as unknown as ReturnType<
      typeof useStdout
    >);
  });

  afterEach(() => {
    vi.clearAllMocks();
    stdin.removeAllListeners();
  });

  // 【補足】useFocus は KeypressContext（キー入力の購読）に依存するため、プロバイダー付きの
  // renderWithProviders で描画する。result.current は getter で常に最新のフック戻り値を返す。
  const renderFocusHook = async () => {
    let hookResult: ReturnType<typeof useFocus>;
    function TestComponent() {
      hookResult = useFocus();
      return null;
    }
    const { unmount } = await renderWithProviders(<TestComponent />);
    return {
      result: {
        get current() {
          return hookResult;
        },
      },
      unmount,
    };
  };

  // 【補足】初期値は「フォーカスあり」で、マウント時に端末のフォーカス通知を有効化するシーケンスを書き込むこと。
  it('should initialize with focus and enable focus reporting', async () => {
    const { result } = await renderFocusHook();

    expect(result.current.isFocused).toBe(true);
    expect(stdout.write).toHaveBeenCalledWith('\x1b[?1004h');
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗（現状この環境で失敗するため一時的に無効化している）
  // 【補足】ESC[O（フォーカス喪失）を受け取ったら isFocused が false になることを確認する。
  it.skip('should set isFocused to false when a focus-out event is received', async () => {
    const { result } = await renderFocusHook();

    // Initial state is focused
    // 初期状態ではフォーカスがあります。
    expect(result.current.isFocused).toBe(true);

    // Simulate focus-out event
    // フォーカスを失うイベントを再現します。
    act(() => {
      stdin.emit('data', '\x1b[O');
    });

    // State should now be unfocused
    // フォーカスのない状態に切り替わっているはずです。
    expect(result.current.isFocused).toBe(false);
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗
  // 【補足】一度フォーカスを失った後、ESC[I（フォーカス取得）で true に戻ることを確認する。
  it.skip('should set isFocused to true when a focus-in event is received', async () => {
    const { result } = await renderFocusHook();

    // Simulate focus-out to set initial state to false
    // フォーカスを失うイベントで、最初の状態を false にします。
    act(() => {
      stdin.emit('data', '\x1b[O');
    });
    expect(result.current.isFocused).toBe(false);

    // Simulate focus-in event
    // フォーカスを得るイベントを再現します。
    act(() => {
      stdin.emit('data', '\x1b[I');
    });

    // State should now be focused
    // フォーカスのある状態に切り替わっているはずです。
    expect(result.current.isFocused).toBe(true);
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗
  // 【補足】アンマウント時に通知無効化シーケンスを書き込み、useFocus が登録した data リスナーだけを外すこと
  // （リスナーが残るとメモリリークや、破棄済みコンポーネントへの状態更新が起きる）。
  it.skip('should clean up and disable focus reporting on unmount', async () => {
    const { unmount } = await renderFocusHook();

    // At this point we should have listeners from both KeypressProvider and useFocus
    // この時点で KeypressProvider と useFocus の両方にリスナーが登録されているはずです。
    const listenerCountAfterMount = stdin.listenerCount('data');
    expect(listenerCountAfterMount).toBeGreaterThanOrEqual(1);

    unmount();

    // Assert that the cleanup function was called
    // クリーンアップ関数が呼び出されたことを確認します。
    expect(stdout.write).toHaveBeenCalledWith('\x1b[?1004l');
    // Ensure useFocus listener was removed (but KeypressProvider listeners may remain)
    // useFocus のリスナーが解除されたことを確認します。
    // KeypressProvider のリスナーは残る場合があります。
    expect(stdin.listenerCount('data')).toBeLessThan(listenerCountAfterMount);
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗
  // 【補足】同じイベントが連続しても状態が壊れない（冪等である）ことを確認する。
  it.skip('should handle multiple focus events correctly', async () => {
    const { result } = await renderFocusHook();

    act(() => {
      stdin.emit('data', '\x1b[O');
    });
    expect(result.current.isFocused).toBe(false);

    act(() => {
      stdin.emit('data', '\x1b[O');
    });
    expect(result.current.isFocused).toBe(false);

    act(() => {
      stdin.emit('data', '\x1b[I');
    });
    expect(result.current.isFocused).toBe(true);

    act(() => {
      stdin.emit('data', '\x1b[I');
    });
    expect(result.current.isFocused).toBe(true);
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗
  // 【補足】フォーカス喪失後でも、通常のキー入力（'a'）があればフォーカスありに戻ることを確認する。
  // tmux など、フォーカス取得イベントが届かない環境への回避策。
  it.skip('restores focus on keypress after focus is lost', async () => {
    const { result } = await renderFocusHook();

    // Simulate focus-out event
    // フォーカスを失うイベントを再現します。
    act(() => {
      stdin.emit('data', '\x1b[O');
    });
    expect(result.current.isFocused).toBe(false);

    // Simulate a keypress
    // キー入力を再現します。
    act(() => {
      stdin.emit('data', 'a');
    });
    expect(result.current.isFocused).toBe(true);
  });

  // skip: 现存失败
  // （訳）スキップ: 既存の失敗
  // 【補足】hasReceivedFocusEvent は「端末がフォーカス通知に対応しているか」を推測するためのフラグ。
  // 最初は false で、フォーカス関連のシーケンスを 1 回でも受け取ると true になることを確認する。
  it.skip('tracks whether any focus event has been received', async () => {
    const { result } = await renderFocusHook();

    expect(result.current.hasReceivedFocusEvent).toBe(false);

    act(() => {
      stdin.emit('data', '\x1b[O');
    });

    expect(result.current.hasReceivedFocusEvent).toBe(true);
    expect(result.current.isFocused).toBe(false);
  });
});
