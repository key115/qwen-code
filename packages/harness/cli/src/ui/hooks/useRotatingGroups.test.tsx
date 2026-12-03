/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, useEffect } from 'react';
import { render } from '../../test-utils/render.js';
import { Text } from 'ink';
import {
  useRotatingGroups,
  useCrossfadeRotation,
  ROTATING_GROUPS_INTERVAL_MS,
  type UseRotatingGroupsOptions,
  type UseCrossfadeRotationOptions,
} from './useRotatingGroups.js';

// 【補足】このファイルの役割: useRotatingGroups.ts の 2 つのフックの単体テスト。
//   - useRotatingGroups: 一定間隔（既定 4000 ミリ秒）でインデックスを 0→1→…→0 と巡回させる
//   - useCrossfadeRotation: フェード演出付きで巡回させる（グループごとに表示時間を変えられる）
// 情報行に複数の情報を順番に表示する用途のフック。フェイクタイマーで時間を早送りし、
// Ink で描画したテキスト "index:N" からインデックスを読み取って検証する。

// 【補足】フックの戻り値を "index:N" として描画するテスト用コンポーネント。
// onIndex を渡すと、インデックスが変わるたびに useEffect 経由で通知される（描画結果を介さず値を追跡したいテスト用）。
const TestComponent = ({
  groupCount,
  options,
  onIndex,
}: {
  groupCount: number;
  options?: UseRotatingGroupsOptions;
  onIndex?: (index: number) => void;
}) => {
  const index = useRotatingGroups(groupCount, options);
  useEffect(() => {
    onIndex?.(index);
  }, [index, onIndex]);
  return <Text>{`index:${index}`}</Text>;
};

// 【補足】useCrossfadeRotation 用の同様のテストコンポーネント。戻り値オブジェクトから index だけを使う。
const CrossfadeComponent = ({
  groupCount,
  options,
  onIndex,
}: {
  groupCount: number;
  options?: UseCrossfadeRotationOptions;
  onIndex?: (index: number) => void;
}) => {
  const { index } = useCrossfadeRotation(groupCount, options);
  useEffect(() => {
    onIndex?.(index);
  }, [index, onIndex]);
  return <Text>{`index:${index}`}</Text>;
};

// 【補足】描画結果の文字列 "index:N" から数値 N を取り出すヘルパー。
const readIndex = (frame: string): number =>
  Number(frame.trim().replace('index:', ''));

describe('useRotatingGroups', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('starts at index 0', async () => {
    const { lastFrame, waitUntilReady, unmount } = await render(
      <TestComponent groupCount={3} />,
    );
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(0);
    unmount();
  });

  // 【補足】1 周期（+100 ミリ秒の余裕）ごとに 0→1→2→0 と進み、末尾の次は先頭に戻ること。
  // advanceTimersByTimeAsync は、タイマー発火に伴う Promise 処理も待つ非同期版の早送り。
  it('advances the index after each interval and wraps around', async () => {
    const { lastFrame, waitUntilReady, unmount } = await render(
      <TestComponent groupCount={3} />,
    );
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(ROTATING_GROUPS_INTERVAL_MS + 100);
    });
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(ROTATING_GROUPS_INTERVAL_MS + 100);
    });
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(ROTATING_GROUPS_INTERVAL_MS + 100);
    });
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(0);
    unmount();
  });

  // 【補足】グループが 1 つ以下なら切り替える意味がないので、時間が経っても 0 のままであること。
  it('does not rotate when there is at most one group', async () => {
    const { lastFrame, waitUntilReady, unmount } = await render(
      <TestComponent groupCount={1} />,
    );
    await waitUntilReady();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ROTATING_GROUPS_INTERVAL_MS * 5);
    });
    expect(readIndex(lastFrame())).toBe(0);
    unmount();
  });

  // 【補足】enabled: false のときはインデックス 0 で固定されること。
  it('does not rotate when disabled', async () => {
    const { lastFrame, waitUntilReady, unmount } = await render(
      <TestComponent groupCount={3} options={{ enabled: false }} />,
    );
    await waitUntilReady();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ROTATING_GROUPS_INTERVAL_MS * 3);
    });
    expect(readIndex(lastFrame())).toBe(0);
    unmount();
  });

  // 【補足】paused: true の間は現在位置（1）で止まり、0 に戻さないこと。再開後はそこから 2 へ進むこと。
  // enabled: false（0 に固定）との違いを確認している。
  it('pauses on the current index without resetting it', async () => {
    let currentIndex = -1;
    const onIndex = (index: number) => {
      currentIndex = index;
    };
    const { rerender, waitUntilReady, unmount } = await render(
      <TestComponent
        groupCount={3}
        options={{ intervalMs: 1000 }}
        onIndex={onIndex}
      />,
    );
    await waitUntilReady();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    await waitUntilReady();
    expect(currentIndex).toBe(1);

    await act(async () => {
      rerender(
        <TestComponent
          groupCount={3}
          options={{ intervalMs: 1000, paused: true }}
          onIndex={onIndex}
        />,
      );
      await vi.advanceTimersByTimeAsync(3100);
    });
    await waitUntilReady();
    expect(currentIndex).toBe(1);

    await act(async () => {
      rerender(
        <TestComponent
          groupCount={3}
          options={{ intervalMs: 1000 }}
          onIndex={onIndex}
        />,
      );
      await vi.advanceTimersByTimeAsync(1100);
    });
    await waitUntilReady();
    expect(currentIndex).toBe(2);
    unmount();
  });

  it('respects a custom interval shorter than the default', async () => {
    const { lastFrame, waitUntilReady, unmount } = await render(
      <TestComponent groupCount={2} options={{ intervalMs: 1000 }} />,
    );
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(0);

    // One custom interval elapses well before the 4000ms default would.
    // カスタムの表示間隔は、既定の4000ミリ秒を待つよりも早く経過します。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000 + 100);
    });
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(1);
    unmount();
  });

  it('keeps the index in range when the group count shrinks', async () => {
    const { lastFrame, rerender, waitUntilReady, unmount } = await render(
      <TestComponent groupCount={3} />,
    );
    await waitUntilReady();

    // Advance one interval at a time so each tick is observed reliably.
    // 各タイマー発火を確実に観測できるよう、1周期ずつ進めます。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ROTATING_GROUPS_INTERVAL_MS + 100);
    });
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(ROTATING_GROUPS_INTERVAL_MS + 100);
    });
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(2);

    await act(async () => {
      rerender(<TestComponent groupCount={2} />);
    });
    await waitUntilReady();
    // index 2 is out of range for 2 groups; the hook clamps it back via modulo.
    // 2グループに対してインデックス2は範囲外です。
    // フックは剰余を使って範囲内に戻します。
    expect(readIndex(lastFrame())).toBeLessThan(2);
    expect(readIndex(lastFrame())).toBe(0);
    unmount();
  });

  // 【補足】アンマウント時に clearInterval でタイマーを止めること（止めないと破棄後も setState が走り続ける）。
  it('clears the timer on unmount', async () => {
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    const { waitUntilReady, unmount } = await render(
      <TestComponent groupCount={3} />,
    );
    await waitUntilReady();
    unmount();
    expect(clearSpy).toHaveBeenCalled();
  });
});

