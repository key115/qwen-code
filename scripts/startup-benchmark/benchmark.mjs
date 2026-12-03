#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Interleaved A/B wall-clock benchmark of fresh startup, for manual runs:
//   J1  launch until a typed key shows in the input box
//   J3  launch until the first visible glyph
//   J2  `qwen -p` launch until its first model request
//   M1  process-tree RSS when the prompt is typeable (peak RSS for `-p`)
//   S1  whether the screen changes after the prompt is typeable
//
//   node scripts/startup-benchmark/benchmark.mjs \
//     --base /tmp/base/dist/cli-entry.js --head /tmp/head/dist/cli-entry.js
//
// Lay both builds out at the same path depth; each keeps its own compile
// cache unless --cold. `--credentials settings|dotenv` moves the model key
// and URL from the shell into the settings file or `~/.qwen/.env`. Linux only
// (RSS comes from /proc). See
// docs/design/2026-09-25-startup-benchmark-harness.md.
//
// 日本語
// 新規起動（fresh startup）の実時間（wall-clock）を、base と head を交互に（interleaved）走らせて
// A/B 比較する手動実行用ベンチマーク:
//   J1  起動から、入力欄に打ったキーが表示されるまで
//   J3  起動から、最初に何か文字（glyph）が表示されるまで
//   J2  `qwen -p` の起動から、最初のモデルリクエストが届くまで
//   M1  プロンプトが入力可能になった時点のプロセスツリーの RSS（`-p` ではピーク RSS）
//   S1  プロンプトが入力可能になった後に画面が変化するか（ちらつき・再描画の検出）
//
// 両ビルドは同じパスの深さに配置すること。--cold を付けない限り、それぞれ自分専用の
// コンパイルキャッシュを保つ。`--credentials settings|dotenv` を付けると、モデルのキーと URL を
// シェルの環境変数から設定ファイル、または `~/.qwen/.env` に移して測る。Linux 専用
// （RSS を /proc から読むため）。詳細は docs/design/2026-09-25-startup-benchmark-harness.md。
//
// 【補足】このファイルの役割: 上記ベンチマークのドライバー（CLI 引数解析・実行順制御・集計表示）。
// 実際の計測処理（擬似 PTY での対話起動、偽モデルサーバー、分位点計算など）は ./lib.mjs にある。
// 処理の流れ:
// 1. 偽のモデルサーバーを起動し、一時ディレクトリを用意する。
// 2. モードごとにウォームアップ実行 → pairs 回の「base と head のペア実行」。順番の偏り
//    （後に走る方がディスクキャッシュで有利など）を打ち消すため、偶数回目と奇数回目で順序を入れ替える。
// 3. 指標ごとに p50/p75 と「ペアごとの差分の中央値」「head が速かった回数」を集計して表示する。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  CREDENTIAL_SOURCES,
  makeRunEnvironment,
  quantiles,
  runHeadless,
  runInteractive,
  startModelServer,
} from './lib.mjs';

const { values: options } = parseArgs({
  options: {
    base: { type: 'string' },
    head: { type: 'string' },
    pairs: { type: 'string', default: '20' },
    warmup: { type: 'string', default: '2' },
    mode: { type: 'string', default: 'both' },
    cold: { type: 'boolean', default: false },
    'silent-terminal': { type: 'boolean', default: false },
    credentials: { type: 'string', default: 'shell' },
    json: { type: 'string' },
  },
});
if (
  !options.base ||
  !options.head ||
  !CREDENTIAL_SOURCES.includes(options.credentials)
) {
  console.error(
    'Usage: benchmark.mjs --base <cli-entry.js> --head <cli-entry.js> [--pairs N] [--mode interactive|headless|both] [--cold] [--silent-terminal] [--credentials shell|settings|dotenv] [--json file]',
  );
  process.exit(2);
}

// 【補足】base = 比較元（変更前）、head = 比較対象（変更後）のビルドのエントリファイル。
// cacheDirs は Node のコンパイルキャッシュを置く一時ディレクトリで、ビルドごとに分ける。
const builds = {
  base: path.resolve(options.base),
  head: path.resolve(options.head),
};
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-startup-bench-'));
const cacheDirs = {
  base: path.join(root, 'cache-base'),
  head: path.join(root, 'cache-head'),
};
const modelServer = await startModelServer();
const modes =
  options.mode === 'both' ? ['interactive', 'headless'] : [options.mode];

