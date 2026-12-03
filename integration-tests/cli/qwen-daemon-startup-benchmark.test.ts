/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * qwen serve daemon startup benchmark.
 *
 * Measures only the cold path from spawning the built CLI to the HTTP
 * listener-ready stdout line. It intentionally does not create a session, so
 * ACP/runtime preheat cost remains observed but not part of the primary
 * listener-ready latency.
 *
 * Gated by QWEN_BENCHMARK_ENABLED=1 and writes JSON/Markdown artifacts to the
 * integration test output directory.
 *
 * 日本語
 * qwen serve（daemon）起動ベンチマーク。
 *
 * ビルド済み CLI を起動してから、stdout に HTTP リスナー準備完了（listening）の行が
 * 出るまでのコールドパスだけを計測する。意図的にセッションは作らないので、
 * ACP/ランタイムの予熱（preheat）コストは観測はするが、主指標であるリスナー準備完了までの
 * 遅延には含めない。
 *
 * QWEN_BENCHMARK_ENABLED=1 のときだけ実行され、JSON/Markdown の成果物を統合テストの
 * 出力ディレクトリに書き出す。
 *
 * 【補足】このファイルの役割: 1 回の起動につき次の 3 つの時間を記録する。
 *   - externalCommandToListeningMs: テスト側から見た壁時計時間（Node プロセス生成を含む）
 *   - processToListenMs: daemon プロセス開始 → listen 完了（daemon 自身が計測）
 *   - runQwenServeToListenMs: runQwenServe() 呼び出し → listen 完了（daemon 自身が計測）
 * 後者 2 つは packages/cli/src/serve/run-qwen-serve.ts が stderr に出す
 * "qwen serve: startup timing: ..." 行と、/daemon/status の daemon.startup
 * （型は packages/cli/src/serve/daemon-status.ts の DaemonStartupSnapshot）の両方から取得し、
 * 一致することも検証する。ウォームアップ回は集計から除外し、計測回の p99 を閾値と比較する。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterAll, describe, expect, it } from 'vitest';

import type {
  DaemonStartupPreheatStatus,
  DaemonStartupSnapshot,
} from '../../packages/cli/src/serve/daemon-status.js';
import {
  DEFAULT_REPO_ROOT,
  gitHead,
  LISTENING_LINE_RE,
  makeTempWorkspace,
  percentiles,
  sleep,
  type Percentiles,
} from './_daemon-harness.js';
import {
  collectPlatformInfo,
  formatPercentiles,
  resolveOutputDir,
  writeSnapshotArtifacts,
} from './_daemon-perf-report.js';

// 【補足】スキップ条件: ベンチマークが明示的に有効化されていない、サンドボックス内で実行中、
// または Windows（プロセスグループへのシグナル送信が使えない）の場合。
const SANDBOX_ENABLED = Boolean(
  process.env['QWEN_SANDBOX'] &&
    process.env['QWEN_SANDBOX'].toLowerCase() !== 'false',
);
const SKIP =
  process.env['QWEN_BENCHMARK_ENABLED'] !== '1' ||
  SANDBOX_ENABLED ||
  process.platform === 'win32';

// 【補足】ベンチマークのパラメータ。すべて環境変数で上書きでき、`??`（null 合体演算子）で
// 未設定時の既定値を与えている。*_P99_MAX_MS は合否判定に使う p99 の上限値。
// STDERR_TIMING_TIMEOUT_MS は listening 行の後に stderr の計測行を待つ時間で、
// 既定は起動タイムアウトの 1/5（最低 2 秒）。
const ITERATIONS = Number(process.env['BENCHMARK_ITERATIONS'] ?? 5);
const WARMUP_ITERATIONS = Number(
  process.env['BENCHMARK_WARMUP_ITERATIONS'] ?? 1,
);
const BOOT_TIMEOUT_MS = Number(
  process.env['BENCHMARK_BOOT_TIMEOUT_MS'] ?? 15_000,
);
const EXTERNAL_P99_MAX_MS = Number(
  process.env['BENCHMARK_DAEMON_STARTUP_P99_MAX_MS'] ?? 15_000,
);
const PROCESS_P99_MAX_MS = Number(
  process.env['BENCHMARK_PROCESS_P99_MAX_MS'] ?? 5_000,
);
const RUN_SERVE_P99_MAX_MS = Number(
  process.env['BENCHMARK_RUN_SERVE_P99_MAX_MS'] ?? 5_000,
);
const STATUS_FETCH_TIMEOUT_MS = Number(
  process.env['BENCHMARK_DAEMON_STATUS_TIMEOUT_MS'] ?? 5_000,
);
const STDERR_TIMING_TIMEOUT_MS = Number(
  process.env['BENCHMARK_STDERR_TIMING_TIMEOUT_MS'] ??
    Math.max(2_000, Math.ceil(BOOT_TIMEOUT_MS / 5)),
);

