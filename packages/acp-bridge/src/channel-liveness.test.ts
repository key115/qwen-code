/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHANNEL_LIVENESS_VERSION } from './bridgeTypes.js';
import {
  CHANNEL_LIVENESS_BUSY_EXTENSION_LIMIT,
  CHANNEL_LIVENESS_INTERVAL_MS,
  CHANNEL_LIVENESS_PROBE_TIMEOUT_MS,
  CHANNEL_LIVENESS_PROTOCOL_ERROR_CODE,
  CHANNEL_LIVENESS_TIMER_LATE_TOLERANCE_MS,
  CHANNEL_LIVENESS_TIMEOUT_CODE,
  startChannelLivenessMonitor,
} from './channel-liveness.js';
import type { ChannelProcessSample } from './channel-process-sample.js';

// 【補足】このファイルの役割: channel-liveness.ts の startChannelLivenessMonitor()
// （ACP 子プロセスへ定期的に ping（プローブ）を送り、応答が無ければチャネルを失敗扱いにする生存監視）
// の単体テスト。実際のチャネルは使わず、probe / sampleProcess / now をモック関数で差し替える。
// - probe: `new Promise<never>(() => {})` は永遠に解決しない Promise で「応答なし」を表す。
// - now: 単調時計（monotonic clock）の差し替え。値を進めると「デーモン側のタイマーが遅れた」状況を作れる。
// - sampleProcess: 子プロセスの CPU ティック等のスナップショット。CPU が進んでいれば「忙しいだけ」とみなす。
// - vi.useFakeTimers() + advanceTimersByTimeAsync(ms) で setTimeout を仮想的に進める。
// 主な定数: 間隔 15 秒、プローブ待ち 10 秒、連続タイムアウト 2 回で失敗、遅延許容 1 秒、忙しい延長の上限 6 回。
// 本番では channel-startup.ts がチャネル起動後にこの監視を開始する。

