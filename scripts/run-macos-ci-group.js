/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: macOS 上の CI テストを「グループ」単位に分けて実行するランナー。
// .github/workflows/ci.yml の macOS ジョブから
// `node scripts/run-macos-ci-group.js "$MACOS_TEST_GROUP" "$MACOS_TEST_SHARD"` として呼ばれる。
// テストは scripts/tests/macos-ci-groups.test.js（spawn を差し替えて実行コマンドを検証）。

// 【補足】group に応じて実行する npm スクリプトを切り替え、終了コード（0 = 成功）を返す。
//   - 'cli' / 'core': そのパッケージの test:ci を `--shard=<shard>`（例: 1/3）で分割実行
//   - 'scripts': スタンドアロンランタイムのテストと scripts のユニットテストを両方実行
//   - 'rest': cli/core 以外で test:ci を持つ全ワークスペースをまとめて実行
//   - それ以外: 設定ミスとして例外を投げる
// spawn 引数はテストでモックに差し替えるための依存性注入（DI）。既定値は本物の spawnSync。
// 'scripts' 以外はメモリ不足対策として Node のヒープ上限を 3GB（--max-old-space-size=3072）に上げる。
export function runMacOsGroup(group, shard, spawn = spawnSync) {
  const options = {
    stdio: 'inherit',
    env:
      group === 'scripts'
        ? process.env
        : { ...process.env, NODE_OPTIONS: '--max-old-space-size=3072' },
  };
  const run = (args) => spawn('npm', args, options).status ?? 1;

  if (group === 'cli' || group === 'core') {
    return run([
      'run',
      'test:ci',
      `--workspace=packages/${group}`,
      '--',
      `--shard=${shard}`,
    ]);
  }
  if (group === 'scripts') {
    const standalone = run(['run', 'test:standalone:runtimes:ci']);
    const scripts = run(['run', 'test:scripts:unit']);
    // 【補足】片方が失敗しても両方を実行してから、最初に失敗した方の終了コードを返す（0 は falsy）。
    return standalone || scripts;
  }
  if (group !== 'rest') {
    throw new Error(`Unknown macOS test group: ${group}`);
  }

  // 【補足】'rest' グループ: `npm pkg get scripts.test:ci --workspaces --json` で各ワークスペースの
  // test:ci スクリプト定義を取得し、定義があるもののうち CLI 本体（@qwen-code/qwen-code）と
  // core（@qwen-code/qwen-code-core）を除いたものを `--workspace=<name>` 引数に変換して一括実行する。
  // 新しいパッケージを追加しても、このファイルを修正せずに自動で macOS CI の対象になる。
  const metadata = spawn(
    'npm',
    ['pkg', 'get', 'scripts.test:ci', '--workspaces', '--json'],
    { encoding: 'utf8' },
  );
  if (metadata.status !== 0) return metadata.status ?? 1;
  const workspaces = Object.entries(JSON.parse(metadata.stdout))
    .filter(
      ([name, script]) =>
        typeof script === 'string' &&
        name !== '@qwen-code/qwen-code' &&
        name !== '@qwen-code/qwen-code-core',
    )
    .map(([name]) => `--workspace=${name}`);
  if (workspaces.length === 0) {
    throw new Error('No remaining workspace test suites were discovered');
  }
  return run(['run', 'test:ci', ...workspaces]);
}

// 【補足】直接実行されたときだけ動かす（テストから import された場合は実行しない）。
// process.exit() ではなく exitCode を設定し、出力の flush を待ってから自然終了させる。
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = runMacOsGroup(process.argv[2], process.argv[3]);
}
