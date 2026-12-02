/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getHeapStatistics } from 'node:v8';

// 【補足】このファイルの役割: `qwen serve` デーモン本体（ルートプロセス）のメモリ逼迫度
// （memory pressure）を normal / soft / hard / critical の 4 段階に分類する純粋関数群。
// RSS（常駐メモリ）÷ 利用可能メモリ（cgroup 上限またはホストの総メモリ）と、
// V8 ヒープ使用量 ÷ V8 ヒープ上限の 2 つの比率を計算し、悪い方を報告する。
// 呼び出し元: packages/cli/src/serve/daemon-status.ts（computeDaemonMemoryPressure を使い、
// デーモンのステータス API のレスポンスに memory pressure を載せる）。
// 入力値は daemon-status.ts 側で process.memoryUsage()（rss/heapUsed）とメモリ予算の
// availableMemoryMb（バイトに換算）から作られて渡される。

/**
 * Thresholds mirror `MemoryPressureMonitor` in core
 * (`packages/core/src/services/memoryPressureMonitor.ts`), which is the
 * established contract for what these words mean in this codebase. They are
 * duplicated rather than imported: the monitor is only constructed by
 * `Config.initialize()`, which the daemon never calls, and its limit
 * resolution is a private method. Consolidating means extracting from
 * `packages/core/src/services/**`, which is a maintainer-gated change and
 * belongs in its own review.
 *
 * 日本語
 * しきい値は core の `MemoryPressureMonitor`
 * （`packages/core/src/services/memoryPressureMonitor.ts`）と同じ値にしてある。これが
 * このコードベースにおける「soft/hard/critical」という言葉の確立された取り決めだからである。
 * import せずに複製しているのは、モニターが `Config.initialize()` の中でしか生成されず
 * （デーモンはこれを呼ばない）、上限値の解決ロジックも private メソッドだからである。
 * 統合するには `packages/core/src/services/**` からの切り出しが必要で、それはメンテナー
 * 承認が必要な変更なので、別のレビューで扱うべきものである。
 *
 * 【補足】比率が 0.5 以上で soft、0.65 以上で hard、0.8 以上で critical（classify() 参照）。
 */
export const SOFT_PRESSURE_RATIO = 0.5;
export const HARD_PRESSURE_RATIO = 0.65;
export const CRITICAL_PRESSURE_RATIO = 0.8;

// 【補足】文字列リテラル型のユニオン。Java の enum に近いが、実行時は単なる文字列として扱われる。
export type DaemonMemoryPressureLevel = 'normal' | 'soft' | 'hard' | 'critical';

/**
 * Which side produced the reported ratio, or `unknown` when neither was
 * usable. `unknown` is not the same as `normal`: it says the daemon could not
 * measure its own pressure, which a consumer must not read as "fine".
 *
 * A side is usable only when *both* its numerator and its denominator are, so
 * this is also the field that says a reported `rssBytes: 0` / `heapUsedBytes:
 * 0` is a placeholder rather than a reading.
 *
 * 日本語
 * 報告された比率がどちら側（RSS 側かヒープ側か）から得られたかを示す。どちらも使えなかった
 * 場合は `unknown`。`unknown` は `normal` とは違う。デーモンが自分の逼迫度を計測できなかった
 * ことを意味し、利用側はこれを「問題なし」と解釈してはならない。
 *
 * ある側が「使える」のは、その分子と分母の *両方* が使える場合に限る。したがってこの
 * フィールドは、報告された `rssBytes: 0` / `heapUsedBytes: 0` が実測値ではなく
 * プレースホルダー（埋め草）であることを示す役割も持つ。
 */
export type DaemonMemoryPressureSource = 'rss' | 'heap' | 'unknown';

