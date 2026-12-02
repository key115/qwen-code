/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Text } from 'ink';
import { theme } from '../semantic-colors.js';
import {
  contextUsageLabel,
  formatPercentageUsed,
} from '../utils/formatters.js';

// 【補足】このファイルの役割: フッターに「12.3% context used」のように、現在のプロンプトのトークン数が
// モデルのコンテキストウィンドウ（一度に扱える最大トークン数）の何 % を占めるかを表示する。
// 100% を超えたら '>100' をエラー色で表示し、圧縮（/compress）などが必要なことを知らせる。
// 主な呼び出し元: components/Footer.tsx、components/agent-view/AgentFooter.tsx。
// まだトークン数が 0（未送信）のときは何も表示しない。

export const ContextUsageDisplay = ({
  promptTokenCount,
  terminalWidth,
  contextWindowSize,
}: {
  promptTokenCount: number;
  terminalWidth: number;
  contextWindowSize: number;
}) => {
  if (promptTokenCount === 0) {
    return null;
  }

  const percentage = promptTokenCount / contextWindowSize;
  const percentageUsed = formatPercentageUsed(percentage);
  const isOverLimit = percentage > 1;

  const label = contextUsageLabel(terminalWidth);

  // Show warning when over limit
  // 上限超過時は警告色で表示する
  if (isOverLimit) {
    return (
      <>
        <Text color={theme.status.error}>
          {percentageUsed}
          {label}
        </Text>
      </>
    );
  }

  return (
    <Text color={theme.text.secondary}>
      {percentageUsed}
      {label}
    </Text>
  );
};
