/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: src/agents/runtime/workflow-dispatch-scheduler.ts の WorkflowDispatchScheduler の単体テスト。
// ワークフロー内でのサブエージェント起動（dispatch）を、同時実行数の上限付きのキューで順に実行するスケジューラー。
// 一時停止（pause）/再開（resume）と、中断シグナル（AbortSignal）による取り消しにも対応する。
// 状態遷移: running →（pause）→ pausing（実行中の処理の完了待ち）→ paused →（resume）→ running。
// 本体の利用元: src/agents/runtime/workflow-orchestrator.ts、workflow-runner.ts、workflow-sandbox.ts。
// コンストラクター引数は (同時実行数の上限, 中断シグナル?, 状態変化のコールバック?)。
import { describe, expect, it, vi } from 'vitest';
import { WorkflowDispatchScheduler } from './workflow-dispatch-scheduler.js';

describe('WorkflowDispatchScheduler', () => {
  it.each([0, -1, 1.5, NaN])(
    // 【補足】同時実行数の上限に 0・負数・小数・NaN を渡すとコンストラクターで例外になる。
    'rejects a non-positive-integer limit (%s)',
    (limit) => {
      expect(() => new WorkflowDispatchScheduler(limit)).toThrow(
        /positive integer/,
      );
    },
  );

  // 【補足】12 個の処理を投入しても、同時に動く数（peak）が上限の 3 を超えないことを確認する。
  // setTimeout(0) を await して処理を次のイベントループまで引き延ばし、重なりを発生させている。
  it('enforces the concurrency window across multiple slots', async () => {
    const scheduler = new WorkflowDispatchScheduler(3);
    let active = 0;
    let peak = 0;
    const thunks = Array.from({ length: 12 }, () =>
      scheduler.run(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 0));
        active--;
      }),
    );
    await Promise.all(thunks);
    expect(peak).toBe(3);
  });

  // 【補足】実行中の処理が無ければ pause() は即座に paused まで進む（pausing → paused が通知される）。
  // resume() は paused のときだけ成功し、2 回目は false を返す。
  it('settles an idle pause immediately and only resumes from paused', () => {
    const states: string[] = [];
    const scheduler = new WorkflowDispatchScheduler(1, undefined, (snapshot) =>
      states.push(snapshot.state),
    );

    expect(scheduler.pause()).toBe(true);
    expect(scheduler.snapshot()).toEqual({
      state: 'paused',
      queued: 0,
      inFlight: 0,
    });
    expect(states).toEqual(['pausing', 'paused']);
    expect(scheduler.resume()).toBe(true);
    expect(scheduler.resume()).toBe(false);
  });

  // 【補足】実行中に pause() すると、キュー内の 2 つ目は開始されず、1 つ目の完了を待って paused になる。
  // pausing 中の resume() は false。waitUntilRunning()（結果の受け渡しを再開まで止める「ゲート」）は
  // paused の間は解決せず、resume() 後に解決して、待っていた 2 つ目も実行される。
  // 一時停止中にワークフロースクリプトが先へ進まないようにする仕組みの確認。
  it('stops dequeuing and holds a completed result gate until resume', async () => {
    const states: string[] = [];
    const scheduler = new WorkflowDispatchScheduler(1, undefined, (snapshot) =>
      states.push(snapshot.state),
    );
    let finishFirst: ((value: string) => void) | undefined;
    const firstStarted = vi.fn();
    const secondStarted = vi.fn();

    const firstDispatch = scheduler.run(
      () =>
        new Promise<string>((resolve) => {
          firstStarted();
          finishFirst = resolve;
        }),
    );
    const secondDispatch = scheduler.run(async () => {
      secondStarted();
      return 'second';
    });

    await vi.waitFor(() => expect(firstStarted).toHaveBeenCalledOnce());
    expect(secondStarted).not.toHaveBeenCalled();
    expect(scheduler.pause()).toBe(true);
    expect(scheduler.snapshot()).toEqual({
      state: 'pausing',
      queued: 1,
      inFlight: 1,
    });
    expect(scheduler.resume()).toBe(false);

    finishFirst?.('first');
    const firstResult = await firstDispatch;
    const gatedResult = scheduler.waitUntilRunning().then(() => firstResult);
    let gateSettled = false;
    void gatedResult.then(() => {
      gateSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(scheduler.snapshot()).toEqual({
      state: 'paused',
      queued: 1,
      inFlight: 0,
    });
    expect(secondStarted).not.toHaveBeenCalled();
    expect(gateSettled).toBe(false);

    expect(scheduler.resume()).toBe(true);
    await expect(gatedResult).resolves.toBe('first');
    await expect(secondDispatch).resolves.toBe('second');
    expect(states).toEqual(['pausing', 'paused', 'running']);
  });

  // 【補足】一時停止中に中断（abort）すると、キュー待ちの処理と、ゲートで待っている結果がすべて AbortError で失敗する。
  it('aborts queued dispatches and both fulfilled and rejected result gates', async () => {
    const controller = new AbortController();
    const scheduler = new WorkflowDispatchScheduler(1, controller.signal);
    let finishFirst: ((value: string) => void) | undefined;
    const firstDispatch = scheduler.run(
      () =>
        new Promise<string>((resolve) => {
          finishFirst = resolve;
        }),
    );
    const queuedDispatch = scheduler.run(async () => 'queued');
    await vi.waitFor(() => expect(finishFirst).toBeDefined());

    scheduler.pause();
    finishFirst?.('fulfilled');
    const result = await firstDispatch;
    await vi.waitFor(() => expect(scheduler.snapshot().state).toBe('paused'));
    const fulfilledGate = scheduler.waitUntilRunning().then(() => result);
    const rejectedGate = scheduler.waitUntilRunning().then(() => {
      throw new Error('dispatch failed');
    });

    controller.abort();

    await expect(queuedDispatch).rejects.toMatchObject({ name: 'AbortError' });
    await expect(fulfilledGate).rejects.toMatchObject({ name: 'AbortError' });
    await expect(rejectedGate).rejects.toMatchObject({ name: 'AbortError' });
    expect(scheduler.snapshot()).toEqual({
      state: 'paused',
      queued: 0,
      inFlight: 0,
    });
  });

  // 【補足】実行中の処理（thunk: 引数なしで実行を遅延させる関数）が永遠に終わらなくても、
  // 中断時にキュー待ちの処理は即座に失敗し、キューが空になる（ハングしない）ことを確認する。
  it('aborts queued dispatches while an in-flight thunk never settles', async () => {
    const controller = new AbortController();
    const scheduler = new WorkflowDispatchScheduler(1, controller.signal);
    void scheduler.run(() => new Promise<never>(() => {}));
    const queuedDispatch = scheduler.run(async () => 'queued');
    await vi.waitFor(() => expect(scheduler.snapshot().inFlight).toBe(1));
    expect(scheduler.snapshot().queued).toBe(1);

    controller.abort();

    await expect(queuedDispatch).rejects.toMatchObject({ name: 'AbortError' });
    expect(scheduler.snapshot().queued).toBe(0);
  });

  // 【補足】onStateChange で登録した購読者に状態変化が通知され、戻り値の関数で購読解除できることを確認する。
  it('notifies onStateChange subscribers and honors unsubscribe', () => {
    const states: string[] = [];
    const scheduler = new WorkflowDispatchScheduler(1);
    const unsubscribe = scheduler.onStateChange((snapshot) =>
      states.push(snapshot.state),
    );

    expect(scheduler.pause()).toBe(true);
    expect(states).toEqual(['pausing', 'paused']);

    unsubscribe();
    expect(scheduler.resume()).toBe(true);
    expect(states).toEqual(['pausing', 'paused']);
  });

  // 【補足】中断後に投入された処理は実行されず、すぐに AbortError で失敗する。
  it('rejects run() immediately after pause + abort', async () => {
    const controller = new AbortController();
    const scheduler = new WorkflowDispatchScheduler(1, controller.signal);
    scheduler.pause();
    await vi.waitFor(() => expect(scheduler.snapshot().state).toBe('paused'));

    controller.abort();

    const thunk = vi.fn(async () => 'should not run');
    await expect(scheduler.run(thunk)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(thunk).not.toHaveBeenCalled();
  });

  it('refuses resume() after the abort signal fired on a paused scheduler', async () => {
    // R11-13: a user-paused run whose enclosing turn is then cancelled
    // keeps status 'paused' on an aborted scheduler (abortPending emits
    // no state transition). Without the signal guard, resume() would
    // flip the dead, draining run's registry entry back to 'running'.
    //
    // 日本語
    // R11-13 の検証です。ユーザーが一時停止した実行の親ターンをその後キャンセルすると、
    // abortPending は状態遷移を通知しないため、中止済みのスケジューラーに状態 'paused' が残ります。
    // このときシグナルを確認しなければ、resume() が終了処理中の実行の
    // レジストリ項目を 'running' に戻してしまいます。
    const controller = new AbortController();
    const scheduler = new WorkflowDispatchScheduler(1, controller.signal);
    expect(scheduler.pause()).toBe(true);
    await vi.waitFor(() => expect(scheduler.snapshot().state).toBe('paused'));

    controller.abort();

    expect(scheduler.resume()).toBe(false);
    expect(scheduler.snapshot().state).toBe('paused');
  });

  it('refuses pause() after the abort signal fired on a running scheduler', async () => {
    // Symmetric guard: an aborted running run must not transition into
    // pausing/paused.
    //
    // 日本語
    // 逆向きの遷移も防ぎます。中止した実行が 'running' のままでも、
    // 一時停止中や停止済みの状態へ遷移させてはいけません。
    const controller = new AbortController();
    const scheduler = new WorkflowDispatchScheduler(1, controller.signal);
    expect(scheduler.snapshot().state).toBe('running');

    controller.abort();

    expect(scheduler.pause()).toBe(false);
    expect(scheduler.snapshot().state).toBe('running');
  });
});
