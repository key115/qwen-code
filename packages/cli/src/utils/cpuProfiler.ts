/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CPU profiling utility that generates .cpuprofile files for Chrome DevTools.
 *
 * Three trigger modes:
 * 1. Environment variable: QWEN_CODE_CPU_PROFILE=1 — records from process start to exit
 * 2. Signal toggle: SIGUSR1 — first signal starts, second stops and writes
 * 3. Command: /doctor cpu-profile [--duration N] — records for N seconds
 *
 * Output: ~/.qwen/cpu-profiles/qwen-code-cpu-<pid>-<timestamp>.cpuprofile
 * Zero overhead when disabled (single env var check at init).
 *
 * 日本語
 * Chrome DevTools 用の .cpuprofile ファイルを生成する CPU プロファイラー。
 * 起動方法は 3 つ。
 * 1. 環境変数を QWEN_CODE_CPU_PROFILE=1 にすると、プロセスの起動から終了まで記録する。
 * 2. SIGUSR1 の 1 回目で記録を開始し、2 回目で停止してファイルに書き込む。
 * 3. /doctor cpu-profile [--duration N] で N 秒間記録する。
 * 出力先は ~/.qwen/cpu-profiles/qwen-code-cpu-<pid>-<timestamp>.cpuprofile。
 * 無効時は初期化で環境変数を 1 回確認するだけ。
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { registerCleanup } from './cleanup.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
//
// 日本語
// 型定義

type ProfilerState = 'idle' | 'recording' | 'stopping';

export type CpuProfileStartResult = { ok: true } | { ok: false; error: string };

export type CpuProfileStopResult =
  | { ok: true; filePath: string }
  | { ok: false; error: string };

