/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { renderHook, act } from '@testing-library/react';
import { EventEmitter } from 'node:events';
import { useFocus } from './useFocus.js';
import { vi } from 'vitest';
import { useStdin, useStdout } from 'ink';
import { KeypressProvider } from '../contexts/KeypressContext.js';
import React from 'react';

// 【補足】このファイルの役割: useFocus.ts（端末ウィンドウにフォーカスがあるかを追跡するフック）のテスト。
// useFocus はマウント時に端末へ ESC[?1004h を書き込んで「フォーカス通知モード」を有効にし、
// 端末から届く ESC[I（フォーカス取得）/ ESC[O（フォーカス喪失）を stdin で受け取って状態を切り替える。
// アンマウント時には ESC[?1004l で通知を無効化する。フォーカス状態は UI 側で通知音や表示の制御に使われる。
// テストでは Ink の useStdin/useStdout をモックし、EventEmitter を stdin 代わりにして
// 'data' イベントで端末からのバイト列を疑似的に流し込む。

// Mock the ink hooks
// Ink のフック（useStdin、useStdout）をモックする。
vi.mock('ink', async (importOriginal) => {
  const original = await importOriginal<typeof import('ink')>();
  return {
    ...original,
    useStdin: vi.fn(),
    useStdout: vi.fn(),
  };
});

// 【補足】vi.mocked() は型だけをモック型に変換するヘルパー（実行時は同じ関数）。mockReturnValue などを型安全に呼べる。
const mockedUseStdin = vi.mocked(useStdin);
const mockedUseStdout = vi.mocked(useStdout);

// 【補足】useFocus は内部で useKeypress を使うため、KeypressProvider（キー入力の配信元）で包んで描画する必要がある。
const wrapper = ({ children }: { children: React.ReactNode }) =>
  React.createElement(KeypressProvider, null, children);

describe('useFocus', () => {
  let stdin: EventEmitter;
  let stdout: { write: vi.Func };

  beforeEach(() => {
    stdin = new EventEmitter();
    stdin.resume = vi.fn();
    stdin.pause = vi.fn();
    stdout = { write: vi.fn() };
    mockedUseStdin.mockReturnValue({
      stdin,
      setRawMode: vi.fn(),
      isRawModeSupported: true,
    } as unknown as ReturnType<typeof useStdin>);
    mockedUseStdout.mockReturnValue({ stdout } as unknown as ReturnType<
      typeof useStdout
    >);
  });

  afterEach(() => {
    vi.clearAllMocks();
    stdin.removeAllListeners();
  });

  it('should initialize with focus and enable focus reporting', () => {
    const { result } = renderHook(() => useFocus(), { wrapper });

    expect(result.current).toBe(true);
    expect(stdout.write).toHaveBeenCalledWith('\x1b[?1004h');
  });

  it('should set isFocused to false when a focus-out event is received', () => {
    const { result } = renderHook(() => useFocus(), { wrapper });

    // Initial state is focused
    // 初期状態はフォーカスあり。
    expect(result.current).toBe(true);

    // Simulate focus-out event
    // フォーカス喪失イベント（ESC[O）を疑似的に送る。
    act(() => {
      stdin.emit('data', Buffer.from('\x1b[O'));
    });

    // State should now be unfocused
    //
    // 日本語
    // フォーカスのない状態に切り替わっているはずです。
    expect(result.current).toBe(false);
  });

  it('should set isFocused to true when a focus-in event is received', () => {
    const { result } = renderHook(() => useFocus(), { wrapper });

    // Simulate focus-out to set initial state to false
    //
    // 日本語
    // フォーカスを失うイベントで、最初の状態を false にします。
    act(() => {
      stdin.emit('data', Buffer.from('\x1b[O'));
    });
    expect(result.current).toBe(false);

    // Simulate focus-in event
    // フォーカス取得イベント（ESC[I）を疑似的に送る。
    act(() => {
      stdin.emit('data', Buffer.from('\x1b[I'));
    });

    // State should now be focused
    //
    // 日本語
    // フォーカスのある状態に切り替わっているはずです。
    expect(result.current).toBe(true);
  });

  it('should clean up and disable focus reporting on unmount', () => {
    const { unmount } = renderHook(() => useFocus(), { wrapper });

    // At this point we should have listeners from both KeypressProvider and useFocus
    //
    // 日本語
    // この時点で KeypressProvider と useFocus の両方にリスナーが登録されているはずです。
    const listenerCountAfterMount = stdin.listenerCount('data');
    expect(listenerCountAfterMount).toBeGreaterThanOrEqual(1);

    unmount();

    // Assert that the cleanup function was called
    //
    // 日本語
    // クリーンアップ関数が呼び出されたことを確認します。
    expect(stdout.write).toHaveBeenCalledWith('\x1b[?1004l');
    // Ensure useFocus listener was removed (but KeypressProvider listeners may remain)
    //
    // 日本語
    // useFocus のリスナーが解除されたことを確認します。KeypressProvider のリスナーは残る場合があります。
    expect(stdin.listenerCount('data')).toBeLessThan(listenerCountAfterMount);
  });

  // 【補足】同じイベントが連続しても状態が反転（トグル）せず、イベントの種類どおりの値になることを確認する。
  it('should handle multiple focus events correctly', () => {
    const { result } = renderHook(() => useFocus(), { wrapper });

    act(() => {
      stdin.emit('data', Buffer.from('\x1b[O'));
    });
    expect(result.current).toBe(false);

    act(() => {
      stdin.emit('data', Buffer.from('\x1b[O'));
    });
    expect(result.current).toBe(false);

    act(() => {
      stdin.emit('data', Buffer.from('\x1b[I'));
    });
    expect(result.current).toBe(true);

    act(() => {
      stdin.emit('data', Buffer.from('\x1b[I'));
    });
    expect(result.current).toBe(true);
  });

  it('restores focus on keypress after focus is lost', () => {
    const { result } = renderHook(() => useFocus(), { wrapper });

    // Simulate focus-out event
    // フォーカス喪失イベント（ESC[O）を疑似的に送る。
    act(() => {
      stdin.emit('data', Buffer.from('\x1b[O'));
    });
    expect(result.current).toBe(false);

    // Simulate a keypress
    // キー入力を疑似的に送る。
    // 【補足】端末によってはフォーカス取得の通知（ESC[I）が届かないことがあるため、
    // キー入力があれば「ユーザーは端末を見ている」とみなしてフォーカスありに戻す仕様を検証する。
    act(() => {
      stdin.emit('data', Buffer.from('a'));
    });
    expect(result.current).toBe(true);
  });
});
