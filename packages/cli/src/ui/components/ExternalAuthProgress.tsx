/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { t } from '../../i18n/index.js';
import { useKeypress } from '../hooks/useKeypress.js';

// 【補足】このファイルの役割: 外部の認証フロー（OpenAI 互換プロバイダーでブラウザ等を使う認証）の
// 進行中に表示する「認証完了をお待ちください」パネル。タイトル・メッセージ・詳細は呼び出し側が渡す。
// 主な呼び出し元: components/DialogManager.tsx（uiState.auth.pendingAuthType === USE_OPENAI かつ
// externalAuthState があるとき。onCancel で認証を取り消し、認証ダイアログに戻る）。

interface ExternalAuthProgressProps {
  title: string;
  message: string;
  detail?: string;
  onCancel?: () => void;
}

export function ExternalAuthProgress({
  title,
  message,
  detail,
  onCancel,
}: ExternalAuthProgressProps): React.JSX.Element {
  // 【補足】onCancel が渡されたときだけキー購読を有効にする（isActive）。Esc と Ctrl+C の両方でキャンセル。
  useKeypress(
    (key) => {
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        onCancel?.();
      }
    },
    { isActive: Boolean(onCancel) },
  );

  return (
    <Box
      borderStyle="single"
      borderColor={theme.border.default}
      flexDirection="column"
      padding={1}
      width="100%"
    >
      <Text bold>{title}</Text>

      <Box marginTop={1} flexDirection="column">
        <Text>{message}</Text>
        {detail ? <Text color={theme.text.secondary}>{detail}</Text> : null}
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text color={theme.text.secondary}>
          {t('Please wait while authentication completes...')}
        </Text>
        {onCancel ? (
          <Text color={theme.text.secondary}>{t('Esc to cancel')}</Text>
        ) : null}
      </Box>
    </Box>
  );
}
