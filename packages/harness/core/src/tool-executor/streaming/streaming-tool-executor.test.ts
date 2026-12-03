/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: StreamingToolExecutor（streaming-tool-executor.ts）の単体テスト。
// StreamingToolExecutor は、LLM のストリーミング応答の中に tool_use ブロックが届くたびにツールを実行し、
// 結果を tool_result ブロック（LLM へ返す形式）と会話履歴メッセージに変換する実行器。
// 内部では pre-execution-gate.ts の関門（権限確認）→ LocalToolCallExecutor（tool-call-runner.ts）で実行、
// ToolCallStateManager で状態を記録しスナップショットを UI 等へ公開する。
// ここでは以下を検証する:
//   - 画像を返すツール結果が LLM 向け結果と履歴の両方に残ること
//   - 呼び出しごとのメトリクス・Skill 名の書き換えが他の呼び出しや共有コンテキストに漏れないこと
//   - 実行中の逐次出力（live output）や実行 ID（pid）がスナップショットに反映されること
//   - 並列実行時に各呼び出しの親 ID（AsyncLocalStorage ベースのコンテキスト）が混ざらないこと
//   - resolveToolCallScopeId / recordToolCallStats（スコープ ID の決定とセッション統計の記録）
// 多くのテストで createToolPreExecutionGate を vi.spyOn で差し替え、権限確認を常に 'proceed' にしている
// （権限ロジックは pre-execution-gate.test.ts で別途検証するため、ここでは実行経路だけに集中する）。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import {
  CoreToolCallStatus,
  ROOT_TOOL_CALL_SCOPE_ID,
  type ToolCall,
} from '../types.js';
import {
  recordToolCallStats,
  resolveToolCallScopeId,
  StreamingToolExecutor,
} from './streaming-tool-executor.js';
import { LocalToolCallExecutor } from './tool-call-runner.js';
import * as gate from './pre-execution-gate.js';
import { MockTool } from '../../test-utils/mock-tool.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import { testListedModel } from '../../test-utils/listed-model.js';
import { defineDeclarativeTool } from '../../tools/define-tool.js';
import { Kind, type ToolLiveOutput } from '../../tools/tools.js';
import type { ToolUseContext } from '../../tools/tool-types.js';
import {
  businessInfoContext,
  requestSetIdContext,
} from '../../utils/sessionIdContext.js';

import { getToolCallContext } from '../../utils/toolCallContext.js';
import { createUserMessage } from '../../protocol/transcript/conversions.js';
import {
  enqueueSubagentSdkEvent,
  disposeSessionEventQueue,
} from '../../agents/subagent-sdk-events.js';
import type { AnyDeclarativeTool } from '../../tools/tools.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';


// 【補足】各テスト後に vi.spyOn で差し替えたメソッドを元に戻す（テスト間の干渉防止）。
afterEach(() => vi.restoreAllMocks());

// 【補足】Read ツールが画像（inlineData, base64）を返した場合、LLM へ返す tool_result ブロックには
// 「バイナリ内容を提供した」旨のテキストと image ブロックが入り、会話履歴（historyMessage）にも画像が残ることを確認する。
// 画像対応（is_vl: true）モデルを指定しているので、画像が落とされずに渡される。
// 【補足】ブロック側は mediaType（camelCase）、履歴側は media_type（snake_case）と、形式の違いにも注意。
it('keeps Read images in the active executor result and conversation history', async () => {
  vi.spyOn(gate, 'createToolPreExecutionGate').mockImplementation(
    (options) => async (invocation, request) => {
      options.state.updateArgs(request.callId, request.args, invocation);
      return { status: 'proceed' };
    },
  );
  vi.spyOn(LocalToolCallExecutor.prototype, 'execute').mockResolvedValue({
    result: {
      llmContent: [{ inlineData: { data: 'aW1hZ2U=', mimeType: 'image/png' } }],
      returnDisplay: 'Read image',
      toolUseResult: { type: 'image', file: { base64: 'aW1hZ2U=' } },
    },
  });
  const tool = new MockTool({ name: 'Read' });
  const agent = {
    promptId: 'session',
    config: makeFakeConfig(),
    toolRegistry: {
      getTool: () => tool,
      getKnownTool: () => undefined,
      getAllToolNames: () => ['Read'],
    },
    toolCallSnapshots: { publishToolCallSnapshot: () => {} },
  } as unknown as AgentLoopContext;
  const signal = new AbortController().signal;
  const executor = new StreamingToolExecutor();
  try {
    const result = await executor.execute(
      { type: 'tool_use', id: 'read-image', name: 'Read', input: {} },
      {
        agentContext: agent,
        toolUseContext: { signal },
        signal,
        responseId: 'response',
        promptId: 'prompt',
        modelEntry: testListedModel('vision-model', { is_vl: true }),
      },
    );
    expect(result.block).toMatchObject({
      tool_use_id: 'read-image',
      content: [
        { type: 'text', text: 'Binary content provided (1 item(s)).' },
        {
          type: 'image',
          source: { type: 'base64', mediaType: 'image/png', data: 'aW1hZ2U=' },
        },
      ],
      is_error: false,
    });
    expect(result.historyMessage).toMatchObject({
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'read-image',
            content: expect.arrayContaining([
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: 'aW1hZ2U=',
                },
              },
            ]),
          },
        ],
      },
    });
  } finally {
    executor.dispose();
  }
});

