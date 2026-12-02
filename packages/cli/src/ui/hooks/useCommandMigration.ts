/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { detectTomlCommands } from '../../services/command-migration-tool.js';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】このファイルの役割: 旧形式（TOML）のカスタムコマンドファイルが残っているかを起動時に調べ、
// 新形式への移行を促す案内（migration nudge）を表示するかどうかを管理するフック。
// 呼び出し元: packages/cli/src/ui/AppContainer.tsx。検出処理本体は
// packages/cli/src/services/command-migration-tool.ts の detectTomlCommands()。

/**
 * Hook to detect TOML command files and manage migration nudge visibility.
 * Checks all command directories: workspace, user, and global levels.
 *
 * 日本語
 * TOML 形式のコマンドファイルを検出し、移行案内の表示状態を管理するフック。
 * すべてのコマンドディレクトリ（ワークスペース・ユーザー・グローバル）を調べる。
 *
 * 【注意: 実装との差異】実装が調べているのはワークスペース（.qwen/commands）と
 * ユーザー（~/.qwen/commands）の 2 か所のみで、「グローバル」に相当する追加の検索は無い。
 * また settings 引数は本体内で使われていない。
 */
export function useCommandMigration(
  settings: LoadedSettings,
  storage: Storage,
) {
  const [showMigrationNudge, setShowMigrationNudge] = useState(false);
  const [tomlFiles, setTomlFiles] = useState<string[]>([]);

  // 【補足】非同期チェックの途中でアンマウント（または storage 変更）されたら、cancelled フラグで
  // 以降の setState を止める。各 await の直後に cancelled を確認しているのはそのため。
  useEffect(() => {
    let cancelled = false;

    const checkTomlCommands = async () => {
      const allFiles: string[] = [];

      // Check workspace commands directory (.qwen/commands)
      // ワークスペースのコマンドディレクトリ（.qwen/commands）を確認する
      const workspaceCommandsDir = storage.getProjectCommandsDir();
      const workspaceFiles = await detectTomlCommands(workspaceCommandsDir);
      if (cancelled) return;
      allFiles.push(...workspaceFiles.map((f) => `workspace: ${f}`));

      // Check user commands directory (~/.qwen/commands)
      // ユーザーのコマンドディレクトリ（~/.qwen/commands）を確認する
      const userCommandsDir = Storage.getUserCommandsDir();
      const userFiles = await detectTomlCommands(userCommandsDir);
      if (cancelled) return;
      allFiles.push(...userFiles.map((f) => `user: ${f}`));

      if (!cancelled && allFiles.length > 0) {
        setTomlFiles(allFiles);
        setShowMigrationNudge(true);
      }
    };

    checkTomlCommands();

    return () => {
      cancelled = true;
    };
  }, [storage]);

  return {
    showMigrationNudge,
    tomlFiles,
    setShowMigrationNudge,
  };
}
