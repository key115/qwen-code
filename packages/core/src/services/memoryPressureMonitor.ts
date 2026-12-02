/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI プロセス自身のメモリ逼迫を監視し、段階的に掃除する。
// - RSS（常駐メモリ）と V8 ヒープ使用率から逼迫レベル（normal/soft/hard/critical）を判定し、
//   レベルに応じてファイル読み込みキャッシュの追い出し、会話履歴の microcompact、
//   明示的 GC などのクリーンアップを実行する。
// - 生成元: packages/core/src/config/config.ts の getMemoryPressureMonitor()。
// - チェックの起点: packages/core/src/core/coreToolScheduler.ts（ツール実行完了後に
//   scheduleCheck()）、packages/cli/src/ui/opentui/opentui-runtime.ts（performCheck()）など。
// - hard/critical では memoryDiagnosticsDumper.ts で診断 JSON を書き出す。
// - コンテナ環境を考慮し、cgroup v2/v1 のメモリ上限を読んで実効上限を決める。
// - 掃除の連続失敗・連続無効を EventEmitter のイベントで通知する
//   （現時点で本番コードの購読者は見当たらず、memoryPressureMonitor.test.ts が購読して検証している）。
// - packages/cli/src/ui/startInteractiveUI.tsx は setInterval で定期的に performCheck() を呼ぶ。

import * as os from 'node:os';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { getHeapStatistics } from 'node:v8';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getErrorMessage } from '../utils/errors.js';
import type { Config } from '../config/config.js';
import { MemoryDiagnosticsDumper } from './memoryDiagnosticsDumper.js';
import { microcompactHistory } from './microcompaction/microcompact.js';
import { isManagedMemoryPath } from '../memory/paths.js';
import {
  recordMemoryUsage,
  recordCpuUsage,
  isPerformanceMonitoringActive,
  MemoryMetricType,
} from '../telemetry/metrics.js';

// ─── Runtime Samples Ring Buffer ─────────────────────────────────────────────
// ─── 実行時サンプルのリングバッファ ───────────────────────────────────────────

/** A single runtime sample capturing memory and CPU at a point in time. （ある時点のメモリと CPU を記録した 1 件の実行時サンプル。） */
// 【補足】ts はミリ秒のタイムスタンプ、rss/heapUsed/heapTotal/external はバイト数
// （process.memoryUsage() の同名フィールドをそのまま写したもの）。
export interface RuntimeSample {
  ts: number;
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  /** CPU usage as a percentage of total system capacity (0–100, normalized by core count). （システム全体の処理能力に対する CPU 使用率（0〜100、コア数で正規化済み）。） */
  cpuPercent: number;
}

// 【補足】リングバッファに保持するサンプル数。チェック 1 回ごとに 1 件記録されるので、
// 直近 60 回分の履歴が診断ダンプに含まれる。
const RING_BUFFER_SIZE = 60;

let cpuCoreCount: number | undefined;

/**
 * Effective CPU core count, resolved lazily and memoized.
 *
 * Resolved on first use (not at import time) so that test files which
 * `vi.mock('node:os')` without a `cpus`/`availableParallelism` export don't
 * crash at module-collection time — this module is transitively imported by
 * `config.ts`, i.e. by almost everything.
 *
 * Prefers `os.availableParallelism()` (Node ≥18.14), which honors cgroup CPU
 * quotas, so a 2-core container on a 64-core host isn't normalized by 64.
 * Falls back to `os.cpus().length`, then to 1 if both are unavailable or throw.
 *
 * 日本語
 * 実効 CPU コア数。初回使用時に遅延解決し、結果をメモ化（キャッシュ）する。
 *
 * import 時ではなく初回使用時に解決するのは、`cpus`/`availableParallelism` を
 * エクスポートせずに `vi.mock('node:os')` するテストファイルが、モジュール収集時点で
 * クラッシュしないようにするため。このモジュールは `config.ts` から（つまりほぼ全体から）
 * 推移的に import される。
 *
 * cgroup の CPU クォータを考慮する `os.availableParallelism()`（Node 18.14 以上）を優先する。
 * これにより 64 コアのホスト上の 2 コアコンテナが 64 で正規化されることを防ぐ。
 * それが使えなければ `os.cpus().length`、両方とも使えないか例外を投げる場合は 1 にフォールバックする。
 */
function getCpuCoreCount(): number {
  if (cpuCoreCount === undefined) {
    try {
      cpuCoreCount = os.availableParallelism?.() ?? os.cpus().length ?? 1;
    } catch {
      cpuCoreCount = 1;
    }
    if (!cpuCoreCount || cpuCoreCount < 1) {
      cpuCoreCount = 1;
    }
  }
  return cpuCoreCount;
}

/**
 * `process.cpuUsage()` can throw in restricted containers that lack
 * `/proc/self/stat`. CPU sampling is an optional observability feature, so a
 * failure here must never break the surrounding memory-pressure system —
 * return a zero baseline instead. The next successful call computes its delta
 * against this zero, which at worst over-reports a single sample; far better
 * than the constructor or `reset()` throwing and disabling pressure cleanup.
 *
 * 日本語
 * `process.cpuUsage()` は `/proc/self/stat` が無い制限付きコンテナでは例外を投げることがある。
 * CPU サンプリングは任意の可観測性（observability）機能なので、ここでの失敗が
 * 周囲のメモリ逼迫処理を壊してはならない ― 代わりにゼロの基準値を返す。
 * 次に成功した呼び出しはこのゼロとの差分を計算するため、最悪でも 1 サンプル分を
 * 過大報告するだけで済む。コンストラクタや `reset()` が例外を投げて逼迫時の
 * クリーンアップが無効になるよりはるかに良い。
 */
function safeCpuUsage(): NodeJS.CpuUsage {
  try {
    return process.cpuUsage();
  } catch {
    return { user: 0, system: 0 };
  }
}

/**
 * Ring buffer that holds the most recent N runtime samples.
 * Always active for local diagnostics dumps; OTel metric reporting is
 * gated separately by `isPerformanceMonitoringActive()`.
 *
 * 日本語
 * 直近 N 件の実行時サンプルを保持するリングバッファ。
 * ローカルの診断ダンプ用に常に有効。OTel（OpenTelemetry）メトリクスの送信は
 * `isPerformanceMonitoringActive()` によって別途制御される。
 *
 * 【補足】CPU 使用率は累積値の差分から計算するため、前回の累積 CPU 時間（prevCpuUsage）と
 * 前回サンプル時刻（prevSampleTime）を保持している。
 */
