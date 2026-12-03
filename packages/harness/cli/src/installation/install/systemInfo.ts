import { execSync } from 'node:child_process';
/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: インストール処理が使う実行環境の情報を集める小さな関数群。
// - detectShell(): PATH 設定先の判断に使う（install/pathConfig.ts の configurePATHUnix()）。
// - detectMusl(): Linux で musl 版（Alpine など）の実行ファイルを選ぶため
//   （qwen/releasePolicy.ts の artifact()）。
// - detectExistingVersion()/detectDiskSpace(): 診断情報用。packages/harness/cli/installation.ts から
//   パッケージ外へ公開されている。
// どの関数も失敗時は例外を投げず、undefined/false/'sh' などの無難な値を返す。
// 【注意】import 文がライセンスヘッダーより上にある（動作には影響しない）。

import { existsSync, readdirSync, statfsSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { BRAND_CLI_BIN } from '@qwen-code/core';

// 【補足】Windows では PSModulePath 環境変数の有無で PowerShell か cmd かを推定する。
// Unix では $SHELL の末尾（例: /bin/zsh → "zsh"）を返し、未設定なら "sh"。
export function detectShell(): string {
  if (process.platform === 'win32') {
    if (process.env['PSModulePath']) return 'powershell';
    return 'cmd';
  }

  const shell = process.env['SHELL'];
  if (shell) return basename(shell);
  return 'sh';
}

// 【補足】binDir 内の "qwen-<version>"（Windows は .exe 付き）という名前のファイルから
// バージョン部分を取り出す。並べ替えは文字列順なので "0.10.0" < "0.9.0" となり、
// semver として最新とは限らない（下の英語コメントのとおり診断用途に限る）。
export function detectExistingVersion(binDir: string): string | undefined {
  try {
    const entries = readdirSync(binDir);
    const prefix = `${BRAND_CLI_BIN}-`;
    const versions: string[] = [];

    for (const entry of entries) {
      if (!entry.startsWith(prefix)) continue;
      const version = entry.slice(prefix.length).replace(/\.(exe|bin)$/, '');
      if (version) versions.push(version);
    }

    if (versions.length === 0) return undefined;

    // Return the last one alphabetically (imperfect but good enough for diagnostics)
    // 名前順で最後のものを返す。厳密ではないが診断には十分。
    versions.sort();
    return versions[versions.length - 1];
  } catch {
    return undefined;
  }
}

export function detectMusl(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    // Check for musl dynamic linker
    // musl の動的リンカーがあるか確認する。
    if (
      existsSync('/lib/ld-musl-x86_64.so.1') ||
      existsSync('/lib/ld-musl-aarch64.so.1')
    ) {
      return true;
    }
    // Fallback: check ldd --version output (musl identifies itself)
    // 見つからなければ ldd --version の出力を確認する（musl は自身の名前を表示する）。
    const output = execSync('ldd --version 2>&1 || true', {
      encoding: 'utf-8',
      timeout: 3000,
      windowsHide: true,
    });
    return /musl/i.test(output);
  } catch {
    return false;
  }
}

// 【補足】戻り値は空き容量の MiB（1024 * 1024 バイト単位）を四捨五入した値。取得できなければ undefined。
export function detectDiskSpace(targetDir: string): number | undefined {
  try {
    const stats = statfsSync(targetDir);
    // stats.bavail = available blocks for unprivileged users
    // stats.bsize = block size in bytes
    // stats.bavail は一般ユーザーが利用できるブロック数、
    // stats.bsize はブロックのバイト数。
    const availableBytes = stats.bavail * stats.bsize;
    return Math.round(availableBytes / 1024 / 1024);
  } catch {
    // Target directory might not exist yet; try parent
    // 対象ディレクトリがまだ存在しない場合があるので、親も試す。
    try {
      const parent = dirname(targetDir);
      if (existsSync(parent)) {
        const stats = statfsSync(parent);
        const availableBytes = stats.bavail * stats.bsize;
        return Math.round(availableBytes / 1024 / 1024);
      }
    } catch {
      // fall through
      // 次の判定に進む。
    }
    return undefined;
  }
}
