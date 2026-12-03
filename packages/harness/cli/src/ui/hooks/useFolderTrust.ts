/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 起動したフォルダ（プロジェクト）を「信頼済み」とするかを判定し、
// 未判定なら信頼確認ダイアログ（FolderTrustDialog）を出すためのフック。
// 信頼されていないフォルダでは、プロジェクト設定・hooks・MCP サーバー・コンテキストファイル（QWEN.md 等）を
// 読み込まない。悪意のあるリポジトリを開いただけで任意コマンドが実行されるのを防ぐセキュリティ機能。
// 主な呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx の useFolderTrust(...)。
// 判定本体は packages/harness/cli/src/config/trustedFolders.ts の isWorkspaceTrusted()。

import { useState, useCallback, useEffect, useRef } from 'react';
import type { LoadedSettings } from '../../config/settings.js';
import { SettingScope } from '../../config/settings.js';
import type { FolderTrustChoice } from '../components/FolderTrustDialog.js';
import { isWorkspaceTrusted } from '../../config/trustedFolders.js';
import { type HistoryItemWithoutId, MessageType } from '../types.js';
import {
  coreEvents,
  DEFAULT_CONTEXT_FILENAME,
  ExitCodes,
  isHeadlessMode,
  FolderTrustDiscoveryService,
  type FolderDiscoveryResults,
  type Config,
  BRAND_CLI_NAME,
  sessionLogger,
} from '@qwen-code/core';
import { gracefulExit } from '../../utils/cleanup.js';

