/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import { useOverflowState } from '../contexts/OverflowContext.js';
import { useStreamingContext } from '../contexts/StreamingContext.js';
import { StreamingState } from '../types.js';
import { theme } from '../semantic-colors.js';

// 【補足】このファイルの役割: 出力が高さ制限で切り詰められている（オーバーフローしている）
// 履歴アイテムがあるとき、「ctrl-s で全文表示」のヒントを 1 行表示するコンポーネント。
// packages/cli/src/ui/components/MainContent.tsx から uiState.constrainHeight を渡されて描画される。
// どのアイテムがはみ出しているかは OverflowContext（../contexts/OverflowContext.tsx）が
// overflowingIds（ID の Set）として集約している。

// 【補足】constrainHeight: 端末の高さに合わせて出力を切り詰めるモードかどうか。
// ctrl-s で false に切り替わると全文が表示されるため、ヒントは不要になる。
interface ShowMoreLinesProps {
  constrainHeight: boolean;
}

export const ShowMoreLines = ({ constrainHeight }: ShowMoreLinesProps) => {
  const overflowState = useOverflowState();
  const streamingState = useStreamingContext();

  // 【補足】ヒントを出さない条件:
  // 1. OverflowContext の Provider 外で使われている（undefined）
  // 2. はみ出しているアイテムが 1 つもない
  // 3. 高さ制限が無効（既に全文表示中）
  // 4. モデルが応答をストリーミング中（Idle か確認待ち以外）— 出力が流れている最中は
  //    はみ出し判定が安定しないため表示しない【推測】
  if (
    overflowState === undefined ||
    overflowState.overflowingIds.size === 0 ||
    !constrainHeight ||
    !(
      streamingState === StreamingState.Idle ||
      streamingState === StreamingState.WaitingForConfirmation
    )
  ) {
    return null;
  }

  return (
    <Box>
      <Text color={theme.text.secondary} wrap="truncate">
        Press ctrl-s to show more lines
      </Text>
    </Box>
  );
};
