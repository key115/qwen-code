/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { performance } from 'node:perf_hooks';
import { isMainThread, threadId } from 'node:worker_threads';
import { runLogger } from './runLogger.js';
import {
  beginStartupStep,
  clearStartupMilestones,
  getStartupMilestone,
  markStartupMilestone,
  onStartupMilestone,
  resetStartupMilestonesForTesting,
  STARTUP_MILESTONE_MARK_PREFIX,
  traceStartupStep,
  traceStartupStepAsync,
} from './startupTrace.js';

// 【補足】このファイルの役割: startupTrace.ts（起動処理の計測・診断ログ）のテスト。
//   - beginStartupStep / traceStartupStep / traceStartupStepAsync:
//     起動の各段階について「開始」「終了（resolved/rejected と所要時間）」をログに残す「パンくず（breadcrumb）」。
//     終了しないまま閾値（STARTUP_SLOW_THRESHOLD_MS、テストでは 5000ms）を超えると
//     「まだ完了していない（still_pending）」を 1 回だけ記録する。起動が固まったときの原因調査用。
//   - markStartupMilestone 等: 「TUI の最初の描画」「セッション開始」など節目の到達時刻を記録する。
// ログ出力（runLogger）はモックして呼び出し内容を検証する。診断機能なので、ログ書き込みが失敗しても
// 本来の処理結果を変えないこと、タイマーでプロセスを生かし続けないことが重要な要件。
vi.mock('./runLogger.js', () => ({ runLogger: { log: vi.fn() } }));

