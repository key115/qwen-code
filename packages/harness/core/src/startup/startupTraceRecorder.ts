/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 環境変数 ENV_STARTUP_TRACE（ブランド依存の名前。例: QWEN_STARTUP_TRACE【推測】）が
// '1' のときだけ、起動中の performance タイムライン（mark / measure）とメモリ使用量を記録し、
// プロセスログと同じディレクトリに startup-trace.json として書き出す。ローカルで起動の遅さを分析するための
// 開発者向け機能。指定のマイルストーン到達時（非同期）と、プロセス終了時（同期）に書き出す。
// 主な利用箇所: packages/harness/cli/src/startup/rootCommandHandler.ts など（installStartupTraceRecorder()）。

import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  performance,
  PerformanceObserver,
  type PerformanceEntry,
} from 'node:perf_hooks';
import { ENV_STARTUP_TRACE } from '../config/brand.js';
import { runLogger } from '../utils/runLogger.js';
import {
  onStartupMilestone,
  type StartupMilestone,
} from '../utils/startupTrace.js';

export const STARTUP_TRACE_FILE_NAME = 'startup-trace.json';
const STARTUP_TRACE_VERSION = 1;

// 【補足】起動モード: tui=対話 UI、headless=非対話（-p など）、daemon=常駐サーバー、acp=Agent Client Protocol 経由。
export type StartupTraceMode = 'tui' | 'headless' | 'daemon' | 'acp';

export interface StartupTraceRecorderOptions {
  readonly mode: StartupTraceMode;
  /** Milestones whose first arrival writes the trace; exit always writes. （初めて到達したときにトレースを書き出すマイルストーン。終了時は常に書き出す） */
  readonly flushOn: readonly StartupMilestone[];
  /** Defaults to the directory of the run-scoped process log. （既定は実行単位のプロセスログのディレクトリ） */
  readonly outputDir?: string;
}

interface StartupTraceEntry {
  readonly type: string;
  readonly name: string;
  readonly startTime: number;
  readonly duration?: number;
  readonly detail?: unknown;
}

export interface StartupTraceFile {
  readonly version: number;
  readonly pid: number;
  readonly mode: StartupTraceMode;
  readonly timeOrigin: number;
  readonly flushReason: StartupMilestone | 'exit';
  readonly entries: readonly StartupTraceEntry[];
  readonly memory: Readonly<Record<string, NodeJS.MemoryUsage>>;
}

/**
 * Collects the process `performance` timeline for local startup analysis.
 * StartupProfiler clears its marks after flushing, so entries are captured by
 * an observer as they are created rather than read back at the end.
 *
 * 日本語
 * ローカルでの起動分析のために、プロセスの `performance` タイムラインを集める。StartupProfiler は
 * 書き出し後に自分の mark を消去するので、最後にまとめて読み返すのではなく、作成されたそばから
 * オブザーバー（PerformanceObserver）で取り込む。
 */
export class StartupTraceRecorder {
  private readonly entries: StartupTraceEntry[] = [];
  private readonly memory: Record<string, NodeJS.MemoryUsage> = {};
  private readonly observer: PerformanceObserver;
  private readonly unsubscribe: () => void;
  private disposed = false;

  constructor(private readonly options: StartupTraceRecorderOptions) {
    // Entries before observe() come from the buffer; later ones only via the
    // observer (or takeRecords), so the two sources never overlap.
    // observe() より前のエントリはバッファから、それ以降のものはオブザーバー（または takeRecords）からのみ
    // 取り込むので、2 つの取得元が重複することはない。
    // 【補足】onStartupMilestone の購読: マイルストーンごとにメモリ使用量を記録し、flushOn に含まれる
    // マイルストーンならトレースを非同期に書き出す。
    for (const entry of performance.getEntries()) this.push(entry);
    this.observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) this.push(entry);
    });
    this.observer.observe({ entryTypes: ['mark', 'measure'] });
    this.unsubscribe = onStartupMilestone((name, key) => {
      this.memory[key] = process.memoryUsage();
      if (this.options.flushOn.includes(name)) void this.write(name);
    });
  }

  /** Synchronous so it can run from the exit cleanup; overwrites earlier writes. （終了時のクリーンアップから実行できるよう同期処理にしている。以前の書き出しは上書きする） */
  // 【補足】process の 'exit' イベントでは非同期処理（await）が完了しないため、同期 API（writeFileSync）を使う。
  writeSync(): void {
    if (this.disposed) return;
    const target = this.targetPath();
    if (!target) return;
    try {
      this.drainObserver();
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify(this.snapshot('exit')));
    } catch (error) {
      runLogger.warn('[startup-trace] write failed', error);
    }
  }

  // 【補足】オブザーバーとマイルストーン購読を解除する。以降は書き出さない。
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.observer.disconnect();
    this.unsubscribe();
  }

  snapshot(flushReason: StartupTraceFile['flushReason']): StartupTraceFile {
    return {
      version: STARTUP_TRACE_VERSION,
      pid: process.pid,
      mode: this.options.mode,
      timeOrigin: performance.timeOrigin,
      flushReason,
      entries: [...this.entries].sort((a, b) => a.startTime - b.startTime),
      memory: { ...this.memory },
    };
  }

  private async write(reason: StartupMilestone): Promise<void> {
    const target = this.targetPath();
    if (!target || this.disposed) return;
    try {
      this.drainObserver();
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, JSON.stringify(this.snapshot(reason)));
    } catch (error) {
      runLogger.warn('[startup-trace] write failed', error);
    }
  }

  /** Observer callbacks are batched; pull pending entries before writing. （オブザーバーのコールバックはまとめて呼ばれるので、書き出し前に保留中のエントリを取り込む） */
  private drainObserver(): void {
    for (const entry of this.observer.takeRecords()) this.push(entry);
  }

  // 【補足】mark / measure だけを JSON 化しやすい形に変換して蓄積する。duration は measure のときだけ、
  // detail は値があるときだけ付ける。
  private push(entry: PerformanceEntry): void {
    if (entry.entryType !== 'mark' && entry.entryType !== 'measure') return;
    const detail = (entry as PerformanceEntry & { detail?: unknown }).detail;
    this.entries.push({
      type: entry.entryType,
      name: entry.name,
      startTime: entry.startTime,
      ...(entry.entryType === 'measure' ? { duration: entry.duration } : {}),
      ...(detail !== undefined && detail !== null ? { detail } : {}),
    });
  }

  // 【補足】出力先: outputDir 指定があればそこ、なければデバッグログと同じディレクトリ。どちらもなければ書き出さない。
  private targetPath(): string | undefined {
    const logPath = runLogger.getDebugLogPath();
    const dir = this.options.outputDir ?? (logPath && path.dirname(logPath));
    return dir ? path.join(dir, STARTUP_TRACE_FILE_NAME) : undefined;
  }
}

/** Returns a recorder only when ENV_STARTUP_TRACE is `1`; otherwise costs nothing. （ENV_STARTUP_TRACE が `1` のときだけレコーダーを返す。それ以外では何のコストもかからない） */
// 【補足】レコーダーの生成に失敗しても起動を止めず、警告ログを出して undefined を返す。
export function installStartupTraceRecorder(
  options: StartupTraceRecorderOptions,
  env: NodeJS.ProcessEnv = process.env,
): StartupTraceRecorder | undefined {
  if (env[ENV_STARTUP_TRACE] !== '1') return undefined;
  try {
    return new StartupTraceRecorder(options);
  } catch (error) {
    runLogger.warn('[startup-trace] recorder unavailable', error);
    return undefined;
  }
}
