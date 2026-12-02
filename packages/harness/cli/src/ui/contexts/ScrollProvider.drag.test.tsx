/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from '../../test-utils/render.js';
import {
  ScrollProvider,
  useScrollable,
  type ScrollState,
} from './ScrollProvider.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useRef, useImperativeHandle, forwardRef, type RefObject } from 'react';
import { Box, type DOMElement } from 'ink';
import type { MouseEvent } from '../hooks/useMouse.js';

// Mock useMouse hook
// useMouse フックをモックにする。
const mockUseMouseCallbacks = new Set<(event: MouseEvent) => void>();
vi.mock('../hooks/useMouse.js', async () => {
  // We need to import React dynamically because this factory runs before top-level imports
  // このファクトリーはトップレベルのインポートより前に実行されるため、React を動的にインポートする必要がある。
  const React = await import('react');
  return {
    useMouse: (callback: (event: MouseEvent) => void) => {
      React.useEffect(() => {
        mockUseMouseCallbacks.add(callback);
        return () => {
          mockUseMouseCallbacks.delete(callback);
        };
      }, [callback]);
    },
  };
});

// Mock ink's getBoundingBox
// Ink の getBoundingBox をモックにする。
vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>();
  return {
    ...actual,
    getBoundingBox: vi.fn(() => ({ x: 0, y: 0, width: 10, height: 10 })),
  };
});

const TestScrollable = forwardRef(
  (
    props: {
      id: string;
      scrollBy: (delta: number) => void;
      getScrollState: () => ScrollState;
    },
    ref,
  ) => {
    const elementRef = useRef<DOMElement>(null);
    useImperativeHandle(ref, () => elementRef.current);

    useScrollable(
      {
        ref: elementRef as RefObject<DOMElement>,
        getScrollState: props.getScrollState,
        scrollBy: props.scrollBy,
        hasFocus: () => true,
        flashScrollbar: () => {},
      },
      true,
    );

    return <Box ref={elementRef} />;
  },
);
TestScrollable.displayName = 'TestScrollable';

