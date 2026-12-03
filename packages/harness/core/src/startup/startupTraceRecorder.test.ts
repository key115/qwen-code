/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENV_STARTUP_TRACE } from '../config/brand.js';
import {
  markStartupMilestone,
  resetStartupMilestonesForTesting,
} from '../utils/startupTrace.js';
import {
  installStartupTraceRecorder,
  STARTUP_TRACE_FILE_NAME,
  type StartupTraceFile,
  type StartupTraceRecorder,
} from './startupTraceRecorder.js';

// 【補足】このファイルの役割: 起動トレース記録器（StartupTraceRecorder）のテスト。
// 環境変数 ENV_STARTUP_TRACE が '1' のときだけ、Node の performance タイムライン（mark / measure）と
// 起動マイルストーン（初回描画、最初のターン準備完了など）時点のメモリ使用量を集め、
// startup-trace.json としてファイルに書き出す。起動の遅さをローカルで分析するための開発者向け機能で、
// packages/harness/cli/src/startup/rootCommandHandler.ts から install される。

// 【補足】runLogger をモックし、実際のログファイルへの書き込みを防ぐ。getDebugLogPath が undefined を返すので、
// 出力先は各テストで outputDir（一時ディレクトリ）を明示する。
vi.mock('../utils/runLogger.js', () => ({
  runLogger: { log: vi.fn(), warn: vi.fn(), getDebugLogPath: vi.fn(() => undefined) },
}));

// 【補足】記録を有効にするための環境変数セット。process.env を汚さず、引数として渡す。
const enabled = { [ENV_STARTUP_TRACE]: '1' };

describe('startup trace recorder', () => {
  let dir: string;
  let recorder: StartupTraceRecorder | undefined;
  const traceFile = () => path.join(dir, STARTUP_TRACE_FILE_NAME);
  const readTrace = () =>
    JSON.parse(readFileSync(traceFile(), 'utf8')) as StartupTraceFile;

  // 【補足】テストごとに一時ディレクトリを作り、マイルストーンと performance のエントリーを初期化する。
  // performance のタイムラインはプロセス全体で共有されるため、消さないと前のテストの記録が混ざる。
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'startup-trace-'));
    resetStartupMilestonesForTesting();
    performance.clearMarks();
    performance.clearMeasures();
  });
  afterEach(() => {
    recorder?.dispose();
    recorder = undefined;
    resetStartupMilestonesForTesting();
    rmSync(dir, { recursive: true, force: true });
  });

  // 【補足】環境変数が未設定、または '1' 以外（'true' でも不可）のときは記録器を作らず undefined を返すこと。
  // 通常の起動では一切コストをかけないための仕様。
  it('is not installed unless the environment variable is 1', () => {
    expect(installStartupTraceRecorder({ mode: 'tui', flushOn: [], outputDir: dir }, {})).toBeUndefined();
    expect(
      installStartupTraceRecorder({ mode: 'tui', flushOn: [], outputDir: dir }, { [ENV_STARTUP_TRACE]: 'true' }),
    ).toBeUndefined();
  });

  // 【補足】次の 2 点を検証する:
  //   1. install より前に作られた mark（startup:early:start）も取り込む。
  //   2. その後 clearMarks() / clearMeasures() で消されたエントリーも失わない。
  //      別の StartupProfiler が出力後にエントリーを消すため、記録器は終わりに読み返すのではなく
  //      PerformanceObserver で作られた瞬間に控えている。
  // writeSync() は終了時（flushReason: 'exit'）の同期書き込みを想定した API。
  it('keeps marks created before install and entries later cleared by the profiler', () => {
    performance.mark('startup:early:start');
    recorder = installStartupTraceRecorder({ mode: 'headless', flushOn: [], outputDir: dir }, enabled)!;
    performance.mark('startup:load:start');
    performance.mark('startup:load:end');
    performance.measure('load', 'startup:load:start', 'startup:load:end');
    performance.clearMarks();
    performance.clearMeasures();
    recorder.writeSync();
    const trace = readTrace();
    expect(trace).toMatchObject({ version: 1, mode: 'headless', flushReason: 'exit', pid: process.pid });
    expect(trace.entries.map((e) => `${e.type}:${e.name}`)).toEqual(
      expect.arrayContaining(['mark:startup:early:start', 'mark:startup:load:start', 'measure:load']),
    );
    expect(trace.entries.find((e) => e.name === 'load')?.duration).toEqual(expect.any(Number));
  });

  // 【補足】マイルストーンごとにメモリ使用量を記録し、flushOn に指定したマイルストーン
  // （ここでは tui_first_turn_ready）に到達した時点でファイルを書き出すこと。
  // それより前の tui_first_frame ではまだファイルが無い。書き込みは非同期なので vi.waitFor で出現を待つ。
  it('captures memory at milestones and writes once a flush milestone is reached', async () => {
    recorder = installStartupTraceRecorder(
      { mode: 'tui', flushOn: ['tui_first_turn_ready'], outputDir: dir },
      enabled,
    )!;
    markStartupMilestone('tui_first_frame');
    expect(existsSync(traceFile())).toBe(false);
    markStartupMilestone('tui_first_turn_ready');
    await vi.waitFor(() => expect(existsSync(traceFile())).toBe(true));
    const trace = readTrace();
    expect(trace).toMatchObject({ flushReason: 'tui_first_turn_ready' });
    expect(Object.keys(trace.memory)).toEqual([
      'tui_first_frame',
      'tui_first_turn_ready',
    ]);
    expect(trace.entries.map((e) => e.name)).toContain(
      'qwen:milestone:tui_first_frame',
    );
  });

  // 【補足】dispose() 後はマイルストーンを観測せず、writeSync() してもファイルを書かないこと。
  // 記録器の後片付け後に余計なファイルやオブザーバーが残らないことの確認。
  it('stops observing after dispose', () => {
    recorder = installStartupTraceRecorder({ mode: 'daemon', flushOn: [], outputDir: dir }, enabled)!;
    recorder.dispose();
    markStartupMilestone('session_opened', 's1');
    recorder.writeSync();
    expect(existsSync(traceFile())).toBe(false);
    expect(recorder.snapshot('exit').memory).toEqual({});
  });
});
