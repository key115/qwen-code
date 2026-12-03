/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getPackageJson,
  runLogger,
  BRAND_CLI_NAME,
} from '@qwen-code/core';
import type { InstallationSettings } from '../../installation/settings.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// 【補足】このファイルの役割: npm パッケージとして入れた CLI 向けの更新確認。
// 自分の package.json の name/version と、npm レジストリ上の最新版（latest-version パッケージ）を
// 比べ、違えば UI 表示用の UpdateObject を返す。ネイティブ版の確認は qwen/operations.ts の check()。
// - packages/harness/cli/installation.ts から checkForUpdates として外部へ公開されている。
// - 失敗しても例外は投げず null を返す（更新確認で CLI を止めないため）。
// ESM には CommonJS の __filename/__dirname が無いので、import.meta.url から自前で作る。
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const FETCH_TIMEOUT_MS = 2000;

import type { UpdateObject } from '../../ui/utils/updateCheck.js';

function normalizeVersionForCompare(version: string): string {
  return version.trim().replace(/^v(?=\d)/i, '');
}

// 【補足】先頭の "v"/"V"（直後が数字の場合）と前後の空白を除いて比較する。大小比較ではなく
// 「違うかどうか」だけを見るので、最新版より新しい開発版でも「更新あり」と表示され得る。
function versionsDiffer(currentVersion: string, latestUpdate: string): boolean {
  return (
    normalizeVersionForCompare(currentVersion) !==
    normalizeVersionForCompare(latestUpdate)
  );
}

/**
 * Wraps a promise with a timeout. Rejects with a timeout error if the
 * promise does not settle within `ms` milliseconds.
 */
// Promise にタイムアウトを設定する。`ms` ミリ秒以内に
// 完了しなければ、タイムアウトエラーで拒否する。
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out after ${ms}ms`)),
      ms,
    );
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

// 【補足】更新通知が無効（enableAutoUpdateNotification が false）または開発モードなら null。
// latest-version は動的 import で必要時にだけ読み込み、2 秒（FETCH_TIMEOUT_MS）で打ち切る。
// なお withTimeout は元の Promise を中断しない（結果を待たなくなるだけ）。
export async function checkForUpdates(
  settings: InstallationSettings,
): Promise<UpdateObject | null> {
  try {
    if (!settings.merged.general.enableAutoUpdateNotification) {
      return null;
    }
    // Skip update check when running from source (development mode)
    // ソースから実行する開発モードでは、更新の確認を省く。
    if (process.env['DEV'] === 'true') {
      return null;
    }
    const packageJson = await getPackageJson(__dirname);
    if (!packageJson || !packageJson.name || !packageJson.version) {
      return null;
    }

    const { name, version: currentVersion } = packageJson;
    const { default: latestVersion } = await import('latest-version');
    const latestUpdate = await withTimeout(
      latestVersion(name),
      FETCH_TIMEOUT_MS,
    );

    if (latestUpdate && versionsDiffer(currentVersion, latestUpdate)) {
      const message = `${BRAND_CLI_NAME} update available! ${currentVersion} → ${latestUpdate}`;
      return {
        message,
        update: {
          latest: latestUpdate,
          current: currentVersion,
          name,
        },
      };
    }

    return null;
  } catch (e) {
    runLogger.warn('Failed to check for updates: ' + e);
    return null;
  }
}
