/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（`qwen serve`）が起動した ACP 子プロセスの中で、
// V8 ヒープの旧世代（old generation）使用量の「生涯最大値（high-water mark）」を計測し続けるプローブ。
// デーモンはこの値を見て、子プロセスに割り当てる `--max-old-space-size`（ヒープ上限）を
// 下げても安全かを判断する材料にする。
// 主な呼び出し元: packages/cli/src/acp-integration/acpAgent.ts のフィールド初期化で
// shouldProbeChildHeap(process.env) が true のときだけ startChildHeapProbe() を呼び、
// ワークスペースのリソース照会（workspaceResource）応答で snapshot() の結果を `heap` として返す。
// 計測には Node.js の v8.getHeapSpaceStatistics()（領域ごとのサイズ）と、
// PerformanceObserver による GC イベントの監視を使う。
import {
  constants as perfConstants,
  PerformanceObserver,
} from 'node:perf_hooks';
import * as v8 from 'node:v8';
import { QWEN_CODE_SERVE_ENV } from '../config/acp-channel-fallback.js';

/**
 * Spaces that count against `--max-old-space-size`. Summed.
 *
 * `old_space` alone is not the bound and reporting it would be actively
 * misleading: a child driven to a real OOM at `--max-old-space-size=256` held
 * `old_space` at 3 MB throughout while every byte accumulated in
 * `large_object_space`. V8's large-object threshold measures at 128 KiB, which
 * transcripts, journals, and replay rings all clear, so the daemon's most
 * likely growth is exactly what an `old_space`-only figure cannot see.
 *
 * 日本語
 * `--max-old-space-size` の上限に算入されるヒープ領域（space）。これらを合計する。
 *
 * `old_space` 単体は上限の対象そのものではなく、それだけを報告すると積極的に誤解を招く:
 * `--max-old-space-size=256` で実際に OOM に追い込まれた子プロセスでは、`old_space` は終始 3 MB の
 * ままで、増えたバイトはすべて `large_object_space` に溜まっていた。V8 の大きなオブジェクトの閾値は
 * 128 KiB で、トランスクリプト・ジャーナル・リプレイ用リングバッファはどれもこれを超えるため、
 * デーモンで最も起こりやすいメモリ増加こそ `old_space` だけの数値では見えない部分になる。
 */
const OLD_GENERATION_SPACES: ReadonlySet<string> = new Set([
  'old_space',
  'large_object_space',
  'code_space',
  'code_large_object_space',
  'trusted_space',
  'trusted_large_object_space',
  'shared_space',
  'shared_large_object_space',
  'shared_trusted_space',
  'shared_trusted_large_object_space',
]);

/**
 * Spaces knowingly excluded from the old-generation sum.
 *
 * A second set rather than an "everything else is unknown" rule. With one set,
 * `new_space` and `read_only_space` would land in `unclassifiedSpaceNames` on
 * every healthy child, and a field that is never empty carries no signal.
 *
 * 日本語
 * 旧世代の合計から「意図的に」除外する領域。
 *
 * 「それ以外はすべて不明」というルールではなく、2 つ目の集合として持つ。集合が 1 つだけだと、
 * `new_space` と `read_only_space` が正常な子プロセスでも毎回 `unclassifiedSpaceNames` に入ってしまい、
 * 決して空にならないフィールドは何の手がかりにもならない。
 */
const NON_OLD_GENERATION_SPACES: ReadonlySet<string> = new Set([
  'new_space',
  'new_large_object_space',
  'read_only_space',
]);

/**
 * A floor under long GC-free stretches, not the primary trigger. Deliberately
 * coarse: GC entries are what track the peaks, so this only has to stop an
 * idle-then-busy child from carrying a stale committed mark.
 *
 * 日本語
 * GC が長く起きない期間のための下支えであり、主たる計測契機ではない。意図的に粗い間隔にしている:
 * ピークを捉えるのは GC イベントの方なので、これは「アイドル後に忙しくなった子プロセス」が
 * 古いコミット量の記録を持ち続けないようにするだけでよい。
 */
const SAMPLE_INTERVAL_MS = 30_000;

