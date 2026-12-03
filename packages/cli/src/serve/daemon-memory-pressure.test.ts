/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: daemon-memory-pressure.ts の computeDaemonMemoryPressure()（デーモンのメモリ逼迫度を
// normal / soft / hard / critical に分類する純粋関数）のユニットテスト。
// - RSS ÷ 利用可能メモリ と V8 ヒープ使用量 ÷ ヒープ上限 の 2 つの比率のうち悪い方が採用されること
// - しきい値（SOFT/HARD/CRITICAL_PRESSURE_RATIO）ちょうどの境界値の扱い
// - 0・NaN・Infinity・負数など「測れていない」値を、健康（normal）の証拠として誤報告しないこと
// 本体の呼び出し元: packages/cli/src/serve/daemon-status.ts（デーモンのステータス API に memory pressure を載せる）。
import { getHeapStatistics } from 'node:v8';
import { describe, expect, it } from 'vitest';
import {
  computeDaemonMemoryPressure,
  CRITICAL_PRESSURE_RATIO,
  HARD_PRESSURE_RATIO,
  SOFT_PRESSURE_RATIO,
} from './daemon-memory-pressure.js';

const GB = 1024 * 1024 * 1024;

// Byte counts are exact multiples of the denominator so the ratio the function
// computes is exactly the one under test — rounding between the two would put
// a boundary case on the wrong side of its threshold without failing.
//
// 日本語
// バイト数は分母（AVAILABLE）のちょうど倍数にしてあるので、関数が計算する比率はテスト対象の比率そのものになる —
// 両者の間で丸めが起きると、境界のケースがしきい値の反対側に入ってしまっても、テストが失敗しないことになる。
const AVAILABLE = 8 * GB;
// 【補足】RSS だけを変えて判定するヘルパー。ヒープ使用量は 0、ヒープ上限は 4GB、利用可能メモリは 8GB に固定する。
function pressureAtBytes(rssBytes: number) {
  return computeDaemonMemoryPressure({
    rssBytes,
    heapUsedBytes: 0,
    availableBytes: AVAILABLE,
    heapLimitBytes: 4 * GB,
  });
}

