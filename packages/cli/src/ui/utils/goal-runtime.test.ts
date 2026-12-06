/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./goal-runtime.ts のテスト。Goal（/goal で設定する長期目標を
// 自律的に追う機能）のランタイム準備完了を待つ waitForGoalRuntime() と、状態遷移の理由を
// 画面履歴に表示するかを決める shouldDisplayGoalStateCause() を検証する。
// waitForGoalRuntime() は AppContainer.tsx の起動時に呼ばれ、ここが永久に待ち続けると
// すべてのスラッシュコマンドが使えなくなる（過去の不具合）ため、タイムアウトとエラー伝播の扱いが重要。
// getGoalRuntimeReady は Config のメソッドを vi.fn() で差し替えたモック。
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  GoalPersistenceUnavailableError,
  type GoalRuntime,
} from '@qwen-code/qwen-code-core';
import {
  shouldDisplayGoalStateCause,
  waitForGoalRuntime,
} from './goal-runtime.js';

describe('waitForGoalRuntime', () => {
  afterEach(() => vi.useRealTimers());

  // 【補足】永続化が無効（GoalPersistenceUnavailableError）なのは想定内の状態なので、
  // エラーにせず「準備完了（true）」として扱い、Goal 機能なしで起動を続けられること。
  it('allows Goal-less sessions when persistence is disabled', async () => {
    const getGoalRuntimeReady = vi
      .fn()
      .mockRejectedValue(new GoalPersistenceUnavailableError());

    await expect(waitForGoalRuntime({ getGoalRuntimeReady })).resolves.toBe(
      true,
    );
    expect(getGoalRuntimeReady).toHaveBeenCalledTimes(1);
  });

  // 【補足】それ以外のエラー（保存データの破損・未対応形式など）は握りつぶさず、そのまま reject すること。
  it('does not hide malformed or unsupported persisted Goal state', async () => {
    const failure = new Error('unsupported Goal lifecycle record');
    const getGoalRuntimeReady = vi.fn().mockRejectedValue(failure);

    await expect(waitForGoalRuntime({ getGoalRuntimeReady })).rejects.toBe(
      failure,
    );
  });

  // 【補足】Promise を返す前に同期的に throw された場合も、Promise の reject と同じ扱いになること。
  // （async でない関数は Promise を返さずに例外を投げ得るので、その経路も確認する）
  it('allows Goal-less sessions when readiness throws synchronously', async () => {
    const getGoalRuntimeReady = vi.fn((): Promise<GoalRuntime> => {
      throw new GoalPersistenceUnavailableError();
    });

    await expect(
      waitForGoalRuntime({ getGoalRuntimeReady }, { timeoutMs: 100 }),
    ).resolves.toBe(true);
  });

  it('does not hide synchronous readiness errors', async () => {
    const failure = new Error('unsupported Goal lifecycle record');
    const getGoalRuntimeReady = vi.fn((): Promise<GoalRuntime> => {
      throw failure;
    });

    await expect(waitForGoalRuntime({ getGoalRuntimeReady })).rejects.toBe(
      failure,
    );
  });

  it('resolves true once the runtime settles within the timeout', async () => {
    const getGoalRuntimeReady = vi.fn().mockResolvedValue({});
    await expect(
      waitForGoalRuntime({ getGoalRuntimeReady }, { timeoutMs: 100 }),
    ).resolves.toBe(true);
  });

  it('proceeds (false) instead of hanging when the runtime never settles', async () => {
    vi.useFakeTimers();
    // A promise that never resolves — the lease-contention hang.
    // 永遠に解決しない Promise — リース競合によるハングを再現する。
    // 【補足】フェイクタイマーで 60ms 進め、50ms のタイムアウトが先に勝って false になることを確認する。
    const getGoalRuntimeReady = vi.fn(() => new Promise<GoalRuntime>(() => {}));
    const pending = waitForGoalRuntime(
      { getGoalRuntimeReady },
      { timeoutMs: 50 },
    );
    await vi.advanceTimersByTimeAsync(60);
    await expect(pending).resolves.toBe(false);
  });

  it('a late rejection after timeout does not become unhandled', async () => {
    vi.useFakeTimers();
    let reject!: (err: Error) => void;
    const getGoalRuntimeReady = vi.fn(
      () =>
        new Promise<GoalRuntime>((_resolve, rej) => {
          reject = rej;
        }),
    );
    const pending = waitForGoalRuntime(
      { getGoalRuntimeReady },
      { timeoutMs: 10 },
    );
    await vi.advanceTimersByTimeAsync(20);
    await expect(pending).resolves.toBe(false);
    // Reject after the timeout won; the race must have a handler attached.
    // タイムアウトが勝った後で reject する。Promise.race の敗者側にもハンドラーが付いていなければならない。
    // 【補足】付いていないと Node が unhandledRejection を報告し、テスト（や本番プロセス）が落ちる。
    reject(new Error('late'));
    await vi.advanceTimersByTimeAsync(10);
  });

  // 【補足】ターン終了・チェックポイント・検証 OK のような頻繁な内部イベントは履歴に出さず、
  // 検証 NG・作成・完了・解除などユーザーが知るべき遷移だけ表示することを確認する。
  it('keeps turn and verifier bookkeeping out of scrollback', () => {
    expect(shouldDisplayGoalStateCause('turn_finished')).toBe(false);
    expect(shouldDisplayGoalStateCause('checkpoint')).toBe(false);
    expect(shouldDisplayGoalStateCause('verifier_accept')).toBe(false);
    expect(shouldDisplayGoalStateCause('verifier_reject')).toBe(true);
    expect(shouldDisplayGoalStateCause('create')).toBe(true);
    expect(shouldDisplayGoalStateCause('complete')).toBe(true);
    expect(shouldDisplayGoalStateCause('clear')).toBe(true);
  });
});
