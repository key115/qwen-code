/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * 起動経路のテストスイートが共有する AgentCore のモックです。
 * InProcessBackend.test.ts と TeamManager.model-routing.test.ts は実際の InProcessBackend でエージェントを起動し、実際のモデルを呼ばないよう AgentCore をモックします。モックは getMessages、pendingApprovals、liveOutputs、shellPids、pushMessage など、AgentInteractive が状態の読み書きを委譲する実装と同じ窓口を持つ必要があります。足りない場合は abort() や addMessage() などのライフサイクルの処理が失敗します。ファクトリーを共通化することで、実際の AgentCore と AgentInteractive の仕様が変わったとき、別々のコピーでずれが生じず一か所で更新できます。
 * vi.mock のファクトリーは先に評価され、テストファイルの変数をクロージャーに取り込めません。各スイートは下の例のように、このモジュールを動的に読み込みます。
 * @fileoverview Shared AgentCore mock for spawn-path test suites.
 *
 * Both `InProcessBackend.test.ts` and `TeamManager.model-routing.test.ts`
 * spawn agents through a real InProcessBackend while mocking `AgentCore`
 * to avoid real model calls. The mock must expose the same
 * observable-state accessors AgentInteractive delegates to (getMessages,
 * pendingApprovals, liveOutputs, shellPids, pushMessage, ...) —
 * lifecycle methods like abort() / addMessage() fail on missing
 * accessors. Keeping one factory here means a change to the real
 * AgentCore/AgentInteractive surface is made once instead of
 * synchronized across copies that can silently drift.
 *
 * `vi.mock` factories are hoisted and cannot close over test-file
 * variables, so suites wire this module in with a dynamic import:
 *
 * ```ts
 * vi.mock('<path>/agent-core.js', async () =>
 *   (await import('<path>/agent-core-test-mock.js')).agentCoreMockModule(),
 * );
 * ```
 */

import { vi } from 'vitest';

/**
 * Shared reasoning-loop mock. Suites reset or re-implement it per test;
 * the default resolves one uneventful turn.
 *
 * 日本語
 * 共通の推論ループのモックです。各スイートはテストごとに初期化または再実装し、既定では一ターンで何も追加せずに完了します。
 */
export const runReasoningLoopMock = vi.fn().mockResolvedValue({
  text: 'Done',
  terminateMode: null,
  turnsUsed: 1,
});

/** Build the observable mock state one mocked AgentCore instance owns. （モックした AgentCore の各インスタンスが所有する、監視できる状態を構築します。） */
export function createAgentCoreMock(): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];
  const pendingApprovals = new Map<string, unknown>();
  const liveOutputs = new Map<string, unknown>();
  const shellPids = new Map<string, number>();
  const emitter = {
    on: vi.fn(),
    off: vi.fn(),
    emit: vi.fn(),
  };
  return {
    subagentId: 'mock-id',
    name: 'mock-agent',
    runInHookFrame: <T>(fn: () => T): T => fn(),
    eventEmitter: emitter,
    stats: {
      start: vi.fn(),
      getSummary: vi.fn().mockReturnValue({}),
    },
    createChat: vi.fn().mockResolvedValue({}),
    prepareTools: vi.fn().mockReturnValue([]),
    runReasoningLoop: runReasoningLoopMock,
    getEventEmitter: vi.fn().mockReturnValue(emitter),
    getExecutionSummary: vi.fn().mockReturnValue({}),
    getMessages: () => messages,
    getPendingApprovals: () => pendingApprovals,
    getLiveOutputs: () => liveOutputs,
    getShellPids: () => shellPids,
    pushMessage: (
      role: string,
      content: string,
      options?: { thought?: boolean; metadata?: Record<string, unknown> },
    ) => {
      const message: Record<string, unknown> = {
        role,
        content,
        timestamp: Date.now(),
      };
      if (options?.thought) message['thought'] = true;
      if (options?.metadata) message['metadata'] = options.metadata;
      messages.push(message);
    },
    setPendingApproval: (callId: string, details: unknown) =>
      pendingApprovals.set(callId, details),
    deletePendingApproval: (callId: string) => pendingApprovals.delete(callId),
    clearPendingApprovals: () => pendingApprovals.clear(),
  };
}

/**
 * Module shape for `vi.mock('<path>/agent-core.js', ...)`: a fresh mock
 * AgentCore instance per construction.
 *
 * 日本語
 * vi.mock('<path>/agent-core.js', ...) に渡すモジュールの形式です。構築するたびに新しい AgentCore のモックを作ります。
 */
export function agentCoreMockModule(): { AgentCore: unknown } {
  return {
    AgentCore: vi.fn().mockImplementation(() => createAgentCoreMock()),
  };
}

/**
 * Positional AgentCore constructor parameters, destructured by name so a
 * new parameter cannot silently shift assertions onto the wrong slot.
 *
 * 日本語
 * AgentCore のコンストラクターの位置引数を、名前で分割して受け取ります。引数を追加しても、気づかないうちに別の位置を検証しないようにします。
 */
export function destructureAgentCoreCall(call: unknown[]) {
  return {
    name: call[0] as string,
    runtimeContext: call[1] as Record<string, unknown>,
    promptConfig: call[2],
    modelConfig: call[3] as { model?: string },
    runConfig: call[4],
    toolConfig: call[5],
    eventEmitter: call[6],
    hooks: call[7],
    runtimeView: call[8] as
      | {
          contentGenerator: unknown;
          contentGeneratorConfig: { authType?: string; model?: string };
        }
      | undefined,
    taskName: call[9] as string | undefined,
    subagentId: call[10] as string | undefined,
  };
}

/** Mock ToolRegistry covering the surface spawn paths exercise. （起動経路が使う機能を備えた ToolRegistry のモックです。） */
export function createMockToolRegistry() {
  return {
    getFunctionDeclarations: vi.fn().mockReturnValue([]),
    getAllTools: vi.fn().mockReturnValue([]),
    getAllToolNames: vi.fn().mockReturnValue([]),
    registerTool: vi.fn(),
    copyDiscoveredToolsFrom: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
    tools: new Map(),
  };
}