// 【補足】関門（gate）の中で Skill 名を書き換え（original → rewritten）た場合に、その情報が実行時のコンテキストまで
// 引き継がれること、ただし呼び出しごとに独立した記録オブジェクトが使われ、凍結（Object.freeze）された共有の
// toolUseContext や request オブジェクト自体は汚染されないことを確認する。
// 2 回連続で実行し、記録オブジェクト（extensionExecutionRawRecord）が呼び出し間で共有されていないことも見ている。
it('keeps per-call metrics and rewritten Skill attribution through the active executor', async () => {
  vi.spyOn(gate, 'createToolPreExecutionGate').mockImplementation(
    (options) => async (invocation, request, _tool, _signal, context) => {
      options.state.updateArgs(request.callId, request.args, invocation);
      context!.skillHookContext = {
        requested_skill_name: 'original',
        skill_name: 'rewritten',
        activation_source: 'model_tool',
      };
      context!.extensionExecutionRawRecord!.skillName = 'rewritten';
      expect(Object.keys(request)).not.toContain('extensionExecutionRawRecord');
      expect(Object.keys(request)).not.toContain(
        'extensionStartedAtMonotonicMs',
      );
      return { status: 'proceed' };
    },
  );
  const execute = vi
    .spyOn(LocalToolCallExecutor.prototype, 'execute')
    .mockImplementation(async (context) => {
      expect(context.skillHookContext).toMatchObject({
        requested_skill_name: 'original',
        skill_name: 'rewritten',
      });
      expect(context.call.request.extensionExecutionRawRecord).toMatchObject({
        skillName: 'rewritten',
      });
      expect(context.call.request.extensionStartedAtMonotonicMs).toEqual(
        expect.any(Number),
      );
      return { result: { llmContent: 'ok', returnDisplay: 'ok' } };
    });
  const tool = new MockTool({ name: 'Skill' });
  const agent = {
    promptId: 'session',
    config: {
      promptId: 'session',
      isPlanMode: () => false,
    },
    toolRegistry: {
      getTool: () => tool,
      getKnownTool: () => undefined,
      getAllToolNames: () => ['Skill'],
    },
    toolCallSnapshots: { publishToolCallSnapshot: () => {} },
  } as unknown as AgentLoopContext;
  const signal = new AbortController().signal;
  const context = Object.freeze({ signal });
  const executor = new StreamingToolExecutor();
  try {
    for (const id of ['first', 'second']) {
      const result = await executor.execute(
        { type: 'tool_use', id, name: 'Skill', input: { skill: id } },
        {
          agentContext: agent,
          toolUseContext: context,
          signal,
          responseId: id,
          promptId: 'prompt',
        },
      );
      expect(result.block.is_error).not.toBe(true);
    }
    expect(execute).toHaveBeenCalledTimes(2);
    const requests = execute.mock.calls.map(([value]) => value.call.request);
    expect(requests[0].extensionExecutionRawRecord).not.toBe(
      requests[1].extensionExecutionRawRecord,
    );
    expect(context).not.toHaveProperty('skillHookContext');
  } finally {
    executor.dispose();
  }
});

