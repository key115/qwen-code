/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 現在の作業ディレクトリ（cwd）を「信頼できるフォルダ」とみなすかどうか
// （フォルダ信頼 / folder trust）を管理するフック。信頼されていないフォルダでは、
// プロジェクト設定や MCP サーバー等の自動読み込みが制限されるセキュリティ機能。
//   - 起動時: isWorkspaceTrusted() で判定し、未決定（undefined）ならフォルダ信頼ダイアログを開く。
//   - 選択時: 選択結果を trustedFolders ファイル（config/trustedFolders.ts）に保存し、
//            信頼状態が変化した場合は再起動が必要なので isRestarting を立ててダイアログを開いたままにする。
// 主な呼び出し元: ui/AppContainer.tsx（OpenTUI 版の ui/opentui/folder-trust-gate.tsx は同等の処理を独自に移植している）。
import { useState, useCallback, useEffect } from 'react';
import type { LoadedSettings } from '../../config/settings.js';
import { FolderTrustChoice } from '../components/FolderTrustDialog.js';
import {
  loadTrustedFolders,
  TrustLevel,
  isWorkspaceTrusted,
} from '../../config/trustedFolders.js';
import * as process from 'node:process';
import { writeStderrLineSafe } from '../../utils/stdioHelpers.js';

export const useFolderTrust = (
  settings: LoadedSettings,
  onTrustChange: (isTrusted: boolean | undefined) => void,
) => {
  // 【補足】isTrusted は 3 値: true（信頼）/ false（非信頼）/ undefined（未決定・機能無効）。
  // TypeScript のユニオン型 `boolean | undefined` で表現している。
  const [isTrusted, setIsTrusted] = useState<boolean | undefined>(undefined);
  const [isFolderTrustDialogOpen, setIsFolderTrustDialogOpen] = useState(false);
  const [isRestarting, setIsRestarting] = useState(false);

  const folderTrust = settings.merged.security?.folderTrust?.enabled;

  useEffect(() => {
    const { isTrusted: trusted } = isWorkspaceTrusted(settings.merged);
    setIsTrusted(trusted);
    setIsFolderTrustDialogOpen(trusted === undefined);
    onTrustChange(trusted);
  }, [folderTrust, onTrustChange, settings.merged]);

  const handleFolderTrustSelect = useCallback(
    (choice: FolderTrustChoice) => {
      const trustedFolders = loadTrustedFolders();
      const cwd = process.cwd();
      let trustLevel: TrustLevel;

      const wasTrusted = isTrusted ?? false;

      switch (choice) {
        case FolderTrustChoice.TRUST_FOLDER:
          trustLevel = TrustLevel.TRUST_FOLDER;
          break;
        case FolderTrustChoice.TRUST_PARENT:
          trustLevel = TrustLevel.TRUST_PARENT;
          break;
        case FolderTrustChoice.DO_NOT_TRUST:
          trustLevel = TrustLevel.DO_NOT_TRUST;
          break;
        default:
          return;
      }

      try {
        trustedFolders.setValue(cwd, trustLevel);
      } catch (error) {
        writeStderrLineSafe('Error saving trusted folders file.');
        writeStderrLineSafe(
          error instanceof Error ? error.message : String(error),
        );
        return;
      }
      const currentIsTrusted =
        trustLevel === TrustLevel.TRUST_FOLDER ||
        trustLevel === TrustLevel.TRUST_PARENT;
      setIsTrusted(currentIsTrusted);
      onTrustChange(currentIsTrusted);

      // 【補足】信頼状態が変わると読み込むべき設定・拡張機能などが変わるため、CLI の再起動が必要になる。
      // その場合はダイアログを開いたまま「再起動中」表示に切り替える（ダイアログ側が isRestarting を見る）。
      const needsRestart = wasTrusted !== currentIsTrusted;
      if (needsRestart) {
        setIsRestarting(true);
        setIsFolderTrustDialogOpen(true);
      } else {
        setIsFolderTrustDialogOpen(false);
      }
    },
    [onTrustChange, isTrusted],
  );

  return {
    isTrusted,
    isFolderTrustDialogOpen,
    handleFolderTrustSelect,
    isRestarting,
  };
};