// 【補足】computeDaemonMemoryPressure の戻り値。デーモンステータス API でそのままワイヤー（JSON）に
// 載る公開契約の一部なので、フィールド追加・改名は API 利用者に影響する。
export interface DaemonMemoryPressure {
  level: DaemonMemoryPressureLevel;
  /** The larger of the two ratios below, which is what `level` classifies. （下の 2 つの比率のうち大きい方。`level` はこの値で分類される） */
  ratio: number;
  source: DaemonMemoryPressureSource;
  rssBytes: number;
  rssRatio: number;
  /**
   * Bytes the daemon tree may use: the cgroup limit, else host memory.
   *
   * Those two are not equally trustworthy as a denominator, and
   * `limits.memory.availableMemorySource` is what tells them apart. Under a
   * cgroup (`constrained`) this is exactly the number the OOM killer watches,
   * so `rssRatio` is the real thing. On bare metal (`host`) it is the size of
   * the machine, and the daemon is killed when the *machine* runs out — which
   * depends on every other process on the box. A daemon at 20% of a 64 GB host
   * beside a 55 GB neighbour reports `normal` right up until it dies, so under
   * `source: 'host'` read `rssRatio` as a lower bound on real pressure rather
   * than as a measurement of it. This is a denominator caveat and is not
   * covered by the separate one about the thresholds being uncalibrated.
   *
   * 日本語
   * デーモン（のプロセスツリー）が使ってよいバイト数。cgroup の上限があればそれ、無ければホストのメモリ量。
   *
   * この 2 つは分母としての信頼度が同じではなく、両者を区別するのが
   * `limits.memory.availableMemorySource` である。cgroup 配下（`constrained`）では、これは
   * OOM killer が監視しているまさにその値なので、`rssRatio` は実際の逼迫度を表す。
   * ベアメタル（`host`）ではマシン全体のサイズであり、デーモンが殺されるのは *マシン* の
   * メモリが尽きたときで、それは同じマシン上の他の全プロセス次第である。64 GB のホストで
   * 20% しか使っていないデーモンでも、隣で 55 GB を使うプロセスがあれば、死ぬ直前まで
   * `normal` を報告し続ける。したがって `source: 'host'` の場合、`rssRatio` は実際の逼迫度の
   * 測定値ではなく「下限」として読むこと。これは分母についての注意点であり、しきい値が
   * 未較正であるという別の注意点とは別物である。
   */
  availableBytes: number;
  heapUsedBytes: number;
  heapRatio: number;
  /**
   * V8's `heap_size_limit` for this process — the whole heap, not only the old
   * space `--max-old-space-size` names, which is what `heapUsedBytes` measures
   * against.
   *
   * 日本語
   * このプロセスの V8 の `heap_size_limit`。`--max-old-space-size` が指定する old 領域
   * だけでなくヒープ全体の上限であり、`heapUsedBytes` はこれに対して計測される。
   */
  heapLimitBytes: number;
}

// 【補足】比率をしきい値と比較し、厳しい方から順に判定してレベルを返す。
function classify(ratio: number): DaemonMemoryPressureLevel {
  if (ratio >= CRITICAL_PRESSURE_RATIO) return 'critical';
  if (ratio >= HARD_PRESSURE_RATIO) return 'hard';
  if (ratio >= SOFT_PRESSURE_RATIO) return 'soft';
  return 'normal';
}

