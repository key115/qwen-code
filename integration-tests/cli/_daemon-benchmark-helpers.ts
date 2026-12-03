/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Benchmark-only helpers extracted from `qwen-daemon-vs-cli-benchmark.test.ts`.
 *
 * These functions wrap `/usr/bin/time` to capture OS-level resource metrics
 * (peak RSS, CPU time, context switches, page faults, hardware counters)
 * for both CLI cold-start and daemon lifecycle measurements. POSIX only —
 * `/usr/bin/time -l` on macOS, `/usr/bin/time -v` on Linux.
 *
 * Also provides `measureProcessTreeRss` which walks the daemon process tree
 * via the harness's `getRssMB` / `countDescendants` to produce a breakdown
 * of daemon + ACP child + MCP grandchildren RSS.
 *
 * 日本語
 * `qwen-daemon-vs-cli-benchmark.test.ts` から切り出した、ベンチマーク専用のヘルパー群。
 *
 * これらの関数は `/usr/bin/time` でプロセスを包み、OS レベルのリソース指標
 * （ピーク RSS、CPU 時間、コンテキストスイッチ、ページフォルト、ハードウェアカウンタ）を、
 * CLI のコールドスタートと daemon のライフサイクル計測の両方について取得する。POSIX 専用で、
 * macOS では `/usr/bin/time -l`、Linux では `/usr/bin/time -v` を使う。
 *
 * また `measureProcessTreeRss` も提供する。これはハーネスの `getRssMB` / `countDescendants` を使って
 * daemon のプロセスツリーをたどり、daemon 本体 + ACP 子プロセス + MCP 孫プロセスの RSS 内訳を求める。
 *
 * 【補足】このファイルの役割: 唯一の利用元は integration-tests/cli/qwen-daemon-vs-cli-benchmark.test.ts。
 * 「毎回 CLI を起動する方式」と「常駐 daemon（qwen serve）方式」のコスト比較に必要な計測値を集める。
 * daemon 起動の基本部分（トークン・ポート検出・後始末）は _daemon-harness.ts の spawnDaemon とほぼ同じで、
 * 違いは /usr/bin/time を前置してリソース指標を得る点。
 */

import { spawn, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DaemonClient } from '@qwen-code/sdk';

import {
  getRssMB,
  countDescendants,
  sleep,
  DEFAULT_CLI_BIN,
  DEFAULT_TOKEN,
  LISTENING_LINE_RE,
  type SpawnDaemonOptions,
  type SpawnedDaemon,
} from './_daemon-harness.js';

const IS_DARWIN = process.platform === 'darwin';

// ---------------------------------------------------------------------------
// ProcessResourceMetrics — OS-level resource counters from /usr/bin/time
// ---------------------------------------------------------------------------
// ProcessResourceMetrics — /usr/bin/time から得る OS レベルのリソースカウンタ
// 【補足】各値は取得できない OS・形式では null（例: instructionsRetired / cyclesElapsed は macOS のみ）。
// CliResult は CLI 1 回分の実行結果（経過時間・終了コード・標準出力/エラー）に上記指標を合わせたもの。

export interface ProcessResourceMetrics {
  peakRssMB: number | null;
  userTimeMs: number | null;
  sysTimeMs: number | null;
  voluntaryCtxSwitches: number | null;
  involuntaryCtxSwitches: number | null;
  pageFaults: number | null;
  pageReclaims: number | null;
  instructionsRetired: number | null;
  cyclesElapsed: number | null;
}