// 【補足】snapshot() が返す計測結果。すべてプロセス起動からの累積値（リセットされない）。
export interface ChildHeapProbeSnapshot {
  /**
   * Lifetime high-water of committed old-generation bytes.
   *
   * Limit-dependent: V8 defers major GC in proportion to the ceiling it was
   * given, so the same workload commits roughly twice as much under a 16 GB
   * ceiling as under a ~600 MB one. Read it as an upper bound — a peak at or
   * below a candidate ceiling is strong evidence the child would survive it,
   * but a peak above one proves nothing on its own.
   *
   * 日本語
   * 旧世代としてコミット（確保）されたバイト数の生涯最大値。
   *
   * 上限値に依存する: V8 は与えられた上限に比例してメジャー GC を先送りするため、同じ処理でも
   * 16 GB 上限下では ~600 MB 上限下のおよそ 2 倍をコミットする。上限の目安（upper bound）として読むこと。
   * 候補となる上限以下のピークは「その上限でも子プロセスが生き残る」強い証拠になるが、
   * 上限を超えるピークはそれだけでは何も証明しない。
   */
  peakOldGenerationBytes: number;
  /**
   * Lifetime high-water of old-generation bytes still live after a major GC.
   *
   * Limit-independent — measured identical to the decimal under 16 GB and
   * ~600 MB ceilings — because it is what the workload retains rather than how
   * much rope V8 was given. That is what lets it refuse: a child whose
   * retained data exceeds a ceiling cannot run under it, whatever GC does
   * about the garbage.
   *
   * Read as an **upper bound** on the live set, not an exact one. GC entries
   * reach a `PerformanceObserver` asynchronously and in batches, so the read
   * happens at the first opportunity after the collection rather than at the
   * instant it ends, and anything allocated in between is counted. The error
   * is small in practice — the two-ceiling comparison above was taken this way
   * and still separated cleanly from the committed figure — but it runs
   * upward, so a consumer refusing on this figure risks a false refusal rather
   * than a missed one.
   *
   * 日本語
   * メジャー GC 直後になお生存している旧世代バイト数の生涯最大値。
   *
   * 上限値に依存しない（16 GB と ~600 MB の上限で小数点以下まで同じ値が測定された）。これは V8 に
   * どれだけ余裕を与えたかではなく、処理が実際に保持しているデータ量だからである。だからこそ
   * これを根拠に拒否できる: 保持データが上限を超える子プロセスは、GC がゴミをどう扱おうと
   * その上限では動けない。
   *
   * 生存集合（live set）の正確な値ではなく **上限値** として読むこと。GC エントリは非同期かつ
   * まとめて `PerformanceObserver` に届くため、読み取りは GC 終了の瞬間ではなく直後の最初の機会に
   * 行われ、その間に確保されたものも数えられる。実際の誤差は小さい（上の 2 つの上限による比較も
   * この方法で取ったが、コミット量とはきれいに分かれた）。ただし誤差は常に大きくなる方向なので、
   * この値で拒否する側は「見逃し」ではなく「誤った拒否」のリスクを負う。
   */
  peakLiveSetBytes: number;
  /**
   * Lifetime high-water of `getHeapStatistics().total_heap_size`.
   *
   * A cross-check that needs no space name, and a deliberately weak one: it
   * includes the new generation, so the gap between it and the old-generation
   * sum is never zero and cannot localise a missing space. It bounds how much
   * the sum could be missing; `unclassifiedSpaceNames` says whether it is.
   *
   * 日本語
   * `getHeapStatistics().total_heap_size` の生涯最大値。
   *
   * 領域名に依存しないクロスチェックで、意図的に弱いもの: 新世代（new generation）も含むため、
   * これと旧世代合計との差は決して 0 にならず、欠けている領域を特定することはできない。
   * 合計から欠けうる量の上限を示すだけで、実際に欠けているかは `unclassifiedSpaceNames` が示す。
   */
  peakTotalHeapBytes: number;
  /** Major collections observed over the child's lifetime. （子プロセスの生涯で観測したメジャー GC の回数。） */
  majorGcCount: number;
  /**
   * Total major-GC pause time. Lowering a ceiling trades memory for GC time,
   * so a policy that reports only whether children "fit" could make every
   * child materially slower with nothing on the wire saying so.
   *
   * 日本語
   * メジャー GC による停止時間の合計（ミリ秒）。上限を下げるとメモリと引き換えに GC 時間が増えるため、
   * 子プロセスが「収まるか」だけを報告する方針だと、通信上には何の兆候も無いまま
   * すべての子プロセスを大幅に遅くしてしまいかねない。
   */
  majorGcMs: number;
  /**
   * Heap space names in neither known set, so neither summed nor knowingly
   * excluded. Empty on every taxonomy known today.
   *
   * Node 22 reports 11 heap spaces and Node 24 reports 13 — `map_space` was
   * removed and the `trusted_*` spaces were added — and this repo supports
   * both, so a name-based sum has to survive a taxonomy it has never seen. The
   * direction it fails in is what makes this field necessary: an unknown space
   * silently dropped from the sum makes a child look like it fits a ceiling it
   * does not. Any consumer must treat a non-empty list as coverage unknown
   * rather than as a complete measurement.
   *
   * 日本語
   * 既知のどちらの集合にも無く、合計にも意図的な除外にも含まれていないヒープ領域名。
   * 現在知られている分類体系ではいずれも空になる。
   *
   * Node 22 は 11 個、Node 24 は 13 個のヒープ領域を報告する（`map_space` が削除され `trusted_*` 領域が
   * 追加された）。このリポジトリは両方をサポートするので、名前ベースの合計は未知の分類体系にも
   * 耐えなければならない。このフィールドが必要なのは失敗の方向のためである: 未知の領域が黙って
   * 合計から落ちると、子プロセスは実際には収まらない上限に収まっているように見えてしまう。
   * 利用側は空でないリストを「網羅性が不明」として扱い、完全な計測値とみなしてはならない。
   */
  unclassifiedSpaceNames: string[];
}

