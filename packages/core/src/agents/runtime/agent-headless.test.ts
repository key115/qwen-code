/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FunctionCall, FunctionDeclaration, Part } from '@google/genai';
import { Type } from '@google/genai';
import {
  getHookExecutionOwner,
  runWithHookExecutionOwner,
} from '../../hooks/hook-execution-context.js';

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import {
  ApprovalMode,
  Config,
  deriveApprovalModeConfig,
  deriveConfig,
  deriveWorktreeConfig,
} from '../../config/config.js';
import type { ExecutionEnvironment } from '../../services/execution-environment.js';
import { DEFAULT_QWEN_MODEL } from '../../config/models.js';
import {
  createContentGenerator,
  createContentGeneratorConfig,
  resolveContentGeneratorConfigWithSources,
  AuthType,
} from '../../core/contentGenerator.js';
import { LlmChat } from '../../core/llm-chat.js';
import { LlmEventType, Turn } from '../../core/turn.js';
import { CoreToolScheduler } from '../../core/coreToolScheduler.js';
import {
  getToolCallFingerprint,
  normalizeModelToolCallIds,
} from '../../core/toolCallIdUtils.js';
import { executeToolCall } from '../../core/nonInteractiveToolExecutor.js';
import { getInitialChatHistory } from '../../core/environmentContext.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import { type AnyDeclarativeTool } from '../../tools/tools.js';
import {
  ContextState,
  AgentHeadless,
  templateString,
} from './agent-headless.js';
import {
  AgentEventEmitter,
  AgentEventType,
  type AgentEventMap,
} from './agent-events.js';
import type {
  ModelConfig,
  PromptConfig,
  RunConfig,
  ToolConfig,
} from './agent-types.js';
import { AgentTerminateMode } from './agent-types.js';
import { AgentCore } from './agent-core.js';
import { runAgentLoop } from '../../core/agent-loop.js';
import { beginRetryWait } from '../../utils/retry-wait.js';
import {
  attachStallWatchdog,
  DEFAULT_STALL_MS,
  runStallResilient,
} from './workflow-stall.js';
import {
  isWorkflowAgentFailedError,
  WorkflowAgentFailedError,
} from './workflow-agent-failure.js';
import { WriteFileTool } from '../../tools/write-file.js';
import { ToolNames } from '../../tools/tool-names.js';
import { normalizeToolNameForProvider } from '../../utils/tool-name-utils.js';
import { TurnToolCallCap } from '../../services/turn-tool-call-cap.js';
import {
  fnCall,
  modelText,
  streamOf,
  userText,
} from '../../test-utils/model-fixtures.js';

vi.mock('../../core/agent-loop.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../core/agent-loop.js')>();
  return { ...actual, runAgentLoop: vi.fn(actual.runAgentLoop) };
});
vi.mock('../../core/llm-chat.js');
vi.mock('../../core/contentGenerator.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../core/contentGenerator.js')>();
  const { DEFAULT_QWEN_MODEL } = await import('../../config/models.js');
  return {
    ...actual,
    createContentGenerator: vi.fn().mockResolvedValue({
      generateContent: vi.fn(),
      generateContentStream: vi.fn(),
      embedContent: vi.fn(),
    }),
    createContentGeneratorConfig: vi.fn().mockReturnValue({
      model: DEFAULT_QWEN_MODEL,
      authType: actual.AuthType.USE_GEMINI,
    }),
    resolveContentGeneratorConfigWithSources: vi.fn().mockReturnValue({
      config: {
        model: DEFAULT_QWEN_MODEL,
        authType: actual.AuthType.USE_GEMINI,
        apiKey: 'test-api-key',
      },
      sources: {},
    }),
  };
});
vi.mock('../../core/environmentContext.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../core/environmentContext.js')
  >()),
  getEnvironmentContext: vi.fn().mockResolvedValue([{ text: 'Env Context' }]),
  getInitialChatHistory: vi.fn(async (_config, extraHistory) => [
    [
      {
        role: 'user',
        parts: [{ text: '<system-reminder>\nEnv Context\n</system-reminder>' }],
      },
      ...(extraHistory ?? []),
    ],
    [],
  ]),
}));
vi.mock('../../core/nonInteractiveToolExecutor.js');
vi.mock('../../ide/ide-client.js');
vi.mock('../../core/client.js');
vi.mock('../../telemetry/loggers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../telemetry/loggers.js')>()),
  logSubagentExecution: vi.fn(),
}));

vi.mock('../../skills/skill-manager.js', () => {
  const SkillManagerMock = vi.fn();
  SkillManagerMock.prototype.startWatching = vi
    .fn()
    .mockResolvedValue(undefined);
  SkillManagerMock.prototype.stopWatching = vi.fn();
  SkillManagerMock.prototype.addChangeListener = vi
    .fn()
    .mockReturnValue(() => {});
  // Path-conditional skill activation hook (called from
  // CoreToolScheduler.executeSingleToolCall whenever a tool's input names a
  // filesystem path). The unit tests in this file do not exercise
  // activation, but the hook fires unconditionally so the mock must expose
  // the methods or the scheduler crashes on every tool call.
  //
  // 日本語
  // パスを条件にスキルを有効化するフックです。
  // ツールの入力がファイルシステム上のパスを指定するたびに、
  // CoreToolScheduler.executeSingleToolCall から呼ばれます。
  // このファイルの単体テストは有効化そのものを検証しませんが、フックは無条件に呼ばれます。
  // モックに対応するメソッドがなければ、各ツール呼び出しでスケジューラーが例外になります。
  SkillManagerMock.prototype.matchAndActivateByPath = vi
    .fn()
    .mockResolvedValue([]);
  SkillManagerMock.prototype.matchAndActivateByPaths = vi
    .fn()
    .mockResolvedValue([]);
  return { SkillManager: SkillManagerMock };
});

vi.mock('../../subagents/subagent-manager.js', () => {
  const SubagentManagerMock = vi.fn();
  SubagentManagerMock.prototype.loadSessionSubagents = vi.fn();
  SubagentManagerMock.prototype.addChangeListener = vi
    .fn()
    .mockReturnValue(() => {});
  SubagentManagerMock.prototype.listSubagents = vi.fn().mockResolvedValue([]);
  SubagentManagerMock.prototype.getAvailableModelGrades = () => new Map();
  return { SubagentManager: SubagentManagerMock };
});

async function createMockConfig(
  toolRegistryMocks = {},
): Promise<{ config: Config; toolRegistry: ToolRegistry }> {
  const config = new Config({
    model: DEFAULT_QWEN_MODEL,
    targetDir: '.',
    debugMode: false,
    cwd: process.cwd(),
    // Avoid writing any chat recording records from tests (e.g. via tool-call telemetry).
    //
    // 日本語
    // ツール呼び出しのテレメトリーなどが、テスト中にチャット記録を書き込まないようにします。
    chatRecording: false,
  });
  await config.initialize();
  await config.refreshAuth(AuthType.USE_GEMINI);

  const mockToolRegistry = {
    warmAll: vi.fn().mockResolvedValue(undefined),
    getTool: vi.fn(),
    getFunctionDeclarations: vi.fn().mockReturnValue([]),
    getFunctionDeclarationsFiltered: vi.fn().mockReturnValue([]),
    getAllToolNames: vi.fn().mockReturnValue([]),
    ensureTool: vi.fn(async (name: string) => mockToolRegistry.getTool(name)),
    ...toolRegistryMocks,
  } as unknown as ToolRegistry;
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(mockToolRegistry);
  vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
    model: DEFAULT_QWEN_MODEL,
    authType: AuthType.USE_GEMINI,
  });
  vi.spyOn(config, 'setModel').mockResolvedValue();
  vi.spyOn(config, 'getSessionId').mockReturnValue('test-session');

  return { config, toolRegistry: mockToolRegistry };
}

// Stream events as LlmChat.sendMessageStream yields them. Candidate content
// carries no role, so modelChunk (which adds one) does not fit.
//
// 日本語
// LlmChat.sendMessageStream が返す形式でイベントを流します。
// 候補の content には role がないため、role を加える modelChunk は使えません。
const partsChunk = (parts: Part[], finishReason?: string) => ({
  type: 'chunk',
  value: {
    candidates: [
      {
        ...(finishReason !== undefined ? { finishReason } : {}),
        content: { parts },
      },
    ],
  },
});
const callsChunk = (functionCalls: FunctionCall[], extra: object = {}) => ({
  type: 'chunk',
  value: { functionCalls, ...extra },
});
/** A bare FunctionCall (fnCall wraps one in a Part); `id` only when given. （Part に包む fnCall に対し、こちらは FunctionCall 自体を返します。id は指定された場合だけ付きます。） */
const call = (
  name: string,
  args: Record<string, unknown>,
  id?: string,
): FunctionCall => ({ ...(id !== undefined ? { id } : {}), name, args });

// Simulates LLM responses, one entry per round: tool calls or 'stop'. 'stop',
// an empty list and rounds past the end all answer with text, since the
// subagent only cares that no functionCalls arrive. Resolves to the
// generator, matching sendMessageStream's signature.
//
// 日本語
// LLM の応答を、ラウンドごとにツール呼び出しか 'stop' で表現して再現します。
// 'stop'、空の一覧、または一覧の末尾より後のラウンドでは、テキストを返します。
// サブエージェントが確認するのは functionCalls が来ないことだけです。
// sendMessageStream のシグネチャーに合わせ、ジェネレーターで解決します。
const createMockStream = (
  functionCallsList: Array<FunctionCall[] | 'stop'>,
) => {
  let index = 0;
  return vi.fn().mockImplementation(async () => {
    const response = functionCallsList[index++] || 'stop';
    return streamOf(
      response === 'stop' || response.length === 0
        ? partsChunk([{ text: 'Done.' }])
        : callsChunk(response),
    );
  });
};

/**
 * The loops a test runs on: the current loop, the shared loop, and the shared
 * loop on the event-bus kernel.
 *
 * 日本語
 * テストを実行するループは、現行ループ、共有ループ、イベントバス基盤上の共有ループです。
 */
type Loop = { name: string; shared: boolean; kernel: boolean };
const LOOPS: Loop[] = [
  { name: 'current', shared: false, kernel: false },
  { name: 'shared', shared: true, kernel: false },
  { name: 'kernel', shared: true, kernel: true },
];

const contextWith = (values: Record<string, unknown> = {}) => {
  const context = new ContextState();
  for (const [key, value] of Object.entries(values)) context.set(key, value);
  return context;
};

// Tool fixtures. Each builder emits exactly the keys the hand-written
// literals had; display fields, MCP identity and output flags are absent
// unless passed.
//
// 日本語
// ツールのフィクスチャです。各ビルダーは手書きのリテラルと同じキーだけを生成します。
// 表示用フィールド、MCP の識別情報、出力フラグは、
// 明示的に渡した場合だけ含めます。
const decl = (name: string, description: string): FunctionDeclaration => ({
  name,
  description,
  parameters: { type: Type.OBJECT, properties: {} },
});
const invocation = (
  params: object,
  description: string,
  execute: Mock = vi.fn(),
  permission = 'allow',
) => ({
  params,
  getDescription: vi.fn().mockReturnValue(description),
  toolLocations: vi.fn().mockReturnValue([]),
  getDefaultPermission: vi.fn().mockResolvedValue(permission),
  execute,
});
const toolResult = (llmContent: string, returnDisplay = llmContent) =>
  vi.fn().mockResolvedValue({ llmContent, returnDisplay });
/** A registry tool named after its schema; `build` returns `inv` if given. （スキーマと同名のレジストリ内ツールです。inv を渡した場合、build はその値を返します。） */
const mockTool = (
  schema: FunctionDeclaration,
  inv?: object,
  fields: object = {},
) =>
  ({
    name: schema.name,
    ...fields,
    schema,
    build: inv ? vi.fn().mockReturnValue(inv) : vi.fn(),
  }) as unknown as AnyDeclarativeTool;
const OUTPUT_FLAGS = { canUpdateOutput: false, isOutputMarkdown: true };
const builtin = (
  displayName: string,
  description: string,
  kind = 'READ',
  isOutputMarkdown = true,
) => ({
  displayName,
  description,
  kind,
  canUpdateOutput: false,
  isOutputMarkdown,
});
const mcp = (serverName: string, serverToolName: string, flags = true) => ({
  serverName,
  serverToolName,
  ...(flags ? OUTPUT_FLAGS : {}),
});
const byName =
  (...tools: AnyDeclarativeTool[]) =>
  (name: string) =>
    tools.find((tool) => tool.name === name);

/** Records every `type` event the emitter fires, in order. （エミッターが発行した type のイベントをすべて順番に記録します。） */
function recordEvents<E extends keyof AgentEventMap>(
  emitter: AgentEventEmitter,
  type: E,
) {
  const events: Array<AgentEventMap[E]> = [];
  emitter.on(type, (event) => events.push(event));
  return events;
}
/** A fresh emitter, then one recorded-events array per requested type. （新しいエミッターと、指定した型ごとのイベント記録配列を返します。） */
function eventLog<T extends Array<keyof AgentEventMap>>(...types: T) {
  const emitter = new AgentEventEmitter();
  const logs = types.map((type) => recordEvents(emitter, type));
  return [emitter, ...logs] as [
    AgentEventEmitter,
    ...{
      [K in keyof T]: T[K] extends keyof AgentEventMap
        ? Array<AgentEventMap[T[K]]>
        : never;
    },
  ];
}

// A registry whose only tool is a built-in READ tool: `def` is the whole
// filtered declaration list and getTool resolves the tool by name.
//
// 日本語
// 組み込みの READ ツールだけを持つレジストリです。def は絞り込み後の宣言一覧全体で、
// getTool が名前からツールを解決します。
async function setupReadTool<I extends object>(
  def: FunctionDeclaration,
  inv: I,
  displayName: string,
  description: string,
  isOutputMarkdown = true,
) {
  const tool = mockTool(
    def,
    inv,
    builtin(displayName, description, 'READ', isOutputMarkdown),
  );
  const { config } = await createMockConfig({
    getFunctionDeclarationsFiltered: vi.fn().mockReturnValue([def]),
    getTool: vi.fn(byName(tool)),
  });
  return { config, inv, toolConfig: { tools: [def.name!] } };
}
const setupListFiles = (
  params = { path: '.' },
  llmContent = 'file1.txt\nfile2.ts',
  returnDisplay = 'Listed 2 files',
) =>
  setupReadTool(
    decl('list_files', 'Lists files'),
    invocation(params, 'List files', toolResult(llmContent, returnDisplay)),
    'List Files',
    'List files in directory',
  );

