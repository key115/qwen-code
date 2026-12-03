/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-message-delivery.ts の resumeBackgroundAgentWithMessage() のテスト。
// 停止済みのバックグラウンドエージェントへメッセージを送ったとき、そのエージェントが
// 「元のトランスクリプト・作業ツリー（worktree）・起動時に解決済みのモデル」で再開されることを確認する。
// 実際の LLM 実行は行わず、runLocalAgentInvocation をモックして「どんな引数で呼ばれたか」だけを検証する。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import type { Config } from '../../config/config.js';
import { wrapTextByOrigin } from '../../input/origin-content-wrapping.js';
import { TaskRegistry } from '../../tasks/task-registry.js';
import type { AgentUnifiedTask } from '../../tasks/unified-task.js';
import { resumeBackgroundAgentWithMessage } from './agent-message-delivery.js';
import { runLocalAgentInvocation } from '../local-agent-runner.js';

// 【補足】vi.mock() はモジュール全体を差し替える Vitest の機能（Java の Mockito で static を
// 丸ごとモックするイメージ）。ファイル先頭に巻き上げ（hoist）られ、import より先に評価される。
// ここでは実際のエージェント実行（LLM 呼び出し）を起こさないよう、runLocalAgentInvocation を空のモック関数にする。
vi.mock('../local-agent-runner.js', () => ({
  runLocalAgentInvocation: vi.fn(),
}));

// 【補足】テスト用の宛先タスク（停止済みバックグラウンドエージェント）を作るヘルパー。
// status: 'completed' で「すでに終わったエージェント」を表す。
// resolvedModel: 'auto'（起動時に決まったモデル）と worktreePath が、再開時に引き継がれるべき値。
function makeRecipient(): AgentUnifiedTask {
  return {
    id: 'a-agent-reviewer',
    type: 'local_agent',
    status: 'completed',
    description: 'Review the implementation',
    startTime: Date.now(),
    notified: true,
    executionId: 1001,
    completionBehavior: 'notify',
    agentId: 'agent-reviewer',
    agentName: 'reviewer',
    agentType: 'Reviewer',
    resolvedModel: 'auto',
    prompt: 'Review the implementation',
    isBackgrounded: true,
    taskId: 'agent-reviewer',
    outputPath: '/tmp/agent-reviewer.output',
    worktreePath: '/tmp/reviewer-worktree',
  };
}

describe('resumeBackgroundAgentWithMessage', () => {
    // 【補足】各テスト前にモックを初期化し、実行時の振る舞いを定義する。
    // 1. onTaskRegistered コールバックを即座に呼び、「タスクレジストリへの登録が完了した」状態を再現する
    //    （本体はこの通知を最大 1 秒待つので、呼ばないとテストが遅くなる）。
    // 2. 永遠に解決しない Promise を返し、エージェントが「実行中のまま」の状態にする。
    //    完了通知の送信処理（then 側）を走らせず、呼び出し引数の検証だけに集中するため。
  beforeEach(() => {
    vi.mocked(runLocalAgentInvocation).mockReset();
    vi.mocked(runLocalAgentInvocation).mockImplementation(async (params) => {
      params.onTaskRegistered?.({
        agentId: 'agent-reviewer',
        taskId: 'agent-reviewer',
        outputPath: '/tmp/agent-reviewer.output',
        transcriptPath: '/tmp/agent-reviewer.jsonl',
      });
      return new Promise(() => {});
    });
  });

    // 【補足】親（呼び出し元）のモデルが 'ultimate' に切り替わった後でも、再開されるエージェントは
    // 自分が起動時に使っていたモデル 'auto' で再開されることを検証する。
    // 親の現在モデルを引き継いでしまうと、途中でモデルが変わり会話の一貫性が崩れるため。
  it('resumes the same transcript, worktree, and saved model after the parent switches', async () => {
    const taskRegistry = new TaskRegistry();
        // 【補足】Config は巨大なクラスなので、テストで使うメソッドだけを持つオブジェクトを作り
        // `as unknown as Config` で型を合わせる（TypeScript の型アサーション。実行時チェックは無い）。
        // getActiveModel / getModel が 'ultimate' を返す＝「親が別モデルに切り替えた」状態を表す。
    const config = {
      getSessionId: () => 'session-root',
      getAgentRegistry: () => ({
        getDefinition: () => ({
          kind: 'local',
          name: 'Reviewer',
        }),
      }),
      getActiveModel: () => 'ultimate',
      getModel: () => 'ultimate',
    } as unknown as Config;
    const context = {
      config,
      taskRegistry,
    } as AgentLoopContext;

    await resumeBackgroundAgentWithMessage({
      context,
      recipient: makeRecipient(),
      message: 'Review the latest changes.',
      origin: { kind: 'coordinator' },
      parentToolUseId: 'toolu-send-message',
      customContext: { tenant: 'resume' },
    });

        // 【補足】期待する呼び出し内容:
        //   - resumeFromTranscript: true … 新規起動でなく保存済み会話履歴から再開する
        //   - cwdOverride … 元のエージェントの worktree で作業を続ける
        //   - modelOverride: 'auto' … 親の 'ultimate' ではなく宛先の resolvedModel を使う
        //   - query … メッセージが送り手（coordinator）を示すタグで包まれている
        //   - customContext … 呼び出し元から渡されたコンテキストがそのまま引き継がれる
        // expect.objectContaining は列挙したプロパティだけを部分一致で比較する。
    expect(runLocalAgentInvocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        agentId: 'agent-reviewer',
        resumeFromTranscript: true,
        cwdOverride: '/tmp/reviewer-worktree',
        modelOverride: 'auto',
        agentArgs: {
          query: wrapTextByOrigin('Review the latest changes.', {
            kind: 'coordinator',
          }),
        },
        customContext: { tenant: 'resume' },
      }),
    );
  });
});
