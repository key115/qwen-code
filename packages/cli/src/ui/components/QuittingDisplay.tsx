/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box } from 'ink';
import { useUIState } from '../contexts/UIStateContext.js';
import { HistoryItemDisplay } from './HistoryItemDisplay.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';

// 【補足】このファイルの役割: CLI 終了（/quit など）時に、通常の画面の代わりに
// 終了メッセージ（quittingMessages: セッション統計などの履歴項目）だけを表示するコンポーネント。
// 呼び出し元: packages/cli/src/ui/App.tsx（quittingMessages がある場合にこれだけを返す）。
// 各項目の描画は HistoryItemDisplay に委譲する。
export const QuittingDisplay = () => {
  const uiState = useUIState();
  // 【補足】分割代入で別名を付けている（rows → terminalHeight, columns → terminalWidth）。
  const { rows: terminalHeight, columns: terminalWidth } = useTerminalSize();

  const availableTerminalHeight = terminalHeight;
  const { mainAreaWidth } = uiState;

  // 【補足】終了メッセージが無ければ何も描画しない（React では null を返すと非表示）。
  if (!uiState.quittingMessages) {
    return null;
  }

  return (
    <Box flexDirection="column" marginBottom={1}>
      {uiState.quittingMessages.map((item) => (
        <HistoryItemDisplay
          key={item.id}
          availableTerminalHeight={
            uiState.constrainHeight ? availableTerminalHeight : undefined
          }
          terminalWidth={terminalWidth}
          mainAreaWidth={mainAreaWidth}
          item={item}
          isPending={false}
        />
      ))}
    </Box>
  );
};
