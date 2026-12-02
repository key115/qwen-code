/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/doctor memory` コマンド向けのメモリ診断機能をまとめたもの。
// - getMemoryDiagnostics(): プロセス・V8 ヒープ・アクティブハンドル数などのスナップショットを収集
// - collectMemoryPressureSamples(): 一定間隔で process.memoryUsage() を複数回サンプリング
// - writeMemoryHeapSnapshot(): V8 ヒープスナップショット（.heapsnapshot）を安全にディスクへ書き出す
// - formatMemoryDiagnostics()/formatMemoryPressureSamples(): 人間向けのテキストレポートに整形
// 主な呼び出し元: packages/cli/src/ui/commands/doctorCommand.ts。
// core 側の packages/core/src/utils/memoryDiagnostics.ts（collectMemoryDiagnostics。自動ダンプの
// packages/core/src/services/memoryDiagnosticsDumper.ts や doctorCommand.ts の別の診断経路が使う）とは
// 別実装なので混同しないこと。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as v8 from 'node:v8';

export const HIGH_HEAP_PRESSURE_THRESHOLD = 0.85;
// 【補足】ヒープ使用量 / ヒープ上限（heap_size_limit）がこの割合（85%）以上なら「ヒープ逼迫」と判定する。

// 【補足】getMemoryDiagnostics() が返す診断データの型。v8.heapStatistics が取れなかった場合は
// unavailable: true になる。activeHandles/activeRequests はタイマー・ソケットなどイベントループを
// 生かし続けているリソースの数（リーク検出の手がかり）。
export interface MemoryDiagnostics {
  generatedAt: string;
  process: {
    pid: number;
    nodeVersion: string;
    platform: NodeJS.Platform;
    arch: string;
    uptimeSeconds: number;
  };
  memory: NodeJS.MemoryUsage;
  v8: {
    heapStatistics?: Record<string, number>;
    heapSpaces: Array<Record<string, number | string>>;
    unavailable?: boolean;
  };
  activeHandles: {
    count: number;
    unavailable: boolean;
  };
  activeRequests: {
    count: number;
    unavailable: boolean;
  };
}

function countProcessInternals(
  name: '_getActiveHandles' | '_getActiveRequests',
) {
  // These process methods are undocumented Node.js internals. They provide
  // useful diagnostic counts, but may change across Node.js major versions; if
  // unavailable or unstable, report `unavailable` instead of failing /doctor.
  // Node.js 22 marks them deprecated (DEP0175), so this remains limited to the
  // explicit /doctor memory diagnostic path.
  //
  // 日本語
  // これらの process メソッドは Node.js の公開仕様に含まれない内部 API。
  // 診断に役立つ件数を得られるが、Node.js のメジャーバージョン間で変わる可能性がある。
  // 利用できないか安定しない場合は、/doctor を失敗させず `unavailable` と表示する。
  // Node.js 22 では非推奨（DEP0175）なので、
  // /doctor で明示的に要求されたメモリ診断に限って使う。
  // 【補足】`as unknown as Record<...>` は二段階の型アサーション（キャスト）。process の型定義には
  // 内部メソッドが無いため、一度 unknown を経由して任意のキーで参照できる型として扱う。
  const getter = (process as unknown as Record<string, unknown>)[name];
  if (typeof getter !== 'function') {
    return { count: 0, unavailable: true };
  }

  try {
    const entries = (getter as () => unknown[])();
    if (!Array.isArray(entries)) {
      return { count: 0, unavailable: true };
    }

    return {
      count: entries.length,
      unavailable: false,
    };
  } catch {
    return { count: 0, unavailable: true };
  }
}

// 【補足】現在のプロセスのメモリ状態を収集する。V8 の統計 API が例外を投げても診断全体は失敗させず、
// 取れなかった項目は undefined/空配列として返す（/doctor を落とさないための防御）。
export function getMemoryDiagnostics(): MemoryDiagnostics {
  let heapStatistics: Record<string, number> | undefined;
  let heapSpaces: Array<Record<string, number | string>> = [];

  try {
    heapStatistics = v8.getHeapStatistics() as unknown as Record<
      string,
      number
    >;
  } catch {
    heapStatistics = undefined;
  }

  try {
    heapSpaces = v8.getHeapSpaceStatistics() as unknown as Array<
      Record<string, number | string>
    >;
  } catch {
    heapSpaces = [];
  }

  return {
    generatedAt: new Date().toISOString(),
    process: {
      pid: process.pid,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      uptimeSeconds: process.uptime(),
    },
    memory: process.memoryUsage(),
    v8: {
      heapStatistics,
      heapSpaces,
      unavailable: heapStatistics === undefined,
    },
    activeHandles: countProcessInternals('_getActiveHandles'),
    activeRequests: countProcessInternals('_getActiveRequests'),
  };
}

// 【補足】writeMemoryHeapSnapshot() のオプション。writeSnapshot/estimateSnapshotBytes/getAvailableBytes/now は
// 主にテストで差し替えるための依存性注入（DI）ポイント。
// minFreeBytesAfterSnapshot: 書き出し後に最低限残すべき空き容量、maxSnapshots: 保持する最大ファイル数、
// rateLimitMs: 同じディレクトリへ連続で書き出す際の最小間隔。
export interface WriteMemoryHeapSnapshotOptions {
  outputDir?: string;
  now?: Date;
  writeSnapshot?: (filePath: string) => string;
  estimateSnapshotBytes?: () => number;
  getAvailableBytes?: (dir: string) => number;
  minFreeBytesAfterSnapshot?: number;
  maxSnapshots?: number;
  rateLimitMs?: number;
}

export interface MemoryPressureSample {
  index: number;
  timestamp: string;
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
}

// 【補足】collectMemoryPressureSamples() のオプション。signal は中断シグナル（AbortSignal）で、
// 中断されるとサンプリングを途中で打ち切る。now/memoryUsage/wait はテスト用の差し替えポイント。
export interface CollectMemoryPressureSamplesOptions {
  sampleCount?: number;
  intervalMs?: number;
  signal?: AbortSignal;
  now?: () => Date;
  memoryUsage?: () => NodeJS.MemoryUsage;
  wait?: (ms: number) => Promise<void>;
}

function defaultHeapSnapshotDir(): string {
  return path.join(os.homedir(), '.qwen', 'memory-snapshots');
}

function formatSnapshotTimestamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, '-');
}

function estimateHeapSnapshotBytes(): number {
  // Conservative 3x estimate: V8 heap snapshots include metadata, edges, and
  // string tables in addition to live heap bytes.
  //
  // 日本語
  // 余裕を見て 3 倍と見積もる。V8 のヒープスナップショットには使用中のヒープのバイトに加え、
  // メタデータ、エッジ、文字列テーブルも入る。
  const overheadFactor = 3;
  try {
    const heapStats = v8.getHeapStatistics();
    return (
      Math.max(heapStats.total_heap_size, process.memoryUsage().heapTotal) *
      overheadFactor
    );
  } catch {
    return process.memoryUsage().heapTotal * overheadFactor;
  }
}

function getAvailableBytes(outputDir: string): number {
  try {
    const stats = fs.statfsSync(outputDir);
    return stats.bavail * stats.bsize;
  } catch (error) {
    throw new Error(
      `Unable to check available disk space for heap snapshot: ${formatErrorMessage(
        error,
      )}`,
    );
  }
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 【補足】出力ディレクトリ内の qwen-code-heap-*.heapsnapshot を新しい順（mtime → ファイル名中のタイムスタンプ →
// ファイル名の順で比較）に並べ、maxSnapshots 件を超える古いものを削除する。
function cleanupOldHeapSnapshots(
  outputDir: string,
  maxSnapshots: number,
): void {
  if (maxSnapshots < 1) return;

  const snapshots = fs
    .readdirSync(outputDir)
    .filter(
      (name) =>
        name.startsWith('qwen-code-heap-') && name.endsWith('.heapsnapshot'),
    )
    .map((name) => path.join(outputDir, name))
    .sort((a, b) => {
      const mtimeDelta = getSnapshotMtimeMs(b) - getSnapshotMtimeMs(a);
      if (mtimeDelta !== 0) return mtimeDelta;

      return (
        extractHeapSnapshotTimestamp(b).localeCompare(
          extractHeapSnapshotTimestamp(a),
        ) || path.basename(b).localeCompare(path.basename(a))
      );
    });

  for (const filePath of snapshots.slice(maxSnapshots)) {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // Cleanup is best effort; one stuck file should not block the rest.
      //
      // 日本語
      // 後片付けは可能な範囲で行う。1 つのファイルで止まっても残りの処理を妨げない。
    }
  }
}

function getSnapshotMtimeMs(filePath: string): number {
  try {
    return fs.lstatSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

function extractHeapSnapshotTimestamp(filePath: string): string {
  return (
    path
      .basename(filePath)
      .match(/^qwen-code-heap-\d+-(.+)\.heapsnapshot$/)?.[1] ?? ''
  );
}

// 【補足】ディレクトリ（絶対パス）ごとの最終書き出し時刻（ms）。モジュールスコープの変数なので、
// プロセス内で共有される状態になる（Java の static フィールドに相当）。テストでは
// clearHeapSnapshotRateLimit() でリセットする。
const lastHeapSnapshotWriteByDir = new Map<string, number>();

export function clearHeapSnapshotRateLimit(): void {
  lastHeapSnapshotWriteByDir.clear();
}

// 【補足】同じディレクトリへの前回書き出しから rateLimitMs 経っていなければ、待ち秒数を含むエラーを投げる。
// ヒープスナップショットは重い処理（プロセスが一時停止し、巨大ファイルを書く）なので連打を防ぐ。
function enforceHeapSnapshotRateLimit(
  outputDir: string,
  now: Date,
  rateLimitMs: number,
): void {
  if (rateLimitMs <= 0) return;

  const key = path.resolve(outputDir);
  const nowMs = now.getTime();
  const lastWriteMs = lastHeapSnapshotWriteByDir.get(key);
  if (lastWriteMs !== undefined && nowMs - lastWriteMs < rateLimitMs) {
    const waitSeconds = Math.ceil((rateLimitMs - (nowMs - lastWriteMs)) / 1000);
    throw new Error(
      `Heap snapshot rate limit: wait ${waitSeconds}s before writing another snapshot in this directory.`,
    );
  }
}

function recordHeapSnapshotWrite(outputDir: string, now: Date): void {
  lastHeapSnapshotWriteByDir.set(path.resolve(outputDir), now.getTime());
}

// 【補足】V8 ヒープスナップショットをファイルに書き出し、そのパスを返す。手順:
// 1. 出力ディレクトリを 0o700（所有者のみ）で作成。スナップショットにはメモリ上の機密情報（API キー等）が含まれ得るため
// 2. レート制限を確認
// 3. 推定サイズと空き容量を比べ、書き出し後の空きが minFreeBytesAfterSnapshot 未満になるなら中止
// 4. v8.writeHeapSnapshot で書き出し（失敗時は途中のファイルを削除して例外を再送出）
// 5. ファイルを 0o600 にし、書き出し時刻を記録、古いスナップショットを整理
// 引数は分割代入（destructuring）＋デフォルト値で受け取り、`estimateSnapshotBytes: estimateSnapshotBytesOption = ...`
// は「プロパティ名を別のローカル変数名に付け替える」構文（同名の関数との衝突を避けるため）。
export function writeMemoryHeapSnapshot({
  outputDir = defaultHeapSnapshotDir(),
  now = new Date(),
  writeSnapshot = v8.writeHeapSnapshot,
  estimateSnapshotBytes:
    estimateSnapshotBytesOption = estimateHeapSnapshotBytes,
  getAvailableBytes: getAvailableBytesOption = getAvailableBytes,
  minFreeBytesAfterSnapshot = 512 * 1024 * 1024,
  maxSnapshots = 5,
  rateLimitMs = 60_000,
}: WriteMemoryHeapSnapshotOptions = {}): string {
  fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(outputDir, 0o700);
  } catch {
    // Best-effort hardening; keep diagnostics usable on filesystems that do
    // not support POSIX chmod semantics.
    //
    // 日本語
    // 可能な範囲でアクセスを制限する。POSIX の chmod の動作をサポートしない
    // ファイルシステムでも診断を使えるようにする。
  }

  enforceHeapSnapshotRateLimit(outputDir, now, rateLimitMs);

  const estimatedSnapshotBytes = estimateSnapshotBytesOption();
  const availableBytes = getAvailableBytesOption(outputDir);
  if (availableBytes - estimatedSnapshotBytes < minFreeBytesAfterSnapshot) {
    throw new Error(
      'Insufficient free disk space for heap snapshot; skipping to avoid filling the disk.',
    );
  }

  const filePath = path.join(
    outputDir,
    `qwen-code-heap-${process.pid}-${formatSnapshotTimestamp(now)}.heapsnapshot`,
  );

  let writtenPath: string;
  try {
    writtenPath = writeSnapshot(filePath);
  } catch (error) {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // Best-effort cleanup for partial snapshots after a failed write.
      //
      // 日本語
      // 書き込みに失敗した不完全なスナップショットを、可能な範囲で片付ける。
    }
    throw error;
  }

  try {
    fs.chmodSync(writtenPath, 0o600);
  } catch {
    // Best-effort hardening; the report warns that snapshots are sensitive.
    //
    // 日本語
    // 可能な範囲でアクセスを制限する。レポートではスナップショットに機密情報が含まれ得ると警告する。
  }
  recordHeapSnapshotWrite(outputDir, now);
  try {
    cleanupOldHeapSnapshots(outputDir, maxSnapshots);
  } catch {
    // Snapshot was already written successfully; cleanup is best-effort.
    //
    // 日本語
    // スナップショットはすでに書き込めているので、後片付けは可能な範囲で行う。
  }
  return writtenPath;
}

function defaultWait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeSampleCount(sampleCount: number): number {
  if (!Number.isFinite(sampleCount) || sampleCount <= 0) {
    return 3;
  }

  return Math.max(1, Math.floor(sampleCount));
}

// 【補足】intervalMs 間隔で sampleCount 回メモリ使用量を記録する非同期関数。最後のサンプルの後は待たない。
// 各ループの前後で signal?.aborted を確認し、中断されたらそれまでのサンプルを返す。
export async function collectMemoryPressureSamples({
  sampleCount = 3,
  intervalMs = 1000,
  signal,
  now = () => new Date(),
  memoryUsage = process.memoryUsage,
  wait = defaultWait,
}: CollectMemoryPressureSamplesOptions = {}): Promise<MemoryPressureSample[]> {
  const count = normalizeSampleCount(sampleCount);
  const samples: MemoryPressureSample[] = [];

  for (let index = 1; index <= count; index++) {
    if (signal?.aborted) {
      break;
    }

    const memory = memoryUsage();
    samples.push({
      index,
      timestamp: now().toISOString(),
      rss: memory.rss,
      heapTotal: memory.heapTotal,
      heapUsed: memory.heapUsed,
      external: memory.external,
      arrayBuffers: memory.arrayBuffers,
    });

    if (index < count && !signal?.aborted) {
      await wait(intervalMs);
    }
  }

  return samples;
}

function formatBytes(value: unknown): string {
  // Report binary mebibytes (MiB) because Node/V8 memory APIs return byte
  // counts and binary units avoid ambiguity when comparing heap limits.
  //
  // 日本語
  // Node.js と V8 のメモリ API はバイト数を返すため、2 進単位の MiB で表示する。
  // これにより、ヒープの上限と比べる場合に単位が曖昧にならない。
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 'unavailable';
  }

  return `${(value / 1024 / 1024).toFixed(1)} MiB`;
}

function formatActiveCount(value: {
  count: number;
  unavailable: boolean;
}): string {
  return value.unavailable ? 'unavailable' : String(value.count);
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function formatPercent(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) {
    return 'unavailable';
  }

  return `${(value * 100).toFixed(1)}%`;
}

type MemoryInsightStatus = 'ok' | 'warn';

interface MemoryInsights {
  status: MemoryInsightStatus;
  heapPressure?: number;
  rssHeapGapBytes?: number;
  signals: string[];
  recommendations: string[];
}

// 【補足】診断データからヒューリスティックに「警告シグナル」と「推奨対応」を導く。判定基準:
// - V8 統計が取れない
// - ヒープ逼迫（heapUsed / heap_size_limit >= 85%）
// - ヒープ外メモリが大きい（RSS とヒープ合計の差が 256MiB 以上かつ RSS がヒープ合計の 2 倍以上、
//   または external + arrayBuffers が 256MiB 以上かつ RSS の 30% 以上）
// - アクティブハンドルが 1000 以上（タイマー・ソケット・ファイル監視の溜まりすぎ）
// いずれかに該当すれば status は 'warn'。
function buildMemoryInsights(diagnostics: MemoryDiagnostics): MemoryInsights {
  const heapPressure = getHeapPressure(diagnostics);
  const heapIsHigh = isHighHeapPressure(diagnostics);
  const rssHeapGapBytes = Math.max(
    0,
    diagnostics.memory.rss - diagnostics.memory.heapTotal,
  );
  const externalAndBuffers =
    diagnostics.memory.external + diagnostics.memory.arrayBuffers;
  const nonHeapGapIsHigh =
    rssHeapGapBytes >= 256 * 1024 * 1024 &&
    diagnostics.memory.rss >= diagnostics.memory.heapTotal * 2;
  const externalMemoryIsHigh =
    externalAndBuffers >= 256 * 1024 * 1024 &&
    externalAndBuffers >= diagnostics.memory.rss * 0.3;

  const signals: string[] = [];
  const recommendations: string[] = [];

  if (diagnostics.v8.unavailable) {
    signals.push(
      'V8 heap statistics are unavailable; heap pressure assessment may be incomplete.',
    );
    recommendations.push(
      'Re-run /doctor memory after restarting Qwen Code; if V8 diagnostics remain unavailable, include this report when filing an issue.',
    );
  }

  if (heapIsHigh) {
    signals.push(
      'V8 heap usage is high; the process is close to its configured heap limit.',
    );
    recommendations.push(
      'If the CLI is sluggish or near OOM, restart Qwen Code to recover memory, then capture a heap snapshot before the next restart to identify retained objects.',
    );
  }

  if (nonHeapGapIsHigh || externalMemoryIsHigh) {
    signals.push(
      'Non-heap memory is high; investigate large tool results, buffers, or native allocations.',
    );
    recommendations.push(
      'Compare RSS against heap usage over time; if RSS grows while heap stays flat, inspect external buffers, tool-result payloads, and native dependencies before increasing the V8 heap limit.',
    );
  }

  if (
    diagnostics.activeHandles.count >= 1000 &&
    !diagnostics.activeHandles.unavailable
  ) {
    signals.push(
      'Active handle count is high; long-lived timers, sockets, or file watchers may be accumulating.',
    );
    recommendations.push(
      'Check recently enabled MCP servers, watchers, or streaming sessions for resources that are not being closed.',
    );
  }

  return {
    status: signals.length > 0 ? 'warn' : 'ok',
    heapPressure,
    rssHeapGapBytes,
    signals,
    recommendations,
  };
}

// 【補足】ヒープ逼迫度（heapUsed / heap_size_limit、0〜1 の比率）を返す。上限が取れなければ undefined。
export function getHeapPressure(
  diagnostics: MemoryDiagnostics,
): number | undefined {
  const heapStatistics = diagnostics.v8.heapStatistics ?? {};
  const heapSizeLimit = asFiniteNumber(heapStatistics['heap_size_limit']);
  return heapSizeLimit !== undefined && heapSizeLimit > 0
    ? diagnostics.memory.heapUsed / heapSizeLimit
    : undefined;
}

export function isHighHeapPressure(diagnostics: MemoryDiagnostics): boolean {
  const heapPressure = getHeapPressure(diagnostics);
  return (
    heapPressure !== undefined && heapPressure >= HIGH_HEAP_PRESSURE_THRESHOLD
  );
}

// 【補足】サンプル列を表示用テキストにする。2 件以上あれば最初と最後の差分（増加量）も表示する。
// samples.at(-1) は配列の末尾要素を取る（負のインデックスは末尾から数える）。
export function formatMemoryPressureSamples(
  samples: MemoryPressureSample[],
): string {
  const first = samples[0];
  const last = samples.at(-1);
  const rssDelta =
    first && last && samples.length > 1 ? last.rss - first.rss : undefined;
  const heapUsedDelta =
    first && last && samples.length > 1
      ? last.heapUsed - first.heapUsed
      : undefined;
  const sampleLines = samples.map(
    (sample) =>
      `  #${sample.index} ${sample.timestamp}: RSS ${formatBytes(
        sample.rss,
      )}, heap used ${formatBytes(sample.heapUsed)}, external ${formatBytes(
        sample.external,
      )}, array buffers ${formatBytes(sample.arrayBuffers)}`,
  );

  return [
    'Memory pressure samples',
    `  Sample count: ${samples.length}`,
    `  RSS delta: ${formatBytes(rssDelta)}`,
    `  Heap used delta: ${formatBytes(heapUsedDelta)}`,
    ...sampleLines,
  ].join('\n');
}

// 【補足】`/doctor memory` で表示するレポート全文を組み立てる。プロセス情報・メモリ使用量・V8 ヒープ・
// ランタイム内部・評価（buildMemoryInsights の結果）の順に並べる。
export function formatMemoryDiagnostics(
  diagnostics: MemoryDiagnostics,
): string {
  const heapStatistics = diagnostics.v8.heapStatistics ?? {};
  const insights = buildMemoryInsights(diagnostics);
  const heapSpaceLines = diagnostics.v8.heapSpaces.map((space) => {
    const name = String(space['space_name'] ?? 'unknown_space');
    return `  - ${name}: ${formatBytes(space['space_used_size'])} / ${formatBytes(
      space['space_size'],
    )}`;
  });

  return [
    'Memory diagnostics',
    `Generated: ${diagnostics.generatedAt}`,
    '',
    'Process',
    `  PID: ${diagnostics.process.pid}`,
    `  Node.js: ${diagnostics.process.nodeVersion}`,
    `  Platform: ${diagnostics.process.platform} ${diagnostics.process.arch}`,
    `  Uptime: ${diagnostics.process.uptimeSeconds.toFixed(1)}s`,
    '',
    'Memory usage',
    `  RSS: ${formatBytes(diagnostics.memory.rss)}`,
    `  Heap used / total: ${formatBytes(
      diagnostics.memory.heapUsed,
    )} / ${formatBytes(diagnostics.memory.heapTotal)}`,
    `  External: ${formatBytes(diagnostics.memory.external)}`,
    `  Array buffers: ${formatBytes(diagnostics.memory.arrayBuffers)}`,
    '',
    'V8 heap',
    `  Heap size limit: ${formatBytes(heapStatistics['heap_size_limit'])}`,
    `  Total available: ${formatBytes(heapStatistics['total_available_size'])}`,
    `  Total heap size executable: ${formatBytes(
      heapStatistics['total_heap_size_executable'],
    )}`,
    `  Used heap size: ${formatBytes(heapStatistics['used_heap_size'])}`,
    '  Heap spaces:',
    ...(heapSpaceLines.length > 0 ? heapSpaceLines : ['  - unavailable']),
    '',
    'Runtime internals',
    `  Active handles: ${formatActiveCount(diagnostics.activeHandles)}`,
    `  Active requests: ${formatActiveCount(diagnostics.activeRequests)}`,
    '',
    'Assessment',
    `  Status: ${insights.status}`,
    `  Heap pressure: ${formatPercent(insights.heapPressure)}`,
    `  RSS / heap-total gap: ${formatBytes(insights.rssHeapGapBytes)}`,
    '  Signals:',
    ...(insights.signals.length > 0
      ? insights.signals.map((signal) => `  - ${signal}`)
      : ['  - No immediate memory pressure signals detected.']),
    '  Recommendations:',
    ...(insights.recommendations.length > 0
      ? insights.recommendations.map(
          (recommendation) => `  - ${recommendation}`,
        )
      : [
          '  - Re-run /doctor memory when memory grows, before restarting, to compare snapshots.',
        ]),
  ].join('\n');
}
