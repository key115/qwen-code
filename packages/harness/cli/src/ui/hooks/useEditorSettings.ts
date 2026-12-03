/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useCallback } from 'react';
import type {
  LoadableSettingScope,
  LoadedSettings,
} from '../../config/settings.js';
import { MessageType } from '../types.js';
import type { EditorType } from '@qwen-code/core';
import {
  hasValidEditorCommand,
  getEditorDisplayName,
  coreEvents,
  CoreEvent,
} from '@qwen-code/core';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';

// 【補足】このファイルの役割: 外部エディタ（差分の確認・編集に使う VS Code / Vim など）を選ぶダイアログの
// 開閉と、選択結果の設定ファイルへの保存を扱うフック。
// - 呼び出し元: packages/harness/cli/src/ui/AppContainer.tsx（/editor コマンドや、エディタ未設定時の要求でダイアログを開く）。
// - 選択肢の一覧は ../editors/editorSettingsManager.ts が作り、ダイアログ本体は components/EditorSettingsDialog.tsx。
// - 選択・キャンセルのどちらでも CoreEvent.EditorSelected を発行する。core の utils/editor.ts の resolveEditorAsync() が
//   このイベントを待っており（エディタ未設定のまま外部編集が必要になったとき）、ここで待ちが解除される。
//   キャンセル時は editor: undefined を送り、待っている側に「選ばれなかった」ことを伝える。

// 【補足】設定ファイル（settings.json）内のキー。ドット区切りで general セクションの preferredEditor を指す。
const PREFERRED_EDITOR_SETTING_KEY = 'general.preferredEditor';

interface UseEditorSettingsReturn {
  isEditorDialogOpen: boolean;
  openEditorDialog: () => void;
  handleEditorSelect: (
    editorType: EditorType | undefined,
    scope: LoadableSettingScope,
  ) => void;
  exitEditorDialog: () => void;
}

export const useEditorSettings = (
  loadedSettings: LoadedSettings,
  setEditorError: (error: string | null) => void,
  addItem: UseHistoryManagerReturn['addItem'],
): UseEditorSettingsReturn => {
  const [isEditorDialogOpen, setIsEditorDialogOpen] = useState(false);

  const openEditorDialog = useCallback(() => {
    setIsEditorDialogOpen(true);
  }, []);

  const handleEditorSelect = useCallback(
    (editorType: EditorType | undefined, scope: LoadableSettingScope) => {
      // 【補足】scope はユーザー設定／ワークスペース設定など、どの設定ファイルに保存するかの指定。
      // editorType が undefined なら設定の解除（None を選んだ場合）。インストールされていないエディタは保存しない。
      // setValue() が false を返したら（保存されなかったら）何もしない。
      if (editorType && !hasValidEditorCommand(editorType)) {
        return;
      }

      try {
        const saved = loadedSettings.setValue(
          scope,
          PREFERRED_EDITOR_SETTING_KEY,
          editorType,
        );
        if (!saved) return;
        addItem(
          {
            type: MessageType.INFO,
            text: `Editor preference ${editorType ? `set to "${getEditorDisplayName(editorType)}"` : 'cleared'} in ${scope} settings.`,
          },
          Date.now(),
        );
        setEditorError(null);
        setIsEditorDialogOpen(false);
        coreEvents.emit(CoreEvent.EditorSelected, { editor: editorType });
      } catch (error) {
        setEditorError(`Failed to set editor preference: ${error}`);
      }
    },
    [loadedSettings, setEditorError, addItem],
  );

  const exitEditorDialog = useCallback(() => {
    setIsEditorDialogOpen(false);
    coreEvents.emit(CoreEvent.EditorSelected, { editor: undefined });
  }, []);

  return {
    isEditorDialogOpen,
    openEditorDialog,
    handleEditorSelect,
    exitEditorDialog,
  };
};
