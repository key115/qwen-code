/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { NativePaths } from '../nativeVersionStore.js';

// 【補足】このファイルの役割: ネイティブ版 Qwen の配置先パスと、リリースの取得先 URL を決める。
// - getQwenPaths(): qwen/operations.ts、qwen/commands.ts から使われる。
// - getQwenReleaseBaseURL(): qwen/operations.ts と installation/plugin.ts から使われる。

// 【補足】戻り値の型 `NativePaths & {...}` は交差型（intersection type）で、NativePaths の
// 全プロパティに dataDir / pauseFile / lockFile を加えた型を表す。配置の例（macOS/Linux）:
//   ~/.qwen/bin/qwen/qwen-<版>     版ごとの実行ファイル（binDir）
//   ~/.local/bin/qwen              起動用エントリー（linkPath。Windows は binDir/qwen.exe）
//   ~/.qwen/auto-update-paused-until  ロールバック後の自動更新停止期限
//   ~/.qwen/update.lock            更新処理の排他ロック
export function getQwenPaths(): NativePaths & {
  dataDir: string;
  pauseFile: string;
  lockFile: string;
} {
  const dataDir = join(homedir(), '.qwen');
  const binDir = join(dataDir, 'bin', 'qwen');
  return {
    dataDir,
    binaryName: 'qwen',
    binDir,
    linkPath:
      process.platform === 'win32'
        ? join(binDir, 'qwen.exe')
        : join(homedir(), '.local', 'bin', 'qwen'),
    pauseFile: join(dataDir, 'auto-update-paused-until'),
    lockFile: join(dataDir, 'update.lock'),
  };
}

/** Baked into release binaries; local builds have no implicit production source. */
// リリース版の実行ファイルに組み込む。ローカルビルドに暗黙の本番取得先はない。
//
// 【補足】Bun のビルド時に process.env.QWEN_CODE_RELEASE_BASE_URL がリテラル値に置換される
// （そのため下の型エラー抑制コメント付きのドット記法を変えてはいけない）。
// 未設定なら例外。URL にユーザー名・パスワード・クエリ・フラグメントがある場合や、
// localhost 以外への平文 HTTP の場合も例外にする。末尾の "/" は取り除いて返す。
export function getQwenReleaseBaseURL(): string {
  // @ts-expect-error Bun replaces this exact dot-notation expression.
  const value = process.env.QWEN_CODE_RELEASE_BASE_URL?.trim();
  if (!value)
    throw new Error('This Qwen build has no release source configured.');
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      ))
  ) {
    throw new Error('Qwen release source must be an HTTPS base URL.');
  }
  return value.replace(/\/+$/, '');
}
