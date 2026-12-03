/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { renderHook } from '../../test-utils/render.js';
import { vi, type Mock } from 'vitest';
import { useFlickerDetector } from './useFlickerDetector.js';
import { type DOMElement, measureElement } from 'ink';
import { useUIState } from '../contexts/UIStateContext.js';
import { appEvents, AppEvent } from '../../utils/events.js';

// 【補足】このファイルの役割: ./useFlickerDetector.ts の単体テスト。
// useFlickerDetector は ui/layouts/DefaultAppLayout.tsx から呼ばれ、描画後（useAfterLayout）にルート UI 要素の高さを
// 測り、端末の高さを超えていたら AppEvent.Flicker を発行するフック。Ink（React で端末 UI を描く
// ライブラリ）は画面より高い出力をすると全画面を描き直すため画面がちらつく（flicker）。これは描画バグの兆候なので
// 検知してイベントを出し、ui/components/profiler-state.ts などが計測・警告に使う。
// constrainHeight が false（ユーザーが高さ制限を外して全文表示している状態）のときは意図的なはみ出しなので通知しない。

// Mock dependencies
// 依存先をモックに置き換える。
// 【補足】UIState コンテキスト（constrainHeight を提供）、Ink の measureElement（要素サイズの計測）、
// appEvents（アプリ内イベントバス）をすべてモックにし、高さと設定を自由に与えて emit の有無だけを確認する。
vi.mock('../contexts/UIStateContext.js');
vi.mock('ink', async (importOriginal) => {
  const original = await importOriginal<typeof import('ink')>();
  return {
    ...original,
    measureElement: vi.fn(),
  };
});
vi.mock('../../utils/events.js', () => ({
  appEvents: {
    emit: vi.fn(),
  },
  AppEvent: {
    Flicker: 'flicker',
  },
}));

const mockUseUIState = useUIState as Mock;
const mockMeasureElement = measureElement as Mock;
const mockAppEventsEmit = appEvents.emit as Mock;

describe('useFlickerDetector', () => {
  // 【補足】ルート要素への参照（React の ref）のダミー。yogaNode は Ink のレイアウトエンジン Yoga のノードで、
  // 実物の要素に見せかけるために空オブジェクトを入れている。
  let mockRef: React.RefObject<DOMElement | null>;

  beforeEach(() => {
    mockRef = { current: { yogaNode: {} } as DOMElement };
    // Default UI state
    // 既定の UI 状態です。
    mockUseUIState.mockReturnValue({ constrainHeight: true });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】以下 2 テストは境界値の確認: 端末の高さ（25）未満・ちょうど同じならちらつきとはみなさない。
  it('should not emit a flicker event when height is less than terminal height', async () => {
    mockMeasureElement.mockReturnValue({ width: 80, height: 20 });
    await renderHook(() => useFlickerDetector(mockRef, 25));
    expect(mockAppEventsEmit).not.toHaveBeenCalled();
  });

  it('should not emit a flicker event when height is equal to terminal height', async () => {
    mockMeasureElement.mockReturnValue({ width: 80, height: 25 });
    await renderHook(() => useFlickerDetector(mockRef, 25));
    expect(mockAppEventsEmit).not.toHaveBeenCalled();
  });

  // 【補足】高さ制限あり（constrainHeight: true）で端末より高い（30 > 25）ときだけ、Flicker を 1 回発行する。
  it('should emit a flicker event when height is greater than terminal height and height is constrained', async () => {
    mockMeasureElement.mockReturnValue({ width: 80, height: 30 });
    await renderHook(() => useFlickerDetector(mockRef, 25));
    expect(mockAppEventsEmit).toHaveBeenCalledTimes(1);
    expect(mockAppEventsEmit).toHaveBeenCalledWith(AppEvent.Flicker);
  });

  it('should NOT emit a flicker event when height is greater than terminal height but height is NOT constrained', async () => {
    // Override default UI state for this test
    // このテスト用に既定の UI 状態を上書きします。
    mockUseUIState.mockReturnValue({ constrainHeight: false });
    mockMeasureElement.mockReturnValue({ width: 80, height: 30 });
    await renderHook(() => useFlickerDetector(mockRef, 25));
    expect(mockAppEventsEmit).not.toHaveBeenCalled();
  });

  // 【補足】ref がまだ要素に結び付いていない（current が null）間は計測自体をしないことを確認する。
  it('should not check for flicker if the ref is not set', async () => {
    mockRef.current = null;
    mockMeasureElement.mockReturnValue({ width: 80, height: 30 });
    await renderHook(() => useFlickerDetector(mockRef, 25));
    expect(mockMeasureElement).not.toHaveBeenCalled();
    expect(mockAppEventsEmit).not.toHaveBeenCalled();
  });

  // 【補足】初回描画では問題なくても、再描画で高さが超えたら検知することを確認する
  // （マウント時 1 回だけでなく、描画のたびにチェックしているか）。
  it('should re-evaluate on re-render', async () => {
    // Start with a valid height
    // 有効な高さで開始します。
    mockMeasureElement.mockReturnValue({ width: 80, height: 20 });
    const { rerender } = await renderHook(() =>
      useFlickerDetector(mockRef, 25),
    );
    expect(mockAppEventsEmit).not.toHaveBeenCalled();

    // Now, simulate a re-render where the height is too great
    // 上限を超える高さで再描画される状況を再現します。
    mockMeasureElement.mockReturnValue({ width: 80, height: 30 });
    rerender();

    expect(mockAppEventsEmit).toHaveBeenCalledTimes(1);
  });
});