export class RuntimeSampleRing {
  private readonly samples: RuntimeSample[] = [];
  private prevCpuUsage = safeCpuUsage();
  private prevSampleTime = Date.now();

  /**
   * Record a sample. Accepts a pre-fetched memoryUsage snapshot to avoid
   * a redundant syscall when the caller already has one.
   *
   * 日本語
   * サンプルを 1 件記録する。呼び出し元が既に memoryUsage のスナップショットを
   * 持っている場合に余計なシステムコールを避けられるよう、取得済みの値を受け取る。
   * 【補足】戻り値は記録したサンプル自身（テレメトリ送信に再利用される）。
   */
  record(mem: NodeJS.MemoryUsage): RuntimeSample {
    const now = Date.now();
    const elapsed = now - this.prevSampleTime;
    const absCpu = safeCpuUsage();
    const deltaUser = absCpu.user - this.prevCpuUsage.user;
    const deltaSystem = absCpu.system - this.prevCpuUsage.system;
    const cpuTotalUs = deltaUser + deltaSystem;

    // When elapsed is 0 (two checks in the same ms tick) the CPU delta can't be
    // computed yet, so reuse the previous sample's cpuPercent (stale) while still
    // capturing the fresh memory snapshot from `mem`. The sample is still pushed
    // — so the ring is never empty after a recorded check, even on the very first
    // call — and prevCpuUsage/prevSampleTime are left untouched so the CPU delta
    // accumulates into the next sample instead of being permanently lost.
    //
    // 日本語
    // elapsed が 0（同じミリ秒内に 2 回チェックされた）の場合は CPU の差分がまだ計算できないので、
    // 前回サンプルの cpuPercent を（古い値として）再利用しつつ、`mem` の最新メモリ値は取り込む。
    // サンプル自体は push する ― そのため初回呼び出しであっても、チェックを記録した後に
    // リングが空になることはない。prevCpuUsage/prevSampleTime は更新しないので、
    // CPU の差分は失われずに次のサンプルへ持ち越される。
    if (elapsed <= 0) {
      const last = this.samples[this.samples.length - 1];
      return this.push({
        ts: now,
        rss: mem.rss,
        heapUsed: mem.heapUsed,
        heapTotal: mem.heapTotal,
        external: mem.external,
        cpuPercent: last?.cpuPercent ?? 0,
      });
    }

    // process.cpuUsage() aggregates CPU time across all cores, so normalize by
    // the core count to keep cpuPercent within the documented 0–100 range.
    // Both clamps guard against cgroup accounting quirks: the lower bound
    // because cpuUsage() isn't strictly monotonic in some containers/VMs (a
    // delta can come back negative), the upper bound because CPU bursting can
    // transiently spend more CPU-time than wall-clock × core count.
    //
    // 日本語
    // process.cpuUsage() は全コアの CPU 時間を合算するので、ドキュメント上の 0〜100 の範囲に
    // 収めるためコア数で正規化する。上下 2 つのクランプは cgroup の計上の癖への対策:
    // 下限は、一部のコンテナ/VM では cpuUsage() が厳密に単調増加せず差分が負になりうるため。
    // 上限は、CPU バースト時に一時的に「経過時間 × コア数」を超える CPU 時間を消費しうるため。
    // 【補足】cpuUsage() はマイクロ秒単位、elapsed はミリ秒なので elapsed * 1000 で単位を揃えている。
    const cpuPercent = Math.min(
      100,
      Math.max(0, ((cpuTotalUs / (elapsed * 1000)) * 100) / getCpuCoreCount()),
    );

    this.prevCpuUsage = absCpu;
    this.prevSampleTime = now;
    return this.push({
      ts: now,
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal,
      external: mem.external,
      cpuPercent: Math.round(cpuPercent * 100) / 100,
    });
  }

  /** Append a sample to the ring, evicting the oldest if over capacity. （サンプルをリングに追加し、容量を超えたら最も古いものを追い出す。） */
  private push(sample: RuntimeSample): RuntimeSample {
    this.samples.push(sample);
    if (this.samples.length > RING_BUFFER_SIZE) {
      this.samples.shift();
    }
    return sample;
  }

  // 【補足】スプレッド構文 `[...arr]` で配列のコピーを返す。呼び出し側（診断ダンプ）が
  // 配列を保持・変更しても内部状態に影響しないようにするため（Java の防御的コピーに相当）。
  getAll(): RuntimeSample[] {
    return [...this.samples];
  }

  // 【補足】新セッション開始時に呼ばれ、履歴と CPU 計測の基準値を初期化する。
  // `length = 0` は JS で配列を空にする慣用句。
  reset(): void {
    this.samples.length = 0;
    this.prevCpuUsage = safeCpuUsage();
    this.prevSampleTime = Date.now();
  }
}

// Types
// 型定義

// 【補足】逼迫判定のしきい値とクリーンアップ挙動の設定。比率は「RSS / 実効メモリ上限」
// または「V8 ヒープ使用量 / V8 ヒープ上限」の大きい方と比較される（getPressureLevel 参照）。
export interface MemoryPressureConfig {
  /** RSS / totalmem ratio at which light cleanup begins. Default 0.50. （軽いクリーンアップを開始する RSS / 総メモリ比。既定 0.50。） */
  softPressureRatio: number;
  /** RSS / totalmem ratio at which moderate cleanup begins. Default 0.65. （中程度のクリーンアップを開始する RSS / 総メモリ比。既定 0.65。） */
  hardPressureRatio: number;
  /** RSS / totalmem ratio at which aggressive cleanup begins. Default 0.80. （積極的なクリーンアップを開始する RSS / 総メモリ比。既定 0.80。） */
  criticalRatio: number;
  /** Minimum ms between consecutive cleanups. Default 5000. （連続するクリーンアップ間の最小間隔（ミリ秒）。既定 5000。） */
  cleanupCooldownMs: number;
  /** Allow global.gc() in aggressive cleanup. Requires --expose-gc. （積極的クリーンアップで global.gc() の呼び出しを許可する。--expose-gc が必要。） */
  enableExplicitGC: boolean;
}

