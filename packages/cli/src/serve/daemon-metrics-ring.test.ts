/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  DaemonMetricsRing,
  type DaemonMetricsGauges,
} from './daemon-metrics-ring.js';
import { computeCpuPercent } from '../runtime/cpu-percent.js';

// 【補足】このファイルの役割: daemon-metrics-ring.ts の DaemonMetricsRing（`qwen serve` デーモンの
// メトリクスを時間窓ごとのバケットにまとめて固定長リングバッファに貯めるクラス）と、
// runtime/cpu-percent.ts の computeCpuPercent（CPU 使用率の計算）の単体テスト。
// 本番では run-qwen-serve.ts が record*() でイベントを記録し、タイマーで sample() を呼んで
// 窓を確定（seal）する。ここではタイマーを使わず、sample(t, gauges) を直接呼んで
// 「窓の集計値（window aggregates）」と「その瞬間の値（gauges）」が正しく記録されるかを検証する。
// 結果は daemon-status.ts 経由でステータス API → Web UI のグラフに使われるため、
// NaN や負値が混ざると JSON が null になったりグラフが壊れたりする。その防御もここで確認している。

// 【補足】sample() に渡す「ゲージ値」（seal 時点の瞬間値）の固定セット。
// 各テストで「ゲージはそのままバケットにコピーされるか」を確認するための既知の値。
const GAUGES: DaemonMetricsGauges = {
  cpuPercent: 12,
  rssBytes: 100,
  heapUsedBytes: 50,
  activeSessions: 2,
  activePrompts: 1,
  queuedPrompts: 3,
  eventLoopLagP99Ms: 3,
  sseConnections: 4,
  wsConnections: 1,
  acpConnections: 2,
  rateLimitRejected: 5,
  childCpuPercent: 7,
  childRssBytes: 200,
};

