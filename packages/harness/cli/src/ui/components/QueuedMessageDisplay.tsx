/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AI の応答中にユーザーが追加入力したメッセージ（送信待ちキュー）を
// 入力欄の近くに一覧表示する Ink コンポーネント。
// - 呼び出し元: ComposerActivityTray.tsx（キュー本体は hooks/useUserMessageQueue.ts が管理）。
// - 先頭 3 件だけ表示し、残りは「+N more」と件数のみ出す。↑ キーで編集できることも案内する。
// - Ink は React の仕組みで端末（ターミナル）に描画するライブラリ。<Box> は div、<Text> は span に相当する。
import { Box, Text } from 'ink';

// 【補足】一覧に表示するキューの最大件数。多すぎると入力欄周りの高さが伸びて画面が崩れるため絞る。
const MAX_DISPLAYED_QUEUED_MESSAGES = 3;

export interface QueuedMessageDisplayProps {
  messageQueue: string[];
  /**
   * Formatted send-now key (e.g. "Ctrl+Enter"). When set, a hint line under
   * the list tells the user they can interrupt and send the queue right away.
   */
  // Ctrl+Enter のように表示用に整えた即時送信キー。
  // 指定されていれば一覧の下にヒントを置き、現在の処理に割り込んでキューをすぐ送信できることを知らせる。
  sendNowHint?: string;
}

export const QueuedMessageDisplay = ({
  messageQueue,
  sendNowHint,
}: QueuedMessageDisplayProps) => {
  // 【補足】キューが空なら何も描画しない（React では null を返すと要素なしになる）。
  if (messageQueue.length === 0) {
    return null;
  }

  // 【補足】各メッセージは改行・連続空白を 1 つの空白に潰し（/\s+/g）、1 行に収めて
  // 端末幅を超える部分は wrap="truncate" で切り詰める。複数行の長文でも一覧が 1 件 1 行に保たれる。
  // sendNowHint は && による条件付き描画で、未指定（undefined）ならヒント行を出さない。
  return (
    <Box flexDirection="column" marginTop={1}>
      <Box paddingLeft={2}>
        <Text dimColor>Queued (press ↑ to edit):</Text>
      </Box>
      {messageQueue
        .slice(0, MAX_DISPLAYED_QUEUED_MESSAGES)
        .map((message, index) => {
          const preview = message.replace(/\s+/g, ' ');

          return (
            <Box key={index} paddingLeft={4} width="100%">
              <Text dimColor wrap="truncate">
                {preview}
              </Text>
            </Box>
          );
        })}
      {messageQueue.length > MAX_DISPLAYED_QUEUED_MESSAGES && (
        <Box paddingLeft={4}>
          <Text dimColor>
            ... (+
            {messageQueue.length - MAX_DISPLAYED_QUEUED_MESSAGES} more)
          </Text>
        </Box>
      )}
      {sendNowHint && (
        <Box paddingLeft={2}>
          <Text dimColor>{sendNowHint} to send now</Text>
        </Box>
      )}
    </Box>
  );
};