// 【補足】逼迫レベルに応じた推奨クリーンアップ。action は強さ（cleanupActionRank で順位付け）、
// steps は実行する手順の並び。
export interface CleanupRecommendation {
  action: 'none' | 'light' | 'moderate' | 'aggressive';
  steps: CleanupStep[];
}

// 【補足】クリーンアップ手順の種類（文字列リテラルのユニオン型）。各手順の中身は executeStep() を参照。
export type CleanupStep =
  | 'clear_file_cache'
  | 'evict_cold_cache'
  | 'evict_stale_cache'
  | 'trigger_gc'
  | 'compact_history';

// 【補足】'memory-cleanup-failed' イベントのペイロード（クリーンアップが例外で失敗し続けた場合）。
export interface MemoryCleanupFailureEvent {
  rss: number;
  consecutiveFailures: number;
  recommendation: CleanupRecommendation;
  error: string;
}

// 【補足】'memory-cleanup-ineffective' イベントのペイロード（クリーンアップは成功したが
// RSS がほとんど減らない状態が続いた場合）。
export interface MemoryCleanupIneffectiveEvent {
  rss: number;
  freedBytes: number;
  freedRatio: number;
  consecutiveIneffectiveCleanups: number;
  recommendation: CleanupRecommendation;
}

export const DEFAULT_PRESSURE_CONFIG: MemoryPressureConfig = {
  softPressureRatio: 0.5,
  hardPressureRatio: 0.65,
  criticalRatio: 0.8,
  cleanupCooldownMs: 5_000,
  enableExplicitGC: true,
};

// Validation
// 検証（バリデーション）

// 【補足】設定値の妥当性を検査し、不正なら例外を投げる（コンストラクタから呼ばれる）。
// 各比率は [0.3, 0.98] の有限値で、soft < hard < critical の順序でなければならない。
// `as const` を付けた配列リテラルは要素がタプル型（読み取り専用）として推論され、
// 分割代入 `[name, ratio]` で名前と値を取り出せる。
export function validateMemoryPressureConfig(c: MemoryPressureConfig): void {
  for (const [name, ratio] of [
    ['softPressureRatio', c.softPressureRatio],
    ['hardPressureRatio', c.hardPressureRatio],
    ['criticalRatio', c.criticalRatio],
  ] as const) {
    if (!Number.isFinite(ratio) || ratio < 0.3 || ratio > 0.98) {
      throw new Error(`${name} must be a finite ratio in [0.3, 0.98]`);
    }
  }
  if (c.softPressureRatio >= c.hardPressureRatio) {
    throw new Error('softPressureRatio must be < hardPressureRatio');
  }
  if (c.hardPressureRatio >= c.criticalRatio) {
    throw new Error('hardPressureRatio must be < criticalRatio');
  }
  if (!Number.isFinite(c.cleanupCooldownMs) || c.cleanupCooldownMs < 0) {
    throw new Error('cleanupCooldownMs must be a non-negative number');
  }
}

const debugLogger = createDebugLogger('MEMORY_PRESSURE');
// 【補足】これ未満の cgroup メモリ上限（64 MiB）は非現実的とみなして無視する。
const MIN_CGROUP_MEMORY_LIMIT = 64 * 1024 * 1024;

// Monitor
// モニター本体

// 【補足】メモリ逼迫モニター。EventEmitter（Node.js 標準の Observer パターン実装）を継承し、
// 'memory-cleanup-failed' / 'memory-cleanup-ineffective' イベントを発行する。
// 主な状態:
// - pendingCheck: マイクロタスクでのチェック予約済みフラグ（重複予約防止）
// - cleanupInProgress / activeCleanupAction: 実行中のクリーンアップとその強さ
// - queuedCleanupRecommendation: 実行中により強い推奨が来たときに 1 件だけ保留しておく枠
// - cleanupGeneration: セッション切り替えのたびに増える世代番号。非同期処理の完了時に
//   世代が変わっていたら結果を捨てる（古いセッション向けの処理が新セッションに影響しないように）
export class MemoryPressureMonitor extends EventEmitter {
  private readonly config: MemoryPressureConfig;
  private readonly coreConfig: Config;

  private pendingCheck = false;
  private cleanupInProgress = false;
  // Sampling runs every pressure check, so a persistent failure would spam the
  // logs. Surface the first failure at error level (so operators can tell
  // "metrics enabled but every sample threw" from "never enabled"), then drop
  // to debug for the repeats.
  //
  // 日本語
  // サンプリングは毎回の逼迫チェックで実行されるため、失敗が続くとログが埋め尽くされる。
  // 最初の失敗だけ error レベルで出し（「メトリクスは有効だが毎回失敗している」と
  // 「そもそも無効」を運用者が区別できるように）、以降は debug レベルに落とす。
  private hasLoggedSamplingError = false;
  private activeCleanupAction: CleanupRecommendation['action'] = 'none';
  private lastCleanupAction: CleanupRecommendation['action'] = 'none';
  private queuedCleanupRecommendation?: CleanupRecommendation;
  private lastCleanupTime = 0;
  private consecutiveCleanupFailures = 0;
  private consecutiveIneffectiveCleanups = 0;
  private consecutiveIneffectiveAggressiveCleanups = 0;
  private cleanupGeneration = 0;
  private readonly effectiveMemoryLimit: number;
  private readonly diagnosticsDumper: MemoryDiagnosticsDumper;
  private readonly runtimeSamples = new RuntimeSampleRing();

