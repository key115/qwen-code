/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Storage, SessionService } from '@qwen-code/qwen-code-core';
import { loadSettings } from '../../config/settings.js';

// 【補足】このファイルの役割: `qwen sessions` 系サブコマンドで共有する初期化処理。
// 現在は initSessionService() のみで、packages/cli/src/commands/sessions/list.ts の
// `qwen sessions list` から呼ばれる。

// 【補足】設定（settings.json）を読み、セッション記録の保存先を決めてから
// SessionService（packages/core/src/services/sessionService.ts）を作る。
// 1. advanced.runtimeOutputDir があれば Storage の実行時データ基準ディレクトリを切り替える
//    （これを先にしないと、別の場所のセッション一覧を読んでしまう）。
// 2. worktree.root（ワークツリーの配置先）が設定されていれば SessionService に渡す。
//    ワークツリー内で実行したセッションは cwd が異なるため、記録された cwd から元の
//    リポジトリを割り出してこのプロジェクトのセッションとして認識するのに使われる。
// 対象プロジェクトは常にカレントディレクトリ（process.cwd()）。
export function initSessionService(): SessionService {
  const settings = loadSettings();
  Storage.setRuntimeBaseDir(
    settings.merged.advanced?.runtimeOutputDir,
    process.cwd(),
  );
  const worktreeRoot = settings.merged.worktree?.root;
  return worktreeRoot !== undefined
    ? new SessionService(process.cwd(), { worktreeRoot })
    : new SessionService(process.cwd());
}