/**
 * Classifies the daemon root's memory pressure against two independent
 * denominators, and reports the worse one.
 *
 * Both are needed: a container usually dies by RSS against its cgroup limit,
 * while a process on a large host can exhaust V8's old space long before RSS
 * is a meaningful fraction of the machine. Reporting only one hides whichever
 * failure the deployment is actually heading for.
 *
 * This covers the daemon root process only. Aggregate child RSS is a separate
 * measurement — the sampler currently reads the primary ACP child alone — so
 * this figure must not be read as process-tree pressure.
 *
 * 日本語
 * デーモンのルートプロセスのメモリ逼迫度を、2 つの独立した分母に対して分類し、悪い方を報告する。
 *
 * 両方が必要な理由: コンテナは通常 cgroup 上限に対する RSS で死ぬ一方、大きなホスト上の
 * プロセスは、RSS がマシン全体のごく一部にすぎないうちに V8 の old 領域を使い切ることがある。
 * 片方だけを報告すると、そのデプロイ環境が実際に向かっている方の障害が見えなくなる。
 *
 * 対象はデーモンのルートプロセスだけである。子プロセスの RSS 合計は別の計測
 * （サンプラーは現状、主 ACP 子プロセスだけを読む）なので、この値をプロセスツリー全体の
 * 逼迫度と読んではならない。
 *
 * 【補足】処理の流れ:
 * 1. 分母（ヒープ上限・利用可能メモリ）を usableDenominator で正規化（使えなければ 0）
 * 2. 分子（RSS・ヒープ使用量）を usableNumerator で正規化（使えなければ null）
 * 3. 分子・分母がともに使える側だけ比率を計算（使えない側は 0）
 * 4. どちらの比率を採用したかを source に記録し、大きい方の比率で level を決める
 * 呼び出し元: daemon-status.ts の computeDaemonMemoryPressure({...}) 呼び出し（process.memoryUsage() の値を渡す）。
 */