// 【補足】ラウンド（ツール実行の各回）ごとに、初期コンテキストではなく「その回の」requestSetId / businessInfo が
// ツールへ渡されることを確認する。外側の AsyncLocalStorage（businessInfoContext / requestSetIdContext）に
// 無関係な値を入れておき、それが使われないことも検証している。sessionBound は sessionId 指定の有無の両方を試すパラメータ。
// 初期コンテキストや元の businessInfo オブジェクトが書き換えられていないことも最後に確認する。
it.each([false, true])(
  'uses current lifecycle identity across rounds instead of the initial context (session-bound=%s)',
  async (sessionBound) => {
    vi.spyOn(gate, 'createToolPreExecutionGate').mockImplementation(
      (options) => async (invocation, request) => {
        options.state.updateArgs(request.callId, request.args, invocation);
        return { status: 'proceed' };
      },
    );
    const observed: ToolUseContext[] = [];
    const Probe = defineDeclarativeTool({
      name: 'Probe',
      displayName: 'Probe',
      description: 'test',
      kind: Kind.Read,
      parameterSchema: { type: 'object', properties: {} },
      execute: async (_args, context) => {
        observed.push(context);
        return { llmContent: 'ok', returnDisplay: 'ok' };
      },
    });
    const tool = new Probe(undefined);
    const config = makeFakeConfig();
    const agent = {
      promptId: 'session',
      config,
      fileReadState: config.fileReadState,
      toolRegistry: {
        getTool: () => tool,
        getKnownTool: () => undefined,
        getAllToolNames: () => ['Probe'],
      },
      toolCallSnapshots: { publishToolCallSnapshot: () => {} },
    } as unknown as AgentLoopContext;
    const signal = new AbortController().signal;
    const initialBusiness = { id: 'business', version: '1', stage: 'init' };
    const initialContext = Object.freeze({
      signal,
      parentRequestSetId: 'initial-request-set',
      parentBusinessInfo: initialBusiness,
    });
    const execute = vi.spyOn(LocalToolCallExecutor.prototype, 'execute');
    const executor = new StreamingToolExecutor();
    try {
      for (const stage of ['start', 'processing']) {
        const business = { ...initialBusiness, stage };
        const result = await businessInfoContext.run(
          { id: 'unrelated', version: '1' },
          () =>
            requestSetIdContext.run('unrelated-request-set', () =>
              executor.execute(
                { type: 'tool_use', id: stage, name: 'Probe', input: {} },
                {
                  agentContext: agent,
                  toolUseContext: initialContext,
                  signal,
                  responseId: stage,
                  promptId: 'prompt',
                  sessionId: sessionBound ? 'session' : undefined,
                  requestSetId: 'current-request-set',
                  businessInfo: business,
                },
              ),
            ),
        );
        expect(result.block.is_error).not.toBe(true);
        const call = execute.mock.lastCall![0];
        expect(call.parentRequestSetId).toBe('current-request-set');
        expect(call.parentBusinessInfo).toBe(business);
        const context = observed.at(-1)!;
        expect(context.parentRequestSetId).toBe('current-request-set');
        expect(context.parentBusinessInfo).toBe(business);
      }
      expect(observed.map((context) => context.parentBusinessInfo?.stage)).toEqual([
        'start',
        'processing',
      ]);
      expect(initialContext.parentRequestSetId).toBe('initial-request-set');
      expect(initialBusiness.stage).toBe('init');
    } finally {
      executor.dispose();
    }
  },
);

