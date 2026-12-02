/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ターン終了後に「記憶（managed auto-memory）ファイルを N 件保存/更新した」ことを
// 薄い文字色で通知する 1 行表示コンポーネント。
// 履歴アイテム type === 'memory_saved' は packages/cli/src/ui/hooks/use-llm-stream.ts で、
// バックグラウンドの記憶抽出タスク完了時に verb: 'Updated' として追加される。
// 呼び出し元: packages/cli/src/ui/components/HistoryItemDisplay.tsx。
import type React from 'react';
import { Box, Text } from 'ink';
import type { HistoryItemMemorySaved } from '../../types.js';
import { ICON } from '../../constants.js';

interface MemorySavedMessageProps {
  item: HistoryItemMemorySaved;
}

/**
 * Displays a post-turn notification that managed-auto-memory files were written.
 * Shown when:
 *  - The model directly wrote to memory files in-turn (via write_file / edit_file).
 *  - The background dream / extraction pipeline completed and touched memory files.
 *
 * 日本語
 * 自動管理される記憶（managed-auto-memory）ファイルが書き込まれたことを、ターン後に通知する。
 * 表示されるのは次の場合:
 *  - モデルがターン中に write_file / edit_file で記憶ファイルへ直接書き込んだとき。
 *  - バックグラウンドの dream（記憶整理）/ 抽出パイプラインが完了し、記憶ファイルを変更したとき。
 */
export const MemorySavedMessage: React.FC<MemorySavedMessageProps> = ({
  item,
}) => {
  // 【補足】`??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を使う。verb 未指定なら 'Saved'。
  // 件数が 1 なら単数形 memory、それ以外は複数形 memories。
  const verb = item.verb ?? 'Saved';
  const n = item.writtenCount;
  const label = n === 1 ? 'memory' : 'memories';

  return (
    <Box flexDirection="row">
      <Box width={2} flexShrink={0}>
        <Text dimColor>{ICON.CIRCLE_FILLED}</Text>
      </Box>
      <Text dimColor>
        {verb} {n} {label}
      </Text>
    </Box>
  );
};
