/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /editor コマンドで開く「外部エディタ選択ダイアログ」の開閉状態と、
// 選択結果を設定（general.preferredEditor）に保存する処理を提供するフック。
// 保存後は INFO メッセージを履歴に追加し、チャット記録サービスにもスラッシュコマンドの結果として記録する。
// 主な呼び出し元: ui/AppContainer.tsx（ui/opentui/dialogs-misc.tsx は同じガード処理を独自に再実装している）。
// 選んだエディタは外部エディタの起動（ui/hooks/useLaunchEditor.ts。ツール確認時の内容編集など）で使われる。
import { useState, useCallback } from 'react';
import type { LoadedSettings, SettingScope } from '../../config/settings.js';
import { type HistoryItemWithoutId, MessageType } from '../types.js';
import type { Config, EditorType } from '@qwen-code/qwen-code-core';
import {
  allowEditorTypeInSandbox,
  checkHasEditorType,
} from '@qwen-code/qwen-code-core';

interface UseEditorSettingsReturn {
  isEditorDialogOpen: boolean;
  openEditorDialog: () => void;
  handleEditorSelect: (
    editorType: EditorType | undefined,
    scope: SettingScope,
  ) => void;
  exitEditorDialog: () => void;
}

export const useEditorSettings = (
  loadedSettings: LoadedSettings,
  setEditorError: (error: string | null) => void,
  addItem: (item: HistoryItemWithoutId, timestamp: number) => void,
  config?: Config,
): UseEditorSettingsReturn => {
  const [isEditorDialogOpen, setIsEditorDialogOpen] = useState(false);

  const openEditorDialog = useCallback(() => {
    setIsEditorDialogOpen(true);
  }, []);

  const handleEditorSelect = useCallback(
    (editorType: EditorType | undefined, scope: SettingScope) => {
      // 【補足】editorType が undefined の場合は「設定をクリア」の意味。指定がある場合は、
      // そのエディタがインストール済みか（checkHasEditorType）と、サンドボックス内で使用可能か
      // （allowEditorTypeInSandbox）を確認し、どちらかを満たさなければ何もせずに戻る（ダイアログは開いたまま）。
      if (
        editorType &&
        (!checkHasEditorType(editorType) ||
          !allowEditorTypeInSandbox(editorType))
      ) {
        return;
      }

      try {
        loadedSettings.setValue(scope, 'general.preferredEditor', editorType);
        const feedbackItem: HistoryItemWithoutId & Record<string, unknown> = {
          type: MessageType.INFO,
          text: `Editor preference ${editorType ? `set to "${editorType}"` : 'cleared'} in ${scope} settings.`,
        };
        addItem(feedbackItem, Date.now());
        // 【補足】`?.()` はオプショナル呼び出し。config やメソッドが無ければ何もしない。
        // セッション記録に /editor の結果を残し、セッション再開時に履歴を復元できるようにする【推測】。
        config?.getChatRecordingService?.()?.recordSlashCommand({
          phase: 'result',
          rawCommand: '/editor',
          outputHistoryItems: [feedbackItem],
        });
        setEditorError(null);
        setIsEditorDialogOpen(false);
      } catch (error) {
        setEditorError(`Failed to set editor preference: ${error}`);
      }
    },
    [loadedSettings, setEditorError, addItem, config],
  );

  const exitEditorDialog = useCallback(() => {
    setIsEditorDialogOpen(false);
  }, []);

  return {
    isEditorDialogOpen,
    openEditorDialog,
    handleEditorSelect,
    exitEditorDialog,
  };
};