export const useFolderTrust = (
  settings: LoadedSettings,
  config: Config,
  onTrustChange: (isTrusted: boolean | undefined) => void,
  addItem: (item: HistoryItemWithoutId, timestamp: number) => number,
) => {
  // 【補足】isTrusted は 3 値: true=信頼済み、false=明示的に不信頼、undefined=まだ決まっていない（ダイアログで確認が必要）。
  // Java の Boolean（null 許容）に近いが、TypeScript では boolean | undefined のユニオン型で表す。
  const [isTrusted, setIsTrusted] = useState<boolean | undefined>(undefined);
  const [isFolderTrustDialogOpen, setIsFolderTrustDialogOpen] = useState(false);
  const [discoveryResults, setDiscoveryResults] =
    useState<FolderDiscoveryResults | null>(null);
  // 【補足】「不信頼フォルダです」案内を起動時に 1 回だけ出すためのフラグ（エフェクトの再実行で重複表示しないため）。
  const startupMessageSent = useRef(false);

  // 【補足】folderTrust（機能自体の有効/無効）はエフェクトの依存配列にのみ使われ、設定変更時に再判定させる役割。
  const folderTrust = settings.merged.security.folderTrust.enabled ?? true;
  // Trust gates project resources, which remain rooted in the original project
  // when the session runs inside a worktree.
  // 信頼設定に応じてプロジェクトのリソースの利用を制御する。
  // セッションが作業ツリー内で動作していても、それらのリソースは元のプロジェクトを基準とする。
  const projectRoot = config.storage.getProjectRoot();

  // 【補足】起動時（と設定変更時）の信頼判定:
  // 1. isWorkspaceTrusted() で現在の信頼状態を得る。
  // 2. 未判定/不信頼なら、FolderTrustDiscoveryService.discover() でフォルダ内に何があるか
  //    （hooks・MCP 設定など）を非同期に調べ、ダイアログでユーザーに見せる材料にする。
  // 3. ヘッドレス（非対話）モードではダイアログを出せないので閉じたままにし、onTrustChange(true) で起動を進める。
  //    【注意】ここでは onTrustChange に常に true を渡しているが、isTrusted 状態には実際の判定値を入れている。
  // 4. 対話モードでは、未判定（undefined）のときだけダイアログを開く。
  // isMounted は、非同期処理の完了がアンマウント後になった場合に state 更新しないためのガード。
  useEffect(() => {
    let isMounted = true;
    const { isTrusted: trusted } = isWorkspaceTrusted(
      settings.merged,
      projectRoot,
    );

    if (trusted === undefined || trusted === false) {
      void FolderTrustDiscoveryService.discover(projectRoot)
        .then((results) => {
          if (isMounted) {
            setDiscoveryResults(results);
          }
        })
        .catch(() => {
          // Silently ignore discovery errors as they are handled within the service
          // and reported via results.discoveryErrors if successful.
          // 検出中のエラーはここでは何もせずに無視する。
          // サービス内で処理し、成功時の results.discoveryErrors で報告するため。
        });
    }

    const showUntrustedMessage = () => {
      if (trusted === false && !startupMessageSent.current) {
        addItem(
          {
            type: MessageType.INFO,
            text: `This folder is untrusted, project settings, hooks, MCPs, and ${DEFAULT_CONTEXT_FILENAME} files will not be applied for this folder.\nUse the \`/permissions\` command to change the trust level.`,
          },
          Date.now(),
        );
        startupMessageSent.current = true;
      }
    };

    if (isHeadlessMode()) {
      if (isMounted) {
        setIsTrusted(trusted);
        setIsFolderTrustDialogOpen(false);
        onTrustChange(true);
        showUntrustedMessage();
      }
    } else if (isMounted) {
      setIsTrusted(trusted);
      setIsFolderTrustDialogOpen(trusted === undefined);
      onTrustChange(trusted);
      showUntrustedMessage();
    }

    return () => {
      isMounted = false;
    };
  }, [folderTrust, onTrustChange, settings.merged, addItem, projectRoot]);

  // 【補足】ダイアログで選択されたときの処理。引数 _choice は現在使われておらず、選択内容にかかわらず「信頼する」として扱う
  // （信頼しない選択肢は別経路で終了処理などを行うと思われる【推測】）。
  // ユーザー設定（SettingScope.User）の permissions.trustDirectories にプロジェクトルートを追加保存する。
  // 保存に失敗したら、不整合な状態で続行しないようエラー表示後 100ms 待って CLI を終了させる
  // （setTimeout で遅らせるのは、エラーメッセージを画面に描画する時間を確保するため【推測】）。
  const handleFolderTrustSelect = useCallback(
    async (_choice: FolderTrustChoice) => {
      try {
        const saved = settings.updateValue(
          SettingScope.User,
          'permissions.trustDirectories',
          (current) => {
            const trustedDirs = Array.isArray(current)
              ? current.filter(
                  (entry): entry is string => typeof entry === 'string',
                )
              : [];
            return trustedDirs.includes(projectRoot)
              ? trustedDirs
              : [...trustedDirs, projectRoot];
          },
        );
        if (!saved) throw new Error('Settings write failed');
      } catch {
        coreEvents.emitFeedback(
          'error',
          `Failed to save trust settings. Exiting ${BRAND_CLI_NAME}.`,
        );
        setTimeout(async () => {
          sessionLogger.setExitContext({
            reason: 'config_error',
            exit_code: ExitCodes.FATAL_CONFIG_ERROR,
            message: 'Failed to save folder trust settings',
            source: 'ui.folderTrust',
          });
          await gracefulExit(ExitCodes.FATAL_CONFIG_ERROR, {
            exitReason: 'error',
          });
        }, 100);
        return;
      }

      const currentIsTrusted = true;

      // Reactively update trust state on Config and Settings without restart.
      // Config.isTrustedFolder() will now return the updated value, which
      // downstream callers (approval mode, skills, MCP, etc.) will pick up.
      // 再起動せずに Config と Settings の信頼状態を更新する。
      // Config.isTrustedFolder() は更新後の値を返し、承認モード、スキル、MCP などの呼び出し側はその値を参照する。
      settings.setTrusted(currentIsTrusted);
      config.setTrustedFolder(currentIsTrusted);

      onTrustChange(currentIsTrusted);
      setIsTrusted(currentIsTrusted);
      setIsFolderTrustDialogOpen(false);
    },
    [onTrustChange, config, settings, projectRoot],
  );

  return {
    isTrusted,
    isFolderTrustDialogOpen,
    discoveryResults,
    handleFolderTrustSelect,
  };
};
