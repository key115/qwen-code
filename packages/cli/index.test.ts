/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { transformSync } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: `qwen` コマンドの最上位エントリポイント `packages/cli/index.ts`
// （起動引数を見て CLI 本体かワーカーを動的 import するだけの薄いラッパー）のテスト。
// ラッパーを一時ディレクトリにコピーし、本物の Node.js 子プロセスとして起動して終了コードと出力を確認する。
// 検証したいのは主に「import 先が見つからない・評価中に例外が出る」といった起動失敗時に、
// Node の --unhandled-rejections の設定（throw / warn / none）に関係なく、必ず終了コード 1 で
// エラーを表示して終わること。設定次第で黙って終了コード 0 になったり、タイマー等が残って
// プロセスが終わらなかったりすると、利用者やスクリプトが失敗に気づけない。

// 【補足】index.ts を esbuild で TypeScript → JavaScript（ESM）に変換した文字列。
// 子プロセスの Node でそのまま実行できるよう、テスト開始時に 1 回だけ変換しておく。
// `new URL('./index.ts', import.meta.url)` はこのテストファイルからの相対パスを URL として解決する ESM の定石。
const wrapper = transformSync(
  readFileSync(new URL('./index.ts', import.meta.url), 'utf8'),
  { loader: 'ts', format: 'esm' },
).code;

// 【補足】describe.each で同じテスト群を 2 つの起動経路に対して実行する:
//   - 'CLI'    : 引数なし → src/cli.js の runCliEntryPoint() を呼ぶ通常経路
//   - 'worker' : --workspace-recovery-worker → src/serve/workspace-recovery-worker.js の経路
// module はラッパーが動的 import するファイル、entry はそこから呼ばれる関数名。
// テストでは module に偽のファイル（フィクスチャ）を書いて、成功・失敗を作り出す。
describe.each([
  { label: 'CLI', args: [], module: 'src/cli.js', entry: 'runCliEntryPoint' },
  {
    label: 'worker',
    args: ['--workspace-recovery-worker'],
    module: 'src/serve/workspace-recovery-worker.js',
    entry: 'runWorkspaceRecoveryWorker',
  },
])('$label wrapper startup', ({ label, args, module, entry }) => {
  let directory: string;

  // 【補足】テストごとに一時ディレクトリを作り、ESM として動くよう package.json（"type":"module"）と
  // 変換済みラッパー index.js を置く。src/ 以下の import 先はテストごとに書く（書かなければ「存在しない」状態）。
  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'qwen-wrapper-startup-'));
    mkdirSync(path.join(directory, 'src', 'serve'), { recursive: true });
    writeFileSync(path.join(directory, 'package.json'), '{"type":"module"}');
    writeFileSync(path.join(directory, 'index.js'), wrapper);
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  // 【補足】import 先のモジュールが存在しない場合。--unhandled-rejections の 3 モードすべてで、
  // 終了コード 1・標準出力は空・標準エラーに 'Cannot find module' が出ることを確認する。
  // 'warn' や 'none' モードでは、未処理の Promise 拒否は警告だけ／無視されるので、ラッパー自身の
  // catch で確実に終了させていなければ終了コード 0 になってしまう。
  // NODE_OPTIONS を空にするのは、テスト実行環境側の Node オプションが子プロセスに漏れないようにするため。
  it.each(['throw', 'warn', 'none'])(
    'fails a missing import under %s rejection handling',
    (mode) => {
      const result = spawnSync(
        process.execPath,
        [`--unhandled-rejections=${mode}`, 'index.js', ...args],
        {
          cwd: directory,
          env: { ...process.env, NODE_OPTIONS: '' },
          encoding: 'utf8',
          timeout: 5000,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Cannot find module');
    },
  );

  // 【補足】import 先は存在するが、読み込み（トップレベルの評価）中に例外を投げる場合も同様に失敗終了すること。
  it.each(['throw', 'warn', 'none'])(
    'fails module evaluation under %s rejection handling',
    (mode) => {
      writeFileSync(
        path.join(directory, module),
        "throw new Error('fixture module failed');",
      );
      const result = spawnSync(
        process.execPath,
        [`--unhandled-rejections=${mode}`, 'index.js', ...args],
        {
          cwd: directory,
          env: { ...process.env, NODE_OPTIONS: '' },
          encoding: 'utf8',
          timeout: 5000,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('fixture module failed');
    },
  );

  // 【補足】正常系: 起動引数に応じた正しいモジュールのエントリ関数が呼ばれ、終了コード 0 で終わること。
  // 偽のエントリ関数は label を標準出力に書くだけなので、stdout の値で「どちらが呼ばれたか」が分かる。
  it('runs the selected entry successfully', () => {
    writeFileSync(
      path.join(directory, module),
      `export async function ${entry}() { process.stdout.write('${label}'); }`,
    );
    const result = spawnSync(process.execPath, ['index.js', ...args], {
      cwd: directory,
      env: { ...process.env, NODE_OPTIONS: '' },
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(label);
    expect(result.stderr).toBe('');
  });

  // 【補足】失敗したモジュールが setInterval のような「生きているハンドル（active handle）」を残しても、
  // プロセスが終了すること。Node はハンドルが残っている間はイベントループが回り続けて終了しないため、
  // ラッパーが明示的に process.exit しないと 5 秒のタイムアウトまで固まってしまう。
  it('terminates failed module evaluation with active handles', () => {
    writeFileSync(
      path.join(directory, module),
      "setInterval(() => {}, 1000); throw new Error('fixture module failed');",
    );
    const result = spawnSync(process.execPath, ['index.js', ...args], {
      cwd: directory,
      env: { ...process.env, NODE_OPTIONS: '' },
      encoding: 'utf8',
      timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('fixture module failed');
  });
});
