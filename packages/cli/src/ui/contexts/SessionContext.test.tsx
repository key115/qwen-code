/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { type MutableRefObject } from 'react';
import { render } from 'ink-testing-library';
import { renderHook } from '@testing-library/react';
import { act } from 'react-dom/test-utils';
import type { SessionMetrics } from './SessionContext.js';
import { SessionStatsProvider, useSessionStats } from './SessionContext.js';
import { describe, it, expect, vi } from 'vitest';
import { uiTelemetryService } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: SessionContext.tsx の SessionStatsProvider / useSessionStats の単体テスト。
// SessionStatsProvider は core の uiTelemetryService（API 呼び出し回数・トークン数・ツール結果などを
// 集計するシングルトン）の 'update' イベントを購読し、/stats 表示（StatsDisplay.tsx 等）用の状態に変換する。
// 主な検証観点:
//   1. 初期状態と 'update' イベントによる更新、値が同じなら再レンダリングしないこと
//   2. sessionId 指定時はそのセッション専用の集計を読むこと
//   3. セッション開始時刻（会話の「時計」）が /resume・リプレイ復元・新しい run 開始で正しく扱われること
//   4. プロンプト ID 発行用カウンターと、ユーザーに見える Prompts 統計が分離されていること
// uiTelemetryService は実物（モックしない）を使うため、各テストで reset() して状態の持ち越しを防いでいる。

/**
 * A test harness component that uses the hook and exposes the context value
 * via a mutable ref. This allows us to interact with the context's functions
 * and assert against its state directly in our tests.
 *
 * 日本語
 * フックを使い、書き換え可能な ref を通してコンテキストの値を公開するテスト用コンポーネント。コンテキストの関数を呼んで、その状態をテストから直接検証できるようにする。
 */
const TestHarness = ({
  contextRef,
}: {
  contextRef: MutableRefObject<ReturnType<typeof useSessionStats> | undefined>;
}) => {
  contextRef.current = useSessionStats();
  return null;
};