const OUTPUT_DIR = resolveOutputDir('daemon-startup');
const TOKEN = 'daemon-startup-benchmark-token';
// Prefer the bundled root CLI because this benchmark targets the packaged
// `qwen serve` entrypoint; TEST_CLI_PATH can still override it.
//
// 日本語
// このベンチマークはパッケージ化された `qwen serve` のエントリポイントを対象にするので、
// バンドル済みのルート CLI（dist/cli.js）を優先する。TEST_CLI_PATH で上書きすることもできる。
// 【補足】そのため事前に `npm run build && npm run bundle` が必要。
const CLI_BIN =
  process.env['TEST_CLI_PATH'] ??
  path.resolve(DEFAULT_REPO_ROOT, 'dist/cli.js');
// 【補足】予熱状態の取り得る値の一覧。`Record<DaemonStartupPreheatStatus, true>` と型付けして
// おくと、daemon-status.ts のユニオン型に値が追加・削除されたときにここがコンパイルエラーになり、
// 一覧の更新漏れを防げる（ユニオン型から実行時の配列を安全に作る TypeScript の定石）。
const PREHEAT_STATUS_SET: Record<DaemonStartupPreheatStatus, true> = {
  external_bridge: true,
  not_scheduled: true,
  scheduled: true,
  running: true,
  succeeded: true,
  failed: true,
};
const PREHEAT_STATUSES = Object.keys(
  PREHEAT_STATUS_SET,
) as DaemonStartupPreheatStatus[];

// 【補足】/daemon/status の応答のうち、このテストが読む部分だけを型にしたもの。
interface DaemonStatusResponse {
  daemon?: {
    startup?: DaemonStartupSnapshot;
  };
}

// 【補足】起動 1 回分の計測結果。measured が false ならウォームアップ回（集計対象外）。
interface StartupRun {
  iteration: number;
  measured: boolean;
  externalCommandToListeningMs: number;
  processToListenMs: number;
  runQwenServeToListenMs: number;
  preheatStatus: DaemonStartupPreheatStatus;
  port: number;
  stdoutListeningLine: string;
}

// 【補足】レポートとして書き出すベンチマーク全体の記録（環境・設定・注記・各回の結果・集計値）。
interface StartupBenchmarkSnapshot {
  version: 1;
  capturedAt: string;
  gitCommit: string | null;
  platform: { os: string; arch: string; nodeVersion: string };
  cliBin: string;
  config: {
    iterations: number;
    warmupIterations: number;
    bootTimeoutMs: number;
    externalP99MaxMs: number;
    processP99MaxMs: number;
    runServeP99MaxMs: number;
    statusFetchTimeoutMs: number;
    stderrTimingTimeoutMs: number;
  };
  notes: string[];
  runs: StartupRun[];
  externalCommandToListening?: Percentiles;
  processToListen?: Percentiles;
  runQwenServeToListen?: Percentiles;
}

