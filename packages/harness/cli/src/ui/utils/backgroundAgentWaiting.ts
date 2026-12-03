/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: メインの応答が終わったのにバックグラウンドのサブエージェントがまだ動いている間、
// 「Waiting for N background agents to finish」という情報行を会話の末尾に表示するための履歴項目を作る。
// 主な呼び出し元: ui/AppContainer.tsx。戻り値が null なら何も表示しない。
import {
  isActiveStatus,
  isAgentTask,
  type UnifiedTask,
} from '@qwen-code/core';
import { theme } from '../semantic-colors.js';
import {
  MessageType,
  StreamingState,
  type HistoryItemWithoutId,
} from '../types.js';

/**
 * Builds the live main-conversation marker shown after the current response
 * while background subagents are still running.
 */
// バックグラウンドのサブエージェントがまだ動いているとき、メインの会話で現在の応答の後に表示する実行中の印を作る。
export function buildBackgroundAgentWaitingItem({
  tasks,
  streamingState,
}: {
  tasks: readonly UnifiedTask[];
  streamingState: StreamingState;
}): HistoryItemWithoutId | null {
  // 【補足】モデルが応答中（Idle 以外）のときは通常のスピナー等が出るので、この表示は出さない。
  if (streamingState !== StreamingState.Idle) return null;

  // 【補足】数える対象は「エージェントのタスク」かつ「ローカルで動くエージェント（local_agent）」かつ
  // 「バックグラウンド実行」かつ「まだ実行中の状態」のもの。
  const count = tasks.filter(
    (task) =>
      isAgentTask(task) &&
      task.type === 'local_agent' &&
      task.isBackgrounded &&
      isActiveStatus(task.status),
  ).length;
  if (count === 0) return null;

  // 【補足】activity: true は、この項目が表示中の間アニメーションする実行中マーカーを付ける指定（types.ts の activity）。
  return {
    type: MessageType.INFO,
    text: `Waiting for ${count} background agent${count === 1 ? '' : 's'} to finish`,
    activity: true,
    color: theme.text.secondary,
  };
}