// 【補足】startChildHeapProbe() が返すハンドル。snapshot() で現在値を取得し、stop() で監視を停止する。
export interface ChildHeapProbe {
  /**
   * The lifetime marks, or `undefined` until at least one space read has
   * succeeded. A child whose every `getHeapSpaceStatistics()` call throws —
   * the restricted-container case the `catch` in `sample` exists for — must
   * not report a zeroed object with `unclassifiedSpaceNames: []`: downstream
   * that reads as measured, needs-nothing, and coverage-complete, the
   * manufactured zero the bridge and status layers refuse to emit. Omitting
   * the report matches what a child without the probe already sends.
   *
   * 日本語
   * 生涯の最大値。少なくとも 1 回は領域の読み取りに成功するまでは `undefined`。
   * `getHeapSpaceStatistics()` の呼び出しが毎回 throw する子プロセス（`sample` 内の `catch` が想定する
   * 制限付きコンテナの場合）は、`unclassifiedSpaceNames: []` のゼロ埋めオブジェクトを報告してはならない:
   * 下流ではそれが「計測済み・何も必要としない・網羅済み」と読まれてしまい、ブリッジ層やステータス層が
   * 出さないようにしている「でっち上げのゼロ」になる。報告を省略すれば、プローブを持たない
   * 子プロセスがすでに送っている内容と一致する。
   */
  snapshot(): ChildHeapProbeSnapshot | undefined;
  stop(): void;
}

/**
 * Whether this process should measure its own old-generation heap.
 *
 * Only daemon-spawned ACP children do. `QWEN_CODE_SERVE` is the marker the
 * daemon already stamps on the children it spawns, so gating on it leaves the
 * interactive CLI, the IDE companion, direct-embed bridges, and standalone ACP
 * with no GC observer and no consumer for one — and a workspace cannot forge
 * it through `.env` or `settings.env`.
 *
 * Compared against the exact string `'1'`, matching
 * `acp-channel-fallback.ts`. The looser check this avoids is a bug the marker
 * has already had once: `'0'` and `'false'` are truthy strings, and an
 * operator who sets `QWEN_CODE_SERVE=0` means the opposite of what a
 * truthiness test would conclude.
 *
 * 日本語
 * このプロセスが自身の旧世代ヒープを計測すべきかどうか。
 *
 * 計測するのはデーモンが起動した ACP 子プロセスだけ。`QWEN_CODE_SERVE` はデーモンが起動する子プロセスに
 * すでに付けている目印なので、これで判定すれば、対話型 CLI・IDE コンパニオン・直接埋め込みのブリッジ・
 * 単体の ACP には GC オブザーバーが付かない（それらには利用者もいない）。また、ワークスペースが
 * `.env` や `settings.env` でこの値を偽装することもできない。
 *
 * `acp-channel-fallback.ts` と同じく、厳密に文字列 `'1'` と比較する。これで避けている緩い判定は、
 * この目印で過去に一度起きたバグである: `'0'` や `'false'` も真値（truthy）の文字列なので、
 * `QWEN_CODE_SERVE=0` と設定した運用者の意図と真逆の結論を真偽判定が出してしまう。
 */
export function shouldProbeChildHeap(env: NodeJS.ProcessEnv): boolean {
  return env[QWEN_CODE_SERVE_ENV] === '1';
}

