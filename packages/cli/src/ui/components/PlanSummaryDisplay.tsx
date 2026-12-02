/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { MarkdownDisplay } from '../utils/MarkdownDisplay.js';
import { Colors } from '../colors.js';
import type { PlanResultDisplay } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: プランモード終了ツール（exit plan mode）の結果
// （PlanResultDisplay: メッセージ・プラン本文・却下フラグ）を表示するコンポーネント。
// 呼び出し元: packages/cli/src/ui/components/messages/ToolMessage.tsx（ツール結果の表示種別が
// プランだった場合に使われる）。プラン本文は Markdown として MarkdownDisplay で描画する。

// 【補足】props の型。availableHeight は省略可能（`?`）で、未指定なら高さ制限なしで描画される。
interface PlanSummaryDisplayProps {
  data: PlanResultDisplay;
  availableHeight?: number;
  childWidth: number;
}

export const PlanSummaryDisplay: React.FC<PlanSummaryDisplayProps> = ({
  data,
  availableHeight,
  childWidth,
}) => {
  const { message, plan, rejected } = data;
  // 【補足】ユーザーがプランを却下した場合は黄色、承認された場合は緑色でメッセージを表示する。
  const messageColor = rejected ? Colors.AccentYellow : Colors.AccentGreen;

  return (
    <Box flexDirection="column">
      <Box marginBottom={1}>
        <Text color={messageColor} wrap="wrap">
          {message}
        </Text>
      </Box>
      <MarkdownDisplay
        text={plan}
        isPending={false}
        availableTerminalHeight={availableHeight}
        contentWidth={childWidth}
      />
    </Box>
  );
};
