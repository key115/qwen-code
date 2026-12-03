/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CommandContext,
  CommandKind,
  type SlashCommand,
  type SlashCommandActionReturn,
} from './types.js';
import { MessageType } from '../types.js';
import { UsageStatusPanel } from '../components/UsageStatusPanel.js';
import { CLI_VERSION } from '../../generated/git-commit.js';

// 【補足】このファイルの役割: `/status` コマンドの定義と、`/status`・`/usage` 共通の
// パネル表示関数 openUsageStatusPanel() の提供（usageCommand.tsx からも呼ばれる）。
// パネル（UsageStatusPanel）には現在のモデル名・セッション ID・開始時刻・統計情報・CLI バージョンを渡す。

/** Open the session-only usage/status panel on the given tab. */
// 現在のセッションの使用量・状態パネルを指定したタブで開く。
export function openUsageStatusPanel(
  context: CommandContext,
  initialTab: 'usage' | 'status',
): SlashCommandActionReturn | void {
  const currentModel = context.services.agentContext?.config.getActiveModel();
  const currentSessionId = context.services.agentContext?.config.getSessionId();

  // 【補足】agentContext がまだ初期化されていない等でセッション ID が取れない場合は、
  // パネルを開かずエラーメッセージを履歴に追加して終了する。
  // 正常時は custom_dialog（任意の React 要素をダイアログとして表示）を返し、
  // パネルを閉じる時は context.ui.removeComponent() で取り除く。
  if (!currentSessionId) {
    context.ui.addItem({
      type: MessageType.ERROR,
      text: 'Session context not available.',
    });
    return;
  }

  return {
    type: 'custom_dialog',
    component: (
      <UsageStatusPanel
        initialTab={initialTab}
        currentModel={currentModel}
        sessionStartTime={context.session.stats.sessionStartTime ?? undefined}
        sessionId={currentSessionId}
        sessionStats={context.session.stats.stats}
        cliVersion={CLI_VERSION}
        onClose={() => context.ui.removeComponent()}
      />
    ),
  };
}

export const statusCommand: SlashCommand = {
  name: 'status',
  description: 'Show session status',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  isSafeConcurrent: true,
  action: (context: CommandContext) => openUsageStatusPanel(context, 'status'),
};