// 【補足】startChildHeapProbe() のオプション。いずれも省略時は実際の V8 / Node.js API を使う。
// テストでは偽の統計値や GC 通知を注入して、決まった入力に対する計測ロジックを検証する。
interface ChildHeapProbeOptions {
  /** Injectable for tests; defaults to the real V8 readings. （テスト用に差し替え可能。既定は実際の V8 の値。） */
  heapSpaceStatistics?: () => v8.HeapSpaceInfo[];
  heapStatistics?: () => v8.HeapInfo;
  intervalMs?: number;
  /**
   * Injectable for tests; defaults to a `PerformanceObserver` on `gc`
   * entries. Throws where the runtime has no such entry type.
   *
   * 日本語
   * テスト用に差し替え可能。既定は `gc` エントリを監視する `PerformanceObserver`。
   * その種類のエントリを持たないランタイムでは throw する。
   */
  gcObserver?: (callback: (entries: PerformanceEntry[]) => void) => {
    disconnect(): void;
  };
}

/**
 * Accumulates lifetime old-generation high-water marks inside an ACP child.
 *
 * The marks accumulate here, in the child, rather than being sampled by the
 * daemon's poll, for two independent reasons. The poll runs every 5 s and is
 * gated on an active SSE/WS watcher, so with no client attached it takes no
 * sample at all while the child keeps running — observed on a live daemon
 * reporting one active child and zero samples. And a peak can be entirely
 * invisible to a cadence: a 1 s sampler recorded 0 MB across a workload whose
 * GC-triggered peak was 125 MB.
 *
 * Nothing here is reset. The marks describe the whole lifetime of the process,
 * which is the right scope for "did this child ever need more than the
 * ceiling"; a channel swap replaces the child, so lifetime and channel
 * generation coincide.
 *
 * 日本語
 * ACP 子プロセス内で、旧世代の生涯最大値を累積していく。
 *
 * デーモンのポーリングで採取するのではなく、ここ（子プロセス内）で累積するのには独立した理由が 2 つある。
 * ポーリングは 5 秒ごとで、しかも SSE/WS の監視クライアントが接続しているときだけ動くので、クライアントが
 * 居ないと子プロセスが動き続けていても 1 回も採取されない（実際に、アクティブな子プロセス 1 つ・採取 0 回と
 * 報告するデーモンが観測された）。また、ピークは一定周期の採取からは完全に見えないことがある: 1 秒周期の
 * 採取では、GC を契機とするピークが 125 MB だった処理で 0 MB と記録された。
 *
 * ここでは何もリセットしない。値はプロセスの生涯全体を表し、それが「この子プロセスは上限を超えるメモリを
 * 一度でも必要としたか」に対する正しい範囲である。チャネルを入れ替えると子プロセスも置き換わるので、
 * プロセスの生涯とチャネルの世代は一致する。
 * 【補足】処理の流れ:
 * 1. 起動時に sample(false) で 1 回計測する。
 * 2. PerformanceObserver で GC イベントを監視し、GC のたびに sample() する（メジャー GC なら回数・時間も加算）。
 * 3. 30 秒ごと（既定）のタイマーでも sample(false) する（GC が起きない期間の補完）。
 * 4. snapshot() 呼び出し時にも最新化してから累積値を返す。
 */
