/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { renderHook } from '../../test-utils/render.js';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { useHookDisplayState } from './useHookDisplayState.js';
import {
  coreEvents,
  CoreEvent,
  type HookStartPayload,
  type HookEndPayload,
} from '@qwen-code/core';
import { act } from 'react';

// 【補足】このファイルの役割: ./useHookDisplayState.ts の単体テスト。
// 「フック（hooks）」はツール実行前後（PreToolUse / PostToolUse）や停止時（Stop）などにユーザー定義の
// スクリプトを走らせる機能。core はその開始・終了を CoreEvent.HookStart / HookEnd として発行し、
// useHookDisplayState（ui/AppContainer.tsx から呼ばれる）がそれを「バッチ」（同じ batchId で一緒に走る
// フックのまとまり）単位に集約して、ステータス行に表示するフック一覧（ActiveHook[]）を返す。
// 表示ルール（実装側と同じ定数をここでも定義している）:
//   - DEBOUNCE_MS(200ms): これより早く終わるバッチは一度も表示しない（ちらつき防止）
//   - MIN_DISPLAY_MS(1500ms): 一度表示したバッチは最低この時間は表示し続ける
//   - LINGER_MS(600ms): 表示中のバッチが全部消えた後も、最後の画面をこの時間だけ残してから消す
//   - 実行中のバッチが複数あれば最新のものを表示し、完了したバッチが実行中のバッチを隠すことはない
//   - キャンセルされたバッチは「完了」として見せず、すぐ表示から外す
// 偽タイマーで時刻（Date.now）も 1_000_000 に固定し、batchStartedAt / batchEndedAt を正確に検証している。

const DEBOUNCE_MS = 200;
const MIN_DISPLAY_MS = 1500;
const LINGER_MS = 600;

// 【補足】hookIndex だけ必須、その他は任意で上書きできる型。
// `A & B` は交差型（intersection type）で、両方の型の条件を同時に満たす型を表す。
// Pick<T, K> は T からプロパティ K だけを取り出した型（ここでは hookIndex を必須として残すため）。
type StartOverrides = Partial<HookStartPayload> &
  Pick<HookStartPayload, 'hookIndex'>;
type EndOverrides = Partial<HookEndPayload> & Pick<HookEndPayload, 'hookIndex'>;

// 【補足】HookStart / HookEnd イベントを発行するヘルパー。既定はバッチ 'b1' の PreToolUse フック 1 個。
// coreEvents は本物（モックしていない）なので、フック側の購読ハンドラーが実際に呼ばれる。
// act() で包むのは、ハンドラー内の setState による再描画を確定させてから検証するため。
function start(overrides: StartOverrides) {
  act(() => {
    coreEvents.emit(CoreEvent.HookStart, {
      sessionId: 'test-session',
      hookName: 'PreToolUse',
      eventName: 'PreToolUse',
      batchId: 'b1',
      totalHooks: 1,
      ...overrides,
    });
  });
}

