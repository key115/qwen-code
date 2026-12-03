/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * PATH configuration for Windows systems.
 *
 * Reads the user-level PATH from the Windows Registry, appends the install
 * directory if not already present, writes back preserving the original
 * registry value type, and broadcasts WM_SETTINGCHANGE so new shells pick
 * up the change immediately.
 *
 * Safety guarantees:
 * - Never overwrites an existing PATH with a shorter value
 * - Preserves REG_EXPAND_SZ / REG_SZ type
 * - Refuses to write if PATH exceeds Windows limit (2047 chars)
 * - Refuses to write if existing PATH cannot be read reliably
 */
// Windows の PATH 設定。
// Windows レジストリからユーザーの PATH を読み、
// インストール先が含まれていなければ末尾に追加する。元のレジストリ値の型を
// 保って書き戻し、WM_SETTINGCHANGE を通知して
// 新しいシェルにすぐ反映する。
// 安全のための制約
// - 既存の PATH を、より短い値で上書きしない。
// - REG_EXPAND_SZ / REG_SZ の型を保持する。
// - PATH が Windows の上限（2047 文字）を超える場合は書き込まない。
// - 既存の PATH を確実に読めない場合は書き込まない。

// 【補足】このファイルの役割: Windows でユーザー単位の PATH（HKCU\Environment\Path）に
// ネイティブ版 qwen のディレクトリ（~/.qwen/bin/qwen）を追加する。
// - 主な呼び出し元: qwen/operations.ts の configureEntryPath()（`qwen install` と
//   `qwen configure-path`）。packages/harness/cli/installation.ts からパッケージ外にも公開している。
// - レジストリの読み取りは install/windowsRegistryPath.ts、変更通知は
//   install/windowsPathNotification.ts（Bun 同梱版）または rundll32.exe（それ以外）に任せる。
// - PATH はユーザー環境全体に影響するため、「壊すくらいなら何もしない」方針で
//   読み取り失敗・空値・長さ超過のときは書き込まずにエラー結果を返す。

import { execFileSync } from 'node:child_process';
import { normalize } from 'node:path';
import { isInBundledMode, runLogger } from '@qwen-code/core';
import { notifyWindowsPathChange } from './windowsPathNotification.js';

import type { PathConfigResult } from './installTypes.js';
import { readWindowsRegistryPath } from './windowsRegistryPath.js';
export type { RegistryPathEntry } from './windowsRegistryPath.js';

const TAG = '[PathConfigWindows]';

// 【補足】ユーザー PATH として安全に書き込める最大文字数。超える場合は書き込まずにエラー結果を返す。
export const MAX_USER_PATH_LENGTH = 2047;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
// 公開する API

/**
 * Configure PATH on Windows by modifying the HKCU Registry.
 *
 * @param installDir - The directory to add to PATH (e.g. C:\Users\xxx\.qwen\bin\qwen)
 * @returns Result indicating what was done
 */