  // 【補足】pressureConfig 省略時は DEFAULT_PRESSURE_CONFIG を使う。`{ ...obj }` で浅いコピーを
  // 取り、呼び出し元のオブジェクトが後から変更されても影響を受けないようにしている。
  // 実効メモリ上限は生成時に 1 回だけ計算する（cgroup ファイルの読み込みを毎回行わない）。
  constructor(coreConfig: Config, pressureConfig?: MemoryPressureConfig) {
    super();
    this.coreConfig = coreConfig;
    this.config = { ...(pressureConfig ?? DEFAULT_PRESSURE_CONFIG) };
    validateMemoryPressureConfig(this.config);
    this.effectiveMemoryLimit = this.computeEffectiveMemoryLimit();
    this.diagnosticsDumper = new MemoryDiagnosticsDumper(coreConfig);
    const heapSizeLimit = getHeapStatistics().heap_size_limit;
    debugLogger.info(
      `Effective memory limit: ${formatMiB(this.effectiveMemoryLimit)} MiB; ` +
        `V8 heap limit: ${formatMiB(heapSizeLimit)} MiB`,
    );
    if (this.effectiveMemoryLimit <= 0) {
      debugLogger.warn(
        'Effective memory limit is not positive; RSS pressure checks are disabled',
      );
    }
  }

  // Public API
  // 公開する API

  getConsecutiveFailures(): number {
    return this.consecutiveCleanupFailures;
  }

  resetConsecutiveFailures(): void {
    this.consecutiveCleanupFailures = 0;
    this.consecutiveIneffectiveCleanups = 0;
    this.consecutiveIneffectiveAggressiveCleanups = 0;
  }

  /**
   * Reset session-scoped cleanup state and invalidate any async cleanup tail
   * that was queued against the previous session's cache.
   *
   * 日本語
   * セッション単位のクリーンアップ状態をリセットし、前のセッションのキャッシュに対して
   * キューイングされた非同期クリーンアップの残り処理を無効化する。
   * 【補足】config.ts のセッション切り替え処理から呼ばれる。cleanupGeneration を増やすことで、
   * 実行中の runCleanupSteps() やその後続コールバックが自分の世代と不一致を検出して中断する。
   */
  resetForNewSession(): void {
    this.cleanupGeneration++;
    this.resetConsecutiveFailures();
    this.diagnosticsDumper.resetForNewSession();
    this.runtimeSamples.reset();
    this.cleanupInProgress = false;
    this.activeCleanupAction = 'none';
    this.queuedCleanupRecommendation = undefined;
    this.lastCleanupAction = 'none';
    this.lastCleanupTime = 0;
  }

  /**
   * Schedule a deferred memory check after a tool finishes execution.
   * Uses queueMicrotask to batch checks across concurrently-completing
   * tools within the same event-loop tick.
   *
   * 日本語
   * ツールの実行完了後に、遅延させたメモリチェックを予約する。
   * queueMicrotask を使うことで、同じイベントループの tick 内で並行して完了した
   * 複数ツールのチェックを 1 回にまとめる。
   * 【補足】coreToolScheduler.ts から呼ばれる。pendingCheck が立っている間は再予約しない。
   * マイクロタスクは現在の同期処理が終わった直後（次のマクロタスクより前）に実行される。
   */
  scheduleCheck(): void {
    if (this.pendingCheck) return;
    this.pendingCheck = true;
    queueMicrotask(() => {
      try {
        this.performCheck();
      } finally {
        this.pendingCheck = false;
      }
    });
  }

  /** Force an immediate check (e.g. after a concurrent batch completes). （即座にチェックを強制実行する（例: 並行バッチの完了後）。） */
  // 【補足】チェック中の例外はここで握りつぶしてログに出すだけ。監視機能の失敗が
  // 呼び出し元（ツール実行や UI）を巻き込まないようにするため。
  performCheck(): void {
    try {
      this.performCheckInternal();
    } catch (err) {
      debugLogger.error(
        `Memory pressure check failed: ${getErrorMessage(err)}`,
      );
    }
  }

  private performCheckInternal(): void {
    // One memoryUsage snapshot per check cycle, shared by pressure-level
    // determination and runtime sampling to avoid a redundant syscall
    // (process.memoryUsage() reads /proc/self/status on Linux).
    //
    // 日本語
    // チェック 1 サイクルにつき memoryUsage のスナップショットは 1 回だけ取得し、
    // 逼迫レベル判定と実行時サンプリングで共有する。余計なシステムコールを避けるため
    // （Linux では process.memoryUsage() が /proc/self/status を読む）。
    //
    // 【補足】チェック処理の流れ:
    //   1. メモリ使用量を取得し逼迫レベルを判定
    //   2. リングバッファにサンプルを記録（必要ならテレメトリ送信）
    //   3. normal なら終了。それ以外は推奨クリーンアップを決定
    //   4. 強化（エスカレーション）でなく、かつクールダウン中なら終了
    //   5. hard/critical なら診断ダンプを書き出し、クリーンアップを実行
    const mem = this.readMemoryUsage();
    // Guard on `mem`: passing undefined into getPressureLevel() would make it
    // call readMemoryUsage() a second time (its memSnapshot fallback), firing a
    // redundant failing syscall and logging the same error twice on this cycle.
    //
    // 日本語
    // `mem` でガードする: getPressureLevel() に undefined を渡すと、そのフォールバックで
    // readMemoryUsage() が 2 回目に呼ばれ、失敗する冗長なシステムコールが走って
    // 同じサイクルで同じエラーが 2 回ログに出てしまう。
    const pressure = mem ? this.getPressureLevel(mem) : 'normal';
    // 【補足】critical を抜けたら、積極的クリーンアップの「連続無効」カウンタ
    // （クールダウン延長に使う）をリセットする。
    if (pressure !== 'critical') {
      this.consecutiveIneffectiveAggressiveCleanups = 0;
    }

    // Always record a runtime sample so the ring buffer has history for
    // local diagnostics dumps, regardless of telemetry state.
    // Telemetry metric reporting is gated separately by isPerformanceMonitoringActive.
    //
    // 日本語
    // テレメトリの状態に関係なく、常に実行時サンプルを記録する。これによりローカルの
    // 診断ダンプ用にリングバッファへ履歴が残る。テレメトリのメトリクス送信は
    // isPerformanceMonitoringActive で別途制御される。
    if (mem) {
      try {
        const sample = this.runtimeSamples.record(mem);
        if (isPerformanceMonitoringActive()) {
          recordMemoryUsage(this.coreConfig, sample.rss, {
            memory_type: MemoryMetricType.RSS,
          });
          recordMemoryUsage(this.coreConfig, sample.heapUsed, {
            memory_type: MemoryMetricType.HEAP_USED,
          });
          recordCpuUsage(this.coreConfig, sample.cpuPercent, {});
        }
      } catch (err) {
        const msg = `Runtime sampling failed: ${getErrorMessage(err)}`;
        if (this.hasLoggedSamplingError) {
          debugLogger.debug(msg);
        } else {
          this.hasLoggedSamplingError = true;
          debugLogger.error(msg);
        }
      }
    }

    if (pressure === 'normal') return;

    const recommendation = this.recommendCleanup(pressure);
    if (recommendation.action === 'none') return;

    // 【補足】前回より強いクリーンアップ（例: light → aggressive）ならクールダウンを無視して即実行する。
    // 同等以下の強さならクールダウン経過まで待つ。
    const now = Date.now();
    const isEscalation =
      cleanupActionRank(recommendation.action) >
      cleanupActionRank(this.lastCleanupAction);
    const cleanupCooldownMs = this.getCleanupCooldownMs(recommendation.action);
    if (!isEscalation && now - this.lastCleanupTime < cleanupCooldownMs) {
      return;
    }

    // Write diagnostics to disk before cleanup. dump() uses a two-phase strategy:
    // Phase 1 (synchronous, before the first await) writes a minimal JSON via
    // writeFileSync — guaranteed to complete before executeCleanup starts because
    // async functions run synchronously up to the first await. Phase 2 enriches
    // the file asynchronously in the background; if it fails the minimal file
    // still survives for debugging.
    //
    // 日本語
    // クリーンアップの前に診断情報をディスクへ書き出す。dump() は 2 段階戦略を使う:
    // フェーズ 1（同期、最初の await より前）は writeFileSync で最小限の JSON を書く ―
    // async 関数は最初の await までは同期的に実行されるので、executeCleanup の開始前に
    // 確実に完了する。フェーズ 2 はバックグラウンドで非同期にファイルを充実させ、
    // 失敗しても最小限のファイルはデバッグ用に残る。
    // 【補足】`void promise` は「Promise を意図的に待たない（fire-and-forget）」ことを明示する書き方。
    // lint の floating promise 警告を抑える意味もある。
    if (pressure === 'hard' || pressure === 'critical') {
      void this.diagnosticsDumper.dump(pressure, this.runtimeSamples.getAll());
    }

    this.executeCleanup(recommendation);
  }