const snapshot: StartupBenchmarkSnapshot = {
  version: 1,
  capturedAt: new Date().toISOString(),
  gitCommit: gitHead(),
  platform: collectPlatformInfo(),
  cliBin: CLI_BIN,
  config: {
    iterations: ITERATIONS,
    warmupIterations: WARMUP_ITERATIONS,
    bootTimeoutMs: BOOT_TIMEOUT_MS,
    externalP99MaxMs: EXTERNAL_P99_MAX_MS,
    processP99MaxMs: PROCESS_P99_MAX_MS,
    runServeP99MaxMs: RUN_SERVE_P99_MAX_MS,
    statusFetchTimeoutMs: STATUS_FETCH_TIMEOUT_MS,
    stderrTimingTimeoutMs: STDERR_TIMING_TIMEOUT_MS,
  },
  notes: [
    'Measures built CLI `qwen serve` cold startup to the stdout listening line.',
    'Runs the default daemon path except for ephemeral port, loopback host, explicit workspace, and --no-open.',
    'Does not create a session; preheat state is recorded but not included in the primary listener-ready metric.',
    'Validates stderr startup timing and /daemon/status startup fields for each run.',
  ],
  runs: [],
};

// 【補足】run-qwen-serve.ts が stderr に出す起動計測行を拾う正規表現。
// キャプチャグループ 1 が processToListenMs、2 が runQwenServeToListenMs。
const STDERR_TIMING_RE =
  /qwen serve: startup timing: processToListenMs=(\d+) runQwenServeToListenMs=(\d+)/;

// 【補足】子プロセスとその子孫へまとめてシグナルを送る。POSIX では spawn 時に detached: true
// にしているので子プロセスはプロセスグループのリーダーになり、負の PID を指定した
// process.kill() でグループ全体（daemon が起動した孫プロセスを含む）に届く。
// それが失敗したら子プロセス単体への kill にフォールバックする。
function signalChildTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(process.platform === 'win32' ? child.pid : -child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
      /* すでに終了している */
    }
  }
}

// 【補足】正常終了（exitCode）またはシグナルによる終了（signalCode）のどちらかが記録されていれば終了済み。
function childHasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

// 【補足】子プロセスを段階的に停止する。
// 1. SIGTERM を送り、最大 250ms 終了を待つ（Promise.race で「終了」と「タイマー」の早い方を採用）
// 2. まだ生きていれば SIGKILL を送り、最大 750ms 待つ
// 計測の合間の後始末を短く保つため、spawnDaemon() の dispose より猶予が短い。
async function terminate(child: ChildProcess): Promise<void> {
  const exited = new Promise<true>((resolve) => {
    if (childHasExited(child)) {
      resolve(true);
      return;
    }
    child.once('exit', () => resolve(true));
  });
  signalChildTree(child, 'SIGTERM');
  if (await Promise.race([exited, sleep(250).then(() => false)])) {
    return;
  }
  signalChildTree(child, 'SIGKILL');
  await Promise.race([exited, sleep(750)]);
}

