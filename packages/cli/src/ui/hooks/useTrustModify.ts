/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /trust コマンド（ui/commands/trustCommand.ts）で開く「フォルダー信頼（folder trust）」変更ダイアログの
// 状態と操作を提供するフック。呼び出し元: ui/components/TrustDialog.tsx の useTrustModify(onExit, addItem)。
// 信頼設定の読み書きは config/trustedFolders.ts（loadTrustedFolders / isWorkspaceTrusted）が担う。
// 信頼状態が変わる（信頼↔非信頼）場合は CLI の再起動が必要なため、すぐには保存せず pending に保持し、
// ダイアログ側の再起動確認後に commitTrustLevelChange() で書き込む。
import { useState, useCallback } from 'react';
import * as process from 'node:process';
import {
  loadTrustedFolders,
  TrustLevel,
  isWorkspaceTrusted,
} from '../../config/trustedFolders.js';
import { useSettings } from '../contexts/SettingsContext.js';

import { MessageType } from '../types.js';
import { type UseHistoryManagerReturn } from './useHistoryManager.js';
import type { LoadedSettings } from '../../config/settings.js';

interface TrustState {
  currentTrustLevel: TrustLevel | undefined;
  isInheritedTrustFromParent: boolean;
  isInheritedTrustFromIde: boolean;
}

// 【補足】ダイアログを開いた時点の信頼状態を計算する。
// - currentTrustLevel: 信頼設定ファイル（ユーザー単位）に cwd が明示登録されているレベル
// - isInheritedTrust...: 明示設定が無い（または DO_NOT_TRUST）のに信頼されている＝
//   親フォルダー（source === 'file'）または接続中 IDE のワークスペース（source === 'ide'）から継承している
function getInitialTrustState(
  settings: LoadedSettings,
  cwd: string,
): TrustState {
  const folders = loadTrustedFolders();
  const explicitTrustLevel = folders.user.config[cwd];
  const { isTrusted, source } = isWorkspaceTrusted(settings.merged);

  const isInheritedTrust =
    isTrusted &&
    (!explicitTrustLevel || explicitTrustLevel === TrustLevel.DO_NOT_TRUST);

  return {
    currentTrustLevel: explicitTrustLevel,
    isInheritedTrustFromParent: !!(source === 'file' && isInheritedTrust),
    isInheritedTrustFromIde: !!(source === 'ide' && isInheritedTrust),
  };
}

export const useTrustModify = (
  onExit: () => void,
  addItem: UseHistoryManagerReturn['addItem'],
) => {
  const settings = useSettings();
  const cwd = process.cwd();

  // 【補足】初期状態はマウント時に 1 度だけ計算して固定する（useState の遅延初期化）。
  // 分割代入でセッターを受け取っていない state は事実上の読み取り専用値。
  const [initialState] = useState(() => getInitialTrustState(settings, cwd));

  const [currentTrustLevel] = useState<TrustLevel | undefined>(
    initialState.currentTrustLevel,
  );
  const [pendingTrustLevel, setPendingTrustLevel] = useState<
    TrustLevel | undefined
  >();
  const [isInheritedTrustFromParent] = useState(
    initialState.isInheritedTrustFromParent,
  );
  const [isInheritedTrustFromIde] = useState(
    initialState.isInheritedTrustFromIde,
  );
  const [needsRestart, setNeedsRestart] = useState(false);

  const isFolderTrustEnabled = !!settings.merged.security?.folderTrust?.enabled;

  const updateTrustLevel = useCallback(
    (trustLevel: TrustLevel) => {
      const wasTrusted = isWorkspaceTrusted(settings.merged).isTrusted;

      // Create a temporary config to check the new trust status without writing
      // 書き込まずに新しい信頼状態を確かめるため、一時的な設定オブジェクトを作る。
      const currentConfig = loadTrustedFolders().user.config;
      const newConfig = { ...currentConfig, [cwd]: trustLevel };

      const { isTrusted, source } = isWorkspaceTrusted(
        settings.merged,
        newConfig,
      );

      // 【補足】「信頼しない」を選んでも親フォルダーや IDE からの継承で信頼されたままになる場合は警告を出す。
      if (trustLevel === TrustLevel.DO_NOT_TRUST && isTrusted) {
        let message =
          'Note: This folder is still trusted because the connected IDE workspace is trusted.';
        if (source === 'file') {
          message =
            'Note: This folder is still trusted because a parent folder is trusted.';
        }
        addItem(
          {
            type: MessageType.WARNING,
            text: message,
          },
          Date.now(),
        );
      }

      // 【補足】実効的な信頼状態が変わる → 再起動が必要なので保留にする（needsRestart を立てる）。
      // 変わらない → その場でファイルへ保存してダイアログを閉じる（onExit）。
      if (wasTrusted !== isTrusted) {
        setPendingTrustLevel(trustLevel);
        setNeedsRestart(true);
      } else {
        setPendingTrustLevel(undefined);
        setNeedsRestart(false);
        const folders = loadTrustedFolders();
        try {
          folders.setValue(cwd, trustLevel);
        } catch (error) {
          addItem(
            {
              type: MessageType.ERROR,
              text: `Could not update workspace trust: ${error instanceof Error ? error.message : String(error)}`,
            },
            Date.now(),
          );
          return;
        }
        onExit();
      }
    },
    [cwd, settings.merged, onExit, addItem],
  );

  // 【補足】保留中の信頼レベルを実際に保存する。保存できたら true（呼び出し側が再起動へ進む）、
  // 保留なし・保存失敗なら false を返す。
  const commitTrustLevelChange = useCallback(() => {
    if (!pendingTrustLevel) return false;
    const folders = loadTrustedFolders();
    try {
      folders.setValue(cwd, pendingTrustLevel);
      return true;
    } catch (error) {
      addItem(
        {
          type: MessageType.ERROR,
          text: `Could not update workspace trust: ${error instanceof Error ? error.message : String(error)}`,
        },
        Date.now(),
      );
      return false;
    }
  }, [addItem, cwd, pendingTrustLevel]);

  return {
    cwd,
    currentTrustLevel,
    isInheritedTrustFromParent,
    isInheritedTrustFromIde,
    needsRestart,
    updateTrustLevel,
    commitTrustLevelChange,
    isFolderTrustEnabled,
  };
};
