/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve`（デーモン/サーバーモード）を通常の CLI 初期化を経ずに起動する
// 「高速パス（fast path）」かどうかを argv から判定するためのヘルパー。
// normalizeServeFastPathArgv() は、argv の先頭がバンドル済み CLI スクリプト（dist/cli.js など）のパスなら
// それを取り除き、サブコマンド以降だけの配列にする（起動方法によって argv の形が異なるのを吸収）。
// 主な呼び出し元: packages/cli/src/cli.ts、packages/cli/src/serve/fast-path.ts、
// packages/cli/src/serve/daemon-update-restart.ts、packages/cli/src/utils/startupProfiler.ts（isServeFastPathArgv）。
// `readonly string[]` は変更不可の配列型。`[...rawArgv]` でコピーしてから扱う。
export function normalizeServeFastPathArgv(
  rawArgv: readonly string[],
): string[] {
  const argv = [...rawArgv];
  const firstArg = argv[0]?.replace(/\\/g, '/');
  if (
    firstArg !== undefined &&
    (firstArg.endsWith('/dist/qwen-cli/cli.js') ||
      firstArg.endsWith('/dist/cli.js') ||
      firstArg.endsWith('/dist/cli/cli.js'))
  ) {
    return argv.slice(1);
  }
  return argv;
}

// 【補足】正規化後の最初の引数が 'serve' なら true。
export function isServeFastPathArgv(rawArgv: readonly string[]): boolean {
  return normalizeServeFastPathArgv(rawArgv)[0] === 'serve';
}
