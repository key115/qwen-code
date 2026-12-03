/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーが入力欄で「!」から始めて直接実行したシェルコマンド（シェルモード）を、
// 会話履歴に「$ コマンド」の形で表示する。
// 呼び出し元: ui/components/HistoryItemDisplay.tsx（履歴項目の種類が user_shell のとき）。
// AI ツールが実行したシェルの表示は ShellToolMessage.tsx で、こちらとは別物。
import type React from 'react';
import { Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { PrefixedMessage } from './PrefixedMessage.js';
import { INDENT } from '../../constants/messageLayout.js';
import { useConfig } from '../../contexts/ConfigContext.js';

interface UserShellMessageProps {
  text: string;
  width: number;
}

export const UserShellMessage: React.FC<UserShellMessageProps> = ({
  text,
  width,
}) => {
  const config = useConfig();
  // 【補足】設定で背景色付き表示が有効なら、メッセージ行に背景色を付けてユーザー入力だと見分けやすくする。
  const useBackgroundColor = config.getUseBackgroundColor();

  // Remove leading '!' if present, as App.tsx adds it for the processor.
  // 処理用に App.tsx が付けた先頭の ! があれば取り除く。
  const commandToDisplay = text.startsWith('!') ? text.substring(1) : text;

  return (
    <PrefixedMessage
      prefix={<Text color={theme.ui.symbol}>$ </Text>}
      prefixWidth={INDENT.PREFIX_WIDTH_STANDARD}
      background={{ baseColor: theme.background.message }}
      useBackgroundColor={useBackgroundColor}
      width={width}
    >
      <Text color={theme.text.primary}>{commandToDisplay}</Text>
    </PrefixedMessage>
  );
};