// HKCU レジストリを更新して Windows の PATH を設定する。
// 引数：installDir：PATH に追加するディレクトリ（例：C:\Users\xxx\.qwen\bin\qwen）。
// 戻り値：実際に行った処理を示す結果。
//
// 【補足】第 2 引数は分割代入（destructuring）と既定値の組み合わせ。省略時は {} になり、
// rebroadcast は false になる。rebroadcast=true は `qwen configure-path` から渡され、
// PATH が登録済みでも変更通知だけは送り直す（エクスプローラー経由で新しく起動するシェルに
// 確実に反映させるため【推測】）。
// 関数は async だが、内部の reg.exe 呼び出しは execFileSync による同期実行。
export async function configurePATHWindows(
  installDir: string,
  { rebroadcast = false }: { rebroadcast?: boolean } = {},
): Promise<PathConfigResult> {
  const detectedShell = 'powershell';

  try {
    // 1. Read current user PATH from registry
    // 1. レジストリから現在のユーザーの PATH を読む。
    const registryResult = readRegistryPath();

    // 2. Handle the "key does not exist" case — safe to create fresh
    // 2. キーが存在しない場合は、新しく安全に作成できる。
    if (registryResult === null) {
      runLogger.debug(
        `${TAG} HKCU\\Environment\\Path does not exist, creating with ${installDir}`,
      );
      writeRegistryPath(installDir, 'REG_EXPAND_SZ');
      broadcastSettingChange();
      return {
        modified: true,
        detectedShell,
        method: 'registry',
      };
    }

    // 3. Refuse to operate on empty PATH value (abnormal state — avoid overwriting)
    // 3. PATH の値が空の場合は異常状態なので、上書きを避けるため処理しない。
    if (registryResult.value.trim() === '') {
      runLogger.debug(
        `${TAG} Registry PATH exists but is empty — refusing to modify (safety guard)`,
      );
      return {
        modified: false,
        skipReason: 'error',
        detectedShell,
        errorMessage:
          'Registry PATH value is empty. Add the install directory to your PATH manually to avoid data loss.',
      };
    }

    // 4. Check if already present (case-insensitive, normalized)
    // 4. 大文字小文字を区別せず、正規化した値で登録済みかを確認する。
    const normalizedInstallDir = normalize(installDir).toLowerCase();
    const pathEntries = registryResult.value
      .split(';')
      .map((p) => normalize(p.trim()).toLowerCase())
      .filter((p) => p.length > 0);

    if (pathEntries.includes(normalizedInstallDir)) {
      runLogger.debug(`${TAG} ${installDir} already on user PATH`);
      if (rebroadcast) broadcastSettingChange();
      return {
        modified: false,
        skipReason: 'runtime_path_exists',
        detectedShell,
      };
    }

    // 5. Append install dir to the end
    // 5. インストール先を末尾に追加する。
    const newPath = registryResult.value + ';' + installDir;

    // 6. Check length limit
    // 6. 長さの上限を確認する。
    if (newPath.length > MAX_USER_PATH_LENGTH) {
      const errMsg = `PATH too long after adding ${installDir} (${newPath.length} chars, max ${MAX_USER_PATH_LENGTH}). Please manually clean up your PATH.`;
      runLogger.debug(`${TAG} ${errMsg}`);
      return {
        modified: false,
        skipReason: 'error',
        detectedShell,
        errorMessage: errMsg,
      };
    }

    // 7. Write to registry, preserving original type
    // 7. 元の型を保ってレジストリに書き込む。
    writeRegistryPath(newPath, registryResult.type);

    // 8. Broadcast WM_SETTINGCHANGE
    // 8. WM_SETTINGCHANGE をブロードキャストする。
    broadcastSettingChange();

    runLogger.debug(`${TAG} PATH updated in registry`);

    return {
      modified: true,
      detectedShell,
      method: 'registry',
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    runLogger.debug(`${TAG} Failed to configure PATH: ${errMsg}`);
    return {
      modified: false,
      skipReason: 'error',
      detectedShell,
      errorMessage: errMsg,
    };
  }
}

// ---------------------------------------------------------------------------
// Registry operations
// ---------------------------------------------------------------------------
// レジストリ操作

// reg.exe can exceed the timeout on the very first install: the machine is
// busy (AV/EDR scanning the freshly written .exe, installer disk IO) and the
// registry hive may be cold. It succeeds on a quiet retry — so retry a couple
// of times with backoff before giving up rather than bumping a single timeout.
// 初回インストールでは、書き込んだばかりの .exe に対する AV/EDR
// スキャンやインストーラーのディスク I/O が重なり、レジストリハイブの
// キャッシュもなく、reg.exe が時間内に終わらないことがある。負荷が下がれば
// 成功しやすいため、1 回の待ち時間を延ばすのではなく、間隔を空けて数回試し直す。
const REG_RETRY_BACKOFF_MS = [500, 1500];
const REG_MAX_ATTEMPTS = REG_RETRY_BACKOFF_MS.length + 1;

// 【補足】タイムアウト（ETIMEDOUT）だけを「一時的なエラー」として再試行の対象にする。
function isTransientExecError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ETIMEDOUT' || err.message.includes('ETIMEDOUT');
}

// 【補足】同期的に待つための小技。Atomics.wait は値が変わるまで（ここでは変わらないので
// タイムアウトまで）スレッドを止める。Java の Thread.sleep に近いが、イベントループも止まる。
// execReg 自体が同期関数なので、await の代わりにこれを使う。
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run reg.exe directly (never via cmd.exe), retrying on transient timeouts.
 * Non-timeout failures (e.g. exit code 1 for a missing key) throw immediately
 * so callers can handle them without incurring retry latency.
 */
