/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Text } from 'ink';
import { useCallback, useMemo } from 'react';
import { theme } from '../semantic-colors.js';
import { useUIActions } from '../contexts/UIActionsContext.js';
import {
  useRegisterFallbackHandler,
  type ActionHandler,
} from '../contexts/ActionHandlerRegistry.js';
import { BaseTabDialog } from './shared/BaseTabDialog.js';
import { SHORTCUT_HINTS } from '../constants/shortcuts.js';

// 【補足】このファイルの役割: 管理者設定（組織が配布するポリシー的な設定）が実行中に
// 変更されたことを知らせ、セッションの再起動を促す警告ダイアログ。DialogManager.tsx から表示される。
// 新しい管理者設定は再起動しないと反映されないため、R キーで handleRestart() を呼べるようにしている。
//
// 【補足】キー入力の仕組み: useRegisterFallbackHandler('Dialog', ...) で、「Dialog」キーボード
// コンテキストにおいて他の専用アクションに一致しなかったキーを受け取るハンドラを登録する。
// ハンドラが true を返すと「処理済み」となり、他へ伝播しない。
// useCallback/useMemo は再描画のたびに関数・配列が作り直されて登録し直しになるのを防ぐためのもの。
export const AdminSettingsChangedDialog = () => {
  const { handleRestart } = useUIActions();

  const restartHints = useMemo(
    () => [{ label: SHORTCUT_HINTS.R_RESTART, order: 10 }],
    [],
  );

  const fallbackHandler = useCallback<ActionHandler>(
    (key) => {
      if (key.sequence === 'r' || key.sequence === 'R') {
        handleRestart();
        return true;
      }
      return false;
    },
    [handleRestart],
  );

  useRegisterFallbackHandler('Dialog', fallbackHandler);

  return (
    <BaseTabDialog
      title="Admin Settings Changed"
      borderColor={theme.status.warning}
      extraHints={restartHints}
    >
      <Text color={theme.status.warning}>
        Admin settings have changed. Please restart the session to apply new
        settings.
      </Text>
    </BaseTabDialog>
  );
};
