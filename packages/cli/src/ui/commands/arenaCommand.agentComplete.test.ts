/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  AgentStatus,
  ArenaEventType,
  AuthType,
} from '@qwen-code/qwen-code-core';
import { arenaCommand } from './arenaCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
// 【補足】このファイルの役割: `/arena start` 実行後、Arena（複数モデルに同じタスクを並行で解かせて
// 結果を比較する機能）のエージェントが完了したときの履歴カード生成を検証するテスト（arenaCommand.ts）。
// 具体的には、AGENT_COMPLETE イベントを受けて作られる 'arena_agent_complete' 項目に、
// 完了カードの表示に必要なメタデータ（差分サマリー diffSummary・変更ファイル・方針の要約）が
// 欠けずに入り、画面（ui.addItem）とセッション記録（recordSlashCommand、resume 時の復元用）の
// 両方に渡ることを確認する。

// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作るための仕組み。vi.mock() のファクトリは
// import より前（モジュール読み込み時）に実行されるため、通常の変数は参照できない。
// ここでは生成された MockArenaManager のインスタンスを記録し、テストから emitter を取り出せるようにする。
const arenaManagerMocks = vi.hoisted(() => ({
  instances: [] as Array<{
    emitter: EventEmitter;
    start: ReturnType<typeof vi.fn>;
    setLifecyclePromise: ReturnType<typeof vi.fn>;
  }>,
}));

// 【補足】コアパッケージを部分的にモック化する。importOriginal() で本物のモジュールを取得し、
// ArenaManager だけを差し替える（スプレッド構文 `...actual` で他のエクスポートはそのまま残す）。
// 本物の ArenaManager は実際に複数エージェントを起動してしまうため、イベントを手動で
// 発火できる EventEmitter を持つだけの偽物にする。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();

  class MockArenaManager {
    emitter = new EventEmitter();
    start = vi.fn().mockResolvedValue(undefined);
    setLifecyclePromise = vi.fn();

    constructor() {
      arenaManagerMocks.instances.push(this);
    }

    getEventEmitter() {
      return this.emitter;
    }
  }

  return {
    ...actual,
    ArenaManager: MockArenaManager,
  };
});

// 【補足】テストごとに記録済みインスタンスをクリアする（length = 0 で配列を空にする）。
beforeEach(() => {
  arenaManagerMocks.instances.length = 0;
});

describe('arenaCommand agent completion history', () => {
  // 【補足】テストの流れ:
  // 1. Arena 開始に必要な最小限の Config モック（認証種別・モデル一覧・履歴・チャット記録）を用意する
  // 2. `/arena start --models model-a,model-b "implement auth"` を実行し、ArenaManager を生成させる
  // 3. 生成されたモックの emitter から AGENT_COMPLETE イベントを手動で発火する
  // 4. UI への追加とセッション記録の両方に、メタデータ付きのカードが渡ったことを確認する
  it('preserves arena result metadata needed by completion cards', async () => {
    const chatRecorder = {
      recordSlashCommand: vi.fn(),
    };
    const config = {
      getArenaManager: vi.fn(() => null),
      setArenaManager: vi.fn(),
      getContentGeneratorConfig: vi.fn(() => ({
        authType: AuthType.USE_OPENAI,
      })),
      getModelsConfig: vi.fn(() => ({
        getAvailableModelsForAuthType: vi.fn(() => []),
      })),
      getApprovalMode: vi.fn(() => 'default'),
      getLlmClient: vi.fn(() => ({
        getChat: vi.fn(() => ({
          getHistoryShallow: vi.fn(() => []),
        })),
      })),
      getChatRecordingService: vi.fn(() => chatRecorder),
    };
    const context = createMockCommandContext({
      services: {
        config: config as never,
      },
    });
    const startCommand = arenaCommand.subCommands?.find(
      (command) => command.name === 'start',
    );

    if (!startCommand?.action) {
      throw new Error('The arena start command must have an action.');
    }

    await startCommand.action!(
      context,
      '--models model-a,model-b "implement auth"',
    );

    // 【補足】start の実行で ArenaManager（モック）が 1 つ生成されているはず。
    const manager = arenaManagerMocks.instances[0];
    expect(manager).toBeDefined();

    const diffSummary = {
      files: [{ path: 'src/auth.ts', additions: 12, deletions: 3 }],
      additions: 12,
      deletions: 3,
    };
    // 【補足】エージェント完了イベントを発火する。status は COMPLETED（終端状態）でないと
    // カードは作られない（arenaCommand.ts の handleAgentComplete）。
    manager!.emitter.emit(ArenaEventType.AGENT_COMPLETE, {
      agentId: 'agent-1',
      result: {
        agentId: 'agent-1',
        model: { modelId: 'model-a' },
        status: AgentStatus.COMPLETED,
        stats: {
          durationMs: 2500,
          totalTokens: 400,
          inputTokens: 250,
          outputTokens: 150,
          toolCalls: 3,
          successfulToolCalls: 3,
          failedToolCalls: 0,
          rounds: 2,
        },
        diff: 'diff --git a/src/auth.ts b/src/auth.ts',
        diffSummary,
        modifiedFiles: ['src/auth.ts'],
        approachSummary: 'Refactored auth flow.',
      },
    });

    // 【補足】画面の履歴に追加されたカードと、セッションの JSONL に記録された項目の両方で、
    // diffSummary などが保持されていることを確認する。
    expect(context.ui.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'arena_agent_complete',
        agent: expect.objectContaining({
          diffSummary,
          modifiedFiles: ['src/auth.ts'],
          approachSummary: 'Refactored auth flow.',
        }),
      }),
      expect.any(Number),
    );
    expect(chatRecorder.recordSlashCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        outputHistoryItems: [
          expect.objectContaining({
            type: 'arena_agent_complete',
            agent: expect.objectContaining({
              diffSummary,
              modifiedFiles: ['src/auth.ts'],
              approachSummary: 'Refactored auth flow.',
            }),
          }),
        ],
      }),
    );
  });
});
