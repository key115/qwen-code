/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI の自動更新（バックグラウンドで新バージョンをインストールする処理）の状態を
// ステータス行に 1 行で表示する。StatusDisplay.tsx が UIState の updateInfo.status が設定されているときに描画する。
// status の値ごとの表示: 'updating' → スピナー付き「旧版→新版に更新中」、'success' → 再起動を促す完了表示、
// 'failed' → 失敗表示。updateInfo.message があれば既定の文言より優先して表示する。
import { Box, Text } from 'ink';
import { CliSpinner } from './CliSpinner.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { theme } from '../semantic-colors.js';

/**
 * Renders the auto-update progress indicator (updating / success / failed) in
 * the single-line status display shared with the context-summary marquee.
 */
// 自動更新の進行中、成功、失敗を示す表示。
// コンテキストの要約を流す表示と同じ1行のステータス領域を使う。
export const UpdateStatusBar = () => {
  const { updateInfo } = useUIState();
  const status = updateInfo?.status;

  if (!status) return null;

  return (
    <Box
      height={1}
      paddingX={1}
      overflow="hidden"
    >
      {status === 'updating' && (
        <Text color={theme.text.secondary} wrap="truncate-end">
          <CliSpinner /> Updating from {updateInfo?.update?.current} to{' '}
          {updateInfo?.update?.latest}
        </Text>
      )}
      {status === 'success' && (
        <Text color={theme.status.success} wrap="truncate-end">
          ✓{' '}
          {updateInfo?.message ||
            `${updateInfo?.update?.latest} updated successfully, restart to take effect`}
        </Text>
      )}
      {status === 'failed' && (
        <Text color={theme.status.error} wrap="truncate-end">
          ✗ {updateInfo?.message || `${updateInfo?.update?.latest} update failed`}
        </Text>
      )}
    </Box>
  );
};