export interface CliResult extends ProcessResourceMetrics {
  wallClockMs: number;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

// ---------------------------------------------------------------------------
// ProcessTreeRss — RSS breakdown across daemon process tree
// ---------------------------------------------------------------------------
// ProcessTreeRss — daemon のプロセスツリー全体にわたる RSS（常駐メモリ）の内訳（単位 MB）

export interface ProcessTreeRss {
  daemonRssMB: number;
  acpChildRssMB: number;
  mcpChildrenRssMB: number;
  totalRssMB: number;
}

// ---------------------------------------------------------------------------
// StartupPhasesResult — CLI startup profiler phase breakdown
// ---------------------------------------------------------------------------
// StartupPhasesResult — CLI 起動プロファイラによる起動フェーズの内訳
// 【補足】moduleLoadMs: プロファイラ開始時点のプロセス稼働時間（≒モジュール読み込み時間）、
// configInitMs: 設定初期化、mcpSettledMs: 全 MCP サーバー接続の確定、fullStartupMs: 起動全体。
// 値はプロファイラ（packages/cli/src/utils/startupProfiler.ts）が書くレポートから取り出す。

export interface StartupPhasesResult {
  moduleLoadMs: number | null;
  configInitMs: number | null;
  mcpSettledMs: number | null;
  fullStartupMs: number | null;
  wallClockMs: number;
  peakRssMB: number | null;
}

// ---------------------------------------------------------------------------
// parseTimeOutput
// ---------------------------------------------------------------------------
// parseTimeOutput（/usr/bin/time の出力解析）
// 【補足】/usr/bin/time が stderr に書く統計を正規表現で取り出す。出力形式が OS で異なるため分岐する。
// - macOS（-l）: "1.23 real 0.45 user 0.10 sys" の行と "<数値> maximum resident set size"（バイト単位）など。
// - Linux（-v / GNU time）: "Maximum resident set size (kbytes): <数値>"（KB 単位）など。
// RSS は小数第 1 位まで丸めた MB に、CPU 時間はミリ秒に変換する。一致しない項目は null のまま残す。
// Linux では Major/Minor page faults を pageFaults/pageReclaims に対応させている。

export function parseTimeOutput(stderr: string): ProcessResourceMetrics {
  const metrics: ProcessResourceMetrics = {
    peakRssMB: null,
    userTimeMs: null,
    sysTimeMs: null,
    voluntaryCtxSwitches: null,
    involuntaryCtxSwitches: null,
    pageFaults: null,
    pageReclaims: null,
    instructionsRetired: null,
    cyclesElapsed: null,
  };

  if (IS_DARWIN) {
    const timeLineMatch = stderr.match(
      /(\d+\.\d+)\s+real\s+(\d+\.\d+)\s+user\s+(\d+\.\d+)\s+sys/,
    );
    if (timeLineMatch) {
      metrics.userTimeMs = Math.round(Number(timeLineMatch[2]) * 1000);
      metrics.sysTimeMs = Math.round(Number(timeLineMatch[3]) * 1000);
    }

    const rssMatch = stderr.match(/(\d+)\s+maximum resident set size/);
    if (rssMatch)
      metrics.peakRssMB =
        Math.round((Number(rssMatch[1]) / 1024 / 1024) * 10) / 10;

    const volCtx = stderr.match(/(\d+)\s+voluntary context switches/);
    if (volCtx) metrics.voluntaryCtxSwitches = Number(volCtx[1]);

    const involCtx = stderr.match(/(\d+)\s+involuntary context switches/);
    if (involCtx) metrics.involuntaryCtxSwitches = Number(involCtx[1]);

    const pageFaults = stderr.match(/(\d+)\s+page faults/);
    if (pageFaults) metrics.pageFaults = Number(pageFaults[1]);

    const pageReclaims = stderr.match(/(\d+)\s+page reclaims/);
    if (pageReclaims) metrics.pageReclaims = Number(pageReclaims[1]);

    const instructions = stderr.match(/(\d+)\s+instructions retired/);
    if (instructions) metrics.instructionsRetired = Number(instructions[1]);

    const cycles = stderr.match(/(\d+)\s+cycles elapsed/);
    if (cycles) metrics.cyclesElapsed = Number(cycles[1]);
  } else {
    const userTime = stderr.match(/User time.*?:\s*(\d+\.\d+)/);
    if (userTime) metrics.userTimeMs = Math.round(Number(userTime[1]) * 1000);

    const sysTime = stderr.match(/System time.*?:\s*(\d+\.\d+)/);
    if (sysTime) metrics.sysTimeMs = Math.round(Number(sysTime[1]) * 1000);

    const rss = stderr.match(/Maximum resident set size.*?:\s*(\d+)/);
    if (rss) metrics.peakRssMB = Math.round((Number(rss[1]) / 1024) * 10) / 10;

    const volCtx = stderr.match(/Voluntary context switches.*?:\s*(\d+)/);
    if (volCtx) metrics.voluntaryCtxSwitches = Number(volCtx[1]);

    const involCtx = stderr.match(/Involuntary context switches.*?:\s*(\d+)/);
    if (involCtx) metrics.involuntaryCtxSwitches = Number(involCtx[1]);

    const majorFaults = stderr.match(/Major.*?page faults.*?:\s*(\d+)/);
    if (majorFaults) metrics.pageFaults = Number(majorFaults[1]);

    const minorFaults = stderr.match(/Minor.*?page faults.*?:\s*(\d+)/);
    if (minorFaults) metrics.pageReclaims = Number(minorFaults[1]);
  }

  return metrics;
}

// ---------------------------------------------------------------------------
// spawnCliWithTime
// ---------------------------------------------------------------------------
// spawnCliWithTime（/usr/bin/time 付きで CLI を 1 回実行）
// 【補足】`/usr/bin/time -l|-v node <CLI バンドル> ...args` を子プロセスとして起動し、終了まで待つ。
// 戻り値の Promise は失敗でも reject せず、終了コードと出力・指標を含む CliResult で resolve する。
// env を渡した場合だけ process.env とマージし、undefined なら親の環境をそのまま引き継ぐ（spawn の既定動作）。

export function spawnCliWithTime(
  args: string[],
  opts?: { cwd?: string; env?: Record<string, string> },
): Promise<CliResult> {
  const cliBin = DEFAULT_CLI_BIN;
  return new Promise((resolve) => {
    const t0 = performance.now();

    const timeArgs = IS_DARWIN ? ['-l'] : ['-v'];
    const child = spawn(
      '/usr/bin/time',
      [...timeArgs, process.execPath, cliBin, ...args],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: opts?.cwd,
        env: opts?.env ? { ...process.env, ...opts.env } : undefined,
      },
    );

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c: Buffer) => {
      stdout += c.toString();
    });
    child.stderr?.on('data', (c: Buffer) => {
      stderr += c.toString();
    });