// cmd.exe を介さず reg.exe を直接実行し、一時的なタイムアウトの場合は再試行する。
// キーがない場合の終了コード 1 など、タイムアウト以外の失敗はすぐ例外にして、
// 呼び出し元で余分な再試行待ちなしに処理できるようにする。
// 【補足】最大試行回数は REG_MAX_ATTEMPTS（= 3）。待ち時間は 1 回目の失敗後 500ms、2 回目の後 1500ms。
function execReg(args: string[], timeout: number): void {
  for (let attempt = 0; attempt < REG_MAX_ATTEMPTS; attempt++) {
    try {
      execFileSync('reg.exe', args, {
        timeout,
        // Registry data is read only from the Unicode export file. Native text
        // stdout is code-page dependent and must never become PATH input.
        // レジストリの値は Unicode 形式のエクスポートファイルからだけ読む。
        // ネイティブの標準出力はコードページに依存するため、PATH の入力には使わない。
        stdio: 'ignore',
        windowsHide: true,
      });
      return;
    } catch (err) {
      const backoff = REG_RETRY_BACKOFF_MS[attempt];
      // No backoff entry left means this was the final attempt.
      // 次の待機時間がない場合は、これが最後の試行。
      if (!isTransientExecError(err) || backoff === undefined) {
        throw err;
      }
      runLogger.debug(
        `${TAG} reg.exe timed out (attempt ${attempt + 1}/${REG_MAX_ATTEMPTS}), retrying in ${backoff}ms`,
      );
      sleepSync(backoff);
    }
  }
  // Unreachable: the loop either returns or throws on the last attempt.
  // 最終試行で必ず値を返すか例外を投げるため、ここには到達しない。
  throw new Error('reg.exe exhausted retries');
}

/**
 * Read the user-level PATH from HKCU\Environment.
 *
 * Returns:
 * - { value, type } on success
 * - null if the Path key does not exist (not an error — can be created)
 * - throws on unexpected read failures (caller should refuse to modify)
 */
// HKCU\Environment からユーザーの PATH を読み取る。
// 戻り値
// - 成功時は { value, type }。
// - Path キーが存在しなければ null。新規作成可能なのでエラーにはしない。
// - 想定外の読み込み失敗では例外を投げる。呼び出し元は変更を中止する。
//
// 【補足】実際の解析は windowsRegistryPath.ts の readWindowsRegistryPath() に任せ、
// ここでは reg.exe の実行方法（タイムアウト 10 秒・再試行付きの execReg）だけを渡す。
export function readRegistryPath() {
  return readWindowsRegistryPath((args) => execReg(args, 10_000));
}

/**
 * Write the user-level PATH to HKCU\Environment.
 * Preserves the specified registry value type (REG_EXPAND_SZ or REG_SZ).
 */
// HKCU\Environment にユーザーの PATH を書き込む。
// 指定したレジストリ値の型（REG_EXPAND_SZ または REG_SZ）を保持する。
export function writeRegistryPath(
  newPath: string,
  regType: string = 'REG_EXPAND_SZ',
): void {
  // Use REG_EXPAND_SZ as default — PATH typically needs %variable% expansion
  // PATH は通常 %variable% の展開が必要なので、既定は REG_EXPAND_SZ にする。
  const safeType =
    regType === 'REG_SZ' || regType === 'REG_EXPAND_SZ'
      ? regType
      : 'REG_EXPAND_SZ';

  execReg(
    [
      'add',
      'HKCU\\Environment',
      '/v',
      'Path',
      '/t',
      safeType,
      '/d',
      newPath,
      '/f',
    ],
    10_000,
  );
}

/**
 * Notify Windows that user environment settings changed.
 *
 * Avoid PowerShell Add-Type/PInvoke here: locked-down enterprise machines can
 * run PowerShell in Constrained Language Mode, where Add-Type is blocked and
 * emits CLIXML error records into installer output.
 */
// ユーザー環境設定が変わったことを Windows に通知する。
// PowerShell の Add-Type/PInvoke は使わない。
// 制限の厳しい企業端末では制約付き言語モードで Add-Type が禁止され、インストーラーの
// 出力に CLIXML のエラーレコードが混じるため。
//
// 【補足】Bun で単体実行ファイルとして動いている場合（isInBundledMode()）は、まず
// windowsPathNotification.ts の SendMessageTimeoutW 呼び出しを試し、失敗したら
// rundll32.exe による通知にフォールバックする。どちらも失敗しても例外は投げない。
export function broadcastSettingChange(): void {
  if (isInBundledMode()) {
    try {
      notifyWindowsPathChange();
      return;
    } catch (err) {
      runLogger.debug(
        `${TAG} Native environment broadcast failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Keep the existing notification path for Node/SEA and as a Bun fallback.
  // Node/SEA と Bun の代替経路には既存の通知方法を使う。
  try {
    execFileSync(
      'rundll32.exe',
      ['user32.dll,UpdatePerUserSystemParameters', '1,', 'True'],
      {
        encoding: 'utf-8',
        timeout: 15_000,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      },
    );
  } catch (err) {
    // Non-fatal — the PATH change is persisted, just won't apply to
    // already-running shells until next login.
    // 致命的な問題にはしない。PATH の変更は保存済みで、起動済みの
    // シェルには次回ログインまで反映されないだけ。
    runLogger.debug(
      `${TAG} WM_SETTINGCHANGE broadcast failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
