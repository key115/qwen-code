/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモンと ACP エージェント子プロセス間のチャネルの「生存監視
// （liveness monitor）」。一定間隔で ping（プローブ）を送り、応答が無ければチャネルを失敗扱いにする。
// - 呼び出し元: channel-startup.ts（チャネル起動後に startChannelLivenessMonitor を開始）。
//   プローブの実体は ACP の拡張メソッド（SERVE_STATUS_EXT_METHODS.channelPing）で、子プロセス側
//   （packages/cli/src/acp-integration）が { v, nonce } をそのまま返す。
// - 失敗時: onFailure → channel-startup.ts が証拠をログに書いてから transportGuard.fail() か kill。
// 判定の工夫:
// 1. 応答が無くても子プロセスの CPU 時間が増えていれば「忙しいだけ」とみなし、上限付きで猶予を延長する。
// 2. デーモン自身のタイマーが大幅に遅れた（イベントループ停滞・スリープ復帰等）場合は、
//    子の責任ではないのでカウンターをリセットしてやり直す（local_delay）。
import { performance } from 'node:perf_hooks';
import { CHANNEL_LIVENESS_VERSION } from './bridgeTypes.js';
import type { ChannelProcessSample } from './channel-process-sample.js';
import { raceLongLived } from './race-long-lived.js';

// 【補足】プローブ間隔（15 秒）、1 回のプローブの応答待ち上限（10 秒）、連続タイムアウトで
// 失敗とみなす回数（2 回）、タイマーの遅延をデーモン側の問題とみなす許容幅（1 秒）。
export const CHANNEL_LIVENESS_INTERVAL_MS = 15_000;
export const CHANNEL_LIVENESS_PROBE_TIMEOUT_MS = 10_000;
export const CHANNEL_LIVENESS_FAILURE_THRESHOLD = 2;
export const CHANNEL_LIVENESS_TIMER_LATE_TOLERANCE_MS = 1_000;
/**
 * CPU-advancing timeouts accumulated since the last successful probe that
 * are tolerated before the channel is failed anyway. A busy agent (GC
 * pause, heavy synchronous work, scheduling delay) is not a dead agent,
 * but an agent stuck in a busy loop consumes CPU forever — the grace must
 * stay bounded so its sessions are still torn down and recovered.
 *
 * 日本語
 * 最後に成功したプローブ以降に蓄積された「CPU が進んでいたタイムアウト」を、それでもチャネルを
 * 失敗させるまでに何回まで許容するか。忙しいエージェント（GC の停止、重い同期処理、
 * スケジューリング遅延）は死んだエージェントではないが、ビジーループで固まったエージェントは
 * 永遠に CPU を消費する — 猶予は有限にして、そのセッションも最終的には破棄・回復されるようにする。
 */
export const CHANNEL_LIVENESS_BUSY_EXTENSION_LIMIT = 6;

// 【補足】失敗の種類を表すエラーコード。TIMEOUT は応答なし、PROTOCOL_ERROR は応答が不正
// （nonce やバージョンの不一致）またはプローブが reject された場合。
export const CHANNEL_LIVENESS_TIMEOUT_CODE = 'acp_channel_liveness_timeout';
export const CHANNEL_LIVENESS_PROTOCOL_ERROR_CODE =
  'acp_channel_liveness_protocol_error';

/**
 * Process state captured at failure time, before the SIGKILL destroys the
 * scene. `lastCpuDeltaTicks` is the CPU progress across the final probe
 * window; `undefined` means no trustworthy sample pair was available.
 *
 * 日本語
 * SIGKILL で現場が消える前に、失敗時点で取得したプロセス状態。`lastCpuDeltaTicks` は最後の
 * プローブ期間中の CPU の進み量で、`undefined` は信用できるサンプルの組が得られなかったことを意味する。
 */
export interface ChannelLivenessEvidence {
  lastSample?: ChannelProcessSample;
  lastCpuDeltaTicks?: number;
  consecutiveTimeouts: number;
  busyExtensions: number;
}

