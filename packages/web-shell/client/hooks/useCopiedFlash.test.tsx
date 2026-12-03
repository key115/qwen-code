// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useCopiedFlash } from './useCopiedFlash';

// 【補足】このファイルの役割: useCopiedFlash.ts（コピーボタンの「コピーしました」表示を
// 一定時間だけ ON にするフック）の単体テスト。
// - vi.useFakeTimers() で setTimeout を偽の時計に差し替え、vi.advanceTimersByTime() で
//   時間を進めて、リセットのタイミングを決定的（実時間に依存しない）に検証する。
// - 検証するのは 3 点: 既定 2000ms 後に OFF に戻る / 再 flash で待ち時間がやり直しになる /
//   アンマウント時にタイマーが残らない。

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
// 【補足】フックの戻り値 [copied, flash] を保持する。latest![0] が表示フラグ、
// latest![1]() が flash 呼び出し。
let latest: [boolean, () => void] | undefined;

// 【補足】フックを呼ぶためだけの描画なしコンポーネント（null を返す）。
function Probe({ resetMs }: { resetMs?: number }) {
  latest = useCopiedFlash(resetMs);
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  latest = undefined;
  act(() => {
    root.render(<Probe />);
  });
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
});

describe('useCopiedFlash', () => {
  // 【補足】flash 直後は true、既定の 2000ms 経過後に false へ戻ることを確認。
  it('flashes and resets after the delay', () => {
    act(() => latest![1]());
    expect(latest![0]).toBe(true);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(latest![0]).toBe(false);
  });

  // 【補足】1500ms 時点で再 flash → さらに 1500ms（最初から計 3000ms）経っても true のまま、
  // 再 flash から 2000ms でようやく false。古いタイマーが解除されていることの確認。
  it('restarts the reset window on a re-flash', () => {
    act(() => latest![1]());
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    act(() => latest![1]());
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    // The older reset must not cut the newer feedback short.
    // 古いリセットが、新しいフィードバック表示を途中で打ち切ってはならない。
    expect(latest![0]).toBe(true);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(latest![0]).toBe(false);
  });

  it('clears the pending reset on unmount', () => {
    act(() => latest![1]());
    act(() => {
      root.unmount();
    });
    // A leaked timer would fire after the test environment is gone and
    // fail the run through the unhandled-error gate.
    //
    // 日本語
    // タイマーが漏れると、テスト環境が破棄された後に発火し、未処理エラー検出
    // （unhandled-error gate）によってテスト実行全体が失敗してしまう。
    // 【補足】vi.getTimerCount() は偽の時計に残っている保留タイマー数。0 なら解除済み。
    expect(vi.getTimerCount()).toBe(0);
  });
});
