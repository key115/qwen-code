/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import type { HistoryItemCustomContent } from '../../types.js';

// 【補足】このファイルの役割: Stop フック（エージェントが応答を終えて停止するときに実行されるユーザー設定のフック）の
// 結果を、1 ターン分まとめて表示する。個々の Stop フック結果は HookAttachmentMessage.tsx では表示せず、
// hooks/useLocalTuiSessionOrchestrator.ts がターン中に集計（hookErrors / preventedContinuation / stopReason）し、
// ターン終了時に buildStopHookSummaryHistoryItem() で 1 つの履歴項目にする。
// preventedContinuation = フックがエージェントの続行を止めたかどうか。止めた場合はその理由を先頭に表示する。

export interface StopHookSummaryProps {
  hookErrors: string[];
  preventedContinuation: boolean;
  stopReason?: string;
}

export const StopHookSummaryMessage: React.FC<StopHookSummaryProps> = ({
  hookErrors,
  preventedContinuation,
  stopReason,
}) => (
  <Box flexDirection="column">
    {preventedContinuation && stopReason && (
      <Text dimColor>{'⎿  '}{stopReason}</Text>
    )}
    {hookErrors.map((err, i) => (
      <Text key={i} dimColor>
        {'⎿  '}Stop hook error: {err}
      </Text>
    ))}
  </Box>
);

/**
 * Build a custom_content HistoryItem for the Stop hook summary.
 * Returns null when there is nothing to show (no errors, no stopped continuation).
 */
// Stop フックの結果をまとめた custom_content の履歴項目を作る。
// エラーも継続の停止もなく、表示すべき内容がなければ null を返す。
export function buildStopHookSummaryHistoryItem(
  props: StopHookSummaryProps,
): HistoryItemCustomContent | null {
  if (props.hookErrors.length === 0 && !props.preventedContinuation) return null;
  return {
    type: 'custom_content',
    content: <StopHookSummaryMessage {...props} />,
  };
}
