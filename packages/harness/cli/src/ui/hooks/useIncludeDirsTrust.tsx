/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 起動時に `--include-directories` などで指定された「追加の作業ディレクトリ」を
// ワークスペースに登録する前に、そのディレクトリを信頼してよいかを確認するフック。
// config.getPendingIncludeDirectories() に溜まった「保留中のディレクトリ」を処理し、
// 1. 設定の additionalDirectories に既に書かれているもの → 信頼済みとして即追加
// 2. それ以外 → MultiFolderTrustDialog（複数フォルダの信頼確認ダイアログ）をカスタムダイアログとして表示し、ユーザーに選ばせる
// 主な呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx の useIncludeDirsTrust(...)（useFolderTrust の判定結果を受け取る）。
// .tsx 拡張子なのは、ダイアログを JSX（<MultiFolderTrustDialog ... />）で生成しているため。

import * as fs from 'node:fs';
import { useEffect } from 'react';
import {
  type Config,
  isFsTouchUnsafePath,
  isWithinRoot,
} from '@qwen-code/core';
import { expandHomeDir, batchAddDirectories } from '../utils/directoryUtils.js';
import { runLogger } from '@qwen-code/core';
import { MultiFolderTrustDialog } from '../components/MultiFolderTrustDialog.js';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import { MessageType, type HistoryItem } from '../types.js';
import type { LoadedSettings } from '../../config/settings.js';

/**
 * Checks whether a given path is within any of the additionalDirectories
 * entries from the merged settings. Uses `isWithinRoot` and `fs.realpathSync`
 * (via a safe helper) to resolve symlinks before comparing.
 */
// 指定したパスが、統合後の設定の additionalDirectories のいずれかに含まれるか調べる。
// 安全な補助処理経由の fs.realpathSync でシンボリックリンクを解決し、isWithinRoot で比較する。
function isPathInAdditionalDirectories(
  path: string,
  additionalDirs: string[],
): boolean {
  const realPathToAdd = getRealPath(expandHomeDir(path));
  for (const dir of additionalDirs) {
    const realDir = getRealPath(expandHomeDir(dir));
    if (isWithinRoot(realPathToAdd, realDir)) {
      return true;
    }
  }
  return false;
}

// 【補足】シンボリックリンクを解決した実パスを返す。存在しない・解決に失敗した場合は入力をそのまま返す
// （例外で起動を止めないため）。
function getRealPath(location: string): string {
  // Keep the operator's spelling for network locations — realpathSync would
  // resolve a DFS alias or mapped drive to a different UNC host and
  // isWithinRoot would then miss. Mirrors config/trustedFolders.ts. It also
  // avoids the SMB/NTLM handshake the probe would perform.
  // ネットワーク上の場所は利用者が指定した表記を保つ。
  // realpathSync は DFS の別名や割り当てドライブを別の UNC ホストに解決し、isWithinRoot の判定から外れる場合がある。
  // config/trustedFolders.ts と同じ扱いにし、確認に伴う SMB/NTLM の通信も避ける。
  if (isFsTouchUnsafePath(location)) {
    return location;
  }
  try {
    return fs.existsSync(location) ? fs.realpathSync(location) : location;
  } catch {
    return location;
  }
}

// 【補足】ディレクトリ追加の後処理。追加ディレクトリのメモリ（QWEN.md などのコンテキストファイル）を読む設定なら
// メモリを再読み込みし、途中で出たエラーをまとめて履歴にエラー表示する。
// MultiFolderTrustDialog にも props として渡され、ダイアログでの選択完了後にも呼ばれる。
async function finishAddingDirectories(
  config: Config,
  addItem: (
    itemData: Omit<HistoryItem, 'id'>,
    baseTimestamp?: number,
  ) => number,
  added: string[],
  errors: string[],
) {
  if (!config) {
    addItem({
      type: MessageType.ERROR,
      text: 'Configuration is not available.',
    });
    return;
  }

  try {
    if (config.shouldLoadMemoryFromIncludeDirectories()) {
      await config.getMemoryContextManager()?.refresh();
    }
  } catch (error) {
    errors.push(`Error refreshing memory: ${(error as Error).message}`);
  }

  if (added.length > 0) {
    // Added directories are read from workspace state on the next request.
    // 追加したディレクトリは次の要求時にワークスペースの状態から読む。
  }

  if (errors.length > 0) {
    addItem({ type: MessageType.ERROR, text: errors.join('\n') });
  }
}

