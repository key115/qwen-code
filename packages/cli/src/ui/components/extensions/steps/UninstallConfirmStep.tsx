/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能のアンインストール確認画面。
// - y / Enter で確定（onConfirm を await）、n / Esc で取り消し（onNavigateBack）。
// - 呼び出し元: views/ExtensionActionsView.tsx（onConfirm に handleUninstall() を渡す。
//   実際のアンインストール・ステータス表示・一覧への復帰はそちらが行う）。
import { Box, Text } from 'ink';
import {
  type Extension,
  createDebugLogger,
  getExtensionDisplayName,
} from '@qwen-code/qwen-code-core';
import { theme } from '../../../semantic-colors.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { t, getCurrentLanguage } from '../../../../i18n/index.js';

interface UninstallConfirmStepProps {
  selectedExtension: Extension | null;
  onConfirm: (extension: Extension) => Promise<void>;
  onNavigateBack: () => void;
  /** Whether this step should respond to keyboard input (default true). （このステップがキーボード入力に反応するかどうか（既定は true）） */
  isActive?: boolean;
}

const debugLogger = createDebugLogger('EXTENSION_UNINSTALL_STEP');

export function UninstallConfirmStep({
  selectedExtension,
  onConfirm,
  onNavigateBack,
  isActive = true,
}: UninstallConfirmStepProps) {
  // 【補足】キーハンドラーを async にして onConfirm（Promise を返す）を await し、失敗時は
  // デバッグログに記録するだけで画面には出さない（エラー表示は親の handleUninstall() 側で行う）。
  useKeypress(
    async (key) => {
      if (!selectedExtension) return;

      if (key.name === 'y' || key.name === 'return') {
        try {
          await onConfirm(selectedExtension);
          // Navigation will be handled by the parent component after successful uninstall
          // アンインストール成功後の画面遷移は親コンポーネントが担当する。
        } catch (error) {
          debugLogger.error('Failed to uninstall extension:', error);
        }
      } else if (key.name === 'n' || key.name === 'escape') {
        onNavigateBack();
      }
    },
    { isActive },
  );

  if (!selectedExtension) {
    return (
      <Box>
        <Text color={theme.status.error}>{t('No extension selected')}</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" gap={1}>
      <Text color={theme.status.error}>
        {t('Are you sure you want to uninstall extension "{{name}}"?', {
          name: getExtensionDisplayName(
            selectedExtension,
            getCurrentLanguage(),
          ),
        })}
      </Text>
      <Text color={theme.status.error}>
        {t('Note: Uninstall permanently removes this extension.')}
      </Text>
    </Box>
  );
}