// 【補足】stderr に起動計測行が現れるまで 10ms 間隔でポーリングする。stdout の listening 行と
// stderr の計測行は別ストリームなので到着順が保証されず、listening 検出後でもまだ計測行が
// 届いていないことがあるため待つ必要がある。期限内に現れなければ stderr 全体を添えて例外を投げる。
async function waitForStderrTiming(
  stderr: () => string,
): Promise<RegExpMatchArray> {
  const deadline = performance.now() + STDERR_TIMING_TIMEOUT_MS;
  while (performance.now() < deadline) {
    const match = stderr().match(STDERR_TIMING_RE);
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const match = stderr().match(STDERR_TIMING_RE);
  if (match) return match;
  throw new Error(
    `startup timing line missing from stderr after ` +
      `${STDERR_TIMING_TIMEOUT_MS}ms:\n${stderr()}`,
  );
}

// 【補足】起動を 1 回実行して計測する。手順:
// 1. 一時ワークスペースを作り、計測開始時刻を記録して `qwen serve` を起動する
// 2. stdout に listening 行が出るまで待つ（ポート番号と壁時計時間を得る）
// 3. stderr の起動計測行を待つ
// 4. /daemon/status を Bearer トークン付きで取得し、daemon.startup を読む
// 5. 計測値の整合性を検証する（計測回は失敗＝テスト失敗、ウォームアップ回は警告のみ）
// 6. finally で必ず子プロセスを停止し、ワークスペースを削除する
async function runStartupIteration(
  iteration: number,
  measured: boolean,
): Promise<StartupRun> {
  const workspace = makeTempWorkspace(
    `${iteration}`,
    'qwen-daemon-startup-benchmark',
  );
  const startedAt = performance.now();
  let stdout = '';
  let stderr = '';
  let child: ChildProcess | undefined;
  // 【補足】分割代入の残余（rest）構文で VITEST_WORKER_ID だけを除いた環境変数を作る。
  // 先頭の `_` は「意図的に使わない変数」を示し、未使用変数の lint を避ける慣習。
  // VITEST_WORKER_ID を除くのは、daemon が「vitest 実行中」と判断して ACP ブリッジの予熱を
  // 無効にしてしまうのを防ぐため（packages/cli/src/serve/run-qwen-serve.ts の
  // shouldPreheatBridge() を参照）。本番と同じ既定動作の起動を計測するのが目的。
  const { VITEST_WORKER_ID: _vitestWorkerId, ...childEnv } = process.env;

  try {
    // Keep this separate from spawnDaemon(): the benchmark needs the wall
    // clock to include Node process creation, raw stderr for the timing-line
    // assertion, and tighter sample-to-sample teardown.
    //
    // 日本語
    // ここは spawnDaemon() と共通化しない。ベンチマークでは、壁時計時間に Node プロセスの
    // 生成を含める必要があり、計測行の検証のために生の stderr が必要で、さらにサンプル間の
    // 後始末をより素早く行う必要があるため。
    // 【補足】--port 0 は OS に空きポートを選ばせる指定。--no-open はブラウザを開かない指定。
    // プロファイリング用の QWEN_CODE_PROFILE_STARTUP* は 0 にして計測に余計な負荷を入れない。
    child = spawn(
      process.execPath,
      [
        CLI_BIN,
        'serve',
        '--port',
        '0',
        '--hostname',
        '127.0.0.1',
        '--workspace',
        workspace,
        '--no-open',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        env: {
          ...childEnv,
          CI: '1',
          NO_COLOR: '1',
          QWEN_CODE_PROFILE_STARTUP: '0',
          QWEN_CODE_PROFILE_STARTUP_OUTER: '0',
          QWEN_CODE_SUPPRESS_YOLO_WARNING: '1',
          QWEN_SERVER_TOKEN: TOKEN,
        },
      },
    );

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    // 【補足】listening 行の検出を Promise に包む（イベントベースの API を async/await で
    // 扱うための定石）。settled フラグで resolve/reject が 1 回だけ行われるようにし、
    // 決着時は cleanup() でリスナーとタイマーを外す。決着の条件は次の 3 つ:
    //   - stdout に LISTENING_LINE_RE が一致 → resolve（ポートと経過時間を返す）
    //   - listening 前に子プロセスが終了 → reject
    //   - BOOT_TIMEOUT_MS 経過 → reject
    // 【補足】stdout はチャンク単位で届き、1 行が分割され得るため、累積バッファ全体に対して照合する。
    const listening = await new Promise<{
      line: string;
      port: number;
      externalCommandToListeningMs: number;
    }>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        child?.stdout?.off('data', onStdout);
        child?.off('exit', onExit);
        clearTimeout(timer);
      };
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onStdout = (chunk: Buffer) => {
        stdout += chunk.toString();
        const match = stdout.match(LISTENING_LINE_RE);
        const line = match?.groups?.['line'];
        const port = match?.groups?.['port'];
        if (!line || !port) return;
        settled = true;
        cleanup();
        resolve({
          line,
          port: Number(port),
          externalCommandToListeningMs: Math.round(
            performance.now() - startedAt,
          ),
        });
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        fail(
          new Error(
            `daemon exited before listening: code=${code} signal=${signal}\n` +
              `stdout=${stdout}\nstderr=${stderr}`,
          ),
        );
      };
      const timer = setTimeout(() => {
        fail(
          new Error(
            `daemon startup timed out after ${BOOT_TIMEOUT_MS}ms\n` +
              `stdout=${stdout}\nstderr=${stderr}`,
          ),
        );
      }, BOOT_TIMEOUT_MS);
      child?.stdout?.on('data', onStdout);
      child?.once('exit', onExit);
    });

    const timing = await waitForStderrTiming(() => stderr);
    // 【補足】AbortSignal.timeout() は指定時間後に自動で中断される中断シグナル（AbortSignal）を作る。
    // fetch が応答しないまま待ち続けるのを防ぐ。失敗時は反復番号とポートを添えた例外に包み直す。
    let status: DaemonStatusResponse;
    try {
      const statusUrl = `http://127.0.0.1:${listening.port}/daemon/status`;
      const res = await fetch(statusUrl, {
        headers: { authorization: `Bearer ${TOKEN}` },
        signal: AbortSignal.timeout(STATUS_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new Error(`/daemon/status returned ${res.status}`);
      }
      status = (await res.json()) as DaemonStatusResponse;
    } catch (err) {
      throw new Error(
        `/daemon/status fetch failed on iteration ${iteration} ` +
          `(port ${listening.port}): ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const startup = status.daemon?.startup;
    const processToListenMs = startup?.processToListenMs;
    const runQwenServeToListenMs = startup?.runQwenServeToListenMs;
    const preheatStatus = startup?.preheat?.status;

    // 【補足】起動観測値の検証:
    //   - 開始時刻と listen 完了時刻が文字列（ISO 形式のタイムスタンプ）で存在する
    //   - /daemon/status の値と stderr の計測行の値が一致する（2 経路の報告に食い違いが無い）
    //   - processToListenMs >= runQwenServeToListenMs（プロセス開始は runQwenServe 呼び出しより前なので）
    //   - preheat の状態が既知の値のいずれかである
    // ウォームアップ回は初回特有の揺らぎがあり得るので、失敗しても警告に留める。
    const validateStartupObservation = () => {
      expect(startup?.processStartedAt).toEqual(expect.any(String));
      expect(startup?.listenerReadyAt).toEqual(expect.any(String));
      expect(processToListenMs).toEqual(Number(timing[1]));
      expect(runQwenServeToListenMs).toEqual(Number(timing[2]));
      expect(processToListenMs).toBeGreaterThanOrEqual(runQwenServeToListenMs!);
      expect(startup?.preheat).toEqual(expect.any(Object));
      expect(preheatStatus).toEqual(expect.any(String));
      expect(PREHEAT_STATUSES).toContain(preheatStatus);
    };
    if (measured) {
      validateStartupObservation();
    } else {
      try {
        validateStartupObservation();
      } catch (err) {
        console.warn(
          `[daemon-startup] warmup ${iteration}: startup validation failed: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return {
      iteration,
      measured,
      externalCommandToListeningMs: listening.externalCommandToListeningMs,
      processToListenMs: processToListenMs ?? -1,
      runQwenServeToListenMs: runQwenServeToListenMs ?? -1,
      preheatStatus: preheatStatus ?? 'not_scheduled',
      port: listening.port,
      stdoutListeningLine: listening.line,
    };
  } finally {
    if (child) await terminate(child);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

// 【補足】ベンチマーク本体。ウォームアップ回 + 計測回を直列に実行し、計測回だけで
// パーセンタイルを算出して、件数が ITERATIONS と一致すること、3 指標それぞれの p99 が
// 上限未満であることを検証する。テストのタイムアウトは「1 回あたりの最大待ち時間の合計
// + 余裕 5 秒」× 回数として動的に算出している。
(SKIP ? describe.skip : describe)(
  'qwen serve daemon startup benchmark',
  { retry: 0 },
  () => {
    it(
      'measures built CLI startup to listener readiness',
      async () => {
        const total = WARMUP_ITERATIONS + ITERATIONS;
        for (let i = 0; i < total; i++) {
          const measured = i >= WARMUP_ITERATIONS;
          const run = await runStartupIteration(i, measured);
          snapshot.runs.push(run);
          console.log(
            `[daemon-startup] ${measured ? 'run' : 'warmup'} ${i}: ` +
              `external=${run.externalCommandToListeningMs}ms ` +
              `process=${run.processToListenMs}ms ` +
              `runQwenServe=${run.runQwenServeToListenMs}ms ` +
              `preheat=${run.preheatStatus}`,
          );
        }

        const measuredRuns = snapshot.runs.filter((run) => run.measured);
        snapshot.externalCommandToListening = percentiles(
          measuredRuns.map((run) => run.externalCommandToListeningMs),
        );
        snapshot.processToListen = percentiles(
          measuredRuns.map((run) => run.processToListenMs),
        );
        snapshot.runQwenServeToListen = percentiles(
          measuredRuns.map((run) => run.runQwenServeToListenMs),
        );

        expect(snapshot.externalCommandToListening.count).toBe(ITERATIONS);
        expect(snapshot.externalCommandToListening.p99).toBeLessThan(
          EXTERNAL_P99_MAX_MS,
        );
        expect(snapshot.processToListen.p99).toBeLessThan(PROCESS_P99_MAX_MS);
        expect(snapshot.runQwenServeToListen.p99).toBeLessThan(
          RUN_SERVE_P99_MAX_MS,
        );
      },
      (WARMUP_ITERATIONS + ITERATIONS) *
        (BOOT_TIMEOUT_MS +
          STDERR_TIMING_TIMEOUT_MS +
          STATUS_FETCH_TIMEOUT_MS +
          5_000),
    );

    // 【補足】1 回以上実行された場合のみ、サマリーをコンソールに出し、JSON/Markdown レポートを書き出す。
    afterAll(() => {
      if (SKIP || snapshot.runs.length === 0) return;

      console.log('\n[daemon-startup] ---- summary ----');
      console.log(
        `  External command -> listening: ${formatPercentiles(
          snapshot.externalCommandToListening,
        )}`,
      );
      console.log(
        `  process -> listening:          ${formatPercentiles(
          snapshot.processToListen,
        )}`,
      );
      console.log(
        `  runQwenServe -> listening:     ${formatPercentiles(
          snapshot.runQwenServeToListen,
        )}`,
      );
      console.log('[daemon-startup] ---- end summary ----\n');

      writeSnapshotArtifacts(
        OUTPUT_DIR,
        'daemon-startup-benchmark',
        snapshot,
        renderMarkdown(snapshot),
        'daemon-startup',
      );
    });
  },
);

// 【補足】snapshot を Markdown レポートに変換する（ヘッダー、サマリー、各回の表、計測範囲の説明）。
function renderMarkdown(s: StartupBenchmarkSnapshot): string {
  const lines = [
    '# qwen serve daemon startup benchmark',
    '',
    `Captured: ${s.capturedAt}`,
    `Git: ${s.gitCommit ?? 'unknown'}`,
    `Platform: ${s.platform.os}/${s.platform.arch} node=${s.platform.nodeVersion}`,
    `CLI: ${s.cliBin}`,
    `Iterations: ${s.config.iterations}  Warmup: ${s.config.warmupIterations}`,
    '',
    `> ${s.notes.join(' ')}`,
    '',
    '## Summary',
    '',
    `- External command -> listening: ${formatPercentiles(
      s.externalCommandToListening,
    )}`,
    `- process -> listening: ${formatPercentiles(s.processToListen)}`,
    `- runQwenServe -> listening: ${formatPercentiles(s.runQwenServeToListen)}`,
    '',
    '## Runs',
    '',
    '| Iteration | Measured | External wall | processToListen | runQwenServeToListen | Preheat |',
    '|---:|:---:|---:|---:|---:|---|',
  ];

  for (const run of s.runs) {
    lines.push(
      `| ${run.iteration} | ${run.measured ? 'yes' : 'warmup'} | ` +
        `${run.externalCommandToListeningMs}ms | ${run.processToListenMs}ms | ` +
        `${run.runQwenServeToListenMs}ms | ${run.preheatStatus} |`,
    );
  }

  lines.push(
    '',
    '## Scope',
    '',
    'This benchmark stops at the stdout listening line and does not create a daemon session. It records the preheat state visible at listen time, but preheat completion is not part of the primary metric. Use `qwen-daemon-vs-cli-benchmark.test.ts` for first-session, memory, and prompt metrics.',
    '',
  );
  return lines.join('\n');
}
