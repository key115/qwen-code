/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import {
  Storage,
  isDebugLogFileEnabled,
  isDebugLoggingDegraded,
} from '@qwen-code/qwen-code-core';
import { useConfig } from '../contexts/ConfigContext.js';
import { theme } from '../semantic-colors.js';

// 【補足】このファイルの役割: --debug 等でデバッグモードが有効なとき、履歴の先頭付近に
// 「Debug mode enabled」とデバッグログの出力先を表示する。
// - ログファイル出力が QWEN_DEBUG_LOG_FILE で無効化されていればその旨を表示
// - ログ書き込みに失敗して劣化（degraded）状態ならその警告も表示
// 主な呼び出し元: components/MainContent.tsx。

/**
 * Displays debug mode status and log file path when debug mode is enabled.
 * （デバッグモード有効時に、その状態とログファイルのパスを表示する。）
 */
export const DebugModeNotification = () => {
  const config = useConfig();

  if (!config.getDebugMode()) {
    return null;
  }

  // 【補足】ログのパスはセッション ID ごとに分かれる（Storage.getDebugLogPath）。
  const isFileLoggingEnabled = isDebugLogFileEnabled();
  const isDegraded = isDebugLoggingDegraded();

  return (
    <Box paddingX={1} marginTop={1} flexDirection="column">
      <Text color={theme.status.warning}>Debug mode enabled</Text>
      {isFileLoggingEnabled ? (
        <Text dimColor>
          Logging to: {Storage.getDebugLogPath(config.getSessionId())}
        </Text>
      ) : (
        <Text dimColor>Debug log file disabled by QWEN_DEBUG_LOG_FILE</Text>
      )}
      {isDegraded && (
        <Text dimColor>
          Warning: Debug logging is degraded (write failures occurred)
        </Text>
      )}
    </Box>
  );
};