  /**
   * Read the current process memory usage, returning undefined (and logging)
   * if the syscall fails. Lets callers share one snapshot per check cycle.
   *
   * 日本語
   * 現在のプロセスのメモリ使用量を読む。システムコールが失敗した場合は（ログを出して）
   * undefined を返す。呼び出し元がチェック 1 サイクルにつき 1 つのスナップショットを
   * 共有できるようにするためのもの。
   */
  private readMemoryUsage(): NodeJS.MemoryUsage | undefined {
    try {
      return process.memoryUsage();
    } catch (err) {
      debugLogger.error(
        `Failed to read memory usage for pressure check: ${getErrorMessage(err)}`,
      );
      return undefined;
    }
  }

  /**
   * Determine the current memory pressure level from the stronger of:
   *  - RSS as a fraction of the effective memory limit (cgroup-aware).
   *  - V8 heap usage as a fraction of V8's heap size limit.
   *
   * @param memSnapshot Optional pre-fetched memoryUsage snapshot; when
   *   provided, avoids a redundant process.memoryUsage() syscall.
   *   （任意。取得済みの memoryUsage スナップショット。渡された場合は
   *   冗長な process.memoryUsage() システムコールを避ける。）
   *
   * 日本語
   * 次のうち大きい方から、現在のメモリ逼迫レベルを決定する:
   *  - 実効メモリ上限（cgroup を考慮）に対する RSS の割合
   *  - V8 のヒープサイズ上限に対する V8 ヒープ使用量の割合
   *
   * 【補足】RSS に余裕があっても V8 ヒープ上限（--max-old-space-size）に近づけば
   * "JavaScript heap out of memory" で落ちるため、両方を見ている。
   * packages/core/src/memory/manager.ts などからも公開 API として参照される。
   */
  getPressureLevel(
    memSnapshot?: NodeJS.MemoryUsage,
  ): 'normal' | 'soft' | 'hard' | 'critical' {
    const mem = memSnapshot ?? this.readMemoryUsage();
    if (!mem) return 'normal';

    const rssRatio =
      this.effectiveMemoryLimit > 0 ? mem.rss / this.effectiveMemoryLimit : 0;
    const heapSizeLimit = getHeapStatistics().heap_size_limit;
    const heapRatio = heapSizeLimit > 0 ? mem.heapUsed / heapSizeLimit : 0;
    const ratio = Math.max(rssRatio, heapRatio);

    if (ratio >= this.config.criticalRatio) return 'critical';
    if (ratio >= this.config.hardPressureRatio) return 'hard';
    if (ratio >= this.config.softPressureRatio) return 'soft';
    return 'normal';
  }

  // Cleanup
  // クリーンアップ

  // 【補足】逼迫レベル → 推奨クリーンアップの対応表。
  //   critical → aggressive: 冷えたキャッシュ追い出し + 履歴圧縮 + ファイルキャッシュ全消去 (+ 明示的 GC)
  //   hard     → moderate:   冷えたキャッシュ追い出し + 履歴圧縮 + ファイルキャッシュ全消去
  //   soft     → light:      古いキャッシュの追い出しのみ
  // default の assertNever は、ユニオン型に新しい値が追加されたのに case を書き忘れた場合に
  // コンパイルエラーにするための網羅性チェック（exhaustiveness check）。
  private recommendCleanup(
    pressure: 'soft' | 'hard' | 'critical',
  ): CleanupRecommendation {
    switch (pressure) {
      case 'critical':
        return {
          action: 'aggressive',
          steps: [
            'evict_cold_cache',
            'compact_history',
            'clear_file_cache',
            ...(this.config.enableExplicitGC ? ['trigger_gc' as const] : []),
          ],
        };
      case 'hard':
        return {
          action: 'moderate',
          steps: ['evict_cold_cache', 'compact_history', 'clear_file_cache'],
        };
      case 'soft':
        return {
          action: 'light',
          steps: ['evict_stale_cache'],
        };
      default:
        return assertNever(pressure);
    }
  }