describe('startup breadcrumbs', () => {
  // 【補足】偽タイマー（vi.useFakeTimers）で時間を手動で進め、performance.now() も Date.now()
  // （偽タイマーに連動）を返すようにして、所要時間 duration_ms を決定的にする。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    vi.mocked(runLogger.log).mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】同名のステップが並行しても observation_id で区別できること、5 秒で終わらなかった方だけ
  // still_pending が 1 回だけ記録されること、終了関数を 2 回呼んでも最初の結果（rejected）だけが記録され、
  // 終了後はタイマーが残らないことを確認する。
  it('correlates overlapping steps and reports a pending step only once', async () => {
    const first = beginStartupStep('same.phase', true);
    const second = beginStartupStep('same.phase', true);
    const firstId = (vi.mocked(runLogger.log).mock.calls[0][1] as { observation_id: number }).observation_id;
    const secondId = (vi.mocked(runLogger.log).mock.calls[1][1] as { observation_id: number }).observation_id;
    expect(firstId).not.toBe(secondId);
    first('resolved');
    await vi.advanceTimersByTimeAsync(60_000);
    const pending = vi.mocked(runLogger.log).mock.calls.filter(([line]) => String(line).includes('state=still_pending'));
    expect(pending).toHaveLength(1);
    expect(pending[0][1]).toMatchObject({ observation_id: secondId, pid: process.pid, thread_id: threadId, is_main_thread: isMainThread, duration_ms: 5000 });
    second('rejected');
    second('resolved');
    expect(vi.mocked(runLogger.log).mock.calls.at(-1)?.[1]).toMatchObject({ observation_id: secondId, status: 'rejected', duration_ms: 60_000 });
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】開始ログは即座に書かれる（直後の同期処理がイベントループを止めても記録が残るように）。
  // 監視タイマーは unref() 済み（hasRef() が false）で、このタイマーだけが原因で Node.js プロセスが
  // 終了できなくなることはない。
  it('writes a breadcrumb immediately and does not keep the process alive', () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const done = beginStartupStep('synchronous.phase', true);
    expect(runLogger.log).toHaveBeenCalledWith('[startup-trace] step=synchronous.phase state=started', expect.any(Object));
    expect((timers.mock.results[0].value as NodeJS.Timeout).hasRef()).toBe(false);
    done();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not let logger failures escape from start, pending or finish', async () => {
    vi.mocked(runLogger.log).mockImplementation(() => { throw new Error('writer unavailable'); });
    const done = beginStartupStep('failed.writer', true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(() => done('rejected')).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });
  // 【補足】traceStartupStep（同期版）: 処理が例外を投げたら rejected で終了ログを書き、元の例外をそのまま再送出する。
  // 終了済みなので still_pending は出ない（ログは開始・終了の 2 回だけ）。
  it('closes synchronous failures and preserves the original error', async () => {
    const error = new Error('acquire failed');
    expect(() => traceStartupStep('acquire', () => { throw error; })).toThrow(error);
    expect(runLogger.log).toHaveBeenLastCalledWith('[startup-trace] step=acquire state=finished', expect.objectContaining({ status: 'rejected' }));
    await vi.advanceTimersByTimeAsync(6000);
    expect(runLogger.log).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】traceStartupStepAsync（非同期版）は、ラップした新しい Promise ではなく元の Promise と同一のものを返す
  // （toBe で同一性を確認）。呼び出し側の挙動を変えず、拒否時も rejected で終了ログを記録する。
  it('preserves async promise identity and closes rejection without pending noise', async () => {
    const error = new Error('framework failed');
    const promise = Promise.reject(error);
    const observed = traceStartupStepAsync('framework', () => promise);
    expect(observed).toBe(promise);
    await expect(observed).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(6000);
    expect(runLogger.log).toHaveBeenCalledTimes(2);
    expect(runLogger.log).toHaveBeenLastCalledWith('[startup-trace] step=framework state=finished', expect.objectContaining({ status: 'rejected' }));
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】非同期版のファクトリー関数が Promise を返す前に同期的に throw した場合も例外が伝わること、
  // 成功時は戻り値がそのまま返り resolved が記録されることを確認する。
  it('closes synchronous throws from async factories and successful results', async () => {
    const error = new Error('import failed');
    expect(() => traceStartupStepAsync('import', () => { throw error; })).toThrow(error);
    const value = {};
    expect(traceStartupStep('sync', () => value)).toBe(value);
    await expect(traceStartupStepAsync('async', () => Promise.resolve(value))).resolves.toBe(value);
    expect(runLogger.log).toHaveBeenLastCalledWith('[startup-trace] step=async state=finished', expect.objectContaining({ status: 'resolved' }));
    expect(vi.getTimerCount()).toBe(0);
  });

});

// 【補足】マイルストーン（節目）の記録。performance.now() を 100.4 に固定し、記録値が丸められる（100）ことも見ている。
describe('startup milestones', () => {
  beforeEach(() => {
    resetStartupMilestonesForTesting();
    vi.mocked(runLogger.log).mockReset();
    vi.spyOn(performance, 'now').mockReturnValue(100.4);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetStartupMilestonesForTesting();
  });

  // 【補足】同じマイルストーンは最初の到達時刻だけを記録し、2 回目以降は最初の値を返す（ログも 1 回だけ）。
  // Node.js の performance.mark にも登録され、外部のプロファイラ等から参照できる。
  it('records only the first arrival and returns its time afterwards', () => {
    expect(markStartupMilestone('tui_first_frame', undefined, { alternate_buffer: true })).toBe(100);
    vi.mocked(performance.now).mockReturnValue(900);
    expect(markStartupMilestone('tui_first_frame')).toBe(100);
    expect(getStartupMilestone('tui_first_frame')).toBe(100);
    expect(runLogger.log).toHaveBeenCalledExactlyOnceWith('[startup-trace] milestone=tui_first_frame', {
      pid: process.pid,
      elapsed_ms: 100,
      alternate_buffer: true,
    });
    expect(performance.getEntriesByName(`${STARTUP_MILESTONE_MARK_PREFIX}tui_first_frame`)).toHaveLength(1);
  });

  // 【補足】第 2 引数のスコープ（セッション ID など）ごとに別々に記録され、clearStartupMilestones('a') は
  // スコープ a だけを消す。消した後は再度記録できる。
  it('keeps scoped milestones independent and clears only the given scope', () => {
    markStartupMilestone('session_opened', 'a');
    vi.mocked(performance.now).mockReturnValue(250);
    markStartupMilestone('session_opened', 'b');
    markStartupMilestone('mcp_manager_ready');
    expect(getStartupMilestone('session_opened', 'a')).toBe(100);
    expect(getStartupMilestone('session_opened', 'b')).toBe(250);
    clearStartupMilestones('a');
    expect(getStartupMilestone('session_opened', 'a')).toBeUndefined();
    expect(getStartupMilestone('session_opened', 'b')).toBe(250);
    expect(getStartupMilestone('mcp_manager_ready')).toBe(250);
    vi.mocked(performance.now).mockReturnValue(400);
    expect(markStartupMilestone('session_opened', 'a')).toBe(400);
  });

  // 【補足】リスナー（onStartupMilestone）は初回到達時だけ通知される。キーは「名前:スコープ」形式。
  // 他のリスナーやログ書き込みが例外を投げても、正常なリスナーへの通知と戻り値には影響しない。
  // unsubscribe() 後は通知されない。
  it('notifies listeners once per arrival and isolates listener and writer failures', () => {
    const seen: string[] = [];
    const unsubscribe = onStartupMilestone((name, key) => seen.push(`${name}|${key}`));
    onStartupMilestone(() => { throw new Error('observer failed'); });
    vi.mocked(runLogger.log).mockImplementation(() => { throw new Error('writer unavailable'); });
    expect(markStartupMilestone('session_initialized', 's1')).toBe(100);
    markStartupMilestone('session_initialized', 's1');
    unsubscribe();
    markStartupMilestone('first_text', 's1');
    expect(seen).toEqual(['session_initialized|session_initialized:s1']);
  });
});
