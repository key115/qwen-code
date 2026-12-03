/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import { renderHook } from '../../test-utils/render.js';
import { useMouse } from './useMouse.js';
import { useMouseContext } from '../contexts/MouseContext.js';

// 【補足】このファイルの役割: useMouse.ts の単体テスト。
// useMouse はコンポーネントが端末のマウスイベント（クリック・スクロール等）を受け取るためのフックで、
// MouseContext（contexts/MouseContext.tsx）の subscribe/unsubscribe にハンドラーを登録・解除する。
// ScrollProvider.tsx などから使われる。isActive が false の間は購読しないことが重要な仕様。

// 【補足】useMouseContext をモックにし、毎回同じ subscribe/unsubscribe のモック関数を返す。
// 同じ関数インスタンスを返すので、テスト内で useMouseContext() を呼び直して呼び出し履歴を検証できる。

vi.mock('../contexts/MouseContext.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../contexts/MouseContext.js')>();
  const subscribe = vi.fn();
  const unsubscribe = vi.fn();
  return {
    ...actual,
    useMouseContext: vi.fn(() => ({
      subscribe,
      unsubscribe,
    })),
  };
});

describe('useMouse', () => {
  const mockOnMouseEvent = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should not subscribe when isActive is false', async () => {
    await renderHook(() => useMouse(mockOnMouseEvent, { isActive: false }));

    const { subscribe } = useMouseContext();
    expect(subscribe).not.toHaveBeenCalled();
  });

  it('should subscribe when isActive is true', async () => {
    await renderHook(() => useMouse(mockOnMouseEvent, { isActive: true }));

    const { subscribe } = useMouseContext();
    expect(subscribe).toHaveBeenCalledWith(mockOnMouseEvent);
  });

  it('should unsubscribe on unmount', async () => {
    const { unmount } = await renderHook(() =>
      useMouse(mockOnMouseEvent, { isActive: true }),
    );

    const { unsubscribe } = useMouseContext();
    unmount();
    expect(unsubscribe).toHaveBeenCalledWith(mockOnMouseEvent);
  });

  // 【補足】isActive が true→false に変わったとき、アンマウントを待たずに購読解除されること。
  // 非アクティブなダイアログ等がマウスイベントを横取りしないようにするため。
  it('should unsubscribe when isActive becomes false', async () => {
    const { rerender } = await renderHook(
      ({ isActive }: { isActive: boolean }) =>
        useMouse(mockOnMouseEvent, { isActive }),
      {
        initialProps: { isActive: true },
      },
    );

    const { unsubscribe } = useMouseContext();
    rerender({ isActive: false });
    expect(unsubscribe).toHaveBeenCalledWith(mockOnMouseEvent);
  });
});
