#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law_or_agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// （上記は Apache License 2.0 のライセンス表記）

// 【補足】このファイルの役割: `npm start`（および `npm run debug`）で開発中の CLI を起動するランチャー。
// 1. scripts/check-build-status.js でビルドが古くないか確認し、警告を一時ファイルに書かせる。
// 2. scripts/sandbox_command.js でサンドボックス利用の有無を調べ、DEBUG 時の --inspect-brk の付け方を決める。
// 3. `node packages/cli ...引数` を子プロセスとして起動し、終了コード／シグナルを親に引き継ぐ。
// ビルド済みの packages/cli を使う点が、TypeScript ソースを tsx で直接動かす scripts/dev.js との違い。
// テストは scripts/tests/start.test.js。

import { spawn, execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, rmSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'));
const startupWarningsFile = join(
  tmpdir(),
  `qwen-code-warnings-${process.pid}-${randomUUID()}.txt`,
);

// 【補足】子プロセス（CLI 本体）に渡す環境変数。CLI_VERSION はバージョン表示用、
// QWEN_CODE_WARNINGS_FILE は起動時警告の受け渡し用ファイル（プロセス ID + UUID で一意化）。
const env = {
  ...process.env,
  CLI_VERSION: pkg.version,
  DEV: 'true',
  QWEN_CODE_WARNINGS_FILE: startupWarningsFile,
  // The entry a `qwen …` subprocess should call to reach THIS build. This
  // launcher runs `node packages/cli` directly — no bin wrapper in the chain, so
  // nothing else publishes it, and a /review run from `npm start` would fall
  // back to whatever `qwen` PATH resolves to. Assignment, not `||=`, for the
  // same reason as scripts/dev.js: an inherited value is another session's CLI.
  //
  // 日本語
  // `qwen …` のサブプロセスがこのビルドに到達するために呼ぶべきエントリ。このランチャーは
  // `node packages/cli` を直接実行する — 間に bin ラッパーがないので他に公開する者がおらず、
  // 未設定だと `npm start` から実行した /review が PATH 上の別の `qwen` にフォールバックしてしまう。
  // `||=` ではなく代入にしているのは scripts/dev.js と同じ理由: 継承された値は別セッションの CLI だから。
  QWEN_CODE_CLI: fileURLToPath(import.meta.url),
};

// check build status, write warnings to file for app to display if needed
// （ビルド状態を確認し、必要ならアプリが表示する警告をファイルに書き出す）
execSync('node ./scripts/check-build-status.js', {
  stdio: 'inherit',
  cwd: root,
  env,
});

// 【補足】--expose-gc で global.gc() を使えるようにする（メモリ管理のため CLI 側で使用【推測】）。
// sandbox_command.js が終了コード 1（サンドボックスなし）なら execSync が例外を投げるので無視し、
// sandboxCommand は undefined のままになる。
const nodeArgs = ['--expose-gc'];
let sandboxCommand = undefined;
try {
  sandboxCommand = execSync('node scripts/sandbox_command.js', {
    cwd: root,
  })
    .toString()
    .trim();
} catch {
  // ignore
  // （無視する）
}
// if debugging is enabled and sandboxing is disabled, use --inspect-brk flag
// note with sandboxing this flag is passed to the binary inside the sandbox
// inside sandbox SANDBOX should be set and sandbox_command.js should fail
//
// 日本語
// デバッグ有効かつサンドボックス無効なら --inspect-brk フラグを使う。
// サンドボックス利用時はこのフラグがサンドボックス内のバイナリに渡される点に注意。
// サンドボックス内では SANDBOX が設定され、sandbox_command.js は失敗するはず。
// 【補足】サンドボックス（コンテナ）内では外部のデバッガから接続できるよう 0.0.0.0 で待ち受ける。
if (process.env.DEBUG && !sandboxCommand) {
  if (process.env.SANDBOX) {
    const port = process.env.DEBUG_PORT || '9229';
    nodeArgs.push(`--inspect-brk=0.0.0.0:${port}`);
  } else {
    nodeArgs.push('--inspect-brk');
  }
}

nodeArgs.push(join(root, 'packages', 'cli'));
nodeArgs.push(...process.argv.slice(2));

if (process.env.DEBUG) {
  // If this is not set, the debugger will pause on the outer process rather
  // than the relaunched process making it harder to debug.
  // （これを設定しないと、デバッガが再起動後のプロセスではなく外側のプロセスで停止し、
  // デバッグしにくくなる。CLI はメモリ設定等のため自分自身を再起動することがある）
  env.QWEN_CODE_NO_RELAUNCH = 'true';
}
// Use process.cwd() to inherit the working directory from launch.json cwd setting
// This allows debugging from a specific directory (e.g., .todo)
// （process.cwd() を使い、launch.json の cwd 設定から作業ディレクトリを継承する。
// これにより特定のディレクトリ（例: .todo）からデバッグできる。QWEN_WORKING_DIR で上書き可）
const workingDir = process.env.QWEN_WORKING_DIR || process.cwd();
const child = spawn('node', nodeArgs, {
  stdio: 'inherit',
  env,
  cwd: workingDir,
});

child.on('close', (code, signal) => {
  try {
    rmSync(startupWarningsFile, { force: true });
  } catch {
    // The checker or startup warnings consumer may already have removed it.
    // （チェッカーや起動時警告の利用側が既に削除している場合があるので、失敗は無視する）
  }

  // Same contract as scripts/dev.js: this launcher is a QWEN_CODE_CLI entry, and
  // a signal-killed child (`code === null`) must not exit 0 — `process.exit(null)`
  // coerces to success. Re-raise the signal; fall back to a non-zero exit.
  //
  // 日本語
  // scripts/dev.js と同じ約束事: このランチャーは QWEN_CODE_CLI のエントリなので、シグナルで
  // 殺された子プロセス（`code === null`）で終了コード 0 にしてはならない — `process.exit(null)` は
  // 成功扱いに変換されてしまう。同じシグナルを自分自身に送り直し、失敗したら非 0 で終了する。
  if (signal) {
    try {
      process.kill(process.pid, signal);
      return;
    } catch {
      process.exit(1);
    }
  }
  process.exit(code ?? 1);
});