describe('DaemonMetricsRing', () => {
  // 【補足】HTTP リクエストの件数・エラー件数（4xx/5xx）を合計し、レイテンシの
  // パーセンタイル（p50/p95）を窓ごとに計算できるかを検証する基本ケース。
  it('sums requests/errors and computes latency percentiles per window', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.recordRequest(10, 200);
    ring.recordRequest(20, 200);
    ring.recordRequest(30, 500); // error (5xx) （エラー扱い: 5xx）
    ring.recordRequest(100, 404); // error (4xx) （エラー扱い: 4xx）
    ring.sample(1000, GAUGES);
    // 【補足】snapshot() はバケット配列（古い順）を返す。分割代入 `const [b]` で先頭要素を取り出している。
    const [b] = ring.snapshot();
    expect(b.requests).toBe(4);
    expect(b.errors).toBe(2);
    // nearest-rank p50 of [10,20,30,100] -> ceil(.5*4)=2 -> idx1 -> 20
    // 最近傍順位法（nearest-rank）での [10,20,30,100] の p50 → ceil(0.5*4)=2 番目 → インデックス 1 → 20
    expect(b.latencyP50Ms).toBe(20);
    expect(b.latencyP95Ms).toBe(100);
    // gauges are snapshot verbatim at seal time
    // ゲージは seal（窓確定）した時点の値がそのままコピーされる
    expect(b.rssBytes).toBe(100);
    expect(b.activePrompts).toBe(1);
    expect(b.eventLoopLagP99Ms).toBe(3);
    expect(b.t).toBe(1000);
  });

  // 【補足】LLM の入力/出力トークン数の増分が窓内で合計されること、プロンプト完了数・
  // プロンプト処理時間・キュー待ち時間の p95 が記録されることを検証する。
  it('sums token increments and counts completed prompts', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.recordTokens(100, 20);
    ring.recordTokens(50, 10); // a second round in the same window （同じ窓内の 2 回目のやり取り）
    ring.recordPromptDuration(1200);
    ring.recordPromptQueueWait(300);
    ring.sample(1000, GAUGES);
    const [b] = ring.snapshot();
    expect(b.tokensIn).toBe(150);
    expect(b.tokensOut).toBe(30);
    expect(b.promptsCompleted).toBe(1);
    expect(b.promptDurationP95Ms).toBe(1200);
    expect(b.promptQueueWaitP95Ms).toBe(300);
  });

  // 【補足】LLM API の往復時間（round-trip）のパーセンタイルと、パイプ（子プロセスとの
  // 入出力ストリーム）の送受信バイト数が記録され、次の窓では 0 にリセットされることを検証する。
  it('records LLM round-trip + pipe bytes, snapshots new gauges, and resets them', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.recordLlmDuration(2000);
    ring.recordLlmDuration(8000);
    ring.recordPipe('inbound', 1024);
    ring.recordPipe('inbound', 512);
    ring.recordPipe('outbound', 256);
    ring.sample(1000, GAUGES);
    const [b] = ring.snapshot();
    // LLM round-trip percentiles over [2000, 8000]
    // [2000, 8000] に対する LLM 往復時間のパーセンタイル
    expect(b.llmApiP50Ms).toBe(2000);
    expect(b.llmApiP95Ms).toBe(8000);
    // pipe bytes summed per direction
    // パイプのバイト数は方向（inbound/outbound）ごとに合計される
    expect(b.pipeInBytes).toBe(1536);
    expect(b.pipeOutBytes).toBe(256);
    // new gauges snapshot verbatim
    // 追加されたゲージもそのままコピーされる
    expect(b.cpuPercent).toBe(12);
    expect(b.queuedPrompts).toBe(3);
    expect(b.sseConnections).toBe(4);
    expect(b.wsConnections).toBe(1);
    expect(b.acpConnections).toBe(2);
    expect(b.rateLimitRejected).toBe(5);
    expect(b.childCpuPercent).toBe(7);
    expect(b.childRssBytes).toBe(200);
    // window aggregates reset on the next seal
    // 窓の集計値は次の seal でリセットされる（2 つ目のバケットは 0 になる）
    ring.sample(2000, GAUGES);
    const nb = ring.snapshot()[1];
    expect(nb.llmApiP50Ms).toBe(0);
    expect(nb.pipeInBytes).toBe(0);
    expect(nb.pipeOutBytes).toBe(0);
  });

  // 【補足】モデル API のエラー数と自動リトライ数が窓ごとに合計されること、
  // 不正値（NaN・負数）が合計を汚染しないこと、次の窓でリセットされることを検証する。
  it('sums model API errors + automatic retries per window and resets them', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.recordApiActivity(1, 1); // a transient error that was retried （一時的エラーが 1 回発生し、1 回リトライされた）
    ring.recordApiActivity(2, 0); // two errors in a later round, no retry （後のラウンドでエラー 2 回、リトライなし）
    ring.recordApiActivity(0, 3); // three retries in another round （別のラウンドでリトライ 3 回）
    // Malformed / non-positive increments are ignored, never poison the total.
    // 不正な値や 0 以下の増分は無視され、合計値を汚染しない。
    ring.recordApiActivity(Number.NaN, -5);
    ring.sample(1000, GAUGES);
    const [b] = ring.snapshot();
    expect(b.llmApiErrors).toBe(3);
    expect(b.llmApiRetries).toBe(4);
    // Window aggregates reset on the next seal (idle window reads clean zero).
    // 窓の集計値は次の seal でリセットされる（活動のない窓はきれいに 0 と読める）。
    ring.sample(2000, GAUGES);
    const nb = ring.snapshot()[1];
    expect(nb.llmApiErrors).toBe(0);
    expect(nb.llmApiRetries).toBe(0);
  });

  // 【補足】累積器（accumulator）が seal ごとにリセットされ、前の窓の値が次の窓に
  // 持ち越されないことを検証する。持ち越されるとグラフ上で活動量が二重計上されてしまう。
  it('resets accumulators after each seal (idle window reads clean zero)', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.recordRequest(10, 200);
    ring.recordTokens(100, 20);
    ring.sample(1000, GAUGES);
    ring.sample(2000, GAUGES); // no activity in the second window （2 つ目の窓では活動なし）
    const buckets = ring.snapshot();
    expect(buckets).toHaveLength(2);
    expect(buckets[1].requests).toBe(0);
    expect(buckets[1].tokensIn).toBe(0);
    expect(buckets[1].latencyP50Ms).toBe(0);
    // gauges still reported even in an idle window
    // 活動のない窓でもゲージ（瞬間値）は報告される
    expect(buckets[1].activeSessions).toBe(2);
  });

  // 【補足】容量（capacity）を超えたら最も古いバケットから捨てられ、残った順序は
  // 古い→新しいのまま保たれることを検証する（リングバッファの基本動作）。
  it('evicts oldest buckets past capacity, preserving order', () => {
    const ring = new DaemonMetricsRing({ capacity: 3 });
    for (let i = 0; i < 5; i++) {
      ring.recordRequest(i, 200);
      ring.sample(i * 1000, GAUGES);
    }
    const buckets = ring.snapshot();
    expect(buckets).toHaveLength(3);
    // t=0 and t=1000 evicted; retained oldest→newest is 2000,3000,4000
    // t=0 と t=1000 は追い出され、残るのは古い順に 2000, 3000, 4000
    expect(buckets.map((b) => b.t)).toEqual([2000, 3000, 4000]);
  });

  // 【補足】有限でない値（NaN/Infinity）や負の値を防御的に弾くことを検証する。
  // リクエスト件数自体は数えるが、不正な所要時間はパーセンタイル計算のサンプルに入れない。
  it('rejects non-finite / negative inputs defensively', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.recordTokens(NaN, -5); // both rejected （両方とも拒否される）
    ring.recordRequest(-1, 200); // counts, but -1 not sampled for percentile （件数には数えるが、-1 はパーセンタイルのサンプルに入れない）
    ring.recordPromptQueueWait(Infinity); // rejected from percentile sample （パーセンタイルのサンプルから除外される）
    ring.sample(1000, GAUGES);
    const [b] = ring.snapshot();
    expect(b.tokensIn).toBe(0);
    expect(b.tokensOut).toBe(0);
    expect(b.requests).toBe(1);
    expect(b.latencyP50Ms).toBe(0);
    expect(b.promptQueueWaitP95Ms).toBe(0);
  });

  // 【補足】パイプのバイト数にも同様の防御があることを検証する。
  it('rejects non-finite / negative pipe byte counts defensively', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.recordPipe('inbound', NaN); // rejected （拒否される）
    ring.recordPipe('inbound', -100); // rejected (negative) （負数なので拒否される）
    ring.recordPipe('outbound', Infinity); // rejected （拒否される）
    ring.recordPipe('outbound', -1); // rejected (negative) （負数なので拒否される）
    ring.recordPipe('inbound', 512); // valid → counts （有効 → 加算される）
    ring.sample(1000, GAUGES);
    const [b] = ring.snapshot();
    expect(b.pipeInBytes).toBe(512);
    expect(b.pipeOutBytes).toBe(0);
  });

  // 【補足】1 つの窓で保持するパーセンタイル用サンプル数に上限（MAX_SAMPLES_PER_WINDOW）が
  // あることを検証する。大量リクエスト時にメモリが際限なく増えるのを防ぐための上限で、
  // 件数カウンタ自体は上限を超えても正確に数え続ける。
  it('caps per-window percentile samples but still counts every request', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    // Push well past MAX_SAMPLES_PER_WINDOW (4096) durations in one window.
    // 1 つの窓に MAX_SAMPLES_PER_WINDOW（4096）を大きく超える数の所要時間を投入する。
    for (let i = 0; i < 5000; i++) {
      ring.recordRequest(i + 1, 200); // duration 1..5000, all finite/positive （所要時間 1〜5000、すべて有限かつ正）
    }
    ring.sample(1000, GAUGES);
    const [b] = ring.snapshot();
    // The plain counter accrues the full 5000 requests past the cap...
    // 単純な件数カウンタは上限を超えても 5000 件すべてを数える…
    expect(b.requests).toBe(5000);
    // ...but only the first 4096 durations feed the percentile sample, so p95
    // is nearest-rank over [1..4096] = ceil(0.95*4096)=3892 → 3892. Were the
    // full 5000 sampled it would be ceil(0.95*5000)=4750 → 4750, so this value
    // pins the truncation.
    //
    // 日本語
    // …しかしパーセンタイルのサンプルに入るのは最初の 4096 件だけなので、p95 は
    // [1..4096] に対する最近傍順位法で ceil(0.95*4096)=3892 → 3892 になる。
    // もし 5000 件すべてをサンプルしていれば ceil(0.95*5000)=4750 → 4750 になるので、
    // この値によって「切り捨てが起きていること」を確定的に検証できる。
    expect(b.latencyP95Ms).toBe(3892);
  });

  // 【補足】ゲージに NaN/Infinity が渡されても 0 に置き換えることを検証する。
  // JSON.stringify は NaN や Infinity を null に変換するため、そのまま API で返すと
  // クライアント側のグラフ描画で数値でない値が混入してしまう。
  it('sanitizes non-finite gauges to 0 so they never serialize as JSON null', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.sample(1000, {
      ...GAUGES,
      cpuPercent: NaN,
      eventLoopLagP99Ms: Number.POSITIVE_INFINITY,
      rssBytes: Number.NEGATIVE_INFINITY,
    });
    const [b] = ring.snapshot();
    expect(b.cpuPercent).toBe(0);
    expect(b.eventLoopLagP99Ms).toBe(0);
    expect(b.rssBytes).toBe(0);
    // finite gauges still pass through untouched
    // 有限のゲージはそのまま通過する
    expect(b.activeSessions).toBe(2);
    expect(b.childRssBytes).toBe(200);
  });

  // 【補足】snapshot() が内部配列そのものではなくコピーを返すことを検証する。
  // 呼び出し側（ステータス API など）が戻り値を変更しても、リング内部の状態は壊れない。
  it('snapshot returns a copy (mutating it does not corrupt the ring)', () => {
    const ring = new DaemonMetricsRing({ capacity: 10 });
    ring.sample(1000, GAUGES);
    const snap = ring.snapshot();
    snap.push({ ...snap[0], t: 9999 });
    expect(ring.snapshot()).toHaveLength(1);
  });
});

