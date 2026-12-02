/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Lightweight footer for agent tabs showing approval mode
 * and context usage. Mirrors the main Footer layout but without
 * main-agent-specific concerns (vim mode, shell mode, exit prompts, etc.).
 *
 * 日本語
 * エージェントタブ用の軽量フッター。承認モードとコンテキスト使用量を表示する。
 * メインの Footer と同じレイアウトだが、メインエージェント固有の要素（vim モード、
 * シェルモード、終了確認など）は含まない。
 */

// 【補足】このファイルの役割:
// - 呼び出し元: ./AgentComposer.tsx の末尾（入力欄の下）。
// - 左側に承認モード表示（../AutoAcceptIndicator.tsx）、右側にコンテキスト使用率
//   （../ContextUsageDisplay.tsx）を並べる。
// - どちらも表示する条件を満たさなければ null を返し、行自体を描画しない。

import type React from 'react';
import { Box, Text } from 'ink';
import type { ApprovalMode } from '@qwen-code/qwen-code-core';
import { AutoAcceptIndicator } from '../AutoAcceptIndicator.js';
import { ContextUsageDisplay } from '../ContextUsageDisplay.js';
import { theme } from '../../semantic-colors.js';

interface AgentFooterProps {
  approvalMode: ApprovalMode | undefined;
  promptTokenCount: number;
  contextWindowSize: number | undefined;
  terminalWidth: number;
}

export const AgentFooter: React.FC<AgentFooterProps> = ({
  approvalMode,
  promptTokenCount,
  contextWindowSize,
  terminalWidth,
}) => {
  const showApproval = approvalMode !== undefined;
  const showContext = promptTokenCount > 0 && contextWindowSize !== undefined;
  // 【補足】まだ 1 度もプロンプトを送っていない（トークン数 0）か、ウィンドウサイズ不明なら
  // 使用率は出さない。下の `contextWindowSize!` は非 null アサーション演算子で、showContext の
  // 判定で undefined でないことが保証済みのためコンパイラーに「null ではない」と伝えている。

  if (!showApproval && !showContext) {
    return null;
  }

  return (
    <Box
      justifyContent="space-between"
      width="100%"
      flexDirection="row"
      alignItems="center"
    >
      <Box marginLeft={2}>
        {showApproval ? (
          <AutoAcceptIndicator approvalMode={approvalMode} />
        ) : null}
      </Box>
      <Box marginRight={2}>
        {showContext && (
          <Text color={theme.text.accent}>
            <ContextUsageDisplay
              promptTokenCount={promptTokenCount}
              terminalWidth={terminalWidth}
              contextWindowSize={contextWindowSize!}
            />
          </Text>
        )}
      </Box>
    </Box>
  );
};