export function computeDaemonMemoryPressure(input: {
  /** Bytes, to match the sampler's gauges. Callers holding MB must convert. （単位はバイト。サンプラーのゲージに合わせている。MB で値を持つ呼び出し側は変換すること） */
  rssBytes: number;
  heapUsedBytes: number;
  /**
   * Bytes. `DaemonMemoryBudget.availableMemoryMb` is in **megabytes** — the
   * one place these two modules meet, and the one place a factor of 1024² can
   * hide, since either unit produces a plausible-looking ratio.
   *
   * 日本語
   * 単位はバイト。`DaemonMemoryBudget.availableMemoryMb` は **メガバイト** である。ここが
   * 2 つのモジュールが接する唯一の箇所であり、1024² 倍の単位ずれが潜みうる唯一の箇所でもある
   * （どちらの単位でも一見もっともらしい比率が出てしまうため気付きにくい）。
   */
  availableBytes: number;
  /** Test seam; defaults to this process's real V8 ceiling. （テスト用の差し込み口。省略時はこのプロセスの実際の V8 ヒープ上限を使う） */
  heapLimitBytes?: number;
}): DaemonMemoryPressure {
  const heapLimitBytes = usableDenominator(
    input.heapLimitBytes ?? getHeapStatistics().heap_size_limit,
  );
  // A denominator that is absent, zero, or non-finite means "not measurable",
  // not "infinitely bad". The sampler already sanitizes non-finite gauges to 0
  // (`finiteGauge` in daemon-metrics-ring), so a 0 arriving here is a real
  // possibility rather than a defensive hypothetical.
  //
  // 日本語
  // 分母が存在しない・0・有限でない場合は「計測不能」を意味し、「無限に悪い」ではない。
  // サンプラーは既に有限でないゲージ値を 0 に置き換えている（daemon-metrics-ring の
  // `finiteGauge`）ので、ここに 0 が届くのは防御的な仮定ではなく実際に起こりうることである。
  const availableBytes = usableDenominator(input.availableBytes);
  // Numerators need the same treatment, and they need it separately. Coercing
  // an unusable numerator to 0 the way a denominator is coerced would publish
  // `rssBytes: 0, rssRatio: 0, level: 'normal', source: 'rss'` — a claim that
  // the daemon measured itself using almost nothing, indistinguishable on the
  // wire from a genuinely idle daemon. That is the exact confusion `source:
  // 'unknown'` and `sampled: 0` exist to prevent everywhere else here, so an
  // unusable numerator retires its side instead, and `source` reports which
  // side actually produced the ratio. Unreachable from the sole production
  // caller (`process.memoryUsage()` cannot return NaN), but this is a public
  // wire contract and the docs invite readers to check the ratios by hand.
  //
  // Zero is a reading for a numerator and not for a denominator: a daemon
  // using no memory is merely implausible, while dividing by nothing is
  // undefined. Hence the two helpers rather than one.
  //
  // 日本語
  // 分子にも同様の扱いが必要で、しかも分母とは別の扱いが必要である。使えない分子を分母と
  // 同じように 0 に置き換えると、`rssBytes: 0, rssRatio: 0, level: 'normal', source: 'rss'`
  // を公開してしまう。これは「デーモンが自分を計測したらほぼメモリを使っていなかった」という
  // 主張であり、ワイヤー上では本当にアイドルなデーモンと区別がつかない。それこそが、ここ以外の
  // あらゆる場所で `source: 'unknown'` や `sampled: 0` が防ごうとしている混同なので、使えない
  // 分子はその側ごと不採用とし、`source` で実際に比率を出した側を報告する。唯一の本番呼び出し元
  // （`process.memoryUsage()` は NaN を返し得ない）からは到達しないが、これは公開のワイヤー契約
  // であり、ドキュメントは読者に比率を手計算で確かめるよう促しているためである。
  //
  // 分子にとって 0 は実測値になりうるが、分母にとってはそうではない。メモリをまったく使わない
  // デーモンは単にありそうにないだけだが、0 で割るのは未定義である。そのためヘルパーを 1 つでなく
  // 2 つに分けている。
  const rss = usableNumerator(input.rssBytes);
  const heapUsed = usableNumerator(input.heapUsedBytes);
  const rssBytes = rss ?? 0;
  const heapUsedBytes = heapUsed ?? 0;
  // 【補足】`??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を使う（0 はそのまま残る）。

  const rssMeasured = availableBytes > 0 && rss !== null;
  const heapMeasured = heapLimitBytes > 0 && heapUsed !== null;
  const rssRatio = rssMeasured ? rssBytes / availableBytes : 0;
  const heapRatio = heapMeasured ? heapUsedBytes / heapLimitBytes : 0;

  let source: DaemonMemoryPressureSource;
  if (!rssMeasured && !heapMeasured) source = 'unknown';
  else if (!heapMeasured) source = 'rss';
  else if (!rssMeasured) source = 'heap';
  // Ties go to RSS. Arbitrary but deterministic, and it only arises when the
  // two ratios are equal — in which case either name describes the same
  // number, and `level` is unaffected either way.
  // 同値の場合は RSS を優先する。恣意的だが決定的であり、2 つの比率が等しいときにしか
  // 起こらない。その場合どちらの名前でも同じ数値を指し、`level` もどちらにせよ変わらない。
  else source = rssRatio >= heapRatio ? 'rss' : 'heap';

  const ratio = Math.max(rssRatio, heapRatio);
  return {
    level: classify(ratio),
    ratio,
    source,
    rssBytes,
    rssRatio,
    availableBytes,
    heapUsedBytes,
    heapRatio,
    heapLimitBytes,
  };
}

/**
 * Coerces a divisor to a usable positive number; NaN/Infinity/<=0 become 0,
 * which every caller reads as "this denominator is not measurable".
 *
 * 日本語
 * 除数を使える正の数に変換する。NaN / Infinity / 0 以下は 0 になり、呼び出し側はすべて
 * これを「この分母は計測不能」と解釈する。
 */
function usableDenominator(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * A measured gauge, or `null` when it is not one. Unlike a denominator, 0 is a
 * legitimate reading here, so only non-finite and negative values are retired.
 *
 * 日本語
 * 計測されたゲージ値を返し、計測値とみなせない場合は `null` を返す。分母と違い、ここでは
 * 0 は正当な読み取り値なので、不採用にするのは有限でない値と負の値だけである。
 */
function usableNumerator(value: number): number | null {
  return Number.isFinite(value) && value >= 0 ? value : null;
}
