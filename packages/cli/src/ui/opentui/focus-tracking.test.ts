// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The OpenTUI leg's terminal-focus flag (ink useFocus parity): it owns the
 * `?1004` mode switch the renderer never writes, follows the renderer's
 * focus/blur events, and re-asserts focus on a keypress the way ink's tmux
 * workaround does. Without the mode switch a terminal sends no focus events
 * at all, so the away recap could never fire.
 *
 * 日本語
 * OpenTUI 側の「端末がフォーカスされているか」フラグ（Ink 版 useFocus と同等）のテスト。このフックは
 * レンダラーが書き込まない `?1004` モード（フォーカス通知の有効化）の切り替えを自分で受け持ち、
 * レンダラーの focus/blur イベントに追従し、Ink 版の tmux 向け回避策と同じくキー入力でフォーカスありに戻す。
 * モードを有効にしないと端末はフォーカスイベントを一切送らないので、離席中の要約（away recap）が発火しなくなる。
 */

// 【補足】このファイルの役割: focus-tracking.ts の useTerminalFocus フックを検証する。
// `\x1b[?1004h` は端末にフォーカスの出入りを通知させるエスケープシーケンス（`l` で無効化）。
// 戻り値は start-opentui-ui.tsx で useAwaySummary() に渡され、離席中の要約（away recap）を出すかの判定に使われる。
// レンダラー（useRenderer）と stdout.write をモックし、書き込まれたシーケンスとイベント購読・解除を確認する。
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  // vi.hoisted runs before the module's imports, so the stub cannot be a node
  // EventEmitter; a plain registry is also what lets the tests assert the
  // unmount removed its listeners.
  // 日本語
  // vi.hoisted はモジュールの import より前に実行されるため、スタブに Node の EventEmitter は使えない。
  // 単純なリスナー登録表にしておくと、アンマウント時にリスナーが外されたこともテストで確認できる。
  const listeners: Record<string, Array<() => void>> = {};
  return {
    listeners,
    renderer: {
      on(event: string, fn: () => void): void {
        (listeners[event] ??= []).push(fn);
      },
      off(event: string, fn: () => void): void {
        listeners[event] = (listeners[event] ?? []).filter(
          (listener) => listener !== fn,
        );
      },
      emit(event: string): void {
        for (const fn of [...(listeners[event] ?? [])]) fn();
      },
    },
    keyHandler: null as null | (() => void),
    written: [] as string[],
  };
});

vi.mock('@opentui/react', () => ({
  useRenderer: () => mocks.renderer,
  useKeyboard: (handler: () => void) => {
    mocks.keyHandler = handler;
  },
}));
vi.mock('@opentui/core', () => ({
  CliRenderEvents: { FOCUS: 'focus', BLUR: 'blur' },
}));

import { useTerminalFocus } from './focus-tracking.js';

// 【補足】process.stdout.write を横取りし、端末に書かれたエスケープシーケンスを記録する（実際の端末には出力しない）。
const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
  mocks.written.push(String(chunk));
  return true;
});

function renderFocus() {
  return renderHook(() => useTerminalFocus());
}

beforeEach(() => {
  for (const event of Object.keys(mocks.listeners))
    delete mocks.listeners[event];
  mocks.keyHandler = null;
  mocks.written.length = 0;
});

afterEach(() => {
  write.mockClear();
});

describe('useTerminalFocus', () => {
  // 【補足】マウント時に ?1004h（有効化）、アンマウント時に ?1004l（無効化）を書き込むこと。後始末を忘れると端末にモードが残る。
  it('switches focus reporting on for the mount and off for the unmount', () => {
    const { unmount } = renderFocus();
    expect(mocks.written).toEqual(['\x1b[?1004h']);
    unmount();
    expect(mocks.written).toEqual(['\x1b[?1004h', '\x1b[?1004l']);
  });

  it('starts focused and follows the renderer focus/blur events', () => {
    const { result } = renderFocus();
    expect(result.current).toBe(true);
    act(() => mocks.renderer.emit('blur'));
    expect(result.current).toBe(false);
    act(() => mocks.renderer.emit('focus'));
    expect(result.current).toBe(true);
  });

  // 【補足】tmux ではフォーカス復帰イベントが届かないことがあるため、キー入力があれば「フォーカスあり」とみなす。
  it('re-asserts focus on a keypress, as ink does for tmux', () => {
    const { result } = renderFocus();
    act(() => mocks.renderer.emit('blur'));
    expect(result.current).toBe(false);
    act(() => mocks.keyHandler?.());
    expect(result.current).toBe(true);
  });

  it('detaches from the renderer once unmounted', () => {
    const { unmount } = renderFocus();
    expect(mocks.listeners['blur']).toHaveLength(1);
    unmount();
    expect(mocks.listeners['blur']).toHaveLength(0);
    expect(mocks.listeners['focus']).toHaveLength(0);
  });

  // 【補足】stdout が既に破棄されていて write が例外を投げても、フックが壊れずにフォーカス追跡を続けること。
  it('survives a stdout that throws on the mode write', () => {
    write.mockImplementationOnce(() => {
      throw new Error('ERR_STREAM_DESTROYED');
    });
    const { result } = renderFocus();
    expect(result.current).toBe(true);
    act(() => mocks.renderer.emit('blur'));
    expect(result.current).toBe(false);
  });
});
