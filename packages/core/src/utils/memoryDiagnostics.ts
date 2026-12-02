/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実行中の Node.js プロセスのメモリ状態を多角的に収集し、
// メモリリークの兆候（ヒープ圧迫、デタッチされたコンテキスト、ハンドル／FD の増加、ネイティブメモリ肥大等）を
// 簡易分析する診断ユーティリティ。
// 主な呼び出し元: packages/core/src/services/memoryDiagnosticsDumper.ts（診断のダンプ出力）、
// packages/cli/src/ui/commands/doctorCommand.ts（/doctor コマンド）。
// 各計測（probe）は options で差し替え可能で、テストではモック値を注入する（依存性注入）。

import { readdir, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import process from 'node:process';
import { promisify } from 'node:util';
import v8 from 'node:v8';
import { createDebugLogger } from './debugLogger.js';
import { formatMemoryUsage } from './formatters.js';

// 【補足】RSS がヒープ使用量の 10 倍超かつ 256MiB 以上なら「RSS とヒープの乖離」リスクとする。
const RSS_HEAP_GAP_RATIO = 10;
const RSS_HEAP_GAP_MIN_BYTES = 256 * 1024 * 1024;
// Native pressure can look extreme during early startup when heap is tiny.
// Require an absolute floor before the ratio check so cold processes don't
// flag spurious risks.
// ヒープがまだ小さい起動直後は、ネイティブメモリの圧迫が極端に見えることがある。
// 比率チェックの前に絶対値の下限を要求し、起動直後のプロセスで誤ったリスクを出さないようにする。
const NATIVE_MEMORY_PRESSURE_MIN_BYTES = 64 * 1024 * 1024;
const ACTIVE_HANDLES_THRESHOLD = 256;
const ACTIVE_REQUESTS_THRESHOLD = 100;
const OPEN_FD_THRESHOLD = 500;
// 【補足】上の 3 つは、それぞれ超えたらリスクとして報告するしきい値（アクティブハンドル数・リクエスト数・
// オープン中のファイルディスクリプタ数）。
const debugLogger = createDebugLogger('MEMORY_DIAGNOSTICS');
// 【補足】コールバック形式の execFile を Promise 化して async/await で使えるようにする。
const execFileAsync = promisify(execFile);

// 【補足】診断結果全体。取得できなかった項目（Linux 以外での /proc 等）は null になる。
export interface MemoryDiagnostics {
  timestamp: string;
  sessionId?: string;
  qwenVersion?: string;
  uptimeSeconds: number;
  memoryUsage: NodeJS.MemoryUsage;
  v8HeapStats: V8HeapStats;
  v8HeapSpaces: V8HeapSpaceStats[] | null;
  resourceUsage: MemoryResourceUsage;
  processTree: ProcessTreeMemoryUsage | null;
  activeHandles: number;
  activeRequests: number;
  openFileDescriptors: number | null;
  smapsRollup: string | null;
  platform: NodeJS.Platform;
  nodeVersion: string;
  analysis: MemoryDiagnosticsAnalysis;
}

// 【補足】V8 ヒープ統計（v8.getHeapStatistics() の snake_case を camelCase に詰め替えたもの）。
// detachedContexts はページ／vm コンテキストが破棄後も参照されている数で、リークの代表的な兆候。
export interface V8HeapStats {
  heapSizeLimit: number;
  totalHeapSize: number;
  usedHeapSize: number;
  mallocedMemory: number;
  peakMallocedMemory: number;
  detachedContexts: number;
  nativeContexts: number;
}

export interface V8HeapSpaceStats {
  name: string;
  size: number;
  used: number;
  available: number;
}

export interface MemoryResourceUsage {
  /** Normalized bytes. Node/resourceUsage reports maxRSS in KiB. （バイトに正規化した値。Node の resourceUsage は maxRSS を KiB で報告する） */
  maxRSS: number;
  maxRSSRaw: number;
  maxRSSUnit: 'KiB';
  userCPUTime: number;
  systemCPUTime: number;
}

// 【補足】自プロセスとその子孫プロセス（シェル実行・MCP サーバー等）の RSS 合計。
export interface ProcessTreeMemoryUsage {
  rootPid: number;
  processCount: number;
  rootRSS: number;
  treeRSS: number;
}

export interface MemoryDiagnosticsAnalysis {
  risks: MemoryRisk[];
  recommendation: string;
}

export interface MemoryRisk {
  type:
    | 'heap-pressure'
    | 'detached-contexts'
    | 'active-handles'
    | 'active-requests'
    | 'fd-leak'
    | 'native-memory-pressure'
    | 'rss-heap-gap';
  message: string;
}

// 【補足】各計測関数の差し替え口。省略時は実際の process / v8 / /proc / ps を使う。
export interface MemoryDiagnosticsOptions {
  now?: () => Date;
  sessionId?: string;
  qwenVersion?: string;
  memoryUsage?: () => NodeJS.MemoryUsage;
  heapStatistics?: () => v8.HeapInfo;
  heapSpaceStatistics?: () => v8.HeapSpaceInfo[];
  resourceUsage?: () => NodeJS.ResourceUsage;
  uptimeSeconds?: () => number;
  activeHandles?: () => number;
  activeRequests?: () => number;
  openFileDescriptors?: () => Promise<number>;
  smapsRollup?: () => Promise<string>;
  processTree?: () => Promise<ProcessTreeMemoryUsage>;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
}

// `_getActiveHandles` / `_getActiveRequests` are undocumented Node internals.
// They've been stable for years but are not part of the public API and could
// change in a future Node release. Both call sites guard with try/catch and
// fall back to 0, so a removal degrades gracefully.
// `_getActiveHandles` / `_getActiveRequests` は文書化されていない Node の内部 API。
// 何年も安定しているが公開 API ではなく、将来の Node リリースで変わる可能性がある。
// 両方の呼び出し箇所は try/catch で守って 0 にフォールバックするので、削除されても穏やかに劣化する。
interface ProcessInternals {
  _getActiveHandles?: () => unknown;
  _getActiveRequests?: () => unknown;
}

// 【補足】メモリ診断を収集して分析結果付きで返すエントリポイント。
// 手順:
//   1. 同期で取れる値（memoryUsage、ヒープ統計、resourceUsage、uptime）を取得
//   2. 失敗しうる計測（FD 数、smaps_rollup、ヒープ空間統計、プロセスツリー）を Promise.all で並行実行。
//      各計測は optionalProbe で包まれ、失敗しても例外にせず null になる
//   3. 結果を組み立て、analyzeMemoryDiagnostics でリスクを判定して付与
export async function collectMemoryDiagnostics(
  options: MemoryDiagnosticsOptions = {},
): Promise<MemoryDiagnostics> {
  const now = options.now ?? (() => new Date());
  const platform = options.platform ?? process.platform;
  const memoryUsage = options.memoryUsage?.() ?? process.memoryUsage();
  const heapStatistics = options.heapStatistics?.() ?? v8.getHeapStatistics();
  const resourceUsage = options.resourceUsage?.() ?? process.resourceUsage();
  const uptimeSeconds = options.uptimeSeconds?.() ?? process.uptime();
  const [openFileDescriptors, smapsRollup, heapSpaceStatistics, processTree] =
    await Promise.all([
      optionalProbe(
        'openFileDescriptors',
        options.openFileDescriptors ?? countOpenFileDescriptors,
      ),
      optionalProbe('smapsRollup', options.smapsRollup ?? readProcSmapsRollup),
      optionalSyncProbe(
        'heapSpaceStatistics',
        options.heapSpaceStatistics ?? (() => v8.getHeapSpaceStatistics()),
      ),
      optionalProbe(
        'processTree',
        options.processTree ?? (() => collectProcessTreeMemoryUsage(platform)),
      ),
    ]);
  const v8HeapSpaces = mapHeapSpaces(heapSpaceStatistics);

  const maxRSSRaw = resourceUsage.maxRSS;
  const maxRSSBytes = normalizeMaxRSSBytes(maxRSSRaw);

  // 【補足】末尾の `satisfies` は「型に適合することを検査するが、推論された型はそのまま保つ」演算子。
  // `Omit<T, 'analysis'>` は T から analysis プロパティを除いた型（Java には無いユーティリティ型）。
  const diagnostics = {
    timestamp: now().toISOString(),
    sessionId: options.sessionId,
    qwenVersion: options.qwenVersion,
    uptimeSeconds,
    memoryUsage,
    v8HeapStats: mapHeapStats(heapStatistics),
    v8HeapSpaces,
    resourceUsage: {
      maxRSS: maxRSSBytes,
      maxRSSRaw,
      maxRSSUnit: 'KiB' as const,
      userCPUTime: resourceUsage.userCPUTime,
      systemCPUTime: resourceUsage.systemCPUTime,
    },
    processTree,
    activeHandles: getProcessInternalCount(
      'activeHandles',
      '_getActiveHandles',
      options.activeHandles,
    ),
    activeRequests: getProcessInternalCount(
      'activeRequests',
      '_getActiveRequests',
      options.activeRequests,
    ),
    openFileDescriptors,
    smapsRollup,
    platform,
    nodeVersion: options.nodeVersion ?? process.version,
  } satisfies Omit<MemoryDiagnostics, 'analysis'>;

  return {
    ...diagnostics,
    analysis: analyzeMemoryDiagnostics(diagnostics),
  };
}

function normalizeMaxRSSBytes(maxRSSKiB: number): number {
  return maxRSSKiB * 1024;
}

function mapHeapStats(heapInfo: v8.HeapInfo): V8HeapStats {
  return {
    heapSizeLimit: heapInfo.heap_size_limit,
    totalHeapSize: heapInfo.total_heap_size,
    usedHeapSize: heapInfo.used_heap_size,
    mallocedMemory: heapInfo.malloced_memory,
    peakMallocedMemory: heapInfo.peak_malloced_memory,
    detachedContexts: heapInfo.number_of_detached_contexts,
    nativeContexts: heapInfo.number_of_native_contexts,
  };
}

function mapHeapSpaces(
  heapSpaces: v8.HeapSpaceInfo[] | null,
): V8HeapSpaceStats[] | null {
  if (!heapSpaces) {
    return null;
  }
  return heapSpaces.map((space) => ({
    name: space.space_name,
    size: space.space_size,
    used: space.space_used_size,
    available: space.space_available_size,
  }));
}

// 【補足】Node 内部 API でアクティブなハンドル／リクエストの数を数える。差し替え用 probe があればそれを使う。
// 利用不能・想定外の戻り値・例外のいずれでも 0 を返し、診断全体は失敗させない。
function getProcessInternalCount(
  name: 'activeHandles' | 'activeRequests',
  internalMethod: '_getActiveHandles' | '_getActiveRequests',
  probe?: () => number,
): number {
  try {
    if (probe) {
      return probe();
    }
    const internals = process as unknown as ProcessInternals;
    const internalProbe = internals[internalMethod];
    if (typeof internalProbe !== 'function') {
      logProbeFailure(name, new Error(`${internalMethod} is unavailable`));
      return 0;
    }

    const result = internalProbe();
    if (!Array.isArray(result)) {
      logProbeFailure(
        name,
        new Error(`${internalMethod} returned a non-array result`),
      );
      return 0;
    }

    return result.length;
  } catch (error) {
    logProbeFailure(name, error);
    return 0;
  }
}

// 【補足】Linux 専用: /proc/self/fd のエントリ数＝オープン中の FD 数。他 OS では readdir が失敗し null 扱い。
async function countOpenFileDescriptors(): Promise<number> {
  return (await readdir('/proc/self/fd')).length;
}

// 【補足】Linux 専用: プロセス全体のメモリマッピング集計（Rss/Pss/Anonymous 等）をテキストのまま取得する。
async function readProcSmapsRollup(): Promise<string> {
  return readFile('/proc/self/smaps_rollup', 'utf8');
}

// 【補足】`ps -axo pid=,ppid=,rss=` で全プロセスの PID・親 PID・RSS を取得し、自プロセスを根として
// 幅優先探索（BFS）で子孫をたどって RSS を合計する。win32 では ps を呼ばず明示的に例外を投げる（→ null）。
// seen 集合は PID 再利用などで循環しても無限ループしないための保険。
async function collectProcessTreeMemoryUsage(
  platform: NodeJS.Platform,
): Promise<ProcessTreeMemoryUsage> {
  if (platform === 'win32') {
    throw new Error('process tree RSS probe is unavailable on win32');
  }

  const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,rss='], {
    maxBuffer: 1024 * 1024,
    timeout: 5000,
  });
  const rows = parsePsRows(stdout);
  const rootPid = process.pid;
  const rowsByPid = new Map(rows.map((row) => [row.pid, row]));
  const childrenByParent = new Map<number, PsRow[]>();
  for (const row of rows) {
    const children = childrenByParent.get(row.ppid);
    if (children) {
      children.push(row);
    } else {
      childrenByParent.set(row.ppid, [row]);
    }
  }

  const queue = [rootPid];
  const seen = new Set<number>();
  let rootRSS = 0;
  let treeRSS = 0;
  let processCount = 0;
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) {
      continue;
    }
    seen.add(pid);
    const row = rowsByPid.get(pid);
    if (row) {
      const rssBytes = row.rssKiB * 1024;
      if (pid === rootPid) {
        rootRSS = rssBytes;
      }
      treeRSS += rssBytes;
      processCount += 1;
    }
    for (const child of childrenByParent.get(pid) ?? []) {
      queue.push(child.pid);
    }
  }

  return {
    rootPid,
    processCount,
    rootRSS,
    treeRSS,
  };
}

