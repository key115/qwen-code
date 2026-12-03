#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ローカルのファイル（リリース成果物、スクリーンショット等）を、
// Alibaba Cloud（Aliyun）のオブジェクトストレージ OSS へ ossutil コマンド経由で公開アップロードする CLI。
// 各ファイルは <prefix>/<ファイル名> のキーで public-read（誰でも読める）としてアップロードされ、
// 失敗時は指数バックオフで最大 3 回まで再試行する。
// 呼び出し元: .github/workflows/sync-release-to-oss.yml、sync-desktop-to-oss.yml、
// web-shell-visuals-publish.yml などの GitHub Actions。テストは scripts/tests/upload-aliyun-oss-assets.test.js。

import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fail, isMainModule, readOptionValue } from './release-script-utils.js';

// 【補足】最大試行回数、初回の待ち時間（2 秒 → 4 秒 と倍増）、1 回の試行のタイムアウトを指定する環境変数名。
const MAX_UPLOAD_ATTEMPTS = 3;
const INITIAL_BACKOFF_MS = 2000;
const ATTEMPT_TIMEOUT_ENV = 'OSS_UPLOAD_ATTEMPT_TIMEOUT_MS';

// 【補足】直接実行されたときだけ main() を動かす（テストから import した場合は動かない）。
// fail() は例外を投げるので、ここで捕まえてメッセージを出し終了コード 1 にする。
if (isMainModule(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

function main(argv) {
  const args = parseUploadArgs(argv);
  if (args.help) {
    printUsage();
    return;
  }
  uploadAssets(args, { attemptTimeoutMs: resolveAttemptTimeoutMs() });
}

// A stalled ossutil (a black-hole socket that accepts but never progresses)
// must not hang the caller forever: the PR publishers run inside a
// 10-minute job cap, and one stuck upload would burn the cap and lose the
// whole report/comment. The bound is opt-in via env so the release syncs —
// which move much larger files — keep today's unbounded behaviour exactly.
//
// 日本語
// 止まってしまった ossutil（接続は受け付けるが一向に進まない「ブラックホール」ソケットなど）が、
// 呼び出し側を永遠に止めてはならない。PR 用のパブリッシャーは 10 分のジョブ実行時間の上限内で動いており、
// アップロードが 1 つ詰まるだけで上限を使い切り、レポートやコメント全体が失われてしまう。
// 上限は環境変数によるオプトインにしてあるので、はるかに大きなファイルを扱うリリース同期処理は
// 従来どおりの無制限の挙動をそのまま保つ。
// 【補足】戻り値はミリ秒。未設定なら 0（=無制限）。不正値なら fail() で即終了する。
function resolveAttemptTimeoutMs() {
  const raw = process.env[ATTEMPT_TIMEOUT_ENV];
  if (!raw) {
    return 0;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    fail(
      `${ATTEMPT_TIMEOUT_ENV} must be a non-negative integer of milliseconds, got ${JSON.stringify(raw)}.`,
    );
  }
  return value;
}

function printUsage() {
  console.log(`Usage: node scripts/upload-aliyun-oss-assets.js [options] ASSET...

Uploads local assets to a public Aliyun OSS prefix via ossutil.

Options:
  --bucket NAME       OSS bucket name.
  --config PATH       ossutil config path.
  --prefix PREFIX     Destination object prefix.
  -h, --help          Show this help message.
`);
}

// 【補足】コマンドライン引数を解析する。--bucket / --config / --prefix は必須、それ以外の非オプション引数は
// アップロード対象ファイル。--prefix の末尾スラッシュは取り除く（キーが "a//b" にならないように）。
function parseUploadArgs(argv) {
  const args = {
    assets: [],
    bucket: '',
    config: '',
    help: false,
    prefix: '',
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
      continue;
    }
    if (arg === '--bucket') {
      args.bucket = readOptionValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === '--config') {
      args.config = readOptionValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg === '--prefix') {
      args.prefix = readOptionValue(argv, index, arg).replace(/\/+$/, '');
      index += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      fail(`Unknown option: ${arg}`);
    }
    args.assets.push(arg);
  }

  if (args.help) {
    return args;
  }
  if (!args.bucket) {
    fail('--bucket requires a value');
  }
  if (!args.config) {
    fail('--config requires a value');
  }
  if (!args.prefix) {
    fail('--prefix requires a value');
  }
  if (args.assets.length === 0) {
    fail('At least one ASSET path is required');
  }

  return args;
}

// 【補足】ファイルを 1 つずつ順番にアップロードする。ossutilCommand / ossutilCommandArgs は
// テストで ossutil を偽物のスクリプトに差し替えるための注入ポイント。
function uploadAssets(
  { assets, bucket, config, prefix },
  {
    ossutilCommand = 'ossutil',
    ossutilCommandArgs = [],
    attemptTimeoutMs = 0,
  } = {},
) {
  for (const asset of assets) {
    const key = `${prefix}/${path.basename(asset)}`;
    uploadWithRetry(asset, bucket, key, config, {
      ossutilCommand,
      ossutilCommandArgs,
      attemptTimeoutMs,
    });
  }
}

// 【補足】1 ファイルを `ossutil cp <file> oss://<bucket>/<key> -c <config> -f --acl public-read` で
// アップロードする。spawnSync は同期実行（子プロセス終了までブロック）。
// -f は上書き確認を省略、--acl public-read は公開読み取り権限を付けるオプション。
// 3 回とも失敗したら fail() で例外にする。
function uploadWithRetry(
  asset,
  bucket,
  key,
  config,
  { ossutilCommand, ossutilCommandArgs, attemptTimeoutMs },
) {
  for (let attempt = 1; attempt <= MAX_UPLOAD_ATTEMPTS; attempt += 1) {
    const result = spawnSync(
      ossutilCommand,
      [
        ...ossutilCommandArgs,
        'cp',
        asset,
        `oss://${bucket}/${key}`,
        '-c',
        config,
        '-f',
        '--acl',
        'public-read',
      ],
      {
        stdio: 'inherit',
        // 0 disables the bound (the release syncs' default); a positive
        // value SIGKILLs an attempt that stalls past it instead of letting
        // it hang the caller out to the job cap.
        // 日本語: 0 なら上限なし（リリース同期の既定）。正の値なら、それを超えて停止した試行を
        // SIGKILL で強制終了し、ジョブ上限まで呼び出し側を止めてしまわないようにする。
        ...(attemptTimeoutMs > 0
          ? { timeout: attemptTimeoutMs, killSignal: 'SIGKILL' }
          : {}),
      },
    );

    // A timeout surfaces as error.code ETIMEDOUT and a killed child — that
    // is a retryable attempt failure, not a spawn error to rethrow.
    // 日本語: タイムアウトは error.code が ETIMEDOUT になり、子プロセスが kill された形で表れる。
    // これは再試行すべき試行失敗であって、再スローすべき起動エラーではない。
    if (result.error && result.error.code !== 'ETIMEDOUT') {
      throw result.error;
    }
    if (result.status === 0) {
      return;
    }
    if (attempt < MAX_UPLOAD_ATTEMPTS) {
      const delayMs = INITIAL_BACKOFF_MS * 2 ** (attempt - 1);
      console.warn(
        `Upload attempt ${attempt}/${MAX_UPLOAD_ATTEMPTS} failed for ${path.basename(asset)}${
          result.error ? ' (timed out)' : ''
        }, retrying in ${delayMs / 1000}s...`,
      );
      sleepSync(delayMs);
    }
  }
  fail(
    `ossutil failed after ${MAX_UPLOAD_ATTEMPTS} attempts while uploading ${asset}`,
  );
}

// Cross-platform synchronous sleep. `spawnSync('sleep', ...)` is unavailable
// on Windows runners; Atomics.wait blocks the current thread without spawning.
// 日本語: クロスプラットフォームな同期スリープ。`spawnSync('sleep', ...)` は Windows のランナーでは使えない。
// Atomics.wait なら子プロセスを起動せずに現在のスレッドをブロックできる。
// 【補足】値が変わらない共有メモリ上で「待機」させ、タイムアウト ms で戻る、という定石（Java の Thread.sleep 相当）。
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export { parseUploadArgs, resolveAttemptTimeoutMs, uploadAssets };
