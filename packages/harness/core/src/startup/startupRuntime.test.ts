/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  StartupRuntime,
  startupTaskId,
  type StartupDegradation,
} from './startupRuntime.js';

// 【補足】このファイルの役割: 起動処理の進行管理クラス StartupRuntime のテスト。
// StartupRuntime は起動を「ゲート（gate）」という段階に分けて管理する。本番の Config 用ゲートは
// 'base'（基本設定）, 'commands'（コマンド/スキル）, 'memory'（メモリファイル）, 'mcp-budget'（MCP 接続待ち）。
// 各ゲートは pending → ready / degraded（一部機能低下だが続行可）/ failed（失敗）の状態を持ち、
// 依存関係（例: commands は base に依存）があると依存先が ready になるまで待たされる。
// UI などは when()/onReady() でゲートの完了を待ち、起動を全部待たずに使える部分から動き出せる。
// ほかに、変更イベントのデバウンス（emitChange/onChange）と、キー付きタスクの重複実行防止（runOnce）も持つ。
// 【補足】`['base', 'memory'] as const` は配列を readonly のリテラル型タプルにし、ゲート名を型レベルで
// 'base' | 'memory' に限定する（存在しないゲート名を渡すとコンパイルエラーになる）。

describe('StartupRuntime', () => {
  // 【補足】一部のテストで偽タイマーを使うので、毎回本物のタイマーに戻す。
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】依存先（base）が ready になるまでは、memory 自身を ready にしても when('memory') は解決しないこと。
  // `await Promise.resolve()` はマイクロタスクを 1 周回して、解決済みなら then が走る機会を与えるための定番の書き方。
  it('holds a gate pending until its dependencies are ready', async () => {
    const runtime = new StartupRuntime({
      gates: ['base', 'memory'] as const,
      dependencies: {
        memory: ['base'],
      },
    });

    let resolved = false;
    const waitForMemory = runtime.when('memory').then((result) => {
      resolved = true;
      return result;
    });

    runtime.markReady('memory');
    await Promise.resolve();
    expect(resolved).toBe(false);

    runtime.markReady('base');
    await expect(waitForMemory).resolves.toEqual({ status: 'ready' });
    expect(resolved).toBe(true);
  });

  // 【補足】開始時刻・確定時刻（ready/degraded になった時刻）は「最初の 1 回」だけ記録し、
  // 2 回目の markStarted や後からの markReady で上書きしないこと。時刻記録は状態（snapshot）に影響しないこと。
  // reset() で時刻記録も消えること。monotonic（単調増加）な時計＝performance.now() を使うので、
  // システム時刻の変更に影響されない。
  it('records the first monotonic start and settle times without changing snapshots', () => {
    const runtime = new StartupRuntime({ gates: ['base'] as const });

    expect(runtime.getStartedElapsedMs('base')).toBeUndefined();
    expect(runtime.getSettledElapsedMs('base')).toBeUndefined();
    runtime.markStarted('base');
    const firstStartedAt = runtime.getStartedElapsedMs('base');
    runtime.markStarted('base');
    runtime.markDegraded('base', {
      code: 'auth-degraded',
      message: 'using cached auth',
    });
    const firstSettledAt = runtime.getSettledElapsedMs('base');
    runtime.markReady('base');

    expect(firstStartedAt).toEqual(expect.any(Number));
    expect(runtime.getStartedElapsedMs('base')).toBe(firstStartedAt);
    expect(firstSettledAt).toEqual(expect.any(Number));
    expect(firstSettledAt).toBeGreaterThanOrEqual(firstStartedAt ?? 0);
    expect(runtime.getSettledElapsedMs('base')).toBe(firstSettledAt);
    expect(runtime.snapshot().base).toEqual({ status: 'ready', reasons: [] });

    runtime.reset('base');
    expect(runtime.getStartedElapsedMs('base')).toBeUndefined();
    expect(runtime.getSettledElapsedMs('base')).toBeUndefined();
  });

  // 【補足】依存先が degraded なら、依存元自身は ready でも結果は degraded となり、依存先の理由が引き継がれること。
  // 例: スキルの探索に失敗した → コマンド一覧も不完全だと利用側が分かる。
  it('propagates dependency degradation to dependent gates', async () => {
    const runtime = new StartupRuntime({
      gates: ['base', 'commands'] as const,
      dependencies: {
        commands: ['base'],
      },
    });
    const reason: StartupDegradation = {
      code: 'skills-discovery-failed',
      message: 'skills unavailable',
    };

    runtime.markDegraded('base', reason);
    runtime.markReady('commands');

    await expect(runtime.when('commands')).resolves.toEqual({
      status: 'degraded',
      reasons: [reason],
    });
  });

  // 【補足】いったん degraded（例: MCP の待ち時間切れ）になっても、後で ready になれば理由が消えて ready に戻ること。
  // MCP サーバーが遅れて接続し終えた場合などを想定している。
  it('clears a degraded snapshot when a gate later becomes fully ready', async () => {
    const runtime = new StartupRuntime({
      gates: ['base'] as const,
    });
    const reason: StartupDegradation = {
      code: 'mcp-budget-timeout',
      message: 'MCP budget elapsed',
    };

    runtime.markDegraded('base', reason);
    expect(runtime.snapshot().base).toEqual({
      status: 'degraded',
      reasons: [reason],
    });

    runtime.markReady('base');
    expect(runtime.snapshot().base).toEqual({
      status: 'ready',
      reasons: [],
    });
    await expect(runtime.when('base')).resolves.toEqual({ status: 'ready' });
  });

  // 【補足】同じゲートに異なる理由で複数回 degraded を付けると全理由を保持し、同じ理由の重複は 1 つにまとめること。
  it('keeps distinct degradation reasons for the same gate', () => {
    const runtime = new StartupRuntime({
      gates: ['commands'] as const,
    });
    const discoveryReason: StartupDegradation = {
      code: 'skills-discovery-failed',
      message: 'skill discovery boom',
    };
    const replayReason: StartupDegradation = {
      code: 'skills-emit-failed',
      message: 'skill emit boom',
    };

    runtime.markDegraded('commands', discoveryReason);
    runtime.markDegraded('commands', replayReason);
    runtime.markDegraded('commands', discoveryReason);

    expect(runtime.snapshot().commands).toEqual({
      status: 'degraded',
      reasons: [discoveryReason, replayReason],
    });
  });

  // 【補足】依存先が failed になると、依存元を待っている when() は（永遠に待たずに）そのエラーで reject されること。
  it('rejects dependent gate waiters when a dependency fails', async () => {
    const runtime = new StartupRuntime({
      gates: ['base', 'commands'] as const,
      dependencies: {
        commands: ['base'],
      },
    });
    const waitForCommands = runtime.when('commands');

    runtime.markFailed('base', {
      code: 'config-initialization-failed',
      message: 'base boom',
    });

    await expect(waitForCommands).rejects.toThrow('base boom');
  });

  // 【補足】既に ready になった後で onReady を登録しても、現在の状態が 1 回だけ（非同期に）通知される（リプレイ）こと。
  // その後、状態が変わらない markReady を繰り返しても重複通知されないこと。
  it('replays onReady for late subscribers without duplicating future updates', async () => {
    const runtime = new StartupRuntime({
      gates: ['base', 'commands'] as const,
      dependencies: {
        commands: ['base'],
      },
    });
    runtime.markReady('base');
    runtime.markReady('commands');

    const listener = vi.fn();
    runtime.onReady('commands', listener);
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({ status: 'ready' });

    runtime.markReady('base');
    runtime.markReady('commands');
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  // 【補足】onReady は「一度きり」ではなく状態が変わるたびに通知されること（degraded → ready で 2 回）。
  // UI が機能低下の表示を出した後、復旧時に消せるようにするため。
  it('notifies onReady subscribers when a degraded gate later becomes ready', () => {
    const runtime = new StartupRuntime({
      gates: ['base'] as const,
    });
    const listener = vi.fn();
    runtime.onReady('base', listener);

    runtime.markDegraded('base', {
      code: 'mcp-budget-timeout',
      message: 'MCP budget elapsed',
    });
    runtime.markReady('base');

    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenNthCalledWith(1, {
      status: 'degraded',
      reasons: [
        {
          code: 'mcp-budget-timeout',
          message: 'MCP budget elapsed',
        },
      ],
    });
    expect(listener).toHaveBeenNthCalledWith(2, { status: 'ready' });
  });

  // 【補足】登録直後のリプレイは非同期（マイクロタスク）で行われる。その前に同期的に状態が degraded に変わった場合、
  // 古い ready をリプレイせず、最新の degraded を 1 回だけ通知すること（古い状態での誤表示を防ぐ）。
  it('does not replay stale onReady state after a synchronous update', async () => {
    const runtime = new StartupRuntime({
      gates: ['base'] as const,
    });
    const reason: StartupDegradation = {
      code: 'mcp-budget-timeout',
      message: 'MCP budget elapsed',
    };
    runtime.markReady('base');

    const listener = vi.fn();
    runtime.onReady('base', listener);
    runtime.markDegraded('base', reason);
    await Promise.resolve();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({
      status: 'degraded',
      reasons: [reason],
    });
  });

  // 【補足】変更イベントのデバウンス（debounce: 短時間の連続イベントを 1 回にまとめる）を検証する。
  // 2 回連続で emitChange しても、最後から 150ms 経つまでは通知されず、経過後に 1 回だけ通知される。
  // 起動中にコマンド一覧などが何度も更新されても、UI の再描画を間引くための仕組み。
  it('debounces repeated change events at the runtime boundary', () => {
    vi.useFakeTimers();
    const runtime = new StartupRuntime({
      gates: ['base'] as const,
      changeDebounceMs: 150,
    });
    const listener = vi.fn();
    runtime.onChange('commands', listener);

    runtime.emitChange('commands');
    runtime.emitChange('commands');
    vi.advanceTimersByTime(149);
    expect(listener).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  // 【補足】イベントが途切れず続く（90ms ごとに発生し、100ms のデバウンスが毎回延長される）場合でも、
  // 最初のイベントから changeMaxWaitMs（250ms）経てば必ず 1 回通知されること。
  // デバウンスだけだと延々と通知されない「飢餓状態」になるのを防ぐ最大待ち時間の検証。
  // 時間経過: 90 + 90 + 69 = 249ms ではまだ通知なし、+1ms の 250ms で通知。
  it('delivers change events under a sustained burst after max wait', () => {
    vi.useFakeTimers();
    const runtime = new StartupRuntime({
      gates: ['base'] as const,
      changeDebounceMs: 100,
      changeMaxWaitMs: 250,
    });
    const listener = vi.fn();
    runtime.onChange('mcp', listener);

    runtime.emitChange('mcp');
    vi.advanceTimersByTime(90);
    runtime.emitChange('mcp');
    vi.advanceTimersByTime(90);
    runtime.emitChange('mcp');
    vi.advanceTimersByTime(69);
    expect(listener).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  // 【補足】runOnce は同じタスク ID なら同時に呼ばれても 1 回だけ実行し、結果を共有すること。
  // startupTaskId<string>('probe') は戻り値の型（string）を ID に結び付ける、型付きのキーを作る関数。
  it('deduplicates keyed tasks owned by a runtime instance', async () => {
    const runtime = new StartupRuntime({
      gates: ['base'] as const,
    });
    const task = vi.fn(async () => 'done');

    await expect(
      Promise.all([
        runtime.runOnce(startupTaskId<string>('probe'), task),
        runtime.runOnce(startupTaskId<string>('probe'), task),
      ]),
    ).resolves.toEqual(['done', 'done']);
    expect(task).toHaveBeenCalledTimes(1);
  });

  // 【補足】失敗したタスクも結果（reject）をキャッシュし、再度呼んでも再実行しないこと。
  // 起動時の探索処理などを失敗のたびに何度も繰り返さないための仕様。
  it('keeps rejected keyed tasks cached', async () => {
    const runtime = new StartupRuntime({
      gates: ['base'] as const,
    });
    const task = vi.fn(async () => {
      throw new Error('probe boom');
    });

    const taskId = startupTaskId<never>('probe');
    await expect(runtime.runOnce(taskId, task)).rejects.toThrow('probe boom');
    await expect(runtime.runOnce(taskId, task)).rejects.toThrow('probe boom');
    expect(task).toHaveBeenCalledTimes(1);
  });

  // 【補足】runOnceWhenReady は指定ゲートが ready になるまでタスクを実行せず、ready になったらゲートの結果を引数に実行すること。
  it('runs keyed tasks after a readiness gate becomes ready', async () => {
    const runtime = new StartupRuntime({
      gates: ['base'] as const,
    });
    const task = vi.fn(async () => 'started');

    const taskPromise = runtime.runOnceWhenReady(
      'base',
      { taskId: startupTaskId<string>('post-config') },
      task,
    );
    await Promise.resolve();
    expect(task).not.toHaveBeenCalled();

    runtime.markReady('base');
    await expect(taskPromise).resolves.toBe('started');
    expect(task).toHaveBeenCalledWith({ status: 'ready' });
  });

  // 【補足】ゲート待ちの途中で AbortSignal により中断された場合は AbortError で reject し、その中断結果はキャッシュしないこと。
  // そうしないと、同じタスク ID を後で（中断なしで）実行しようとしても AbortError が返り続けてしまう。
  it('does not cache aborted runOnceWhenReady gate waits', async () => {
    const runtime = new StartupRuntime({
      gates: ['base'] as const,
    });
    const task = vi.fn(async () => 'started');
    const taskId = startupTaskId<string>('post-config');
    const controller = new AbortController();

    const abortedTask = runtime.runOnceWhenReady(
      'base',
      { taskId, signal: controller.signal },
      task,
    );
    controller.abort();

    await expect(abortedTask).rejects.toMatchObject({ name: 'AbortError' });
    expect(task).not.toHaveBeenCalled();

    runtime.markReady('base');
    await expect(
      runtime.runOnceWhenReady('base', { taskId }, task),
    ).resolves.toBe('started');
    expect(task).toHaveBeenCalledTimes(1);
  });

  // 【補足】dispose() 後でも、完了済みタスクの結果は返し続け、再実行しないこと
  // （例: 統計の書き出し 'flush-stats' を終了処理中に二重実行しない）。
  it('replays completed keyed tasks after dispose', async () => {
    const runtime = new StartupRuntime({
      gates: ['base'] as const,
    });
    const task = vi.fn(async () => 'flushed');
    const taskId = startupTaskId<string>('flush-stats');

    await expect(runtime.runOnce(taskId, task)).resolves.toBe('flushed');
    runtime.dispose();
    await expect(runtime.runOnce(taskId, task)).resolves.toBe('flushed');
    expect(task).toHaveBeenCalledTimes(1);
  });
});
