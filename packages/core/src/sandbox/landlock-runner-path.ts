/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { chmodSync, existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBundleDir } from '../utils/bundlePaths.js';

// 【補足】このファイルの役割: Landlock 用ネイティブ補助バイナリ（vendor/landlock-run/<arch>-linux/qwen-landlock-run）の
// パスを解決する。このバイナリは Landlock（Linux カーネルのファイルアクセス制限機能）の適用と、
// stdin を中継する「入力ブリッジ（--relay-stdin）」の両方に使われる。
// 呼び出し元: landlock-execution.ts（Landlock 実行時）、bwrap-execution.ts（resolveStdinBridge で入力ブリッジとして利用）。
// 【補足】ESM では __filename が無いため、import.meta.url（file:// URL）を fileURLToPath で通常のパスに変換する。
const moduleFile = fileURLToPath(import.meta.url);
const moduleDirectory = resolveBundleDir(import.meta.url);

// 【補足】入力ブリッジのパスを返す。対応プラットフォーム（Linux x64/arm64）以外やバイナリが無い場合は例外にせず undefined。
// 入力ブリッジは「あれば使う」任意機能なので、失敗しても呼び出し元が代替経路で判断できるようにしている。
export function resolveStdinBridge(requestedPath?: string): string | undefined {
  if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch))
    return undefined;
  try {
    return resolveLandlockRunner(requestedPath);
  } catch {
    return undefined;
  }
}

// 【補足】バイナリの既定の配置パスを計算する（存在確認はしない）。
// 実行形態によって基準ディレクトリからの深さが異なる:
// - ソース実行（src/sandbox/*.ts、tsx 経由）→ 2 階層上（packages/core）の vendor。
// - ビルド済み（dist/src/sandbox/*.js）→ 3 階層上の vendor。
// - バンドル（dist/cli.js と同じディレクトリ）→ 同じディレクトリの vendor。
export function landlockRunnerPath(
  platform = process.platform,
  arch = process.arch,
): string {
  if (platform !== 'linux' || !['x64', 'arm64'].includes(arch)) {
    throw new Error(`Landlock does not support ${platform}/${arch}.`);
  }
  const inSourceSandbox =
    ['landlock-runner-path.ts', 'landlock-runner-path.js'].includes(
      path.basename(moduleFile),
    ) && moduleDirectory.endsWith(`${path.sep}src${path.sep}sandbox`);
  const levelsUp = !inSourceSandbox ? 0 : moduleFile.endsWith('.ts') ? 2 : 3;
  return path.join(
    moduleDirectory,
    ...Array<string>(levelsUp).fill('..'),
    'vendor',
    'landlock-run',
    `${arch}-linux`,
    'qwen-landlock-run',
  );
}

// 【補足】補助バイナリの実パスを解決して返す。requestedPath（設定で明示指定されたパス）があればそれを使う。
// 絶対パスのみ許可し、存在しなければ例外。既定パスの場合に限り、実行ビットが落ちていれば付け直す。
export function resolveLandlockRunner(requestedPath?: string): string {
  const requested = requestedPath ?? landlockRunnerPath();
  if (!path.isAbsolute(requested))
    throw new Error('Landlock helper path must be absolute.');
  if (!existsSync(requested))
    throw new Error(`Landlock helper is missing: ${requested}`);
  const runner = realpathSync(requested);
  // pnpm-packed releases (0.24.4–0.25.3) shipped every non-`bin` entry as
  // 0644 — only those installs need the bit restored, and a read-only or
  // root-owned install cannot be chmod'ed by the running user at all (#12668).
  //
  // 日本語
  // pnpm でパックした0.24.4〜0.25.3のリリースでは、`bin` 以外の項目がすべて
  // 0644で配布されました。実行ビットの復元が必要なのはそれらだけです。
  // 読み取り専用または root 所有の場合は、実行中のユーザーが chmod できません（#12668）。
  if (requestedPath === undefined && (statSync(runner).mode & 0o111) === 0)
    chmodSync(runner, 0o755);
  return runner;
}
