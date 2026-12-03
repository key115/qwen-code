/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI 終了処理中（/quit など）に表示する「終了画面」コンポーネント。
// - AppContainer.tsx が終了時に quittingMessages（セッションの統計など表示したい履歴項目）を
//   UI 状態に設定すると、layouts/DefaultAppLayout.tsx が通常画面の代わりにこれを描画する。
// - 各項目の描画自体は HistoryItemDisplay.tsx に任せ、ここは並べるだけ。
import { Box } from 'ink';
import { useUIState } from '../contexts/UIStateContext.js';
import { HistoryItemDisplay } from './HistoryItemDisplay.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';

export const QuittingDisplay = () => {
  const uiState = useUIState();
  const { rows: terminalHeight, columns: terminalWidth } = useTerminalSize();

  const availableTerminalHeight = terminalHeight;

  // 【補足】終了メッセージが未設定（null）なら何も表示しない。

  if (!uiState.quittingMessages) {
    return null;
  }

  // 【補足】constrainHeight が有効なときだけ端末の高さを上限として渡し、長い項目を高さ内に収める。
  // 無効なら undefined を渡して高さ制限なしで全文を描画させる。
  // isPending={false} は「確定済みの履歴」として描画する指定（ストリーミング中の表示ではない）。
  return (
    <Box flexDirection="column" marginBottom={1}>
      {uiState.quittingMessages.map((item) => (
        <HistoryItemDisplay
          key={item.id}
          availableTerminalHeight={
            uiState.constrainHeight ? availableTerminalHeight : undefined
          }
          terminalWidth={terminalWidth}
          item={item}
          isPending={false}
        />
      ))}
    </Box>
  );
};