describe('useCrossfadeRotation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】itemDurations（グループごとの表示時間）の要素数が groupCount と一致すれば、
  // それぞれの時間（1000/2000/3000 ミリ秒）だけ表示してから次へ進むこと。animate: false でフェード演出を無効化している。
  it('holds each group for its own duration when itemDurations matches groupCount', async () => {
    const { lastFrame, waitUntilReady, unmount } = await render(
      <CrossfadeComponent
        groupCount={3}
        options={{ animate: false, itemDurations: [1000, 2000, 3000] }}
      />,
    );
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(0);

    // Group 0 dwells 1000ms.
    // グループ0は1000ミリ秒表示されます。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000 + 50);
    });
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(1);

    // Group 1 dwells 2000ms — not enough time at 1000ms.
    // グループ1は2000ミリ秒表示されるため、1000ミリ秒では切り替わりません。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000 + 50);
    });
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(2);

    // Group 2 dwells 3000ms, then wraps to 0.
    // グループ2は3000ミリ秒表示され、その後グループ0に戻ります。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000 + 50);
    });
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(0);
    unmount();
  });

  // 【補足】itemDurations の要素数が合わない設定ミスの場合は、それを無視して intervalMs を使うこと。
  it('falls back to intervalMs when itemDurations length mismatches groupCount', async () => {
    const { lastFrame, waitUntilReady, unmount } = await render(
      <CrossfadeComponent
        groupCount={3}
        options={{ animate: false, intervalMs: 1000, itemDurations: [500, 500] }}
      />,
    );
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(0);

    // Mismatched length → every group uses intervalMs (1000ms), not 500ms.
    // 配列の長さが一致しない場合は、すべてのグループに intervalMs の1000ミリ秒を使用します。
    // 500ミリ秒は使用しません。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500 + 50);
    });
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500 + 50);
    });
    await waitUntilReady();
    expect(readIndex(lastFrame())).toBe(1);
    unmount();
  });

  // 【補足】useCrossfadeRotation でも paused 中は現在位置を保持し、再開後に続きから進むこと。
  it('pauses on the current crossfade index without resetting it', async () => {
    let currentIndex = -1;
    const onIndex = (index: number) => {
      currentIndex = index;
    };
    const { rerender, waitUntilReady, unmount } = await render(
      <CrossfadeComponent
        groupCount={3}
        options={{ animate: false, intervalMs: 1000 }}
        onIndex={onIndex}
      />,
    );
    await waitUntilReady();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    await waitUntilReady();
    expect(currentIndex).toBe(1);

    await act(async () => {
      rerender(
        <CrossfadeComponent
          groupCount={3}
          options={{ animate: false, intervalMs: 1000, paused: true }}
          onIndex={onIndex}
        />,
      );
      await vi.advanceTimersByTimeAsync(3100);
    });
    await waitUntilReady();
    expect(currentIndex).toBe(1);

    await act(async () => {
      rerender(
        <CrossfadeComponent
          groupCount={3}
          options={{ animate: false, intervalMs: 1000 }}
          onIndex={onIndex}
        />,
      );
      await vi.advanceTimersByTimeAsync(1100);
    });
    await waitUntilReady();
    expect(currentIndex).toBe(2);
    unmount();
  });
});
