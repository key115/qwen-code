/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef } from 'react';
import { Box, Text } from 'ink';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: モデル応答中にユーザーが入力して待ち行列（キュー）に積まれた
// メッセージを、入力欄の近くにプレビュー表示するコンポーネント。
// 呼び出し元: packages/cli/src/ui/components/Composer.tsx（メイン画面）と
// packages/cli/src/ui/components/agent-view/AgentComposer.tsx（エージェント画面。showHint=false）。

// 【補足】プレビューする最大件数と、操作ヒントを表示する回数の上限。
const MAX_DISPLAYED_QUEUED_MESSAGES = 3;
const NUM_TIMES_QUEUE_HINT_SHOWN = 3;

export interface QueuedMessageDisplayProps {
  messageQueue: readonly string[];
  showHint?: boolean;
}

export const QueuedMessageDisplay = ({
  messageQueue,
  showHint: hintEnabled = true,
}: QueuedMessageDisplayProps) => {
  // Track how many times the edit hint has been shown (per session).
  // Once the user has seen it enough times, hide it.
  //
  // 日本語
  // 編集ヒントを表示した回数を（セッション単位で）数える。
  // ユーザーが十分な回数見たら非表示にする。
  // 【補足】useRef は再レンダリングを起こさずに値を保持する（Java のインスタンスフィールドに近い）。
  // wasEmptyRef は「直前の描画でキューが空だったか」を覚えておくためのもの。
  const hintSeenCountRef = useRef(0);
  const wasEmptyRef = useRef(true);

  if (messageQueue.length === 0) {
    wasEmptyRef.current = true;
    return null;
  }

  // Increment counter only on queue transition from empty → non-empty
  // (not on every re-render while queue stays non-empty).
  //
  // 日本語
  // キューが「空 → 空でない」に遷移したときだけカウンターを増やす
  // （キューが空でない間の再レンダリングごとには増やさない）。
  if (wasEmptyRef.current) {
    hintSeenCountRef.current++;
    wasEmptyRef.current = false;
  }

  const shouldShowHint = hintSeenCountRef.current <= NUM_TIMES_QUEUE_HINT_SHOWN;

  // 【補足】各メッセージは連続する空白・改行を 1 つの空白に置き換え、1 行に切り詰めて（truncate）表示する。
  // 上限を超えた分は「... (+N more)」とまとめて表示する。
  return (
    <Box flexDirection="column" marginTop={1}>
      {messageQueue
        .slice(0, MAX_DISPLAYED_QUEUED_MESSAGES)
        .map((message, index) => {
          const preview = message.replace(/\s+/g, ' ');

          return (
            <Box key={index} paddingLeft={2} width="100%">
              <Text dimColor wrap="truncate">
                {preview}
              </Text>
            </Box>
          );
        })}
      {messageQueue.length > MAX_DISPLAYED_QUEUED_MESSAGES && (
        <Box paddingLeft={2}>
          <Text dimColor>
            ... (+
            {messageQueue.length - MAX_DISPLAYED_QUEUED_MESSAGES} more)
          </Text>
        </Box>
      )}
      {hintEnabled && shouldShowHint && (
        <Box paddingLeft={2}>
          <Text dimColor italic>
            {t('Ctrl+Q to queue · ↑ to edit queued messages')}
          </Text>
        </Box>
      )}
    </Box>
  );
};