// 【補足】指定ビルドを指定モードで 1 回起動して計測結果を返す。毎回 makeRunEnvironment で
// 独立した HOME・作業ディレクトリを作り、前回の実行の状態が混ざらないようにする。
// headless は `-p 'say hi'` で 1 回だけモデルに問い合わせる非対話モード。
async function runOnce(build, mode) {
  const run = makeRunEnvironment({
    root,
    modelServer,
    tmpDir: options.cold ? undefined : cacheDirs[build],
    credentials: options.credentials,
  });
  const args = [
    builds[build],
    ...(mode === 'headless' ? ['-p', 'say hi'] : []),
  ];
  if (mode === 'interactive') {
    return runInteractive({
      command: process.execPath,
      args,
      cwd: run.cwd,
      env: run.env,
      answerQueries: !options['silent-terminal'],
    });
  }
  const r = await runHeadless({
    command: process.execPath,
    args,
    cwd: run.cwd,
    env: run.env,
    modelServer,
    runId: run.runId,
  });
  if (r.exitCode !== 0)
    throw new Error(`${build}: qwen -p exited with ${r.exitCode}`);
  return r;
}

// 【補足】モードごとに集計する指標名（lib.mjs の runInteractive / runHeadless の戻り値のキー）。
// ttiMs = 入力可能になるまで（J1）、firstContentMs = 最初の表示まで（J3）、
// firstRequestMs = 最初のモデルリクエストまで（J2）、rssMb / peakRssMb = メモリ（M1）。
const metrics = {
  interactive: ['ttiMs', 'firstContentMs', 'rssMb'],
  headless: ['firstRequestMs', 'totalMs', 'peakRssMb'],
};
const report = {};
try {
  for (const mode of modes) {
    for (let i = 0; i < Number(options.warmup); i++) {
      for (const build of ['base', 'head']) await runOnce(build, mode);
    }
    const pairs = [];
    for (let i = 0; i < Number(options.pairs); i++) {
      const order = i % 2 === 0 ? ['base', 'head'] : ['head', 'base'];
      const pair = {};
      for (const build of order) pair[build] = await runOnce(build, mode);
      pairs.push(pair);
      process.stderr.write(`${mode} pair ${i + 1}/${options.pairs}\r`);
    }
    process.stderr.write('\n');
    report[mode] = { pairs };
    for (const metric of metrics[mode]) {
      const deltas = pairs.map((p) => p.head[metric] - p.base[metric]);
      report[mode][metric] = {
        base: quantiles(pairs.map((p) => p.base[metric])),
        head: quantiles(pairs.map((p) => p.head[metric])),
        pairedMedianDelta: quantiles(deltas).p50,
        headWins: deltas.filter((d) => d < 0).length,
      };
    }
    if (mode === 'interactive') {
      report[mode].screenChanged = {
        base: pairs.filter((p) => p.base.screenChanged).length,
        head: pairs.filter((p) => p.head.screenChanged).length,
      };
    }
  }
} finally {
  await modelServer.close();
  fs.rmSync(root, { recursive: true, force: true });
}

// 【補足】以下は結果の表形式出力。paired Δ が負なら head の方が速い／小さい。
const fmt = (v, metric) =>
  metric.endsWith('Mb') ? `${v.toFixed(0)} MB` : `${v.toFixed(0)} ms`;
for (const mode of modes) {
  console.log(
    `\n${mode} (${options.pairs} pairs, credentials: ${options.credentials})`,
  );
  console.log(
    'metric            base p50/p75        head p50/p75        paired Δ   head won',
  );
  for (const metric of metrics[mode]) {
    const r = report[mode][metric];
    console.log(
      `${metric.padEnd(16)}  ${`${fmt(r.base.p50, metric)} / ${fmt(r.base.p75, metric)}`.padEnd(18)}  ${`${fmt(r.head.p50, metric)} / ${fmt(r.head.p75, metric)}`.padEnd(18)}  ${fmt(r.pairedMedianDelta, metric).padStart(8)}   ${r.headWins}/${options.pairs}`,
    );
  }
  if (report[mode].screenChanged) {
    console.log(
      `screen changed after the prompt: base ${report[mode].screenChanged.base}/${options.pairs}, head ${report[mode].screenChanged.head}/${options.pairs}`,
    );
  }
}
if (options.json)
  fs.writeFileSync(
    options.json,
    JSON.stringify({ builds, options, report }, null, 2),
  );
