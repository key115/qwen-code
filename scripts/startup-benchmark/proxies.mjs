#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Startup proxies for one build, which move only when the process chain or
// the module graph loaded at startup changes:
//   D1  Node processes started before the prompt is typeable (and for `-p`,
//       before it exits)
//   D2  bytes of JavaScript those processes opened
//
//   node scripts/startup-benchmark/proxies.mjs [--entry <cli-entry.js>] [--runs N] \
//     [--credentials shell|settings|dotenv]
//
// `--credentials settings|dotenv` moves the model key and URL from the shell
// into the settings file or `~/.qwen/.env`. Linux only: it needs strace. See
// docs/design/2026-09-25-startup-benchmark-harness.md.
//
// 日本語
// 1 つのビルドに対する起動の代理指標（proxy）。プロセスの連鎖、または起動時に読み込む
// モジュールグラフが変わったときだけ値が動く（実時間より揺らぎが少ない）:
//   D1  プロンプトが入力可能になるまでに（`-p` では終了までに）起動した Node プロセス数
//   D2  それらのプロセスが開いた JavaScript のバイト数
//
// `--credentials settings|dotenv` はモデルのキーと URL をシェルから設定ファイル、または
// `~/.qwen/.env` に移す。Linux 専用: strace が必要。docs/design/2026-09-25-startup-benchmark-harness.md 参照。
//
// 【補足】このファイルの役割: strace（システムコールトレーサー）で execve（プロセス起動）と
// openat（ファイルオープン）を記録しながら CLI を起動し、lib.mjs の parseStrace で D1/D2 を数える。
// 対話モードではプロンプトが入力可能になった時刻（ttiEpochMs）以降の記録を除外する。
// テストは scripts/tests/startup-benchmark.test.js。

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  CREDENTIAL_SOURCES,
  makeRunEnvironment,
  parseStrace,
  quantiles,
  runHeadless,
  runInteractive,
  startModelServer,
} from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: options } = parseArgs({
  options: {
    entry: { type: 'string', default: path.join(here, '..', 'cli-entry.js') },
    runs: { type: 'string', default: '3' },
    credentials: { type: 'string', default: 'shell' },
  },
});
if (!CREDENTIAL_SOURCES.includes(options.credentials)) {
  console.error('--credentials must be shell, settings or dotenv');
  process.exit(2);
}

// Containers can ship strace without the right to trace, so try it once.
// （コンテナには strace が入っていてもトレース権限（ptrace）がない場合があるので、一度試しに実行する）
try {
  execFileSync(
    'strace',
    ['-qq', '-o', os.devNull, process.execPath, '-e', '0'],
    { stdio: 'ignore', timeout: 30_000 },
  );
} catch {
  console.error('startup proxies need Linux with a working strace');
  process.exit(1);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-startup-proxies-'));
const modelServer = await startModelServer();
const entry = path.resolve(options.entry);
const results = { interactive: [], headless: [] };
try {
  for (let i = 0; i < Number(options.runs); i++) {
    for (const mode of ['interactive', 'headless']) {
      const run = makeRunEnvironment({
        root,
        modelServer,
        credentials: options.credentials,
      });
      // 【補足】strace の引数: -f 子プロセスも追跡、-qq 付加メッセージ抑制、-ttt エポック秒の
      // タイムスタンプ、execve/openat のみ記録、シグナルは記録しない、-o で出力先ファイル指定。
      const trace = path.join(run.dir, 'strace.txt');
      const args = [
        '-f',
        '-qq',
        '-ttt',
        '-e',
        'trace=execve,openat',
        '-e',
        'signal=none',
        '-o',
        trace,
        process.execPath,
        entry,
        ...(mode === 'headless' ? ['-p', 'say hi'] : []),
      ];
      let cutoff = Infinity;
      if (mode === 'interactive') {
        const r = await runInteractive({
          command: 'strace',
          args,
          cwd: run.cwd,
          env: run.env,
          observeMs: 0,
        });
        cutoff = r.ttiEpochMs;
      } else {
        const r = await runHeadless({
          command: 'strace',
          args,
          cwd: run.cwd,
          env: run.env,
          modelServer,
          runId: run.runId,
        });
        if (r.exitCode !== 0) {
          throw new Error(`qwen -p exited with ${r.exitCode}`);
        }
      }
      results[mode].push(parseStrace(fs.readFileSync(trace, 'utf8'), cutoff));
    }
  }
} finally {
  await modelServer.close();
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`credentials: ${options.credentials}`);
for (const mode of ['interactive', 'headless']) {
  const counts = results[mode].map((r) => r.nodeProcesses);
  const megabytes = (
    quantiles(results[mode].map((r) => r.jsBytes)).p50 / 1e6
  ).toFixed(1);
  console.log(
    `${mode.padEnd(11)}  Node processes: ${counts.join(', ')}  JS loaded (median): ${megabytes} MB`,
  );
}
