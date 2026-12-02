/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import { useAppContext } from '../contexts/AppContext.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { theme } from '../semantic-colors.js';
import { StreamingState } from '../types.js';

// 【補足】このファイルの役割: 起動時の警告（startupWarnings）と初期化エラー（initError）を
// 枠付きボックスで表示する通知コンポーネント。
// 主な呼び出し元: packages/cli/src/ui/components/MainContent.tsx（履歴の先頭付近に配置）と
// packages/cli/src/ui/layouts/ScreenReaderAppLayout.tsx（スクリーンリーダー向けレイアウト）。
// 表示データは AppContext（起動時に確定する値）と UIStateContext（実行中に変わる UI 状態）から取得する。
export const Notifications = () => {
  const { startupWarnings } = useAppContext();
  const { initError, streamingState } = useUIState();

  const showStartupWarnings = startupWarnings.length > 0;
  // 【補足】モデル応答のストリーミング中（Responding）は初期化エラーを出さない。
  // 応答表示と重なって画面が乱れるのを避ける意図と思われる【推測】。
  const showInitError =
    initError && streamingState !== StreamingState.Responding;

  return (
    <>
      {showStartupWarnings && (
        <Box
          borderStyle="round"
          borderColor={theme.status.warning}
          paddingX={1}
          marginY={1}
          flexDirection="column"
        >
          {startupWarnings.map((warning, index) => (
            <Text key={index} color={theme.status.warning}>
              {warning}
            </Text>
          ))}
        </Box>
      )}
      {showInitError && (
        <Box
          borderStyle="round"
          borderColor={theme.status.error}
          paddingX={1}
          marginBottom={1}
        >
          <Text color={theme.status.error}>
            Initialization Error: {initError}
          </Text>
          <Text color={theme.status.error}>
            {' '}
            Please check API key and configuration.
          </Text>
        </Box>
      )}
    </>
  );
};
