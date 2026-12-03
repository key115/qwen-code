/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 表示しきれずに切り詰められたメッセージ（高さ制限で溢れた出力）があるとき、
// 「Ctrl+O で全文（トランスクリプト）を表示」というヒントを 1 行出すコンポーネント。Composer.tsx から描画される。
// 溢れているかどうかは OverflowContext（各メッセージが溢れたら自分の ID を登録する共有状態）から判定する。
import { Box, Text } from 'ink';
import { useOverflowState } from '../contexts/OverflowContext.js';
import { useStreamingContext } from '../contexts/StreamingContext.js';
import { StreamingState } from '../types.js';
import { theme } from '../semantic-colors.js';
import { SHORTCUT_HINTS } from '../constants/shortcuts.js';
import { useI18nService } from '../i18n/index.js';

interface ShowMoreLinesProps {
  constrainHeight: boolean;
  isOverflowing?: boolean;
}

export const ShowMoreLines = ({
  constrainHeight,
  isOverflowing: isOverflowingProp,
}: ShowMoreLinesProps) => {
  const i18n = useI18nService();
  const overflowState = useOverflowState();
  const streamingState = useStreamingContext();

  // 【補足】呼び出し側が isOverflowing を明示したらそれを優先し（`??` は左辺が null/undefined のときだけ右辺を使う演算子）、
  // なければ OverflowContext に溢れたメッセージが 1 件以上あるかで判定する。
  const isOverflowing =
    isOverflowingProp ??
    (overflowState !== undefined && overflowState.overflowingIds.size > 0);

  // 【補足】次のいずれかなら何も表示しない:
  // 1. 溢れているメッセージがない
  // 2. 高さ制限をしていない（constrainHeight=false なら全文表示されているのでヒント不要）
  // 3. 待機中・確認待ち・応答中以外の状態（それ以外の状態でヒントを出しても操作できないため）
  if (
    !isOverflowing ||
    !constrainHeight ||
    !(
      streamingState === StreamingState.Idle ||
      streamingState === StreamingState.WaitingForConfirmation ||
      streamingState === StreamingState.Responding
    )
  ) {
    return null;
  }

  return (
    <Box paddingX={1} marginBottom={1}>
      <Text color={theme.text.accent} wrap="truncate">
        {i18n.get('status.transcript.view', {
          shortcut: SHORTCUT_HINTS.CTRL_O_KEY,
        })}
      </Text>
    </Box>
  );
};