    child.once('exit', (code) => {
      const wallClockMs = performance.now() - t0;
      const metrics = parseTimeOutput(stderr);
      resolve({ wallClockMs, exitCode: code, stdout, stderr, ...metrics });
    });
  });
}

// ---------------------------------------------------------------------------
// measureProcessTreeRss
// ---------------------------------------------------------------------------
// measureProcessTreeRss（daemon プロセスツリーの RSS 計測）
// 【補足】daemon 本体、その子の ACP エージェントプロセス群、さらにその子の MCP サーバー群の RSS を合計する。
// ps で取得できない（終了済みなど）プロセスは getRssMB が NaN を返すので 0 として扱う。

export function measureProcessTreeRss(daemonPid: number): ProcessTreeRss {
  const daemonRss = getRssMB(daemonPid);
  const desc = countDescendants(daemonPid);

  let acpChildRss = 0;
  for (const pid of desc.acpChildren) {
    const rss = getRssMB(pid);
    if (!Number.isNaN(rss)) acpChildRss += rss;
  }

  let mcpChildrenRss = 0;
  for (const pid of desc.mcpGrandchildren) {
    const rss = getRssMB(pid);
    if (!Number.isNaN(rss)) mcpChildrenRss += rss;
  }

  const safeDaemonRss = Number.isNaN(daemonRss) ? 0 : daemonRss;
  return {
    daemonRssMB: safeDaemonRss,
    acpChildRssMB: acpChildRss,
    mcpChildrenRssMB: mcpChildrenRss,
    totalRssMB: safeDaemonRss + acpChildRss + mcpChildrenRss,
  };
}

