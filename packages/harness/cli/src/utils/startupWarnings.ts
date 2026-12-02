/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import { join as pathJoin } from 'node:path';
import { BRAND_CLI_SLUG, getErrorMessage } from '@qwen-code/core';

// Written by scripts/check-build-status.js and consumed once on startup.
// scripts/check-build-status.js が書き込み、起動時に１回だけ読み取る。
const warningsFilePath = pathJoin(
  os.tmpdir(),
  `${BRAND_CLI_SLUG}-dev-startup-warnings.txt`,
);

/**
 * Memoized prefetch of the one-shot warnings file. `main()` starts it before
 * argument parsing so the file IO overlaps with startup work; consumers pick
 * it up much later via getPrefetchedStartupWarnings().
 */
// １回限りの警告ファイルを先読みし、Promise を保存する。
// `main()` が引数解析前に開始してファイルの入出力を他の起動処理と重ね、後から getPrefetchedStartupWarnings() で結果を受け取る。
let prefetchedWarningsPromise: Promise<string[]> | undefined;

/**
 * Starts reading (and deleting) the warnings file early. Idempotent: only the
 * first call starts a read; the promise is memoized until reset.
 */
// 警告ファイルの読み込みと削除を早めに始める。
// 読み込むのは初回の呼び出しだけで、リセットするまでその Promise を保持する。
export function prefetchStartupWarnings(): void {
  prefetchedWarningsPromise ??= getStartupWarnings();
}

/**
 * Returns the warnings promise started by prefetchStartupWarnings(). Falls
 * back to starting a fresh read when no prefetch happened, so consumers
 * always receive warnings even without an explicit prefetch.
 */
// prefetchStartupWarnings() で開始した警告取得の Promise を返す。
// 先読みしていなければその場で読み込みを始めるので、呼び出し側はどちらの場合も警告を受け取れる。
export function getPrefetchedStartupWarnings(): Promise<string[]> {
  return (prefetchedWarningsPromise ??= getStartupWarnings());
}

/** Clears the memoized prefetch promise for tests. */
// テスト用に先読みの Promise のキャッシュを消す。
export function resetPrefetchedStartupWarningsForTesting(): void {
  prefetchedWarningsPromise = undefined;
}

export async function getStartupWarnings(): Promise<string[]> {
  try {
    await fs.access(warningsFilePath); // Check if file exists （ファイルがあるか確認する。）
    const warningsContent = await fs.readFile(warningsFilePath, 'utf-8');
    const warnings = warningsContent
      .split('\n')
      .filter((line) => line.trim() !== '');
    try {
      await fs.unlink(warningsFilePath);
    } catch {
      warnings.push('Warning: Could not delete temporary warnings file.');
    }
    return warnings;
  } catch (err: unknown) {
    // If fs.access throws, it means the file doesn't exist or is not accessible.
    // This is not an error in the context of fetching warnings, so return empty.
    // Only return an error message if it's not a "file not found" type error.
    // However, the original logic returned an error message for any fs.existsSync failure.
    // To maintain closer parity while making it async, we'll check the error code.
    // ENOENT is "Error NO ENTry" (file not found).
    // fs.access が例外を投げる場合は、ファイルが存在しないかアクセスできない。
    // 警告の取得という処理ではエラー扱いにせず、空の値を返す。
    // ファイル不在に該当しないエラーの場合だけ、エラーメッセージを返す。
    // 元の実装は fs.existsSync に失敗すると種類を問わずエラーメッセージを返していた。
    // 非同期にしても旧動作に近づけるため、エラーコードを確認する。
    // ENOENT は Error NO ENTry で、ファイルが見つからないことを表す。
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
      return []; // File not found, no warnings to return. （ファイルがなければ返す警告もない。）
    }
    // For other errors (permissions, etc.), return the error message.
    // 権限など、ほかのエラーの場合はエラーメッセージを返す。
    return [`Error checking/reading warnings file: ${getErrorMessage(err)}`];
  }
}