  // 【補足】クリーンアップを開始する（完了を待たずに戻る）。
  // - 既に実行中なら: 実行中・保留中のどちらよりも強い推奨のときだけ保留枠に入れ、それ以外は捨てる。
  // - 開始時に RSS を記録し、手順実行後に setImmediate（I/O などを一巡させた後）で再計測して効果を判定する。
  // - 完了・失敗のどちらでも finishCleanupAndRunQueued() で保留中の推奨を実行する。
  // - 各コールバックで cleanupGeneration を比較し、セッションが切り替わっていたら何もしない。
  private executeCleanup(recommendation: CleanupRecommendation): void {
    if (this.cleanupInProgress) {
      const recommendationRank = cleanupActionRank(recommendation.action);
      const activeRank = cleanupActionRank(this.activeCleanupAction);
      const queuedRank = this.queuedCleanupRecommendation
        ? cleanupActionRank(this.queuedCleanupRecommendation.action)
        : 0;
      if (recommendationRank > activeRank && recommendationRank > queuedRank) {
        this.queuedCleanupRecommendation = recommendation;
        debugLogger.debug(
          `Queued escalated cleanup "${recommendation.action}" while ` +
            `"${this.activeCleanupAction}" is in progress`,
        );
      } else {
        debugLogger.debug('Cleanup already in progress, skipping');
      }
      return;
    }
    let memBefore: number;
    try {
      memBefore = process.memoryUsage().rss;
    } catch (err) {
      this.recordCleanupFailure(recommendation, err);
      return;
    }

    this.cleanupInProgress = true;
    this.activeCleanupAction = recommendation.action;
    this.lastCleanupAction = recommendation.action;
    this.lastCleanupTime = Date.now();
    const cleanupGeneration = this.cleanupGeneration;

    void this.runCleanupSteps(recommendation.steps, cleanupGeneration)
      .then(() => {
        if (cleanupGeneration !== this.cleanupGeneration) {
          return;
        }
        this.consecutiveCleanupFailures = 0;
        setImmediate(() => {
          if (cleanupGeneration !== this.cleanupGeneration) {
            return;
          }
          try {
            const memAfter = process.memoryUsage().rss;
            this.logCleanupResult(memBefore, memAfter, recommendation);
          } catch (err) {
            debugLogger.error(
              `Cleanup measurement failed: ${getErrorMessage(err)}`,
            );
          } finally {
            this.finishCleanupAndRunQueued(cleanupGeneration);
          }
        });
      })
      .catch((err) => {
        if (cleanupGeneration !== this.cleanupGeneration) {
          return;
        }
        this.recordCleanupFailure(recommendation, err);
        this.finishCleanupAndRunQueued(cleanupGeneration);
      });
  }

  // 【補足】実行中フラグを下ろし、保留されていた（より強い）推奨があれば続けて実行する。
  private finishCleanupAndRunQueued(cleanupGeneration: number): void {
    if (cleanupGeneration !== this.cleanupGeneration) {
      return;
    }
    this.cleanupInProgress = false;
    this.activeCleanupAction = 'none';
    const queuedRecommendation = this.queuedCleanupRecommendation;
    this.queuedCleanupRecommendation = undefined;
    if (queuedRecommendation) {
      try {
        this.executeCleanup(queuedRecommendation);
      } catch (err) {
        this.recordCleanupFailure(queuedRecommendation, err);
      }
    }
  }

  // 【補足】クールダウン時間を返す。aggressive が 3 回以上連続で効果なしだった場合のみ、
  // 基本値 × 2^(連続回数-2)（指数は最大 6、つまり最大 64 倍）に延長する。
  // 効かない積極的クリーンアップ（履歴圧縮や GC は重い）を短間隔で繰り返さないための指数バックオフ。
  private getCleanupCooldownMs(
    action: CleanupRecommendation['action'],
  ): number {
    const baseCooldownMs = this.config.cleanupCooldownMs;
    if (
      action !== 'aggressive' ||
      baseCooldownMs === 0 ||
      this.consecutiveIneffectiveAggressiveCleanups < 3
    ) {
      return baseCooldownMs;
    }

    const exponent = Math.min(
      this.consecutiveIneffectiveAggressiveCleanups - 2,
      6,
    );
    return baseCooldownMs * 2 ** exponent;
  }

  // 【補足】クリーンアップ前後の RSS 差から効果を判定する。解放量が 1% 未満なら「効果なし」とみなし
  // 連続カウンタを増やして、しきい値回数で 'memory-cleanup-ineffective' イベントを発行する。
  // `satisfies` は「この値が型に適合するか検査しつつ、推論された具体的な型は保つ」TypeScript 4.9 の演算子。
  private logCleanupResult(
    memBefore: number,
    memAfter: number,
    recommendation: CleanupRecommendation,
  ): void {
    const freed = memBefore - memAfter;
    const freedRatio = memBefore > 0 ? freed / memBefore : 0;

    debugLogger.info(
      `Cleanup "${recommendation.action}" completed; RSS delta ${freed} bytes ` +
        `(${(freedRatio * 100).toFixed(1)}%)`,
    );

    if (freedRatio < 0.01) {
      this.consecutiveIneffectiveCleanups++;
      if (recommendation.action === 'aggressive') {
        this.consecutiveIneffectiveAggressiveCleanups++;
      }
      if (shouldEmitRepeatedDiagnostic(this.consecutiveIneffectiveCleanups)) {
        const event = {
          rss: memAfter,
          freedBytes: freed,
          freedRatio,
          consecutiveIneffectiveCleanups: this.consecutiveIneffectiveCleanups,
          recommendation,
        } satisfies MemoryCleanupIneffectiveEvent;
        debugLogger.warn(
          `Cleanup "${recommendation.action}" has been ineffective ` +
            `${this.consecutiveIneffectiveCleanups} times consecutively`,
        );
        this.emitSafely('memory-cleanup-ineffective', event);
      }
      return;
    }

    this.consecutiveIneffectiveCleanups = 0;
    if (recommendation.action === 'aggressive') {
      this.consecutiveIneffectiveAggressiveCleanups = 0;
    }
  }

