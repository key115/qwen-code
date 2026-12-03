/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Text, Box } from 'ink';
import { theme } from '../../semantic-colors.js';
import { getDisplayString } from '@qwen-code/core';
import { useConfig, useModel } from '../../contexts/ConfigContext.js';
import { INDENT } from '../../constants/messageLayout.js';

// 【補足】このファイルの役割: 「Responding with <モデル名>」と、どのモデルが応答しているかを履歴に表示する小さな通知。
// 呼び出し元: HistoryItemDisplay.tsx（履歴項目の type が 'model' のとき）。
// useModel() で設定上のモデル一覧から該当モデルを引き、getDisplayString() で表示名（なければ model ID そのもの）を作る。

interface ModelMessageProps {
  model: string;
}

export const ModelMessage: React.FC<ModelMessageProps> = ({ model }) => {
  const config = useConfig();
  const listed = useModel(config, model);
  return (
    <Box marginLeft={INDENT.FEED_LEFT_OFFSET}>
      <Text color={theme.ui.comment} italic>
        Responding with {getDisplayString(listed, model)}
      </Text>
    </Box>
  );
};