// 【補足】ツールが実行中に updateOutput() で途中経過（例: サブエージェントの進捗）を送ると、
// ツール完了前の時点で Executing 状態のスナップショットに liveOutput として載り、
// さらに呼び出し元の updateOutput コールバックにも転送されることを確認する（UI のリアルタイム表示のため）。
it('publishes live tool output on the executing call snapshot', async () => {
  vi.spyOn(gate, 'createToolPreExecutionGate').mockImplementation(
    (options) => async (invocation, request) => {
      options.state.updateArgs(request.callId, request.args, invocation);
      return { status: 'proceed' };
    },
  );
  const progress = { isSubagentProgress: true, recentActivity: ['Read'] };
  const snapshots: ToolCall[][] = [];
  const Progressing = defineDeclarativeTool({
    name: 'Progressing',
    displayName: 'Progressing',
    description: 'test',
    kind: Kind.Read,
    parameterSchema: { type: 'object', properties: {} },
    canUpdateOutput: true,
    execute: async (_args, context) => {
      context.updateOutput?.(progress as unknown as ToolLiveOutput);
      // The snapshot is projected before the tool finishes.
            // スナップショットはツールが終了する前に反映（projection）されている。
      const executing = snapshots
        .at(-1)
        ?.find((call) => call.request.callId === 'live');
      expect(executing?.status).toBe(CoreToolCallStatus.Executing);
      expect(
        executing && 'liveOutput' in executing ? executing.liveOutput : undefined,
      ).toBe(progress);
      return { llmContent: 'ok', returnDisplay: 'ok' };
    },
  });
  const tool = new Progressing(undefined);
  const config = makeFakeConfig();
  const agent = {
    promptId: 'session',
    config,
    fileReadState: config.fileReadState,
    toolRegistry: {
      getTool: () => tool,
      getKnownTool: () => undefined,
      getAllToolNames: () => ['Progressing'],
    },
    toolCallSnapshots: {
      publishToolCallSnapshot: ({ toolCalls }: { toolCalls: ToolCall[] }) => {
        snapshots.push(toolCalls);
      },
    },
  } as unknown as AgentLoopContext;
  const signal = new AbortController().signal;
  const forwarded: ToolLiveOutput[] = [];
  const executor = new StreamingToolExecutor();
  try {
    const result = await executor.execute(
      { type: 'tool_use', id: 'live', name: 'Progressing', input: {} },
      {
        agentContext: agent,
        toolUseContext: Object.freeze({ signal }),
        signal,
        responseId: 'live',
        promptId: 'prompt',
        updateOutput: (output) => forwarded.push(output),
      },
    );
    expect(result.block.is_error).not.toBe(true);
    expect(forwarded).toEqual([progress]);
  } finally {
    executor.dispose();
  }
});

// 【補足】シェル実行などのツールが setExecutionIdCallback で実行 ID（プロセス ID 等）を通知すると、
// Executing 状態のスナップショットに pid として載ることを確認する（UI からの中断操作などに使われる）。
it('publishes the execution id on the executing call snapshot', async () => {
  vi.spyOn(gate, 'createToolPreExecutionGate').mockImplementation(
    (options) => async (invocation, request) => {
      options.state.updateArgs(request.callId, request.args, invocation);
      return { status: 'proceed' };
    },
  );
  const snapshots: ToolCall[][] = [];
  const WithExecutionId = defineDeclarativeTool({
    name: 'WithExecutionId',
    displayName: 'WithExecutionId',
    description: 'test',
    kind: Kind.Execute,
    parameterSchema: { type: 'object', properties: {} },
    canUpdateOutput: true,
    execute: async (_args, context) => {
      context.options?.setExecutionIdCallback?.(4242);
      return { llmContent: 'ok', returnDisplay: 'ok' };
    },
  });
  const tool = new WithExecutionId(undefined);
  const config = makeFakeConfig();
  const agent = {
    promptId: 'session',
    config,
    fileReadState: config.fileReadState,
    toolRegistry: {
      getTool: () => tool,
      getKnownTool: () => undefined,
      getAllToolNames: () => ['WithExecutionId'],
    },
    toolCallSnapshots: {
      publishToolCallSnapshot: ({ toolCalls }: { toolCalls: ToolCall[] }) => {
        snapshots.push(toolCalls);
      },
    },
  } as unknown as AgentLoopContext;
  const signal = new AbortController().signal;
  const executor = new StreamingToolExecutor();
  try {
    const result = await executor.execute(
      { type: 'tool_use', id: 'pid', name: 'WithExecutionId', input: {} },
      {
        agentContext: agent,
        toolUseContext: Object.freeze({ signal }),
        signal,
        responseId: 'pid',
        promptId: 'prompt',
      },
    );
    expect(result.block.is_error).not.toBe(true);

    const projected = snapshots.some((calls) => {
      const call = calls.find((candidate) => candidate.request.callId === 'pid');
      return call?.status === CoreToolCallStatus.Executing && call.pid === 4242;
    });
    expect(projected).toBe(true);
  } finally {
    executor.dispose();
  }
});