interface PsRow {
  pid: number;
  ppid: number;
  rssKiB: number;
}

// 【補足】ps の出力を行ごとに数値 3 つへ分解する。数値でない行（ヘッダー等）は除外する。
function parsePsRows(output: string): PsRow[] {
  return output
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const [pid, ppid, rssKiB] = line.trim().split(/\s+/).map(Number);
      return { pid, ppid, rssKiB };
    })
    .filter(
      (row) =>
        Number.isFinite(row.pid) &&
        Number.isFinite(row.ppid) &&
        Number.isFinite(row.rssKiB),
    );
}

// 【補足】ジェネリクス `<T>` で任意の戻り値型の計測を包み、失敗時は null を返す（デバッグログのみ）。
async function optionalProbe<T>(
  name: string,
  probe: () => Promise<T>,
): Promise<T | null> {
  try {
    return await probe();
  } catch (error) {
    logProbeFailure(name, error);
    return null;
  }
}

// 【補足】同期計測版。Promise.all に並べられるよう async にしている。
async function optionalSyncProbe<T>(
  name: string,
  probe: () => T,
): Promise<T | null> {
  try {
    return probe();
  } catch (error) {
    logProbeFailure(name, error);
    return null;
  }
}

function logProbeFailure(name: string, error: unknown): void {
  debugLogger.debug(`memory diagnostics probe failed: ${name}`, error);
}