export function startChildHeapProbe(
  options: ChildHeapProbeOptions = {},
): ChildHeapProbe {
  const readSpaces =
    options.heapSpaceStatistics ?? (() => v8.getHeapSpaceStatistics());
  const readHeap = options.heapStatistics ?? (() => v8.getHeapStatistics());

  let peakOldGenerationBytes = 0;
  let peakLiveSetBytes = 0;
  let peakTotalHeapBytes = 0;
  let majorGcCount = 0;
  let majorGcMs = 0;
  let sampled = false;
  const unclassified = new Set<string>();

  // Best-effort throughout, mirroring how the `workspaceResource` handler
  // already wraps `memoryUsage()` and `cpuUsage()`: a throw in a restricted
  // container leaves the accumulators at their last good values instead of
  // failing the poll that reads them.
  // 日本語
  // 全体をベストエフォートで行う。`workspaceResource` ハンドラーが `memoryUsage()` と `cpuUsage()` を
  // 包んでいるのと同じ方針で、制限付きコンテナで throw しても、累積値は最後の正常値のまま残り、
  // それを読むポーリング自体を失敗させない。
  // 【補足】afterMajorGc が true のときだけ「生存集合（live set）」の最大値を更新する。
  // space_size はコミット量、space_used_size は使用量（GC 直後なら生存オブジェクト量）。
  const sample = (afterMajorGc: boolean): void => {
    try {
      let committed = 0;
      let live = 0;
      for (const space of readSpaces()) {
        const name = space.space_name;
        if (OLD_GENERATION_SPACES.has(name)) {
          committed += space.space_size;
          live += space.space_used_size;
        } else if (!NON_OLD_GENERATION_SPACES.has(name)) {
          unclassified.add(name);
        }
      }
      if (committed > peakOldGenerationBytes)
        peakOldGenerationBytes = committed;
      // Only after a major GC. A used-size read at any other moment includes
      // uncollected garbage, which would reintroduce exactly the
      // limit-dependence that makes this the refusal figure.
      // メジャー GC の直後のみ。それ以外の時点で使用量を読むと未回収のゴミが含まれ、
      // これを拒否判断の数値たらしめている「上限値に依存しない」性質が失われてしまう。
      if (afterMajorGc && live > peakLiveSetBytes) peakLiveSetBytes = live;
      // Gated on the space read specifically: it is what feeds the old-gen
      // figures and `unclassifiedSpaceNames`, so its success is what makes a
      // report worth publishing at all.
      // 領域の読み取り成功だけを条件にする: 旧世代の数値と `unclassifiedSpaceNames` の元になるのは
      // この読み取りなので、これが成功して初めて報告を出す価値がある。
      sampled = true;
    } catch {
      /* restricted container — keep the last good values */
      // 日本語: 制限付きコンテナ — 最後の正常値を保持する
    }
    try {
      const total = readHeap().total_heap_size;
      if (total > peakTotalHeapBytes) peakTotalHeapBytes = total;
    } catch {
      /* as above */
      // 日本語: 上と同じ
    }
  };

  sample(false);

  let observer: { disconnect(): void } | undefined;
  try {
    const observe =
      options.gcObserver ??
      ((callback: (entries: PerformanceEntry[]) => void) => {
        const performanceObserver = new PerformanceObserver((list) =>
          callback(list.getEntries()),
        );
        performanceObserver.observe({ entryTypes: ['gc'] });
        return performanceObserver;
      });
    observer = observe((entries) => {
      for (const entry of entries) {
        // 【補足】GC エントリの detail.kind がメジャー GC（旧世代の回収）かどうかを判定する。
        // 型定義上 detail が無いので、`as { ... }` で必要な形にキャストしてから参照している。
        const isMajor =
          (entry as { detail?: { kind?: number } }).detail?.kind ===
          perfConstants.NODE_PERFORMANCE_GC_MAJOR;
        if (isMajor) {
          majorGcCount += 1;
          majorGcMs += entry.duration;
        }
        sample(isMajor);
      }
    });
  } catch {
    // No GC entries on this runtime. The interval below still produces
    // committed and total marks; `peakLiveSetBytes` stays 0, which reads as
    // "no major GC was observed" rather than as a measured zero.
    // このランタイムには GC エントリが無い。下のタイマーでコミット量と合計の最大値は得られる。
    // `peakLiveSetBytes` は 0 のままで、これは「計測した結果 0」ではなく
    // 「メジャー GC が観測されなかった」と読まれる。
    observer = undefined;
  }

  const timer = setInterval(
    () => sample(false),
    options.intervalMs ?? SAMPLE_INTERVAL_MS,
  );
  // Never hold the child open on account of observation.
  // 観測のために子プロセスの終了を妨げない（unref() でタイマーがイベントループを生かし続けないようにする）。
  timer.unref?.();

  return {
    snapshot() {
      // Refresh the committed and total marks so a caller polling an idle
      // child is not told a value older than the interval.
      // コミット量と合計の最大値を最新化し、アイドルな子プロセスをポーリングした呼び出し側に
      // タイマー周期より古い値を返さないようにする。
      sample(false);
      // Nothing successfully measured yet — report absence, not zeros.
      // まだ 1 回も計測に成功していない — ゼロではなく「無し」を報告する。
      if (!sampled) return undefined;
      return {
        peakOldGenerationBytes,
        peakLiveSetBytes,
        peakTotalHeapBytes,
        majorGcCount,
        majorGcMs,
        unclassifiedSpaceNames: [...unclassified],
      };
    },
    stop() {
      clearInterval(timer);
      observer?.disconnect();
    },
  };
}
