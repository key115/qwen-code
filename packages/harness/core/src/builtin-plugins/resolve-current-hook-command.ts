/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フックなどから「今動いているこの CLI 自身」を子プロセスとして再起動するための
// コマンドライン（実行ファイル + 引数の配列）を求める。core/src/index.ts から公開されている。
// 起動形態ごとに正しいコマンドが異なるため、次の優先順で判定する:
// 1. 管理対象のバージョン付きバイナリ（~/<設定ディレクトリ>/bin/<CLI名>/<CLI名>-1.2.3）→ 安定パス（~/.local/bin/<CLI名> 等）
//    （自動更新で古いバージョンのファイルが消えても動くように、バージョン無しのパスを使う）
// 2. Bun コンパイル済み単一バイナリ（argv[1] が /$bunfs/...）または IS_BINARY=true → 実行ファイルのみ
// 3. `npm start` 経由の開発実行 → npm run <スクリプト名> -- の形
// 4. 通常の `node <entry>` 実行 → [node の絶対パス, エントリの絶対パス]
import { homedir } from 'node:os';
import path from 'node:path';
import { BRAND_CLI_BIN } from '../config/brand.js';
import { GLOBAL_CONFIG_DIR } from '../utils/paths.js';

// 【補足】正規表現のメタ文字をエスケープし、文字列をそのままパターンに埋め込めるようにする。
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveFromCwd(value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(process.cwd(), value);
}

function isBunVirtualPath(value: string): boolean {
  return value.startsWith('/$bunfs/') || value.startsWith('\\$bunfs\\');
}

function getManagedBinDir(): string {
  return path.join(homedir(), GLOBAL_CONFIG_DIR, 'bin', BRAND_CLI_BIN);
}

function getStableManagedBinPath(): string {
  if (process.platform === 'win32') {
    return path.join(getManagedBinDir(), `${BRAND_CLI_BIN}.exe`);
  }
  return path.join(homedir(), '.local', 'bin', BRAND_CLI_BIN);
}

// 【補足】管理ディレクトリ直下にある「<CLI名>-<semver>（Windows は .exe 付きも可）」形式のファイルかどうかを判定する。
function isManagedVersionedBinaryPath(value: string): boolean {
  const resolved = path.resolve(value);
  if (path.dirname(resolved) !== getManagedBinDir()) {
    return false;
  }

  const executableSuffix = process.platform === 'win32' ? '(?:\\.exe)?' : '';
  const versionedBinaryPattern = new RegExp(
    `^${escapeRegExp(BRAND_CLI_BIN)}-\\d+\\.\\d+\\.\\d+(?:[-+][A-Za-z0-9][A-Za-z0-9.+-]*)?${executableSuffix}$`,
  );
  return versionedBinaryPattern.test(path.basename(resolved));
}

// 【補足】npm が設定する環境変数（npm_lifecycle_event / npm_package_json / npm_execpath）から、
// `npm start` または `npm run start:*` で起動されたかを判定し、同じスクリプトを再実行するコマンドを組み立てる。
// npm_execpath（npm の JS 本体）が絶対パスなら、PATH に依存しないよう node で直接実行する形にする。
function getNpmStartHookCommand(): readonly string[] | null {
  const lifecycleEvent = process.env['npm_lifecycle_event'];
  const packageJsonPath = process.env['npm_package_json'];
  if (
    !lifecycleEvent ||
    !packageJsonPath ||
    (lifecycleEvent !== 'start' && !lifecycleEvent.startsWith('start:'))
  ) {
    return null;
  }

  const npmExecPath = process.env['npm_execpath'];
  const packageRoot = path.dirname(packageJsonPath);
  if (npmExecPath && path.isAbsolute(npmExecPath)) {
    return [
      resolveFromCwd(process.execPath),
      npmExecPath,
      '--prefix',
      packageRoot,
      'run',
      lifecycleEvent,
      '--',
    ];
  }

  return ['npm', '--prefix', packageRoot, 'run', lifecycleEvent, '--'];
}

// 【補足】戻り値は readonly string[]（読み取り専用配列）。先頭が実行ファイル、残りが引数。
export function resolveCurrentHookCommand(): readonly string[] {
  const resolvedExecPath = resolveFromCwd(process.execPath);
  const entry = process.argv[1] || '';

  if (isManagedVersionedBinaryPath(resolvedExecPath)) {
    return [getStableManagedBinPath()];
  }

  if (isBunVirtualPath(entry) || process.env['IS_BINARY'] === 'true') {
    return [resolvedExecPath];
  }

  const npmStartCommand = getNpmStartHookCommand();
  if (npmStartCommand) {
    return npmStartCommand;
  }

  if (!entry) {
    return [resolvedExecPath];
  }

  const resolvedEntry = resolveFromCwd(entry);
  if (resolvedEntry === resolvedExecPath) {
    return [resolvedExecPath];
  }

  return [resolvedExecPath, resolvedEntry];
}