describe('SessionStatsContext', () => {
  // 【補足】Provider 直下の初期状態: 開始時刻が Date で、モデル別メトリクスが空であること。
  it('should provide the correct initial state', () => {
    const contextRef: MutableRefObject<
      ReturnType<typeof useSessionStats> | undefined
    > = { current: undefined };

    render(
      <SessionStatsProvider>
        <TestHarness contextRef={contextRef} />
      </SessionStatsProvider>,
    );

    const stats = contextRef.current?.stats;

    expect(stats?.sessionStartTime).toBeInstanceOf(Date);
    expect(stats?.metrics).toBeDefined();
    expect(stats?.metrics.models).toEqual({});
  });

  // 【補足】uiTelemetryService が 'update' イベントを emit すると、Context の metrics と
  // lastPromptTokenCount（直近プロンプトのトークン数）が反映されることを確認する。
  // newMetrics は SessionMetrics 型の全フィールドを埋めたサンプル値。
  it('should update metrics when the uiTelemetryService emits an update', () => {
    const contextRef: MutableRefObject<
      ReturnType<typeof useSessionStats> | undefined
    > = { current: undefined };

    render(
      <SessionStatsProvider>
        <TestHarness contextRef={contextRef} />
      </SessionStatsProvider>,
    );

    const newMetrics: SessionMetrics = {
      models: {
        'gemini-pro': {
          api: {
            totalRequests: 1,
            totalErrors: 0,
            totalLatencyMs: 123,
          },
          tokens: {
            prompt: 100,
            candidates: 200,
            total: 300,
            cached: 50,
            thoughts: 20,
          },
          bySource: {},
        },
      },
      tools: {
        totalCalls: 1,
        totalSuccess: 1,
        totalFail: 0,
        totalDurationMs: 456,
        totalDecisions: {
          accept: 1,
          reject: 0,
          modify: 0,
          auto_accept: 0,
        },
        byName: {
          'test-tool': {
            count: 1,
            success: 1,
            fail: 0,
            durationMs: 456,
            decisions: {
              accept: 1,
              reject: 0,
              modify: 0,
              auto_accept: 0,
            },
          },
        },
      },
      files: {
        totalLinesAdded: 0,
        totalLinesRemoved: 0,
      },
    };

    act(() => {
      uiTelemetryService.emit('update', {
        metrics: newMetrics,
        lastPromptTokenCount: 100,
      });
    });

    const stats = contextRef.current?.stats;
    expect(stats?.metrics).toEqual(newMetrics);
    expect(stats?.lastPromptTokenCount).toBe(100);
  });

  // 【補足】同じ内容の 'update' が来ても再レンダリングしない（前回の state をそのまま返す）ことを、
  // 描画回数 renderCount で確認する。テレメトリーはツール実行のたびに頻繁に発火するため、
  // 値の深い比較（areMetricsEqual）で無駄な再描画を抑えるのが目的。
  // 期待値: 初回描画 1 → 新しい値で 2 → 同じ値なので 2 のまま → 値が変わって 3。
  it('should not update metrics if the data is the same', () => {
    const contextRef: MutableRefObject<
      ReturnType<typeof useSessionStats> | undefined
    > = { current: undefined };

    let renderCount = 0;
    const CountingTestHarness = () => {
      contextRef.current = useSessionStats();
      renderCount++;
      return null;
    };

    render(
      <SessionStatsProvider>
        <CountingTestHarness />
      </SessionStatsProvider>,
    );

    expect(renderCount).toBe(1);

    const metrics: SessionMetrics = {
      models: {
        'gemini-pro': {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: {
            prompt: 10,
            candidates: 20,
            total: 30,
            cached: 0,
            thoughts: 0,
          },
          bySource: {},
        },
      },
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
        byName: {},
      },
      files: {
        totalLinesAdded: 0,
        totalLinesRemoved: 0,
      },
    };

    act(() => {
      uiTelemetryService.emit('update', { metrics, lastPromptTokenCount: 10 });
    });

    expect(renderCount).toBe(2);

    act(() => {
      uiTelemetryService.emit('update', { metrics, lastPromptTokenCount: 10 });
    });

    expect(renderCount).toBe(2);

    const newMetrics = {
      ...metrics,
      models: {
        'gemini-pro': {
          api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 200 },
          tokens: {
            prompt: 20,
            candidates: 40,
            total: 60,
            cached: 0,
            thoughts: 0,
          },
          bySource: {},
        },
      },
    };
    act(() => {
      uiTelemetryService.emit('update', {
        metrics: newMetrics,
        lastPromptTokenCount: 20,
      });
    });

    expect(renderCount).toBe(3);
  });

  // 【補足】sessionId を渡した Provider は、そのセッション専用の集計（getMetricsForSession）を表示に使い、
  // 他セッション（session-b）のスキル呼び出しが混ざらないことを確認する。
  it('should read metrics for the provided session id', () => {
    uiTelemetryService.reset();
    const contextRef: MutableRefObject<
      ReturnType<typeof useSessionStats> | undefined
    > = { current: undefined };

    uiTelemetryService.recordSkillInvocation('review', true, 'session-a');
    uiTelemetryService.recordSkillInvocation('testing', true, 'session-b');

    render(
      <SessionStatsProvider sessionId="session-a">
        <TestHarness contextRef={contextRef} />
      </SessionStatsProvider>,
    );

    expect(contextRef.current?.stats.metrics.skills).toEqual({
      totalCalls: 1,
      totalSuccess: 1,
      totalFail: 0,
      byName: {
        review: { count: 1, success: 1, fail: 0 },
      },
    });

    uiTelemetryService.reset();
  });

  // 【補足】「会話の時計」（セッション開始時刻）の保持を確認する。resetLiveMetrics() で実行中の集計を
  // リセットし startNewSession() でセッションを切り替えても、開始時刻は最初の会話開始時刻のまま残る。
  // vi.useFakeTimers() / setSystemTime() で現在時刻を固定し、時刻が進んだ状況を再現している。
  it('preserves the conversation clock when a new run starts', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-05T00:00:00Z'));
    uiTelemetryService.reset();
    const { result, unmount } = renderHook(() => useSessionStats(), {
      wrapper: SessionStatsProvider,
    });
    const sessionStart = uiTelemetryService.getSessionStartTime();

    try {
      vi.setSystemTime(new Date('2026-06-05T00:01:00Z'));
      act(() => {
        uiTelemetryService.resetLiveMetrics();
        result.current.startNewSession('resumed');
      });

      expect(result.current.stats.sessionStartTime).toEqual(sessionStart);
      expect(result.current.stats.sessionId).toBe('resumed');
    } finally {
      unmount();
      vi.useRealTimers();
      uiTelemetryService.reset();
    }
  });

  // 【補足】購読（uiTelemetryService.on）を始める瞬間に開始時刻が書き換わる競合ケースを再現する。
  // spyOn で on() に割り込み、'update' 購読の登録直前に restoredClock を設定する。
  // Provider が購読後に現在値を取り直す（useEffect 内の初回 handleUpdate）ことで、
  // この取りこぼしが起きないことを確認する。
  it('captures a clock that binds during the subscription setup', () => {
    const sessionId = 'target-session';
    const firstClock = new Date('2026-06-05T00:00:00Z');
    const restoredClock = new Date('2026-06-04T20:00:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(firstClock);
    uiTelemetryService.reset();
    uiTelemetryService.setSessionStartTime(firstClock, sessionId);
    const subscribe = uiTelemetryService.on.bind(uiTelemetryService);
    const subscription = vi
      .spyOn(uiTelemetryService, 'on')
      .mockImplementation((event, listener) => {
        if (event === 'update') {
          uiTelemetryService.setSessionStartTime(restoredClock, sessionId);
        }
        return subscribe(event, listener);
      });
    try {
      const { result, unmount } = renderHook(() => useSessionStats(), {
        wrapper: ({ children }) => (
          <SessionStatsProvider sessionId={sessionId}>
            {children}
          </SessionStatsProvider>
        ),
      });
      expect(result.current.stats.sessionStartTime).toEqual(restoredClock);
      unmount();
    } finally {
      subscription.mockRestore();
      uiTelemetryService.reset();
      vi.useRealTimers();
    }
  });

  // 【補足】初回描画の後で setSessionStartTime() により復元された開始時刻（/resume 時など）に
  // Context が追従すること、かつ run の開始時刻（getRunStartTime）は変わらないことを確認する。
  it('follows a restored conversation clock bound after the initial render', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-05T00:00:00Z'));
    uiTelemetryService.reset();
    const { result, unmount } = renderHook(() => useSessionStats(), {
      wrapper: SessionStatsProvider,
    });
    const restored = new Date('2026-06-04T20:00:00Z');
    const runStart = uiTelemetryService.getRunStartTime();
    try {
      vi.setSystemTime(new Date('2026-06-05T00:01:00Z'));
      act(() => {
        uiTelemetryService.setSessionStartTime(restored);
      });

      expect(result.current.stats.sessionStartTime).toEqual(restored);
      expect(uiTelemetryService.getRunStartTime()).toEqual(runStart);
    } finally {
      unmount();
      vi.useRealTimers();
      uiTelemetryService.reset();
    }
  });

  // 【補足】uiTelemetryService.reset() による時計リセット（新しい開始時刻とメトリクスの通知）に
  // Context が追従し、古い開始時刻が残らないことを確認する。
  it('follows the clock reset emitted with fresh metrics', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-05T00:00:00Z'));
    uiTelemetryService.reset();
    const { result, unmount } = renderHook(() => useSessionStats(), {
      wrapper: SessionStatsProvider,
    });
    const previousClock = result.current.stats.sessionStartTime;
    try {
      vi.setSystemTime(new Date('2026-06-05T00:01:00Z'));
      act(() => {
        uiTelemetryService.reset();
      });

      expect(result.current.stats.sessionStartTime).not.toEqual(previousClock);
      expect(result.current.stats.sessionStartTime).toEqual(
        uiTelemetryService.getSessionStartTime(),
      );
    } finally {
      unmount();
      vi.useRealTimers();
      uiTelemetryService.reset();
    }
  });

  // 【補足】uiTelemetryService はメトリクスオブジェクトをその場で書き換える（mutate）ことがある。
  // 参照が同じでも、Provider が深いコピーと値比較をしていれば変化を検出して再レンダリングできることを確認する。
  it('should update when skill metrics are mutated in place', () => {
    uiTelemetryService.reset();
    const contextRef: MutableRefObject<
      ReturnType<typeof useSessionStats> | undefined
    > = { current: undefined };

    let renderCount = 0;
    const CountingTestHarness = () => {
      contextRef.current = useSessionStats();
      renderCount++;
      return null;
    };

    render(
      <SessionStatsProvider sessionId="session-a">
        <CountingTestHarness />
      </SessionStatsProvider>,
    );
    const initialRenderCount = renderCount;

    act(() => {
      uiTelemetryService.recordSkillInvocation('review', true, 'session-a');
    });

    expect(renderCount).toBeGreaterThan(initialRenderCount);
    expect(contextRef.current?.stats.metrics.skills).toEqual({
      totalCalls: 1,
      totalSuccess: 1,
      totalFail: 0,
      byName: {
        review: { count: 1, success: 1, fail: 0 },
      },
    });

    uiTelemetryService.reset();
  });

  // 【補足】生成速度メトリクス（generation: 最初のトークンまでの時間 TTFT など）でも同様に、
  // 同じオブジェクトを書き換えて emit した変化が検出されることを確認する。
  it('should update when generation metrics are mutated in place', () => {
    uiTelemetryService.reset();
    const contextRef: MutableRefObject<
      ReturnType<typeof useSessionStats> | undefined
    > = { current: undefined };

    let renderCount = 0;
    const CountingTestHarness = () => {
      contextRef.current = useSessionStats();
      renderCount++;
      return null;
    };

    render(
      <SessionStatsProvider>
        <CountingTestHarness />
      </SessionStatsProvider>,
    );

    const metrics = uiTelemetryService.getMetrics();
    metrics.generation = {
      timedRequests: 1,
      totalTtftMs: 100,
      totalGenerationDurationMs: 400,
      totalThroughputOutputTokens: 20,
      totalTimedGenerationDurationMs: 400,
      totalOutputSpeedTokens: 20,
      totalOutputSpeedDurationMs: 500,
      last: {
        model: 'qwen3-coder',
        ttftMs: 100,
        generationDurationMs: 400,
        outputTokens: 20,
      },
    };

    act(() => {
      uiTelemetryService.emit('update', {
        metrics,
        lastPromptTokenCount: 0,
      });
    });
    const afterFirstUpdate = renderCount;

    metrics.generation.last!.ttftMs = 150;
    metrics.generation.totalTtftMs = 150;
    act(() => {
      uiTelemetryService.emit('update', {
        metrics,
        lastPromptTokenCount: 0,
      });
    });

    expect(renderCount).toBeGreaterThan(afterFirstUpdate);
    expect(contextRef.current?.stats.metrics.generation?.last?.ttftMs).toBe(
      150,
    );

    uiTelemetryService.reset();
  });

  // 【補足】課金対象出力トークン（billableOutputTokens）について、合計値や発生源別内訳（bySource）だけが
  // 変わった場合も更新されること、そして Context が保持する値がコピーであり、
  // 元オブジェクトを後から書き換えても以前の state（previous）が変化しないことを確認する。
  it('copies billing and updates when only the total or source attribution changes', () => {
    uiTelemetryService.reset();
    const { result, unmount } = renderHook(() => useSessionStats(), {
      wrapper: SessionStatsProvider,
    });
    const metrics = uiTelemetryService.getMetrics();
    metrics.billableOutputTokens = {
      model: { total: 20, bySource: { main: 20 } },
    };
    const emit = () =>
      act(() => {
        uiTelemetryService.emit('update', { metrics, lastPromptTokenCount: 0 });
      });
    emit();
    const previous = result.current.stats.metrics.billableOutputTokens;
    metrics.billableOutputTokens.model.total = 30;
    emit();
    expect(result.current.stats.metrics.billableOutputTokens?.model.total).toBe(
      30,
    );
    expect(previous?.model.total).toBe(20);
    metrics.billableOutputTokens.model.bySource.main = 0;
    metrics.billableOutputTokens.model.bySource.researcher = 30;
    emit();
    expect(
      result.current.stats.metrics.billableOutputTokens?.model.bySource,
    ).toEqual({
      main: 0,
      researcher: 30,
    });
    expect(previous?.model.bySource).toEqual({ main: 20 });
    unmount();
    uiTelemetryService.reset();
  });

  // 【補足】promptCount（プロンプト ID を一意にするための発行カウンター）と
  // userPromptCount（画面の Prompts 統計）が独立して増えることを確認する。
  // startNewPrompt() は hooks/use-llm-stream.ts から ID 発行のたびに、recordUserPrompt() はユーザー入力時に呼ばれる。
  it('decouples the mint counter from the user-visible Prompts statistic (R9-5)', () => {
    const { result, unmount } = renderHook(() => useSessionStats(), {
      wrapper: SessionStatsProvider,
    });
    expect(result.current.stats.promptCount).toBe(0);
    expect(result.current.stats.userPromptCount).toBe(0);

    // A background mint (notification/goal/retry) advances only the mint
    // counter, so the next minted id is unique without inflating the statistic.
    //
    // 日本語
    // バックグラウンドでの ID 発行（通知・ゴール・リトライ）は発行カウンターだけを進める。
    // これにより次の ID は一意になりつつ、ユーザー向け統計は水増しされない。
    act(() => {
      result.current.startNewPrompt();
    });
    expect(result.current.stats.promptCount).toBe(1);
    expect(result.current.stats.userPromptCount).toBe(0);

    // A user-initiated turn advances both counters.
    // ユーザーが始めたターンは両方のカウンターを進める。
    act(() => {
      result.current.startNewPrompt();
      result.current.recordUserPrompt();
    });
    expect(result.current.stats.promptCount).toBe(2);
    expect(result.current.stats.userPromptCount).toBe(1);

    // recordUserPrompt alone advances only the user statistic.
    // recordUserPrompt 単独ではユーザー向け統計だけが進む。
    act(() => {
      result.current.recordUserPrompt();
    });
    expect(result.current.stats.promptCount).toBe(2);
    expect(result.current.stats.userPromptCount).toBe(2);
    unmount();
  });

  // 【補足】/resume で再開したとき seedPromptCount(発行カウンター初期値, ユーザーターン数) が
  // 2 つのカウンターを別々に底上げすること、第 2 引数省略時は従来どおり両方に同じ値を使うことを確認する。
  it('seeds the visible Prompts statistic from the user-turn count on resume (S1)', () => {
    const { result, unmount } = renderHook(() => useSessionStats(), {
      wrapper: SessionStatsProvider,
    });
    // The mint-counter seed (10) can exceed the user-turn count (3) when
    // background mints claimed higher ids; the visible statistic must resume
    // from the user-turn count, not the mint seed.
    //
    // 日本語
    // バックグラウンドの ID 発行が大きい ID を使っていた場合、発行カウンターの初期値（10）は
    // ユーザーターン数（3）を上回り得る。表示用の統計は発行カウンターではなくユーザーターン数から再開すべき。
    act(() => {
      result.current.seedPromptCount(10, 3);
    });
    expect(result.current.stats.promptCount).toBe(10);
    expect(result.current.stats.userPromptCount).toBe(3);
    // Without an explicit user seed the legacy single-seed behavior holds.
    // ユーザー用の初期値を明示しなければ、従来の「1 つの値で両方を初期化する」挙動のままになる。
    act(() => {
      result.current.seedPromptCount(12);
    });
    expect(result.current.stats.promptCount).toBe(12);
    expect(result.current.stats.userPromptCount).toBe(12);
    unmount();
  });

  // 【補足】別セッション（target-session）の開始時刻が復元されても、表示中のセッション（old-session）の
  // state は一切変わらない（同一参照のまま）こと、そして startNewSession('target-session') で切り替えた
  // 瞬間に、開始時刻とメトリクスがそろって切り替わる（途中の混在状態が見えない）ことを確認する。
  it('commits a restored clock atomically with the target session switch', () => {
    uiTelemetryService.reset();
    const { result, unmount } = renderHook(() => useSessionStats(), {
      wrapper: ({ children }) => (
        <SessionStatsProvider sessionId="old-session">
          {children}
        </SessionStatsProvider>
      ),
    });
    act(() => {
      uiTelemetryService.recordSkillInvocation('old', true, 'old-session');
      uiTelemetryService.recordSkillInvocation('new', true, 'target-session');
    });
    const oldState = result.current.stats;
    const restoredClock = new Date(
      oldState.sessionStartTime.getTime() - 60_000,
    );

    act(() => {
      uiTelemetryService.setSessionStartTime(restoredClock, 'target-session');
    });

    expect(result.current.stats).toBe(oldState);
    expect(result.current.stats.sessionId).toBe('old-session');
    expect(result.current.stats.metrics.skills?.byName).toEqual({
      old: { count: 1, success: 1, fail: 0 },
    });

    act(() => {
      uiTelemetryService.recordSkillInvocation(
        'old-again',
        true,
        'old-session',
      );
    });

    expect(result.current.stats.sessionId).toBe('old-session');
    expect(result.current.stats.sessionStartTime).toEqual(
      oldState.sessionStartTime,
    );
    expect(result.current.stats.metrics.skills?.byName).toEqual({
      old: { count: 1, success: 1, fail: 0 },
      'old-again': { count: 1, success: 1, fail: 0 },
    });

    act(() => {
      result.current.startNewSession('target-session');
    });

    expect(result.current.stats.sessionId).toBe('target-session');
    expect(result.current.stats.sessionStartTime).toEqual(restoredClock);
    expect(result.current.stats.metrics.skills?.byName).toEqual({
      new: { count: 1, success: 1, fail: 0 },
    });
    unmount();
    uiTelemetryService.reset();
  });

  // 【補足】1 つの act() 内で複数の時計更新イベントが続けて来たとき、各イベントの時点の開始時刻が
  // 使われることを確認する（後のイベントの時刻 targetClock が old-session に誤って適用されない）。
  it('captures each queued clock update at its event time', () => {
    uiTelemetryService.reset();
    const oldClock = new Date('2026-07-01T10:00:00.000Z');
    const targetClock = new Date('2026-07-02T10:00:00.000Z');
    const { result, unmount } = renderHook(() => useSessionStats(), {
      wrapper: ({ children }) => (
        <SessionStatsProvider sessionId="old-session">
          {children}
        </SessionStatsProvider>
      ),
    });
    act(() => {
      uiTelemetryService.recordSkillInvocation('old', true, 'old-session');
      uiTelemetryService.setSessionStartTime(oldClock, 'old-session');
      uiTelemetryService.setSessionStartTime(targetClock, 'target-session');
    });

    expect(result.current.stats.sessionId).toBe('old-session');
    expect(result.current.stats.sessionStartTime).toEqual(oldClock);
    expect(uiTelemetryService.getSessionStartTime()).toEqual(targetClock);

    act(() => {
      result.current.startNewSession('target-session');
    });
    expect(result.current.stats.sessionStartTime).toEqual(targetClock);
    unmount();
    uiTelemetryService.reset();
  });

  // 【補足】リプレイ用スナップショット（snapshotForReplay）からの復元（restoreFromReplaySnapshot）で、
  // 開始時刻とメトリクスがスナップショット時点に戻り、途中で放棄されたリプレイ中の記録
  // （abandoned-replay-only）が残らないことを確認する。
  it('applies the clock restored by a replay snapshot', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-01T00:00:00.000Z'));
    uiTelemetryService.reset();
    act(() => {
      uiTelemetryService.recordSkillInvocation(
        'snapshot-preserved',
        true,
        'old-session',
      );
    });
    const snapshot = uiTelemetryService.snapshotForReplay(
      'target-session',
      'old-session',
    );
    const { result, unmount } = renderHook(() => useSessionStats(), {
      wrapper: ({ children }) => (
        <SessionStatsProvider sessionId="old-session">
          {children}
        </SessionStatsProvider>
      ),
    });
    try {
      act(() => {
        uiTelemetryService.setSessionStartTime(
          new Date('2020-01-01T00:00:00.000Z'),
        );
        uiTelemetryService.recordSkillInvocation(
          'abandoned-replay-only',
          true,
          'old-session',
        );
      });
      expect(result.current.stats.sessionStartTime).toEqual(
        new Date('2020-01-01T00:00:00.000Z'),
      );
      act(() => {
        uiTelemetryService.restoreFromReplaySnapshot(snapshot);
      });
      expect(uiTelemetryService.getSessionStartTime()).toEqual(
        snapshot.sessionStartTime,
      );
      expect(result.current.stats.sessionStartTime).toEqual(
        snapshot.sessionStartTime,
      );
      expect(result.current.stats.metrics.skills?.byName).toEqual({
        'snapshot-preserved': { count: 1, success: 1, fail: 0 },
      });
    } finally {
      unmount();
      vi.useRealTimers();
      uiTelemetryService.reset();
    }
  });

  // 【補足】Provider の外で useSessionStats() を使うと分かりやすいエラーで失敗することを確認する。
  it('should throw an error when useSessionStats is used outside of a provider', () => {
    // Suppress console.error for this test since we expect an error
    // エラーが発生するのは想定どおりなので、このテストでは console.error の出力を抑制する
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      // Expect renderHook itself to throw when the hook is used outside a provider
      // Provider の外でフックを使ったとき、renderHook 自体が例外を投げることを期待する
      expect(() => {
        renderHook(() => useSessionStats());
      }).toThrow('useSessionStats must be used within a SessionStatsProvider');
    } finally {
      consoleSpy.mockRestore();
    }
  });
});
