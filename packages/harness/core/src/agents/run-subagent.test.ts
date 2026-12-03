/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: run-subagent.ts の runSubagent()（サブエージェント 1 回分の実行本体）の単体テスト。
// runSubagent() は run-agent.ts の runAgent() から呼ばれ、内部で core/agent-loop.ts の query()
// （LLM とのやり取りとツール実行を繰り返すエージェントループ）を起動する。
// ここでは query() をモックに差し替え、runSubagent() が query() に「何を渡すか」
// （モデル選択・推論設定・権限モード・コンテキスト・添付情報・トランスクリプト記録など）と、
// query() が返したイベントをどう集計して戻り値にするかを検証する。
// 実際の LLM 通信はしないので高速・決定的に動く。
import { fixedSelection } from '../test-utils/request-model.js';
import { systemPromptFromText } from '../prompts/system-prompt.js';
import {
  testRequestConfig,
  testModelResolution,
} from '../test-utils/model-resolution.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { runSubagent, type RunSubagentParams } from './run-subagent.js';
import {
  customContextContext,
  getCustomContextFromContext,
} from '../utils/sessionIdContext.js';
import { SubagentForkContext } from './subagent-fork-context.js';
import { createCompactBoundaryMessage } from '../compression-v2/boundary.js';
import { getCompactionReplayMessages } from '../compression-v2/compaction-prefix.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
} from '../protocol/transcript/conversions.js';
import {
  RESOLVED_AGENT_REASONING,
  type LocalAgentDefinition,
} from './types.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { ToolRegistry } from '../tools/tool-registry.js';

import type { PermissionMode } from '../permissions/manager/decision/index.js';
import type { Terminal, QueryEvent } from '../core/query-event.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';
import type { TranscriptWriterHandle } from '../services/transcript/writer-handle.js';
import type { Message } from '../protocol/transcript/message.js';
import { createSubagentTranscriptRecorder } from '../services/subagent-transcript.js';
import type { Config } from '../config/config.js';
import type { AttachmentToolUseContext } from '../attachments/types.js';
import { runWithCwdOverride } from '../utils/Shell.js';
import { getEnvironmentAttachments } from '../attachments/generators/environment-generators.js';
import { createAttachmentContext } from '../attachments/get-attachments.js';
import { createAttachmentMessage } from '../attachments/factory.js';
import { EnvironmentAttachment } from '../attachments/models/environment-attachment.js';

// ---------------------------------------------------------------------------
// Mocks
// モック
// ---------------------------------------------------------------------------

// Track query() calls to verify parameters
// query() の呼び出しを記録し、渡されたパラメータを検証できるようにする
// 【補足】各テストは mockQueryCalls[0] を見て「runSubagent が query に何を渡したか」を確認する。
const mockQueryCalls: Array<
  Parameters<(typeof import('../core/agent-loop.js'))['query']>[0]
> = [];
// 【補足】query 実行時点で有効だった customContext（AsyncLocalStorage に載る呼び出し元情報）を記録する。
const mockCustomContextStores: Array<
  Readonly<Record<string, string>> | undefined
> = [];

// Helper to create an async generator from events + terminal
// イベント列と終了情報（terminal）から非同期ジェネレーターを作るヘルパー
// 【補足】本物の query() は `async function*`（非同期ジェネレーター）で、イベントを yield しつつ
// 最後に return で Terminal（終了理由・ターン数・使用量）を返す。その形を模している。
async function* fakeQuery(events: QueryEvent[], terminal: Terminal) {
  mockCustomContextStores.push(getCustomContextFromContext());
  for (const event of events) {
    yield event;
  }
  return terminal;
}

// Mock query()
// query() のモック
// 【補足】vi.mock はモジュール全体を差し替える（import より先に巻き上げ実行される）。
// テストは params に _testEvents / _testTerminal を混ぜて渡すことで、返すイベントと終了情報を指定できる。
// modelOverride（旧 API）が渡されないことも毎回確認している。
vi.mock('../core/agent-loop.js', () => ({
  query: vi.fn((...args: unknown[]) => {
    const queryOptions = args[0] as Parameters<
      (typeof import('../core/agent-loop.js'))['query']
    >[0];
    expect(queryOptions).not.toHaveProperty('modelOverride');
    mockQueryCalls.push(queryOptions);
    const params = args[0] as {
      _testEvents?: QueryEvent[];
      _testTerminal?: Terminal;
    };
    const events = params._testEvents ?? [];
    const terminal: Terminal = params._testTerminal ?? {
      reason: 'end_turn' as const,
      numTurns: 1,
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
      } as unknown as NonNullableUsage,
      durationMs: 100,
    };
    return fakeQuery(events, terminal);
  }),
}));

// Mock CompressionPipeline
// CompressionPipeline のモック
// 【補足】会話履歴の圧縮（コンテキストウィンドウ節約）パイプライン。生成時の引数だけ記録する。
const mockCompressionConstructor = vi.fn();
vi.mock('../compression-v2/pipeline.js', () => ({
  CompressionPipeline: class MockCompressionPipeline {
    constructor(opts: unknown) {
      mockCompressionConstructor(opts);
    }
  },
}));

