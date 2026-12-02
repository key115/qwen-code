/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Compact header for agent tabs, visually distinct from the
 * main view's boxed logo header. Shows model, working directory, and git
 * branch in a bordered info panel.
 *
 * 日本語
 * エージェントタブ用のコンパクトなヘッダー。メイン画面の枠付きロゴヘッダーとは見た目を
 * 区別している。モデル・作業ディレクトリ・git ブランチを枠線付きの情報パネルに表示する。
 */

// 【補足】このファイルの役割:
// - 呼び出し元: ./AgentChatContent.tsx（会話履歴の先頭項目として、VP 経路・<Static> 経路の両方で描画）。
// - パスは tildeifyPath() でホームディレクトリを `~` に置き換え、shortenPath() で端末幅に
//   収まるよう短縮する（最低 20 文字は確保）。
// - modelName が modelId と異なる場合だけ `modelId (modelName)` の形で併記する。
// - gitBranch が空（git 管理外など）なら Branch 行を出さない。

import type React from 'react';
import { Box, Text } from 'ink';
import {
  shortenPath,
  tildeifyPath,
} from '@qwen-code/qwen-code-core/utils/paths.js';
import { theme } from '../../semantic-colors.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';

interface AgentHeaderProps {
  modelId: string;
  modelName?: string;
  workingDirectory: string;
  gitBranch?: string;
}

export const AgentHeader: React.FC<AgentHeaderProps> = ({
  modelId,
  modelName,
  workingDirectory,
  gitBranch,
}) => {
  const { columns: terminalWidth } = useTerminalSize();
  const maxPathLen = Math.max(20, terminalWidth - 12);
  const displayPath = shortenPath(tildeifyPath(workingDirectory), maxPathLen);

  const modelText =
    modelName && modelName !== modelId ? `${modelId} (${modelName})` : modelId;

  return (
    <Box
      flexDirection="column"
      marginX={2}
      marginTop={1}
      borderStyle="round"
      borderColor={theme.border.default}
      paddingX={1}
    >
      <Text>
        <Text color={theme.text.secondary}>{'Model:  '}</Text>
        <Text color={theme.text.primary}>{modelText}</Text>
      </Text>
      <Text>
        <Text color={theme.text.secondary}>{'Path:   '}</Text>
        <Text color={theme.text.primary}>{displayPath}</Text>
      </Text>
      {gitBranch && (
        <Text>
          <Text color={theme.text.secondary}>{'Branch: '}</Text>
          <Text color={theme.text.primary}>{gitBranch}</Text>
        </Text>
      )}
    </Box>
  );
};
