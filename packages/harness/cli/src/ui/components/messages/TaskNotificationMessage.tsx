/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { extractXmlTagContent } from '@qwen-code/core';
import { figures } from '../../utils/figures.js';
import type { HistoryItemCustomContent } from '../../types.js';

// 【補足】このファイルの役割: バックグラウンドタスク（バックグラウンドのサブエージェントやシェルなど）が完了・失敗したときに
// エージェントへ届く「タスク通知」を、会話履歴に 1 行で表示する。
// 通知本文は XML 風のテキスト（例: <status>completed</status><summary>…</summary><duration_ms>1234</duration_ms>）で、
// extractXmlTagContent() で各タグの中身を取り出す。
// 呼び出し元: hooks/useLocalTuiSessionOrchestrator.ts と AppContainer.tsx（キューに入ったコマンドの commandMode が 'task-notification' のとき）。

const BULLET = figures.bullet;

// 【補足】タスクの終了状態に応じた先頭の点（•）の色。completed=緑、failed=赤、killed/stopped=黄、その他=既定色。
function statusToColor(
  status: string | null,
): 'green' | 'red' | 'yellow' | undefined {
  switch (status) {
    case 'completed':
      return 'green';
    case 'failed':
      return 'red';
    case 'killed':
    case 'stopped':
      return 'yellow';
    default:
      return undefined;
  }
}

// 【補足】経過時間を「42s」「3m」「3m 5s」のような短い表記にする。`60_000` の `_` は数値の桁区切り（Java と同じ）。
function formatDurationMs(ms: number): string {
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return s === 0 ? `${m}m` : `${m}m ${s}s`;
}

export interface TaskNotificationMessageProps {
  value: string;
}

export const TaskNotificationMessage: React.FC<
  TaskNotificationMessageProps
> = ({ value }) => {
  const summary = extractXmlTagContent(value, 'summary');
  if (!summary) return null;

  const status = extractXmlTagContent(value, 'status');
  const durationStr = extractXmlTagContent(value, 'duration_ms');
  // 【補足】duration_ms が無い・数値でない場合は NaN となり、下の Number.isFinite() で表示を省く。
  const durationMs = durationStr ? Number(durationStr) : NaN;
  const color = statusToColor(status);

  return (
    <Box marginTop={1}>
      <Text>
        <Text color={color}>{BULLET}</Text>
        {' '}
        {summary}
        {Number.isFinite(durationMs) && durationMs > 0 && (
          <Text dimColor>{' '}· {formatDurationMs(durationMs)}</Text>
        )}
      </Text>
    </Box>
  );
};

/**
 * Build a custom_content HistoryItem for a task-notification message.
 * Returns null when no `<summary>` is present (nothing to render).
 */
// タスク通知を表示する custom_content の履歴項目を作る。
// summary 要素がなく表示するものがない場合は null を返す。
export function buildTaskNotificationHistoryItem(
  value: string,
): HistoryItemCustomContent | null {
  const summary = extractXmlTagContent(value, 'summary');
  if (!summary) return null;
  return {
    type: 'custom_content',
    content: <TaskNotificationMessage value={value} />,
  };
}