describe('computeDaemonMemoryPressure', () => {
  // 【補足】各しきい値の「1 バイト手前」と「ちょうど」を並べて、境界がどちらのレベルに入るかを検証する
  // （しきい値ちょうどは上のレベル = 「以上」で判定）。利用可能メモリを超える RSS（1.5 倍）は critical。
  it.each([
    [0, 'normal'],
    [SOFT_PRESSURE_RATIO * AVAILABLE - 1, 'normal'],
    [SOFT_PRESSURE_RATIO * AVAILABLE, 'soft'],
    [HARD_PRESSURE_RATIO * AVAILABLE - 1, 'soft'],
    [HARD_PRESSURE_RATIO * AVAILABLE, 'hard'],
    [CRITICAL_PRESSURE_RATIO * AVAILABLE - 1, 'hard'],
    [CRITICAL_PRESSURE_RATIO * AVAILABLE, 'critical'],
    [AVAILABLE * 1.5, 'critical'],
  ])('classifies %p rss bytes as %s', (rssBytes, expected) => {
    expect(pressureAtBytes(rssBytes).level).toBe(expected);
  });

  it('reports the worse of the two denominators, and which one it was', () => {
    // Heap is the one in trouble; RSS against the cgroup limit looks fine.
    // 日本語: 問題があるのはヒープの方。cgroup 上限に対する RSS は問題なさそうに見える（source は 'heap'）。
    const heapBound = computeDaemonMemoryPressure({
      rssBytes: 1 * GB,
      heapUsedBytes: Math.round(3.6 * GB),
      availableBytes: 32 * GB,
      heapLimitBytes: 4 * GB,
    });
    expect(heapBound).toMatchObject({ source: 'heap', level: 'critical' });
    expect(heapBound.ratio).toBeCloseTo(0.9, 5);

    // And the reverse: a container near its cgroup limit with a small heap.
    // 日本語: 逆のケース: cgroup 上限に近いコンテナで、ヒープは小さい（source は 'rss'）。
    const rssBound = computeDaemonMemoryPressure({
      rssBytes: Math.round(3.5 * GB),
      heapUsedBytes: Math.round(0.2 * GB),
      availableBytes: 4 * GB,
      heapLimitBytes: 4 * GB,
    });
    expect(rssBound).toMatchObject({ source: 'rss', level: 'critical' });
  });

  it('treats an unknown denominator as no pressure rather than dividing by zero', () => {
    // `availableBytes` of 0 means detection failed, which is not the same as
    // "the machine has no memory left".
    //
    // 日本語
    // `availableBytes` が 0 なのは検出に失敗したという意味で、「マシンのメモリが残っていない」とは違う。
    // 【補足】そのため RSS 側の比率は 0 とし、ゼロ除算（Infinity）にならず、判定はヒープ側に委ねる。
    const noLimit = computeDaemonMemoryPressure({
      rssBytes: 4 * GB,
      heapUsedBytes: 1 * GB,
      availableBytes: 0,
      heapLimitBytes: 4 * GB,
    });
    expect(noLimit.rssRatio).toBe(0);
    expect(Number.isFinite(noLimit.ratio)).toBe(true);
    expect(noLimit.source).toBe('heap');

    // Neither denominator usable: say so rather than reporting a source that
    // was never measured. `unknown` with level `normal` is the honest pair —
    // a consumer can see the reading is not evidence of health.
    //
    // 日本語
    // どちらの分母も使えない場合: 測ってもいない source を報告するのではなく、そう正直に伝える。
    // `unknown` とレベル `normal` の組み合わせが正直な組: 利用者はこの読み取り値が健康の証拠ではないと分かる。
    const neither = computeDaemonMemoryPressure({
      rssBytes: 4 * GB,
      heapUsedBytes: 1 * GB,
      availableBytes: 0,
      heapLimitBytes: 0,
    });
    expect(neither).toMatchObject({
      ratio: 0,
      level: 'normal',
      source: 'unknown',
    });
  });

  // 【補足】NaN / Infinity / 負数のような使えない計測値（gauge）が来た場合の扱いを検証する。
  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1])(
    'treats a %p gauge as unmeasured rather than classifying on it',
    (bad) => {
      // daemon-metrics-ring sanitizes non-finite gauges to 0 before storing
      // them, so these do reach callers in this codebase.
      //
      // `source: 'unknown'` is the assertion that matters. Without it this
      // case passes just as well when an unusable *numerator* is coerced to 0
      // and divided anyway — which publishes `level: 'normal', source: 'rss'`
      // for a daemon that measured nothing, the one reading this module exists
      // to make impossible.
      //
      // 日本語
      // daemon-metrics-ring は有限でない計測値を保存前に 0 へ無害化するので、この種の値は実際にこのコードベースの
      // 呼び出し元に届く。
      //
      // 重要なアサーションは `source: 'unknown'`。これがないと、使えない「分子」を 0 に変換してそのまま割り算する
      // 実装でも、このケースは同じように通ってしまう — その実装は、何も測れていないデーモンについて
      // `level: 'normal', source: 'rss'` を公表してしまう。それこそ、このモジュールが不可能にするために存在している読み取り値。
      expect(
        computeDaemonMemoryPressure({
          rssBytes: bad,
          heapUsedBytes: bad,
          availableBytes: 8 * GB,
          heapLimitBytes: 4 * GB,
        }),
      ).toMatchObject({ ratio: 0, level: 'normal', source: 'unknown' });

      // One bad numerator retires only its own side; the other still reports.
      // 日本語: 分子が 1 つだけ不正な場合は、その側だけが除外され、もう一方は引き続き報告される。
      // 【補足】3 つ目のアサーションは「分母（availableBytes）が不正」な場合で、RSS 側を除外してヒープ側で判定する。
      expect(
        computeDaemonMemoryPressure({
          rssBytes: bad,
          heapUsedBytes: 3 * GB,
          availableBytes: 8 * GB,
          heapLimitBytes: 4 * GB,
        }),
      ).toMatchObject({ source: 'heap', ratio: 0.75, rssRatio: 0 });

      expect(
        computeDaemonMemoryPressure({
          rssBytes: 4 * GB,
          heapUsedBytes: 0,
          availableBytes: bad,
          heapLimitBytes: 4 * GB,
        }),
      ).toMatchObject({ source: 'heap' });
    },
  );

  it('treats a zero numerator as a reading, not as an unusable gauge', () => {
    // The asymmetry the two helpers encode: 0 bytes used is merely implausible,
    // while dividing by 0 bytes available is undefined. Retiring a zero
    // numerator would make an idle daemon indistinguishable from an
    // unmeasurable one — the same collapse from the opposite direction.
    //
    // 日本語
    // 2 つのヘルパーが表現している非対称性: 使用量 0 バイトは「ありそうにない」だけだが、利用可能 0 バイトで
    // 割るのは未定義。分子の 0 を除外してしまうと、アイドル状態のデーモンと計測不能なデーモンが区別できなくなる —
    // 逆方向から同じ崩壊が起きる。
    expect(
      computeDaemonMemoryPressure({
        rssBytes: 0,
        heapUsedBytes: 0,
        availableBytes: 8 * GB,
        heapLimitBytes: 4 * GB,
      }),
    ).toMatchObject({ ratio: 0, level: 'normal', source: 'rss' });
  });

  it("falls back to this process's real V8 ceiling when none is given", () => {
    // The only production caller omits `heapLimitBytes`, so the documented
    // default is the path that actually runs. Every other test here injects a
    // limit, which would leave it asserted only by the end-to-end boot test.
    //
    // 日本語
    // 本番の唯一の呼び出し元（daemon-status.ts）は `heapLimitBytes` を省略するので、ドキュメントにある既定値
    // （このプロセスの V8 ヒープ上限 = v8.getHeapStatistics().heap_size_limit）こそが実際に動く経路。
    // ここ以外のテストはすべて上限を注入しているので、このテストがないと既定値はエンドツーエンドの起動テストでしか
    // 検証されないことになる。
    const result = computeDaemonMemoryPressure({
      rssBytes: 1 * GB,
      heapUsedBytes: 1 * GB,
      availableBytes: 8 * GB,
    });

    expect(result.heapLimitBytes).toBe(getHeapStatistics().heap_size_limit);
    expect(result.heapRatio).toBeCloseTo(
      (1 * GB) / getHeapStatistics().heap_size_limit,
      10,
    );
  });

  // 【補足】結果には比率だけでなく元の数値（rssBytes / availableBytes / heapUsedBytes / heapLimitBytes）も含まれ、
  // 読み手（ステータス API の利用者）が計算を検算できること。
  it('carries both raw figures so a reader can check the arithmetic', () => {
    expect(
      computeDaemonMemoryPressure({
        rssBytes: 2 * GB,
        heapUsedBytes: 1 * GB,
        availableBytes: 8 * GB,
        heapLimitBytes: 4 * GB,
      }),
    ).toMatchObject({
      rssBytes: 2 * GB,
      rssRatio: 0.25,
      availableBytes: 8 * GB,
      heapUsedBytes: 1 * GB,
      heapRatio: 0.25,
      heapLimitBytes: 4 * GB,
    });
  });
});