// Custom interface rather than importing from node:inspector/promises because
// the official Session.post() generic overload returns Promise<void>, making
// dynamic method dispatch (Profiler.start/stop) cumbersome without per-call casts.
//
// 日本語
// 公式の Session.post() のジェネリックオーバーロードは Promise<void> を返すため、
// node:inspector/promises からインポートすると、Profiler.start/stop のように
// メソッドを動的に選ぶたびに型アサーションが必要になる。ここでは専用のインターフェースを使う。
interface InspectorSession {
  connect(): void;
  disconnect(): void;
  post(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
//
// 日本語
// 定数

const MAX_PROFILES = 5;
const RATE_LIMIT_MS = 30_000;
const MIN_FREE_BYTES_AFTER_WRITE = 256 * 1024 * 1024;
const DEFAULT_SAMPLING_INTERVAL_US = 1000; // 1ms
const ESTIMATED_PROFILE_BYTES = 10 * 1024 * 1024; // 10 MiB conservative estimate（余裕を見積もって 10 MiB）

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------
//
// 日本語
// モジュールの状態

let state: ProfilerState = 'idle';
let session: InspectorSession | null = null;
let initialized = false;
let signalHandlerRegistered = false;
const lastWriteByDir = new Map<string, number>();

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
//
// 日本語
// 公開 API

/**
 * Initialize CPU profiler. Call once at process start.
 * Registers the SIGUSR1 handler (for ad-hoc profiling) on non-Windows platforms.
 * When QWEN_CODE_CPU_PROFILE=1, also starts recording immediately.
 *
 * 日本語
 * CPU プロファイラーを初期化する。プロセス起動時に 1 回呼び出す。
 * Windows 以外では、必要に応じて計測できるよう SIGUSR1 ハンドラーを登録する。
 * QWEN_CODE_CPU_PROFILE=1 の場合は、すぐに記録も開始する。
 */
export function initCpuProfiler(): void {
  if (initialized) return;
  initialized = true;

  // Always register signal handler for ad-hoc profiling (non-Windows)
  //
  // 日本語
  // Windows 以外では、必要なときに計測できるようシグナルハンドラーを常に登録する。
  registerSignalHandler();

  // Always register cleanup to flush any in-progress profile on exit
  //
  // 日本語
  // 終了時に記録中のプロファイルを書き出せるよう、後片付け処理を常に登録する。
  registerCleanup(async () => {
    if (state === 'recording') {
      const result = await stopCpuProfile();
      if (result.ok) {
        process.stderr.write(
          `[cpu-profiler] Profile written: ${result.filePath}\n`,
        );
      }
    }
  });

  const enabled = process.env['QWEN_CODE_CPU_PROFILE'] === '1';
  if (!enabled) return;

  // Start recording immediately in env-var mode
  //
  // 日本語
  // 環境変数で有効にした場合はすぐに記録を始める。
  void startCpuProfile().then((result) => {
    if (!result.ok) {
      process.stderr.write(`[cpu-profiler] Failed to start: ${result.error}\n`);
    }
  });
}

/**
 * Start CPU profiling.
 *
 * 日本語
 * CPU のプロファイリングを開始する。
 * @param opts.samplingInterval - Sampling interval in microseconds (default 1000 = 1ms)
 *
 * サンプリング間隔をマイクロ秒で指定する。既定値は 1000（1 ms）。
 */
export async function startCpuProfile(opts?: {
  samplingInterval?: number;
}): Promise<CpuProfileStartResult> {
  if (state !== 'idle') {
    return {
      ok: false,
      error:
        state === 'recording'
          ? 'CPU profiling is already in progress.'
          : 'CPU profiler is currently stopping. Please wait a moment and try again.',
    };
  }

  // Set state eagerly before the first await to prevent concurrent callers
  // (e.g., rapid SIGUSR1 signals) from both passing the idle guard.
  //
  // 日本語
  // 最初の await より前に状態を更新する。これにより、
  // SIGUSR1 が短時間に続けて届くなど並行呼び出しがあっても、両方がアイドル状態のチェックを通らない。
  state = 'recording';

  try {
    const inspectorSession = await getOrCreateSession();
    await inspectorSession.post('Profiler.enable');
    await inspectorSession.post('Profiler.setSamplingInterval', {
      interval: opts?.samplingInterval ?? DEFAULT_SAMPLING_INTERVAL_US,
    });
    await inspectorSession.post('Profiler.start');
    return { ok: true };
  } catch (error) {
    state = 'idle';
    disconnectSession();
    return { ok: false, error: formatError(error) };
  }
}

/**
 * Stop CPU profiling and write the .cpuprofile file.
 *
 * 日本語
 * CPU プロファイリングを停止し、.cpuprofile ファイルに書き込む。
 * @returns File path on success.
 *
 * 成功時はファイルのパス。
 */
export async function stopCpuProfile(options?: {
  outputDir?: string;
  now?: Date;
  rateLimitMs?: number;
  maxProfiles?: number;
}): Promise<CpuProfileStopResult> {
  if (state !== 'recording') {
    return {
      ok: false,
      error:
        state === 'idle'
          ? 'CPU profiler is not recording.'
          : 'CPU profiler is already stopping.',
    };
  }

  const outputDir = options?.outputDir ?? defaultOutputDir();
  const now = options?.now ?? new Date();
  const rateLimitMs = options?.rateLimitMs ?? RATE_LIMIT_MS;
  const maxProfiles = options?.maxProfiles ?? MAX_PROFILES;

  // Check rate limit BEFORE writing to avoid excessive output.
  // If rate-limited, tear down the V8 profiler (data is discarded) and reset
  // state to 'idle' so the user can start a fresh recording later.
  //
  // 日本語
  // 過剰な出力を防ぐため、書き込む前に頻度制限を確認する。
  // 制限に達していれば、データを破棄して V8 プロファイラーを終了し、状態を
  // 'idle' に戻して、後から新たに記録できるようにする。
  try {
    enforceRateLimit(outputDir, now, rateLimitMs);
  } catch (error) {
    state = 'idle';
    if (session) {
      session.post('Profiler.stop').catch(() => {});
      session.post('Profiler.disable').catch(() => {});
    }
    disconnectSession();
    return { ok: false, error: formatError(error) };
  }

  state = 'stopping';

  try {
    if (!session) {
      throw new Error(
        'Inspector session lost unexpectedly during Profiler.stop; the profile data could not be retrieved.',
      );
    }

    const result = (await session.post('Profiler.stop')) as {
      profile: unknown;
    };
    if (!result.profile) {
      throw new Error(
        'V8 Profiler.stop returned an empty profile; recording may have been interrupted.',
      );
    }
    await session.post('Profiler.disable');

    fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(outputDir, 0o700);
    } catch {
      // Best-effort hardening on filesystems without POSIX chmod.
      //
      // 日本語
      // POSIX の chmod を使えないファイルシステムでは、可能な範囲でアクセスを制限する。
    }

    checkDiskSpace(outputDir);

    const filePath = path.join(
      outputDir,
      `qwen-code-cpu-${process.pid}-${formatTimestamp(now)}.cpuprofile`,
    );

    try {
      fs.writeFileSync(filePath, JSON.stringify(result.profile), {
        mode: 0o600,
      });
    } catch (writeError) {
      try {
        fs.rmSync(filePath, { force: true });
      } catch {
        // Best-effort cleanup of partial file.
        //
        // 日本語
        // 途中まで書いたファイルを可能な範囲で削除する。
      }
      throw writeError;
    }

    recordWrite(outputDir, now);
    cleanupOldProfiles(outputDir, maxProfiles);

    state = 'idle';
    return { ok: true, filePath };
  } catch (error) {
    state = 'idle';
    disconnectSession();
    return { ok: false, error: formatError(error) };
  }
}

/**
 * Whether the profiler is currently recording.
 *
 * 日本語
 * プロファイラーが現在記録中かどうか。
 */
export function isCpuProfileRecording(): boolean {
  return state === 'recording';
}

/**
 * Register SIGUSR1 signal handler for toggle mode.
 * Safe to call multiple times; only registers once.
 * No-op on Windows (SIGUSR1 does not exist).
 *
 * 日本語
 * 開始と停止を切り替える SIGUSR1 ハンドラーを登録する。
 * 複数回呼び出しても登録は 1 回だけ。
 * Windows には SIGUSR1 がないので何もしない。
 */
export function registerSignalHandler(): void {
  if (signalHandlerRegistered) return;
  if (process.platform === 'win32') return;

  signalHandlerRegistered = true;
  process.on('SIGUSR1', handleSigusr1);
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------
//
// 日本語
// テスト用ヘルパー

/** Reset all module state. Test-only. （モジュールの状態をすべてリセットする。テスト専用。） */
export function _resetCpuProfilerForTest(): void {
  state = 'idle';
  initialized = false;
  signalHandlerRegistered = false;
  disconnectSession();
  lastWriteByDir.clear();
}

/** Clear rate limit state. Test-only. （頻度制限の状態をクリアする。テスト専用。） */
export function clearCpuProfileRateLimit(): void {
  lastWriteByDir.clear();
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------
//
// 日本語
// 内部ヘルパー

function defaultOutputDir(): string {
  return path.join(os.homedir(), '.qwen', 'cpu-profiles');
}

function formatTimestamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, '-');
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Overridable factory for testing (avoids mocking ESM dynamic imports)
//
// 日本語
// テストで差し替えられるファクトリー。ESM の動的インポートをモックせずに済む。
let sessionFactory: (() => Promise<InspectorSession>) | null = null;

/** Override session creation for testing. （テスト用にセッションの作成処理を差し替える。） */
export function _setSessionFactoryForTest(
  factory: (() => Promise<InspectorSession>) | null,
): void {
  sessionFactory = factory;
}

async function getOrCreateSession(): Promise<InspectorSession> {
  if (session) return session;

  if (sessionFactory) {
    session = await sessionFactory();
    return session;
  }

  // Dynamic import to avoid any overhead when profiling is disabled
  //
  // 日本語
  // プロファイリングが無効なときに追加処理が発生しないよう、動的インポートにする。
  const inspectorModule = await import('node:inspector/promises');
  const newSession =
    new inspectorModule.Session() as unknown as InspectorSession;
  newSession.connect();
  session = newSession;
  return session;
}

function disconnectSession(): void {
  if (session) {
    try {
      session.disconnect();
    } catch {
      // Ignore disconnect errors during cleanup.
      //
      // 日本語
      // 後片付け中の切断エラーは無視する。
    }
    session = null;
  }
}

function handleSigusr1(): void {
  if (state === 'idle') {
    void startCpuProfile().then((result) => {
      if (result.ok) {
        process.stderr.write(
          `[cpu-profiler] Recording started (PID ${process.pid}). Send SIGUSR1 again to stop.\n`,
        );
      } else {
        process.stderr.write(
          `[cpu-profiler] Failed to start: ${result.error}\n`,
        );
      }
    });
  } else if (state === 'recording') {
    void stopCpuProfile().then((result) => {
      if (result.ok) {
        process.stderr.write(
          `[cpu-profiler] Profile written: ${result.filePath}\n`,
        );
      } else {
        process.stderr.write(
          `[cpu-profiler] Failed to stop: ${result.error}\n`,
        );
      }
    });
  }
  // state === 'stopping': ignore, already in progress
  //
  // 日本語
  // state === 'stopping' なら、すでに停止処理中なので何もしない。
}

function enforceRateLimit(
  outputDir: string,
  now: Date,
  rateLimitMs: number,
): void {
  if (rateLimitMs <= 0) return;

  const key = path.resolve(outputDir);
  const nowMs = now.getTime();
  const lastWriteMs = lastWriteByDir.get(key);
  if (lastWriteMs !== undefined && nowMs - lastWriteMs < rateLimitMs) {
    const waitSeconds = Math.ceil((rateLimitMs - (nowMs - lastWriteMs)) / 1000);
    throw new Error(
      `CPU profile rate limit: wait ${waitSeconds}s before writing another profile.`,
    );
  }
}

function recordWrite(outputDir: string, now: Date): void {
  lastWriteByDir.set(path.resolve(outputDir), now.getTime());
}

function checkDiskSpace(outputDir: string): void {
  try {
    const stats = fs.statfsSync(outputDir);
    const available = stats.bavail * stats.bsize;
    if (available - ESTIMATED_PROFILE_BYTES < MIN_FREE_BYTES_AFTER_WRITE) {
      throw new Error(
        'Insufficient free disk space for CPU profile; skipping to avoid filling the disk.',
      );
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('Insufficient free disk')
    ) {
      throw error;
    }
    // statfsSync is not available on all platforms (e.g. Windows).
    // Log a warning so it's not completely silent, but proceed anyway.
    //
    // 日本語
    // statfsSync は Windows など一部のプラットフォームでは使えない。
    // 状況が分かるよう警告を記録し、処理は続ける。
    process.stderr.write(
      '[cpu-profiler] Disk space check unavailable on this platform; skipping.\n',
    );
  }
}

function cleanupOldProfiles(outputDir: string, maxProfiles: number): void {
  if (maxProfiles < 1) return;

  let profiles: string[];
  try {
    profiles = fs
      .readdirSync(outputDir)
      .filter(
        (name) =>
          name.startsWith('qwen-code-cpu-') && name.endsWith('.cpuprofile'),
      )
      .map((name) => path.join(outputDir, name))
      .sort((a, b) => {
        try {
          return (
            fs.lstatSync(b).mtimeMs - fs.lstatSync(a).mtimeMs ||
            path.basename(b).localeCompare(path.basename(a))
          );
        } catch {
          // Fall back to filename comparison if stat fails
          //
          // 日本語
          // stat に失敗したら、代わりにファイル名で比較する。
          return path.basename(b).localeCompare(path.basename(a));
        }
      });
  } catch {
    return;
  }

  for (const filePath of profiles.slice(maxProfiles)) {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // Cleanup is best effort.
      //
      // 日本語
      // 可能な範囲で後片付けする。
    }
  }
}
