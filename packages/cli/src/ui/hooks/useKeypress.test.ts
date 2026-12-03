/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { Key } from './useKeypress.js';
import { useKeypress } from './useKeypress.js';
import { KeypressProvider } from '../contexts/KeypressContext.js';
import { useStdin } from 'ink';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

// 【補足】このファイルの役割: useKeypress.ts（stdin のキー入力を購読する、UI 全体で最も多用される基本フック）と、
// キー入力を配信する KeypressProvider（ui/contexts/KeypressContext.tsx）の組み合わせのテスト。
// 検証する主な仕様:
//   1. isActive=false なら呼ばれない、アンマウント後も呼ばれない、raw モードの設定と解除。
//   2. 貼り付け（bracketed paste: 端末が ESC[200~ と ESC[201~ で貼り付け内容を囲んで送る仕組み）を
//      1 文字ずつではなく 1 つのイベント（paste: true）として通知する。
//   3. Windows 等向けの pasteWorkaround（パススルーモード）でも同じ挙動になる。
// 貼り付けが 1 文字ずつ届くと、改行で途中送信されるなど入力欄が誤動作するため重要。

// Mock the 'ink' module to control stdin
// stdin を制御するために 'ink' モジュールをモックする。
vi.mock('ink', async (importOriginal) => {
  const original = await importOriginal<typeof import('ink')>();
  return {
    ...original,
    useStdin: vi.fn(),
  };
});

// Mock the 'readline' module
// 'readline' モジュールをモックする。
vi.mock('readline', () => {
  const mockedReadline = {
    createInterface: vi.fn().mockReturnValue({ close: vi.fn() }),
    // The paste workaround involves replacing stdin with a PassThrough stream.
    // This mock ensures that when emitKeypressEvents is called on that
    // stream, we simulate the 'keypress' events that the hook expects.
    //
    // 日本語
    // 貼り付けの回避策（paste workaround）では stdin を PassThrough ストリームに差し替える。
    // このモックは、そのストリームに対して emitKeypressEvents が呼ばれたとき、
    // フックが期待する 'keypress' イベントを（1 文字ごとに）疑似的に発生させる。
    // 【補足】本物の readline.emitKeypressEvents は、ストリームの 'data' を解析して 'keypress' イベントを発行する Node 標準機能。
    emitKeypressEvents: vi.fn((stream: EventEmitter) => {
      if (stream instanceof PassThrough) {
        stream.on('data', (data) => {
          const str = data.toString();
          for (const char of str) {
            stream.emit('keypress', null, {
              name: char,
              sequence: char,
              ctrl: false,
              meta: false,
              shift: false,
            });
          }
        });
      }
    }),
  };
  return {
    ...mockedReadline,
    default: mockedReadline,
  };
});

// 【補足】Ink の stdin の代わりに使う偽オブジェクト。
// isLegacy=true（パススルーモード）なら端末から届く生バイト列を 'data' で、
// false なら readline が解析済みの 'keypress' イベントを直接送る。
class MockStdin extends EventEmitter {
  isTTY = true;
  isRaw = false;
  setRawMode = vi.fn();
  override on = this.addListener;
  override removeListener = super.removeListener;
  write = vi.fn();
  resume = vi.fn();

  private isLegacy = false;

  setLegacy(isLegacy: boolean) {
    this.isLegacy = isLegacy;
  }

  // Helper to simulate a full paste event.
  // 貼り付けイベント全体（開始〜内容〜終了）を疑似的に発生させるヘルパー。
  paste(text: string) {
    if (this.isLegacy) {
      const PASTE_START = '\x1B[200~';
      const PASTE_END = '\x1B[201~';
      this.emit('data', Buffer.from(`${PASTE_START}${text}${PASTE_END}`));
    } else {
      this.emit('keypress', null, { name: 'paste-start' });
      this.emit('keypress', null, { sequence: text });
      this.emit('keypress', null, { name: 'paste-end' });
    }
  }

