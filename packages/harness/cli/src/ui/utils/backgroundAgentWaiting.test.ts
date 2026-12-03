/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/utils/backgroundAgentWaiting.ts の buildBackgroundAgentWaitingItem() のテスト。
// メインのエージェントが応答を終えたのに、バックグラウンドで動くサブエージェント（Agent ツールで起動したもの）が
// まだ実行中のとき、「Waiting for N background agent(s) to finish」という待機中表示の履歴項目を作る関数。
// ui/AppContainer.tsx から呼ばれ、null を返したときは何も表示しない。
import { describe, expect, it } from 'vitest';
import type { AgentUnifiedTask } from '@qwen-code/core';
import { StreamingState } from '../types.js';
import { buildBackgroundAgentWaitingItem } from './backgroundAgentWaiting.js';

// 【補足】実行中・バックグラウンド化済みのローカルエージェントのタスク情報を作るテスト用ファクトリー。
// Partial<T> は「T の全プロパティを省略可能にした型」で、overrides で必要な項目だけ上書きできる。
function makeAgent(
  id: string,
  overrides: Partial<AgentUnifiedTask> = {},
): AgentUnifiedTask {
  return {
    id: `agent-${id}`,
    type: 'local_agent',
    status: 'running',
    description: `Inspect ${id}`,
    startTime: Date.now(),
    notified: false,
    executionId: 1,
    completionBehavior: 'notify',
    agentId: id,
    agentType: 'general-purpose',
    agentName: 'general-purpose',
    prompt: `Inspect ${id}`,
    isBackgrounded: true,
    taskId: id,
    inProgressToolUseIds: [],
    ...overrides,
  };
}

describe('buildBackgroundAgentWaitingItem', () => {
  // 【補足】1 件なら単数形の文言で、activity: true（スピナー等の動作中表示）付きの info 項目になる。
  it('builds a singular live marker for one running background agent', () => {
    expect(
      buildBackgroundAgentWaitingItem({
        tasks: [makeAgent('one')],
        streamingState: StreamingState.Idle,
      }),
    ).toMatchObject({
      type: 'info',
      text: 'Waiting for 1 background agent to finish',
      activity: true,
    });
  });

  it('uses plural wording for multiple running background agents', () => {
    expect(
      buildBackgroundAgentWaitingItem({
        tasks: [makeAgent('one'), makeAgent('two')],
        streamingState: StreamingState.Idle,
      }),
    ).toMatchObject({
      text: 'Waiting for 2 background agents to finish',
    });
  });

  // 【補足】メインエージェントが応答中（Responding）は表示しない。応答中の表示と重なり、待機中ではないため。
  it('does not render while the main agent is responding', () => {
    expect(
      buildBackgroundAgentWaitingItem({
        tasks: [makeAgent('one')],
        streamingState: StreamingState.Responding,
      }),
    ).toBeNull();
  });

  // 【補足】完了済みのエージェントや、前面（フォアグラウンド）で実行中のエージェントは待機対象に数えない。
  it('ignores completed and foreground agents', () => {
    expect(
      buildBackgroundAgentWaitingItem({
        tasks: [
          makeAgent('completed', { status: 'completed' }),
          makeAgent('foreground', { isBackgrounded: false }),
        ],
        streamingState: StreamingState.Idle,
      }),
    ).toBeNull();
  });

  // 【補足】チームメイト（in_process_teammate、常駐して指示を待つ長寿命のエージェント）は終わるのを待つ対象ではないので除外する。
  it('ignores long-lived teammates', () => {
    expect(
      buildBackgroundAgentWaitingItem({
        tasks: [
          makeAgent('researcher', {
            type: 'in_process_teammate',
            agentName: 'researcher',
            isIdle: true,
          }),
        ],
        streamingState: StreamingState.Idle,
      }),
    ).toBeNull();
  });
});