// 【補足】「忙しいので猶予を延長した」ことを通知する情報。extension は何回目の延長か、limit は上限。
export interface ChannelLivenessBusyExtension {
  extension: number;
  limit: number;
  cpuDeltaTicks: number;
  /** Timeout-side snapshot, so grace lines carry the same evidence as kills. （タイムアウト時点のスナップショット。猶予のログ行にも kill 時と同じ証拠を載せるため） */
  sample?: ChannelProcessSample;
}

// 【補足】生存監視の失敗を表すエラー。コンストラクター引数の `readonly code` は TypeScript の
// 「パラメータプロパティ」で、引数宣言だけでフィールド定義と代入を兼ねる（Java では
// フィールド宣言 + this.code = code を書くところ）。code の型は 2 つの定数のリテラル型のユニオン。
export class ChannelLivenessFailure extends Error {
  constructor(
    readonly code:
      | typeof CHANNEL_LIVENESS_TIMEOUT_CODE
      | typeof CHANNEL_LIVENESS_PROTOCOL_ERROR_CODE,
    readonly evidence?: ChannelLivenessEvidence,
  ) {
    super(
      code === CHANNEL_LIVENESS_TIMEOUT_CODE
        ? 'ACP channel failed consecutive liveness probes'
        : 'ACP channel returned an invalid liveness response',
    );
    this.name = 'ChannelLivenessFailure';
  }
}

// 【補足】監視の設定。probe はプローブ送信（nonce をエコーする応答を返す Promise）、
// onFailure は失敗時コールバック（1 回だけ呼ばれる）、isActive は監視を続けるべきか
// （チャネルが現役で、終了中・シャットダウン中でないか）、now はテスト用の時計差し替え。
interface ChannelLivenessMonitorOptions {
  probe(nonce: number): Promise<unknown>;
  onFailure(error: ChannelLivenessFailure): void;
  isActive(): boolean;
  now?: () => number;
  /**
   * Best-effort process snapshot, called at probe start and again on an
   * on-time timeout. When both snapshots exist and CPU ticks advanced, the
   * timeout is charged as a bounded busy extension instead of a failure
   * strike. Omitted or `undefined` results keep the original accounting.
   *
   * 日本語
   * ベストエフォートのプロセススナップショット取得。プローブ開始時と、時間どおりに発生した
   * タイムアウト時の 2 回呼ばれる。両方のスナップショットがあり CPU ティックが進んでいれば、
   * そのタイムアウトは失敗の 1 カウント（strike）ではなく、上限付きの「忙しい間の延長」として
   * 計上される。省略された場合や `undefined` が返った場合は元の集計方法のままになる。
   */
  sampleProcess?: () => ChannelProcessSample | undefined;
  onBusyExtension?: (info: ChannelLivenessBusyExtension) => void;
}

export interface ChannelLivenessMonitor {
  stop(): void;
}

// 【補足】1 回のプローブ待ちの結果を表す判別共用体（discriminated union）。`kind` の値で
// どの形かを TypeScript が絞り込める（Java の sealed interface + record に近い）。
// response=応答あり / rejected=プローブが reject / timeout=時間切れ /
// local_delay=デーモン側のタイマー遅延 / stopped=監視停止。
type ProbeOutcome =
  | { kind: 'response'; response: unknown }
  | { kind: 'rejected' }
  | { kind: 'timeout' }
  | { kind: 'local_delay' }
  | { kind: 'stopped' };

// 【補足】応答がプレーンオブジェクトで、バージョン（v）と今回送った nonce が一致するか検証する。
// nonce を照合することで、古いプローブへの遅延応答を今回の応答と誤認しないようにする。
function isValidResponse(response: unknown, nonce: number): boolean {
  return (
    typeof response === 'object' &&
    response !== null &&
    !Array.isArray(response) &&
    (response as Record<string, unknown>)['v'] === CHANNEL_LIVENESS_VERSION &&
    (response as Record<string, unknown>)['nonce'] === nonce
  );
}