// ---------------------------------------------------------------------------
// measureCliStartupWithProfiler
// ---------------------------------------------------------------------------
// measureCliStartupWithProfiler（起動プロファイラを有効にして CLI 起動を計測）
// 【補足】手順:
// 1. ~/.qwen/startup-perf/ の既存ファイル一覧を記録する。
// 2. QWEN_CODE_PROFILE_STARTUP=1 / QWEN_CODE_PROFILE_STARTUP_OUTER=1 を付けて `qwen -p x` を実行する。
// 3. 実行後に増えた 1 ファイルをレポートとみなして読み込み、フェーズ別の時間を取り出す。
// 4. 計測の積み残しを防ぐためレポートを削除する（失敗しても無視）。
// レポートが無い場合は wall-clock とピーク RSS だけを返す。
// 【注意】同じホームディレクトリで並行して CLI が起動されると、別プロセスのレポートを拾う可能性がある【推測】。

export async function measureCliStartupWithProfiler(opts?: {
  cwd?: string;
}): Promise<StartupPhasesResult> {
  const perfDir = path.join(os.homedir(), '.qwen', 'startup-perf');
  const beforeFiles = new Set<string>();
  try {
    for (const f of fs.readdirSync(perfDir)) beforeFiles.add(f);
  } catch {
    /* dir might not exist yet */
    // ディレクトリがまだ存在しないかもしれない（初回実行時）
  }

  const result = await spawnCliWithTime(
    ['-p', 'x', '--output-format', 'text'],
    {
      cwd: opts?.cwd,
      env: {
        QWEN_CODE_PROFILE_STARTUP: '1',
        QWEN_CODE_PROFILE_STARTUP_OUTER: '1',
      },
    },
  );

  const profileData: StartupPhasesResult = {
    moduleLoadMs: null,
    configInitMs: null,
    mcpSettledMs: null,
    fullStartupMs: null,
    wallClockMs: result.wallClockMs,
    peakRssMB: result.peakRssMB,
  };

  try {
    const afterFiles = fs.readdirSync(perfDir);
    const newFile = afterFiles.find((f) => !beforeFiles.has(f));
    if (newFile) {
      const report = JSON.parse(
        fs.readFileSync(path.join(perfDir, newFile), 'utf-8'),
      );
      const dp = report.derivedPhases ?? {};
      profileData.moduleLoadMs = report.processUptimeAtT0Ms ?? null;
      profileData.configInitMs = dp.config_initialize_dur ?? null;
      profileData.mcpSettledMs = dp.mcp_all_settled ?? null;
      profileData.fullStartupMs =
        report.processUptimeAtT0Ms != null && report.totalMs != null
          ? Math.round((report.processUptimeAtT0Ms + report.totalMs) * 10) / 10
          : null;
      try {
        fs.unlinkSync(path.join(perfDir, newFile));
      } catch {
        /* best-effort */
        // ベストエフォート（削除できなくても計測結果には影響しない）
      }
    }
  } catch {
    /* profiler output not available — fall back to wall-clock only */
    // プロファイラの出力が得られない — wall-clock（実経過時間）だけにフォールバックする
  }

  return profileData;
}

// ---------------------------------------------------------------------------
// spawnDaemonWithTime
// ---------------------------------------------------------------------------
// spawnDaemonWithTime（/usr/bin/time 付きで daemon を起動）
// 【補足】`/usr/bin/time node <CLI> serve --port 0 ...` で daemon を起動し、stdout の待受行
// （LISTENING_LINE_RE）から実際に割り当てられたポートを読み取る。--port 0 は OS に空きポートを選ばせる指定。
// 戻り値は _daemon-harness.ts の SpawnedDaemon と同じ形に getResourceMetrics() を足したもの。
// getResourceMetrics() は time が stderr に統計を書く daemon 終了後（dispose 後）に呼ぶ想定。
// 交差型（SpawnedDaemon & {...}）は Java の継承ではなく「両方のプロパティを持つ型」を表す。

export async function spawnDaemonWithTime(
  opts: SpawnDaemonOptions = {},
): Promise<
  SpawnedDaemon & { getResourceMetrics: () => ProcessResourceMetrics }