export function useIncludeDirsTrust(
  config: Config,
  isTrustedFolder: boolean | undefined,
  historyManager: UseHistoryManagerReturn,
  setCustomDialog: (dialog: React.ReactNode | null) => boolean | void,
  settings: LoadedSettings,
) {
  const { addItem } = historyManager;

  useEffect(() => {
    // Don't run this until the initial trust is determined.
    // 最初の信頼判定が確定するまでは実行しない。
    if (isTrustedFolder === undefined || !config) {
      return;
    }

    const pendingDirs = config.getPendingIncludeDirectories();
    if (pendingDirs.length === 0) {
      return;
    }

    // 【注意: 実装との差異】直上の判定で isTrustedFolder === undefined なら既に return しているため、
    // 「信頼機能が無効なら undefined」のケースは実際にはここに来ない。ここで効いているのは
    // config.getFolderTrust() === false（機能無効）または isTrustedFolder === false（不信頼）の判定。
    // If folder trust is disabled, isTrustedFolder will be undefined.
    // In that case, or if the user decided not to trust the main folder,
    // we can just add the directories without checking them.
    // フォルダーの信頼機能が無効なら isTrustedFolder は undefined になる。
    // その場合とユーザーがメインフォルダーを信頼しないと決めた場合は、個々のディレクトリの信頼を確認せず追加できる。
    if (config.getFolderTrust() === false || isTrustedFolder === false) {
      const added: string[] = [];
      const errors: string[] = [];
      const workspaceContext = config.getWorkspaceContext();

      const result = batchAddDirectories(workspaceContext, pendingDirs);
      added.push(...result.added);
      errors.push(...result.errors);

      if (added.length > 0 || errors.length > 0) {
        // eslint-disable-next-line @typescript-eslint/no-floating-promises
        finishAddingDirectories(config, addItem, added, errors);
      }
      config.clearPendingIncludeDirectories();
      return;
    }

    // Collect additionalDirectories from all settings scopes. Directories
    // explicitly listed in any scope (including the project-level workspace
    // or local settings) are already trusted by the user and should not
    // trigger a trust dialog.
    // すべての設定範囲から additionalDirectories を集める。
    // プロジェクトのワークスペース設定やローカル設定を含め、どこかで明示されたディレクトリはユーザーがすでに信頼しているため、改めて信頼確認ダイアログを出さない。
    const additionalDirs: string[] = [
      ...(settings.merged.permissions?.additionalDirectories ?? []),
      ...(settings.local.settings.permissions?.additionalDirectories ?? []),
    ];
    const undefinedTrustDirs: string[] = [];
    const trustedDirs: string[] = [];
    const added: string[] = [];
    const errors: string[] = [];

    for (const pathToAdd of pendingDirs) {
      const expandedPath = expandHomeDir(pathToAdd.trim());
      const isTrusted = isPathInAdditionalDirectories(
        expandedPath,
        additionalDirs,
      );
      if (isTrusted) {
        trustedDirs.push(pathToAdd.trim());
      } else {
        undefinedTrustDirs.push(pathToAdd.trim());
      }
    }

    const workspaceContext = config.getWorkspaceContext();
    if (trustedDirs.length > 0) {
      const result = batchAddDirectories(workspaceContext, trustedDirs);
      added.push(...result.added);
      errors.push(...result.errors);
    }

    if (undefinedTrustDirs.length > 0) {
      runLogger.log(
        'Creating custom dialog with undecidedDirs:',
        undefinedTrustDirs,
      );
      // 【補足】信頼が未確定のディレクトリがあるときは、ダイアログ側で残りの追加と後処理を行う。
      // 既に追加済み（added）とエラー（errors）を引き継ぎ、完了時（onComplete）にダイアログを閉じて保留リストを空にする。
      setCustomDialog(
        <MultiFolderTrustDialog
          folders={undefinedTrustDirs}
          onComplete={() => {
            setCustomDialog(null);
            config.clearPendingIncludeDirectories();
          }}
          trustedDirs={added}
          errors={errors}
          finishAddingDirectories={finishAddingDirectories}
          config={config}
          addItem={addItem}
        />,
      );
    } else if (added.length > 0 || errors.length > 0) {
      // eslint-disable-next-line @typescript-eslint/no-floating-promises
      finishAddingDirectories(config, addItem, added, errors);
      config.clearPendingIncludeDirectories();
    }
  }, [isTrustedFolder, config, addItem, setCustomDialog, settings]);
}