// Mock runLogger
// runLogger のモック（ログ出力を抑止する）
vi.mock('../utils/runLogger.js', () => ({
  runLogger: {
    log: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Test fixtures
// テスト用フィクスチャ（各テスト共通の部品）
// ---------------------------------------------------------------------------

// 【補足】テスト用のサブエージェント定義（LocalAgentDefinition）を作る。overrides で一部だけ上書きできる。
// `Partial<T>` は全プロパティを省略可能にした型。
function makeDefinition(
  overrides?: Partial<LocalAgentDefinition>,
): LocalAgentDefinition {
  return {
    kind: 'local',
    name: 'test-subagent',
    description: 'A test subagent',
    inputConfig: {
      inputSchema: { type: 'object', properties: {} },
    },
    modelConfig: { model: 'test', generateContentConfig: {} },
    runConfig: { maxTimeMinutes: 1 },
    promptConfig: { systemPrompt: 'test system' },
    ...overrides,
  };
}

// 【補足】runSubagent に渡す親側の実行コンテキスト（AgentLoopContext）のモック。
// - mode: 権限モード（default / plan / auto など）。setPermissionMode で書き換え可能にしてある
// - reasoningEffort: 親モデルの既定の推論強度。getModelConfig と select の結果に反映される
// - getCacheSafeQuerySnapshot: 親の直近クエリのスナップショット（親モデル 'parent-model' の選択を含む）
function makeMockContext(
  mode: PermissionMode = 'default',
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max',
): AgentLoopContext {
  let currentMode = mode;
  const parentResolution = testModelResolution('parent-model');

  return {
    getCacheSafeQuerySnapshot: () => ({
      model: parentResolution.model.key,
      modelResolution: parentResolution,
      forkContextMessages: [],
      toolSchemas: [],
    }),
    config: {
      ...testRequestConfig(),
      hasModelProviderManager: () => true,
      getModelProviderManager: () => ({
        getModelConfig: vi.fn(() => ({
          reasoning: { effort: reasoningEffort },
        })),
        getModel: async (key: string) => testModelResolution(key).model,
        select: fixedSelection(
          testModelResolution('gemini-2.0-flash', { reasoningEffort }),
        ).resolve,
      }),
      getTargetDir: () => '/workspace/project',
      getPermissionMode: vi.fn(() => currentMode),
      setPermissionMode: vi.fn((m: PermissionMode) => {
        currentMode = m;
      }),
      // The session permission manager owns the classifier; runSubagent releases the
      // execution's auto-mode denial bucket through it on the way in and out.
      // セッションの権限マネージャーが分類器（classifier）を持っている。runSubagent は開始時と終了時に、
      // この実行用の auto モード拒否バケット（denial bucket）をこれを通じて解放する。
      permission: { releaseAutoClassifier: vi.fn() },
    },
  } as unknown as AgentLoopContext;
}

// 【補足】子エージェント用ツールレジストリのモック（ツールなし）。
function makeMockToolRegistry(): ToolRegistry {
  return {
    getSchema: vi.fn(() => []),
    execute: vi.fn(),
  } as unknown as ToolRegistry;
}

// 【補足】runSubagent() の引数一式を既定値で作る。各テストは必要な項目だけ overrides で差し替える。
function makeParams(overrides?: Partial<RunSubagentParams>): RunSubagentParams {
  return {
    definition: makeDefinition(),
    agentId: 'atest-subagent-abc123',
    prompt: 'Do the task',
    systemPrompt: systemPromptFromText('You are a subagent.'),
    model: 'gemini-2.0-flash',
    promptId: 'test-prompt-123',
    sessionId: 'root-session-123',
    context: makeMockContext(),
    toolRegistry: makeMockToolRegistry(),
    forkContext: new SubagentForkContext(),
    maxTurns: 10,
    ...overrides,
  };
}

// 【補足】サブエージェントの会話記録（sidechain = 親会話とは別系統の JSONL）を書き込むライターのモック。
// 戻り値は最後に書いたメッセージの uuid（次回書き込みの親 uuid として使われる）。
function makeMockTranscriptWriter(): TranscriptWriterHandle {
  return {
    recordSidechainMessages: vi
      .fn()
      .mockImplementation(async (messages: QueryEvent[]) => {
        const last = messages.at(-1) as { uuid?: string } | undefined;
        return last?.uuid ?? null;
      }),
  } as unknown as TranscriptWriterHandle;
}

// 【補足】query に渡されたモデル設定の上書き（querySelection.config）を取り出す。無ければテストを失敗させる。
// エラーメッセージ（中国語）は「テストのリクエストにモデル設定の上書きがない」の意。
function requestOverrides(params: (typeof mockQueryCalls)[number]) {
  const config = params.querySelection?.config;
  if (!config) throw new Error('测试请求缺少模型配置覆盖');
  return config;
}

// 【補足】書き込みが EPERM（権限なし）で失敗するトランスクリプトレコーダーを作る。
// 記録失敗時に onUnavailable が呼ばれ、サブエージェント自体は止まらないことを検証するテストで使う。
async function makeAccessDeniedTranscriptRecorder() {
  const rawWriter = {
    filePath: '/tmp/subagents/agent-atest-subagent-abc123.jsonl',
    recordSidechainMessages: vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('operation not permitted'), { code: 'EPERM' }),
      ),
    close: vi.fn(async () => undefined),
  } as unknown as TranscriptWriterHandle;
  const onUnavailable = vi.fn();
  const config = {
    getTranscriptStore: () => ({
      acquireSubagentWriter: vi.fn(async () => rawWriter),
    }),
    getProjectRoot: () => '/workspace/project',
    getSessionArtifactProjectRoot: () => '/workspace/project',
    getActiveSessionTranscriptPath: () => '/tmp/root-session-123.jsonl',
    getSessionId: () => 'root-session-123',
    getTargetDir: () => '/workspace/project',
  } as unknown as Config;
  const recorder = await createSubagentTranscriptRecorder(
    config,
    'atest-subagent-abc123',
    'task-1',
    onUnavailable,
  );
  return { recorder, rawWriter, onUnavailable };
}

// ---------------------------------------------------------------------------
// Tests
// テスト本体
// ---------------------------------------------------------------------------

// 【補足】各テスト前にモックの呼び出し履歴と記録配列をリセットし、テスト間の干渉を防ぐ。
describe('runSubagent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQueryCalls.length = 0;
    mockCustomContextStores.length = 0;
    mockCompressionConstructor.mockClear();
  });

  // ── CompressionPipeline ──
  // 【補足】以下、生成時の依存（圧縮パイプライン・添付・customContext・Workflow 情報）とモデル選択の受け渡しを検証する。

  // 【補足】Skill などから直接 runSubagent を呼んだ場合でも、環境情報の添付（作業ディレクトリ等）を
  // 生成できる attachmentCtx が作られることを確認する。runWithCwdOverride で cwd を worktree に変えると、
  // その cwd がサブエージェントの作業ディレクトリとして使われることも検証する。
  it('creates environment-capable attachment state for direct Skill/internal callers', async () => {
    const params = makeParams();
    Object.assign(params.context.config, {
      getWorkspaceContext: () => ({
        getDirectories: () => ['/workspace/project'],
      }),
    });
    await runWithCwdOverride('/workspace/agent-worktree', async () => {
      await runSubagent(params);
      const { attachmentCtx } = mockQueryCalls[0] as {
        attachmentCtx: AttachmentToolUseContext;
      };
      expect(attachmentCtx).toMatchObject({
        agentId: params.agentId,
        cwd: '/workspace/agent-worktree',
        isMainAgent: false,
        config: params.context.config,
      });
      const attachments = await getEnvironmentAttachments(attachmentCtx);
      expect(attachments).toHaveLength(1);
      expect(attachments[0].snapshot.workingDirectory).toBe(
        '/workspace/agent-worktree',
      );
      expect(attachments[0].changes).toBeUndefined();
    });
  });

  it.each([undefined, true])(
    // 【補足】定義の omitGitStatus（git status 情報をプロンプトに含めない設定）がそのまま query に渡ること。
    'forwards the definition Git omission switch (%s) to query',
    async (omitGitStatus) => {
      const params = makeParams();
      params.definition = { ...params.definition, omitGitStatus };
      await runSubagent(params);
      expect(mockQueryCalls[0]).toMatchObject({
        agentType: params.definition.name,
        omitGitStatus,
      });
    },
  );

  // 【補足】圧縮パイプラインがサブエージェント用（target='subagent'）かつ promptId / agentId 単位で作られること。
  it('should create CompressionPipeline with target=subagent', async () => {
    const params = makeParams({ promptId: 'sub-prompt-42' });
    const manager = params.context.config.getModelProviderManager();
    vi.spyOn(params.context.config, 'getModelProviderManager').mockReturnValue(
      manager,
    );
    await runSubagent(params);

    expect(mockCompressionConstructor).toHaveBeenCalledExactlyOnceWith({
      target: 'subagent',
      sessionScopeId: 'sub-prompt-42',
      agentId: 'atest-subagent-abc123',
      modelProviderManager: params.context.config.getModelProviderManager(),
    });
  });

  // 【補足】引数の customContext が query 実行中に有効になり、しかも凍結（Object.freeze）されていること。
  it('runs the subagent query inside the supplied customContext snapshot', async () => {
    await runSubagent(makeParams({ customContext: { tenant: 'subagent' } }));

    const observed = mockCustomContextStores.at(-1);
    expect(observed).toEqual({ tenant: 'subagent' });
    expect(Object.isFrozen(observed)).toBe(true);
  });

  // 【補足】指定が無ければ親の customContext（AsyncLocalStorage の現在値）を引き継ぐこと。
  it('inherits the parent customContext when the subagent has none', async () => {
    await customContextContext.run({ tenant: 'parent' }, () =>
      runSubagent(makeParams()),
    );

    expect(mockCustomContextStores.at(-1)).toEqual({ tenant: 'parent' });
    expect(
      (mockQueryCalls.at(-1) as { customContext?: unknown } | undefined)
        ?.customContext,
    ).toEqual({ tenant: 'parent' });
  });

  // 【補足】Workflow から起動された場合、実行 ID・フェーズ・試行回数などの相関情報が query に渡ること
  // （テレメトリーや再試行の追跡に使われる）。
  it('passes complete Workflow attempt correlation to query', async () => {
    await runSubagent(
      makeParams({
        schedulerContext: {
          internalExecutionOwner: {
            kind: 'workflow-agent',
            workflowRunId: 'wf_run',
            workflowExecutionId: 'wf-execution',
            workflowTaskId: 'workflow-tool-call',
            workflowAgentIndex: 2,
            workflowPhaseIndex: 3,
            workflowAttempt: 4,
            suppressMainSessionNotification: true,
            disableShellAutoBackground: true,
          },
        } as AgentLoopContext,
      }),
    );

    expect(mockQueryCalls[0]).toMatchObject({
      isWorkflowAgent: {
        workflowRunId: 'wf_run',
        workflowExecutionId: 'wf-execution',
        workflowAgentIndex: 2,
        workflowPhaseIndex: 3,
        workflowAttempt: 4,
      },
    });
  });

  // 【補足】テスト名の訳: 「サブエージェントのモデルがカタログに無い場合は解決を後回しにし、query に入る前にカタログ参照や select を呼ばない」。
  // 未登録モデル名でもキーだけ渡し、親モデルの既定 effort（'high'）を設定に載せる。実際の解決は query 側に任せる。
  it('子代理缺失模型延后兑换，进入 query 前不调用目录或 select', async () => {
    const context = makeMockContext('default', 'high');
    const manager = {
      getModelConfig: vi.fn(() => ({ reasoning: { effort: 'high' as const } })),
      getModel: vi.fn(async () => undefined),
      select: vi.fn(),
    };
    vi.spyOn(context.config, 'getModelProviderManager').mockReturnValue(
      manager as never,
    );
    await runSubagent(makeParams({ context, model: 'not-yet-listed' }));
    expect(mockQueryCalls[0]).toMatchObject({
      querySelection: {
        key: 'not-yet-listed',
        config: { reasoning: { effort: 'high' } },
      },
      isSubagent: true,
      agentId: 'atest-subagent-abc123',
      agentType: 'test-subagent',
    });
    expect(manager.getModelConfig).toHaveBeenCalledExactlyOnceWith(
      context.getCacheSafeQuerySnapshot?.()?.modelResolution.model,
    );
    expect(manager.getModel).not.toHaveBeenCalled();
    expect(manager.select).not.toHaveBeenCalled();
  });

  // 【補足】テスト名の訳: 「モデルが無く、親の選択も揃っていない場合は、事前に既定設定もカタログも問い合わせない」。
  it('子代理缺失模型且无完整父选择时不提前查询偏好或目录', async () => {
    const context: AgentLoopContext = {
      ...makeMockContext('default', 'high'),
      getCacheSafeQuerySnapshot: () => null,
    };
    const manager = {
      getModelConfig: vi.fn(),
      getModel: vi.fn(async () => undefined),
      select: vi.fn(),
    };
    vi.spyOn(context.config, 'getModelProviderManager').mockReturnValue(
      manager as never,
    );

    await runSubagent(makeParams({ context, model: 'not-yet-listed' }));

    expect(mockQueryCalls[0].querySelection).toMatchObject({
      key: 'not-yet-listed',
    });
    expect(
      mockQueryCalls[0].querySelection?.config?.reasoning?.effort,
    ).toBeUndefined();
    expect(manager.getModelConfig).not.toHaveBeenCalled();
    expect(manager.getModel).not.toHaveBeenCalled();
    expect(manager.select).not.toHaveBeenCalled();
  });

  // 【補足】テスト名の訳: 「引数で渡された親の選択はコンテキストのスナップショットより優先され、純粋な継承では上書きを渡さない」。
  // 親と同じモデルを使うだけなら querySelection は undefined になり、parentSelection がそのまま渡る。
  it('传入的父选择优先于上下文快照，纯继承不再传覆盖', async () => {
    const parentSelection = testModelResolution('same-key', {
      reasoningEffort: 'low',
    });
    Object.assign(parentSelection, {
      model: { ...parentSelection.model, source: 'custom-owner' },
    });
    await runSubagent(makeParams({ model: 'same-key', parentSelection }));
    expect(mockQueryCalls[0].querySelection).toBeUndefined();
    expect(mockQueryCalls[0].parentSelection).toBe(parentSelection);
    expect(mockQueryCalls[0].parentSelection?.config.reasoning?.effort).toBe(
      'low',
    );
    expect(mockQueryCalls[0]).not.toHaveProperty('modelResolution');
    expect(mockQueryCalls[0].compactSelection).toBeUndefined();
  });

  it.each(['parent-model', 'child-model'])(
    // 【補足】テスト名の訳: 「直接呼び出しでも親の選択を保持し、独立した別モデル %s のときだけ上書きを渡す」。
    '直接调用保留父选择，只有独立目标模型 %s 传覆盖',
    async (model) => {
      const context = makeMockContext('default', 'high');
      const parent = context.getCacheSafeQuerySnapshot!()!.modelResolution;
      await runSubagent(makeParams({ context, model }));
      const options = mockQueryCalls[0];
      expect(options.parentSelection).toBe(parent);
      expect(options.querySelection).toEqual(
        model === parent.model.key
          ? undefined
          : {
              key: model,
              config: { reasoning: { effort: 'high' } },
            },
      );
      expect(options).not.toHaveProperty('modelResolution');
      expect(options.compactSelection).toBeUndefined();
    },
  );

  it.each([undefined, 'low'] as const)(
    // 【補足】親と同じモデルでも temperature などの生成設定を定義した場合は、キーを付けずに config だけを渡す。
    'parent model plus generation overrides only forwards explicit config, effort=%s',
    async (effort) => {
      const parentSelection = testModelResolution('parent-model', {
        reasoningEffort: 'high',
      });
      await runSubagent(
        makeParams({
          model: 'parent-model',
          parentSelection,
          definition: makeDefinition({
            modelConfig: {
              model: 'inherit',
              generateContentConfig: { temperature: 0.2, maxOutputTokens: 456 },
            },
            ...(effort
              ? {
                  [RESOLVED_AGENT_REASONING]: {
                    reasoningEffort: effort,
                    thinkingBudget: 1024,
                  },
                }
              : {}),
          }),
        }),
      );
      const params = mockQueryCalls[0];
      expect(params.parentSelection).toBe(parentSelection);
      expect(params.querySelection).toEqual({
        config: {
          reasoning: effort ? { effort } : {},
          sampling: { temperature: 0.2 },
          context: { maxOutputTokens: 456 },
        },
      });
    },
  );

  // 【補足】思考予算（thinkingBudget）だけを宣言した場合は継承扱いにせず、モデルキーを明示し effort は付けない。
  it('same parent model still preserves explicit Agent generation and thinking requirements', async () => {
    const parentSelection = testModelResolution('parent-model', {
      reasoningEffort: 'high',
    });
    await runSubagent(
      makeParams({
        model: 'parent-model',
        parentSelection,
        definition: makeDefinition({
          modelConfig: {
            model: 'inherit',
            generateContentConfig: { temperature: 0.2 },
          },
          [RESOLVED_AGENT_REASONING]: {
            thinkingBudget: 1024,
            reasoningEffort: undefined,
          },
        }),
      }),
    );
    expect(mockQueryCalls[0].querySelection).toMatchObject({
      key: 'parent-model',
      config: { sampling: { temperature: 0.2 } },
    });
    expect(
      mockQueryCalls[0].querySelection?.config?.reasoning?.effort,
    ).toBeUndefined();
  });

  // 【補足】最初のプロンプトに isDelegatedTask を付ける。auto モードの権限判定で「委任されたタスク」として扱うため。
  it('marks the seed prompt as a delegated task for auto mode', async () => {
    await runSubagent(makeParams());

    expect(
      (mockQueryCalls[0] as { userMessage?: unknown }).userMessage,
    ).toEqual({ isDelegatedTask: true });
  });

  // ── reasoning effort ──
  // 【補足】以下、推論強度（reasoning effort）の決定規則: 定義の値 → 親セッションの値 → 未設定、の優先順位を検証する。

  // 【補足】どちらにも effort が無ければ未設定のまま。旧 API のプロパティ（thinkingBudget 等）も渡さない。
  it('should leave reasoning unset when neither subagent nor parent defines effort', async () => {
    await runSubagent(makeParams());

    expect(mockQueryCalls).toHaveLength(1);
    const queryParams = mockQueryCalls[0];
    expect(queryParams).not.toHaveProperty('thinkingBudget');
    expect(
      requestOverrides(mockQueryCalls[0]).reasoning?.effort,
    ).toBeUndefined();
    expect(queryParams).not.toHaveProperty('reasoningEffortIsOverride');
    expect(queryParams).not.toHaveProperty('generationPolicy');
    expect(requestOverrides(mockQueryCalls[0]).sampling).toBeUndefined();
  });

  // 【補足】定義に effort が無ければ親セッションの 'high' を継承する。
  it('should inherit the parent session effort when the subagent does not define one', async () => {
    await runSubagent(
      makeParams({
        context: makeMockContext('default', 'high'),
      }),
    );

    const queryParams = mockQueryCalls[0];
    expect(queryParams).not.toHaveProperty('thinkingBudget');
    expect(requestOverrides(mockQueryCalls[0]).reasoning?.effort).toBe('high');
    expect(queryParams).not.toHaveProperty('reasoningEffortIsOverride');
    expect(queryParams).not.toHaveProperty('generationPolicy');
    expect(requestOverrides(mockQueryCalls[0]).sampling).toBeUndefined();
  });

  // 【補足】親が明示的に 'none'（推論オフ）なら、それも継承する（undefined と区別する）。
  it('should inherit an explicitly disabled parent session effort', async () => {
    await runSubagent(
      makeParams({
        context: makeMockContext('default', 'none'),
      }),
    );

    const queryParams = mockQueryCalls[0];
    expect(requestOverrides(mockQueryCalls[0]).reasoning?.effort).toBe('none');
    expect(queryParams).not.toHaveProperty('reasoningEffortIsOverride');
    expect(queryParams).not.toHaveProperty('generationPolicy');
    expect(requestOverrides(mockQueryCalls[0]).sampling).toBeUndefined();
  });

  // 【補足】定義側で推論オフ（'none'）を明示した場合もそのまま渡る。
  it('should preserve an explicitly disabled subagent effort', async () => {
    await runSubagent(
      makeParams({
        definition: makeDefinition({
          effort: 'none',
          [RESOLVED_AGENT_REASONING]: {
            thinkingBudget: 0,
            reasoningEffort: 'none',
          },
        }),
      }),
    );

    const queryParams = mockQueryCalls[0];
    expect(queryParams).not.toHaveProperty('thinkingBudget');
    expect(requestOverrides(mockQueryCalls[0]).reasoning?.effort).toBe('none');
    expect(queryParams).not.toHaveProperty('reasoningEffortIsOverride');
    expect(queryParams).not.toHaveProperty('generationPolicy');
    expect(requestOverrides(mockQueryCalls[0]).sampling).toBeUndefined();
  });

  it.each([true, false])(
    // 【補足】完全な親の選択（parentSelection）が渡されると、effort やコンテキストウィンドウはそこから引き継がれる。
    // inheritParentReasoning=false のときはモデルキーだけ明示し、effort の上書きは付けない。
    'honors complete inherited effort with inheritParentReasoning=%s',
    async (inheritParentReasoning) => {
      const context = makeMockContext('default', 'low');
      const parentSelection = testModelResolution('gemini-2.0-flash', {
        reasoningEffort: 'high',
        contextWindow: 128_000,
      });
      await runSubagent(
        makeParams({ context, parentSelection, inheritParentReasoning }),
      );
      const params = mockQueryCalls[0];
      expect(params.querySelection?.config?.reasoning?.effort).toBeUndefined();
      if (inheritParentReasoning) expect(params.querySelection).toBeUndefined();
      else expect(params.querySelection?.key).toBe(parentSelection.model.key);
      expect(params.parentSelection).toBe(parentSelection);
      expect(params.parentSelection?.config.reasoning?.effort).toBe('high');
      expect(params.parentSelection?.config.context?.contextWindow).toBe(
        128_000,
      );
    },
  );

  // 【補足】レジストリが解決済みの effort（RESOLVED_AGENT_REASONING）を優先し、定義の生値（effort: 'low'）で再解決しない。
  it('should pass registry-resolved effort to query without re-resolving it', async () => {
    await runSubagent(
      makeParams({
        context: makeMockContext('default', 'low'),
        definition: makeDefinition({
          effort: 'low',
          [RESOLVED_AGENT_REASONING]: {
            thinkingBudget: 16384,
            reasoningEffort: 'high',
          },
          modelConfig: {
            model: 'test',
            generateContentConfig: {
              thinkingConfig: { thinkingBudget: 16384 },
            },
          },
        }),
      }),
    );

    const queryParams = mockQueryCalls[0];
    expect(queryParams).not.toHaveProperty('thinkingBudget');
    expect(requestOverrides(mockQueryCalls[0]).reasoning?.effort).toBe('high');
    expect(queryParams).not.toHaveProperty('reasoningEffortIsOverride');
  });

  it.each([0, 0.2])(
    // 【補足】temperature=0 のような falsy 値も落とさず渡すこと（`||` で既定値に置き換えるバグの回帰防止）。
    'should preserve explicit agent temperature %s and other sampling overrides',
    async (temperature) => {
      await runSubagent(
        makeParams({
          definition: makeDefinition({
            modelConfig: {
              model: 'test',
              generateContentConfig: {
                temperature,
                topP: 0.8,
                topK: 40,
                maxOutputTokens: 8192,
              },
            },
          }),
        }),
      );

      expect(requestOverrides(mockQueryCalls[0])).toMatchObject({
        sampling: { temperature, topP: 0.8, topK: 40 },
        context: { maxOutputTokens: 8192 },
      });
    },
  );

  // 【補足】予算だけ指定（effort 未解決）の場合は親の effort を継承しない。
  it('should not inherit parent effort when the subagent has an explicit budget without a resolved effort', async () => {
    await runSubagent(
      makeParams({
        context: makeMockContext('default', 'high'),
        definition: makeDefinition({
          [RESOLVED_AGENT_REASONING]: {
            thinkingBudget: -1,
          },
        }),
      }),
    );

    const queryParams = mockQueryCalls[0];
    expect(queryParams).not.toHaveProperty('thinkingBudget');
    expect(
      requestOverrides(mockQueryCalls[0]).reasoning?.effort,
    ).toBeUndefined();
    expect(queryParams).not.toHaveProperty('reasoningEffortIsOverride');
    expect(queryParams).not.toHaveProperty('generationPolicy');
    expect(requestOverrides(mockQueryCalls[0]).sampling).toBeUndefined();
  });

  // ── Basic query() parameters ──
  // 【補足】以下、query() に渡す基本パラメータと、fork 用アクセサー・エージェント一覧添付を検証する。

  // 【補足】プロンプト・事前コンテキスト・システムプロンプト・最大ターン数・ID 類がそのまま渡り、
  // モデルは model ではなく querySelection.key として渡ることを確認する。
  it('should pass prompt, model, systemPrompt, maxTurns to query()', async () => {
    const contextMessages = [
      {
        type: 'user',
        uuid: 'context-message',
        timestamp: '2026-01-01T00:00:00.000Z',
        isMeta: true,
        message: { role: 'user', content: 'preloaded context' },
      } satisfies Message,
    ];
    const params = makeParams({
      prompt: 'Analyze this code',
      contextMessages,
      model: 'gemini-pro',
      systemPrompt: systemPromptFromText('You are a code reviewer.'),
      maxTurns: 5,
      promptId: 'pid-99',
    });

    await runSubagent(params);

    expect(mockQueryCalls).toHaveLength(1);
    const queryParams = mockQueryCalls[0];
    expect(queryParams['prompt']).toBe('Analyze this code');
    expect(queryParams['messages']).toBe(contextMessages);
    expect(queryParams['sessionId']).toBe('root-session-123');
    expect(queryParams).not.toHaveProperty('model');
    expect(queryParams['systemPrompt']).toEqual(
      systemPromptFromText('You are a code reviewer.'),
    );
    expect(queryParams['maxTurns']).toBe(5);
    expect(queryParams['promptId']).toBe('pid-99');
    expect(mockQueryCalls[0].querySelection).toMatchObject({
      key: 'gemini-pro',
    });
    expect(mockQueryCalls[0]).not.toHaveProperty('modelSelection');
    expect(queryParams['isSubagent']).toBe(true);
    expect(queryParams['agentId']).toBe('atest-subagent-abc123');
    expect(queryParams['agentType']).toBe('test-subagent');
  });

  // 【補足】子エージェントの最初の入力に「利用可能なエージェント一覧」（agent_listing_delta 添付）を載せる。
  // 一覧はレジストリ全体ではなく、子の Agent ツールでポリシーにより許可されたもの（Explore のみ）に絞られる。
  it('seeds the fresh agent with its policy-filtered agent listing', async () => {
    const context = makeMockContext();
    Object.assign(context.config, {
      getAgentRegistry: () => ({
        getDefinition: () => undefined,
        getAllDefinitions: () => [
          { name: 'Explore', description: 'Search the codebase' },
          { name: 'Plan', description: 'Design an implementation' },
        ],
      }),
    });
    const agentTool = {
      getAvailableAgentListing: () => [
        { name: 'Explore', description: 'Search the codebase' },
      ],
      isAgentTypeAvailable: (name: string) => name === 'Explore',
    };
    const childToolRegistry = {
      hasToolEnabled: (name: string) => name === 'Agent',
      getTool: (name: string) => (name === 'Agent' ? agentTool : undefined),
    };
    const schedulerContext = {
      toolRegistry: childToolRegistry,
    } as unknown as AgentLoopContext;
    const attachmentCtx = createAttachmentContext('/workspace/project');

    await runSubagent(makeParams({ context, schedulerContext, attachmentCtx }));

    const queryParams = mockQueryCalls[0];
    expect(queryParams['attachmentToolRegistry']).toBe(childToolRegistry);
    expect(queryParams['initialInputAttachments']).toEqual([
      expect.objectContaining({
        type: 'attachment',
        attachment: expect.objectContaining({
          type: 'agent_listing_delta',
          addedTypes: ['Explore'],
          removedTypes: [],
          isInitial: true,
        }),
      }),
    ]);
    expect(attachmentCtx.announcedAgentTypes).toEqual(new Set(['Explore']));
  });

  // 【補足】子エージェントがさらに fork（自分の会話を複製した分岐）を作るとき、参照する会話履歴・システムプロンプト・
  // ツールスキーマが「子自身の」最新状態になることを検証する。query 実行中のイベントやスナップショットが
  // SubagentForkContext に反映されているかを、ツール実行中に相当するタイミングで観測する。
  it('binds nested fork accessors to the fresh agent query state', async () => {
    const contextMessage = {
      type: 'user',
      uuid: 'child-context',
      timestamp: '2026-01-01T00:00:01.000Z',
      isMeta: true,
      message: { role: 'user', content: 'child context' },
    } satisfies Message;
    const childUser = {
      type: 'user',
      uuid: 'child-user',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: { role: 'user', content: 'child task' },
    } satisfies Message;
    const childAssistant = {
      type: 'assistant',
      uuid: 'child-assistant',
      timestamp: '2026-01-01T00:00:03.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'delegating' }],
      },
    } as unknown as Message;
    // Mirrors buildSubagentRegistries: the child context delegates its fork
    // accessors to the holder, so seeding the holder is what nested forks see.
    // buildSubagentRegistries と同じ構成: 子コンテキストは fork 用アクセサーをこのホルダーに委譲するので、
    // ホルダーに値を入れたものが、入れ子の fork から見える内容になる。
    const forkContext = new SubagentForkContext();
    const schedulerContext = {
      getConversationMessages: forkContext.getConversationMessages,
      stripThoughtsFromConversationHistory:
        forkContext.stripThoughtsFromConversationHistory,
      getSystemPrompt: forkContext.getSystemPrompt,
      getParentToolSchemas: forkContext.getParentToolSchemas,
      getCacheSafeQuerySnapshot: forkContext.getCacheSafeQuerySnapshot,
    } as unknown as AgentLoopContext;
    const initialToolSchemas = [{ name: 'ChildTool' }];
    const resolvedToolSchemas = [{ name: 'ResolvedChildTool' }];
    const toolRegistry = {
      ...makeMockToolRegistry(),
      getSchema: vi.fn(() => initialToolSchemas),
    } as unknown as ToolRegistry;
    const childSystemPrompt = [
      { type: 'text', text: 'stable child instructions' },
      { type: 'text', text: 'dynamic child context' },
    ] as const;
    const snapshot = {
      systemPrompt: childSystemPrompt,
      forkContextMessages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'wire child history' }],
        },
      ],
      model: 'resolved-child-model',
      toolSchemas: resolvedToolSchemas,
    };
    let observedDuringToolExecution:
      | {
          messages: readonly Message[];
          systemPrompt: import('../prompts/types.js').SystemPrompt | undefined;
          toolSchemas: unknown;
          snapshot: unknown;
        }
      | undefined;

    const { query } = await import('../core/agent-loop.js');
    // 【補足】この 1 回だけ query の挙動を差し替える。開始時点では事前コンテキストのみが見え、
    // イベント yield と onCacheSafeSnapshot 通知の後に、観測値を observedDuringToolExecution に保存する。
    vi.mocked(query).mockImplementationOnce(((params: {
      onCacheSafeSnapshot?: (value: typeof snapshot) => void;
    }) => {
      expect(schedulerContext.getConversationMessages()).toEqual([
        contextMessage,
      ]);
      expect(schedulerContext.getSystemPrompt?.()).toEqual(childSystemPrompt);
      expect(schedulerContext.getParentToolSchemas?.()).toBeUndefined();

      return (async function* () {
        yield childUser;
        yield childAssistant;
        params.onCacheSafeSnapshot?.(snapshot);
        observedDuringToolExecution = {
          messages: schedulerContext.getConversationMessages(),
          systemPrompt: schedulerContext.getSystemPrompt?.(),
          toolSchemas: schedulerContext.getParentToolSchemas?.(),
          snapshot: schedulerContext.getCacheSafeQuerySnapshot?.(),
        };
        return {
          reason: 'end_turn' as const,
          numTurns: 1,
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            total_tokens: 2,
          } as unknown as NonNullableUsage,
          durationMs: 10,
        };
      })();
    }) as unknown as typeof query);

    await runSubagent(
      makeParams({
        contextMessages: [contextMessage],
        schedulerContext,
        forkContext,
        systemPrompt: childSystemPrompt,
        toolRegistry,
      }),
    );

    expect(
      observedDuringToolExecution?.messages.map((message) => message.uuid),
    ).toEqual(['child-context', 'child-user', 'child-assistant']);
    expect(observedDuringToolExecution?.messages[1]).toMatchObject({
      sessionId: 'root-session-123',
      uuid: 'child-user',
    });
    expect(observedDuringToolExecution?.systemPrompt).toBe(childSystemPrompt);
    expect(observedDuringToolExecution).toMatchObject({
      systemPrompt: childSystemPrompt,
      toolSchemas: resolvedToolSchemas,
      snapshot,
    });
  });

  // 【補足】会話圧縮（compaction）後の「再生メッセージ」（圧縮境界・要約・保存済み区間の再掲）の扱いを検証する。
  // query は圧縮後に、すでに記録済みのメッセージ（kept など）を再度 yield することがある。その場合:
  //   1. onEvent には転送するが isVisibleInTranscriptOnly（表示専用）印を付ける
  //   2. 戻り値 result.messages や fork 用の会話履歴に同じアシスタント発言を二重に入れない
  //   3. sidechain トランスクリプトにも重複して書かない（境界と添付 prefix は記録する）
  //   4. 元の history 配列を書き換えない（structuredClone した before と比較）
  // 二重登録されると、fork した子が同じ発言を 2 回見たり、トークンを無駄に消費したりする。
  it('keeps compaction replay out of nested fork history and sidechain writes while forwarding it', async () => {
    const kept = createAssistantMessage({
      messageId: 'kept-response',
      model: 'test-model',
      blocks: [
        { type: 'thinking', thinking: 'Inspecting', signature: '' },
        { type: 'text', text: 'Previous answer' },
        { type: 'tool_use', id: 'read-call', name: 'Read', input: {} },
      ],
    });
    const toolResult = createToolResultMessage(
      [
        {
          type: 'tool_result',
          tool_use_id: 'read-call',
          content: 'Read output',
          is_error: false,
        },
      ],
      kept.uuid,
    );
    const user = createUserMessage('Next task');
    const summary = createUserMessage('Summary', { isCompactSummary: true });
    const prefix = createAttachmentMessage(
      new EnvironmentAttachment({
        type: 'environment',
        snapshot: {
          workingDirectory: '/fixture',
          additionalWorkingDirectories: [],
          isWorktree: false,
          isGitRepo: false,
          platform: 'linux',
          shell: '/bin/sh',
          osVersion: 'test',
          architecture: 'x64',
          nodeVersion: 'v22.0.0',
        },
      }),
    );
    const boundary = createCompactBoundaryMessage({
      trigger: 'auto',
      preTokens: 10000,
      preservedSegment: {
        headUuid: kept.uuid,
        anchorUuid: prefix.uuid,
        tailUuid: user.uuid,
        messageUuids: [kept.uuid, toolResult.uuid, user.uuid],
      },
    });
    const history = [boundary, summary, prefix, kept, toolResult, user];
    const before = structuredClone(history);
    const fresh = createAssistantMessage({
      messageId: 'fresh-response',
      model: 'test-model',
      blocks: [{ type: 'text', text: 'New answer' }],
    });
    const { query } = await import('../core/agent-loop.js');
    vi.mocked(query).mockImplementationOnce(() =>
      fakeQuery([...getCompactionReplayMessages(history), fresh], {
        reason: 'end_turn',
        numTurns: 1,
        usage: cloneUsage(),
        durationMs: 1,
      }),
    );
    const receivedEvents: QueryEvent[] = [];
    const forkContext = new SubagentForkContext();
    const transcriptWriter = makeMockTranscriptWriter();
    const result = await runSubagent(
      makeParams({
        contextMessages: [kept],
        forkContext,
        transcriptWriter,
        parentToolUseId: 'parent-call',
        onEvent: (event) => receivedEvents.push(event),
      }),
    );

    expect(
      receivedEvents.find(
        (event) => event.type === 'assistant' && event.uuid === kept.uuid,
      ),
    ).toMatchObject({
      ...kept,
      isVisibleInTranscriptOnly: true,
      parent_tool_use_id: 'parent-call',
    });
    expect(result.messages.map((message) => message.uuid)).toEqual([
      summary.uuid,
      toolResult.uuid,
      user.uuid,
      fresh.uuid,
    ]);
    expect(result.textContent).toBe('New answer');
    expect(
      forkContext
        .getConversationMessages()
        .filter((message) => message.type === 'assistant')
        .map((message) => message.uuid),
    ).toEqual([kept.uuid, fresh.uuid]);
    const recorded = vi
      .mocked(transcriptWriter.recordSidechainMessages)
      .mock.calls.flatMap(([messages]) => messages);
    expect(
      recorded
        .filter((message) => message.type === 'assistant')
        .map((message) => message.uuid),
    ).toEqual([fresh.uuid]);
    expect(
      recorded.find((message) => message.uuid === boundary.uuid),
    ).toMatchObject(boundary);
    expect(
      recorded.find((message) => message.uuid === prefix.uuid),
    ).toMatchObject(prefix);
    expect(
      forkContext
        .getConversationMessages()
        .find((message) => message.uuid === prefix.uuid),
    ).toMatchObject(prefix);
    expect(
      result.messages.find((message) => message.uuid === toolResult.uuid),
    ).toMatchObject(toolResult);
    expect(
      result.messages.find((message) => message.uuid === user.uuid),
    ).toMatchObject(user);
    for (const message of forkContext.getConversationMessages()) {
      if (message.type === 'assistant')
        expect(message).not.toHaveProperty('isVisibleInTranscriptOnly');
    }
    expect(history).toEqual(before);
  });

  it.each([false, true])(
    // 【補足】SDK のモデルポリシーで別モデルに切り替わる場合、定義で明示した effort（'low'）だけが付いていき、
    // 明示しなければ親の 'high' が上書き設定として渡ることを確認する。
    'only an explicit agent effort follows an SDK model switch (explicit=%s)',
    async (explicit) => {
      const context = makeMockContext('default', 'high');
      Object.assign(context.config, {
        getModelPolicy: async () => ({ model: 'policy-subagent-model' }),
      });
      await runSubagent(
        makeParams({
          context,
          definition: makeDefinition(
            explicit
              ? {
                  [RESOLVED_AGENT_REASONING]: {
                    reasoningEffort: 'low',
                    thinkingBudget: 1024,
                  },
                }
              : {},
          ),
        }),
      );
      const params = mockQueryCalls[0];
      // SDK 重选由实际 query 执行；此处验证子任务只传显式覆盖意图。
      // SDK による再選択は実際の query 実行時に行われる。ここではサブタスクが明示的な上書きの意図だけを渡すことを検証する。
      expect(params.config).toBe(context.config);
      expect(params.isSubagent).toBe(true);
      expect(requestOverrides(params).reasoning?.effort).toBe(
        explicit ? 'low' : 'high',
      );
    },
  );

  // 【補足】ポリシーが設定されていても runSubagent 自身はポリシーを呼ばず（呼ぶのは query 側）、
  // config をそのまま渡してモデルキーだけ指定することを確認する。
  it('wraps the fixed subagent model with SDK policy when configured', async () => {
    const context = makeMockContext();
    const getModelPolicy = vi
      .fn()
      .mockResolvedValue({ model: 'policy-subagent-model' });
    Object.assign(context.config, {
      getModelPolicy,
    });

    await runSubagent(makeParams({ context }));

    const queryParams = mockQueryCalls[0];
    expect(queryParams['config']).toBe(context.config);
    expect(mockQueryCalls[0]).not.toHaveProperty('modelSelection');
    expect(mockQueryCalls[0].querySelection).toMatchObject({
      key: 'gemini-2.0-flash',
    });
    expect(context.config.getModelPolicy).toBe(getModelPolicy);
    expect(getModelPolicy).not.toHaveBeenCalled();
  });

  // skip: 现存失败
  // skip: 現在失敗しているテスト
  // 【補足】ポリシー取得の失敗を握りつぶして固定モデルで続行しないこと、を検証する予定のテスト。
  // 旧 API（modelRouter）を前提にしているため現在はスキップされている。
  it.skip('propagates SDK policy failures without bypassing the policy with a fixed model', async () => {
    const context = makeMockContext();
    const policyError = new Error('subagent policy unavailable');
    Object.assign(context.config, {
      getModelPolicy: vi.fn().mockRejectedValue(policyError),
    });

    await runSubagent(
      makeParams({
        context,
        model: 'fixed-subagent-model',
      }),
    );

    const queryParams = mockQueryCalls[0];
    const modelRouter = (queryParams as unknown as Record<string, unknown>)[
      'modelRouter'
    ] as {
      resolve: (ctx: Record<string, unknown>) => Promise<{ model: string }>;
    };
    await expect(
      modelRouter.resolve({
        purpose: 'task',
        history: [],
        sessionId: 'root-session-123',
        turnIndex: 0,
        isSubagent: true,
      }),
    ).rejects.toBe(policyError);
  });

  // 【補足】子のツールレジストリと中断シグナル（AbortSignal）がそのまま query に渡ること。
  // signal が渡らないと、ユーザーが中断（Esc 等）してもサブエージェントが止まらない。
  it('should pass toolRegistry and signal to query()', async () => {
    const toolRegistry = makeMockToolRegistry();
    const controller = new AbortController();
    const params = makeParams({
      toolRegistry,
      signal: controller.signal,
    });

    await runSubagent(params);

    const queryParams = mockQueryCalls[0];
    expect(queryParams['toolRegistry']).toBe(toolRegistry);
    expect(queryParams['signal']).toBe(controller.signal);
  });

  // ── Result collection ──
  // 【補足】以下、query が返したイベントから戻り値（メッセージ・本文・使用量・リクエスト ID・クレジット）を集計する処理の検証。

  // 【補足】メッセージはすべて集め、textContent はアシスタント発言のテキストブロックを連結したものになる。
  it('should collect assistant messages and text content', async () => {
    const assistantMsg: QueryEvent = {
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'Hello ' },
          { type: 'text', text: 'world' },
        ],
      },
    } as unknown as QueryEvent;

    const userMsg: QueryEvent = { type: 'user' } as unknown as QueryEvent;

    const { query } = await import('../core/agent-loop.js');
    vi.mocked(query).mockImplementationOnce(((_params: unknown) =>
      fakeQuery([assistantMsg, userMsg], {
        reason: 'end_turn',
        numTurns: 1,
        usage: {
          input_tokens: 20,
          output_tokens: 10,
          total_tokens: 30,
        } as unknown as NonNullableUsage,
        durationMs: 200,
      })) as unknown as typeof query);

    const result = await runSubagent(makeParams());

    expect(result.messages).toHaveLength(2);
    expect(result.textContent).toBe('Hello world');
  });

  // 【補足】トークン使用量は query の終了情報（Terminal.usage）をそのまま返す。
  it('should return terminal usage', async () => {
    const usage = {
      input_tokens: 100,
      output_tokens: 50,
      total_tokens: 150,
    } as unknown as NonNullableUsage;

    const { query } = await import('../core/agent-loop.js');
    vi.mocked(query).mockImplementationOnce(((_params: unknown) =>
      fakeQuery([], {
        reason: 'end_turn',
        numTurns: 2,
        usage,
        durationMs: 500,
      })) as unknown as typeof query);

    const result = await runSubagent(makeParams());

    expect(result.totalUsage).toBe(usage);
    expect(result.messages).toHaveLength(0);
    expect(result.textContent).toBe('');
  });

  // 【補足】onModelRequestFinished コールバックで通知された LLM リクエスト ID を、成否に関わらず順に集める（追跡・課金照合用）。
  it('should collect actual model request IDs without changing query execution', async () => {
    const { query } = await import('../core/agent-loop.js');
    vi.mocked(query).mockImplementationOnce(((params: {
      onModelRequestFinished?: (result: {
        requestId: string;
        model: string;
        success: boolean;
        attemptCount: number;
        retryCount: number;
      }) => void;
    }) => {
      params.onModelRequestFinished?.({
        requestId: 'request-1',
        model: 'test-model',
        success: true,
        attemptCount: 1,
        retryCount: 0,
      });
      params.onModelRequestFinished?.({
        requestId: 'request-2',
        model: 'test-model',
        success: false,
        attemptCount: 1,
        retryCount: 0,
      });
      return fakeQuery([], {
        reason: 'end_turn',
        numTurns: 2,
        usage: {
          input_tokens: 20,
          output_tokens: 10,
          total_tokens: 30,
        } as unknown as NonNullableUsage,
        durationMs: 200,
      });
    }) as unknown as typeof query);

    const result = await runSubagent(makeParams());

    expect(result.modelRequestIds).toEqual(['request-1', 'request-2']);
  });

  // 【補足】サーバーが usage に含めて返したクレジット（課金単位）を result.credits として報告する。
  it('should report server-returned credits from model requests', async () => {
    const { query } = await import('../core/agent-loop.js');
    vi.mocked(query).mockImplementationOnce(((params: {
      onModelRequestCompleted?: (completion: {
        requestId: string;
        model: string;
        ttftMs: number;
        durationMs: number;
        usage: NonNullableUsage;
        thinkingTokens: number;
        finishReason: string;
      }) => void;
    }) => {
      const usage = {
        input_tokens: 20,
        output_tokens: 10,
        total_tokens: 30,
        credits: 1.25,
        billable: true,
      } as unknown as NonNullableUsage;
      params.onModelRequestCompleted?.({
        requestId: 'request-with-credits',
        model: 'test-model',
        ttftMs: 10,
        durationMs: 100,
        usage,
        thinkingTokens: 0,
        finishReason: 'end_turn',
      });
      return fakeQuery([], {
        reason: 'end_turn',
        numTurns: 1,
        usage,
        durationMs: 100,
      });
    }) as unknown as typeof query);

    const result = await runSubagent(makeParams());

    expect(result.credits).toBe(1.25);
  });

  // ── onEvent callback ──
  // 【補足】以下、query のイベントを呼び出し元（UI・SDK）へ転送する onEvent の検証。

  // 【補足】すべてのイベントが順番どおり onEvent に渡ること。
  it('should invoke onEvent for each query event', async () => {
    const events: QueryEvent[] = [
      { type: 'assistant', message: { content: [] } } as unknown as QueryEvent,
      { type: 'user' } as unknown as QueryEvent,
    ];

    const { query } = await import('../core/agent-loop.js');
    vi.mocked(query).mockImplementationOnce(((_params: unknown) =>
      fakeQuery(events, {
        reason: 'end_turn',
        numTurns: 1,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          total_tokens: 2,
        } as unknown as NonNullableUsage,
        durationMs: 10,
      })) as unknown as typeof query);

    const receivedEvents: QueryEvent[] = [];
    await runSubagent(makeParams({ onEvent: (e) => receivedEvents.push(e) }));

    expect(receivedEvents).toHaveLength(2);
    expect(receivedEvents[0].type).toBe('assistant');
    expect(receivedEvents[1].type).toBe('user');
  });

  // 【補足】ストリーミング途中のイベントにも session_id と parent_tool_use_id（どの Agent ツール呼び出しの子か）を付けてから転送する。
  // これが無いと SDK 側で親子関係を辿れず、子の思考テキストが親の出力と混ざって表示される。
  it('stamps child stream events with session and parent tool use id before forwarding', async () => {
    const streamEvent: QueryEvent = {
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'child-thought' },
      },
    };

    const { query } = await import('../core/agent-loop.js');
    vi.mocked(query).mockImplementationOnce(((_params: unknown) =>
      fakeQuery([streamEvent], {
        reason: 'end_turn',
        numTurns: 1,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          total_tokens: 2,
        } as unknown as NonNullableUsage,
        durationMs: 10,
      })) as unknown as typeof query);

    const receivedEvents: QueryEvent[] = [];
    await runSubagent(
      makeParams({
        parentToolUseId: 'toolu-parent-1',
        onEvent: (event) => receivedEvents.push(event),
      }),
    );

    expect(receivedEvents).toHaveLength(1);
    expect(receivedEvents[0]).toMatchObject({
      type: 'stream_event',
      parent_tool_use_id: 'toolu-parent-1',
      session_id: 'root-session-123',
    });
  });

  // ── Permission mode: no custom mode ──
  // 【補足】以下、サブエージェントの権限モード（permissionMode）の決め方を検証する。
  // 現在の実装は共有 config の setPermissionMode を書き換えず、子のコンテキスト（schedulerContext.permissionContext）に
  // 「宣言されたモード（declaredMode）」として持たせる（ステートレスなモデル）。

  // 【補足】定義にモード指定が無ければ、セッション側のモードは一切触らない。
  it('should not change permission mode when definition has no permissionMode', async () => {
    const context = makeMockContext('default');
    const definition = makeDefinition(); // no permissionMode （permissionMode の指定なし）

    await runSubagent(makeParams({ definition, context }));

    expect(context.config.setPermissionMode).not.toHaveBeenCalled();
  });

  // ── Permission mode: custom mode stores declaredMode ──
  // 【補足】定義でモードを宣言した場合の扱い。

  // 【補足】宣言された acceptEdits が子のコンテキストに入り、セッションのモードは変わらないこと。
  it('should store parsed permission mode as declaredMode', async () => {
    const context = makeMockContext('default');
    const definition = makeDefinition({ permissionMode: 'acceptEdits' });
    const schedulerContext = {
      permission: { getPermissionMode: () => 'default' },
    } as unknown as AgentLoopContext;

    await runSubagent(makeParams({ definition, context, schedulerContext }));

    // acceptEdits is stored verbatim as declaredMode
    // acceptEdits はそのまま declaredMode として保存される
    expect(schedulerContext.permissionContext!()?.mode).toBe('acceptEdits');
    // No setPermissionMode call (stateless model)
    // setPermissionMode は呼ばれない（ステートレスなモデルのため）
    expect(context.config.setPermissionMode).not.toHaveBeenCalled();
  });

  // 【補足】スキルの fork 内で動くサブエージェントがモードを宣言しても、fork の狭い許可リストと
  // 「確認プロンプトを出さない（canPrompt: false）」設定は保持されること。
  it('keeps a caller fork policy when declaring the subagent mode', async () => {
    const context = makeMockContext('default');
    const definition = makeDefinition({ permissionMode: 'acceptEdits' });
    // A skill fork running a subagent: the context already carries the fork's
    // narrow allowlist and its refuse-to-ask handler.
    // サブエージェントを実行するスキル fork: コンテキストはすでに fork 用の狭い許可リスト（allowlist）と、
    // 確認を求めずに拒否するハンドラーを持っている。
    const schedulerContext = {
      permission: { getPermissionMode: () => 'default' },
      permissionContext: () => ({
        rules: { allow: { session: ['Read'] }, deny: {}, ask: {} },
        canPrompt: false,
      }),
    } as unknown as AgentLoopContext;

    await runSubagent(makeParams({ definition, context, schedulerContext }));

    const override = schedulerContext.permissionContext!();
    expect(override?.mode).toBe('acceptEdits');
    // Declaring a mode must not hand the nested agent the session's wider rules
    // or the ability to raise a prompt.
    // モードを宣言しても、入れ子のエージェントにセッションのより広いルールや確認プロンプトを出す能力を渡してはならない。
    expect(override?.rules?.allow.session).toEqual(['Read']);
    expect(override?.canPrompt).toBe(false);
  });

  // 【補足】セッションが yolo（全許可）でも、親 fork が default に固定されていれば、それを継承すること（権限昇格の防止）。
  it('resolves against the fork it runs inside, not the permissive session', async () => {
    // The session is wide open, but the fork pinned itself to Default with a
    // narrow allowlist. A nested agent must inherit that confinement rather
    // than the session's mode — otherwise declaring nothing would hand it Yolo.
    // セッションは全開だが、fork は自分を Default モードと狭い許可リストに固定している。入れ子のエージェントは
    // セッションのモードではなくその制限を引き継がなければならない。そうしないと、何も宣言しないだけで Yolo を渡してしまう。
    const context = makeMockContext('yolo');
    const definition = makeDefinition({});
    const schedulerContext = {
      permission: { getPermissionMode: () => 'yolo' },
      permissionContext: () => ({
        mode: 'default',
        rules: { allow: { session: ['Read'] }, deny: {}, ask: {} },
      }),
    } as unknown as AgentLoopContext;

    await runSubagent(makeParams({ definition, context, schedulerContext }));

    expect(schedulerContext.permissionContext!()?.mode).toBe('default');
  });

  // 【補足】モード未宣言のサブエージェントでは、子のコンテキストに親モードを固定値として書き込まないこと。
  it('does not pin a mode for an undeclared subagent, so mode switches stay visible to rechecks', async () => {
    // The component task freezes the override when the check starts. Pinning
    // the parent mode into it would make a later mode switch invisible to the
    // recheck, stranding the subagent's pending prompt. Leaving the mode out
    // keeps every check resolving against the live session mode.
    // コンポーネントのタスクは、権限チェック開始時に上書き値を凍結する。そこに親のモードを固定してしまうと、
    // 後からのモード切り替えが再チェックに見えなくなり、サブエージェントの保留中の確認プロンプトが取り残される。
    // モードを含めなければ、どのチェックも現在のセッションモードに対して解決される。
    const context = makeMockContext('default');
    const definition = makeDefinition(); // no permissionMode （permissionMode の指定なし）
    const schedulerContext = {
      permission: { getPermissionMode: () => 'default' },
    } as unknown as AgentLoopContext;

    await runSubagent(makeParams({ definition, context, schedulerContext }));

    const override = schedulerContext.permissionContext!();
    expect(override?.mode).toBeUndefined();
  });

  // 【補足】宣言済みモードも「呼び出し時点の親モード」と組み合わせて毎回解決し直すこと
  // （permissionContext は値ではなく関数なので、呼ぶたびに最新の親モードを読む）。
  it('re-resolves a declared mode against the parent live mode, so mode switches reach pending prompts', async () => {
    const context = makeMockContext('default');
    const definition = makeDefinition({ permissionMode: 'acceptEdits' });
    let parentMode: 'default' | 'yolo' = 'default';
    const schedulerContext = {
      permission: { getPermissionMode: () => parentMode },
    } as unknown as AgentLoopContext;

    await runSubagent(makeParams({ definition, context, schedulerContext }));

    // Parent default: the declaration applies.
    // 親が default のとき: 宣言（acceptEdits）が適用される。
    expect(schedulerContext.permissionContext!()?.mode).toBe('acceptEdits');
    // Parent switches to yolo: yolo always wins over a declaration, and the
    // resolution must see the switch — a frozen value would strand a pending
    // prompt.
    // 親が yolo に切り替わったとき: yolo は常に宣言より優先され、解決処理はその切り替えを見なければならない。
    // 値を凍結していると保留中の確認プロンプトが取り残される。
    parentMode = 'yolo';
    expect(schedulerContext.permissionContext!()?.mode).toBe('yolo');
  });

  // 【補足】auto モード（分類器による自動許可判定）も宣言どおり保存される。
  it('should store auto as declaredMode', async () => {
    const context = makeMockContext('default');
    const definition = makeDefinition({ permissionMode: 'auto' });
    const schedulerContext = {
      permission: { getPermissionMode: () => 'default' },
    } as unknown as AgentLoopContext;

    await runSubagent(makeParams({ definition, context, schedulerContext }));

    expect(schedulerContext.permissionContext!()?.mode).toBe('auto');
    expect(context.config.setPermissionMode).not.toHaveBeenCalled();
  });

  // 【補足】自動メモリ抽出（querySource='auto_memory'）などの内部エージェント向けオプションの組み合わせを検証する:
  // 圧縮を無効にすれば CompressionPipeline を作らず、親の推論設定も継承しない（effort 未設定）。
  it('supports isolated internal-agent mode, no compression, and no parent reasoning', async () => {
    const context = makeMockContext('acceptEdits', 'high');
    const definition = makeDefinition({ permissionMode: 'auto' });
    const schedulerContext = {
      permission: { getPermissionMode: () => 'default' },
    } as unknown as AgentLoopContext;

    await runSubagent(
      makeParams({
        definition,
        context,
        schedulerContext,
        disableCompression: true,
        inheritParentReasoning: false,
        querySource: 'auto_memory',
      }),
    );

    expect(schedulerContext.permissionContext!()?.mode).toBe('auto');
    expect(mockCompressionConstructor).not.toHaveBeenCalled();
    expect(mockQueryCalls.at(-1)).toMatchObject({
      querySelection: { config: { reasoning: {} } },
      compressionPipeline: undefined,
      querySource: 'auto_memory',
    });
    expect(
      mockQueryCalls.at(-1)?.querySelection?.config?.reasoning?.effort,
    ).toBeUndefined();
  });

  it.each(['autoEdit', 'auto_edit'])(
    // 【補足】廃止済みの旧別名（autoEdit / auto_edit）は認識せず、何も宣言しなかった扱いになる。
    'should ignore removed legacy alias %s (no declaredMode)',
    async (legacyMode) => {
      const context = makeMockContext('default');
      const definition = makeDefinition({ permissionMode: legacyMode });
      const schedulerContext = {
        permission: { getPermissionMode: () => 'default' },
      } as unknown as AgentLoopContext;

      await runSubagent(makeParams({ definition, context, schedulerContext }));

      // An unrecognized alias declares nothing, and declaring nothing pins no
      // mode: every check resolves against the live session mode so later
      // mode switches stay visible to rechecks.
      // 認識できない別名は何も宣言しないのと同じで、何も宣言しなければモードは固定されない:
      // すべてのチェックが現在のセッションモードに対して解決されるため、後のモード切り替えも再チェックに反映される。
      expect(schedulerContext.permissionContext!()?.mode).toBeUndefined();
      expect(context.config.setPermissionMode).not.toHaveBeenCalled();
    },
  );

  // ── permissionMode: camelCase / snake_case / case-variant equivalence ──
  // Mirrors the --permission-mode CLI flag: bypass_permissions ≡ bypassPermissions.
  // permissionMode の camelCase / snake_case / 大文字小文字違いの同一視。
  // CLI の --permission-mode フラグと同じ規則: bypass_permissions ≡ bypassPermissions。
  // 【補足】bypassPermissions / bypass_permissions は内部名 'yolo'（全ツール自動許可）に正規化される。
  it.each([
    ['acceptEdits', 'acceptEdits'],
    ['accept_edits', 'acceptEdits'],
    ['ACCEPT_EDITS', 'acceptEdits'],
    ['accept-edits', 'acceptEdits'],
    ['yolo', 'yolo'],
    ['bypass_permissions', 'yolo'],
    ['BYPASS_PERMISSIONS', 'yolo'],
    ['yolo', 'yolo'],
    ['YOLO', 'yolo'],
    ['dontAsk', 'dontAsk'],
    ['dont_ask', 'dontAsk'],
    ['auto', 'auto'],
    ['AUTO', 'auto'],
    ['Default', 'default'],
  ] as Array<[string, PermissionMode]>)(
    // 【補足】isYoloModeDisabled を false にして、yolo 系の宣言がポリシーで降格されないようにしている。
    'should normalize permissionMode %s → %s',
    async (declared, expected) => {
      const context = makeMockContext('default');
      context.config.isYoloModeDisabled = vi.fn(() => false);
      const definition = makeDefinition({ permissionMode: declared });
      const schedulerContext = {
        permission: { getPermissionMode: () => 'default' },
      } as unknown as AgentLoopContext;

      await runSubagent(makeParams({ definition, context, schedulerContext }));

      expect(schedulerContext.permissionContext!()?.mode).toBe(expected);
    },
  );

  // 【補足】query が例外を投げても runSubagent はそのまま例外を伝播し、モードの「復元」処理は不要（そもそも書き換えていない）。
  it('should not crash when query() throws (no restore needed in stateless model)', async () => {
    const context = makeMockContext('default');
    const definition = makeDefinition({ permissionMode: 'acceptEdits' });

    const { query } = await import('../core/agent-loop.js');
    // 【補足】query() 自体が失敗するケースを再現するモック。
    vi.mocked(query).mockImplementationOnce((() => {
      // Return an async generator that throws on first next()
      // 最初の next() で例外を投げる非同期ジェネレーターを返す
      // eslint-disable-next-line require-yield
      async function* throwingGen(): AsyncGenerator<QueryEvent, Terminal> {
        throw new Error('query failed');
      }
      return throwingGen();
    }) as unknown as typeof query);

    await expect(
      runSubagent(makeParams({ definition, context })),
    ).rejects.toThrow('query failed');

    // No restore needed — stateless model has no mode to restore
    // 復元は不要 — ステートレスなモデルなので、そもそも元に戻すべきモードが無い
    expect(context.config.setPermissionMode).not.toHaveBeenCalled();
  });

  // ── Permission mode: stateless resolve model (CC-aligned) ──
  // At launch, only declaredMode is stored. Effective mode and prompt
  // suppression are computed at gate runtime on each tool call.
  // 権限モード: ステートレスに解決するモデル（CC = Claude Code 準拠）。
  // 起動時には declaredMode だけを保存する。実効モードと確認プロンプトの抑止は、
  // ツール呼び出しごとに権限ゲートの実行時に計算される。

  // 【補足】親が dontAsk（確認せず拒否）のとき、子が default を宣言しても緩める方向には変わらない。
  it('should store subagentDeclaredMode on context without resolving mode at launch', async () => {
    const context = makeMockContext('dontAsk');
    const definition = makeDefinition({ permissionMode: 'default' });
    const schedulerContext = {
      permission: { getPermissionMode: () => 'dontAsk' },
    } as unknown as AgentLoopContext;

    await runSubagent(makeParams({ definition, context, schedulerContext }));

    // The override resolves against the parent mode as it is at call time, and a
    // parent DontAsk cannot be demoted by a subagent declaring something laxer.
    // 上書き値は呼び出し時点の親モードに対して解決され、親の DontAsk は、より緩いモードを宣言したサブエージェントによって格下げされない。
    expect(schedulerContext.permissionContext!()?.mode).toBe('dontAsk');
    // The shared object is untouched: a subagent states its own divergence, it
    // does not reconfigure the session.
    // 共有オブジェクトには触れない: サブエージェントは自分の差分を表明するだけで、セッションの設定を変えない。
    expect(context.config.setPermissionMode).not.toHaveBeenCalled();
  });

  // 【補足】未宣言でも permissionContext 関数自体は存在する（これが「サブエージェントである」目印）。
  it('should leave declaredMode undefined and inherit parent when not specified (CC-aligned)', async () => {
    const context = makeMockContext('default');
    const definition = makeDefinition(); // no permissionMode （permissionMode の指定なし）
    const schedulerContext = {
      permission: { getPermissionMode: () => 'default' },
    } as unknown as AgentLoopContext;

    await runSubagent(makeParams({ definition, context, schedulerContext }));

    // Declaring nothing means live inheritance: the override supplier still
    // exists (that is what marks this as a subagent) but pins no mode, so
    // every check resolves against the session's mode as it is at that
    // moment — a later mode switch stays visible to rechecks.
    // 何も宣言しないことは「その都度の継承」を意味する: 上書き値の供給関数は存在する（それがサブエージェントの目印）が、
    // モードは固定しない。そのため各チェックはその瞬間のセッションモードに対して解決され、後のモード切り替えも再チェックに反映される。
    expect(schedulerContext.permissionContext).toBeDefined();
    expect(schedulerContext.permissionContext!()?.mode).toBeUndefined();
  });

  // 【補足】schedulerContext を渡さない場合でも、共有 config のモードを書き換えない。
  it('should not call setPermissionMode (stateless model)', async () => {
    const context = makeMockContext('dontAsk');
    const definition = makeDefinition({ permissionMode: 'default' });

    await runSubagent(makeParams({ definition, context }));

    expect(context.config.setPermissionMode).not.toHaveBeenCalled();
  });

  // ── Permission mode: parent bypassPermissions cannot be downgraded ──
  // 権限モード: 親の bypassPermissions（yolo）はサブエージェントから格下げできない

  // 【補足】【注意: 実装との差異】このテストと次のテストのコメントは「実効モードが親と同じだから setPermissionMode を呼ばない」と説明しているが、
  // 現在の実装はステートレスで setPermissionMode をそもそも呼ばない。検証としては「共有 config を書き換えない」ことだけを確認している。
  it('should keep bypassPermissions when parent is bypassPermissions and subagent declares default', async () => {
    const context = makeMockContext('yolo');
    const definition = makeDefinition({ permissionMode: 'default' });

    await runSubagent(makeParams({ definition, context }));

    // Parent bypassPermissions is absolute — effective mode stays bypassPermissions,
    // which equals parentMode, so setPermissionMode is not called
    // 親の bypassPermissions は絶対 — 実効モードは bypassPermissions のままで、
    // それは parentMode と等しいため setPermissionMode は呼ばれない
    expect(context.config.setPermissionMode).not.toHaveBeenCalled();
  });

  it('should keep bypassPermissions when parent is bypassPermissions and subagent declares acceptEdits', async () => {
    const context = makeMockContext('yolo');
    const definition = makeDefinition({ permissionMode: 'acceptEdits' });

    await runSubagent(makeParams({ definition, context }));

    // effectiveMode resolves to bypassPermissions (= parentMode), so no mode change
    // effectiveMode は bypassPermissions（= parentMode）に解決されるので、モードは変わらない
    expect(context.config.setPermissionMode).not.toHaveBeenCalled();
  });

  // ── Permission mode: subagent can be more permissive ──
  // 権限モード: サブエージェントは親より緩いモードを宣言できる

  // 【補足】ポリシーで yolo が禁止されていなければ、子だけ yolo で動かせる。
  it('should store bypassPermissions as declaredMode when subagent declares it', async () => {
    const context = makeMockContext('default');
    context.config.isYoloModeDisabled = vi.fn(() => false);
    const definition = makeDefinition({ permissionMode: 'yolo' });
    const schedulerContext = {
      permission: { getPermissionMode: () => 'default' },
    } as unknown as AgentLoopContext;

    await runSubagent(makeParams({ definition, context, schedulerContext }));

    expect(schedulerContext.permissionContext!()?.mode).toBe('yolo');
  });

  // 【補足】管理者ポリシーで yolo が無効化されている場合、yolo 宣言は acceptEdits に降格される（セキュリティ上の安全弁）。
  it('should demote bypassPermissions when policy disables yolo mode', async () => {
    const context = makeMockContext('default');
    context.config.isYoloModeDisabled = vi.fn(() => true);
    const definition = makeDefinition({ permissionMode: 'yolo' });
    const schedulerContext = {
      permission: { getPermissionMode: () => 'default' },
    } as unknown as AgentLoopContext;

    await runSubagent(makeParams({ definition, context, schedulerContext }));

    expect(context.config.isYoloModeDisabled).toHaveBeenCalled();
    expect(schedulerContext.permissionContext!()?.mode).toBe('acceptEdits');
  });

  // ── Permission mode aliases ──
  // 権限モードの別名

  it('should support bypassPermissions as canonical name', async () => {
    const context = makeMockContext('default');
    context.config.isYoloModeDisabled = vi.fn(() => false);
    const definition = makeDefinition({ permissionMode: 'yolo' });
    const schedulerContext = {
      permission: { getPermissionMode: () => 'default' },
    } as unknown as AgentLoopContext;

    await runSubagent(makeParams({ definition, context, schedulerContext }));

    expect(schedulerContext.permissionContext!()?.mode).toBe('yolo');
  });

  it('should support acceptEdits as canonical name', async () => {
    const context = makeMockContext('default');
    const definition = makeDefinition({ permissionMode: 'acceptEdits' });
    const schedulerContext = {
      permission: { getPermissionMode: () => 'default' },
    } as unknown as AgentLoopContext;

    await runSubagent(makeParams({ definition, context, schedulerContext }));

    expect(schedulerContext.permissionContext!()?.mode).toBe('acceptEdits');
  });

  // ── Permission mode: invalid mode string ──
  // 権限モード: 不正なモード文字列

  it('should not change mode for unknown permissionMode string', async () => {
    const context = makeMockContext('default');
    const definition = makeDefinition({ permissionMode: 'invalid_mode' });

    await runSubagent(makeParams({ definition, context }));

    // parsePermissionMode returns undefined for unknown strings,
    // resolveEffectiveMode returns parentMode, so no mode change
    // parsePermissionMode は未知の文字列に対して undefined を返し、
    // resolveEffectiveMode は parentMode を返すので、モードは変わらない
    expect(context.config.setPermissionMode).not.toHaveBeenCalled();
  });

  // ── Non-text content blocks are ignored ──
  // テキスト以外のコンテンツブロックは無視される

  // 【補足】tool_use ブロックや null が混ざっていても、textContent はテキストブロックだけを連結する。
  it('should skip non-text content blocks when collecting textContent', async () => {
    const assistantMsg: QueryEvent = {
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'Some text' },
          { type: 'tool_use', id: 'call_1', name: 'Read', input: {} },
          null,
          { type: 'text', text: ' more text' },
        ],
      },
    } as unknown as QueryEvent;

    const { query } = await import('../core/agent-loop.js');
    vi.mocked(query).mockImplementationOnce(((_params: unknown) =>
      fakeQuery([assistantMsg], {
        reason: 'end_turn',
        numTurns: 1,
        usage: {
          input_tokens: 5,
          output_tokens: 5,
          total_tokens: 10,
        } as unknown as NonNullableUsage,
        durationMs: 50,
      })) as unknown as typeof query);

    const result = await runSubagent(makeParams());
    expect(result.textContent).toBe('Some text more text');
  });

  // 【補足】永続化すべきメッセージ（user / assistant）を sidechain トランスクリプトに 1 件ずつ記録すること。
  // 第 3 引数は親メッセージの uuid で、1 件目は null、2 件目は直前の user の uuid になり、会話の木構造（親子リンク）を作る。
  it('should record durable messages to the sidechain transcript', async () => {
    const transcriptWriter = makeMockTranscriptWriter();
    const assistantMsg: QueryEvent = {
      type: 'assistant',
      uuid: 'assistant-1',
      message: { content: [{ type: 'text', text: 'done' }] },
    } as unknown as QueryEvent;
    const userMsg: QueryEvent = {
      type: 'user',
      uuid: 'user-1',
      message: { content: 'prompt' },
    } as unknown as QueryEvent;

    const { query } = await import('../core/agent-loop.js');
    vi.mocked(query).mockImplementationOnce(((_params: unknown) =>
      fakeQuery([userMsg, assistantMsg], {
        reason: 'end_turn',
        numTurns: 1,
        usage: {
          input_tokens: 3,
          output_tokens: 2,
          total_tokens: 5,
        } as unknown as NonNullableUsage,
        durationMs: 10,
      })) as unknown as typeof query);

    await runSubagent(makeParams({ transcriptWriter }));

    expect(transcriptWriter.recordSidechainMessages).toHaveBeenNthCalledWith(
      1,
      [
        expect.objectContaining({
          ...userMsg,
          sessionId: 'root-session-123',
          parent_tool_use_id: null,
        }),
      ],
      'atest-subagent-abc123',
      null,
    );
    expect(transcriptWriter.recordSidechainMessages).toHaveBeenNthCalledWith(
      2,
      [
        expect.objectContaining({
          ...assistantMsg,
          sessionId: 'root-session-123',
          session_id: 'root-session-123',
          parent_tool_use_id: null,
        }),
      ],
      'atest-subagent-abc123',
      'user-1',
    );
  });

  // 【補足】トランスクリプト書き込みが権限エラー（EPERM）で失敗しても、サブエージェントの実行は継続して結果を返すこと。
  // 失敗は onUnavailable で 1 回だけ通知され、以降の書き込みは試みない。記録は補助機能なので本処理を止めないための設計。
  it('continues the query loop when a delayed transcript write is denied', async () => {
    const { recorder, rawWriter, onUnavailable } =
      await makeAccessDeniedTranscriptRecorder();
    const assistantMsg: QueryEvent = {
      type: 'assistant',
      uuid: 'assistant-access-denied',
      message: { content: [{ type: 'text', text: 'done' }] },
    } as unknown as QueryEvent;
    const { query } = await import('../core/agent-loop.js');
    vi.mocked(query).mockImplementationOnce(((_params: unknown) =>
      fakeQuery([assistantMsg], {
        reason: 'end_turn',
        numTurns: 1,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          total_tokens: 2,
        } as unknown as NonNullableUsage,
        durationMs: 10,
      })) as unknown as typeof query);

    await expect(
      runSubagent(makeParams({ transcriptWriter: recorder })),
    ).resolves.toMatchObject({ textContent: 'done' });
    expect(rawWriter.recordSidechainMessages).toHaveBeenCalledOnce();
    expect(onUnavailable).toHaveBeenCalledOnce();
  });

  // 【補足】中断したサブエージェントを再開（resume）する場合、最初のメッセージの親 uuid を
  // 復元済みトランスクリプトの末端（resumeLeafUuid）にして、会話の木を途切れさせないこと。
  it('continues the first resumed message from the restored sidechain leaf', async () => {
    const transcriptWriter = makeMockTranscriptWriter();
    const resumedUser: QueryEvent = {
      type: 'user',
      uuid: 'resumed-user-1',
      message: { role: 'user', content: 'recall the marker' },
    } as unknown as QueryEvent;
    const { query } = await import('../core/agent-loop.js');
    vi.mocked(query).mockImplementationOnce(((_params: unknown) =>
      fakeQuery([resumedUser], {
        reason: 'end_turn',
        numTurns: 1,
        usage: {
          input_tokens: 3,
          output_tokens: 2,
          total_tokens: 5,
        } as unknown as NonNullableUsage,
        durationMs: 10,
      })) as unknown as typeof query);

    await runSubagent(
      makeParams({
        transcriptWriter,
        resumeLeafUuid: 'prior-assistant-leaf',
      }),
    );

    expect(transcriptWriter.recordSidechainMessages).toHaveBeenCalledWith(
      [expect.objectContaining({ uuid: 'resumed-user-1' })],
      'atest-subagent-abc123',
      'prior-assistant-leaf',
    );
  });

  // 【補足】戻り値のメッセージにも sessionId と parent_tool_use_id（どの Agent ツール呼び出しの子か）が付与されること。
  it('should stamp sidechain messages with session and parent tool use id', async () => {
    const transcriptWriter = makeMockTranscriptWriter();
    const assistantMsg: QueryEvent = {
      type: 'assistant',
      uuid: 'assistant-ctx-1',
      timestamp: new Date().toISOString(),
      message: {
        id: 'resp-1',
        type: 'message',
        role: 'assistant',
        model: 'test-model',
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          total_tokens: 2,
        },
        content: [{ type: 'text', text: 'done' }],
        container: null,
        context_management: null,
      },
    } as unknown as QueryEvent;
    const userMsg: QueryEvent = {
      type: 'user',
      uuid: 'user-ctx-1',
      timestamp: new Date().toISOString(),
      message: {
        role: 'user',
        content: 'prompt',
      },
    } as unknown as QueryEvent;

    const { query } = await import('../core/agent-loop.js');
    vi.mocked(query).mockImplementationOnce(((_params: unknown) =>
      fakeQuery([userMsg, assistantMsg], {
        reason: 'end_turn',
        numTurns: 1,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          total_tokens: 2,
        } as unknown as NonNullableUsage,
        durationMs: 10,
      })) as unknown as typeof query);

    const result = await runSubagent(
      makeParams({
        transcriptWriter,
        parentToolUseId: 'toolu-parent-1',
      }),
    );

    expect(result.messages[0]).toMatchObject({
      type: 'user',
      sessionId: 'root-session-123',
      parent_tool_use_id: 'toolu-parent-1',
    });
    expect(result.messages[1]).toMatchObject({
      type: 'assistant',
      sessionId: 'root-session-123',
      session_id: 'root-session-123',
      parent_tool_use_id: 'toolu-parent-1',
    });
  });
});