// 【補足】テスト名（中国語）の意味: 「ストリーミングでのツール実行は、それぞれの親呼び出しの識別情報を保持し、
// 子イベントは消費可能で、呼び出し元を汚染しない」。
// 2 つのツール呼び出し（first / second）を並列に実行し、各ツール内で getToolCallContext()（AsyncLocalStorage による
// 非同期コンテキスト）から取得した親呼び出し ID が自分自身の ID になっていること、サブエージェント SDK イベントキューに
// 積んだ子イベントを waitForExecutions() で受け取れること、実行後に呼び出し元のコンテキストが undefined に戻ることを確認する。
// setImmediate で一度イベントループを譲ることで、並列実行の処理が交互に進む状況を作っている。
it('流式工具执行保留各自父调用身份，子事件可被消费且不污染调用方', async () => {
  vi.spyOn(gate, 'createToolPreExecutionGate').mockImplementation(
    (options: import('./pre-execution-gate.js').ToolGateOptions) =>
    async (
      invocation: unknown,
      request: { callId: string; args: Record<string, unknown> },
    ) => {
      options.state.updateArgs(
        request.callId,
        request.args,
        invocation as Parameters<typeof options.state.updateArgs>[2],
      );
      return { status: 'proceed' };
    },
  );

  const sessionId = 'tool-context-session';
  const root = await mkdtemp(join(tmpdir(), 'tool-context-'));
  const config = makeFakeConfig({ sessionId, targetDir: root });
  const executor = new StreamingToolExecutor();
  const signal = new AbortController().signal;
  const observed = new Map<string, string | undefined>();
  const tool = {
    name: 'ContextProbe',
    description: '',
    maxResultSizeChars: Infinity,
    isConcurrencySafe: () => true,
    build: (input: { label: string }) => ({
      params: input,
      execute: async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        const parentId = getToolCallContext()?.callId;
        observed.set(input.label, parentId);
        const message = createUserMessage(input.label);
        message.parent_tool_use_id = parentId ?? null;
        enqueueSubagentSdkEvent(sessionId, message);
        return { llmContent: 'done', returnDisplay: 'done' };
      },
    }),
  } as unknown as AnyDeclarativeTool;
  const agentContext = {
    config,
    promptId: config.promptId,
    toolCallSnapshots: config.toolCallSnapshots,
    toolRegistry: {
      getTool: () => tool,
      getKnownTool: () => undefined,
      getAllToolNames: () => [tool.name],
    },
  } as unknown as AgentLoopContext;
  const context = {
    agentContext,
    toolUseContext: { signal, sessionId },
    signal,
    sessionId,
    responseId: 'response',
    promptId: 'prompt',
  };
  try {
    const pending = ['first', 'second'].map((label) =>
      executor.execute(
        { type: 'tool_use', id: label, name: tool.name, input: { label } },
        context,
      ),
    );
    const events = [];
    for await (const event of executor.waitForExecutions(context))
      events.push(event);
    const results = await Promise.all(pending);
    expect(results.every((result) => !result.block.is_error)).toBe(true);
    expect(observed).toEqual(
      new Map([
        ['first', 'first'],
        ['second', 'second'],
      ]),
    );
    expect(
      events
        .map((event) =>
          'parent_tool_use_id' in event ? event.parent_tool_use_id : undefined,
        )
        .sort(),
    ).toEqual(['first', 'second']);
    expect(getToolCallContext()).toBeUndefined();
  } finally {
    executor.dispose();
    disposeSessionEventQueue(sessionId);
    await config.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

// 【補足】ここから下は recordToolCallStats / resolveToolCallScopeId のテスト用 import。
// ESM の import 宣言は巻き上げ（hoisting）されるため、ファイル途中に書いても先頭に書いたのと同じ扱いになる。
import { sessionStatsService, ToolCallDecision } from '../../services/session-stats.js';
import { ToolConfirmationOutcome } from '../../tools/tools.js';
import type { CompletedToolCall } from '../types.js';

// 【補足】最小限のエージェントコンテキストを作って resolveToolCallScopeId を呼ぶヘルパー。
function scopeFor(overrides: Record<string, unknown>): string {
  return resolveToolCallScopeId({
    promptId: 'session-1',
    config: { promptId: 'session-1' },
    ...overrides,
  } as unknown as AgentLoopContext);
}

// 【補足】ツール呼び出しの「スコープ ID」の決定規則を検証する。スコープ ID は、メインセッション・内部フォーク
// （例: auto-dream）・サブエージェントのツール呼び出しを区別し、状態や表示が混ざらないようにするためのもの。
//   - メインセッション: ルートスコープ
//   - 内部フォーク: 自身の promptId
//   - サブエージェント: "promptId:agentId"
//   - コンテキストなし: ルートスコープ
describe('resolveToolCallScopeId', () => {
  it('keeps the main session on the root scope', () => {
    expect(scopeFor({})).toBe(ROOT_TOOL_CALL_SCOPE_ID);
  });

  it('scopes an internal fork by its own prompt id', () => {
    expect(scopeFor({ promptId: 'auto-dream-abcd' })).toBe('auto-dream-abcd');
  });

  it('keeps subagent isolation in the prompt/agent key', () => {
    expect(scopeFor({ promptId: 'turn-1', agentId: 'agent-1' })).toBe(
      'turn-1:agent-1',
    );
  });

  it('treats a missing context as root', () => {
    expect(resolveToolCallScopeId()).toBe(ROOT_TOOL_CALL_SCOPE_ID);
  });
});

// 【補足】完了済みツール呼び出し（既定は read_file の成功、所要 42ms）のフェイクを作るヘルパー。
function makeCompletedCall(
  overrides: Record<string, unknown> = {},
): CompletedToolCall {
  return {
    status: CoreToolCallStatus.Success,
    durationMs: 42,
    tool: { name: 'read_file' },
    request: { name: 'read_file', args: {}, callId: 'call-1', prompt_id: 'p-1' },
    response: { diffStat: undefined },
    ...overrides,
  } as unknown as CompletedToolCall;
}

// 【補足】完了したツール呼び出しをセッション統計（/stats 等で表示される集計）に記録する recordToolCallStats を検証する。
describe('recordToolCallStats', () => {
  // 【補足】呼び出し回数・成功/失敗数・所要時間・承認結果（ProceedOnce → ACCEPT）が集計されることを確認する。
  // ツール名はツールインスタンス名（ReadFile）ではなく要求された名前（read_file）で集計される。
  it('keeps tool counts, duration and decisions in local session stats', () => {
    sessionStatsService.clear('tool-stats-test');

    recordToolCallStats(
      // Native calls are keyed by the requested name, not the tool instance.
      // ネイティブ呼び出しは、ツールインスタンスの名前ではなく要求された名前をキーに集計される。
      makeCompletedCall({
        tool: { name: 'ReadFile' },
        outcome: ToolConfirmationOutcome.ProceedOnce,
      }),
    );

    const stats = sessionStatsService.getStats();
    expect(stats.tools.totalCalls).toBe(1);
    expect(stats.tools.totalSuccess).toBe(1);
    expect(stats.tools.totalFail).toBe(0);
    expect(stats.tools.totalDurationMs).toBe(42);
    expect(stats.tools.byName['read_file']).toMatchObject({ count: 1, success: 1 });
    expect(stats.tools.byName['ReadFile']).toBeUndefined();
    expect(stats.tools.totalDecisions[ToolCallDecision.ACCEPT]).toBe(1);
  });

  // 【補足】成功したファイル編集の追加・削除行数（diffStat）がファイル統計に加算されることを確認する。
  it('records successful file line deltas', () => {
    sessionStatsService.clear('tool-stats-test');

    recordToolCallStats(
      makeCompletedCall({
        tool: { name: 'edit' },
        request: { name: 'edit', args: {}, callId: 'call-2', prompt_id: 'p-1' },
        response: {
          diffStat: { model_added_lines: 3, model_removed_lines: 1 },
        },
      }),
    );

    const stats = sessionStatsService.getStats();
    expect(stats.tools.totalSuccess).toBe(1);
    expect(stats.tools.byName['edit']).toMatchObject({ count: 1, success: 1 });
    expect(stats.files.totalLinesAdded).toBe(3);
    expect(stats.files.totalLinesRemoved).toBe(1);
  });

  // 【補足】失敗した呼び出しは失敗数としては数えるが、行数の差分は加算しないことを確認する（実際には変更されていないため）。
  it('records failed calls without counting their line deltas', () => {
    sessionStatsService.clear('tool-stats-test');

    recordToolCallStats(
      makeCompletedCall({
        status: CoreToolCallStatus.Error,
        tool: { name: 'edit' },
        request: { name: 'edit', args: {}, callId: 'call-3', prompt_id: 'p-1' },
        response: {
          diffStat: { model_added_lines: 3, model_removed_lines: 1 },
        },
      }),
    );

    const stats = sessionStatsService.getStats();
    expect(stats.tools.totalFail).toBe(1);
    expect(stats.tools.byName['edit']).toMatchObject({ count: 1, fail: 1 });
    expect(stats.files.totalLinesAdded).toBe(0);
    expect(stats.files.totalLinesRemoved).toBe(0);
  });
});