function end(overrides: EndOverrides) {
  act(() => {
    coreEvents.emit(CoreEvent.HookEnd, {
      sessionId: 'test-session',
      hookName: 'PreToolUse',
      eventName: 'PreToolUse',
      batchId: 'b1',
      success: true,
      ...overrides,
    });
  });
}

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe('useHookDisplayState', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    coreEvents.removeAllListeners(CoreEvent.HookStart);
    coreEvents.removeAllListeners(CoreEvent.HookEnd);
  });

  // 【補足】5 個中 2 個が完了した後、残り 3 個がキャンセルされたバッチの扱いを、経過時間 300ms（最低表示時間内）と
  // 2000ms（最低表示時間を過ぎた後）の 2 通りで確認する（it.each はパラメータ化テスト。JUnit の @ParameterizedTest 相当）。
  //   1. 2 個完了の時点では settled が 2 個の表示
  //   2. 1 個でもキャンセルが来たら、その場で表示を空にする（残りのキャンセルを待たない）
  //   3. 時間を進めても再表示されず、全描画フレームを通して「5 個すべて完了」の表示が一度も出ていない
  //      （frames に描画ごとの settled 数を記録し、5 を含まないことで確認）
  //   4. その後に始まる別バッチは通常どおり表示される
  it.each([300, 2000])('clears a cancelled 2/5 batch immediately at %s ms without a completed frame', async (elapsed) => {
    const frames: number[] = [];
    const { result } = await renderHook(() => {
      const hooks = useHookDisplayState();
      frames.push(hooks.filter((hook) => hook.settled).length);
      return hooks;
    });
    for (let hookIndex = 1; hookIndex <= 5; hookIndex++) {
      start({ hookIndex, totalHooks: 5 });
    }
    advance(elapsed);
    end({ hookIndex: 1 });
    end({ hookIndex: 2 });
    expect(result.current.filter((hook) => hook.settled)).toHaveLength(2);
    for (let hookIndex = 3; hookIndex <= 5; hookIndex++) {
      end({ hookIndex, success: false, cancelled: true });
      expect(result.current).toEqual([]);
    }
    advance(MIN_DISPLAY_MS + LINGER_MS);
    expect(result.current).toEqual([]);
    expect(frames).not.toContain(5);
    start({ batchId: 'next', hookIndex: 1 });
    advance(DEBOUNCE_MS + 1);
    expect(result.current).toHaveLength(1);
    expect(result.current[0].settled).toBe(false);
  });

  // 【補足】キャンセル済みのバッチ b1 は、後からフック 2 が始まってデバウンス時間を過ぎても表示されないこと、
  // かつ、そのキャンセル処理が別の実行中バッチ 'other'（total 1）の表示を消さないことを確認する。
  it('does not reveal a cancelled batch after debounce or hide another running batch', async () => {
    const { result } = await renderHook(() => useHookDisplayState());
    start({ batchId: 'other', hookIndex: 1 });
    advance(DEBOUNCE_MS + 1);
    start({ hookIndex: 1, totalHooks: 2 });
    end({ hookIndex: 1, success: false, cancelled: true });
    start({ hookIndex: 2, totalHooks: 2 });
    advance(DEBOUNCE_MS + 1);
    expect(result.current).toHaveLength(1);
    expect(result.current[0].total).toBe(1);
    end({ hookIndex: 2, success: false, cancelled: true });
    advance(MIN_DISPLAY_MS + LINGER_MS);
    expect(result.current).toHaveLength(1);
  });

  // 【補足】初期状態は空配列。
  it('initializes with no hooks', async () => {
    const { result } = await renderHook(() => useHookDisplayState());
    expect(result.current).toEqual([]);
  });

  // 【補足】開始直後は表示せず、200ms を過ぎて初めて表示されること。表示内容（ActiveHook）の全フィールドも確認する。
  it('shows a batch only after the debounce expires', async () => {
    const { result } = await renderHook(() => useHookDisplayState());
    vi.setSystemTime(1_000_000);

    start({ hookIndex: 1, statusMessage: 'Checking' });
    expect(result.current).toHaveLength(0);

    advance(DEBOUNCE_MS + 1);
    expect(result.current).toEqual([
      {
        eventName: 'PreToolUse',
        index: 1,
        total: 1,
        statusMessage: 'Checking',
        settled: false,
        batchStartedAt: 1_000_000,
        batchEndedAt: undefined,
      },
    ]);
  });

  // 【補足】100ms で終わったバッチは一度も表示されないこと（短いフックが毎回一瞬だけ光るのを防ぐ）。
  it('never shows a batch that finishes within the debounce window', async () => {
    const { result } = await renderHook(() => useHookDisplayState());

    start({ hookIndex: 1 });
    advance(100);
    end({ hookIndex: 1 });
    advance(DEBOUNCE_MS + MIN_DISPLAY_MS + LINGER_MS);

    expect(result.current).toHaveLength(0);
  });

  // 【補足】並列に走る 3 個のフックは、終わったものから順に settled（完了）になり、全部終わっても
  // 最低表示時間（1500ms）＋余韻（600ms）の間は表示が残り、その後に消えることを確認する。
  it('keeps a parallel batch visible until its last hook ends', async () => {
    const { result } = await renderHook(() => useHookDisplayState());

    start({ hookIndex: 1, totalHooks: 3 });
    start({ hookIndex: 2, totalHooks: 3 });
    start({ hookIndex: 3, totalHooks: 3 });
    advance(DEBOUNCE_MS + 1);
    expect(result.current).toHaveLength(3);

    end({ hookIndex: 2 });
    expect(result.current.map((h) => h.settled)).toEqual([false, true, false]);

    end({ hookIndex: 1 });
    end({ hookIndex: 3 });
    // Finished, but held for the minimum display time.
    // 処理は完了していますが、最低表示時間までは表示を維持します。
    expect(result.current.map((h) => h.settled)).toEqual([true, true, true]);

    advance(MIN_DISPLAY_MS);
    expect(result.current).toHaveLength(3);
    advance(LINGER_MS + 1);
    expect(result.current).toEqual([]);
  });

  // 【補足】順番に実行されるフック（1 個ずつ開始・終了）でも、「何個中何個目か」の total はイベントの totalHooks を
  // 使うこと（まだ始まっていないフックも分母に数える）。完了済みの 1 個目と実行中の 2 個目が並んで表示される。
  it('takes the total from the payload for a sequential batch', async () => {
    const { result } = await renderHook(() => useHookDisplayState());

    start({ hookIndex: 1, totalHooks: 3 });
    advance(DEBOUNCE_MS + 1);
    expect(result.current).toEqual([
      expect.objectContaining({ index: 1, total: 3, settled: false }),
    ]);

    end({ hookIndex: 1 });
    start({ hookIndex: 2, totalHooks: 3, statusMessage: 'Linting' });
    expect(result.current).toEqual([
      expect.objectContaining({ index: 1, settled: true }),
      expect.objectContaining({
        index: 2,
        statusMessage: 'Linting',
        settled: false,
      }),
    ]);
  });

  // 【補足】デバウンスはフック単位ではなくバッチ単位。150ms のフックが 2 個続くと、個々は 200ms 未満でも
  // バッチとしては 300ms 経過しているので表示されることを確認する。
  it('debounces per batch, so short sequential hooks still show', async () => {
    const { result } = await renderHook(() => useHookDisplayState());

    start({ hookIndex: 1, totalHooks: 3 });
    advance(150);
    end({ hookIndex: 1 });
    start({ hookIndex: 2, totalHooks: 3 });
    advance(150);

    expect(result.current).toHaveLength(2);
  });

  // 【補足】サブエージェント内で走るフック（agentId 付き）はメインのステータス行に出さないこと。
  // 開始を無視したバッチの終了イベントが来ても例外にならないことも確認する。
  it('ignores hooks that run inside a subagent', async () => {
    const { result } = await renderHook(() => useHookDisplayState());

    start({ hookIndex: 1, agentId: 'agent-1' });
    advance(DEBOUNCE_MS + 1);
    expect(result.current).toEqual([]);

    expect(() => end({ hookIndex: 1, agentId: 'agent-1' })).not.toThrow();
    expect(result.current).toEqual([]);
  });

  // 【補足】同じフックの終了イベントの重複や、存在しない batchId の終了イベントは無視されること。
  // 重複を数えてしまうと、2 個中 1 個しか終わっていないのに「全部完了」と誤判定してしまう。
  it('treats duplicate and unknown end events as no-ops', async () => {
    const { result } = await renderHook(() => useHookDisplayState());

    start({ hookIndex: 1, totalHooks: 2 });
    start({ hookIndex: 2, totalHooks: 2 });
    advance(DEBOUNCE_MS + 1);

    end({ hookIndex: 1 });
    end({ hookIndex: 1 });
    end({ hookIndex: 1, batchId: 'unknown' });
    advance(MIN_DISPLAY_MS + LINGER_MS);

    expect(result.current.map((h) => h.settled)).toEqual([true, false]);
  });

  // 【補足】実行中のバッチが複数あるときは最新（newer）を表示し、それが完了したら、まだ実行中の古いバッチ（older）の
  // 表示に戻ることを確認する。
  it('shows the newest batch and falls back to an older running one', async () => {
    const { result } = await renderHook(() => useHookDisplayState());

    start({ batchId: 'older', eventName: 'PreToolUse', hookIndex: 1 });
    advance(DEBOUNCE_MS + 1);
    start({
      batchId: 'newer',
      eventName: 'PostToolUse',
      hookIndex: 1,
      totalHooks: 2,
    });
    start({
      batchId: 'newer',
      eventName: 'PostToolUse',
      hookIndex: 2,
      totalHooks: 2,
    });
    advance(DEBOUNCE_MS + 1);
    expect(result.current[0].eventName).toBe('PostToolUse');

    end({ batchId: 'newer', hookIndex: 1 });
    end({ batchId: 'newer', hookIndex: 2 });
    // The finished batch is still inside its minimum display window, but it
    // must not hide the older batch that is still running.
    // 完了したバッチはまだ最低表示時間内ですが、動作中の古いバッチも表示し続ける必要があります。
    expect(result.current).toEqual([
      expect.objectContaining({ eventName: 'PreToolUse', settled: false }),
    ]);
  });

  // 【補足】同じイベント名（Stop）のフックが続けて発火しても、batchId が違えば別バッチとして扱うこと。
  // 1 つ目のバッチの削除タイマーが、イベント名だけを見て 2 つ目まで消してしまう不具合を防ぐ回帰テスト。
  it('keeps separate batches apart when the same event fires again', async () => {
    const { result } = await renderHook(() => useHookDisplayState());

    start({ batchId: 'stop-1', eventName: 'Stop', hookIndex: 1 });
    advance(DEBOUNCE_MS + 1);
    end({ batchId: 'stop-1', eventName: 'Stop', hookIndex: 1 });

    start({ batchId: 'stop-2', eventName: 'Stop', hookIndex: 1 });
    advance(DEBOUNCE_MS + 1);
    expect(result.current).toEqual([
      expect.objectContaining({ eventName: 'Stop', settled: false }),
    ]);

    // The first batch's removal timer must not take the second one with it.
    // 最初のバッチを表示から外すタイマーが、2番目のバッチまで外さないことを確認します。
    advance(MIN_DISPLAY_MS + LINGER_MS);
    expect(result.current).toEqual([
      expect.objectContaining({ eventName: 'Stop', settled: false }),
    ]);
  });

  // 【補足】経過時間表示（useHookElapsedTime に渡す値）の検証。順番に走るフックのバッチでは、
  // 開始時刻 = 最初のフック開始（1_000_000）、終了時刻 = 最後のフック終了（1_002_500）になること。
  // 表示開始（200ms 時点）から 2300ms 経っており最低表示時間は過ぎているので、すぐ余韻（LINGER_MS）に入り、
  // その間も終了時刻が保たれ、600ms ちょうどで空になることまで確認する。
  it('times serial hooks from the first start through the last end', async () => {
    const { result, unmount } = await renderHook(() => useHookDisplayState());
    vi.setSystemTime(1_000_000);

    start({ hookIndex: 1, totalHooks: 2 });
    advance(1100);
    end({ hookIndex: 1 });
    advance(500);
    start({ hookIndex: 2, totalHooks: 2 });
    expect(result.current.every((h) => h.batchStartedAt === 1_000_000)).toBe(
      true,
    );
    expect(result.current[0].batchEndedAt).toBeUndefined();

    advance(900);
    end({ hookIndex: 2 });
    expect(result.current).toEqual([
      expect.objectContaining({
        batchStartedAt: 1_000_000,
        batchEndedAt: 1_002_500,
        settled: true,
      }),
      expect.objectContaining({
        batchStartedAt: 1_000_000,
        batchEndedAt: 1_002_500,
        settled: true,
      }),
    ]);
    advance(LINGER_MS - 1);
    expect(result.current[0].batchEndedAt).toBe(1_002_500);
    advance(1);
    expect(result.current).toEqual([]);
    unmount();
  });

  // 【補足】並列バッチでは、一部のフックが終わっただけでは batchEndedAt は未設定のまま（まだ実行中）で、
  // 最後のフックが終わった時刻（1_000_500）で固定され、その後の最低表示時間中も変わらないことを確認する。
  it('freezes a parallel batch at its final end during the minimum hold', async () => {
    const { result, unmount } = await renderHook(() => useHookDisplayState());
    vi.setSystemTime(1_000_000);

    start({ hookIndex: 1, totalHooks: 2 });
    advance(100);
    start({ hookIndex: 2, totalHooks: 2 });
    advance(200);
    end({ hookIndex: 1 });
    expect(result.current[0].batchEndedAt).toBeUndefined();
    advance(200);
    end({ hookIndex: 2 });
    expect(result.current[0]).toMatchObject({
      batchStartedAt: 1_000_000,
      batchEndedAt: 1_000_500,
    });
    advance(1400);
    expect(result.current[0].batchEndedAt).toBe(1_000_500);
    unmount();
  });

  // 【補足】新しいバッチ表示中は経過時間の起点がそのバッチの開始時刻（1_000_300）になり、それが終わって古いバッチの
  // 表示に戻ったら、起点も古いバッチの開始時刻（1_000_000）に戻ることを確認する。
  it('restores the older running batch timing and resets for a new batch', async () => {
    const { result, unmount } = await renderHook(() => useHookDisplayState());
    vi.setSystemTime(1_000_000);

    start({ batchId: 'older', hookIndex: 1 });
    advance(300);
    start({ batchId: 'newer', hookIndex: 1 });
    advance(300);
    expect(result.current[0].batchStartedAt).toBe(1_000_300);
    end({ batchId: 'newer', hookIndex: 1 });
    expect(result.current[0]).toMatchObject({
      batchStartedAt: 1_000_000,
      settled: false,
    });
    expect(result.current[0].batchEndedAt).toBeUndefined();
    unmount();
  });

  // 【補足】アンマウント時にデバウンス・削除・余韻のタイマーがすべて解除されること。
  // 残っていると、破棄済みコンポーネントへの setState や不要な処理が後から走ってしまう。
  it('clears every timer on unmount', async () => {
    const { unmount } = await renderHook(() => useHookDisplayState());
    const timersBefore = vi.getTimerCount();

    start({ hookIndex: 1, totalHooks: 2 });
    start({ batchId: 'b2', hookIndex: 1 });
    advance(DEBOUNCE_MS + 1);
    end({ batchId: 'b2', hookIndex: 1 });
    expect(vi.getTimerCount()).toBeGreaterThan(timersBefore);

    unmount();
    expect(vi.getTimerCount()).toBe(timersBefore);
  });
});