> {
  const token = opts.token ?? DEFAULT_TOKEN;
  const cliBin = opts.cliBin ?? DEFAULT_CLI_BIN;
  const bootTimeoutMs = opts.bootTimeoutMs ?? 10_000;
  const extraArgs = opts.extraArgs ?? [];

  const daemonArgs = [
    cliBin,
    'serve',
    '--port',
    '0',
    '--token',
    token,
    '--hostname',
    '127.0.0.1',
    '--workspace',
    opts.workspaceCwd ?? process.cwd(),
    // Benchmarks measure daemon overhead, not the host-load gate; a
    // shared runner's real load must not pause session creation.
    // ベンチマークが測るのは daemon のオーバーヘッドであり、ホスト負荷によるゲート（受付制御）ではない。
    // 共有ランナーの実際の負荷でセッション作成が保留されてはならない。
    '--no-load-admission',
    ...extraArgs,
  ];

  const timeArgs = IS_DARWIN ? ['-l'] : ['-v'];
  const child = spawn(
    '/usr/bin/time',
    [...timeArgs, process.execPath, ...daemonArgs],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...opts.env },
    },
  );

  const stdoutBuf = { value: '' };
  const stderrBuf = { value: '' };
  child.stdout?.on('data', (chunk: Buffer) => {
    stdoutBuf.value += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrBuf.value += chunk.toString();
  });

  // 【補足】起動待ちの Promise。次の 3 つのうち最初に起きたもので一度だけ確定する（settled フラグで二重確定を防止）:
  // (a) stdout に待受行が出た → ポート番号で resolve、(b) 待受前にプロセス終了 → reject、
  // (c) bootTimeoutMs 経過 → プロセスを SIGTERM してから reject。確定時はリスナーとタイマーを必ず解除する。
  const port = await new Promise<number>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      child.stdout?.off('data', onData);
      child.off('exit', onExit);
      clearTimeout(bootTimer);
    };
    const fail = (err: Error, kill = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (kill && child.exitCode === null) child.kill('SIGTERM');
      reject(err);
    };
    const bootTimer = setTimeout(() => {
      fail(
        new Error(
          `daemon boot timeout after ${bootTimeoutMs}ms:\n` +
            `stdout=${stdoutBuf.value}\nstderr=${stderrBuf.value}`,
        ),
        true,
      );
    }, bootTimeoutMs);
    const onData = () => {
      const matchedPort =
        stdoutBuf.value.match(LISTENING_LINE_RE)?.groups?.['port'];
      if (!matchedPort || settled) return;
      settled = true;
      cleanup();
      resolve(Number(matchedPort));
    };
    const onExit = (code: number | null) => {
      fail(
        new Error(
          `daemon exited with ${code} before listening:\n` +
            `stdout=${stdoutBuf.value}\nstderr=${stderrBuf.value}`,
        ),
      );
    };
    child.stdout!.on('data', onData);
    child.once('exit', onExit);
  });

  const base = `http://127.0.0.1:${port}`;
  const client = new DaemonClient({ baseUrl: base, token });

  // 【補足】後始末。child は /usr/bin/time プロセスなので、その直下の子（= 実際の daemon の node プロセス）を
  // pgrep -P で探して SIGTERM を送る。time 自身に送ると daemon が残ったり統計が出力されない恐れがあるため。
  // pgrep が失敗したら time プロセスに SIGTERM。8 秒以内に終了しなければ SIGKILL で強制終了し、
  // 最後に 200ms 待って OS 側の後片付けを待つ。
  const dispose = async () => {
    if (child.exitCode !== null) return;
    try {
      const innerPids = execFileSync('pgrep', ['-P', String(child.pid!)], {
        encoding: 'utf8',
        timeout: 2_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(Number);
      for (const pid of innerPids) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          /* already gone */
          // すでに終了している
        }
      }
    } catch {
      child.kill('SIGTERM');
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* gone */
          // すでに終了している
        }
        resolve();
      }, 8_000);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    await sleep(200);
  };

  const getResourceMetrics = (): ProcessResourceMetrics =>
    parseTimeOutput(stderrBuf.value);

  return {
    client,
    daemon: child,
    port,
    base,
    workspaceCwd: opts.workspaceCwd ?? process.cwd(),
    token,
    stdoutBuf,
    stderrBuf,
    dispose,
    getResourceMetrics,
  };
}
