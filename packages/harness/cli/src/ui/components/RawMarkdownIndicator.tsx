/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Markdown 整形表示をオフにした「生 Markdown 表示モード」のときに
// ステータス行へ出す小さな表示（インジケーター）。
// - 呼び出し元: StatusRow.tsx（uiState.renderMarkdown が false のときだけ描画される）。
// - 文言は i18n（多言語対応）サービスから取得し、切り替え用のショートカットキー表記も一緒に表示する。
import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { formatCommand } from '../key/keybindingUtils.js';
import { Command } from '../key/keyBindings.js';
import { useI18nService } from '../i18n/index.js';

export const RawMarkdownIndicator: React.FC = () => {
  const i18n = useI18nService();
  // 【補足】キーバインド設定から TOGGLE_MARKDOWN コマンドのキー表記（例: "Alt+M"）を作る。
  // キー割り当てを変更しても表示が追従するよう、ここで固定文字列にしない。
  const modKey = formatCommand(Command.TOGGLE_MARKDOWN);
  return (
    <Box>
      <Text>
        {i18n.get('status.rawMarkdownMode')}
        <Text color={theme.text.secondary}>
          {i18n.get('status.rawMarkdownToggle', { shortcut: modKey })}
        </Text>
      </Text>
    </Box>
  );
};
