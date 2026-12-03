/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { buildSync } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: exitOrKill.ts の exitOrKill()（process.exit() が終了リスナー内の例外等で
// 失敗したときの最終手段。cleanup.ts から呼ばれる）を、本物の別プロセス・ワーカースレッドで検証する結合テスト。
// 重要な仕様:
//   - Worker スレッド上で CLI が動く場合（デスクトップアプリ等に組み込まれたとき）、ホストと PID を共有するので
//     SIGKILL を使わず、process.exit() の再試行 → signal-exit のフック解除 → 再度 exit で終了する
//     （ホストのプロセスまで巻き添えで殺さない）。
//   - メインスレッドでは診断ログを書いてから自分に SIGKILL を送る。
//   - 失敗内容は JSON 1 行ずつログに書き、機密情報は伏せ字にし、長さを制限する。
// テスト内の `...` で囲まれたコードは子プロセス/ワーカーで実行する JavaScript の文字列であり、
// その中の // も文字列の一部（コメントではない）なので注意。

describe('exitOrKill runtime isolation', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'worker-exit-'));
  const runtime = path.join(dir, 'exit.cjs');

  beforeAll(() => {
    // 【補足】esbuild で exitOrKill.ts と依存（伏せ字処理 redactSecrets、signal-exit の onExit）を
    // 1 つの CommonJS ファイル（exit.cjs）にまとめる。子プロセスから require() で直接読み込めるようにするため。
    buildSync({
      stdin: {
        contents: `
          import { exitOrKill as exit } from './exitOrKill.js';
          import { redactSecrets } from '../../../core/src/utils/diagnosticRedaction.js';
          export { onExit } from 'signal-exit';
          export const exitOrKill = (code, getPath) => exit(code, getPath, redactSecrets);
        `,
        resolveDir: fileURLToPath(new URL('.', import.meta.url)),
        loader: 'ts',
      },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile: runtime,
    });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  // 【補足】ホスト用スクリプト（host.cjs）を書き出して別プロセスで起動し、その中で Worker スレッドを作って
  // setup（終了リスナーの登録など）→ exitOrKill(7, ...) を実行させるヘルパー。
  // 検証すること: ホストプロセスは生き残り（'host survived:7' を出力して終了コード 0）、
  // Worker は終了コード 7 で終わる。CLI_TEST_ELECTRON_PATH があれば Electron 上でも同じことを確認する。
  // readLog=true なら、exitOrKill が書いた JSON Lines 形式のログを読んで返す。
  function runWorker(setup: string, log: string, readLog = true) {
    const worker = `
      const { exitOrKill, onExit } = require(${JSON.stringify(runtime)});
      ${setup}
      setInterval(() => {}, 1000);
      exitOrKill(7, () => ${JSON.stringify(log)});
    `;
    const electron = process.env['CLI_TEST_ELECTRON_PATH'];
    const host = `
      const { Worker } = require('node:worker_threads');
      const app = ${electron ? "require('electron').app" : 'null'};
      if (app) app.setPath('userData', ${JSON.stringify(path.join(dir, 'electron-data'))});
      const worker = new Worker(${JSON.stringify(worker)}, { eval: true, stderr: true });
      worker.stderr.on('data', data => console.log('worker stderr:' + data));
      const timer = setTimeout(() => { console.log('worker timed out'); worker.terminate(); }, 3000);
      worker.on('error', error => console.log('worker error:' + error));
      worker.on('exit', code => {
        clearTimeout(timer);
        console.log('host survived:' + code);
        if (app) app.exit(0);
      });
    `;
    const hostPath = path.join(dir, 'host.cjs');
    writeFileSync(hostPath, host);
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production' };
    delete env['ELECTRON_RUN_AS_NODE'];
    const result = spawnSync(electron || process.execPath, [hostPath], {
      encoding: 'utf8',
      timeout: 15000,
      env,
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('host survived:7');
    // Electron's native helper processes may emit startup/shutdown messages.
    // Worker errors and stderr are captured separately above and fail stdout.
    // Electron のネイティブの補助プロセスは起動や終了時にメッセージを出すことがある。
    // Worker のエラーと標準エラー出力は上で別途記録する。標準出力は検証失敗として扱う。
    // 【補足】上の訳の補足: Worker のエラーや標準エラー出力は console.log で標準出力に転記しているので、
    // 発生すれば標準出力の一致検証（'host survived:7'）が失敗して検出できる、という意味。
    if (!electron) expect(result.stderr).toBe('');
    if (!readLog) return [];
    return readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  }

  it('exits after ordinary and signal-exit callbacks both throw and records both failures', () => {
    // 【補足】通常の 'exit' リスナーと signal-exit のコールバックの両方が例外を投げても終了でき、
    // 1 回目（ordinaryCleanup）と 2 回目（signalCleanup。フック解除して再試行）の失敗が両方記録される。
    const records = runWorker(
      `
      onExit(function signalCleanup() { throw new Error('second failure'); });
      process.on('exit', function ordinaryCleanup() { throw new Error('first failure'); });
    `,
      path.join(dir, 'double.log'),
    );
    expect(records).toHaveLength(2);
    expect(records[0].errorStack).toContain('ordinaryCleanup');
    expect(records[1]).toMatchObject({
      attempt: 2,
      action: 'unload_exit_hooks_and_retry_worker_exit',
    });
    expect(records[1].errorStack).toContain('signalCleanup');
  });

  it('retains base diagnostics and readable fields when error getters throw', () => {
    // 【補足】例外オブジェクトの name / code / stack のゲッター自体が例外を投げる悪意ある/壊れたエラーでも、
    // ログ記録処理が失敗せず、読めなかった項目名（unreadableErrorFields）と読めた項目を記録することを確認。
    const records = runWorker(
      `
      onExit(() => {
        const error = Object.assign(new Error('second failure'), { code: 'EIO' });
        Object.defineProperty(error, 'stack', { get() { throw new Error('bad stack'); } });
        throw error;
      });
      process.on('exit', function getterCleanup() {
        const error = new Error('first failure');
        // Materialize the lazy stack before installing a throwing name getter.
        Object.defineProperty(error, 'stack', { value: error.stack });
        for (const field of ['name', 'code']) {
          Object.defineProperty(error, field, { get() { throw new Error('bad field'); } });
        }
        throw error;
      });
    `,
      path.join(dir, 'getters.log'),
    );
    expect(records).toHaveLength(2);
    for (const record of records) {
      expect(record).toMatchObject({
        event: 'process_exit_failed',
        exitCode: 7,
        isMainThread: false,
      });
      expect(record.pid).toBeGreaterThan(0);
    }
    expect(records[0].unreadableErrorFields).toEqual(['name', 'code']);
    expect(records[0].errorStack).toContain('getterCleanup');
    expect(records[1]).toMatchObject({
      unreadableErrorFields: ['stack'],
      errorName: 'Error',
      errorCode: 'EIO',
    });
  });

  it('redacts and bounds error fields while preserving callsites after a long message', () => {
    // 【補足】メッセージ・name・code・スタックに含まれる password= / Bearer / token= などの機密情報が
    // ログに残らず（REDACTED に置換）、スタックは 2000 文字以内に切り詰めつつ、長いメッセージの後ろにある
    // 呼び出し元（secretCleanup / injected）の情報は残ることを確認する。
    // String.raw`...` はエスケープ（\n 等）を解釈しない生のテンプレート文字列。
    const records = runWorker(
      String.raw`
      process.on('exit', function secretCleanup() {
        const error = new Error('x'.repeat(5000) + ' password=message-secret');
        error.name = 'Bearer name-secret';
        error.code = 'token=code-secret';
        error.stack += '\n    at injected (fixture.js?token=stack-secret:1:1)\n    at ' + 'x'.repeat(5000);
        throw error;
      });
    `,
      path.join(dir, 'redacted.log'),
    );
    const serialized = JSON.stringify(records);
    for (const secret of [
      'message-secret',
      'name-secret',
      'code-secret',
      'stack-secret',
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(records[0].errorStack).toContain('secretCleanup');
    expect(records[0].errorStack).toContain('injected');
    expect(records[0].errorStack.length).toBeLessThanOrEqual(2000);
    expect(records[0].errorName).toContain('REDACTED');
    expect(records[0].errorCode).toContain('REDACTED');
  });

  it('keeps the main-thread kill fallback and writes diagnostics before it', () => {
    // 【補足】メインスレッドで process.exit が EIO（端末が閉じた等）で失敗した場合、診断ログを書いてから
    // 自分自身に SIGKILL を送ることを確認する。子プロセス内で process.kill を差し替えて、実際には殺さずに
    // 呼ばれたことだけを出力させている（Windows でも検証できるように）。
    const log = path.join(dir, 'main-exit.log');
    const result = spawnSync(
      process.execPath,
      [
        '-e',
        `
      const { exitOrKill } = require(${JSON.stringify(runtime)});
      process.exit = () => { throw Object.assign(new Error('TTY closed'), { code: 'EIO' }); };
      // Observe the destructive fallback in this disposable child. Exit normally
      // after checking the signal so this assertion also works on Windows.
      process.kill = (pid, signal) => {
        if (pid !== process.pid || signal !== 'SIGKILL') throw new Error('wrong kill target');
        console.log('main kill fallback');
      };
      exitOrKill(7, () => ${JSON.stringify(log)});
    `,
      ],
      {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, NODE_ENV: 'production' },
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('main kill fallback');
    expect(JSON.parse(readFileSync(log, 'utf8'))).toMatchObject({
      isMainThread: true,
      threadId: 0,
      action: 'kill_process',
      exitCode: 7,
      errorCode: 'EIO',
    });
  });

  // 【補足】終了リスナーが例外を投げてもホストは生き残り終了コード 7 が保たれることを、
  // ログ書き込みが成功する場合と失敗する場合（ログのパスにディレクトリを指定）の両方で確認する。
  // ログが書けなくても終了処理自体は完了しなければならない。
  it.each([false, true])(
    'preserves the host and exit code after an exit callback throws (log failure: %s)',
    (logFails) => {
      const log = logFails ? dir : path.join(dir, 'logs/exit.log');
      const records = runWorker(
        "process.once('exit', () => { throw new Error('exit callback failed'); });",
        log,
        !logFails,
      );
      if (!logFails) {
        expect(records[0]).toMatchObject({
          event: 'process_exit_failed',
          isMainThread: false,
          exitCode: 7,
          action: 'retry_worker_exit',
          errorName: 'Error',
        });
        expect(records[0].threadId).toBeGreaterThan(0);
        expect(records[0].pid).toBeGreaterThan(0);
      }
    },
  );
});