// 【補足】外から resolve できる Promise（Deferred）を作るテスト用ヘルパー。
// 「遅れて届く応答」を任意のタイミングで発生させるために使う。
function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('startChannelLivenessMonitor', () => {
  // 【補足】正常系: 毎回正しい応答（同じ版 v と送った nonce をエコー）を返す健全なチャネルでは、
  // 15 秒ごとに 1 回ずつプローブされ（nonce は 0, 1 と通番）、失敗通知が出ないことを確認。
  it('keeps a healthy channel on the negotiated cadence', async () => {
    vi.useFakeTimers();
    const probe = vi.fn(async (nonce: number) => ({
      v: CHANNEL_LIVENESS_VERSION,
      nonce,
    }));
    const onFailure = vi.fn();
    const monitor = startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => 0,
    });

    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_INTERVAL_MS);

    expect(probe.mock.calls).toEqual([[0], [1]]);
    expect(onFailure).not.toHaveBeenCalled();
    monitor.stop();
  });

  // 【補足】応答しないチャネルは、時間どおりに発生したタイムアウトが 2 回連続したときに初めて
  // TIMEOUT コードで失敗することを確認。1 回目のタイムアウト後は即座に再プローブ（2 回目）し、
  // その時点ではまだ失敗にしない（一時的な遅延でチャネルを殺さないため）。
  it('fails only after two consecutive on-time timeouts', async () => {
    vi.useFakeTimers();
    const probe = vi.fn(() => new Promise<never>(() => {}));
    const onFailure = vi.fn();
    startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => 0,
    });

    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_PROBE_TIMEOUT_MS);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(onFailure).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_PROBE_TIMEOUT_MS);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure.mock.calls[0]?.[0]).toMatchObject({
      code: CHANNEL_LIVENESS_TIMEOUT_CODE,
    });
  });

  // 【補足】1 回目はタイムアウトしたが即時再プローブが成功した場合、連続タイムアウト数が 0 に戻り、
  // 通常間隔のプローブ（3 回目）に戻ることを確認。リセットされないと、後の 1 回のタイムアウトで
  // 誤って失敗扱いになってしまう。
  it('resets the timeout count when the immediate retry succeeds', async () => {
    vi.useFakeTimers();
    const probe = vi
      .fn<(nonce: number) => Promise<unknown>>()
      .mockImplementationOnce(() => new Promise<never>(() => {}))
      .mockImplementation(async (nonce) => ({
        v: CHANNEL_LIVENESS_VERSION,
        nonce,
      }));
    const onFailure = vi.fn();
    const monitor = startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => 0,
    });

    await vi.advanceTimersByTimeAsync(
      CHANNEL_LIVENESS_INTERVAL_MS + CHANNEL_LIVENESS_PROBE_TIMEOUT_MS,
    );
    expect(probe).toHaveBeenCalledTimes(2);
    expect(onFailure).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_INTERVAL_MS);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(onFailure).not.toHaveBeenCalled();
    monitor.stop();
  });

  // 【補足】親（デーモン）のイベントループが詰まって定期タイマーの発火が許容幅（1 秒）以上遅れた場合、
  // 子の責任ではないのでプローブを送らずに通常間隔で予約し直すことを確認（schedule() の timerWasLate 分岐）。
  // now を「予定時刻 + 許容幅 + 1」にしてから時間を進めることで遅延を模擬している。
  it('does not charge a callback delayed by the parent event loop', async () => {
    vi.useFakeTimers();
    let monotonicNow = 0;
    const probe = vi.fn(async (nonce: number) => ({
      v: CHANNEL_LIVENESS_VERSION,
      nonce,
    }));
    const onFailure = vi.fn();
    const monitor = startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => monotonicNow,
    });

    monotonicNow =
      CHANNEL_LIVENESS_INTERVAL_MS +
      CHANNEL_LIVENESS_TIMER_LATE_TOLERANCE_MS +
      1;
    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_INTERVAL_MS);
    expect(probe).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_INTERVAL_MS);
    expect(probe).toHaveBeenCalledOnce();
    expect(onFailure).not.toHaveBeenCalled();
    monitor.stop();
  });

  // 【補足】既にタイムアウトを 1 回計上した後、2 回目のプローブ待ちのタイマーがデーモン側の遅延で
  // 遅れて発火した場合（local_delay）、連続タイムアウト数がリセットされ、同じプローブを待ち直すことを確認。
  // 流れ: タイムアウト 1 回 → 遅延発火（計上せず、プローブ数は 2 のまま）→ タイムアウト（1 回目扱い、
  // 3 回目のプローブ）→ タイムアウト（2 回目）で初めて失敗。
  it('clears an existing timeout streak after a delayed callback', async () => {
    vi.useFakeTimers();
    let monotonicNow = 0;
    const probe = vi.fn(() => new Promise<never>(() => {}));
    const onFailure = vi.fn();
    startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => monotonicNow,
    });

    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_PROBE_TIMEOUT_MS);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(onFailure).not.toHaveBeenCalled();

    monotonicNow =
      CHANNEL_LIVENESS_PROBE_TIMEOUT_MS +
      CHANNEL_LIVENESS_TIMER_LATE_TOLERANCE_MS +
      1;
    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_PROBE_TIMEOUT_MS);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(onFailure).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_PROBE_TIMEOUT_MS);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(onFailure).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_PROBE_TIMEOUT_MS);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure.mock.calls[0]?.[0]).toMatchObject({
      code: CHANNEL_LIVENESS_TIMEOUT_CODE,
    });
  });

  // 【補足】タイムアウト済みの 1 回目のプローブ（nonce 0）への応答が、2 回目のプローブ待ちの最中に
  // 遅れて届いても、連続タイムアウト数をリセットしないことを確認。古い応答はもう待たれていないので
  // 無視され、2 回目もタイムアウトすれば失敗になる。遅延応答で死にかけのチャネルが延命されるのを防ぐ。
  // `await Promise.resolve()` はマイクロタスクを 1 つ進めて、解決の後続処理を走らせるための待ち。
  it('does not let a late response reset the current probe streak', async () => {
    vi.useFakeTimers();
    const first = deferred<unknown>();
    const probe = vi
      .fn<(nonce: number) => Promise<unknown>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementation(() => new Promise<never>(() => {}));
    const onFailure = vi.fn();
    startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => 0,
    });

    await vi.advanceTimersByTimeAsync(
      CHANNEL_LIVENESS_INTERVAL_MS + CHANNEL_LIVENESS_PROBE_TIMEOUT_MS,
    );
    expect(probe).toHaveBeenCalledTimes(2);

    first.resolve({ v: CHANNEL_LIVENESS_VERSION, nonce: 0 });
    await Promise.resolve();
    expect(onFailure).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_PROBE_TIMEOUT_MS);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure.mock.calls[0]?.[0]).toMatchObject({
      code: CHANNEL_LIVENESS_TIMEOUT_CODE,
    });
  });

  // 【補足】不正な応答（送った nonce=0 ではなく 99 が返る）は再試行せずに即座に PROTOCOL_ERROR で
  // 失敗することを確認。証拠（evidence）には失敗時点のプロセスサンプルが入り、タイムアウト系の
  // カウンターは 0、CPU 差分（lastCpuDeltaTicks）はタイムアウトではないので undefined。
  // 応答を返せる＝生きているが、プロトコルが壊れているのでリトライしても意味がない、という判断。
  it('fails a malformed response without spending the retry budget', async () => {
    vi.useFakeTimers();
    const probe = vi.fn(async () => ({
      v: CHANNEL_LIVENESS_VERSION,
      nonce: 99,
    }));
    const onFailure = vi.fn();
    const sampleProcess = vi.fn(
      (): ChannelProcessSample => ({
        cpuTicks: 7,
        state: 'R',
        wchan: '',
        rssBytes: 4096,
      }),
    );
    startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => 0,
      sampleProcess,
    });

    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_INTERVAL_MS);

    expect(probe).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledOnce();
    const failure = onFailure.mock.calls[0]?.[0];
    expect(failure).toMatchObject({
      code: CHANNEL_LIVENESS_PROTOCOL_ERROR_CODE,
    });
    expect(failure.evidence).toMatchObject({
      consecutiveTimeouts: 0,
      busyExtensions: 0,
      lastSample: { state: 'R', cpuTicks: 7 },
    });
    expect(failure.evidence.lastCpuDeltaTicks).toBeUndefined();
  });

  // 【補足】プローブ送信自体が例外を投げた（reject された）場合も、再試行せず即座に PROTOCOL_ERROR で
  // 失敗することを確認。probe が同期的に throw しても、実装側の Promise.resolve().then(...) により
  // reject として扱われる点も併せて検証している。
  it('fails a rejected probe without spending the retry budget', async () => {
    vi.useFakeTimers();
    const probe = vi.fn(() => {
      throw new Error('ping rejected');
    });
    const onFailure = vi.fn();
    const sampleProcess = vi.fn(
      (): ChannelProcessSample => ({
        cpuTicks: 7,
        state: 'S',
        wchan: 'pipe_wait',
        rssBytes: 2048,
      }),
    );
    startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => 0,
      sampleProcess,
    });

    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_INTERVAL_MS);

    expect(probe).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledOnce();
    const failure = onFailure.mock.calls[0]?.[0];
    expect(failure).toMatchObject({
      code: CHANNEL_LIVENESS_PROTOCOL_ERROR_CODE,
    });
    expect(failure.evidence).toMatchObject({
      consecutiveTimeouts: 0,
      busyExtensions: 0,
      lastSample: { state: 'S', wchan: 'pipe_wait', cpuTicks: 7 },
    });
    expect(failure.evidence.lastCpuDeltaTicks).toBeUndefined();
  });

  // 【補足】プローブ待ちの最中に stop() すると、待機中のタイムアウトが取り消され、その後どれだけ
  // 時間が進んでも再プローブも失敗通知も起きないことを確認（チャネル終了後の誤検知防止）。
  it('cancels an active timeout when stopped', async () => {
    vi.useFakeTimers();
    const probe = vi.fn(() => new Promise<never>(() => {}));
    const onFailure = vi.fn();
    const monitor = startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => 0,
    });

    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_INTERVAL_MS);
    monitor.stop();
    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_PROBE_TIMEOUT_MS * 3);

    expect(probe).toHaveBeenCalledOnce();
    expect(onFailure).not.toHaveBeenCalled();
  });

  // 【補足】応答が無くても子プロセスの CPU ティックが進んでいる間は「忙しいだけ」として猶予を延長し
  // （onBusyExtension を通知）、延長が上限（6 回）に達したら TIMEOUT で失敗することを確認。
  // sampleProcess は呼ばれるたびに +10 ティックを返すので、各プローブ期間の差分は常に 10。
  // 1〜5 回目は延長通知（sample はタイムアウト時点の値 = 20 × i）、6 回目で失敗し延長通知は出ない。
  // ビジーループで固まった子を永遠に生かさないための上限の検証。
  it('extends grace while CPU advances, then fails at the bounded limit', async () => {
    vi.useFakeTimers();
    const probe = vi.fn(() => new Promise<never>(() => {}));
    const onFailure = vi.fn();
    const onBusyExtension = vi.fn();
    let ticks = 0;
    const sampleProcess = vi.fn(
      (): ChannelProcessSample => ({
        cpuTicks: (ticks += 10),
        state: 'R',
        wchan: '',
        rssBytes: 1024,
      }),
    );
    startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => 0,
      sampleProcess,
      onBusyExtension,
    });

    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_INTERVAL_MS);
    for (let i = 1; i < CHANNEL_LIVENESS_BUSY_EXTENSION_LIMIT; i++) {
      await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_PROBE_TIMEOUT_MS);
      expect(onFailure).not.toHaveBeenCalled();
      expect(onBusyExtension).toHaveBeenCalledTimes(i);
      expect(onBusyExtension).toHaveBeenLastCalledWith({
        extension: i,
        limit: CHANNEL_LIVENESS_BUSY_EXTENSION_LIMIT,
        cpuDeltaTicks: 10,
        sample: {
          cpuTicks: i * 20,
          state: 'R',
          wchan: '',
          rssBytes: 1024,
        },
      });
    }

    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_PROBE_TIMEOUT_MS);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onBusyExtension).toHaveBeenCalledTimes(
      CHANNEL_LIVENESS_BUSY_EXTENSION_LIMIT - 1,
    );
    const failure = onFailure.mock.calls[0]?.[0];
    expect(failure).toMatchObject({ code: CHANNEL_LIVENESS_TIMEOUT_CODE });
    expect(failure.evidence).toMatchObject({
      consecutiveTimeouts: 0,
      busyExtensions: CHANNEL_LIVENESS_BUSY_EXTENSION_LIMIT,
      lastCpuDeltaTicks: 10,
      // 6 windows x 2 samples x 10 ticks: the failure must carry the
      // timeout-side sample (call 12), not the probe-start baseline (110).
      // （6 期間 × 2 サンプル × 10 ティック: 失敗の証拠にはプローブ開始時のベースライン（110）ではなく、
      // タイムアウト側のサンプル（12 回目の呼び出し）が載っていなければならない）
      lastSample: { state: 'R', cpuTicks: 120 },
    });
  });

  // 【補足】CPU が進まないタイムアウトで計上された失敗カウント（strike）は、間に「忙しい延長」が
  // 挟まってもリセットされないことを確認。延長でカウントが消えると、忙しい期間と停止期間を交互に
  // 繰り返す子プロセスが永遠に失敗判定を逃れてしまう。
  // sampleProcess は 1〜3 回目が 100（停止状態 'T'）、4 回目以降が 110（実行中 'R'）を返す。
  it('keeps charged strikes across a busy extension', async () => {
    vi.useFakeTimers();
    const probe = vi.fn(() => new Promise<never>(() => {}));
    const onFailure = vi.fn();
    const onBusyExtension = vi.fn();
    let calls = 0;
    const sampleProcess = vi.fn((): ChannelProcessSample => {
      calls++;
      return {
        cpuTicks: calls <= 3 ? 100 : 110,
        state: calls <= 3 ? 'T' : 'R',
        wchan: '',
        rssBytes: 1024,
      };
    });
    startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => 0,
      sampleProcess,
      onBusyExtension,
    });

    // window 1: zero CPU -> strike 1; window 2: CPU advances -> extension
    // (must NOT clear the strike); window 3: zero CPU -> strike 2 -> fail.
    // （期間 1: CPU 進まず → strike 1。期間 2: CPU が進む → 延長（strike を消してはならない）。
    // 期間 3: CPU 進まず → strike 2 → 失敗）
    await vi.advanceTimersByTimeAsync(
      CHANNEL_LIVENESS_INTERVAL_MS + 3 * CHANNEL_LIVENESS_PROBE_TIMEOUT_MS,
    );
    expect(onBusyExtension).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure.mock.calls[0]?.[0].evidence).toMatchObject({
      consecutiveTimeouts: 2,
      busyExtensions: 1,
      lastCpuDeltaTicks: 0,
    });
  });

  // 【補足】サンプルは取れるが CPU ティックが全く進まない（停止状態 'T'、wchan='stop'）場合は、
  // 延長せず通常どおり 2 回のタイムアウトで失敗し、証拠にその状態が載ることを確認。
  it('charges timeouts when CPU makes no progress', async () => {
    vi.useFakeTimers();
    const probe = vi.fn(() => new Promise<never>(() => {}));
    const onFailure = vi.fn();
    const onBusyExtension = vi.fn();
    const sampleProcess = vi.fn(
      (): ChannelProcessSample => ({
        cpuTicks: 100,
        state: 'T',
        wchan: 'stop',
        rssBytes: 2048,
      }),
    );
    startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => 0,
      sampleProcess,
      onBusyExtension,
    });

    await vi.advanceTimersByTimeAsync(
      CHANNEL_LIVENESS_INTERVAL_MS + 2 * CHANNEL_LIVENESS_PROBE_TIMEOUT_MS,
    );
    expect(onBusyExtension).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledOnce();
    const failure = onFailure.mock.calls[0]?.[0];
    expect(failure).toMatchObject({ code: CHANNEL_LIVENESS_TIMEOUT_CODE });
    expect(failure.evidence).toMatchObject({
      consecutiveTimeouts: 2,
      busyExtensions: 0,
      lastCpuDeltaTicks: 0,
      lastSample: { state: 'T', wchan: 'stop' },
    });
  });

  // 【補足】sampleProcess を渡さない場合（プロセス情報が取れない環境）でも従来どおり 2 回のタイムアウトで
  // 失敗し、証拠のサンプル関連フィールドは undefined になることを確認。
  it('reports undefined evidence fields without a sampler', async () => {
    vi.useFakeTimers();
    const probe = vi.fn(() => new Promise<never>(() => {}));
    const onFailure = vi.fn();
    startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => 0,
    });

    await vi.advanceTimersByTimeAsync(
      CHANNEL_LIVENESS_INTERVAL_MS + 2 * CHANNEL_LIVENESS_PROBE_TIMEOUT_MS,
    );
    expect(onFailure).toHaveBeenCalledOnce();
    const failure = onFailure.mock.calls[0]?.[0];
    expect(failure).toMatchObject({ code: CHANNEL_LIVENESS_TIMEOUT_CODE });
    expect(failure.evidence).toMatchObject({
      consecutiveTimeouts: 2,
      busyExtensions: 0,
    });
    expect(failure.evidence.lastSample).toBeUndefined();
    expect(failure.evidence.lastCpuDeltaTicks).toBeUndefined();
  });

  // 【補足】忙しい延長が 1 回計上された後にプローブが成功すると、延長カウントが 0 にリセットされることを確認。
  // 流れ: 1 回目タイムアウト（CPU 進行 → 延長 1）→ 即時再プローブが成功 → 通常間隔へ →
  // busy=false にして 3 回目以降は応答なし・CPU 進まず → 2 回のタイムアウトで失敗（busyExtensions は 0）。
  it('resets busy extensions after a successful probe', async () => {
    vi.useFakeTimers();
    const probe = vi
      .fn<(nonce: number) => Promise<unknown>>()
      .mockImplementationOnce(() => new Promise<never>(() => {}))
      .mockImplementationOnce(async (nonce) => ({
        v: CHANNEL_LIVENESS_VERSION,
        nonce,
      }))
      .mockImplementation(() => new Promise<never>(() => {}));
    const onFailure = vi.fn();
    const onBusyExtension = vi.fn();
    let busy = true;
    let ticks = 0;
    const sampleProcess = vi.fn(
      (): ChannelProcessSample => ({
        cpuTicks: busy ? (ticks += 10) : 100,
        state: busy ? 'R' : 'T',
        wchan: '',
        rssBytes: 1024,
      }),
    );
    startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => 0,
      sampleProcess,
      onBusyExtension,
    });

    await vi.advanceTimersByTimeAsync(
      CHANNEL_LIVENESS_INTERVAL_MS + CHANNEL_LIVENESS_PROBE_TIMEOUT_MS,
    );
    expect(onBusyExtension).toHaveBeenCalledOnce();
    expect(onFailure).not.toHaveBeenCalled();

    busy = false;
    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_INTERVAL_MS);
    expect(onFailure).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2 * CHANNEL_LIVENESS_PROBE_TIMEOUT_MS);
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure.mock.calls[0]?.[0].evidence).toMatchObject({
      consecutiveTimeouts: 2,
      busyExtensions: 0,
    });
  });

  // 【補足】デーモン側のタイマー遅延（local_delay）が起きると、忙しい延長カウントもリセットされることを確認。
  // 延長 1 回の後に遅延を起こし、次の CPU 進行タイムアウトで再び「1 回目の延長」（extension: 1）として通知される。
  it('resets busy extensions after a delayed callback', async () => {
    vi.useFakeTimers();
    let monotonicNow = 0;
    const probe = vi.fn(() => new Promise<never>(() => {}));
    const onFailure = vi.fn();
    const onBusyExtension = vi.fn();
    let ticks = 0;
    const sampleProcess = vi.fn(
      (): ChannelProcessSample => ({
        cpuTicks: (ticks += 10),
        state: 'R',
        wchan: '',
        rssBytes: 1024,
      }),
    );
    startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => monotonicNow,
      sampleProcess,
      onBusyExtension,
    });

    await vi.advanceTimersByTimeAsync(
      CHANNEL_LIVENESS_INTERVAL_MS + CHANNEL_LIVENESS_PROBE_TIMEOUT_MS,
    );
    expect(onBusyExtension).toHaveBeenCalledTimes(1);
    expect(onBusyExtension).toHaveBeenLastCalledWith(
      expect.objectContaining({ extension: 1 }),
    );

    monotonicNow =
      CHANNEL_LIVENESS_PROBE_TIMEOUT_MS +
      CHANNEL_LIVENESS_TIMER_LATE_TOLERANCE_MS +
      1;
    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_PROBE_TIMEOUT_MS);
    expect(onFailure).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_PROBE_TIMEOUT_MS);
    expect(onBusyExtension).toHaveBeenCalledTimes(2);
    expect(onBusyExtension).toHaveBeenLastCalledWith(
      expect.objectContaining({ extension: 1 }),
    );
    expect(onFailure).not.toHaveBeenCalled();
  });

  // 【補足】途中からプロセスサンプルが取れなくなった（undefined を返す）場合、CPU 差分を計算できないので
  // 延長ではなく通常の失敗カウントとして計上されることを確認。
  // 期間 1: サンプル 2 つとも有り・CPU 進行 → 延長 1。期間 2・3: サンプル無し → strike 1, 2 → 失敗。
  it('charges a timeout when the mid-sequence sample goes missing', async () => {
    vi.useFakeTimers();
    const probe = vi.fn(() => new Promise<never>(() => {}));
    const onFailure = vi.fn();
    let calls = 0;
    let ticks = 0;
    const sampleProcess = vi.fn((): ChannelProcessSample | undefined => {
      calls++;
      if (calls <= 2) {
        return {
          cpuTicks: (ticks += 10),
          state: 'R',
          wchan: '',
          rssBytes: 1024,
        };
      }
      return undefined;
    });
    startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => 0,
      sampleProcess,
    });

    await vi.advanceTimersByTimeAsync(
      CHANNEL_LIVENESS_INTERVAL_MS + 3 * CHANNEL_LIVENESS_PROBE_TIMEOUT_MS,
    );
    expect(onFailure).toHaveBeenCalledOnce();
    const failure = onFailure.mock.calls[0]?.[0];
    expect(failure).toMatchObject({ code: CHANNEL_LIVENESS_TIMEOUT_CODE });
    expect(failure.evidence).toMatchObject({
      consecutiveTimeouts: 2,
      busyExtensions: 1,
    });
    expect(failure.evidence.lastSample).toBeUndefined();
    expect(failure.evidence.lastCpuDeltaTicks).toBeUndefined();
  });

  // 【補足】プローブ開始時のサンプルはあるが、タイムアウト時にはサンプルが取れない（プローブ期間中に
  // 子プロセスが死んだ）場合も、延長ではなく失敗カウントとして計上され、2 回で失敗することを確認。
  it('charges strikes when the agent dies inside the probe window', async () => {
    vi.useFakeTimers();
    const probe = vi.fn(() => new Promise<never>(() => {}));
    const onFailure = vi.fn();
    let calls = 0;
    const sampleProcess = vi.fn((): ChannelProcessSample | undefined => {
      calls++;
      if (calls === 1) {
        return { cpuTicks: 10, state: 'R', wchan: '', rssBytes: 1024 };
      }
      return undefined;
    });
    startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => 0,
      sampleProcess,
    });

    await vi.advanceTimersByTimeAsync(
      CHANNEL_LIVENESS_INTERVAL_MS + 2 * CHANNEL_LIVENESS_PROBE_TIMEOUT_MS,
    );
    expect(onFailure).toHaveBeenCalledOnce();
    const failure = onFailure.mock.calls[0]?.[0];
    expect(failure).toMatchObject({ code: CHANNEL_LIVENESS_TIMEOUT_CODE });
    expect(failure.evidence).toMatchObject({
      consecutiveTimeouts: 2,
      busyExtensions: 0,
    });
    expect(failure.evidence.lastSample).toBeUndefined();
    expect(failure.evidence.lastCpuDeltaTicks).toBeUndefined();
  });

  // 【補足】逆に、プローブ開始時（奇数回目）のサンプルが無く、タイムアウト側（偶数回目）だけある場合も、
  // 差分を計算できないので失敗カウントとして計上されることを確認。証拠の lastSample にはタイムアウト側の
  // サンプルが入り、lastCpuDeltaTicks は undefined。
  it('charges strikes when only the timeout-side sample exists', async () => {
    vi.useFakeTimers();
    const probe = vi.fn(() => new Promise<never>(() => {}));
    const onFailure = vi.fn();
    let calls = 0;
    const sampleProcess = vi.fn((): ChannelProcessSample | undefined => {
      calls++;
      if (calls % 2 === 0) {
        return { cpuTicks: 10, state: 'R', wchan: '', rssBytes: 1024 };
      }
      return undefined;
    });
    startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => 0,
      sampleProcess,
    });

    await vi.advanceTimersByTimeAsync(
      CHANNEL_LIVENESS_INTERVAL_MS + 2 * CHANNEL_LIVENESS_PROBE_TIMEOUT_MS,
    );
    expect(onFailure).toHaveBeenCalledOnce();
    const failure = onFailure.mock.calls[0]?.[0];
    expect(failure).toMatchObject({ code: CHANNEL_LIVENESS_TIMEOUT_CODE });
    expect(failure.evidence).toMatchObject({
      consecutiveTimeouts: 2,
      busyExtensions: 0,
      lastSample: { state: 'R' },
    });
    expect(failure.evidence.lastCpuDeltaTicks).toBeUndefined();
  });

  // 【補足】デーモン側の遅延（local_delay）でプローブ待ちをやり直すとき、CPU の基準サンプル（ベースライン）を
  // 取り直すことを確認（channel-liveness.ts の「baselineSample = options.sampleProcess?.()」）。
  // 遅延前に消費された CPU（100 → 500）を遅延後の期間の「忙しさ」として数えてしまうと、
  // 実際には停止している子を誤って延長してしまう。取り直した後は CPU が進まないので 2 回で失敗する。
  it('re-baselines the CPU window after a local delay', async () => {
    vi.useFakeTimers();
    let monotonicNow = 0;
    const probe = vi.fn(() => new Promise<never>(() => {}));
    const onFailure = vi.fn();
    const onBusyExtension = vi.fn();
    let calls = 0;
    const sampleProcess = vi.fn((): ChannelProcessSample => {
      calls++;
      // CPU burned before the local delay (call 1) must not credit the
      // post-delay window: the refreshed baseline (call 2) already includes
      // it, and the agent is zero-CPU inside every window afterwards.
      // （ローカル遅延の前（1 回目の呼び出し）に消費した CPU を、遅延後の期間の功績にしてはならない:
      // 取り直したベースライン（2 回目の呼び出し）が既にそれを含んでおり、以降のどの期間でも
      // エージェントの CPU 消費はゼロである）
      return {
        cpuTicks: calls === 1 ? 100 : 500,
        state: 'T',
        wchan: '',
        rssBytes: 1024,
      };
    });
    startChannelLivenessMonitor({
      probe,
      onFailure,
      isActive: () => true,
      now: () => monotonicNow,
      sampleProcess,
      onBusyExtension,
    });

    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_INTERVAL_MS);
    monotonicNow =
      CHANNEL_LIVENESS_PROBE_TIMEOUT_MS +
      CHANNEL_LIVENESS_TIMER_LATE_TOLERANCE_MS +
      1;
    await vi.advanceTimersByTimeAsync(CHANNEL_LIVENESS_PROBE_TIMEOUT_MS);
    expect(onFailure).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2 * CHANNEL_LIVENESS_PROBE_TIMEOUT_MS);
    expect(onBusyExtension).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure.mock.calls[0]?.[0].evidence).toMatchObject({
      consecutiveTimeouts: 2,
      busyExtensions: 0,
      lastCpuDeltaTicks: 0,
    });
  });
});
