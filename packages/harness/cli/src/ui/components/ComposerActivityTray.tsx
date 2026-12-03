/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box } from 'ink';
import type { Config } from '@qwen-code/core';
import { QueuedMessageDisplay } from './QueuedMessageDisplay.js';
import { StashedPromptNotice } from './StashedPromptNotice.js';
import { TodoTray } from './messages/Todo.js';

// 【補足】このファイルの役割: 入力欄（Composer.tsx）の上部にまとめて表示する「作業中トレイ」。
// 上から順に、送信待ちキューのメッセージ（QueuedMessageDisplay）、退避中プロンプトの通知
// （StashedPromptNotice）、TODO リスト（TodoTray）を並べる。
// showUiDetails が false（詳細非表示モード）の場合はどれも表示しない。

interface ComposerActivityTrayProps {
  config: Config;
  messageQueue: string[];
  sendNowHint?: string;
  showUiDetails: boolean;
  hasStash: boolean;
}

/**
 * Composer-owned work horizon. Sections retain their own interaction and
 * lifecycle semantics while sharing one stable location above StatusRow.
 */
// 入力欄の上に進行中の作業をまとめて表示する。
// 各欄はそれぞれの操作と表示期間を保ちつつ、StatusRow の上の決まった位置を共有する。
export const ComposerActivityTray: React.FC<ComposerActivityTrayProps> = ({
  config,
  messageQueue,
  sendNowHint,
  showUiDetails,
  hasStash,
}) => (
  <Box width="100%" flexDirection="column" flexGrow={0} flexShrink={0}>
    {showUiDetails && (
      <QueuedMessageDisplay
        messageQueue={messageQueue}
        sendNowHint={sendNowHint}
      />
    )}
    {showUiDetails && <StashedPromptNotice hasStash={hasStash} />}
    {showUiDetails && <TodoTray config={config} />}
  </Box>
);
