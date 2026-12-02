/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { useUIState } from '../contexts/UIStateContext.js';
import { theme } from '../semantic-colors.js';

// 【補足】このファイルの役割: ダイアログ表示中に Ctrl+C / Ctrl+D を 1 回押したとき、
// 「もう一度押すと終了します」という警告を出す。誤操作で即終了しないための 2 段階終了の案内。
// ctrlCPressedOnce / ctrlDPressedOnce は AppContainer.tsx が管理し、CTRL_EXIT_PROMPT_DURATION_MS（1 秒）後に
// タイマーで false に戻る。ダイアログ非表示時の同様の案内は components/Footer.tsx が表示する。
// 主な呼び出し元: layouts/DefaultAppLayout.tsx、layouts/ScreenReaderAppLayout.tsx。
// 【補足】`<>...</>` は React の Fragment（余分な Box を作らずに複数要素をまとめる記法）。

export const ExitWarning: React.FC = () => {
  const uiState = useUIState();
  return (
    <>
      {uiState.dialogsVisible && uiState.ctrlCPressedOnce && (
        <Box marginTop={1}>
          <Text color={theme.status.warning}>Press Ctrl+C again to exit.</Text>
        </Box>
      )}

      {uiState.dialogsVisible && uiState.ctrlDPressedOnce && (
        <Box marginTop={1}>
          <Text color={theme.status.warning}>Press Ctrl+D again to exit.</Text>
        </Box>
      )}
    </>
  );
};