  // Helper to simulate the start of a paste, without the end.
  // 貼り付けの開始だけを（終了なしで）疑似的に発生させるヘルパー。
  startPaste(text: string) {
    if (this.isLegacy) {
      this.emit('data', Buffer.from('\x1B[200~' + text));
    } else {
      this.emit('keypress', null, { name: 'paste-start' });
      this.emit('keypress', null, { sequence: text });
    }
  }

  // Helper to simulate a single keypress event.
  // 1 回のキー押下イベントを疑似的に発生させるヘルパー。
  pressKey(key: Partial<Key>) {
    if (this.isLegacy) {
      this.emit('data', Buffer.from(key.sequence ?? ''));
    } else {
      this.emit('keypress', null, key);
    }
  }
}

describe('useKeypress', () => {
  let stdin: MockStdin;
  const mockSetRawMode = vi.fn();
  const onKeypress = vi.fn();
  let originalNodeVersion: string;

  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(
      KeypressProvider,
      {
        kittyProtocolEnabled: false,
        pasteWorkaround: false,
      },
      children,
    );

  // 【補足】wrapper は通常モード、こちらは pasteWorkaround=true（Windows や古い Node 向けのパススルーモード）の Provider。
  const wrapperWithWindowsWorkaround = ({
    children,
  }: {
    children: React.ReactNode;
  }) =>
    React.createElement(
      KeypressProvider,
      {
        kittyProtocolEnabled: false,
        pasteWorkaround: true,
      },
      children,
    );

  beforeEach(() => {
    vi.clearAllMocks();
    stdin = new MockStdin();
    (useStdin as ReturnType<typeof vi.fn>).mockReturnValue({
      stdin,
      setRawMode: mockSetRawMode,
    });

    originalNodeVersion = process.versions.node;
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    Object.defineProperty(process.versions, 'node', {
      value: originalNodeVersion,
      configurable: true,
    });
  });

  // 【補足】process.versions.node は読み取り専用なので Object.defineProperty で上書きする（afterEach で元に戻す）。
  const setNodeVersion = (version: string) => {
    Object.defineProperty(process.versions, 'node', {
      value: version,
      configurable: true,
    });
  };

  it('should not listen if isActive is false', () => {
    renderHook(() => useKeypress(onKeypress, { isActive: false }), {
      wrapper,
    });
    act(() => stdin.pressKey({ name: 'a' }));
    expect(onKeypress).not.toHaveBeenCalled();
  });

  it.each([
    { key: { name: 'a', sequence: 'a' } },
    { key: { name: 'left', sequence: '\x1b[D' } },
    { key: { name: 'right', sequence: '\x1b[C' } },
    { key: { name: 'up', sequence: '\x1b[A' } },
    { key: { name: 'down', sequence: '\x1b[B' } },
  ])('should listen for keypress when active for key $key.name', ({ key }) => {
    renderHook(() => useKeypress(onKeypress, { isActive: true }), { wrapper });
    act(() => stdin.pressKey(key));
    expect(onKeypress).toHaveBeenCalledWith(expect.objectContaining(key));
  });

  it('should set and release raw mode', () => {
    const { unmount } = renderHook(
      () => useKeypress(onKeypress, { isActive: true }),
      { wrapper },
    );
    expect(mockSetRawMode).toHaveBeenCalledWith(true);
    unmount();
    expect(mockSetRawMode).toHaveBeenCalledWith(false);
  });

  it('should stop listening after being unmounted', () => {
    const { unmount } = renderHook(
      () => useKeypress(onKeypress, { isActive: true }),
      { wrapper },
    );
    unmount();
    act(() => stdin.pressKey({ name: 'a' }));
    expect(onKeypress).not.toHaveBeenCalled();
  });

  // 【補足】ESC + Enter（\x1B\r）は Alt+Enter として meta: true に解釈されること（複数行入力の改行などに使う）。
  it('should correctly identify alt+enter (meta key)', () => {
    renderHook(() => useKeypress(onKeypress, { isActive: true }), { wrapper });
    const key = { name: 'return', sequence: '\x1B\r' };
    act(() => stdin.pressKey(key));
    expect(onKeypress).toHaveBeenCalledWith(
      expect.objectContaining({ ...key, meta: true, paste: false }),
    );
  });

  // 【補足】describe.each で、通常モードとパススルーモードの 2 環境に対して同じ貼り付けテストを実行する。
  describe.each([
    {
      description: 'Modern Node (>= v20)',
      setup: () => setNodeVersion('20.0.0'),
      isLegacy: false,
      pasteWorkaround: false,
    },
    {
      description: 'PasteWorkaround Environment Variable',
      setup: () => {
        setNodeVersion('20.0.0');
      },
      // The paste workaround puts KeypressProvider into passthrough mode,
      // which reads raw `data` from stdin (not 'keypress' events). The mock
      // must emit raw data for this path to be exercised at all.
      //
      // 日本語
      // 貼り付けの回避策は KeypressProvider をパススルーモードにし、stdin から
      // （'keypress' イベントではなく）生の `data` を読む。この経路を実際に通すには、
      // モックも生データを送る必要がある。
      isLegacy: true,
      pasteWorkaround: true,
    },
  ])('in $description', ({ setup, isLegacy, pasteWorkaround }) => {
    beforeEach(() => {
      setup();
      stdin.setLegacy(isLegacy);
    });

    it('should process a paste as a single event', async () => {
      renderHook(() => useKeypress(onKeypress, { isActive: true }), {
        wrapper: pasteWorkaround ? wrapperWithWindowsWorkaround : wrapper,
      });
      const pasteText = 'hello world';
      act(() => stdin.paste(pasteText));

      await waitFor(() => {
        expect(onKeypress).toHaveBeenCalledTimes(1);
      });

      expect(onKeypress).toHaveBeenCalledWith({
        name: '',
        ctrl: false,
        meta: false,
        shift: false,
        paste: true,
        sequence: pasteText,
      });
    });

    it('should handle keypress interspersed with pastes', async () => {
      renderHook(() => useKeypress(onKeypress, { isActive: true }), {
        wrapper: pasteWorkaround ? wrapperWithWindowsWorkaround : wrapper,
      });

      const keyA = { name: 'a', sequence: 'a' };
      act(() => stdin.pressKey(keyA));

      await waitFor(() => {
        expect(onKeypress).toHaveBeenCalledWith(
          expect.objectContaining({ ...keyA, paste: false }),
        );
      });

      const pasteText = 'pasted';
      act(() => stdin.paste(pasteText));

      await waitFor(() => {
        expect(onKeypress).toHaveBeenCalledWith(
          expect.objectContaining({ paste: true, sequence: pasteText }),
        );
      });

      const keyB = { name: 'b', sequence: 'b' };
      act(() => stdin.pressKey(keyB));

      await waitFor(() => {
        expect(onKeypress).toHaveBeenCalledWith(
          expect.objectContaining({ ...keyB, paste: false }),
        );
      });

      expect(onKeypress).toHaveBeenCalledTimes(3);
    });

    it('should emit partial paste content if unmounted mid-paste', async () => {
      const { unmount } = renderHook(
        () => useKeypress(onKeypress, { isActive: true }),
        {
          wrapper: pasteWorkaround ? wrapperWithWindowsWorkaround : wrapper,
        },
      );
      const pasteText = 'incomplete paste';

      act(() => stdin.startPaste(pasteText));

      // No event should be fired yet for incomplete paste
      // 未完了の貼り付けに対しては、まだイベントが発生しないはず。
      expect(onKeypress).not.toHaveBeenCalled();

      // Unmounting should trigger the flush
      // アンマウントで溜まっていた内容の吐き出し（flush）が起きるはず。
      unmount();

      // Both legacy and modern modes now flush partial paste content on unmount
      // 現在はレガシー・モダンどちらのモードでも、アンマウント時に途中までの貼り付け内容を吐き出す。
      // 【補足】終了マーカーが届かないまま貼り付け内容が失われないようにするための仕様。
      expect(onKeypress).toHaveBeenCalledTimes(1);
      expect(onKeypress).toHaveBeenCalledWith({
        name: '',
        ctrl: false,
        meta: false,
        shift: false,
        paste: true,
        sequence: pasteText,
      });
    });
  });
});
