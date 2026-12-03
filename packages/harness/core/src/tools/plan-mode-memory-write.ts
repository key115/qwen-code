/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プランモード（plan mode：実装前に計画だけを立てるモード）での
// ファイル書き込み先を決める resolvePlanModeWritePath() を提供する。
// edit.ts / write-file.ts がファイルパスを解決するときに呼ぶ。
// プランモードでは作業ツリーを変更させたくないため、書き込みはプラン用ディレクトリへ
// 振り替える。ただし自動メモリ（auto memory）ファイルだけは例外的に本来の場所へ書かせる。

import * as path from 'node:path';
import type { Config } from '../config/config.js';
import { isAutoMemoryFile } from '../memory/structured-memory-store.js';
import { getSessionCwd } from '../utils/Shell.js';
import { rewritePosixDrivePath } from '../utils/paths.js';

// 【補足】要求されたパスを、セッションの作業ディレクトリ基準の絶対パスに変換する。
// rewritePosixDrivePath() は Windows で `/c/foo` のような POSIX 風ドライブ表記を
// `C:\foo` 形式に直すためのもの。
function getRequestedAbsolutePath(config: Config, filePath: string): string {
  return path.resolve(getSessionCwd(config), rewritePosixDrivePath(filePath));
}

// 【補足】書き込み先パスの決定手順:
// 1. プランモードでなければ、呼び出し元が渡した既定の解決関数（resolveDefaultPath）を使う。
//    無ければ作業ディレクトリ基準の絶対パスを返す（＝通常どおりの場所）。
// 2. プランモードで、対象が自動メモリファイルならそのパスを許可する（メモリ更新は計画中でも有用なため）。
// 3. それ以外は、ファイル名（basename）だけを取り出してプラン用ディレクトリ配下に振り替える。
//    例: `src/foo.ts` → `<plansDir>/foo.ts`
// `resolveDefaultPath?.()` はオプショナルチェーン：関数が undefined なら呼ばずに undefined を返す。
export function resolvePlanModeWritePath(
  config: Config,
  filePath: string,
  resolveDefaultPath?: () => string,
): string {
  if (!config.isPlanMode()) {
    return resolveDefaultPath?.() ?? getRequestedAbsolutePath(config, filePath);
  }

  const requestedPath = getRequestedAbsolutePath(config, filePath);
  if (isAutoMemoryFile(requestedPath, config)) {
    return requestedPath;
  }

  return path.join(config.storage.getPlansDir(), path.basename(filePath));
}