  // 【補足】クリーンアップ失敗を記録し、連続失敗回数がしきい値に達したら
  // 'memory-cleanup-failed' イベントを発行する。err は unknown 型（JS では何でも throw できるため）。
  private recordCleanupFailure(
    recommendation: CleanupRecommendation,
    err: unknown,
  ): void {
    const error = getErrorMessage(err);
    let rss = 0;
    try {
      rss = process.memoryUsage().rss;
    } catch (rssErr) {
      debugLogger.error(
        `Failed to read RSS after cleanup failure: ${getErrorMessage(rssErr)}`,
      );
    }

    this.consecutiveCleanupFailures++;
    debugLogger.error(
      `Cleanup "${recommendation.action}" failed: ${error}; ` +
        `consecutive failures: ${this.consecutiveCleanupFailures}`,
    );

    if (shouldEmitRepeatedDiagnostic(this.consecutiveCleanupFailures)) {
      this.emitSafely('memory-cleanup-failed', {
        rss,
        consecutiveFailures: this.consecutiveCleanupFailures,
        recommendation,
        error,
      } satisfies MemoryCleanupFailureEvent);
    }
  }

  // 【補足】EventEmitter.emit() はリスナーを同期的に呼ぶため、リスナーが例外を投げると
  // emit の呼び出し元まで伝播する。監視処理を守るためここで捕捉する。
  private emitSafely(eventName: string, event: unknown): void {
    try {
      this.emit(eventName, event);
    } catch (err) {
      debugLogger.error(`${eventName} handler threw: ${getErrorMessage(err)}`);
    }
  }

  private async runCleanupSteps(
    steps: CleanupStep[],
    cleanupGeneration: number,
  ): Promise<void> {
    for (const step of steps) {
      if (cleanupGeneration !== this.cleanupGeneration) {
        return;
      }
      this.executeStep(step);
      // Keep a promise boundary between steps so escalated cleanups can queue
      // behind the active cleanup instead of interleaving in the same stack.
      // 手順の間に Promise の境界を設け、強化されたクリーンアップが同じスタック内で
      // 割り込むのではなく、実行中のクリーンアップの後ろに保留されるようにする。
      await Promise.resolve();
    }
  }

  // 【補足】個々のクリーンアップ手順を同期的に実行する。
  // - clear_file_cache: ファイル読み込みキャッシュ（FileReadCache）のエントリを全破棄
  // - evict_cold_cache / evict_stale_cache: それぞれ 30 分 / 60 分アクセスされていない
  //   エントリを追い出す（FileReadCache.evictNotAccessedSince(minutes)）
  // - trigger_gc: Node を --expose-gc 付きで起動した場合のみ global.gc() で明示的に GC
  // - compact_history: 会話履歴中の古いツール結果・メディアを microcompactHistory() で
  //   プレースホルダーに置き換えてメモリと将来のトークンを節約する
  private executeStep(step: CleanupStep): void {
    switch (step) {
      case 'clear_file_cache': {
        this.coreConfig.getFileReadCache().dropEntries();
        debugLogger.debug('FileReadCache cleared');
        break;
      }
      case 'evict_cold_cache': {
        const evicted = this.coreConfig
          .getFileReadCache()
          .evictNotAccessedSince(30);
        debugLogger.debug(`FileReadCache cold eviction: ${evicted} entries`);
        break;
      }
      case 'evict_stale_cache': {
        const evicted = this.coreConfig
          .getFileReadCache()
          .evictNotAccessedSince(60);
        debugLogger.debug(`FileReadCache stale eviction: ${evicted} entries`);
        break;
      }
      case 'trigger_gc': {
        if (typeof global.gc === 'function') {
          const before = process.memoryUsage().rss;
          global.gc();
          const after = process.memoryUsage().rss;
          debugLogger.debug(`global.gc() freed ${before - after} bytes`);
        } else {
          debugLogger.warn(
            'trigger_gc requested but global.gc is not available; ' +
              'start Node.js with --expose-gc',
          );
        }
        break;
      }
      case 'compact_history': {
        try {
          const client = this.coreConfig.getLlmClient?.();
          if (!client?.isInitialized?.()) {
            debugLogger.debug(
              '[COMPACT_HISTORY] skipped: client not initialized',
            );
            break;
          }
          const chat = client.getChat();
          const history = chat.getHistoryShallow?.() ?? chat.getHistory();
          const settings = this.coreConfig.getClearContextOnIdle();
          const projectRoot = this.coreConfig.getProjectRoot();
          const targetDir = this.coreConfig.getTargetDir?.() ?? projectRoot;
          const owner = this.coreConfig.getProjectMemoryOwner?.();
          // 【補足】microcompactHistory() の呼び出し引数の意図:
          // - 第 2 引数 `Date.now() - 1`: 「最後の API 応答完了時刻」として 1ms 前を渡す。
          // - toolResultsThresholdMinutes: ユーザー設定が負（= 無効化）ならそれを尊重し、
          //   そうでなければ 0 にする。しきい値 0 分・経過 1ms なので
          //   microcompact.ts の evaluateTimeBasedTrigger() が必ず発火し、'idle' 経路で
          //   古いツール結果とメディアが消去される（メモリ逼迫時の強制圧縮）。
          //   ユーザーが無効化している場合は idle 経路が動かず、サイズ基準の経路だけが評価される
          //   （ただしその場合サイズ経路も toolResultsTotalCharsThreshold を明示設定していなければ
          //   無効なので、実質何も消去されない）。
          // - preserveReadFileResult: 管理対象のメモリファイル（QWEN.md 等）を読んだ
          //   read_file 結果は消さずに残す。
          const result = microcompactHistory(
            history,
            Date.now() - 1,
            {
              ...settings,
              toolResultsThresholdMinutes:
                (settings.toolResultsThresholdMinutes ?? 0) < 0
                  ? settings.toolResultsThresholdMinutes
                  : 0,
            },
            {
              preserveReadFileResult: (filePath) =>
                isManagedMemoryPath(filePath, projectRoot, targetDir, owner),
            },
          );
          // 【補足】meta があれば何かを消去した。履歴を差し替え、メモリマネージャーに
          // 「どのメモリ本文が履歴から消えたか」を通知する（再注入の判断に使われる）。
          if (result.meta) {
            chat.setHistory(result.history, chat.getCompletedToolCallIds());
            const memoryManager = this.coreConfig.getMemoryManager();
            if (result.meta.unresolvedEvictedMemoryBodies > 0) {
              memoryManager.markAllMemoryBodiesEvictedFromHistory();
            } else {
              memoryManager.markMemoryBodiesEvictedFromHistory(
                result.meta.evictedMemoryBodies ?? [],
              );
            }
            // Explicitly clear fileReadCache here instead of relying on
            // the subsequent clear_file_cache step. This removes the
            // implicit coupling between step ordering.
            // 後続の clear_file_cache 手順に頼らず、ここで明示的に fileReadCache を消去する。
            // これにより手順の並び順への暗黙の依存をなくす。
            this.coreConfig.getFileReadCache().clear();
            const m = result.meta;
            debugLogger.debug(
              `[COMPACT_HISTORY] cleared ${m.toolsCleared} tool result(s) ` +
                `+ ${m.mediaCleared} media (~${m.tokensSaved} tokens), ` +
                `kept ${m.toolsKept} tool / ${m.mediaKept} media`,
            );
          } else {
            debugLogger.debug('[COMPACT_HISTORY] nothing to compact');
          }
        } catch (err) {
          debugLogger.error(
            `[COMPACT_HISTORY] failed: ${getErrorMessage(err)}`,
          );
        }
        break;
      }
      default:
        return assertNever(step);
    }
  }

