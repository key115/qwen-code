/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import { getTranscriptProjectDir } from './transcript-paths.js';

// 【補足】このファイルの役割: セッションごとの状態ファイル（state.json）の保存場所を決めるパス計算ヘルパー。
// - 配置: <設定ホーム（既定は ~/.qwen）>/<トランスクリプトのプロジェクト別ディレクトリ>/<sessionId>/state.json
//   プロジェクト別ディレクトリは transcript-paths.ts の getTranscriptProjectDir() が
//   プロジェクトルートのパスを安全な名前に変換（sanitize）して作る。
// - 主な利用者: ./session-state-store.ts（状態の読み書き）。core/src/index.ts から公開もされている。
// - configHomeDir はテストなどで保存先を差し替えるための引数（省略時はグローバル設定ディレクトリ）。

/** 【補足】セッション状態を置くディレクトリ（state.json の親）を返す。 */

export function getSessionStateDir(
  projectRoot: string,
  sessionId: string,
  configHomeDir: string = Storage.getGlobalConfigDir(),
): string {
  return path.join(
    getTranscriptProjectDir(projectRoot, configHomeDir),
    sessionId,
  );
}

/** 【補足】セッション状態ファイル state.json の絶対パスを返す。 */
export function getSessionStatePath(
  projectRoot: string,
  sessionId: string,
  configHomeDir: string = Storage.getGlobalConfigDir(),
): string {
  return path.join(
    getSessionStateDir(projectRoot, sessionId, configHomeDir),
    'state.json',
  );
}