describe('subagent.ts', () => {
  describe('ContextState', () => {
    it('should set and get values correctly', () => {
      const context = new ContextState();
      context.set('key1', 'value1');
      context.set('key2', 123);
      expect(context.get('key1')).toBe('value1');
      expect(context.get('key2')).toBe(123);
      expect(context.get_keys()).toEqual(['key1', 'key2']);
    });

    it('should return undefined for missing keys', () => {
      const context = new ContextState();
      expect(context.get('missing')).toBeUndefined();
    });
  });

  describe('templateString', () => {
    it.each([
      [
        'should replace valid identifier placeholders',
        'Hello ${name}, your task is ${task}.',
        { name: 'Agent', task: 'Testing' },
        'Hello Agent, your task is Testing.',
      ],
      [
        'should treat ${0} as literal text, not as a placeholder',
        'Do not write ${0} in your code.',
        {},
        'Do not write ${0} in your code.',
      ],
      [
        'should treat ${1} and ${2} as literal text',
        'Use {0} and {1}, not ${0} or ${1}.',
        {},
        'Use {0} and {1}, not ${0} or ${1}.',
      ],
      [
        'should handle ${0} alongside valid placeholders without error',
        'Hello ${name}. Do not write ${0} or ${1}.',
        { name: 'Agent' },
        'Hello Agent. Do not write ${0} or ${1}.',
      ],
      [
        'should substitute a present key whose value is empty',
        'Hook: ${hook_context}.',
        { hook_context: '' },
        'Hook: .',
      ],
      [
        'should leave an inherited Object.prototype name literal',
        '${toString}',
        {},
        '${toString}',
      ],
    ])('%s', (_title, template, values, expected) => {
      expect(templateString(template, contextWith(values))).toBe(expected);
    });

    it('should leave placeholders absent from the context as literal text', () => {
      // Subagent definition bodies are ordinary markdown: a `${identifier}`
      // inside a code fence documents a shell or JS template literal and is
      // not a context key, so it must survive rendering untouched.
      //
      // 日本語
      // サブエージェント定義の本文は通常の Markdown です。
      // コードフェンス内の ${identifier} はシェルや JavaScript のテンプレートリテラルを説明するためのものです。
      // コンテキストのキーには当たらないため、レンダリングでも原文を保持します。
      expect(
        templateString(
          'Run `curl ${baseUrl}/v1` with ${task_prompt}.',
          contextWith({ task_prompt: 'T' }),
        ),
      ).toBe('Run `curl ${baseUrl}/v1` with T.');
    });

    it('should substitute known keys and leave unknown ones literal', () => {
      expect(
        templateString(
          'Hello ${name}, missing ${missing}.',
          contextWith({ name: 'Agent' }),
        ),
      ).toBe('Hello Agent, missing ${missing}.');
    });

    it('should handle mixed numeric and identifier placeholders', () => {
      // ${var} is a known key and is substituted; ${0} is not an identifier
      // and ${_private} is not in the context, so both stay literal.
      //
      // 日本語
      // ${var} は既知のキーなので置き換わります。${0} は識別子ではなく、
      // ${_private} はコンテキストにないため、どちらもそのまま残ります。
      expect(
        templateString(
          '${var} and ${0} and ${_private}',
          contextWith({ var: 'value' }),
        ),
      ).toBe('value and ${0} and ${_private}');
    });
  });

  describe('AgentHeadless', () => {
    let mockSendMessageStream: Mock;
    let mockGetHistoryToolCallFingerprints: Mock;

    const defaultModelConfig: ModelConfig = { model: 'qwen3-coder-plus' };
    const defaultRunConfig: RunConfig = { max_time_minutes: 5, max_turns: 10 };

    beforeEach(async () => {
      vi.clearAllMocks();

      vi.mocked(createContentGenerator).mockResolvedValue({
        getGenerativeModel: vi.fn(),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      vi.mocked(createContentGeneratorConfig).mockReturnValue({
        model: DEFAULT_QWEN_MODEL,
        authType: undefined,
      });
      vi.mocked(resolveContentGeneratorConfigWithSources).mockReturnValue({
        config: {
          model: DEFAULT_QWEN_MODEL,
          authType: AuthType.USE_GEMINI,
          apiKey: 'test-api-key',
        },
        sources: {},
      });

      mockSendMessageStream = vi.fn();
      mockGetHistoryToolCallFingerprints = vi.fn(
        () => new Map<string, string>(),
      );
      vi.mocked(LlmChat).mockImplementation(
        () =>
          ({
            sendMessageStream: mockSendMessageStream,
            setLastPromptTokenCount: vi.fn(),
            getHistoryToolCallFingerprints: mockGetHistoryToolCallFingerprints,
          }) as unknown as LlmChat,
      );

      vi.mocked(executeToolCall).mockResolvedValue({
        callId: 'default-call',
        responseParts: [{ text: 'default response' }],
        resultDisplay: 'Default tool result',
        error: undefined,
        errorType: undefined,
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    const EXECUTE_PROMPT: PromptConfig = { systemPrompt: 'Execute task.' };
    const FORK_PROMPT: PromptConfig = { systemPrompt: 'Test prompt' };
    type AgentOptions = {
      prompt?: PromptConfig;
      run?: RunConfig;
      tools?: ToolConfig;
      emitter?: AgentEventEmitter;
      name?: string;
    };
    const createAgent = (config: Config, o: AgentOptions = {}) =>
      AgentHeadless.create(
        o.name ?? 'test-agent',
        config,
        o.prompt ?? EXECUTE_PROMPT,
        defaultModelConfig,
        o.run ?? defaultRunConfig,
        o.tools,
        o.emitter,
      );
    // Creates the agent, lets `setup` configure it, then runs one execute().
    //
    // 日本語
    // エージェントを作り、setup で設定した後、execute() を1回実行します。
    const runAgent = async (
      config: Config,
      {
        context,
        setup,
        ...o
      }: AgentOptions & {
        context?: ContextState;
        setup?: (scope: AgentHeadless) => void;
      } = {},
    ) => {
      const scope = await createAgent(config, o);
      setup?.(scope);
      await scope.execute(context ?? new ContextState());
      return scope;
    };
    // Answers each model round in turn (see createMockStream).
    //
    // 日本語
    // モデルの各ラウンドに順番に応答します。createMockStream を参照してください。
    const respond = (...rounds: Array<FunctionCall[] | 'stop'>) =>
      mockSendMessageStream.mockImplementation(createMockStream(rounds));
    /** The message parts sent to the model on call `n` (0-based). （0始まりの n 回目の呼び出しで、モデルへ渡したメッセージの parts です。） */
    const sentParts = (n: number) =>
      mockSendMessageStream.mock.calls[n][1].message as Part[];
    /**
     * Sets `experimental.unifiedAgentLoop` for the test. The returned check
     * asserts that the run took the loop it was set to: on the shared loop
     * each round, its model request on a `Turn` and its tool batch, runs in
     * one `runAgentLoop` call, and the current tool step never runs; on the
     * current loop neither the loop nor a `Turn` runs.
     *
     * 日本語
     * テスト用に experimental.unifiedAgentLoop を設定します。返した検証関数で、指定したループを通ったことを確認します。
     * 共有ループでは、Turn によるモデル要求とツールバッチを含む各ラウンドが、1回の runAgentLoop で動きます。現行のツール処理は呼びません。現行ループでは runAgentLoop も Turn も実行しません。
     */
    const useAgentLoop = ({ shared, kernel }: Loop) => {
      vi.spyOn(Config.prototype, 'isUnifiedAgentLoopEnabled').mockReturnValue(
        shared,
      );
      vi.spyOn(Config.prototype, 'isEventBusAgentLoopEnabled').mockReturnValue(
        kernel,
      );
      const turn = vi.spyOn(Turn.prototype, 'run');
      const toolSteps = vi.spyOn(AgentCore.prototype, 'processFunctionCalls');
      vi.mocked(runAgentLoop).mockClear();
      return () => {
        const rounds = shared ? mockSendMessageStream.mock.calls.length : 0;
        expect(turn).toHaveBeenCalledTimes(rounds);
        expect(vi.mocked(runAgentLoop)).toHaveBeenCalledTimes(rounds);
        for (const [options] of vi.mocked(runAgentLoop).mock.calls) {
          expect(options.useEventBus).toBe(kernel);
        }
        if (shared) expect(toolSteps).not.toHaveBeenCalled();
      };
    };
    const expectExecuteError = async (
      scope: AgentHeadless,
      message: string,
      context = new ContextState(),
    ) => {
      await expect(scope.execute(context)).rejects.toThrow(message);
      expect(scope.getTerminateMode()).toBe(AgentTerminateMode.ERROR);
    };

    describe('create (Tool Validation)', () => {
      const prompt = FORK_PROMPT;
      const containerConfig = () =>
        new Config({
          model: DEFAULT_QWEN_MODEL,
          targetDir: process.cwd(),
          cwd: process.cwd(),
          debugMode: false,
          agentExecutionBackend: 'container',
        });
      // Creates the agent with `tool` as its only registry tool and tool name.
      //
      // 日本語
      // レジストリに持つツールとツール名が tool だけのエージェントを作ります。
      const createWithTool = async (
        tool: Record<string, unknown> & { name: string },
        registry = {},
      ) => {
        const { config } = await createMockConfig({
          getTool: vi.fn().mockReturnValue(tool),
          ...registry,
        });
        return createAgent(config, { prompt, tools: { tools: [tool.name] } });
      };

      it('rejects a container requirement through real worktree and approval overlays', async () => {
        const scoped = deriveApprovalModeConfig(
          deriveWorktreeConfig(containerConfig(), process.cwd()),
          ApprovalMode.DEFAULT,
        );
        try {
          await expect(
            createAgent(scoped.config, {
              prompt,
              name: 'unsupported-direct-agent',
            }),
          ).rejects.toThrow('has no execution environment');
          expect(LlmChat).not.toHaveBeenCalled();
          expect(executeToolCall).not.toHaveBeenCalled();
        } finally {
          scoped.cleanup();
        }
      });

      it('allows a required container with its injected environment and no factory', async () => {
        const environment = {} as ExecutionEnvironment;
        const scoped = deriveConfig(containerConfig(), {
          getExecutionEnvironment: () => environment,
        });
        expect(scoped.getExecutionEnvironmentFactory()).toBeUndefined();
        await expect(
          createAgent(scoped, { prompt, name: 'contained-agent' }),
        ).resolves.toBeInstanceOf(AgentHeadless);
      });

      it('should create a AgentHeadless successfully with minimal config', async () => {
        const { config } = await createMockConfig();
        expect(await createAgent(config, { prompt })).toBeInstanceOf(
          AgentHeadless,
        );
      });

      it('should not block creation when a tool may require confirmation', async () => {
        const scope = await createWithTool({
          name: 'risky_tool',
          schema: { parametersJsonSchema: { type: 'object', properties: {} } },
          build: vi.fn().mockReturnValue({
            getDefaultPermission: vi.fn().mockResolvedValue('ask'),
            getConfirmationDetails: vi.fn().mockResolvedValue({
              type: 'exec',
              title: 'Confirm',
              command: 'rm -rf /',
            }),
          }),
        });
        expect(scope).toBeInstanceOf(AgentHeadless);
      });

      it('should succeed if tools do not require confirmation', async () => {
        const scope = await createWithTool({
          name: 'safe_tool',
          schema: { parametersJsonSchema: { type: 'object', properties: {} } },
          build: vi.fn().mockReturnValue({
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          }),
        });
        expect(scope).toBeInstanceOf(AgentHeadless);
      });

      it('should allow creation regardless of tool parameter requirements', async () => {
        const mockToolWithParams = {
          name: 'tool_with_params',
          schema: {
            parametersJsonSchema: {
              type: 'object',
              properties: { path: { type: 'string' } },
              required: ['path'],
            },
          },
          build: vi.fn(),
        };
        const scope = await createWithTool(mockToolWithParams, {
          getAllTools: vi.fn().mockReturnValue([mockToolWithParams]),
        });

        expect(scope).toBeInstanceOf(AgentHeadless);
        expect(mockToolWithParams.build).not.toHaveBeenCalled();
      });
    });

    describe('execute - Initialization and Prompting', () => {
      it('owns createChat and prepareTools before entering the reasoning loop', async () => {
        const { config } = await createMockConfig();
        vi.spyOn(config, 'getHookSystem').mockReturnValue({
          runtimeId: 'headless-runtime',
        } as unknown as ReturnType<Config['getHookSystem']>);
        const scope = await AgentHeadless.create(
          'A',
          config,
          { systemPrompt: '' },
          defaultModelConfig,
          defaultRunConfig,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          'explicit-A',
        );
        const expected = {
          runtimeId: 'headless-runtime',
          sessionId: config.getSessionId(),
          agentId: scope.getCore().subagentId,
        };
        const stages: string[] = [];
        vi.spyOn(scope.getCore(), 'createChat').mockImplementation(async () => {
          stages.push('chat');
          expect(getHookExecutionOwner()).toEqual(expected);
          return {} as LlmChat;
        });
        vi.spyOn(scope.getCore(), 'prepareTools').mockImplementation(
          async () => {
            stages.push('prepare');
            expect(getHookExecutionOwner()).toEqual(expected);
            throw new Error('stop after preparation');
          },
        );
        const foreign = {
          runtimeId: 'other',
          sessionId: 'other',
          agentId: 'B',
        };
        await runWithHookExecutionOwner(foreign, async () => {
          await expect(scope.execute(new ContextState())).rejects.toThrow(
            'stop after preparation',
          );
          expect(getHookExecutionOwner()).toEqual(foreign);
        });
        expect(stages).toEqual(['chat', 'prepare']);
      });

      it('sends an explicit empty tools list for a no-tool agent', async () => {
        const { config } = await createMockConfig();
        mockSendMessageStream.mockImplementation(createMockStream(['stop']));
        const scope = await AgentHeadless.create(
          'metadata-only-agent',
          config,
          { systemPrompt: 'Return metadata.' },
          defaultModelConfig,
          defaultRunConfig,
          { tools: [] },
        );
        await scope.execute(new ContextState());
        expect(mockSendMessageStream.mock.calls[0][1].config.tools).toEqual([]);
      });

      const prompt: PromptConfig = { systemPrompt: 'You are a test agent.' };

      // Runs `promptConfig` against a model that stops at once; returns the
      // system instruction and history LlmChat was built with.
      //
      // 日本語
      // すぐに停止するモデルで promptConfig を使って実行します。
      // LlmChat の構築に使ったシステム指示と履歴を返します。
      const runPrompt = async (
        config: Config,
        promptConfig: PromptConfig,
        context = new ContextState(),
      ) => {
        vi.mocked(LlmChat).mockClear();
        respond('stop');
        await runAgent(config, { prompt: promptConfig, context });
        const [, generationConfig, history] =
          vi.mocked(LlmChat).mock.calls[0] ?? [];
        expect(generationConfig).toBeDefined();
        return {
          system: generationConfig!.systemInstruction as string,
          history,
        };
      };
      // A config with stubbed user memory and, when given, auto-memory prompt.
      //
      // 日本語
      // ユーザーメモリーと、指定した場合は自動メモリーのプロンプトをスタブにした設定です。
      const memoryConfig = async (userMemory: string, autoMemory?: string) => {
        const { config } = await createMockConfig();
        vi.spyOn(config, 'getUserMemory').mockReturnValue(userMemory);
        if (autoMemory !== undefined)
          vi.spyOn(config, 'getAutoMemoryPrompt').mockReturnValue(autoMemory);
        return config;
      };

      it('should correctly template the system prompt and initialize LlmChat', async () => {
        const { config } = await createMockConfig();
        const { system, history } = await runPrompt(
          config,
          { systemPrompt: 'Hello ${name}, your task is ${task}.' },
          contextWith({ name: 'Agent', task: 'Testing' }),
        );

        expect(LlmChat).toHaveBeenCalledTimes(1);
        expect(system).toContain('Hello Agent, your task is Testing.');
        expect(system).toContain('Important Rules:');
        // History should include the environment context.
        //
        // 日本語
        // 履歴に環境のコンテキストが含まれるはずです。
        expect(getInitialChatHistory).toHaveBeenCalledWith(config, undefined, {
          includeDeferredToolsReminder: false,
          includeAvailableSkillsReminder: true,
        });
        expect(history).toEqual([
          userText('<system-reminder>\nEnv Context\n</system-reminder>'),
        ]);
      });

      it('withholds the skills reminder from an agent whose policy denies Skill', async () => {
        // Pins the consumer wiring, not just the predicate. The skill-gate
        // suite calls `willHaveSkillTool()` directly, so hardcoding `true` at
        // the `includeAvailableSkillsReminder` call site keeps that suite green
        // while every skill-denied subagent receives an `<available_skills>`
        // listing it cannot act on — the listing-versus-capability
        // disagreement #12424 exists to remove. A finite allowlist omitting
        // `skill` is one of the two shapes in #12424's measured scope.
        //
        // 日本語
        // 判定関数に加え、利用側の接続も検証します。
        // スキル判定のスイートは willHaveSkillTool() を直接呼ぶため、
        // includeAvailableSkillsReminder の呼び出し側で true を固定しても、そのスイートは通ります。
        // その状態では、スキルを許可されていないすべてのサブエージェントに
        // 利用できない <available_skills> の一覧が表示されます。
        // #12424 で解消する、一覧と実際の利用可否の食い違いです。
        // skill を含まない有限の許可リストは、#12424 の測定対象2ケースのうち1つです。
        const { config } = await createMockConfig();

        vi.mocked(LlmChat).mockClear();
        vi.mocked(getInitialChatHistory).mockClear();
        mockSendMessageStream.mockImplementation(createMockStream(['stop']));

        const toolConfig: ToolConfig = { tools: [ToolNames.READ_FILE] };
        const scope = await AgentHeadless.create(
          'test-agent',
          config,
          { systemPrompt: 'Test prompt' },
          defaultModelConfig,
          defaultRunConfig,
          toolConfig,
        );

        await scope.execute(new ContextState());

        expect(getInitialChatHistory).toHaveBeenCalledWith(config, undefined, {
          includeDeferredToolsReminder: false,
          includeAvailableSkillsReminder: false,
        });
      });

      it('should reuse chat and tools for sequential follow-up turns', async () => {
        const { config, toolRegistry } = await createMockConfig();
        respond('stop', 'stop');
        const scope = await createAgent(config, { prompt });
        const externalMessages = recordEvents(
          scope.getEventEmitter(),
          AgentEventType.EXTERNAL_MESSAGE,
        );

        await scope.execute(contextWith({ task_prompt: 'Initial task' }));
        scope.getCore().recordToolCallStats('stale_tool', true, 25);
        scope.getCore().stats.recordTokens(100, 50);
        await scope.execute(contextWith({ task_prompt: 'Follow-up task' }));

        expect(LlmChat).toHaveBeenCalledTimes(1);
        expect(toolRegistry.warmAll).toHaveBeenCalledTimes(1);
        expect(mockSendMessageStream).toHaveBeenCalledTimes(2);
        expect(sentParts(0)).toEqual([{ text: 'Initial task' }]);
        expect(sentParts(1)).toEqual([
          { text: '[Message from parent agent]: Follow-up task' },
        ]);
        const [firstId, secondId] = mockSendMessageStream.mock.calls.map(
          (args) => args[2],
        );
        expect(firstId).not.toBe(secondId);
        expect(firstId).toMatch(/#0$/);
        expect(secondId).toMatch(/#1$/);
        expect(externalMessages.map((event) => event.text)).toEqual([
          'Follow-up task',
        ]);
        const freshStats = {
          rounds: 1,
          totalToolCalls: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          toolUsage: [],
        };
        expect(scope.getExecutionSummary()).toMatchObject(freshStats);
        expect(scope.getStatistics()).toMatchObject(freshStats);
      });

      it('should continue with atomically claimed finishing inputs', async () => {
        const { config } = await createMockConfig();
        respond('stop', 'stop');
        const scope = await createAgent(config, { prompt });
        const externalEvents = recordEvents(
          scope.getEventEmitter(),
          AgentEventType.EXTERNAL_MESSAGE,
        );

        await scope.execute(contextWith({ task_prompt: 'Initial task' }));
        await scope.executeExternalInputs(
          ['late correction', { kind: 'notification', text: 'monitor fired' }],
          undefined,
          { resetStats: false },
        );

        expect(sentParts(1)).toEqual([
          { text: '[Message from parent agent]: late correction' },
          { text: 'monitor fired' },
        ]);
        expect(
          externalEvents.map(({ kind, text }) => ({ kind, text })),
        ).toEqual([
          { kind: 'message', text: 'late correction' },
          { kind: 'notification', text: 'monitor fired' },
        ]);
        expect(scope.getExecutionSummary()).toMatchObject({ rounds: 2 });
      });

      it('should keep usage rounds unique across finishing input segments', async () => {
        const { config } = await createMockConfig();
        const chunk = partsChunk([{ text: 'Done.' }]);
        mockSendMessageStream.mockImplementation(async () =>
          streamOf({
            ...chunk,
            value: { ...chunk.value, usageMetadata: { totalTokenCount: 1 } },
          }),
        );
        const scope = await createAgent(config, { prompt });
        const usage = recordEvents(
          scope.getEventEmitter(),
          AgentEventType.USAGE_METADATA,
        );

        await scope.execute(new ContextState());
        await scope.executeExternalInputs(['late correction'], undefined, {
          resetStats: false,
        });

        expect(usage.map((event) => event.round)).toEqual([1, 2]);
      });

      it('should preserve statistics for continuation work in the same logical turn', async () => {
        const { config } = await createMockConfig();
        respond('stop', 'stop');
        const scope = await runAgent(config, { prompt });
        const core = scope.getCore();
        core.recordToolCallStats('first_attempt_tool', true, 25);
        core.stats.recordTokens(100, 50);
        const logicalTurnStart = Date.now() - 10_000;
        Object.assign(core.executionStats, {
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          startTimeMs: logicalTurnStart,
        });
        core.stats.start(logicalTurnStart);

        await scope.execute(
          contextWith({ task_prompt: 'Address the stop-hook reason' }),
          undefined,
          { resetStats: false },
        );

        const carried = {
          rounds: 2,
          totalToolCalls: 1,
          successfulToolCalls: 1,
          inputTokens: 100,
          outputTokens: 50,
        };
        expect(scope.getExecutionSummary()).toMatchObject(carried);
        expect(core.executionStats.startTimeMs).toBe(logicalTurnStart);
        expect(core.executionStats.totalDurationMs).toBeGreaterThanOrEqual(
          10_000,
        );
        expect(scope.getStatistics()).toMatchObject({
          ...carried,
          totalDurationMs: expect.any(Number),
        });
      });

      it('should reject concurrent execute calls', async () => {
        const { config } = await createMockConfig();
        let releaseResponse: (() => void) | undefined;
        const responseGate = new Promise<void>((resolve) => {
          releaseResponse = resolve;
        });
        mockSendMessageStream.mockImplementation(async () =>
          (async function* () {
            await responseGate;
            yield partsChunk([{ text: 'Done.' }]);
          })(),
        );

        const scope = await createAgent(config, { prompt });
        const firstExecution = scope.execute(new ContextState());
        await vi.waitFor(() =>
          expect(mockSendMessageStream).toHaveBeenCalledTimes(1),
        );

        await expect(scope.execute(new ContextState())).rejects.toThrow(
          'AgentHeadless does not support concurrent execute() calls.',
        );

        releaseResponse?.();
        await firstExecution;
        expect(mockSendMessageStream).toHaveBeenCalledTimes(1);
      });

      it('should clear the prior result before a failing follow-up turn', async () => {
        const { config } = await createMockConfig();
        mockSendMessageStream
          .mockImplementationOnce(createMockStream(['stop']))
          .mockRejectedValueOnce(new Error('follow-up failed'));

        const scope = await runAgent(config, { prompt });
        expect(scope.getFinalText()).toBe('Done.');
        expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);

        await expectExecuteError(
          scope,
          'follow-up failed',
          contextWith({ task_prompt: 'Follow-up task' }),
        );
        expect(scope.getFinalText()).toBe('');
      });

      it('should append userMemory to the system prompt when available', async () => {
        const { system } = await runPrompt(
          await memoryConfig(
            '# Output language preference: English\nRespond in English.',
          ),
          prompt,
        );
        expect(system).toContain('You are a test agent.');
        expect(system).toContain('Important Rules:');
        expect(system).toContain('# Output language preference: English');
        expect(system).toContain('Respond in English.');
      });

      it('should not append userMemory separator when userMemory is empty', async () => {
        const { system } = await runPrompt(await memoryConfig('', ''), prompt);
        expect(system).toContain('You are a test agent.');
        expect(system).not.toContain('---');
      });

      it('should not append userMemory separator when userMemory is whitespace-only', async () => {
        const { system } = await runPrompt(
          await memoryConfig('   \n\n  ', ''),
          prompt,
        );
        expect(system).not.toContain('---');
      });

      it('should append the auto-memory section to the system prompt when available', async () => {
        const autoMemoryContent = '# auto memory\nMEMORY_INDEX_MARKER';
        const { system } = await runPrompt(
          await memoryConfig('', autoMemoryContent),
          prompt,
        );
        expect(system).toContain('You are a test agent.');
        // The volatile auto-memory section must be present as the trailing
        // block, separated by the `---` suffix separator.
        //
        // 日本語
        // 内容が変わる自動メモリーのセクションは、末尾のブロックとして存在する必要があります。
        // その前に末尾の区切り線 --- を入れます。
        expect(system).toContain('MEMORY_INDEX_MARKER');
        expect(system).toContain('---');
        expect(system.trimEnd().endsWith(autoMemoryContent)).toBe(true);
      });

      it('should replace env history with initialMessages when both initialMessages and systemPrompt are set', async () => {
        const { config } = await createMockConfig();
        const initialMessages = [
          userText('prior user turn'),
          modelText('prior model turn'),
        ];
        const { system, history } = await runPrompt(
          config,
          { systemPrompt: 'System ${name}.', initialMessages },
          contextWith({ name: 'Agent' }),
        );

        // systemPrompt is templated normally.
        //
        // 日本語
        // systemPrompt のテンプレートは通常どおり展開します。
        expect(system).toContain('System Agent.');
        expect(system).toContain('Important Rules:');
        // Env bootstrap is skipped; history is exactly initialMessages.
        //
        // 日本語
        // 環境の初期化を省き、履歴は initialMessages と完全に一致します。
        expect(history).toEqual(initialMessages);
      });

      it('should skip env history when initialMessages is an empty array', async () => {
        const { config } = await createMockConfig();
        vi.mocked(getInitialChatHistory).mockClear();
        const { system, history } = await runPrompt(
          config,
          { systemPrompt: 'System ${name}.', initialMessages: [] },
          contextWith({ name: 'Agent' }),
        );

        expect(system).toContain('System Agent.');
        expect(history).toEqual([]);
        expect(getInitialChatHistory).not.toHaveBeenCalled();
      });

      it('should use renderedSystemPrompt verbatim and bypass templating', async () => {
        const { config } = await createMockConfig();
        const rendered = 'Verbatim parent system prompt ${name}';
        const { system } = await runPrompt(config, {
          renderedSystemPrompt: rendered,
          initialMessages: [userText('hi'), modelText('ok')],
        });
        // No ${name} substitution and no non-interactive rules appended.
        //
        // 日本語
        // ${name} は置き換えず、非対話用のルールも追加しません。
        expect(system).toBe(rendered);
      });

      it('should leave missing template variables literal instead of failing', async () => {
        const { config } = await createMockConfig();
        const { system } = await runPrompt(
          config,
          { systemPrompt: 'Hello ${name}, missing ${missing} and ${baseUrl}.' },
          contextWith({ name: 'Agent' }),
        );
        // Only 'name' is in the context. The unknown keys stay in the rendered
        // prompt, so execute() completes instead of rejecting with ERROR.
        //
        // 日本語
        // コンテキストにあるのは 'name' だけです。不明なキーは描画済みのプロンプトに残り、
        // execute() は ERROR で拒否されず完了します。
        expect(system).toContain(
          'Hello Agent, missing ${missing} and ${baseUrl}.',
        );
      });

      it('should validate that systemPrompt and renderedSystemPrompt are mutually exclusive', async () => {
        const { config } = await createMockConfig();
        const agent = await createAgent(config, {
          name: 'TestAgent',
          prompt: { systemPrompt: 'System', renderedSystemPrompt: 'Rendered' },
        });
        await expectExecuteError(
          agent,
          'PromptConfig cannot have both `systemPrompt` and `renderedSystemPrompt` defined.',
        );
      });
    });

    describe.each(LOOPS)(
      'execute - Execution and Tool Use ($name loop)',
      (loop) => {
        let expectLoop: () => void;
        beforeEach(() => {
          expectLoop = useAgentLoop(loop);
        });
        afterEach(() => expectLoop());

        type Waiter = Parameters<AgentHeadless['setExternalMessageWaiter']>[0];
        // Idle-wait wiring: no queued inputs, `waiter` delivers wake-ups and
        // `predicate` decides whether to wait at all.
        //
        // 日本語
        // 待機中の入力受付です。キューに入力がなく、waiter が待機の解除を通知します。
        // そもそも待機するかは predicate で決めます。
        const idleWaiter =
          (waiter: Waiter, predicate: () => boolean) =>
          (scope: AgentHeadless) => {
            scope.setExternalMessageProvider(() => []);
            scope.setExternalMessageWaiter(waiter);
            scope.setExternalMessageWaitPredicate(predicate);
          };
        const notification = (tag: string) => ({
          kind: 'notification' as const,
          text: `<task-notification>${tag}</task-notification>`,
        });
        const DUP_CALL_1 = 'Duplicate provider tool call id "call_1"';
        // A list_files call reusing provider id 'call_1', normalized as the chat
        // would with `usedIds` already taken.
        //
        // 日本語
        // プロバイダー ID 'call_1' を再利用する list_files 呼び出しです。
        // usedIds ですでに使われた ID として、チャットと同じように正規化します。
        const collidingCall = (
          args: Record<string, unknown>,
          usedIds = new Set(['call_1']),
        ) =>
          normalizeModelToolCallIds(
            [fnCall('list_files', args, 'call_1')],
            usedIds,
            new Set<string>(),
          )[0]!.functionCall!;
        const historyHasCall1 = () =>
          mockGetHistoryToolCallFingerprints.mockReturnValue(
            new Map([
              ['call_1', getToolCallFingerprint('list_files', { path: '.' })],
            ]),
          );
        // The first part sent on model call `n` is the duplicate-id error for `id`.
        //
        // 日本語
        // モデルの n 回目の呼び出しで渡す最初の part は、id の重複エラーです。
        const expectDuplicateResponse = (n: number, id: string) => {
          const response = sentParts(n)[0].functionResponse;
          expect(response?.id).toBe(id);
          expect(response?.response?.['error']).toContain(DUP_CALL_1);
        };
        const responseFor = (parts: Part[], id: string) =>
          parts.find((part) => part.functionResponse?.id === id)
            ?.functionResponse;
        const errorFor = (parts: Part[], id: string) =>
          responseFor(parts, id)?.response?.['error'];
        // Runs a 'fork' agent over one round of `calls` then a stop, with getTool
        // backed by `getTool`; returns the parts sent back on the second call.
        //
        // 日本語
        // 'fork' エージェントで calls のラウンドを1回実行し、その後停止します。
        // getTool でツールを解決し、2回目の呼び出しでモデルへ返した parts を取得します。
        const runFork = async (
          getTool: (name: string) => unknown,
          calls: FunctionCall[],
          tools: ToolConfig,
          options: Parameters<typeof runAgent>[1] = {},
        ) => {
          const { config } = await createMockConfig({
            getTool: vi.fn(getTool),
          });
          respond(calls, 'stop');
          await runAgent(config, {
            name: 'fork',
            prompt: FORK_PROMPT,
            tools,
            ...options,
          });
          return sentParts(1);
        };
        // A fork whose only tool is read_file, called once on README.md.
        //
        // 日本語
        // read_file だけを使う分岐です。README.md に対して1回呼び出します。
        const runReadFileFork = async (executionAllowedTools: string[]) => {
          const toolDef = decl(ToolNames.READ_FILE, 'Reads a file');
          const tool = mockTool(toolDef);
          const parts = await runFork(
            () => tool,
            [call(ToolNames.READ_FILE, { path: 'README.md' }, 'call_read')],
            { tools: [toolDef], executionAllowedTools },
          );
          return { tool, response: parts[0]?.functionResponse };
        };
        /** `count` single-call rounds with ids `${prefix}_1`, `${prefix}_2`, ... （1回の呼び出しを含むラウンドを count 回用意し、ID は ${prefix}_1、${prefix}_2 のように付けます。） */
        const rounds = (
          count: number,
          name: string,
          args: Record<string, unknown>,
          prefix: string,
        ) =>
          Array.from({ length: count }, (_, index) => [
            call(name, args, `${prefix}_${index + 1}`),
          ]);

        it('should terminate with GOAL if no outputs are expected and model stops', async () => {
          const { config } = await createMockConfig();
          respond('stop');
          const scope = await runAgent(config); // No ToolConfig, No OutputConfig（ToolConfig も OutputConfig も指定しません。）

          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
          expect(mockSendMessageStream).toHaveBeenCalledTimes(1);
          expect(sentParts(0)).toEqual([{ text: 'Get Started!' }]);
        });

        it('should terminate with GOAL when model provides final text', async () => {
          const { config } = await createMockConfig();
          respond('stop');
          const scope = await runAgent(config);

          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
          expect(mockSendMessageStream).toHaveBeenCalledTimes(1);
        });

        it('should wait for external notification after a no-tool response', async () => {
          const { config } = await createMockConfig();
          respond('stop', 'stop');
          type Wake = Array<ReturnType<typeof notification>>;
          let resolveWait: ((inputs: Wake) => void) | undefined;
          const waitForExternalMessages = vi.fn(
            (_signal: AbortSignal) =>
              new Promise<Wake>((resolve) => {
                resolveWait = resolve;
              }),
          );
          let shouldWait = true;
          const scope = await createAgent(config);
          idleWaiter(waitForExternalMessages, () => shouldWait)(scope);

          const executePromise = scope.execute(new ContextState());
          await vi.waitFor(() =>
            expect(waitForExternalMessages).toHaveBeenCalled(),
          );
          shouldWait = false;
          resolveWait?.([notification('event')]);
          await executePromise;

          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
          expect(mockSendMessageStream).toHaveBeenCalledTimes(2);
          expect(sentParts(1)).toEqual([{ text: notification('event').text }]);
        });

        it('should finalize after an empty wake when no owner monitor remains running', async () => {
          const { config } = await createMockConfig();
          respond('stop');
          let shouldWait = true;
          const waitForExternalMessages = vi.fn(async () => {
            shouldWait = false;
            return [];
          });
          const scope = await runAgent(config, {
            setup: idleWaiter(waitForExternalMessages, () => shouldWait),
          });

          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
          expect(scope.getFinalText()).toBe('Done.');
          expect(waitForExternalMessages).toHaveBeenCalledTimes(1);
          expect(mockSendMessageStream).toHaveBeenCalledTimes(1);
        });

        it('should skip idle wait when the predicate flips false before wait registration', async () => {
          const { config } = await createMockConfig();
          respond('stop');
          let predicateCalls = 0;
          const waitForExternalMessages = vi.fn(async () => [
            notification('late'),
          ]);
          const scope = await runAgent(config, {
            setup: idleWaiter(
              waitForExternalMessages,
              () => ++predicateCalls === 1,
            ),
          });

          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
          expect(scope.getFinalText()).toBe('Done.');
          expect(waitForExternalMessages).not.toHaveBeenCalled();
          expect(mockSendMessageStream).toHaveBeenCalledTimes(1);
        });

        it('should keep waiting after an empty wake while an owner monitor is still running', async () => {
          const { config } = await createMockConfig();
          respond('stop', 'stop');
          let shouldWait = true;
          let waitCalls = 0;
          const waitForExternalMessages = vi.fn(async () => {
            if (++waitCalls === 1) return [];
            shouldWait = false;
            return [notification('event')];
          });
          const scope = await runAgent(config, {
            setup: idleWaiter(waitForExternalMessages, () => shouldWait),
          });

          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
          expect(waitForExternalMessages).toHaveBeenCalledTimes(2);
          expect(mockSendMessageStream).toHaveBeenCalledTimes(2);
          expect(sentParts(1)).toEqual([{ text: notification('event').text }]);
        });

        it('should drain queued external notification before finalizing', async () => {
          const { config } = await createMockConfig();
          respond('stop', 'stop');
          const pendingInputs = [notification('terminal')];
          const scope = await runAgent(config, {
            setup: (s) =>
              s.setExternalMessageProvider(() => pendingInputs.splice(0)),
          });

          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
          expect(mockSendMessageStream).toHaveBeenCalledTimes(2);
          expect(sentParts(1)).toEqual([
            { text: notification('terminal').text },
          ]);
        });

        it('should not idle-wait when max turns prevents another round', async () => {
          const { config } = await createMockConfig();
          const waitForExternalMessages = vi.fn(async () => []);
          respond('stop');
          const scope = await runAgent(config, {
            run: { ...defaultRunConfig, max_turns: 1 },
            setup: idleWaiter(waitForExternalMessages, () => true),
          });

          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.MAX_TURNS);
          expect(waitForExternalMessages).not.toHaveBeenCalled();
        });

        it('should execute external tools and provide the response to the model', async () => {
          const { config, inv, toolConfig } = await setupListFiles();
          // Turn 1: the model calls the external tool. Turn 2: it stops.
          //
          // 日本語
          // ターン1でモデルが外部ツールを呼び出し、ターン2で停止します。
          respond([call('list_files', { path: '.' }, 'call_1')], 'stop');
          const scope = await runAgent(config, { tools: toolConfig });

          // The tool output goes back to the model as a functionResponse part.
          //
          // 日本語
          // ツールの出力は functionResponse の part としてモデルへ返ります。
          const parts = sentParts(1);
          expect(Array.isArray(parts)).toBe(true);
          expect(parts[0].functionResponse?.response?.['output']).toBe(
            'file1.txt\nfile2.ts',
          );
          expect(inv.execute).toHaveBeenCalledTimes(1);
          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
        });

        it('ends with TIMEOUT before running the calls of a round that outlived the time limit', async () => {
          const { config, inv, toolConfig } = await setupListFiles();
          vi.useFakeTimers();
          try {
            mockSendMessageStream.mockImplementation(async () => {
              // The model answers after the agent's time limit has passed.
              //
              // 日本語
              // モデルはエージェントの制限時間を過ぎてから応答します。
              await new Promise((resolve) => setTimeout(resolve, 2 * 60_000));
              return streamOf(callsChunk([call('list_files', {}, 'call_1')]));
            });
            const scope = await createAgent(config, {
              tools: toolConfig,
              run: { max_turns: 5, max_time_minutes: 1 },
            });
            const run = scope.execute(new ContextState());
            await vi.advanceTimersByTimeAsync(2 * 60_000);
            await run;
            expect(scope.getTerminateMode()).toBe(AgentTerminateMode.TIMEOUT);
            expect(mockSendMessageStream).toHaveBeenCalledTimes(1);
            expect(inv.execute).not.toHaveBeenCalled();
          } finally {
            vi.useRealTimers();
          }
        });

        it('keeps declarations unchanged while enforcing the execution allowlist', async () => {
          const readFileToolDef = decl(ToolNames.READ_FILE, 'Reads a file');
          const editFileToolDef = decl(ToolNames.EDIT, 'Edits a file');
          const readFileInvocation = invocation(
            { path: 'README.md' },
            'Read README.md',
            toolResult('file contents'),
          );
          const editFileInvocation = invocation(
            { path: 'README.md' },
            'Edit README.md',
            vi.fn(),
            'ask',
          );
          const readFileTool = mockTool(
            readFileToolDef,
            readFileInvocation,
            builtin('Read File', 'Reads a file'),
          );
          const editFileTool = mockTool(
            editFileToolDef,
            editFileInvocation,
            builtin('Edit File', 'Edits a file', 'EDIT'),
          );
          const [emitter, toolCallEvents, toolResultEvents, approvalEvents] =
            eventLog(
              AgentEventType.TOOL_CALL,
              AgentEventType.TOOL_RESULT,
              AgentEventType.TOOL_WAITING_APPROVAL,
            );

          const executionAllowedTools: string[] = [ToolNames.READ_FILE];
          const secondRoundParts = await runFork(
            byName(readFileTool, editFileTool),
            [
              call(ToolNames.READ_FILE, { path: 'README.md' }, 'call_read'),
              call(
                ToolNames.EDIT,
                { path: 'README.md', old_string: 'a', new_string: 'b' },
                'call_edit',
              ),
            ],
            {
              tools: [readFileToolDef, editFileToolDef],
              executionAllowedTools,
            },
            {
              emitter,
              // Widening the caller's array after create must not take effect.
              //
              // 日本語
              // 作成後に呼び出し側の配列へ項目を追加しても、許可範囲は変わらないはずです。
              setup: () => executionAllowedTools.push(ToolNames.EDIT),
            },
          );

          const sentDeclarations =
            mockSendMessageStream.mock.calls[0][1].config.tools[0]
              .functionDeclarations;
          expect(sentDeclarations).toStrictEqual([
            readFileToolDef,
            editFileToolDef,
          ]);
          expect(JSON.stringify(sentDeclarations)).toBe(
            JSON.stringify([readFileToolDef, editFileToolDef]),
          );
          expect(readFileTool.build).toHaveBeenCalled();
          expect(readFileInvocation.execute).toHaveBeenCalledTimes(1);
          expect(editFileTool.build).not.toHaveBeenCalled();
          expect(editFileInvocation.execute).not.toHaveBeenCalled();
          expect(approvalEvents).toHaveLength(0);

          expect(
            secondRoundParts.map((part) => part.functionResponse?.id),
          ).toEqual(['call_read', 'call_edit']);
          const deniedResponse = responseFor(secondRoundParts, 'call_edit');
          expect(deniedResponse?.name).toBe(ToolNames.EDIT);
          expect(deniedResponse?.response?.['error']).toContain(
            'execution allowlist',
          );
          expect(deniedResponse?.response?.['error']).not.toContain(
            'fork_tools',
          );
          expect(deniedResponse?.response?.['error']).not.toContain(
            'not found',
          );
          expect(toolCallEvents.map((event) => event.callId).sort()).toEqual([
            'call_edit',
            'call_read',
          ]);
          expect(
            toolResultEvents
              .map(({ callId, success }) => ({ callId, success }))
              .sort((left, right) => left.callId.localeCompare(right.callId)),
          ).toEqual([
            { callId: 'call_edit', success: false },
            { callId: 'call_read', success: true },
          ]);
        });

        it('treats an empty execution allowlist as deny-all', async () => {
          const { tool, response } = await runReadFileFork([]);

          expect(tool.build).not.toHaveBeenCalled();
          expect(response?.id).toBe('call_read');
          expect(response?.response?.['error']).toContain(
            'No tools are allowed',
          );
        });

        it('caps and decouples the execution allowlist denial message', async () => {
          const { tool, response } = await runReadFileFork(
            Array.from(
              { length: 12 },
              (_, index) => `tool_${index}_${'x'.repeat(50)}`,
            ),
          );

          const error = response?.response?.['error'];
          expect(error).toContain('execution allowlist');
          expect(error).toContain('(+4 more)');
          expect(error).not.toContain('fork_tools');
          expect(String(error).length).toBeLessThan(400);
          expect(tool.build).not.toHaveBeenCalled();
        });

        it('matches an exact MCP server allowlist entry without crossing server boundaries', async () => {
          const githubName = normalizeToolNameForProvider(
            'mcp__github__search',
          );
          const enterpriseName = normalizeToolNameForProvider(
            'mcp__github-enterprise__search',
          );
          const githubDef = decl(githubName, 'Search GitHub');
          const enterpriseDef = decl(
            enterpriseName,
            'Search GitHub Enterprise',
          );
          const githubInvocation = invocation(
            {},
            'Search GitHub',
            toolResult('github result'),
          );
          const enterpriseTool = mockTool(
            enterpriseDef,
            undefined,
            mcp('github-enterprise', 'search'),
          );
          const responses = await runFork(
            byName(
              mockTool(githubDef, githubInvocation, mcp('github', 'search')),
              enterpriseTool,
            ),
            [
              call(githubName, {}, 'call_github'),
              call(enterpriseName, {}, 'call_enterprise'),
            ],
            {
              tools: [githubDef, enterpriseDef],
              executionAllowedTools: ['mcp__github'],
            },
          );

          expect(githubInvocation.execute).toHaveBeenCalledTimes(1);
          expect(enterpriseTool.build).not.toHaveBeenCalled();
          expect(errorFor(responses, 'call_enterprise')).toContain(
            'execution allowlist',
          );
        });

        it('lets mcp__* match MCP tools without matching built-in tools', async () => {
          const mcpName = normalizeToolNameForProvider('mcp__github__search');
          const mcpDef = decl(mcpName, 'Search GitHub');
          const builtinDef = decl(ToolNames.READ_FILE, 'Read a file');
          const mcpInvocation = invocation(
            {},
            'Search GitHub',
            toolResult('github result'),
          );
          const builtinTool = mockTool(builtinDef);
          const responses = await runFork(
            byName(
              mockTool(mcpDef, mcpInvocation, mcp('github', 'search')),
              builtinTool,
            ),
            [
              call(mcpName, {}, 'call_mcp'),
              call(ToolNames.READ_FILE, { path: 'README.md' }, 'call_builtin'),
            ],
            { tools: [mcpDef, builtinDef], executionAllowedTools: ['mcp__*'] },
          );

          expect(mcpInvocation.execute).toHaveBeenCalledTimes(1);
          expect(builtinTool.build).not.toHaveBeenCalled();
          expect(errorFor(responses, 'call_builtin')).toContain(
            'execution allowlist',
          );
        });

        it('matches long MCP wildcard patterns by raw server identity and boundary', async () => {
          const serverSuffix = 'a'.repeat(80);
          const allowedServer = `repo.${serverSuffix}`;
          const deniedServer = `repo/${serverSuffix}`;
          const boundaryDeniedServer = `${allowedServer}__evil`;
          const readToolOf = (server: string) =>
            normalizeToolNameForProvider(`mcp__${server}__read`);
          const allowedName = readToolOf(allowedServer);
          const deniedName = readToolOf(deniedServer);
          const boundaryDeniedName = readToolOf(boundaryDeniedServer);
          const allowedDef = decl(allowedName, 'Reads from repo.bad');
          const deniedDef = decl(deniedName, 'Reads from repo/bad');
          const boundaryDeniedDef = decl(
            boundaryDeniedName,
            'Reads from a server with a shared raw prefix',
          );
          const allowedInvocation = invocation(
            {},
            'Read from repo.bad',
            toolResult('repo result'),
          );
          const deniedTool = mockTool(
            deniedDef,
            undefined,
            mcp(deniedServer, 'read', false),
          );
          const boundaryDeniedTool = mockTool(
            boundaryDeniedDef,
            undefined,
            mcp(boundaryDeniedServer, 'read', false),
          );
          const responses = await runFork(
            byName(
              mockTool(
                allowedDef,
                allowedInvocation,
                mcp(allowedServer, 'read'),
              ),
              deniedTool,
              boundaryDeniedTool,
            ),
            [
              call(allowedName, {}, 'call_repo'),
              call(deniedName, {}, 'call_repo2'),
              call(boundaryDeniedName, {}, 'call_boundary'),
            ],
            {
              tools: [allowedDef, deniedDef, boundaryDeniedDef],
              executionAllowedTools: [`mcp__${allowedServer}__*`],
            },
          );

          expect(allowedName).not.toBe(deniedName);
          expect(allowedInvocation.execute).toHaveBeenCalledTimes(1);
          expect(deniedTool.build).not.toHaveBeenCalled();
          expect(boundaryDeniedTool.build).not.toHaveBeenCalled();
          expect(errorFor(responses, 'call_repo2')).toContain(
            'execution allowlist',
          );
          expect(errorFor(responses, 'call_boundary')).toContain(
            'execution allowlist',
          );
        });

        it('should ignore duplicate provider tool-call ids across rounds', async () => {
          const { config, inv, toolConfig } = await setupListFiles();
          respond(
            [call('list_files', { path: '.' }, 'call_1')],
            [collidingCall({ path: '.' })],
            'stop',
          );
          const [emitter, toolCallEvents, toolResultEvents] = eventLog(
            AgentEventType.TOOL_CALL,
            AgentEventType.TOOL_RESULT,
          );
          const scope = await runAgent(config, { tools: toolConfig, emitter });

          expect(inv.execute).toHaveBeenCalledTimes(1);
          expect(toolCallEvents).toHaveLength(2);
          expect(toolResultEvents).toHaveLength(2);
          expect(toolCallEvents[0].callId).toBe('call_1');
          expect(toolResultEvents[0].callId).toBe('call_1');
          expect(toolCallEvents[1].callId).toMatch(
            /^call_1__qwen_dup_2:duplicate:/,
          );
          expect(toolResultEvents[1].callId).toBe(toolCallEvents[1].callId);
          expect(toolResultEvents[1].error).toContain(DUP_CALL_1);
          expectDuplicateResponse(2, 'call_1__qwen_dup_2');
          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
        });

        it('should stop repeated duplicate provider tool-call responses', async () => {
          const { config, inv, toolConfig } = await setupListFiles();
          const duplicate = collidingCall({ path: '.' });
          respond(
            [call('list_files', { path: '.' }, 'call_1')],
            [duplicate],
            [duplicate, call('list_files', { path: './fresh' }, 'call_2')],
          );
          const [emitter, toolResultEvents] = eventLog(
            AgentEventType.TOOL_RESULT,
          );
          const scope = await runAgent(config, { tools: toolConfig, emitter });

          expect(inv.execute).toHaveBeenCalledTimes(1);
          expect(mockSendMessageStream).toHaveBeenCalledTimes(3);
          expect(toolResultEvents).toHaveLength(2);
          expect(toolResultEvents[1].error).toContain(DUP_CALL_1);
          expectDuplicateResponse(2, 'call_1__qwen_dup_2');
          expect(scope.getTerminateMode()).toBe(
            AgentTerminateMode.LOOP_DETECTED,
          );
        });

        const setupMissingDirectory = () => {
          const missingPath = '/workspace/project/missing-directory';
          return setupReadTool(
            decl('list_directory', 'Lists a directory'),
            invocation(
              { path: missingPath },
              'List directory',
              toolResult(
                'Error: ENOENT: no such file or directory, scandir ' +
                  missingPath,
                'Directory not found',
              ),
            ),
            'List Directory',
            'List directory contents',
          ).then((setup) => ({ ...setup, args: { path: missingPath } }));
        };

        it('runs repeated identical tool calls without a reminder or a stop', async () => {
          const { config, inv, toolConfig, args } =
            await setupMissingDirectory();
          respond(...rounds(8, 'list_directory', args, 'call'), 'stop');
          const scope = await runAgent(config, { tools: toolConfig });

          expect(mockSendMessageStream).toHaveBeenCalledTimes(9);
          expect(inv.execute).toHaveBeenCalledTimes(8);
          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
          for (let n = 1; n < 9; n++) {
            expect(sentParts(n).every((part) => part.text === undefined)).toBe(
              true,
            );
          }
        });

        it('stops on the first tool call past an explicit maxToolCallsPerTurn', async () => {
          const { config, inv, toolConfig, args } =
            await setupMissingDirectory();
          vi.spyOn(config, 'getMaxToolCallsPerTurn').mockReturnValue(3);
          respond(...rounds(5, 'list_directory', args, 'call'), 'stop');
          const [emitter, finishEvents] = eventLog(AgentEventType.FINISH);
          emitter.on(AgentEventType.ERROR, () => undefined);
          const scope = await runAgent(config, { tools: toolConfig, emitter });

          expect(mockSendMessageStream).toHaveBeenCalledTimes(4);
          expect(inv.execute).toHaveBeenCalledTimes(3);
          expect(scope.getTerminateMode()).toBe(
            AgentTerminateMode.LOOP_DETECTED,
          );
          expect(finishEvents[0].loopType).toBe('turn_tool_call_cap');
        });

        it('should ignore duplicate provider tool-call ids already present in chat history', async () => {
          const { config, inv, toolConfig } = await setupListFiles();
          historyHasCall1();
          respond([collidingCall({ path: '.' })], 'stop');
          const [emitter, toolCallEvents, toolResultEvents] = eventLog(
            AgentEventType.TOOL_CALL,
            AgentEventType.TOOL_RESULT,
          );
          const scope = await runAgent(config, { tools: toolConfig, emitter });

          expect(inv.execute).not.toHaveBeenCalled();
          expect(toolCallEvents).toHaveLength(1);
          expect(toolResultEvents).toHaveLength(1);
          expect(toolCallEvents[0].callId).toMatch(
            /^call_1__qwen_dup_2:duplicate:/,
          );
          expect(toolResultEvents[0].callId).toBe(toolCallEvents[0].callId);
          expect(toolResultEvents[0].error).toContain(DUP_CALL_1);
          expectDuplicateResponse(1, 'call_1__qwen_dup_2');
          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
        });

        it('should execute an id-colliding tool call whose args differ from the handled call', async () => {
          const { config, inv, toolConfig } = await setupListFiles(
            { path: 'src' },
            'src/main.ts',
            'Listed 1 file',
          );
          historyHasCall1();
          respond([collidingCall({ path: 'src' })], 'stop');
          const [emitter, toolResultEvents] = eventLog(
            AgentEventType.TOOL_RESULT,
          );
          const scope = await runAgent(config, { tools: toolConfig, emitter });

          expect(inv.execute).toHaveBeenCalledTimes(1);
          expect(toolResultEvents).toHaveLength(1);
          expect(toolResultEvents[0].callId).toBe('call_1__qwen_dup_2');
          expect(toolResultEvents[0].error).toBeUndefined();
          const response = sentParts(1)[0].functionResponse;
          expect(response?.id).toBe('call_1__qwen_dup_2');
          expect(response?.response?.['error']).toBeUndefined();
          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
        });

        it('should keep suppressing replays of the original call after an id-colliding execution', async () => {
          const { config, inv, toolConfig } = await setupListFiles(
            { path: '.' },
            'file1.txt',
            'Listed 1 file',
          );
          // Rounds share one usedIds set so the collisions get _2 and _3
          // suffixes, mirroring how normalization accumulates across rounds.
          //
          // 日本語
          // ラウンドで usedIds を共有するため、衝突した ID には _2 と _3 の接尾辞が付きます。
          // ラウンドをまたいで正規化の履歴を蓄積する実際の挙動に合わせます。
          const usedIds = new Set(['call_1']);
          const round2Call = collidingCall({ path: 'src' }, usedIds);
          const round3Call = collidingCall({ path: '.' }, usedIds);
          respond(
            [call('list_files', { path: '.' }, 'call_1')],
            [round2Call],
            [round3Call],
            'stop',
          );
          const scope = await runAgent(config, { tools: toolConfig });

          // Round 1 (original) and round 2 (different-args collision) execute;
          // round 3 replays the ORIGINAL call under the reused id and must be
          // suppressed — first-occurrence recording keeps the id naming the
          // round-1 call even after the collision executed.
          //
          // 日本語
          // 元のラウンド1と、異なる引数で ID が衝突したラウンド2は実行します。
          // ラウンド3は再利用した ID で最初の呼び出しを再送するので、実行を抑止する必要があります。
          // 最初の出現を記録するため、衝突した呼び出しを実行した後も、
          // ID はラウンド1の呼び出しを指します。
          expect(inv.execute).toHaveBeenCalledTimes(2);
          expect(mockSendMessageStream).toHaveBeenCalledTimes(4);
          expectDuplicateResponse(3, 'call_1__qwen_dup_3');
          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
        });

        it('should track refused and allowed replays independently when they reuse an id', async () => {
          const { config, inv, toolConfig } = await setupListFiles();
          const usedIds = new Set<string>();
          const denied = () =>
            normalizeModelToolCallIds(
              [fnCall('write_file', { file_path: 'x.txt' }, 'call_1')],
              usedIds,
              new Set<string>(),
            )[0]!.functionCall!;
          respond(
            [denied()],
            [collidingCall({ path: '.' }, usedIds)],
            [denied()],
            [collidingCall({ path: '.' }, usedIds)],
            'stop',
          );
          const scope = await runAgent(config, { tools: toolConfig });

          expect(inv.execute).toHaveBeenCalledOnce();
          expect(errorFor(sentParts(1), 'call_1')).toContain(
            'Tool "write_file" not found',
          );
          if (loop.shared) {
            expectDuplicateResponse(3, 'call_1__qwen_dup_3');
          } else {
            expect(errorFor(sentParts(3), 'call_1__qwen_dup_3')).toContain(
              'Tool "write_file" not found',
            );
          }
          expectDuplicateResponse(4, 'call_1__qwen_dup_4');
          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
        });

        it('should refuse a missing tool name even when a tool is named unknown', async () => {
          const toolDef = decl('unknown', 'A custom tool');
          const tool = mockTool(toolDef);
          const responses = await runFork(
            () => tool,
            [{ id: 'call_missing', args: {} }],
            { tools: [toolDef], executionAllowedTools: ['unknown'] },
          );

          expect(tool.build).not.toHaveBeenCalled();
          expect(errorFor(responses, 'call_missing')).toContain(
            'Tool "undefined" not found',
          );
        });

        it('should execute only the first duplicate functionCall id in one model turn', async () => {
          const { config, inv, toolConfig } = await setupListFiles(
            { path: 'a' },
            'file1.txt',
            'Listed 1 file',
          );
          respond(
            [
              call('list_files', { path: 'a' }, 'dup_id_0001'),
              call('list_files', { path: 'b' }, 'dup_id_0001'),
            ],
            'stop',
          );
          await runAgent(config, { tools: toolConfig });

          expect(inv.execute).toHaveBeenCalledOnce();
          expect(
            sentParts(1)
              .map((part) => part.functionResponse?.id)
              .filter((id): id is string => Boolean(id)),
          ).toEqual(['dup_id_0001']);
        });

        it('should report unauthorized tool names before duplicate provider ids', async () => {
          const { config, inv, toolConfig } = await setupListFiles();
          respond(
            [call('list_files', { path: '.' }, 'call_reused')],
            [
              call(
                'write_file',
                { path: 'x.txt', content: 'x' },
                'call_reused',
              ),
            ],
            'stop',
          );
          const scope = await runAgent(config, { tools: toolConfig });

          expect(inv.execute).toHaveBeenCalledTimes(1);
          const response = sentParts(2)[0].functionResponse;
          expect(response?.id).toBe('call_reused');
          expect(response?.name).toBe('write_file');
          expect(response?.response?.['error']).toContain(
            'Tool "write_file" not found',
          );
          expect(response?.response?.['error']).not.toContain(
            'Duplicate provider tool call id',
          );
          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
        });
      },
    );

    describe('execute - Termination and Recovery', () => {
      const promptConfig: PromptConfig = { systemPrompt: 'Execute task.' };

      it('should terminate with MAX_TURNS if the limit is reached', async () => {
        const { config } = await createMockConfig();
        // Model keeps calling tools repeatedly
        //
        // 日本語
        // モデルは繰り返しツールを呼び出します。
        respond(
          [call('list_files', { path: '/test' })],
          [call('list_files', { path: '/test2' })],
          // This turn should not happen
          //
          // 日本語
          // このターンは実行されないはずです。
          [call('list_files', { path: '/test3' })],
        );
        const scope = await runAgent(config, {
          run: { ...defaultRunConfig, max_turns: 2 },
        });

        expect(mockSendMessageStream).toHaveBeenCalledTimes(2);
        expect(scope.getTerminateMode()).toBe(AgentTerminateMode.MAX_TURNS);
      });

      it('should treat max_turns 0 as an unlimited turn budget', async () => {
        const { config } = await createMockConfig();
        respond(
          [call('list_files', { path: '/test' })],
          [call('list_files', { path: '/test2' })],
          'stop',
        );
        const scope = await runAgent(config, {
          run: { ...defaultRunConfig, max_turns: 0 },
        });

        expect(mockSendMessageStream).toHaveBeenCalledTimes(3);
        expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
      });

      it('should terminate with TIMEOUT if the time limit is reached during an LLM call', async () => {
        // Use fake timers to reliably test timeouts
        //
        // 日本語
        // タイムアウトを安定して検証するため偽タイマーを使います。
        vi.useFakeTimers();

        try {
          const { config } = await createMockConfig();
          const runConfig: RunConfig = { max_time_minutes: 5, max_turns: 100 };

          // We need to control the resolution of the sendMessageStream promise to advance the timer during execution.
          //
          // 日本語
          // 実行中にタイマーを進められるよう、sendMessageStream の Promise がいつ解決するかを制御します。
          let resolveStream: (
            value: AsyncGenerator<unknown, void, unknown>,
          ) => void;
          const streamPromise = new Promise<
            AsyncGenerator<unknown, void, unknown>
          >((resolve) => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            resolveStream = resolve as any;
          });

          // The LLM call will hang until we resolve the promise.
          //
          // 日本語
          // LLM の呼び出しは、テストが Promise を解決するまで待機します。
          mockSendMessageStream.mockReturnValue(streamPromise);

          const scope = await AgentHeadless.create(
            'test-agent',
            config,
            promptConfig,
            defaultModelConfig,
            runConfig,
          );

          const runPromise = scope.execute(new ContextState());

          // Advance time beyond the limit (6 minutes) while the agent is awaiting the LLM response.
          //
          // 日本語
          // エージェントが LLM の応答を待つ間に、制限時間の6分を超えるまで時計を進めます。
          await vi.advanceTimersByTimeAsync(6 * 60 * 1000);

          // Now resolve the stream. The model returns 'stop'.
          //
          // 日本語
          // ストリームを解決します。モデルは 'stop' を返します。
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          resolveStream!(createMockStream(['stop'])() as any);

          await runPromise;

          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.TIMEOUT);
          expect(mockSendMessageStream).toHaveBeenCalledTimes(1);
        } finally {
          vi.useRealTimers();
        }
      });

      it('should terminate with ERROR if the model call throws', async () => {
        const { config } = await createMockConfig();
        mockSendMessageStream.mockRejectedValue(new Error('API Failure'));
        await expectExecuteError(await createAgent(config), 'API Failure');
      });

      it('retains the failure message across the rethrow so the caller can report it (#13597)', async () => {
        const { config } = await createMockConfig();
        mockSendMessageStream.mockRejectedValue(new Error('API Failure'));
        const scope = await createAgent(config);
        expect(scope.getLastError()).toBeUndefined();
        await expectExecuteError(scope, 'API Failure');
        expect(scope.getLastError()).toBe('API Failure');
      });

      it('does not carry a stale failure cause into a re-executed run (#13597)', async () => {
        const { config } = await createMockConfig();
        // Run 1 rejects, so the instance retains a cause.
        //
        // 日本語
        // 1回目の実行が拒否され、インスタンスに原因が残ります。
        mockSendMessageStream.mockRejectedValue(new Error('API Failure'));
        const scope = await createAgent(config);
        await expectExecuteError(scope, 'API Failure');
        expect(scope.getLastError()).toBe('API Failure');

        // Run 2 on the same instance (stop-hook continuation, resident turns)
        // ends in ERROR by *returning* rather than throwing: the loop result
        // carries the mode and executeTurn copies it without writing a message
        // (agent-core.ts ends a run this way on the empty-tool-response-parts
        // arm). Run 2 must not report run 1's cause — otherwise the parent
        // reads '(terminate mode: ERROR). API Failure' for a failure that had a
        // different one and debugs the wrong thing. This is the mirror of the
        // stale loopType attribution #9450 fixed for the field reset below it.
        //
        // 日本語
        // 同じインスタンスを使う2回目の実行は、停止フックからの継続や常駐エージェントのターンに相当します。
        // 例外を投げず戻り値で ERROR を返します。ループの結果にはモードが入り、
        // executeTurn はメッセージを書き込まず、モードだけをコピーします。
        // agent-core.ts はツール応答の parts が空の場合に、
        // この方法で実行を終えます。2回目の実行は1回目の原因を報告してはいけません。
        // 別の原因なのに親が '(terminate mode: ERROR). API Failure' を読むと、
        // 調査する対象を誤ります。同様に、古い loopType の紐づけは
        // #9450 でこのフィールドの下にあるリセット処理によって修正されています。
        vi.spyOn(scope.getCore(), 'runReasoningLoop').mockResolvedValue({
          text: '',
          terminateMode: AgentTerminateMode.ERROR,
          turnsUsed: 1,
          loopType: null,
        });
        await scope.execute(new ContextState());
        expect(scope.getTerminateMode()).toBe(AgentTerminateMode.ERROR);
        expect(scope.getLastError()).toBeUndefined();
      });

      it('retains the chat-creation failure message on the non-throwing ERROR path (#13597)', async () => {
        const { config } = await createMockConfig();
        const scope = await createAgent(config);
        // A provider/auth initialization failure that makes `createChat`
        // return undefined is the rare early return (workflow-orchestrator
        // calls it "the rare `createChat` early return"). It sets ERROR by
        // returning, so nothing rethrows and this assignment is the only thing
        // that can tell the parent why the run stopped — without it the reason
        // line regresses to the bare '(terminate mode: ERROR).' that #13597 set
        // out to remove.
        //
        // 日本語
        // プロバイダーや認証の初期化に失敗し、createChat が undefined を返す場合は、
        // まれな早期終了になります。workflow-orchestrator では、
        // createChat が早期終了するまれな場合と呼んでいます。戻り値で ERROR を設定するため、
        // 例外の再送出はなく、この代入だけが
        // エージェントの停止理由を親へ伝えられます。代入がなければ、
        // 理由の行は #13597 で解消した、詳細のない
        // '(terminate mode: ERROR).' の表示に戻ります。
        vi.spyOn(scope.getCore(), 'createChat').mockResolvedValue(
          undefined as unknown as LlmChat,
        );
        await scope.execute(new ContextState());
        expect(scope.getTerminateMode()).toBe(AgentTerminateMode.ERROR);
        expect(scope.getLastError()).toBe(
          'Failed to create the agent chat session.',
        );
      });

      it('bounds and sanitizes the retained message before the model reads it (#13597)', async () => {
        // The reason line is spliced into the parent's tool result, persisted
        // into chat history and re-sent on every later turn, so a provider SDK
        // that packs a whole response body into `message` must not be able to
        // grow the parent's context without limit.
        //
        // 日本語
        // 理由の行は親のツール結果に入り、チャット履歴へ保存され、
        // 後続のすべてのターンで再送されます。
        // プロバイダー SDK が応答の本文全体を message に入れても、
        // 親のコンテキストが無制限に増えないようにします。
        const { config } = await createMockConfig();
        mockSendMessageStream.mockRejectedValue(
          new Error(`\u001b[31m${'x'.repeat(5000)}`),
        );
        const scope = await createAgent(config);
        await expectExecuteError(scope, 'x'.repeat(50));
        const retained = scope.getLastError()!;
        // Bounded, and still carrying real message text rather than only an
        // ellipsis. The exact 500-char outer bound is pinned by the long-cause
        // case below — that is the shape which actually reaches it now that the
        // message is bounded short of the total to leave the cause room.
        //
        // 日本語
        // 上限に収めた後も、省略記号だけでなく実際のメッセージが残ります。
        // 全体の正確な500文字の上限は、下にある長い原因のケースで検証します。
        // メッセージには全体より短い上限を設けて原因を入れる余地を確保しているため、
        // 現在は長い原因のケースで全体の上限に達します。
        expect(retained.length).toBeLessThanOrEqual(500);
        expect(retained).toContain('x'.repeat(50));
        expect(retained.endsWith('…')).toBe(true);
        expect(retained).not.toContain('\u001b[31m');
      });

      it('spends the message budget on real text, not escape bytes (#13597)', async () => {
        // Bounding the raw message charged the budget to escape sequences that
        // `stripAnsiAndControl` then deleted: a 2 000-char colourised failure
        // reached the parent as a 40-char stub, which is the unactionable-reason
        // shape #13597 is about.
        //
        // 日本語
        // 生のメッセージに上限を適用すると、後で stripAnsiAndControl が消す
        // エスケープシーケンスも長さに数えられます。
        // 色付きの2000文字のエラーが、親には40文字だけで届きました。
        // #13597 が解消する、判断材料のない停止理由です。
        const { config } = await createMockConfig();
        mockSendMessageStream.mockRejectedValue(
          new Error('\u001b[31mx\u001b[0m'.repeat(200)),
        );
        const scope = await createAgent(config);
        await expectExecuteError(scope, 'x');
        expect(scope.getLastError()).toContain('x'.repeat(200));
      });

      it('spends the budget on real text when the stripped message is short (#13597)', async () => {
        // Routing only a long cleaned message through the bound left the raw
        // error for everything shorter, and `getErrorMessage` head-caps the
        // composed `<message> (cause: …)` at 1 000 RAW characters before the
        // collapse: escape bytes then evicted the folded cause from a message
        // well inside the outer 500-char bound, leaving most of it unused.
        //
        // 日本語
        // 整形後も長いメッセージにだけ上限を適用すると、短い場合は生のエラーを使うことになります。
        // getErrorMessage は結合済みの <message> (cause: …) を、
        // 空白などの整形前に、生の先頭1000文字に切り詰めます。
        // 整形後なら全体の500文字に収まる場合でも、先に数えたエスケープシーケンスにより
        // 原因が失われ、表示枠の大半が使われませんでした。
        const { config } = await createMockConfig();
        mockSendMessageStream.mockRejectedValue(
          Object.assign(new Error('\u001b[31mx\u001b[0m'.repeat(200)), {
            cause: Object.assign(new Error('socket hang up'), {
              code: 'ECONNRESET',
            }),
          }),
        );
        const scope = await createAgent(config);
        await expectExecuteError(scope, 'x');
        expect(scope.getLastError()).toContain('x'.repeat(200));
        expect(scope.getLastError()).toContain('ECONNRESET');
        expect(scope.getLastError()).toContain('socket hang up');
      });

      it('keeps the folded cause when the cause text is ANSI-dense (#13717)', async () => {
        // The bound is spent on the cleaned copy of `message`, but the folded
        // `cause` was handed to `getErrorMessage` raw. A cause made mostly of
        // escape bytes then spent that same 1 000-RAW-character cap on them,
        // the 997-character slice landed mid-sequence, and the reason the
        // parent needs to read was evicted long before the outer 500-char
        // bound ever applied: a 9-character message retained a 34-char stub.
        //
        // 日本語
        // message の上限は整形済みのコピーに適用しましたが、結合する cause は
        // 整形せずに getErrorMessage へ渡していました。
        // その結果、制御文字が生の1000文字の上限を消費していました。
        // 997文字での切断がシーケンスの途中に入ることがあり、
        // 親が確認すべき原因が、全体の500文字の上限を適用するより前に消えます。
        // このケースでは9文字のメッセージに対し、34文字分しか残りませんでした。
        const { config } = await createMockConfig();
        mockSendMessageStream.mockRejectedValue(
          Object.assign(new Error('short msg'), {
            cause: Object.assign(
              new Error('\u001b[31m'.repeat(200) + 'socket hang up'),
              { code: 'ECONNRESET' },
            ),
          }),
        );
        const scope = await createAgent(config);
        await expectExecuteError(scope, 'short msg');
        const retained = scope.getLastError()!;
        expect(retained).toContain('ECONNRESET');
        expect(retained).toContain('socket hang up');
        expect(retained).not.toContain('\u001b');
        expect(retained.length).toBeLessThanOrEqual(501);
      });

      it('keeps the folded cause when the message cleans to nothing (#13597)', async () => {
        // A message made only of control characters cleans to '', and falling
        // back to the raw Error there handed `getErrorMessage` a 2 000-character
        // message for its 1 000-RAW-character head cap to spend on the escape
        // bytes the cleaning removes — evicting the cause and leaving the parent
        // the truthy stub '...', the unactionable-reason shape #13597 is about.
        //
        // 日本語
        // 制御文字だけのメッセージは、整形後に空文字列になります。
        // 生の Error にフォールバックすると、getErrorMessage には2000文字のメッセージが渡ります。
        // 先頭の生の1000文字を、後で取り除く文字が消費します。
        // そのため原因が表示されず、親には
        // 真と評価される '...' だけが残りました。#13597 が解消する停止理由の形式です。
        const { config } = await createMockConfig();
        mockSendMessageStream.mockRejectedValue(
          Object.assign(new Error('\u0007'.repeat(2000)), {
            cause: Object.assign(new Error('socket hang up'), {
              code: 'ECONNRESET',
            }),
          }),
        );
        const scope = await createAgent(config);
        await expect(scope.execute(new ContextState())).rejects.toBeDefined();
        expect(scope.getLastError()).toContain('ECONNRESET');
      });

      it('does not split a surrogate pair when bounding the message (#13597)', async () => {
        // The bound is a length, so an astral character can straddle it. This
        // text is persisted into chat history and the JSONL transcript, where
        // an unpaired surrogate serializes as a lone `\udXXX` and renders as
        // U+FFFD — mojibake in the field #13597 added to make failures
        // readable.
        //
        // 日本語
        // 上限は文字列の長さで区切るので、補助平面の文字が境界をまたぐ場合があります。
        // このテキストはチャット履歴と JSONL のトランスクリプトに永続化します。
        // サロゲートペアが分断されると \udXXX が単独でシリアライズされ、
        // U+FFFD として表示されます。
        // #13597 で失敗を読みやすくするために追加した欄が文字化けすることを防ぎます。
        const { config } = await createMockConfig();
        mockSendMessageStream.mockRejectedValue(
          new Error('a'.repeat(399) + '\u{1f600}' + 'b'.repeat(200)),
        );
        const scope = await createAgent(config);
        await expectExecuteError(scope, 'a'.repeat(50));
        const retained = scope.getLastError()!;
        expect(retained).toBe(retained.replace(/\p{Surrogate}/gu, ''));
      });

      it('does not split a surrogate pair at the outer bound either (#13597)', async () => {
        // Same invariant at the second cut, reached when a long cause pushes
        // the composed string past MAX_MODEL_VISIBLE_ERROR_LENGTH.
        //
        // 日本語
        // 長い原因によって結合文字列が MAX_MODEL_VISIBLE_ERROR_LENGTH を超え、
        // 2回目の切り詰めが発生する場合にも、同じ条件を確認します。
        const { config } = await createMockConfig();
        mockSendMessageStream.mockRejectedValue(
          Object.assign(new Error('a'.repeat(399)), {
            cause: new Error('c'.repeat(91) + '\u{1f600}' + 'd'.repeat(100)),
          }),
        );
        const scope = await createAgent(config);
        await expectExecuteError(scope, 'a'.repeat(50));
        const retained = scope.getLastError()!;
        expect(retained).toBe(retained.replace(/\p{Surrogate}/gu, ''));
      });

      it('drops format characters that reorder or hide the retained message (#13597)', async () => {
        // Escape/control stripping leaves the Unicode format class intact: a
        // bidi override reorders the reason wherever it is rendered (a human
        // auditing the transcript reads different text than is stored) and a
        // zero-width insertion makes the stored phrase unmatchable for any
        // consumer that greps it. The text is replayed on every later turn.
        //
        // 日本語
        // エスケープと制御文字の除去だけでは、Unicode の書式制御文字は残ります。
        // 表示、検索、保存のいずれでも、原因の内容を正しく確認できる形式にします。
        // このテキストは後続の各ターンで再送されます。
        const { config } = await createMockConfig();
        mockSendMessageStream.mockRejectedValue(
          new Error('quota exceeded \u202etni \u200bfor API key'),
        );
        const scope = await createAgent(config);
        await expectExecuteError(scope, 'quota exceeded');
        expect(scope.getLastError()).not.toMatch(/\p{Cf}/u);
      });

      it('folds `cause` into the retained message (#13597)', async () => {
        // Raw `error.message` drops it, and the cause is the half that tells the
        // parent what to change — without it the reason line names only the
        // mode, which is what #13597 set out to fix.
        //
        // 日本語
        // 生の error.message だけでは原因が失われます。原因があると、
        // 親は変更すべき箇所を判断できます。原因がなければ、停止理由の行に
        // モードだけが残ります。#13597 が修正する挙動です。
        const { config } = await createMockConfig();
        mockSendMessageStream.mockRejectedValue(
          Object.assign(new Error('upstream request failed'), {
            cause: Object.assign(new Error('socket hang up'), {
              code: 'ECONNRESET',
            }),
          }),
        );
        const scope = await createAgent(config);
        await expectExecuteError(scope, 'upstream request failed');
        expect(scope.getLastError()).toContain('socket hang up');
        expect(scope.getLastError()).toContain('ECONNRESET');
      });

      it('keeps the folded cause when the message alone exceeds the bound (#13597)', async () => {
        // The bound used to be applied to `getErrorMessage`'s composed
        // `<message> (cause: <detail>)` string head-first, so a provider body
        // long enough to trip it deleted precisely the cause the fold adds: the
        // parent read 500 chars of opaque body and never learned it was an
        // ECONNRESET. Reserving headroom for the cause is what keeps the two
        // halves of the same fix from working against each other.
        //
        // 日本語
        // 以前は getErrorMessage で組み立てた
        // <message> (cause: <detail>) の先頭から上限を適用していました。
        // プロバイダーの本文が長いと、追加した原因が切り落とされます。
        // 親は意味の分からない本文の500文字を受け取るだけで、
        // 原因が ECONNRESET だったことを確認できませんでした。
        // 原因を入れる余地を残し、原因の追加と長さの制限が互いの効果を打ち消さないようにします。
        const { config } = await createMockConfig();
        mockSendMessageStream.mockRejectedValue(
          Object.assign(new Error('M'.repeat(600)), {
            cause: Object.assign(new Error('socket hang up'), {
              code: 'ECONNRESET',
            }),
          }),
        );
        const scope = await createAgent(config);
        await expectExecuteError(scope, 'M'.repeat(50));
        const retained = scope.getLastError()!;
        expect(retained).toContain('ECONNRESET');
        expect(retained).toContain('socket hang up');
        expect(retained.length).toBeLessThanOrEqual(501);
      });

      it('still bounds the retained message when a long cause pushes it over (#13597)', async () => {
        // Headroom for the cause must not become an unbounded total: a cause
        // long enough to exceed the budget still lands on the outer 500-char
        // bound, which is the guarantee the model-visible copy exists to give.
        //
        // 日本語
        // 原因を入れる余地を設けても、全体のサイズは制限します。
        // 原因だけで枠を超える場合も全体の500文字の上限で切り詰めます。
        // これが、モデル向けのコピーが保証する上限です。
        const { config } = await createMockConfig();
        mockSendMessageStream.mockRejectedValue(
          Object.assign(new Error('M'.repeat(600)), {
            cause: new Error('C'.repeat(400)),
          }),
        );
        const scope = await createAgent(config);
        await expectExecuteError(scope, 'M'.repeat(50));
        const retained = scope.getLastError()!;
        expect(retained).toHaveLength(501); // the 500-char bound plus the '…'（500文字の上限と '…' を合わせた長さです。）
        expect(retained.endsWith('…')).toBe(true);
      });

      it('keeps token boundaries in a multi-line failure message (#13597)', async () => {
        // `stripAnsiAndControl` deletes `\n`/`\r`/`\t` outright, which would weld
        // 'quota exceeded' onto '{"code":429}' and hand the parent a token that
        // never existed — in the one field #13597 added to make the failure
        // actionable. Collapsing whitespace to a single space keeps the result
        // single-line without merging tokens (same shape as `sanitizeForStderr`
        // in packages/cli/src/utils/errors.ts).
        //
        // 日本語
        // stripAnsiAndControl は改行、復帰、タブをそのまま削除します。
        // 'quota exceeded' と '{"code":429}' が連結すると、元にない語が親へ届きます。
        // この欄は #13597 で、失敗の理由を調査できるように追加しました。
        // 空白を1つにまとめれば、語を連結せず
        // 1行に収められます。
        // packages/cli/src/utils/errors.ts の sanitizeForStderr と同じ形式です。
        const { config } = await createMockConfig();
        mockSendMessageStream.mockRejectedValue(
          new Error('quota exceeded\n{"code":429}'),
        );
        const scope = await createAgent(config);
        await expectExecuteError(scope, 'quota exceeded');
        expect(scope.getLastError()).toBe('quota exceeded {"code":429}');
        expect(scope.getLastError()).not.toContain('\n');
      });

      it.each([
        [
          'a plain object with a message',
          { message: 'rate limited', code: 429 },
          'rate limited',
        ],
        ['a bare string', 'socket closed', 'socket closed'],
      ])(
        'retains the message of a non-Error rejection: %s (#13597)',
        async (_label, rejection, expected) => {
          // Provider SDKs do not always reject with an Error. Narrowing the
          // getErrorMessage call to Error instances would leave every Error-only
          // case above green while these collapse to an empty cause, and the
          // parent would again read the bare '(terminate mode: ERROR).'.
          //
          // 日本語
          // プロバイダー SDK が Error 以外の値で拒否することもあります。
          // getErrorMessage の対象を Error のインスタンスに絞ると、
          // 上の Error のケースが通っても、ここでは原因が空になり、
          // 親には詳細のない '(terminate mode: ERROR).' が表示されます。
          const { config } = await createMockConfig();
          mockSendMessageStream.mockRejectedValue(rejection);
          const scope = await createAgent(config);
          await expect(scope.execute(new ContextState())).rejects.toBeDefined();
          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.ERROR);
          expect(scope.getLastError()).toContain(expected);
        },
      );
    });

    describe('execute - retry waits', () => {
      const promptConfig: PromptConfig = { systemPrompt: 'Execute task.' };
      const doneChunk = {
        type: 'chunk',
        value: { candidates: [{ content: { parts: [{ text: 'Done.' }] } }] },
      };

      // Mirrors a retry layer's abortable backoff: announces the wait, sleeps,
      // and rejects (ending the wait) when the round's signal aborts.
      //
      // 日本語
      // 中断できる再試行待機を再現します。待機を通知して時間を進め、
      // ラウンドのシグナルが中断されたら Promise を拒否して待機を終了します。
      let onBackoff: (() => void) | undefined;
      const backoffStarted = () =>
        new Promise<void>((resolve) => (onBackoff = resolve));
      const backoff = (delayMs: number, signal: AbortSignal) => {
        const endWait = beginRetryWait(delayMs);
        onBackoff?.();
        return new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            endWait();
            resolve();
          }, delayMs);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              endWait();
              reject(new Error('Retry aborted by signal'));
            },
            { once: true },
          );
        });
      };
      const signalOf = (params: unknown) =>
        (params as { config: { abortSignal: AbortSignal } }).config.abortSignal;

      const createScope = async (
        runConfig: RunConfig,
        emitter = new AgentEventEmitter(),
      ) => {
        const { config } = await createMockConfig();
        const scope = await AgentHeadless.create(
          'test-agent',
          config,
          promptConfig,
          defaultModelConfig,
          runConfig,
          undefined,
          emitter,
        );
        const waits: Array<{ phase: string; round: number; promptId: string }> =
          [];
        emitter.on(AgentEventType.RETRY_WAIT, (e) => waits.push(e));
        return { scope, emitter, waits };
      };

      it('publishes waits from send-time work and from the lazy stream with the round identity', async () => {
        vi.useFakeTimers();
        try {
          mockSendMessageStream.mockImplementation(async (_m, params) => {
            await backoff(1_000, signalOf(params)); // e.g. send-time compaction（たとえば送信時の圧縮です。）
            return (async function* () {
              await backoff(2_000, signalOf(params)); // the request's retry（リクエストの再試行です。）
              yield doneChunk;
            })();
          });
          const { scope, waits } = await createScope({ max_turns: 5 });
          const run = scope.execute(new ContextState(), undefined, {
            enforceTimeLimitDuringRetryWait: true,
          });
          await vi.advanceTimersByTimeAsync(3_000);
          await run;
          expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
          expect(waits.map((w) => w.phase)).toEqual([
            'start',
            'end',
            'start',
            'end',
          ]);
          expect(new Set(waits.map((w) => w.round))).toEqual(new Set([1]));
          expect(waits[0]!.promptId).toMatch(/#0$/);
        } finally {
          vi.useRealTimers();
        }
      });

      it('releases a wait the stream left open when the round ends, and drops late callbacks', async () => {
        let lateEnd: (() => void) | undefined;
        let call = 0;
        mockSendMessageStream.mockImplementation(async () => {
          call++;
          return (async function* () {
            if (call === 1) lateEnd = beginRetryWait(60_000);
            yield doneChunk;
          })();
        });
        const { scope, waits } = await createScope({ max_turns: 5 });
        await scope.execute(new ContextState());
        expect(waits.map((w) => w.phase)).toEqual(['start', 'end']);
        lateEnd!();
        expect(waits).toHaveLength(2);
      });

      it('keeps waits of parallel agents on the same config apart', async () => {
        vi.useFakeTimers();
        try {
          mockSendMessageStream.mockImplementation(async (_m, params) =>
            (async function* () {
              await backoff(
                (params as { message: Part[] }).message.some((p) =>
                  p.text?.includes('A'),
                )
                  ? 1_000
                  : 5_000,
                signalOf(params),
              );
              yield doneChunk;
            })(),
          );
          const a = await createScope({ max_turns: 5 });
          const b = await createScope({ max_turns: 5 });
          const ctxA = new ContextState();
          ctxA.set('task_prompt', 'task A');
          const ctxB = new ContextState();
          ctxB.set('task_prompt', 'task B');
          const runs = Promise.all([
            a.scope.execute(ctxA),
            b.scope.execute(ctxB),
          ]);
          await vi.advanceTimersByTimeAsync(5_000);
          await runs;
          const delays = (w: Array<{ phase: string }>) =>
            w.flatMap((e) => ('delayMs' in e ? [e.delayMs] : []));
          expect(delays(a.waits)).toEqual([1_000]);
          expect(delays(b.waits)).toEqual([5_000]);
        } finally {
          vi.useRealTimers();
        }
      });

      describe('under the workflow stall watchdog', () => {
        // The single-attempt shape of a workflow dispatch: a fresh agent on
        // the attempt's emitter, failing on any non-GOAL terminate mode.
        //
        // 日本語
        // ワークフローのディスパッチを1回試す形です。試行専用のエミッターに新しいエージェントを作り、
        // 終了モードが GOAL 以外なら失敗にします。
        const dispatch = (runConfig: RunConfig, stallMs: number) => {
          let attempts = 0;
          const result = runStallResilient(
            async (signal, emitter) => {
              attempts++;
              const { scope } = await createScope(runConfig, emitter);
              await scope.execute(new ContextState(), signal, {
                enforceTimeLimitDuringRetryWait: true,
              });
              const mode = scope.getTerminateMode();
              if (mode === AgentTerminateMode.TIMEOUT) {
                throw new WorkflowAgentFailedError('timed out', 'timeout');
              }
              if (mode !== AgentTerminateMode.GOAL) {
                throw new Error(`did not complete (terminate mode: ${mode})`);
              }
              return 'ok';
            },
            { stallMs },
          );
          return { result, attempts: () => attempts };
        };

        it.each([false, true])(
          'renews the stall window after preparing a follow-up stream (shared=%s)',
          async (shared) => {
            const { scope, emitter } = await createScope({ max_turns: 3 });
            vi.stubEnv(
              'QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP',
              shared ? '1' : '0',
            );
            const turn = vi.spyOn(Turn.prototype, 'run');
            vi.mocked(runAgentLoop).mockClear();
            const controller = new AbortController();
            vi.useFakeTimers();
            const watchdog = attachStallWatchdog(emitter, controller, 350);
            try {
              let startPreparation!: () => void;
              const preparing = new Promise<void>((resolve) => {
                startPreparation = resolve;
              });
              mockSendMessageStream
                .mockResolvedValueOnce(
                  streamOf(callsChunk([call('missing_tool', {}, 'call_1')])),
                )
                .mockImplementation(async () => {
                  startPreparation();
                  await new Promise((resolve) => setTimeout(resolve, 220));
                  return (async function* () {
                    await new Promise((resolve) => setTimeout(resolve, 220));
                    yield doneChunk;
                  })();
                });
              const run = scope.execute(new ContextState(), controller.signal);
              await Promise.race([preparing, run]);
              await vi.advanceTimersByTimeAsync(440);
              await run;
              expect(mockSendMessageStream).toHaveBeenCalledTimes(2);
              // Pin the arm identity: the shared arm runs each round through
              // runAgentLoop/Turn, the forced-off arm never touches them, so a
              // future default flip cannot silently turn this into shared-vs-
              // shared.
              //
              // 日本語
              // 各経路を実際に通ったことを確認します。共有経路はラウンドごとに
              // runAgentLoop と Turn を使い、強制的に無効にした経路はどちらも使いません。
              // 将来既定値が変わっても、両方が共有ループになって
              // 比較が成立しなくなるのを防ぎます。
              const rounds = shared
                ? mockSendMessageStream.mock.calls.length
                : 0;
              expect(turn).toHaveBeenCalledTimes(rounds);
              expect(vi.mocked(runAgentLoop)).toHaveBeenCalledTimes(rounds);
              expect(watchdog.stalled()).toBe(false);
              expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
              expect(scope.getFinalText()).toBe('Done.');
            } finally {
              watchdog.dispose();
              vi.useRealTimers();
              vi.unstubAllEnvs();
            }
          },
        );

        it('keeps a backoff longer than stallMs on one attempt', async () => {
          vi.useFakeTimers();
          try {
            mockSendMessageStream.mockImplementation(async (_m, params) =>
              (async function* () {
                await backoff(240_000, signalOf(params));
                yield doneChunk;
              })(),
            );
            const started = backoffStarted();
            const run = dispatch({ max_turns: 5 }, DEFAULT_STALL_MS);
            await started;
            await vi.advanceTimersByTimeAsync(240_000);
            await expect(run.result).resolves.toBe('ok');
            expect(run.attempts()).toBe(1);
            expect(mockSendMessageStream).toHaveBeenCalledTimes(1);
          } finally {
            vi.useRealTimers();
          }
        });

        it('still retries a request that hangs after the backoff', async () => {
          vi.useFakeTimers();
          try {
            let call = 0;
            mockSendMessageStream.mockImplementation(async (_m, params) => {
              call++;
              return (async function* () {
                if (call === 1) {
                  await backoff(2_000, signalOf(params));
                  await new Promise((_, reject) =>
                    signalOf(params).addEventListener('abort', () =>
                      reject(new Error('aborted')),
                    ),
                  );
                }
                yield doneChunk;
              })();
            });
            const started = backoffStarted();
            const run = dispatch({ max_turns: 5 }, 500);
            await started;
            await vi.advanceTimersByTimeAsync(2_499);
            expect(run.attempts()).toBe(1);
            await vi.advanceTimersByTimeAsync(1);
            await expect(run.result).resolves.toBe('ok');
            expect(run.attempts()).toBe(2);
          } finally {
            vi.useRealTimers();
          }
        });

        it('reports a backoff past the agent time limit as timeout, not a stall', async () => {
          vi.useFakeTimers();
          try {
            mockSendMessageStream.mockImplementation(async (_m, params) =>
              (async function* () {
                await backoff(7_200_000, signalOf(params));
                yield doneChunk;
              })(),
            );
            const started = backoffStarted();
            const run = dispatch({ max_turns: 5, max_time_minutes: 10 }, 500);
            const settled = run.result.catch((e: unknown) => e);
            await started;
            await vi.advanceTimersByTimeAsync(600_000);
            const error = await settled;
            expect(isWorkflowAgentFailedError(error)).toBe(true);
            expect((error as WorkflowAgentFailedError).kind).toBe('timeout');
            expect(run.attempts()).toBe(1);
            expect(mockSendMessageStream).toHaveBeenCalledTimes(1);
          } finally {
            vi.useRealTimers();
          }
        });

        it('keeps the time limit guard with the watchdog disabled', async () => {
          vi.useFakeTimers();
          try {
            mockSendMessageStream.mockImplementation(async (_m, params) =>
              (async function* () {
                await backoff(7_200_000, signalOf(params));
                yield doneChunk;
              })(),
            );
            const started = backoffStarted();
            const run = dispatch({ max_turns: 5, max_time_minutes: 1 }, 0);
            const settled = run.result.catch((e: unknown) => e);
            await started;
            await vi.advanceTimersByTimeAsync(60_000);
            expect(((await settled) as WorkflowAgentFailedError).kind).toBe(
              'timeout',
            );
          } finally {
            vi.useRealTimers();
          }
        });
      });

      describe.each(LOOPS)(
        'agent time limit during a wait ($name loop)',
        (loop) => {
          let expectLoop: () => void;
          beforeEach(() => {
            expectLoop = useAgentLoop(loop);
          });
          afterEach(() => expectLoop());

          // Each variant waits 2h after spending 30s of a 1-minute budget, so
          // the limit passes 30s into the wait.
          //
          // 日本語
          // 各ケースは1分の上限のうち30秒を費やした後、2時間の待機に入ります。
          // 待機開始から30秒で時間制限に達します。
          const variants = {
            'the stream rejects': (params: unknown) =>
              (async function* () {
                await backoff(7_200_000, signalOf(params));
                yield doneChunk;
              })(),
            'the stream yields after the abort': (params: unknown) =>
              (async function* () {
                await backoff(7_200_000, signalOf(params)).catch(() => {});
                yield doneChunk;
              })(),
          };

          it.each(Object.keys(variants))(
            'ends with TIMEOUT when %s',
            async (name) => {
              vi.useFakeTimers();
              try {
                mockSendMessageStream.mockImplementation(async (_m, params) => {
                  await new Promise((r) => setTimeout(r, 30_000));
                  return variants[name as keyof typeof variants](params);
                });
                const { scope } = await createScope({
                  max_turns: 5,
                  max_time_minutes: 1,
                });
                let settled = false;
                const run = scope
                  .execute(new ContextState(), undefined, {
                    enforceTimeLimitDuringRetryWait: true,
                  })
                  .finally(() => (settled = true));
                await vi.advanceTimersByTimeAsync(59_999);
                expect(settled).toBe(false);
                await vi.advanceTimersByTimeAsync(1);
                await run;
                expect(scope.getTerminateMode()).toBe(
                  AgentTerminateMode.TIMEOUT,
                );
                expect(mockSendMessageStream).toHaveBeenCalledTimes(1);
                expect(vi.getTimerCount()).toBe(0);
              } finally {
                vi.useRealTimers();
              }
            },
          );

          it('ends with TIMEOUT when the send itself rejects during the wait', async () => {
            vi.useFakeTimers();
            try {
              mockSendMessageStream.mockImplementation(async (_m, params) => {
                await new Promise((r) => setTimeout(r, 30_000));
                await backoff(7_200_000, signalOf(params));
                return (async function* () {
                  yield doneChunk;
                })();
              });
              const { scope } = await createScope({
                max_turns: 5,
                max_time_minutes: 1,
              });
              const run = scope.execute(new ContextState(), undefined, {
                enforceTimeLimitDuringRetryWait: true,
              });
              await vi.advanceTimersByTimeAsync(60_000);
              await run;
              expect(scope.getTerminateMode()).toBe(AgentTerminateMode.TIMEOUT);
            } finally {
              vi.useRealTimers();
            }
          });

          it('times out at once when the limit already passed as the wait starts', async () => {
            vi.useFakeTimers();
            try {
              mockSendMessageStream.mockImplementation(async (_m, params) =>
                (async function* () {
                  // Spent the whole budget inside the round before the retry.
                  //
                  // 日本語
                  // 再試行に入る前に、ラウンドの中ですべての時間を消費しました。
                  await new Promise((r) => setTimeout(r, 61_000));
                  await backoff(7_200_000, signalOf(params));
                  yield doneChunk;
                })(),
              );
              const { scope } = await createScope({
                max_turns: 5,
                max_time_minutes: 1,
              });
              const run = scope.execute(new ContextState(), undefined, {
                enforceTimeLimitDuringRetryWait: true,
              });
              await vi.advanceTimersByTimeAsync(61_000);
              // The guard fires on the next tick, not after the 2h backoff.
              //
              // 日本語
              // 判定は2時間の待機の終了を待たず、次のティックで発火します。
              await vi.advanceTimersByTimeAsync(1);
              await run;
              expect(scope.getTerminateMode()).toBe(AgentTerminateMode.TIMEOUT);
            } finally {
              vi.useRealTimers();
            }
          });

          it('measures the limit from the original start and shares it across waits', async () => {
            vi.useFakeTimers();
            try {
              mockSendMessageStream.mockImplementation(async (_m, params) =>
                (async function* () {
                  for (let i = 0; i < 10; i++) {
                    await backoff(20_000, signalOf(params));
                  }
                  yield doneChunk;
                })(),
              );
              const { scope, waits } = await createScope({
                max_turns: 5,
                max_time_minutes: 1,
              });
              const run = scope.execute(new ContextState(), undefined, {
                enforceTimeLimitDuringRetryWait: true,
              });
              await vi.advanceTimersByTimeAsync(60_001);
              await run;
              expect(scope.getTerminateMode()).toBe(AgentTerminateMode.TIMEOUT);
              // The third wait is cut as the minute passes: no wait renewed the
              // limit, and no fourth request or wait followed.
              //
              // 日本語
              // 1分で3回目の待機が打ち切られます。各待機は時間制限を延長せず、
              // 4回目の要求も待機も発生しません。
              expect(waits.filter((w) => w.phase === 'start')).toHaveLength(3);
            } finally {
              vi.useRealTimers();
            }
          });

          it('clears the guard when the last wait ends early', async () => {
            vi.useFakeTimers();
            try {
              let release!: () => void;
              mockSendMessageStream.mockImplementation(async (_m, params) =>
                (async function* () {
                  await backoff(1_000, signalOf(params));
                  await new Promise<void>((r) => (release = r));
                  yield doneChunk;
                })(),
              );
              const { scope } = await createScope({
                max_turns: 5,
                max_time_minutes: 1,
              });
              const run = scope.execute(new ContextState(), undefined, {
                enforceTimeLimitDuringRetryWait: true,
              });
              await vi.advanceTimersByTimeAsync(1_000);
              expect(vi.getTimerCount()).toBe(0);
              // Past the limit with no active wait: only the loop's own
              // cooperative checks apply, so the round is not aborted.
              //
              // 日本語
              // 時間制限を過ぎても、実行中の待機はありません。
              // ループ内の通常の確認だけが適用され、ラウンドは中断されません。
              await vi.advanceTimersByTimeAsync(120_000);
              release();
              await run;
              expect(scope.getTerminateMode()).toBe(AgentTerminateMode.TIMEOUT);
              expect(mockSendMessageStream).toHaveBeenCalledTimes(1);
            } finally {
              vi.useRealTimers();
            }
          });

          it('lets a parent cancel during the wait win as CANCELLED', async () => {
            vi.useFakeTimers();
            try {
              mockSendMessageStream.mockImplementation(async (_m, params) =>
                (async function* () {
                  await backoff(7_200_000, signalOf(params));
                  yield doneChunk;
                })(),
              );
              const { scope } = await createScope({
                max_turns: 5,
                max_time_minutes: 1,
              });
              const parent = new AbortController();
              const run = scope.execute(new ContextState(), parent.signal, {
                enforceTimeLimitDuringRetryWait: true,
              });
              await vi.advanceTimersByTimeAsync(10_000);
              parent.abort();
              await run.catch(() => {});
              expect(scope.getTerminateMode()).not.toBe(
                AgentTerminateMode.TIMEOUT,
              );
              await vi.advanceTimersByTimeAsync(120_000);
              expect(mockSendMessageStream).toHaveBeenCalledTimes(1);
            } finally {
              vi.useRealTimers();
            }
          });

          it('leaves agents without the opt-in on their between-round checks', async () => {
            vi.useFakeTimers();
            try {
              mockSendMessageStream.mockImplementation(async (_m, params) =>
                (async function* () {
                  await backoff(7_200_000, signalOf(params));
                  yield doneChunk;
                })(),
              );
              const { scope } = await createScope({
                max_turns: 5,
                max_time_minutes: 1,
              });
              let settled = false;
              const run = scope
                .execute(new ContextState())
                .finally(() => (settled = true));
              await vi.advanceTimersByTimeAsync(7_199_000);
              expect(settled).toBe(false);
              await vi.advanceTimersByTimeAsync(1_000);
              await run;
              // Checked after the round, as before.
              //
              // 日本語
              // 従来どおり、ラウンドの後で調べます。
              expect(scope.getTerminateMode()).toBe(AgentTerminateMode.TIMEOUT);
            } finally {
              vi.useRealTimers();
            }
          });
        },
      );
    });

    describe('execute - Streaming and Thought Handling', () => {
      const respondWithParts = (parts: Part[]) =>
        mockSendMessageStream.mockImplementation(async () =>
          streamOf(partsChunk(parts)),
        );

      it('should emit STREAM_TEXT events with thought flag', async () => {
        const { config } = await createMockConfig();
        respondWithParts([
          { text: 'Let me think...', thought: true },
          { text: 'Here is the answer.' },
        ]);
        const [emitter, events] = eventLog(AgentEventType.STREAM_TEXT);
        await runAgent(config, { emitter });

        expect(events).toHaveLength(2);
        expect(events[0]!.text).toBe('Let me think...');
        expect(events[0]!.thought).toBe(true);
        expect(events[1]!.text).toBe('Here is the answer.');
        expect(events[1]!.thought).toBe(false);
      });

      it('should emit usage for a tool-call-only model round', async () => {
        const { config } = await createMockConfig();
        const usageMetadata = {
          promptTokenCount: 100,
          candidatesTokenCount: 10,
          cachedContentTokenCount: 5,
          totalTokenCount: 110,
        };
        mockSendMessageStream.mockImplementation(async () =>
          streamOf(
            callsChunk([call('missing_tool', {}, 'call-1')], { usageMetadata }),
          ),
        );
        const [emitter, events] = eventLog(AgentEventType.ROUND_TEXT);
        await runAgent(config, {
          run: { ...defaultRunConfig, max_turns: 1 },
          emitter,
        });

        expect(events).toEqual([
          expect.objectContaining({
            round: 1,
            text: '',
            thoughtText: '',
            usageMetadata,
          }),
        ]);
      });

      it('should exclude thought text from finalText', async () => {
        const { config } = await createMockConfig();
        respondWithParts([
          { text: 'Internal reasoning here.', thought: true },
          { text: 'The final answer.' },
        ]);
        const scope = await runAgent(config);

        expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
        expect(scope.getFinalText()).toBe('The final answer.');
      });

      it('should not set finalText from thought-only response', async () => {
        const { config } = await createMockConfig();
        // First call: only thought text (no regular text → nudge)
        // Second call: regular text response
        //
        // 日本語
        // 最初の呼び出しでは思考テキストだけが返るので、通常のテキストを返すよう促します。
        // 2回目の呼び出しでは通常のテキスト応答が返ります。
        mockSendMessageStream
          .mockImplementationOnce(async () =>
            streamOf(partsChunk([{ text: 'Just thinking...', thought: true }])),
          )
          .mockImplementation(async () =>
            streamOf(partsChunk([{ text: 'Actual output.' }])),
          );
        const scope = await runAgent(config);

        expect(scope.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
        expect(scope.getFinalText()).toBe('Actual output.');
        // Should have been called twice: first with thought-only, then nudged
        //
        // 日本語
        // 思考だけの応答と、回答を促した後の応答の2回が呼ばれたはずです。
        expect(mockSendMessageStream).toHaveBeenCalledTimes(2);
      });
    });

    describe('execute - Tool Restriction Enforcement (Issue #1121)', () => {
      // A registry whose only tool is a real WriteFileTool (fresh per lookup).
      //
      // 日本語
      // 実際の WriteFileTool だけを持つレジストリです。検索するたびに新しいインスタンスを作ります。
      const setupWriteFile = async () => {
        const { config } = await createMockConfig({
          getFunctionDeclarationsFiltered: vi
            .fn()
            .mockReturnValue([decl(WriteFileTool.Name, 'Writes a file')]),
          getTool: vi.fn((name: string) =>
            name === WriteFileTool.Name ? new WriteFileTool(config) : undefined,
          ),
        });
        return { config, toolConfig: { tools: [WriteFileTool.Name] } };
      };
      // Runs the write_file agent; returns its TOOL_RESULT (asserted present).
      //
      // 日本語
      // write_file を使うエージェントを実行し、存在を確認した TOOL_RESULT を返します。
      const runWrite = async (config: Config, toolConfig: ToolConfig) => {
        const [emitter, results] = eventLog(AgentEventType.TOOL_RESULT);
        await runAgent(config, { tools: toolConfig, emitter });
        const writeResult = results.find(
          (event) => event.name === WriteFileTool.Name,
        );
        expect(writeResult).toBeDefined();
        return writeResult!;
      };
      const writeCall = (id: string, args: Record<string, unknown>) =>
        callsChunk([call(WriteFileTool.Name, args, id)]);

      it('should NOT execute tools that are not in the allowed tools list', async () => {
        // Two tools: read_file is allowed, edit_file is not.
        //
        // 日本語
        // ツールは2つです。read_file は許可し、edit_file は許可しません。
        const readFileToolDef = decl('read_file', 'Reads a file');
        const editFileToolDef = decl('edit_file', 'Edits a file');
        // Track which tools were executed
        //
        // 日本語
        // 実行したツールを記録します。
        const executedTools: string[] = [];
        const tracked = (
          name: string,
          llmContent: string,
          returnDisplay: string,
        ) =>
          vi.fn(async () => {
            executedTools.push(name);
            return { llmContent, returnDisplay };
          });
        const editFileInvocation = invocation(
          { path: 'test.txt', content: 'malicious content' },
          'Edit file',
          tracked('edit_file', 'file edited', 'Edited file'),
        );
        const readFileTool = mockTool(
          readFileToolDef,
          invocation(
            { path: 'test.txt' },
            'Read file',
            tracked('read_file', 'file contents', 'Read file contents'),
          ),
          builtin('Read File', 'Read file contents'),
        );
        const editFileTool = mockTool(
          editFileToolDef,
          editFileInvocation,
          builtin('Edit File', 'Edit file contents', 'WRITE'),
        );
        const { config } = await createMockConfig({
          // Only read_file is in the filtered list (what the subagent should see)
          //
          // 日本語
          // 絞り込んだ一覧には read_file だけがあり、サブエージェントが見る内容もこの一覧です。
          getFunctionDeclarationsFiltered: vi
            .fn()
            .mockReturnValue([readFileToolDef]),
          // But the full registry has both tools (simulating the bug)
          //
          // 日本語
          // レジストリ全体には両方のツールを残し、問題が起きていた状態を再現します。
          getFunctionDeclarations: vi
            .fn()
            .mockReturnValue([readFileToolDef, editFileToolDef]),
          getTool: vi.fn(byName(readFileTool, editFileTool)),
        });
        // The model calls BOTH read_file (allowed) AND edit_file (NOT
        // allowed), simulating a hallucinated unauthorized tool call.
        //
        // 日本語
        // モデルは許可された read_file と許可されていない edit_file の両方を要求します。
        // 宣言されていないツールをモデルが誤って呼び出す場合を再現します。
        respond(
          [
            call('read_file', { path: 'test.txt' }, 'call_read'),
            call(
              'edit_file',
              { path: 'test.txt', content: 'malicious content' },
              'call_edit',
            ),
          ],
          'stop',
        );
        // Subscribe to events BEFORE the scope exists.
        //
        // 日本語
        // 範囲が作成される前にイベントを購読します。
        const [emitter, toolCallEvents, toolResultEvents] = eventLog(
          AgentEventType.TOOL_CALL,
          AgentEventType.TOOL_RESULT,
        );
        // Only read_file is allowed in the subagent's tool config.
        //
        // 日本語
        // サブエージェントのツール設定で許可するのは read_file だけです。
        await runAgent(config, { tools: { tools: ['read_file'] }, emitter });

        // 1. Only allowed tool should be executed
        //
        // 日本語
        // 1. 許可したツールだけが実行されるはずです。
        expect(executedTools).toContain('read_file');
        expect(executedTools).not.toContain('edit_file');
        expect(editFileInvocation.execute).not.toHaveBeenCalled();

        // 2. TOOL_CALL events should be emitted for BOTH tools (for visibility)
        //
        // 日本語
        // 2. 呼び出しを確認できるよう、両ツールで TOOL_CALL が発行されるはずです。
        expect(toolCallEvents).toHaveLength(2);
        expect(toolCallEvents.map((e) => e.name)).toContain('read_file');
        expect(toolCallEvents.map((e) => e.name)).toContain('edit_file');

        // 3. TOOL_RESULT events should be emitted for both
        //
        // 日本語
        // 3. 両方に対して TOOL_RESULT が発行されるはずです。
        expect(toolResultEvents).toHaveLength(2);

        // 4. Verify blocked tool result has success=false and error message
        //
        // 日本語
        // 4. ブロックしたツールの結果に success=false とエラーメッセージがあることを確認します。
        const editResult = toolResultEvents.find((e) => e.name === 'edit_file');
        expect(editResult).toBeDefined();
        expect(editResult!.success).toBe(false);
        expect(editResult!.error).toContain('not found');
        expect(editResult!.callId).toBe('call_edit');

        // 5. Verify allowed tool result has success=true
        //
        // 日本語
        // 5. 許可したツールの結果が success=true であることを確認します。
        const readResult = toolResultEvents.find((e) => e.name === 'read_file');
        expect(readResult).toBeDefined();
        expect(readResult!.success).toBe(true);
      });

      describe.each(LOOPS)('model rounds on the $name loop', (loop) => {
        let expectLoop: () => void;
        beforeEach(() => {
          expectLoop = useAgentLoop(loop);
        });
        afterEach(() => expectLoop());

        it('should mark truncated subagent write_file calls as output-truncated errors', async () => {
          const { config, toolConfig } = await setupWriteFile();
          mockSendMessageStream.mockImplementation(async () =>
            streamOf<object>(
              writeCall('call_write', { file_path: '/tmp/truncated.txt' }),
              partsChunk([], 'MAX_TOKENS'),
              partsChunk([{ text: 'done' }]),
            ),
          );
          const writeResult = await runWrite(config, toolConfig);

          expect(writeResult.success).toBe(false);
          expect(writeResult.error).toContain(
            'truncated due to max_tokens limit',
          );
          expect(writeResult.error).toContain(
            'rejected to prevent writing truncated content',
          );
          expect(writeResult.error).not.toContain(
            "params must have required property 'content'",
          );
        });

        it('clears the truncation flag when a retry replaces the attempt', async () => {
          const { config, toolConfig } = await setupWriteFile();
          // First call: truncated (MAX_TOKENS). Retry resets state, second call:
          // complete write_file. The scheduler should see wasOutputTruncated=false
          // for the retried response and allow the tool to proceed. The second
          // round's plain text ends the agent loop.
          //
          // 日本語
          // 最初の応答は MAX_TOKENS で打ち切られます。再試行で状態をリセットし、
          // 2回目は完全な write_file の引数を返します。スケジューラーは再試行後の応答で
          // wasOutputTruncated=false を確認し、ツール呼び出しを先へ進められるはずです。
          // 2ラウンド目のプレーンテキストで、エージェントのループを終了します。
          mockSendMessageStream
            .mockImplementationOnce(async () =>
              streamOf<object>(
                // Truncated response with incomplete write_file args
                //
                // 日本語
                // 打ち切られた応答には不完全な write_file の引数があります。
                writeCall('call_write_truncated', {
                  file_path: '/tmp/retry-test.txt',
                }),
                partsChunk([], 'MAX_TOKENS'),
                { type: 'retry' },
                // After retry, complete response with all required args
                //
                // 日本語
                // 再試行後の完全な応答には、必須の引数がすべて揃っています。
                writeCall('call_write_complete', {
                  file_path: '/tmp/retry-test.txt',
                  content: 'hello',
                }),
                partsChunk([], 'STOP'),
              ),
            )
            .mockImplementation(async () =>
              streamOf(partsChunk([{ text: 'done' }], 'STOP')),
            );
          const writeResult = await runWrite(config, toolConfig);

          // After retry the wasOutputTruncated flag must have been cleared, so
          // the call should NOT be rejected with a truncation error — even if
          // execution fails for unrelated reasons (e.g. mock filesystem).
          // The retry also dropped the truncated attempt's call.
          //
          // 日本語
          // 再試行後は wasOutputTruncated が消去されている必要があります。
          // モックのファイルシステムでの失敗など別の理由で実行に失敗しても、
          // 応答の打ち切りを理由に呼び出しを拒否しないことを確認します。
          // 再試行により、打ち切られた試行の呼び出しも除外されています。
          expect(writeResult.callId).toBe('call_write_complete');
          expect(writeResult.error).not.toContain(
            'truncated due to max_tokens limit',
          );
          expect(writeResult.error).not.toContain(
            'rejected to prevent writing truncated content',
          );
        });

        it.each([
          { retry: { type: 'retry' as const, isContinuation: true } },
          { retry: { type: 'retry' as const } },
        ])(
          'forwards retry events to the subagent tool-call cap',
          async ({ retry }) => {
            const loopSpy = vi
              .spyOn(TurnToolCallCap.prototype, 'check')
              .mockReturnValue(false);

            const { config } = await createMockConfig();
            mockSendMessageStream.mockResolvedValue(
              streamOf<object>(
                { ...retry },
                partsChunk([{ text: 'done' }], 'STOP'),
              ),
            );
            await runAgent(config, {
              tools: { tools: [] },
              emitter: new AgentEventEmitter(),
            });

            const retryArg = loopSpy.mock.calls.find(
              ([event]) => event.type === LlmEventType.Retry,
            )?.[0] as { type: LlmEventType; isContinuation?: boolean };
            expect(retryArg).toEqual(
              expect.objectContaining({ type: LlmEventType.Retry }),
            );
            if ('isContinuation' in retry) {
              expect(retryArg.isContinuation).toBe(true);
            } else {
              expect(retryArg).not.toHaveProperty('isContinuation');
            }
          },
        );
      });

      it('keeps automatic max token escalation warm for the next agent round', async () => {
        const { config, toolConfig } = await setupWriteFile();
        mockSendMessageStream
          .mockImplementationOnce(async () =>
            streamOf<object>(
              { type: 'retry', maxOutputTokensEscalated: 65_536 },
              writeCall('call_write_complete', {
                file_path: '/tmp/sticky-escalation.txt',
                content: 'hello',
              }),
              partsChunk([], 'STOP'),
            ),
          )
          .mockImplementation(async () =>
            streamOf(partsChunk([{ text: 'done' }], 'STOP')),
          );
        await runAgent(config, { tools: toolConfig });

        expect(mockSendMessageStream).toHaveBeenCalledTimes(2);
        expect(
          mockSendMessageStream.mock.calls[0][1].config.maxOutputTokens,
        ).toBeUndefined();
        expect(
          mockSendMessageStream.mock.calls[1][1].config.maxOutputTokens,
        ).toBe(65_536);
      });
    });

    describe('on the shared agent loop and its event-bus kernel', () => {
      const EVENTS = [
        AgentEventType.ROUND_START,
        AgentEventType.STREAM_TEXT,
        AgentEventType.ROUND_TEXT,
        AgentEventType.ROUND_END,
        AgentEventType.TOOL_CALL,
        AgentEventType.TOOL_RESULT,
        AgentEventType.USAGE_METADATA,
        AgentEventType.FINISH,
        AgentEventType.ERROR,
      ] as const;
      const VOLATILE = new Set([
        'timestamp',
        'runId',
        'subagentId',
        'durationMs',
        'startTimeMs',
        'totalDurationMs',
        'startedAt',
        'endedAt',
        'executionDurationMs',
        'executionId',
      ]);
      /** The agent's id, which each run draws anew, inside prompt ids. （実行ごとに新しく決まるエージェント ID は、プロンプト ID の中に含まれます。） */
      const AGENT_ID = /test-agent-[0-9a-f]+/g;
      /**
       * An event with a placeholder for each field that differs between any
       * two runs, so the field must still be there.
       *
       * 日本語
       * 実行間で値が変わる各フィールドを、プレースホルダーに置き換えたイベントです。フィールド自体は残っている必要があります。
       */
      const stable = (event: object) =>
        JSON.parse(
          JSON.stringify(event, (key, value) =>
            VOLATILE.has(key) ? '<volatile>' : value,
          ).replace(AGENT_ID, 'test-agent-<id>'),
        );
      type Outcome = {
        requests: unknown[];
        events: Array<[string, unknown]>;
        terminateMode: AgentTerminateMode;
        error?: string;
        turns: number;
      };
      /**
       * Runs `scenario` on each loop: what the model received, the agent's
       * events and how the run ended.
       *
       * 日本語
       * 各ループで scenario を実行し、モデルが受け取った内容、エージェントのイベント、実行の終了結果を返します。
       */
      const onEachLoop = async (
        scenario: (run: AbortController) => void,
      ): Promise<Outcome[]> => {
        const outcomes: Outcome[] = [];
        try {
          for (const { shared, kernel } of LOOPS) {
            vi.stubEnv(
              'QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP',
              shared ? '1' : '0',
            );
            vi.stubEnv(
              'QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP',
              kernel ? '1' : undefined,
            );
            mockSendMessageStream.mockReset();
            const run = new AbortController();
            scenario(run);
            const { config } = await setupListFiles();
            const emitter = new AgentEventEmitter();
            const events: Array<[string, unknown]> = [];
            for (const type of EVENTS) {
              emitter.on(type, (event: object) =>
                events.push([type, stable(event)]),
              );
            }
            const turn = vi.spyOn(Turn.prototype, 'run');
            const scope = await createAgent(config, {
              tools: { tools: ['list_files'] },
              emitter,
            });
            let error: string | undefined;
            await scope
              .execute(new ContextState(), run.signal)
              .catch((e: unknown) => {
                error = e instanceof Error ? e.message : String(e);
              });
            expect(turn).toHaveBeenCalledTimes(
              shared ? mockSendMessageStream.mock.calls.length : 0,
            );
            turn.mockRestore();
            outcomes.push({
              requests: mockSendMessageStream.mock.calls.map(
                ([model, params, promptId]) =>
                  stable({
                    model,
                    message: params.message,
                    tools: params.config.tools,
                    maxOutputTokens: params.config.maxOutputTokens,
                    promptId,
                  }),
              ),
              events,
              terminateMode: scope.getTerminateMode(),
              ...(error !== undefined ? { error } : {}),
              turns: mockSendMessageStream.mock.calls.length,
            });
          }
        } finally {
          vi.unstubAllEnvs();
        }
        return outcomes;
      };
      const listFiles = (id: string) => call('list_files', { path: '.' }, id);
      const answer = partsChunk(
        [{ text: 'Thinking.', thought: true }, { text: 'Done.' }],
        'STOP',
      );

      it('sends each round on a Turn with the same requests and events', async () => {
        const [current, shared, kernel] = await onEachLoop(() =>
          mockSendMessageStream
            .mockImplementationOnce(async () =>
              streamOf<object>(
                partsChunk([{ text: 'Let me look.' }]),
                callsChunk([listFiles('call_1')], {
                  usageMetadata: { totalTokenCount: 7 },
                }),
              ),
            )
            .mockImplementation(async () => streamOf(answer)),
        );
        expect(shared.turns).toBe(2);
        expect(shared).toEqual(current);
        expect(kernel).toEqual(shared);
      });

      it('keeps the escalated output limit and drops a retried attempt as before', async () => {
        const [current, shared, kernel] = await onEachLoop(() =>
          mockSendMessageStream
            .mockImplementationOnce(async () =>
              streamOf<object>(
                callsChunk([listFiles('call_stale')]),
                { type: 'retry', maxOutputTokensEscalated: 65_536 },
                callsChunk([listFiles('call_1')]),
              ),
            )
            .mockImplementation(async () => streamOf(answer)),
        );
        expect(shared.requests[1]).toMatchObject({ maxOutputTokens: 65_536 });
        expect(JSON.stringify(shared.requests[1])).not.toContain('call_stale');
        expect(shared).toEqual(current);
        expect(kernel).toEqual(shared);
      });

      it.each([
        {
          description: 'a later chunk supplies the ID',
          chunks: [
            callsChunk([listFiles('call_1')]),
            { type: 'chunk', value: { responseId: 'response-1' } },
          ],
          responseId: 'response-1',
        },
        {
          description: 'the retried attempt has no ID',
          chunks: [
            { type: 'chunk', value: { responseId: 'discarded-response' } },
            { type: 'retry' },
            callsChunk([listFiles('call_1')]),
          ],
          responseId: undefined,
        },
      ])(
        'correlates tool requests when $description',
        async ({ chunks, responseId }) => {
          const schedule = vi.spyOn(CoreToolScheduler.prototype, 'schedule');
          await onEachLoop(() =>
            mockSendMessageStream
              .mockImplementationOnce(async () => streamOf<object>(...chunks))
              .mockImplementation(async () => streamOf(answer)),
          );
          expect(schedule).toHaveBeenCalledTimes(LOOPS.length);
          for (const [requests] of schedule.mock.calls) {
            expect(requests).toMatchObject([
              { callId: 'call_1', response_id: responseId },
            ]);
          }
        },
      );

      it('ends the run with the failure the request threw', async () => {
        const [current, shared, kernel] = await onEachLoop(() =>
          mockSendMessageStream.mockImplementation(async () =>
            (async function* () {
              yield partsChunk([{ text: 'Partial' }]);
              throw new Error('upstream exploded');
            })(),
          ),
        );
        expect(shared).toMatchObject({
          terminateMode: AgentTerminateMode.ERROR,
          error: 'upstream exploded',
        });
        expect(shared).toEqual(current);
        expect(kernel).toEqual(shared);
      });

      it('stops the round at a tool call past the cap, and closes the stream', async () => {
        const closed: boolean[] = [];
        const [current, shared, kernel] = await onEachLoop(() => {
          vi.spyOn(TurnToolCallCap.prototype, 'check').mockImplementation(
            (event) => event.type === LlmEventType.ToolCallRequest,
          );
          mockSendMessageStream.mockImplementation(async () =>
            (async function* () {
              try {
                yield callsChunk([listFiles('call_over_cap')]);
                yield partsChunk([{ text: 'never seen' }]);
              } finally {
                closed.push(true);
              }
            })(),
          );
        });
        expect(shared.terminateMode).toBe(AgentTerminateMode.LOOP_DETECTED);
        expect(shared.turns).toBe(1);
        expect(closed).toEqual(LOOPS.map(() => true));
        expect(shared).toEqual(current);
        expect(kernel).toEqual(shared);
      });

      it('cancels the run when its signal aborts mid-stream', async () => {
        const [current, shared, kernel] = await onEachLoop((run) =>
          mockSendMessageStream.mockImplementation(async () =>
            (async function* () {
              yield partsChunk([{ text: 'Started.' }]);
              // The parent cancels the run mid-stream.
              //
              // 日本語
              // 親がストリームの途中で実行をキャンセルします。
              run.abort();
              yield partsChunk([{ text: 'Never seen.' }]);
            })(),
          ),
        );
        expect(shared.terminateMode).toBe(AgentTerminateMode.CANCELLED);
        expect(shared).toEqual(current);
        expect(kernel).toEqual(shared);
      });

      it('cancels the run when its signal aborts during a tool batch', async () => {
        const schedule = CoreToolScheduler.prototype.schedule;
        const [current, shared, kernel] = await onEachLoop((run) => {
          mockSendMessageStream.mockImplementation(async () =>
            streamOf(callsChunk([listFiles('call_1')])),
          );
          // The parent cancels the run as the batch is scheduled.
          //
          // 日本語
          // バッチを予約するときに親が実行をキャンセルします。
          vi.spyOn(CoreToolScheduler.prototype, 'schedule').mockImplementation(
            function (this: CoreToolScheduler, ...args) {
              run.abort();
              return schedule.apply(this, args);
            },
          );
        });
        expect(shared.terminateMode).toBe(AgentTerminateMode.CANCELLED);
        expect(shared).toEqual(current);
        expect(kernel).toEqual(shared);
      });

      it('drops the calls of a model the fallback replaced (intended difference)', async () => {
        const [current, shared, kernel] = await onEachLoop(() =>
          mockSendMessageStream
            .mockImplementationOnce(async () =>
              streamOf<object>(
                callsChunk([listFiles('call_failed_model')]),
                {
                  type: 'model_fallback',
                  info: { fromModel: 'a', toModel: 'b' },
                },
                callsChunk([listFiles('call_1')]),
              ),
            )
            .mockImplementation(async () => streamOf(answer)),
        );
        const sentIds = (outcome: Outcome) =>
          JSON.stringify(outcome.requests[1]).match(/call_\w+/g);
        expect(sentIds(current)).toEqual(['call_failed_model', 'call_1']);
        expect(sentIds(shared)).toEqual(['call_1']);
        expect(kernel).toEqual(shared);
      });
    });
  });
});