describe('ScrollProvider Drag', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockUseMouseCallbacks.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('drags the scrollbar thumb', async () => {
    const scrollBy = vi.fn();
    const getScrollState = vi.fn(() => ({
      scrollTop: 0,
      scrollHeight: 100,
      innerHeight: 10,
    }));

    await render(
      <ScrollProvider>
        <TestScrollable
          id="test-scrollable"
          scrollBy={scrollBy}
          getScrollState={getScrollState}
        />
      </ScrollProvider>,
    );

    // Scrollbar at x + width = 10.
    // Height 10.
    // scrollHeight 100, innerHeight 10.
    // thumbHeight = 1.
    // maxScrollTop = 90. maxThumbY = 9. Ratio = 10.
    // Thumb at 0.
    // スクロールバーは x + width = 10 にあり、高さは 10。
    // scrollHeight は 100、innerHeight は 10、thumbHeight は 1、maxScrollTop は 90、maxThumbY は 9。
    // 比率は 10 で、つまみの位置は 0。

    // 1. Click on thumb (row 0)
    // ① 行 0 にあるつまみをクリックする。
    for (const callback of mockUseMouseCallbacks) {
      callback({
        name: 'left-press',
        col: 10,
        row: 0,
        shift: false,
        ctrl: false,
        meta: false,
        button: 'left',
      });
    }

    // 2. Move mouse to row 1
    // ② マウスを行 1 に移す。
    for (const callback of mockUseMouseCallbacks) {
      callback({
        name: 'move',
        col: 10, // col doesn't matter for move if dragging（ドラッグ中の移動では列番号は関係しない。）
        row: 1,
        shift: false,
        ctrl: false,
        meta: false,
        button: 'left',
      });
    }

    // Delta row = 1. Delta scroll = 10.
    // scrollBy called with 10.
    // 行の変化量は 1、スクロール量は 10。
    // scrollBy の引数は 10。
    expect(scrollBy).toHaveBeenCalledWith(10);

    // 3. Move mouse to row 2
    // ③ マウスを行 2 に移す。
    scrollBy.mockClear();
    for (const callback of mockUseMouseCallbacks) {
      callback({
        name: 'move',
        col: 10,
        row: 2,
        shift: false,
        ctrl: false,
        meta: false,
        button: 'left',
      });
    }

    // Delta row from start (0) is 2. Delta scroll = 20.
    // startScrollTop was 0. target 20.
    // scrollBy called with (20 - scrollTop). scrollTop is still 0 in mock.
    // 開始行 0 からの差は 2、スクロール量は 20。
    // startScrollTop は 0 だったので目標は 20。
    // scrollBy に 20 - scrollTop が渡る。
    // モックの scrollTop はまだ 0。
    expect(scrollBy).toHaveBeenCalledWith(20);

    // 4. Release
    // 4. 解放する
    for (const callback of mockUseMouseCallbacks) {
      callback({
        name: 'left-release',
        col: 10,
        row: 2,
        shift: false,
        ctrl: false,
        meta: false,
        button: 'left',
      });
    }

    // 5. Move again - should not scroll
    // ⑤ 再び移動してもスクロールしないこと。
    scrollBy.mockClear();
    for (const callback of mockUseMouseCallbacks) {
      callback({
        name: 'move',
        col: 10,
        row: 3,
        shift: false,
        ctrl: false,
        meta: false,
        button: 'none',
      });
    }
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('jumps to position and starts drag when clicking track below thumb', async () => {
    const scrollBy = vi.fn();
    const getScrollState = vi.fn(() => ({
      scrollTop: 0,
      scrollHeight: 100,
      innerHeight: 10,
    }));

    await render(
      <ScrollProvider>
        <TestScrollable
          id="test-scrollable"
          scrollBy={scrollBy}
          getScrollState={getScrollState}
        />
      </ScrollProvider>,
    );

    // Thumb at 0. Click at 5.
    // thumbHeight 1.
    // targetThumbY = 5.
    // targetScrollTop = 50.
    // つまみは 0 にあり、5 でクリックする。
    // thumbHeight は 1、targetThumbY は 5、targetScrollTop は 50。

    // 1. Click on track below thumb
    // ① つまみの下のトラックをクリックする。
    for (const callback of mockUseMouseCallbacks) {
      callback({
        name: 'left-press',
        col: 10,
        row: 5,
        shift: false,
        ctrl: false,
        meta: false,
        button: 'left',
      });
    }

    // Should jump to 50 (delta 50)
    // 変化量 50 で位置 50 に移ること。
    expect(scrollBy).toHaveBeenCalledWith(50);
    scrollBy.mockClear();

    // 2. Move mouse to 6 - should drag
    // Start drag captured at row 5, startScrollTop 50.
    // Move to 6. Delta row 1. Delta scroll 10.
    // Target = 60.
    // scrollBy called with 60 - 0 (current state still 0).
    // Note: In real app, state would update, but here getScrollState is static mock 0.
    // ② マウスを 6 に移すとドラッグになる。
    // 開始位置は行 5、startScrollTop は 50。
    // 1 行移るとスクロール量は 10、目標は 60。
    // 現在値はまだ 0 なので scrollBy の引数は 60 - 0。
    // 実際のアプリでは状態が更新されるが、ここでは getScrollState が常に 0 を返すモック。

    for (const callback of mockUseMouseCallbacks) {
      callback({
        name: 'move',
        col: 10,
        row: 6,
        shift: false,
        ctrl: false,
        meta: false,
        button: 'left',
      });
    }

    expect(scrollBy).toHaveBeenCalledWith(60);
  });

  it('jumps to position when clicking track above thumb', async () => {
    const scrollBy = vi.fn();
    // Start scrolled down
    // あらかじめ下にスクロールした状態から始める。
    const getScrollState = vi.fn(() => ({
      scrollTop: 50,
      scrollHeight: 100,
      innerHeight: 10,
    }));

    await render(
      <ScrollProvider>
        <TestScrollable
          id="test-scrollable"
          scrollBy={scrollBy}
          getScrollState={getScrollState}
        />
      </ScrollProvider>,
    );

    // Thumb at 5. Click at 2.
    // targetThumbY = 2.
    // targetScrollTop = 20.
    // つまみは 5 にあり、2 でクリックする。
    // targetThumbY は 2、targetScrollTop は 20。

    for (const callback of mockUseMouseCallbacks) {
      callback({
        name: 'left-press',
        col: 10,
        row: 2,
        shift: false,
        ctrl: false,
        meta: false,
        button: 'left',
      });
    }

    // Jump to 20 (delta = 20 - 50 = -30)
    // 位置 20 に移る。
    // 変化量は 20 - 50 = -30。
    expect(scrollBy).toHaveBeenCalledWith(-30);
  });

  it('jumps to top when clicking very top of track', async () => {
    const scrollBy = vi.fn();
    const getScrollState = vi.fn(() => ({
      scrollTop: 50,
      scrollHeight: 100,
      innerHeight: 10,
    }));

    await render(
      <ScrollProvider>
        <TestScrollable
          id="test-scrollable"
          scrollBy={scrollBy}
          getScrollState={getScrollState}
        />
      </ScrollProvider>,
    );

    // Thumb at 5. Click at 0.
    // targetThumbY = 0.
    // targetScrollTop = 0.
    // つまみは 5 にあり、0 でクリックする。
    // targetThumbY は 0、targetScrollTop は 0。

    for (const callback of mockUseMouseCallbacks) {
      callback({
        name: 'left-press',
        col: 10,
        row: 0,
        shift: false,
        ctrl: false,
        meta: false,
        button: 'left',
      });
    }

    // Scroll to top (delta = 0 - 50 = -50)
    // 先頭までスクロールする。
    // 変化量は 0 - 50 = -50。
    expect(scrollBy).toHaveBeenCalledWith(-50);
  });

  it('jumps to bottom when clicking very bottom of track', async () => {
    const scrollBy = vi.fn();
    const getScrollState = vi.fn(() => ({
      scrollTop: 0,
      scrollHeight: 100,
      innerHeight: 10,
    }));

    await render(
      <ScrollProvider>
        <TestScrollable
          id="test-scrollable"
          scrollBy={scrollBy}
          getScrollState={getScrollState}
        />
      </ScrollProvider>,
    );

    // Thumb at 0. Click at 9.
    // targetThumbY = 9.
    // targetScrollTop = 90.
    // つまみは 0 にあり、9 でクリックする。
    // targetThumbY は 9、targetScrollTop は 90。

    for (const callback of mockUseMouseCallbacks) {
      callback({
        name: 'left-press',
        col: 10,
        row: 9,
        shift: false,
        ctrl: false,
        meta: false,
        button: 'left',
      });
    }

    // Scroll to bottom (delta = 90 - 0 = 90)
    // 最下部までスクロールする。
    // 変化量は 90 - 0 = 90。
    expect(scrollBy).toHaveBeenCalledWith(90);
  });

  it('uses scrollTo with 0 duration if provided', async () => {
    const scrollBy = vi.fn();
    const scrollTo = vi.fn();
    const getScrollState = vi.fn(() => ({
      scrollTop: 0,
      scrollHeight: 100,
      innerHeight: 10,
    }));

    // Custom component that provides scrollTo
    // scrollTo を提供するカスタムコンポーネント。
    const TestScrollableWithScrollTo = forwardRef(
      (
        props: {
          id: string;
          scrollBy: (delta: number) => void;
          scrollTo: (scrollTop: number, duration?: number) => void;
          getScrollState: () => ScrollState;
        },
        ref,
      ) => {
        const elementRef = useRef<DOMElement>(null);
        useImperativeHandle(ref, () => elementRef.current);
        useScrollable(
          {
            ref: elementRef as RefObject<DOMElement>,
            getScrollState: props.getScrollState,
            scrollBy: props.scrollBy,
            scrollTo: props.scrollTo,
            hasFocus: () => true,
            flashScrollbar: () => {},
          },
          true,
        );
        return <Box ref={elementRef} />;
      },
    );
    TestScrollableWithScrollTo.displayName = 'TestScrollableWithScrollTo';

    await render(
      <ScrollProvider>
        <TestScrollableWithScrollTo
          id="test-scrollable-scrollto"
          scrollBy={scrollBy}
          scrollTo={scrollTo}
          getScrollState={getScrollState}
        />
      </ScrollProvider>,
    );

    // Click on track (jump)
    // トラックをクリックしてその位置へ移る。
    for (const callback of mockUseMouseCallbacks) {
      callback({
        name: 'left-press',
        col: 10,
        row: 5,
        shift: false,
        ctrl: false,
        meta: false,
        button: 'left',
      });
    }

    // Expect scrollTo to be called with target (and undefined/default duration)
    // scrollTo に目標位置と undefined（既定）の所要時間が渡ること。
    expect(scrollTo).toHaveBeenCalledWith(50);

    scrollTo.mockClear();

    // Move mouse (drag)
    // ドラッグ中にマウスを動かす。
    for (const callback of mockUseMouseCallbacks) {
      callback({
        name: 'move',
        col: 10,
        row: 6,
        shift: false,
        ctrl: false,
        meta: false,
        button: 'left',
      });
    }
    // Expect scrollTo to be called with target and duration 0
    // scrollTo に目標位置と所要時間 0 が渡ること。
    expect(scrollTo).toHaveBeenCalledWith(60, 0);
  });
});
