/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 現在のワークスペースが「信頼済みフォルダー」かを判定する。
// 信頼されていない場合、settings.ts の mergeSettings() が Project/Local 設定を無視し、
// loadEnvironment() がプロジェクト .env の危険な変数を読み込まない。
// 呼び出し元: config/settings.ts（loadEnvironment）、config/createCliSettingsService.ts、
// config/config.ts、ui/hooks/useFolderTrust.ts、ui/AppContainer.tsx。
// 信頼済みディレクトリは settings の permissions.trustDirectories / additionalDirectories で指定する。

import * as fs from 'node:fs';
import {
  isFsTouchUnsafePath,
  isWithinRoot,
  isHeadlessMode,
  type HeadlessModeOptions,
} from '@qwen-code/core';
import type { Settings } from './settings.js';

// 【補足】isTrusted は true（信頼済み）か undefined（判定材料なし＝呼び出し側で未信頼扱い）。
// false を返す経路は現状ない。source: 'file' は設定ファイルの指定で信頼されたことを示す。
export interface TrustResult {
  isTrusted: boolean | undefined;
  source: 'file' | undefined;
}

// 【補足】シンボリックリンクを解決した実パスのキャッシュ。判定のたびに realpathSync
// （ファイルシステムへの問い合わせ）を繰り返さないため。
const realPathCache = new Map<string, string>();

/**
 * FOR TESTING PURPOSES ONLY.
 * Clears the real path cache.
 */
// テスト専用。
// 実パスのキャッシュを消去する。
export function clearRealPathCacheForTesting(): void {
  realPathCache.clear();
}

function getRealPath(location: string): string {
  let realPath = realPathCache.get(location);
  if (realPath !== undefined) {
    return realPath;
  }

  // SECURITY + consistency: a network location is registered elsewhere under
  // the spelling the operator supplied. realpathSync would resolve a DFS alias
  // or a mapped drive to a different UNC host, so the isWithinRoot comparison
  // below would miss and trust would silently not apply. It also performs an
  // SMB/NTLM handshake, so do not probe these shapes at all.
  // ネットワーク上の場所は利用者が指定した表記で登録する。
  // realpathSync は DFS の別名やマップドドライブを別の UNC ホストに
  // 解決し得るため、後段の isWithinRoot と一致せず
  // 信頼設定が適用されなくなる。SMB/NTLM のハンドシェイクも発生する
  // ため、こうしたパスへの問い合わせ自体を行わない。
  if (isFsTouchUnsafePath(location)) {
    realPathCache.set(location, location);
    return location;
  }

  try {
    realPath = fs.existsSync(location) ? fs.realpathSync(location) : location;
  } catch {
    realPath = location;
  }

  realPathCache.set(location, realPath);
  return realPath;
}

/** Is folder trust feature enabled per the current applied settings */
// 現在適用中の設定でフォルダーの信頼機能が有効かどうか。
export function isFolderTrustEnabled(settings: Settings): boolean {
  const folderTrustSetting = settings.security?.folderTrust?.enabled ?? true;
  return folderTrustSetting;
}

function getWorkspaceTrustFromLocalConfig(
  workspaceDir: string,
  settings: Settings,
): TrustResult {

  const trustedDirs: string[] = [
    ...((settings.permissions?.trustDirectories as string[]) ?? []),
    ...((settings.permissions?.additionalDirectories as string[]) ?? []),
  ];

  // 【補足】ワークスペースと各信頼ディレクトリをどちらも実パスに直してから比較する。
  // シンボリックリンク経由で開いた場合でも同じディレクトリとして判定するため。
  // 【補足】longestTrustedLen は最長一致の長さを記録しているが、現状は「1 件でも一致したか」
  // （>= 0）しか使っていない。
  const realWorkspace = getRealPath(workspaceDir);

  let longestTrustedLen = -1;
  for (const dir of trustedDirs) {
    const real = getRealPath(dir);
    if (isWithinRoot(realWorkspace, real) && dir.length > longestTrustedLen) {
      longestTrustedLen = dir.length;
    }
  }

  if (longestTrustedLen >= 0) {
    return { isTrusted: true, source: 'file' };
  }

  return { isTrusted: undefined, source: undefined };
}

// 【補足】判定順:
// 1. ヘッドレス（非対話）モードなら常に信頼（ダイアログで確認できないため）
// 2. security.folderTrust.enabled が false なら常に信頼（機能自体が無効）
// 3. それ以外は信頼ディレクトリの設定と照合する
// _trustConfig は未使用の引数（先頭の _ は意図的に使わないことを示す慣習）。
export function isWorkspaceTrusted(
  settings: Settings,
  workspaceDir: string = process.cwd(),
  _trustConfig?: Record<string, string>,
  headlessOptions?: HeadlessModeOptions,
  headless = isHeadlessMode(headlessOptions),
): TrustResult {
  if (headless) {
    return { isTrusted: true, source: undefined };
  }

  if (!isFolderTrustEnabled(settings)) {
    return { isTrusted: true, source: undefined };
  }

  return getWorkspaceTrustFromLocalConfig(
    workspaceDir,
    settings,
  );
}
