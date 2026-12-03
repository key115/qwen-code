/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { Storage } from '../config/storage.js';
import { sanitizePath } from '../utils/paths.js';

// 【補足】このファイルの役割: セッションのトランスクリプト（会話履歴）JSONL ファイルの
// 保存先パスを組み立てる小さなユーティリティ群。
// レイアウトは `<グローバル設定ディレクトリ>/projects/<サニタイズ済みプロジェクトパス>/<sessionId>.jsonl`。
// 主な呼び出し元: services/transcriptSessionService.ts、services/subagent-transcript.ts、
// config/config.ts、CLI 側の utils/sessionCleanup.ts など。
// configHomeDir はデフォルト引数（Java のオーバーロード代わり）で、テストでは一時ディレクトリを渡せる。

// 【補足】全プロジェクト分のトランスクリプトを束ねる親ディレクトリ（.../projects）を返す。
export function getTranscriptProjectsDir(
  configHomeDir: string = Storage.getGlobalConfigDir(),
): string {
  return path.join(configHomeDir, 'projects');
}

// 【補足】プロジェクト単位のディレクトリを返す。プロジェクトの絶対パスを sanitizePath で
// ファイル名として安全な 1 セグメント（区切り文字などを置換）に変換し、プロジェクトごとに履歴を分離する。
export function getTranscriptProjectDir(
  projectRoot: string,
  configHomeDir: string = Storage.getGlobalConfigDir(),
): string {
  return path.join(
    getTranscriptProjectsDir(configHomeDir),
    sanitizePath(projectRoot),
  );
}

// 【補足】1 セッション = 1 ファイル（JSON Lines 形式: 1 行に 1 エントリの JSON）の実ファイルパスを返す。
// ファイルの存在確認や作成はしない（純粋なパス計算のみ）。
export function getSessionTranscriptPath(
  projectRoot: string,
  sessionId: string,
  configHomeDir: string = Storage.getGlobalConfigDir(),
): string {
  return path.join(
    getTranscriptProjectDir(projectRoot, configHomeDir),
    `${sessionId}.jsonl`,
  );
}
