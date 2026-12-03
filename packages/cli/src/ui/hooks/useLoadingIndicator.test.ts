/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useLoadingIndicator } from './useLoadingIndicator.js';
import { StreamingState } from '../types.js';
import * as i18n from '../../i18n/index.js';

// 【補足】このファイルの役割: useLoadingIndicator.ts（モデル応答中のローディング表示用に、経過時間・承認待ちの文言・
// タスク開始時点のトークン数／ストリーミング文字数（＝生成量表示の基準値 baseline）を計算するフック）のテスト。
// ストリーミング状態（Idle=待機、Responding=応答中、WaitingForConfirmation=ツール実行の承認待ち）の遷移ごとに、
// タイマーと基準値が正しくリセット・保持されるかを、偽タイマーで時間を進めて検証する。
// 呼び出し元は ui/AppContainer.tsx で、結果はフッター付近のローディング表示（経過秒数や生成トークン数）に使われる。
describe('useLoadingIndicator', () => {
  // 【補足】i18n の t() を「キーをそのまま返す」モックにして、翻訳ファイルに依存せず英語の文言で比較できるようにする。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(i18n, 't').mockImplementation((key) => key);
  });

  afterEach(() => {
    vi.useRealTimers(); // Restore real timers after each test（各テストの終了後に実際のタイマーへ戻します。）
    act(() => vi.runOnlyPendingTimers);
    vi.restoreAllMocks();
  });

  it('should initialize with default values when Idle', () => {
    const { result } = renderHook(() =>
      useLoadingIndicator(StreamingState.Idle),
    );
    expect(result.current.elapsedTime).toBe(0);
    expect(result.current.currentLoadingPhrase).toBeUndefined();
  });

  it('should track elapsed time without witty phrases when Responding', async () => {
    const { result } = renderHook(() =>
      useLoadingIndicator(StreamingState.Responding),
    );

    expect(result.current.elapsedTime).toBe(0);
    expect(result.current.currentLoadingPhrase).toBeUndefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_001);
    });

    expect(result.current.elapsedTime).toBe(15);
    expect(result.current.currentLoadingPhrase).toBeUndefined();
  });

  it('should show waiting phrase and retain elapsedTime when WaitingForConfirmation', async () => {
    const { result, rerender } = renderHook(
      ({ streamingState }) => useLoadingIndicator(streamingState),
      { initialProps: { streamingState: StreamingState.Responding } },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(result.current.elapsedTime).toBe(60);

    act(() => {
      rerender({ streamingState: StreamingState.WaitingForConfirmation });
    });

    expect(result.current.currentLoadingPhrase).toBe(
      'Waiting for user confirmation...',
    );
    expect(result.current.elapsedTime).toBe(60); // Elapsed time should be retained（経過時間が保持されるはずです。）

    // Timer should not advance further
    //
    // 日本語
    // タイマーはそれ以上進まないはずです。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(result.current.elapsedTime).toBe(60);
  });

  it('should reset elapsedTime and clear waiting phrase when transitioning from WaitingForConfirmation to Responding', async () => {
    const { result, rerender } = renderHook(
      ({ streamingState }) => useLoadingIndicator(streamingState),
      { initialProps: { streamingState: StreamingState.Responding } },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000); // 5s
    });
    expect(result.current.elapsedTime).toBe(5);

    act(() => {
      rerender({ streamingState: StreamingState.WaitingForConfirmation });
    });
    expect(result.current.elapsedTime).toBe(5);
    expect(result.current.currentLoadingPhrase).toBe(
      'Waiting for user confirmation...',
    );

    act(() => {
      rerender({ streamingState: StreamingState.Responding });
    });
    expect(result.current.elapsedTime).toBe(0); // Should reset （リセットされるはず）
    expect(result.current.currentLoadingPhrase).toBeUndefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(result.current.elapsedTime).toBe(1);
  });

  it('should reset timer and phrase when streamingState changes from Responding to Idle', async () => {
    const { result, rerender } = renderHook(
      ({ streamingState }) => useLoadingIndicator(streamingState),
      { initialProps: { streamingState: StreamingState.Responding } },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000); // 10s
    });
    expect(result.current.elapsedTime).toBe(10);

    act(() => {
      rerender({ streamingState: StreamingState.Idle });
    });

    expect(result.current.elapsedTime).toBe(0);
    expect(result.current.currentLoadingPhrase).toBeUndefined();

    // Timer should not advance
    // タイマーは進まないはず。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(result.current.elapsedTime).toBe(0);
  });

  // 【補足】ツール実行中は経過時間のタイマーが一時停止し、終了後に続きから数えること（2 秒 → 停止 → 3 秒）。
  // 表示する経過時間を「モデルが考えている時間」に近づけるための仕様。
  it('should pause elapsedTime while a tool is executing', async () => {
    const { result, rerender } = renderHook(
      ({ isToolExecuting }) =>
        useLoadingIndicator(StreamingState.Responding, 0, 0, isToolExecuting),
      { initialProps: { isToolExecuting: false } },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(result.current.elapsedTime).toBe(2);

    act(() => {
      rerender({ isToolExecuting: true });
    });
    expect(result.current.elapsedTime).toBe(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(result.current.elapsedTime).toBe(2);

    act(() => {
      rerender({ isToolExecuting: false });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(result.current.elapsedTime).toBe(3);
  });

  // 【補足】ツール実行中に増えたトークン数（0 → 8000）は基準値側にも加算され、表示上の生成量が増えないこと。
  // 基準値が動かないと「生成量 ÷ 経過時間」の速度表示が、停止中のタイマーに対して異常に大きくなってしまう。
  it('should exclude tokens produced while a tool is executing from the rate baseline', async () => {
    const { result, rerender } = renderHook(
      ({ currentCandidatesTokens, currentStreamingChars, isToolExecuting }) =>
        useLoadingIndicator(
          StreamingState.Responding,
          currentCandidatesTokens,
          currentStreamingChars,
          isToolExecuting,
        ),
      {
        initialProps: {
          currentCandidatesTokens: 0,
          currentStreamingChars: 400,
          isToolExecuting: false,
        },
      },
    );

    expect(result.current.taskStartTokens).toBe(0);
    expect(result.current.taskStartStreamingChars).toBe(400);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      rerender({
        currentCandidatesTokens: 0,
        currentStreamingChars: 400,
        isToolExecuting: true,
      });
    });

    await act(async () => {
      rerender({
        currentCandidatesTokens: 8000,
        currentStreamingChars: 400,
        isToolExecuting: true,
      });
    });

    expect(result.current.taskStartTokens).toBe(8000);
    expect(result.current.taskStartStreamingChars).toBe(400);
    expect(result.current.elapsedTime).toBe(1);
  });

  // 【補足】複数回のツール実行をまたいだ基準値の計算を検証する。具体例:
  //   1. 開始時の基準値: トークン 100 / 文字 400
  //   2. 1 回目のツール実行中に 100→5000 / 400→2400 → 基準値も 5000 / 2400 へ（増分をすべて加算）
  //   3. ツール外で 6000 / 2800 まで増加 → 基準値は 5000 / 2400 のまま（これは本来の生成量）
  //   4. 2 回目のツール実行中に 6000→12000 / 2800→6800 → 基準値 5000+6000=11000 / 2400+4000=6400
  it('should track rate baseline across multiple tool-execution pauses', async () => {
    const { result, rerender } = renderHook(
      ({ currentCandidatesTokens, currentStreamingChars, isToolExecuting }) =>
        useLoadingIndicator(
          StreamingState.Responding,
          currentCandidatesTokens,
          currentStreamingChars,
          isToolExecuting,
        ),
      {
        initialProps: {
          currentCandidatesTokens: 100,
          currentStreamingChars: 400,
          isToolExecuting: false,
        },
      },
    );

    expect(result.current.taskStartTokens).toBe(100);
    expect(result.current.taskStartStreamingChars).toBe(400);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      rerender({
        currentCandidatesTokens: 100,
        currentStreamingChars: 400,
        isToolExecuting: true,
      });
    });

    await act(async () => {
      rerender({
        currentCandidatesTokens: 5000,
        currentStreamingChars: 2400,
        isToolExecuting: true,
      });
    });

    expect(result.current.taskStartTokens).toBe(5000);
    expect(result.current.taskStartStreamingChars).toBe(2400);
    expect(result.current.elapsedTime).toBe(1);

    await act(async () => {
      rerender({
        currentCandidatesTokens: 5000,
        currentStreamingChars: 2400,
        isToolExecuting: false,
      });
    });

    await act(async () => {
      rerender({
        currentCandidatesTokens: 6000,
        currentStreamingChars: 2800,
        isToolExecuting: false,
      });
    });

    expect(result.current.taskStartTokens).toBe(5000);
    expect(result.current.taskStartStreamingChars).toBe(2400);

    await act(async () => {
      rerender({
        currentCandidatesTokens: 6000,
        currentStreamingChars: 2800,
        isToolExecuting: true,
      });
    });

    await act(async () => {
      rerender({
        currentCandidatesTokens: 12000,
        currentStreamingChars: 6800,
        isToolExecuting: true,
      });
    });

    expect(result.current.taskStartTokens).toBe(11000);
    expect(result.current.taskStartStreamingChars).toBe(6400);
    expect(result.current.elapsedTime).toBe(1);
  });

  // 【補足】ストリーミング状態の遷移に応じた基準値（taskStartTokens / taskStartStreamingChars）の扱い:
  // 応答開始で現在値を記録、Idle に戻ると 0 にリセット、承認待ち → 応答中では新しいタスクとして現在値で取り直す。
  describe('token tracking', () => {
    it('should capture token snapshot when task starts', () => {
      const { result, rerender } = renderHook(
        ({ streamingState, currentCandidatesTokens, currentStreamingChars }) =>
          useLoadingIndicator(
            streamingState,
            currentCandidatesTokens,
            currentStreamingChars,
          ),
        {
          initialProps: {
            streamingState: StreamingState.Idle,
            currentCandidatesTokens: 100,
            currentStreamingChars: 400,
          },
        },
      );

      expect(result.current.taskStartTokens).toBe(0);
      expect(result.current.taskStartStreamingChars).toBe(0);

      act(() => {
        rerender({
          streamingState: StreamingState.Responding,
          currentCandidatesTokens: 100,
          currentStreamingChars: 400,
        });
      });

      expect(result.current.taskStartTokens).toBe(100);
      expect(result.current.taskStartStreamingChars).toBe(400);
    });

    it('should reset token snapshot when transitioning from Responding to Idle', async () => {
      const { result, rerender } = renderHook(
        ({ streamingState, currentCandidatesTokens, currentStreamingChars }) =>
          useLoadingIndicator(
            streamingState,
            currentCandidatesTokens,
            currentStreamingChars,
          ),
        {
          initialProps: {
            streamingState: StreamingState.Idle,
            currentCandidatesTokens: 0,
            currentStreamingChars: 0,
          },
        },
      );

      act(() => {
        rerender({
          streamingState: StreamingState.Responding,
          currentCandidatesTokens: 0,
          currentStreamingChars: 0,
        });
      });
      expect(result.current.taskStartTokens).toBe(0);
      expect(result.current.taskStartStreamingChars).toBe(0);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
        rerender({
          streamingState: StreamingState.Responding,
          currentCandidatesTokens: 500,
          currentStreamingChars: 2000,
        });
      });

      act(() => {
        rerender({
          streamingState: StreamingState.Idle,
          currentCandidatesTokens: 500,
          currentStreamingChars: 2000,
        });
      });

      expect(result.current.taskStartTokens).toBe(0);
      expect(result.current.taskStartStreamingChars).toBe(0);
    });

    it('should reset token snapshot when transitioning from WaitingForConfirmation to Responding', async () => {
      const { result, rerender } = renderHook(
        ({ streamingState, currentCandidatesTokens, currentStreamingChars }) =>
          useLoadingIndicator(
            streamingState,
            currentCandidatesTokens,
            currentStreamingChars,
          ),
        {
          initialProps: {
            streamingState: StreamingState.Responding,
            currentCandidatesTokens: 100,
            currentStreamingChars: 400,
          },
        },
      );

      expect(result.current.taskStartTokens).toBe(100);
      expect(result.current.taskStartStreamingChars).toBe(400);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
        rerender({
          streamingState: StreamingState.Responding,
          currentCandidatesTokens: 500,
          currentStreamingChars: 2000,
        });
      });

      act(() => {
        rerender({
          streamingState: StreamingState.WaitingForConfirmation,
          currentCandidatesTokens: 500,
          currentStreamingChars: 2000,
        });
      });

      act(() => {
        rerender({
          streamingState: StreamingState.Responding,
          currentCandidatesTokens: 500,
          currentStreamingChars: 2000,
        });
      });

      expect(result.current.taskStartTokens).toBe(500);
      expect(result.current.taskStartStreamingChars).toBe(2000);
    });
  });
});