// 【補足】収集した値からリスクを判定する。判定項目:
//   heap-pressure: ヒープ使用量が V8 上限の 75% 以上
//   detached-contexts: デタッチされた V8 コンテキストが 1 つ以上
//   active-handles / active-requests / fd-leak: 各しきい値超え
//   native-memory-pressure: malloc メモリが 64MiB 以上かつヒープ使用量の 2 倍超
//   rss-heap-gap: RSS が 256MiB 以上かつヒープ使用量の 10 倍超
// リスク一覧と、件数に応じた一言の推奨メッセージを返す。
function analyzeMemoryDiagnostics(
  diagnostics: Omit<MemoryDiagnostics, 'analysis'>,
): MemoryDiagnosticsAnalysis {
  const risks: MemoryRisk[] = [];
  const heapRatio =
    diagnostics.v8HeapStats.heapSizeLimit > 0
      ? diagnostics.v8HeapStats.usedHeapSize /
        diagnostics.v8HeapStats.heapSizeLimit
      : 0;

  if (heapRatio >= 0.75) {
    risks.push({
      type: 'heap-pressure',
      message: `Heap usage is ${(heapRatio * 100).toFixed(1)}% of the V8 limit.`,
    });
  }

  if (diagnostics.v8HeapStats.detachedContexts > 0) {
    risks.push({
      type: 'detached-contexts',
      message: `${diagnostics.v8HeapStats.detachedContexts} detached V8 context(s) detected.`,
    });
  }

  if (diagnostics.activeHandles > ACTIVE_HANDLES_THRESHOLD) {
    risks.push({
      type: 'active-handles',
      message: `${diagnostics.activeHandles} active handle(s) detected.`,
    });
  }

  if (diagnostics.activeRequests > ACTIVE_REQUESTS_THRESHOLD) {
    risks.push({
      type: 'active-requests',
      message: `${diagnostics.activeRequests} active request(s) detected.`,
    });
  }

  if (
    diagnostics.openFileDescriptors !== null &&
    diagnostics.openFileDescriptors > OPEN_FD_THRESHOLD
  ) {
    risks.push({
      type: 'fd-leak',
      message: `${diagnostics.openFileDescriptors} open file descriptor(s) detected.`,
    });
  }

  // Use mallocedMemory instead of rss - heapUsed. RSS includes normal process
  // overhead such as code segments, shared libraries, stacks, and mapped files,
  // which creates false positives on healthy Node.js processes. Also gate on
  // an absolute floor so tiny startup heaps don't trip the 2× ratio.
  // rss - heapUsed ではなく mallocedMemory を使う。RSS にはコードセグメント、共有ライブラリ、スタック、
  // マップされたファイルなど通常のプロセスのオーバーヘッドが含まれ、健全な Node.js プロセスでも
  // 誤検知が起きるため。また起動直後の小さなヒープで 2 倍の比率に引っかからないよう、絶対値の下限も設ける。
  const nativeMemory = diagnostics.v8HeapStats.mallocedMemory;
  if (
    nativeMemory >= NATIVE_MEMORY_PRESSURE_MIN_BYTES &&
    nativeMemory > diagnostics.memoryUsage.heapUsed * 2
  ) {
    risks.push({
      type: 'native-memory-pressure',
      message: `V8 native malloced memory (${formatMemoryUsage(nativeMemory)}) is more than 2× heap used (${formatMemoryUsage(diagnostics.memoryUsage.heapUsed)}).`,
    });
  }

  if (
    diagnostics.memoryUsage.heapUsed > 0 &&
    diagnostics.memoryUsage.rss >= RSS_HEAP_GAP_MIN_BYTES &&
    diagnostics.memoryUsage.rss >
      diagnostics.memoryUsage.heapUsed * RSS_HEAP_GAP_RATIO
  ) {
    risks.push({
      type: 'rss-heap-gap',
      message: `RSS (${formatMemoryUsage(diagnostics.memoryUsage.rss)}) is more than ${RSS_HEAP_GAP_RATIO}× heap used (${formatMemoryUsage(diagnostics.memoryUsage.heapUsed)}). Check native addons, libuv buffers, mapped files, or retained tool output.`,
    });
  }

  return {
    risks,
    recommendation:
      risks.length > 0
        ? `${risks.length} potential leak indicator(s) found.`
        : 'No obvious leak indicators detected.',
  };
}