  // Memory metrics
  // メモリ指標

  // 【補足】実効メモリ上限を決める。優先順位:
  //   1. cgroup v2 の /sys/fs/cgroup/memory.max
  //   2. cgroup v1 の /sys/fs/cgroup/memory/memory.limit_in_bytes
  //   3. ホストの総メモリ os.totalmem()
  // Docker/Kubernetes などのコンテナではホスト全体のメモリではなく cgroup の上限で
  // OOM Kill されるため、cgroup を優先する。
  private computeEffectiveMemoryLimit(): number {
    const hostTotal = os.totalmem();
    const cgroupV2Limit = this.readCgroupMemoryLimit(
      '/sys/fs/cgroup/memory.max',
      hostTotal,
    );
    if (cgroupV2Limit !== undefined) {
      debugLogger.info(
        `Using cgroup v2 memory limit: ${formatMiB(cgroupV2Limit)} MiB`,
      );
      return cgroupV2Limit;
    }

    const cgroupV1Limit = this.readCgroupMemoryLimit(
      '/sys/fs/cgroup/memory/memory.limit_in_bytes',
      hostTotal,
    );
    if (cgroupV1Limit !== undefined) {
      debugLogger.info(
        `Using cgroup v1 memory limit: ${formatMiB(cgroupV1Limit)} MiB`,
      );
      return cgroupV1Limit;
    }

    debugLogger.info(`Using host memory limit: ${formatMiB(hostTotal)} MiB`);
    return hostTotal;
  }

  // 【補足】cgroup のメモリ上限ファイルを読み、有効な上限値（バイト）を返す。次の場合は undefined
  // （= この上限は使わない）: ファイルが無い・"max"（無制限）・非数値・0 以下・64 MiB 未満・
  // 安全な整数範囲外（v1 の無制限センチネル値）・ホスト総メモリ超過。
  private readCgroupMemoryLimit(
    filePath: string,
    hostTotal: number,
  ): number | undefined {
    try {
      const raw = readFileSync(filePath, 'utf-8').trim();
      if (raw === 'max') return undefined;

      if (!/^-?\d+$/.test(raw)) {
        debugLogger.warn(
          `Ignoring non-numeric cgroup memory limit from ${filePath}: ${raw}`,
        );
        return undefined;
      }

      const limit = Number(raw);
      if (!Number.isFinite(limit) || limit <= 0) {
        debugLogger.warn(
          `Ignoring out-of-range cgroup memory limit from ${filePath}: ${raw}`,
        );
        return undefined;
      }
      if (limit < MIN_CGROUP_MEMORY_LIMIT) {
        debugLogger.warn(
          `Ignoring unrealistically small cgroup memory limit from ` +
            `${filePath}: ${raw}`,
        );
        return undefined;
      }

      // cgroup v1 represents "unlimited" with huge sentinel values.
      // cgroup v1 は「無制限」を巨大なセンチネル値（番兵値）で表す。
      if (!Number.isSafeInteger(limit)) {
        debugLogger.debug(
          `Ignoring unlimited cgroup memory limit from ${filePath}: ${raw}`,
        );
        return undefined;
      }
      if (hostTotal > 0 && limit > hostTotal) {
        debugLogger.debug(
          `Ignoring cgroup memory limit above host total from ${filePath}: ` +
            `${raw}`,
        );
        return undefined;
      }

      return limit;
    } catch (err) {
      debugLogger.debug(
        `Failed to read cgroup memory limit from ${filePath}: ` +
          getErrorMessage(err),
      );
      return undefined;
    }
  }
}

// 【補足】クリーンアップの強さを数値化する（エスカレーション判定・保留判定で比較に使う）。
// `CleanupRecommendation['action']` はインデックスアクセス型で、そのプロパティの型
// （ここでは 'none' | 'light' | 'moderate' | 'aggressive'）を取り出す。
function cleanupActionRank(action: CleanupRecommendation['action']): number {
  switch (action) {
    case 'aggressive':
      return 3;
    case 'moderate':
      return 2;
    case 'light':
      return 1;
    case 'none':
      return 0;
    default:
      return assertNever(action);
  }
}

function shouldEmitRepeatedDiagnostic(count: number): boolean {
  // Emit once at the threshold, once soon after, then every 20 repeats so
  // sustained pressure remains visible without flooding event listeners.
  // しきい値（3 回目）で 1 回、少し後（10 回目）で 1 回、その後は 20 回ごとに発行する。
  // これにより継続的な逼迫を見える状態に保ちつつ、イベントリスナーを溢れさせない。
  return count === 3 || count === 10 || (count > 10 && count % 20 === 0);
}

function formatMiB(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(0);
}

// 【補足】never 型を受け取る網羅性チェック用ヘルパー。switch で全ケースを処理済みなら
// ここに来る値の型は never になりコンパイルが通る。ケース漏れがあればコンパイルエラーになる。
function assertNever(value: never): never {
  throw new Error(`Unhandled memory pressure monitor value: ${String(value)}`);
}