// 【補足】生存監視を開始し、停止用の stop() を持つオブジェクトを返す。
// 状態: consecutiveTimeouts（CPU が進まなかった連続タイムアウト数）、busyExtensions
// （CPU が進んでいたタイムアウトの累計）、nextNonce（プローブごとの通番）。
// 流れ: schedule(15 秒) → runProbe() → 結果に応じて「次回をスケジュール」「即再プローブ」「fail」。
export function startChannelLivenessMonitor(
  options: ChannelLivenessMonitorOptions,
): ChannelLivenessMonitor {
  const now = options.now ?? (() => performance.now());
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let consecutiveTimeouts = 0;
  let busyExtensions = 0;
  let nextNonce = 0;
  // 【補足】`!`（definite assignment assertion）は「後で必ず代入される」とコンパイラーに伝える記法。
  // 下の Promise コンストラクターが同期的に代入する。stoppedOutcome は stop() 時に解決し、
  // 待機中のプローブを即座に打ち切るために使う。
  let resolveStopped!: (outcome: ProbeOutcome) => void;
  const stoppedOutcome = new Promise<ProbeOutcome>((resolve) => {
    resolveStopped = resolve;
  });

  const isActive = () => !stopped && options.isActive();
  const stop = () => {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    resolveStopped({ kind: 'stopped' });
  };
  // 【補足】失敗は 1 回だけ通知する（先に stop() して以降のプローブを止めてから onFailure）。
  const fail = (error: ChannelLivenessFailure) => {
    if (!isActive()) return;
    stop();
    options.onFailure(error);
  };
  // 【補足】予定時刻から許容幅以上遅れてタイマーが発火したか（＝デーモン側の遅延か）を判定する。
  const timerWasLate = (expectedAt: number) =>
    now() > expectedAt + CHANNEL_LIVENESS_TIMER_LATE_TOLERANCE_MS;

  // 【補足】runProbe は 1 回分のプローブを送り、結果を判定する本体。
  const runProbe = async () => {
    if (!isActive()) return;
    const nonce = nextNonce;
    // 【補足】nonce は安全な整数の上限に達したら 0 に戻す（オーバーフロー対策）。
    nextNonce = nonce === Number.MAX_SAFE_INTEGER ? 0 : Math.max(0, nonce + 1);
    let baselineSample = options.sampleProcess?.();
    // 【補足】Promise.resolve().then(...) で probe を呼ぶことで、probe が同期的に throw しても
    // reject として扱える。成功/失敗を ProbeOutcome に変換しておく。
    const response = Promise.resolve()
      .then(() => options.probe(nonce))
      .then<ProbeOutcome, ProbeOutcome>(
        (value) => ({ kind: 'response', response: value }),
        () => ({ kind: 'rejected' }),
      );

    // 【補足】ループ: 応答・タイムアウト・停止のいずれかを待つ。local_delay（デーモン側の遅延）の
    // 場合だけカウンターをリセットして同じプローブを待ち直す。raceLongLived は長寿命の
    // stoppedOutcome に反応を溜め込まない race（race-long-lived.ts 参照）。
    // timer.unref() はこのタイマーだけではプロセス終了を妨げないようにする Node の API。
    let outcome: ProbeOutcome;
    while (true) {
      const expectedAt = now() + CHANNEL_LIVENESS_PROBE_TIMEOUT_MS;
      const timeout = new Promise<ProbeOutcome>((resolve) => {
        timer = setTimeout(() => {
          timer = undefined;
          resolve(
            timerWasLate(expectedAt)
              ? { kind: 'local_delay' }
              : { kind: 'timeout' },
          );
        }, CHANNEL_LIVENESS_PROBE_TIMEOUT_MS);
        timer.unref();
      });
      outcome = await raceLongLived([response, timeout], stoppedOutcome);
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (outcome.kind === 'stopped' || !isActive()) return;
      if (outcome.kind !== 'local_delay') break;
      consecutiveTimeouts = 0;
      busyExtensions = 0;
      // The retry opens a fresh probe window; a baseline from before the
      // local delay would credit CPU burned outside that window as busy.
      // 再試行は新しいプローブ期間を開始する。ローカルの遅延より前のベースラインを使うと、
      // その期間外で消費した CPU まで「忙しい」として計上してしまう。
      baselineSample = options.sampleProcess?.();
    }

    // 【補足】応答あり: 不正ならプロトコルエラーで失敗、正しければカウンターをリセットして次回を予約。
    if (outcome.kind === 'response') {
      if (!isValidResponse(outcome.response, nonce)) {
        fail(
          new ChannelLivenessFailure(CHANNEL_LIVENESS_PROTOCOL_ERROR_CODE, {
            lastSample: options.sampleProcess?.(),
            consecutiveTimeouts,
            busyExtensions,
          }),
        );
        return;
      }
      consecutiveTimeouts = 0;
      busyExtensions = 0;
      schedule(CHANNEL_LIVENESS_INTERVAL_MS);
      return;
    }
    // 【補足】プローブが reject: 1 マイクロタスク待ってから（同時に進行したチャネル終了処理で
    // isActive が false になる猶予を与えるため【推測】）プロトコルエラーとして失敗させる。
    if (outcome.kind === 'rejected') {
      await Promise.resolve();
      if (!isActive()) return;
      fail(
        new ChannelLivenessFailure(CHANNEL_LIVENESS_PROTOCOL_ERROR_CODE, {
          lastSample: options.sampleProcess?.(),
          consecutiveTimeouts,
          busyExtensions,
        }),
      );
      return;
    }

    // 【補足】ここに来るのはタイムアウト時。開始時と現在の CPU ティックを比較する:
    // - CPU が進んでいた → busyExtensions を増やし、上限未満なら猶予延長を通知して即再プローブ。
    // - 進んでいない/サンプル不可 → consecutiveTimeouts を増やし、閾値未満なら即再プローブ。
    // いずれも上限・閾値に達したら証拠付きで TIMEOUT 失敗にする。
    const afterSample = options.sampleProcess?.();
    const cpuDeltaTicks =
      baselineSample && afterSample
        ? afterSample.cpuTicks - baselineSample.cpuTicks
        : undefined;
    if (cpuDeltaTicks !== undefined && cpuDeltaTicks > 0) {
      busyExtensions++;
      if (busyExtensions < CHANNEL_LIVENESS_BUSY_EXTENSION_LIMIT) {
        options.onBusyExtension?.({
          extension: busyExtensions,
          limit: CHANNEL_LIVENESS_BUSY_EXTENSION_LIMIT,
          cpuDeltaTicks,
          sample: afterSample,
        });
        void runProbe();
        return;
      }
    } else {
      consecutiveTimeouts++;
      if (consecutiveTimeouts < CHANNEL_LIVENESS_FAILURE_THRESHOLD) {
        void runProbe();
        return;
      }
    }
    fail(
      new ChannelLivenessFailure(CHANNEL_LIVENESS_TIMEOUT_CODE, {
        lastSample: afterSample,
        lastCpuDeltaTicks: cpuDeltaTicks,
        consecutiveTimeouts,
        busyExtensions,
      }),
    );
  };

  // 【補足】delayMs 後に次のプローブを予約する。発火が大きく遅れていたら（PC のスリープ復帰や
  // デーモンのイベントループ停滞）、カウンターをリセットして通常間隔で予約し直す。
  function schedule(delayMs: number): void {
    if (!isActive()) return;
    const expectedAt = now() + delayMs;
    timer = setTimeout(() => {
      timer = undefined;
      if (!isActive()) return;
      if (timerWasLate(expectedAt)) {
        consecutiveTimeouts = 0;
        busyExtensions = 0;
        schedule(CHANNEL_LIVENESS_INTERVAL_MS);
        return;
      }
      void runProbe();
    }, delayMs);
    timer.unref();
  }

  schedule(CHANNEL_LIVENESS_INTERVAL_MS);
  return { stop };
}