// 【補足】computeCpuPercent(前回サンプル, 今回サンプル, 経過ミリ秒, コア数) の検証。
// process.cpuUsage() が返すマイクロ秒単位の CPU 時間の差分を、経過時間とコア数で割って
// 0〜100% に正規化・クランプ（範囲内に丸め込む）する関数。デーモンの cpuPercent ゲージに使われる。
describe('computeCpuPercent', () => {
  // 【補足】NodeJS.CpuUsage（{ user, system } マイクロ秒）を作るテスト用ヘルパー。
  const cpu = (userUs: number, systemUs: number): NodeJS.CpuUsage => ({
    user: userUs,
    system: systemUs,
  });

  // 【補足】サンプル取得に失敗した（null）場合は計算できないので 0 を返すことを検証する。
  it('returns 0 when either sample is null (failed/absent read)', () => {
    expect(computeCpuPercent(null, cpu(1_000_000, 0), 1000, 1)).toBe(0);
    expect(computeCpuPercent(cpu(0, 0), null, 1000, 1)).toBe(0);
    expect(computeCpuPercent(null, null, 1000, 1)).toBe(0);
  });

  it('returns 0 for a non-positive window', () => {
    expect(computeCpuPercent(cpu(0, 0), cpu(1_000_000, 0), 0, 1)).toBe(0);
    expect(computeCpuPercent(cpu(0, 0), cpu(1_000_000, 0), -5, 1)).toBe(0);
  });

  it('returns 0 for a non-positive core count', () => {
    expect(computeCpuPercent(cpu(0, 0), cpu(1_000_000, 0), 1000, 0)).toBe(0);
  });

  // 【補足】経過時間（0 以下）やコア数（0 以下）が不正なら 0 除算を避けて 0 を返す（上の 2 ケース）。
  // 以下は正常系: CPU 時間差分 ÷（経過時間 × コア数）で百分率を求める。
  it('computes a normalized, clamped windowed percent', () => {
    // 1s of CPU (1e6 µs user) over a 1000ms wall window on 1 core = 100%.
    // 1 コアで実時間 1000ms の間に CPU 時間 1 秒（user 1e6 µs）を使えば 100%。
    expect(computeCpuPercent(cpu(0, 0), cpu(1_000_000, 0), 1000, 1)).toBe(100);
    // Same delta across 4 cores = 25%.
    // 同じ差分でも 4 コアなら 25%。
    expect(computeCpuPercent(cpu(0, 0), cpu(1_000_000, 0), 1000, 4)).toBe(25);
    // 0.5s user + 0.5s system over 2000ms on 1 core = 50%.
    // 1 コアで 2000ms の間に user 0.5 秒 + system 0.5 秒なら 50%。
    expect(computeCpuPercent(cpu(0, 0), cpu(500_000, 500_000), 2000, 1)).toBe(
      50,
    );
  });

  it('clamps a huge delta to 100 (phantom-spike guard)', () => {
    // An init baseline of {0,0} then a big first read would exceed 100 without
    // the clamp — the exact spike the null-init guard is designed to prevent.
    // 初期基準値を {0,0} にして最初に大きな値を読むと、クランプが無ければ 100 を超えてしまう。
    // これはまさに「基準値を null で初期化する」ガードが防ごうとしている幻のスパイク（phantom spike）。
    expect(computeCpuPercent(cpu(0, 0), cpu(999_000_000, 0), 1000, 1)).toBe(
      100,
    );
  });

  // 【補足】CPU 時間が減少した（単調増加でない）異常値でも、負の % ではなく 0 にクランプされることを検証する。
  it('clamps a negative delta to 0 (non-monotonic cpuUsage)', () => {
    expect(computeCpuPercent(cpu(1_000_000, 0), cpu(0, 0), 1000, 1)).toBe(0);
  });
});
