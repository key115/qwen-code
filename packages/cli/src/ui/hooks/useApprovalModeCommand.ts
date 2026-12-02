/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback } from 'react';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { LoadedSettings, SettingScope } from '../../config/settings.js';
import { MessageType, type HistoryItemWithoutId } from '../types.js';

// 【補足】このファイルの役割: /approval-mode コマンドで開く「承認モード選択ダイアログ」の開閉と、
// 選択されたモードの保存・適用を担うフック。呼び出し元: packages/cli/src/ui/AppContainer.tsx。
// 承認モード（ApprovalMode）は、ツール実行（ファイル編集・シェル実行など）のたびにユーザー確認を求めるか
// どうかを決める権限設定（DEFAULT / PLAN / AUTO_EDIT / YOLO など）。

interface UseApprovalModeCommandReturn {
  isApprovalModeDialogOpen: boolean;
  openApprovalModeDialog: () => void;
  handleApprovalModeSelect: (
    mode: ApprovalMode | undefined,
    scope: SettingScope,
  ) => void;
}

export const useApprovalModeCommand = (
  loadedSettings: LoadedSettings,
  config: Config,
  addItem?: (item: HistoryItemWithoutId, baseTimestamp: number) => void,
): UseApprovalModeCommandReturn => {
  const [isApprovalModeDialogOpen, setIsApprovalModeDialogOpen] =
    useState(false);

  const openApprovalModeDialog = useCallback(() => {
    setIsApprovalModeDialogOpen(true);
  }, []);

  const handleApprovalModeSelect = useCallback(
    (mode: ApprovalMode | undefined, scope: SettingScope) => {
      try {
        if (!mode) {
          // User cancelled the dialog
          // ユーザーがダイアログをキャンセルした
          setIsApprovalModeDialogOpen(false);
          return;
        }

        try {
          // Do not persist a privileged mode that this workspace cannot use;
          // User scope would make it active in other trusted workspaces.
          // このワークスペースで使えない特権モードは保存しない。User スコープに保存すると、
          // 他の信頼済みワークスペースでも有効になってしまうため。
          // 【補足】信頼されていないフォルダでは DEFAULT と PLAN 以外（自動承認系）を拒否する。
          // 【推測】clone しただけのリポジトリで勝手にツールが自動実行されるのを防ぐセキュリティ上の制約。
          if (
            !config.isTrustedFolder() &&
            mode !== ApprovalMode.DEFAULT &&
            mode !== ApprovalMode.PLAN
          ) {
            throw new Error(
              'Cannot enable privileged approval modes in an untrusted folder.',
            );
          }
          loadedSettings.setValue(scope, 'tools.approvalMode', mode);
          // A higher-precedence scope can shadow the value just written (the
          // dialog warns about this); keep the session on the effective mode.
          // より優先度の高いスコープ（例: Workspace）が今書き込んだ値を上書きしていることがある
          // （ダイアログはこれを警告する）。セッションは実際に有効なモードに合わせる。
          const effectiveMode =
            loadedSettings.merged.tools?.approvalMode ?? mode;
          config.setApprovalMode(effectiveMode);
        } catch (e) {
          // Say so instead of closing silently: the refusal is otherwise
          // invisible, because the dialog is dismissed either way.
          // 黙って閉じずにその旨を表示する: どちらにせよダイアログは閉じられるので、
          // 表示しなければ拒否されたことがユーザーに見えない。
          addItem?.(
            { type: MessageType.ERROR, text: (e as Error).message },
            Date.now(),
          );
        }
      } finally {
        setIsApprovalModeDialogOpen(false);
      }
    },
    [config, loadedSettings, addItem],
  );

  return {
    isApprovalModeDialogOpen,
    openApprovalModeDialog,
    handleApprovalModeSelect,
  };
};
