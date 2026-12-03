/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./nonInteractiveCliCommands.ts の handleSlashCommand() と
// getAvailableCommands() の単体テスト。非対話モード（`qwen -p "/xxx"` のヘッドレス実行や stream-json）
// および ACP（IDE 連携）でスラッシュコマンドを受け取ったとき、
//   - 未知の入力はモデルへ素通し（no_command）、非対応コマンドは unsupported を返すか
//   - コマンドの action を実行し、その戻り値（message / submit_prompt / goal_control 等）を正しく返すか
//   - スキル利用テレメトリ、UserPromptExpansion フック、無効化設定（disabledSlashCommands）、
//     複数スキルの連結（stacked skills）、事前承認（admission）が正しく効くか
// を検証する。主な呼び出し元: packages/cli/src/nonInteractiveCli.ts（runNonInteractive）と
// packages/cli/src/acp-integration 配下のセッション処理。
// 方針: CommandService をモック化してコマンド一覧をテストごとに差し替え、Config も必要な
// メソッドだけを vi.fn() で持つ偽オブジェクトにしている（本物のローダーやファイル読み込みは走らない）。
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
  getAvailableCommands,
  handleSlashCommand,
} from './nonInteractiveCliCommands.js';
import {
  createGoalRuntime,
  type ChatRecord,
  type Config,
  type GoalJournal,
  type GoalStateRecordPayloadV2,
  uiTelemetryService,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from './config/settings.js';
import {
  CommandKind,
  type CommandSource,
  type ExecutionMode,
  type NonInteractiveSlashCommandPolicy,
  type SlashCommand,
} from './ui/commands/types.js';
import { filterCommandsForMode } from './services/commandUtils.js';
import { MAX_STACKED_SKILLS } from './ui/commands/commands.js';
import { goalCommand } from './ui/commands/goalCommand.js';
import { BuiltinCommandLoader } from './services/BuiltinCommandLoader.js';
import { BundledSkillLoader } from './services/BundledSkillLoader.js';
import { FileCommandLoader } from './services/FileCommandLoader.js';
import { McpPromptLoader } from './services/McpPromptLoader.js';
import { SavedWorkflowLoader } from './services/saved-workflow-loader.js';
import { SkillCommandLoader } from './services/SkillCommandLoader.js';
import type { ICommandLoader } from './services/types.js';

// 【補足】core パッケージは本物を読み込みつつ、recordAutoSkillUsage（自動生成スキルの利用記録）
// だけを差し替える部分モック。`importOriginal` で元モジュールを取り出してスプレッドで展開している。
// vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られて import より前に実行されるため、
// そこで参照するモック関数は vi.hoisted() で同じく先に作っておく必要がある。
const recordAutoSkillUsageMock = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  recordAutoSkillUsage: recordAutoSkillUsageMock,
}));

// Mock the CommandService
// CommandService をモック化する
// 【補足】CommandService.create() が返すサービスの各メソッドをテスト側で制御するため。
// 実物はスキル・ファイル・MCP プロンプト等の全ローダーを走らせてしまう。
const mockGetCommands = vi.hoisted(() => vi.fn());
const mockGetCommandsForMode = vi.hoisted(() => vi.fn());
const mockGetModelInvocableCommands = vi.hoisted(() => vi.fn());
const mockCommandServiceCreate = vi.hoisted(() => vi.fn());
vi.mock('./services/CommandService.js', () => ({
  CommandService: {
    create: mockCommandServiceCreate,
  },
}));

// 【補足】制限付きの実行ポリシー（NonInteractiveSlashCommandPolicy）。セッションのリセット、
// workspace 設定の書き込み、モデル選択の永続化を禁止し、組み込みの /clear と /export をブロックする。
// 主に ACP の制限モードを想定したテストで handleSlashCommand / getAvailableCommands の第 6 引数等に渡す。
const restrictedPolicy: NonInteractiveSlashCommandPolicy = {
  allowSessionReset: false,
  allowWorkspaceSettingsWrite: false,
  persistModelSelection: false,
  blockedBuiltinCommandNames: ['clear', 'export'],
};

// 【補足】handleSlashCommand(入力文字列, AbortController, Config, LoadedSettings, ...) の振る舞いを検証する。
// 戻り値は `type` で分岐する判別可能ユニオン（discriminated union）:
// no_command / unsupported / message / submit_prompt / goal_control など。
describe('handleSlashCommand', () => {
  let mockConfig: Config;
  let mockSettings: LoadedSettings;
  let abortController: AbortController;
  let mockFireUserPromptExpansionEvent: ReturnType<typeof vi.fn>;

  // 【補足】/goal コマンドが使う GoalRuntime の「記録先（journal）」の偽実装。
  // 本物はセッション履歴ファイルへ書き込むが、ここでは渡された payload をそのまま ChatRecord 形に
  // 包んで返すだけにして、ファイル I/O なしでゴール状態の遷移を検証できるようにしている。
  const createJournal = (): GoalJournal => ({
    getTranscriptCursor: () => ({ recordId: null }),
    async recordGoalState(
      recordUuid: string,
      payload: GoalStateRecordPayloadV2,
    ): Promise<ChatRecord> {
      return {
        uuid: recordUuid,
        parentUuid: null,
        sessionId: 'test-session',
        timestamp: new Date(0).toISOString(),
        type: 'system',
        subtype: 'goal_state',
        provenance: 'goal_control',
        cwd: '/test/project',
        version: 'test',
        systemPayload: structuredClone(payload),
      };
    },
  });

  // 【補足】各テストの前に、モックの呼び出し履歴・テレメトリ集計をリセットし、
  // 偽の CommandService / Config / LoadedSettings / AbortController を作り直す（テスト間の干渉防止）。
  beforeEach(() => {
    vi.clearAllMocks();
    uiTelemetryService.reset();
    const goalRuntime = createGoalRuntime({ journal: createJournal() });
    // getCommandsForMode applies real mode filtering on top of getCommands()
    // getCommandsForMode は getCommands() の結果に本物のモード絞り込みを適用する
    // 【補足】モードごとの絞り込み（filterCommandsForMode）はモックせず本物を使うことで、
    // supportedModes による「このモードで使えるか」の判定もテスト対象に含めている。
    mockGetCommandsForMode.mockImplementation((mode: ExecutionMode) =>
      filterCommandsForMode(mockGetCommands(), mode),
    );
    mockGetModelInvocableCommands.mockImplementation(() =>
      mockGetCommands().filter(
        (command: { modelInvocable?: boolean; hidden?: boolean }) =>
          !command.hidden && command.modelInvocable === true,
      ),
    );
    mockCommandServiceCreate.mockResolvedValue({
      getCommands: mockGetCommands,
      getCommandsForMode: mockGetCommandsForMode,
      getModelInvocableCommands: mockGetModelInvocableCommands,
    });
    mockFireUserPromptExpansionEvent = vi.fn().mockResolvedValue(undefined);

    // 【補足】handleSlashCommand が参照する Config のメソッドだけを持つ偽オブジェクト。
    // `as unknown as Config` で型を合わせている（Java の強制キャストに近く、実行時の検査はない）。
    // hasHooksForEvent: true + getHookSystem で、UserPromptExpansion フックが発火する前提にしている。
    mockConfig = {
      getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
      isInteractive: vi.fn().mockReturnValue(false),
      getSessionId: vi.fn().mockReturnValue('test-session'),
      getFolderTrustFeature: vi.fn().mockReturnValue(false),
      getFolderTrust: vi.fn().mockReturnValue(false),
      getProjectRoot: vi.fn().mockReturnValue('/test/project'),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      getDisableAllHooks: vi.fn().mockReturnValue(false),
      hasHooksForEvent: vi.fn().mockReturnValue(true),
      getHookSystem: vi.fn().mockReturnValue({
        addFunctionHook: vi.fn().mockReturnValue('goal-hook-id'),
        removeFunctionHook: vi.fn().mockReturnValue(true),
        fireUserPromptExpansionEvent: mockFireUserPromptExpansionEvent,
      }),
      setModelInvocableCommandsProvider: vi.fn(),
      setModelInvocableCommandsExecutor: vi.fn(),
      getDisabledSlashCommands: vi.fn().mockReturnValue([]),
      getGoalRuntime: vi.fn(() => goalRuntime),
      getGoalRuntimeReady: vi.fn(async () => goalRuntime),
      storage: {},
    } as unknown as Config;

    mockSettings = {
      system: { path: '', settings: {} },
      systemDefaults: { path: '', settings: {} },
      user: { path: '', settings: {} },
      workspace: { path: '', settings: {} },
    } as LoadedSettings;

    abortController = new AbortController();
  });

  afterEach(() => {
    uiTelemetryService.reset();
  });

  // 【補足】`/` で始まらない入力はコマンドではないので no_command（呼び出し側はそのままモデルへ送る）。
  it('should return no_command for non-slash input', async () => {
    const result = await handleSlashCommand(
      'regular text',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('no_command');
  });

  // 【補足】未登録の `/xxx` も no_command。パス（例: /tmp）などをコマンド扱いして握りつぶさないため。
  it('should return no_command for unknown slash commands', async () => {
    mockGetCommands.mockReturnValue([]);

    const result = await handleSlashCommand(
      '/unknowncommand',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('no_command');
  });

  // 【補足】SSH ワークスペース（getExecutionEnvironment が値を返す＝リモート実行環境）では、
  // ローカル前提のコマンド（/init、ファイルコマンド）は実行前に unsupported で止める。
  // また CommandService には BuiltinCommandLoader だけが渡され、ローカルのスキルやカスタム
  // コマンドを読み込まないことも確認する（リモート側でローカル資産を勝手に使わせないため）。
  it('blocks local SSH workspace commands before execution and does not load custom commands', async () => {
    mockConfig.getExecutionEnvironment = vi.fn().mockReturnValue({});
    const action = vi.fn();
    mockGetCommands.mockReturnValue([
      {
        name: 'init',
        kind: CommandKind.BUILT_IN,
        supportedModes: ['acp', 'non_interactive'],
        action,
      },
      {
        name: 'model',
        kind: CommandKind.FILE,
        supportedModes: ['acp', 'non_interactive'],
        action,
      },
    ]);
    for (const command of ['/init', '/model']) {
      expect(
        (
          await handleSlashCommand(
            command,
            abortController,
            mockConfig,
            mockSettings,
          )
        ).type,
      ).toBe('unsupported');
    }
    expect(action).not.toHaveBeenCalled();
    for (const [loaders] of mockCommandServiceCreate.mock.calls) {
      expect(loaders).toEqual([expect.any(BuiltinCommandLoader)]);
    }
  });

  // 【補足】SSH 環境で `/var ...` のようなパス始まりの文章は、コマンドでなく普通のテキストとしてモデルへ送る。
  // `it.each([...])` は配列の各要素でテストを繰り返す（`%s` がテスト名に埋め込まれる）。
  it.each(['/var is filling up', '/tmp is full', '/custom'])(
    'sends an unknown SSH slash prefix to the model as text: %s',
    async (query) => {
      mockConfig.getExecutionEnvironment = vi.fn().mockReturnValue({});
      mockGetCommands.mockReturnValue([]);
      expect(
        await handleSlashCommand(
          query,
          abortController,
          mockConfig,
          mockSettings,
        ),
      ).toEqual({ type: 'no_command' });
    },
  );

  // 【補足】SSH 環境では一覧に出るのは /model のようなセッション内で完結するコマンドだけで、
  // /model 実行時もモデル選択や workspace 設定を永続化しないポリシーで action が呼ばれることを確認する。
  it('shows only SSH session commands and prevents model setting persistence', async () => {
    mockConfig.getExecutionEnvironment = vi.fn().mockReturnValue({});
    const action = vi.fn().mockResolvedValue({
      type: 'message',
      messageType: 'info',
      content: 'model changed',
    });
    mockGetCommands.mockReturnValue([
      {
        name: 'model',
        kind: CommandKind.BUILT_IN,
        supportedModes: ['acp', 'non_interactive'],
        action,
      },
      {
        name: 'clear',
        kind: CommandKind.BUILT_IN,
        supportedModes: ['acp', 'non_interactive'],
        action: vi.fn(),
      },
    ]);
    expect(
      (
        await getAvailableCommands(mockConfig, abortController.signal, 'acp')
      ).map((command) => command.name),
    ).toEqual(['model']);
    expect(
      (
        await handleSlashCommand(
          '/model selected',
          abortController,
          mockConfig,
          mockSettings,
        )
      ).type,
    ).toBe('message');
    expect(action).toHaveBeenCalledWith(
      expect.objectContaining({
        executionPolicy: expect.objectContaining({
          allowWorkspaceSettingsWrite: false,
          persistModelSelection: false,
        }),
      }),
      'selected',
    );
    expect(mockCommandServiceCreate.mock.calls[0]?.[0]).toEqual([
      expect.any(BuiltinCommandLoader),
    ]);
  });

  // 【補足】組み込みコマンドは supportedModes 未指定だと「対話モード専用」扱いになることを確認する。
  it('should return unsupported for built-in commands without non-interactive supportedModes', async () => {
    const mockHelpCommand = {
      name: 'help',
      description: 'Show help',
      kind: CommandKind.BUILT_IN,
      // No supportedModes → BUILT_IN fallback → interactive only
      // supportedModes なし → BUILT_IN の既定扱い → 対話モード専用
      action: vi.fn(),
    };
    mockGetCommands.mockReturnValue([mockHelpCommand]);

    const result = await handleSlashCommand(
      '/help',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('unsupported');
    if (result.type === 'unsupported') {
      expect(result.reason).toContain('/help');
      expect(result.reason).toContain('not supported');
    }
  });

  it('should return unsupported for /help when using default allowed list', async () => {
    const mockHelpCommand = {
      name: 'help',
      description: 'Show help',
      kind: CommandKind.BUILT_IN,
      action: vi.fn(),
    };
    mockGetCommands.mockReturnValue([mockHelpCommand]);

    const result = await handleSlashCommand(
      '/help',
      abortController,
      mockConfig,
      mockSettings,
      // Default allowed list: ['init', 'summary', 'compress']
      // 既定の許可リスト: ['init', 'summary', 'compress']
    );

    expect(result.type).toBe('unsupported');
    if (result.type === 'unsupported') {
      expect(result.reason).toBe(
        'The command "/help" is not supported in this mode.',
      );
    }
  });

  // 【補足】コマンドが返した message 結果に付く成果物（artifacts: 例として /export が書き出したファイル）の
  // 記述子が、そのまま呼び出し側（ACP クライアント等）へ転送されることを確認する。
  it('forwards artifact descriptors from a message command result', async () => {
    const artifacts = [
      {
        kind: 'file',
        storage: 'workspace',
        title: 'export.md',
        workspacePath: 'export.md',
        sizeBytes: 42,
      },
    ];
    mockGetCommands.mockReturnValue([
      {
        name: 'export',
        description: 'Export',
        kind: CommandKind.BUILT_IN,
        supportedModes: ['acp'],
        action: vi.fn().mockResolvedValue({
          type: 'message',
          messageType: 'info',
          content: 'Exported.',
          artifacts,
        }),
      },
    ]);
    vi.mocked(mockConfig.getExperimentalZedIntegration).mockReturnValue(true);
    const result = await handleSlashCommand(
      '/export md',
      abortController,
      mockConfig,
      mockSettings,
    );
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
      content: 'Exported.',
      artifacts,
    });
  });

  // 【補足】supportedModes に non_interactive を持つ組み込みコマンドは実際に action が実行される。
  it('should execute local commands with non_interactive supportedModes', async () => {
    const mockInitCommand = {
      name: 'init',
      description: 'Initialize project',
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: vi.fn().mockResolvedValue({
        type: 'message',
        messageType: 'info',
        content: 'Project initialized',
      }),
    };
    mockGetCommands.mockReturnValue([mockInitCommand]);

    const result = await handleSlashCommand(
      '/init',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('message');
    if (result.type === 'message') {
      expect(result.content).toBe('Project initialized');
    }
  });

  // 【補足】ポリシーでブロックされた /clear は、別名（altNames: /reset, /new）で呼んでも
  // action 実行前に止まることを確認する。別名を見落とすとポリシーを迂回できてしまう。
  it('blocks a canonical built-in through its alias before action execution', async () => {
    const action = vi.fn();
    mockGetCommands.mockReturnValue([
      {
        name: 'clear',
        altNames: ['reset', 'new'],
        description: 'Reset the session',
        kind: CommandKind.BUILT_IN,
        supportedModes: ['acp'] as const,
        action,
      },
    ]);
    vi.mocked(mockConfig.getExperimentalZedIntegration).mockReturnValue(true);

    const result = await handleSlashCommand(
      '/reset',
      abortController,
      mockConfig,
      mockSettings,
      undefined,
      restrictedPolicy,
    );

    expect(result).toMatchObject({
      type: 'unsupported',
      originalType: 'unsupported_action',
    });
    expect(action).not.toHaveBeenCalled();
  });

  // 【補足】/btw（本筋とは別の脇道の質問）が非対話モードで実行できることを確認する。
  it('should execute /btw with non_interactive supportedModes', async () => {
    const mockBtwCommand = {
      name: 'btw',
      description: 'Ask a side question',
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: vi.fn().mockResolvedValue({
        type: 'message',
        messageType: 'info',
        content: 'btw> question\nanswer',
      }),
    };
    mockGetCommands.mockReturnValue([mockBtwCommand]);

    const result = await handleSlashCommand(
      '/btw question',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(mockBtwCommand.action).toHaveBeenCalledWith(
      expect.objectContaining({ abortSignal: undefined }),
      'question',
    );
    expect(result.type).toBe('message');
    if (result.type === 'message') {
      expect(result.content).toBe('btw> question\nanswer');
    }
  });

  // 【補足】呼び出し側の AbortController の signal がコマンドの実行コンテキストに渡り、
  // 中断（Ctrl+C や ACP のキャンセル）がコマンド内部まで伝わることを確認する。
  it('passes the abort signal to executed commands', async () => {
    const mockCommand = {
      name: 'advisor',
      description: 'Ask for advice',
      kind: CommandKind.BUILT_IN,
      supportedModes: ['acp'] as const,
      action: vi.fn().mockResolvedValue({
        type: 'message',
        messageType: 'info',
        content: 'ok',
      }),
    };
    vi.mocked(mockConfig.getExperimentalZedIntegration).mockReturnValue(true);
    mockGetCommands.mockReturnValue([mockCommand]);

    await handleSlashCommand(
      '/advisor check this',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(mockCommand.action).toHaveBeenCalledWith(
      expect.objectContaining({ abortSignal: abortController.signal }),
      'check this',
    );
  });

  // 【補足】ここから /goal（エージェントに長期目標を設定する機能）のテスト。
  // 非対話でも結果を goal_control 型（操作内容 operation と、v2 形式のゴール状態スナップショット）で返し、
  // 呼び出し側が UI なしでゴールの状態を受け取れることを確認する。
  it('returns canonical goal_control for a non-interactive create', async () => {
    mockGetCommands.mockReturnValue([goalCommand]);

    const result = await handleSlashCommand(
      '/goal write a hello world script',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result).toMatchObject({
      type: 'goal_control',
      operation: {
        kind: 'set',
        objective: 'write a hello world script',
      },
      response: {
        snapshot: {
          v: 2,
          activity: 'idle',
          goal: {
            objective: 'write a hello world script',
            status: 'active',
          },
        },
      },
    });
  });

  // 【補足】引数なしの /goal は状態確認（status）。まだゴールが無いので goal: null。
  it('returns canonical goal_control for empty non-interactive /goal status', async () => {
    mockGetCommands.mockReturnValue([goalCommand]);

    const result = await handleSlashCommand(
      '/goal',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result).toMatchObject({
      type: 'goal_control',
      operation: { kind: 'status' },
      response: {
        snapshot: { v: 2, activity: 'idle', goal: null },
      },
    });
  });

  // 【補足】作成 → 状態確認の順に呼び、作成したゴールが active として見えることを確認する。
  it('returns the active v2 snapshot for status after create', async () => {
    mockGetCommands.mockReturnValue([goalCommand]);

    await handleSlashCommand(
      '/goal write a hello world script',
      abortController,
      mockConfig,
      mockSettings,
    );
    const result = await handleSlashCommand(
      '/goal',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result).toMatchObject({
      type: 'goal_control',
      operation: { kind: 'status' },
      response: {
        snapshot: {
          goal: {
            objective: 'write a hello world script',
            status: 'active',
          },
        },
      },
    });
  });

  // 【補足】/goal clear でゴールが消えた状態のスナップショットが返ることを確認する。
  it('returns the cleared v2 snapshot for non-interactive /goal clear', async () => {
    mockGetCommands.mockReturnValue([goalCommand]);

    await handleSlashCommand(
      '/goal write a hello world script',
      abortController,
      mockConfig,
      mockSettings,
    );
    const result = await handleSlashCommand(
      '/goal clear',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result).toMatchObject({
      type: 'goal_control',
      operation: { kind: 'clear' },
      response: {
        snapshot: { v: 2, activity: 'idle', goal: null },
      },
    });
  });

  // 【補足】ACP モードでも /goal clear が同じ形式の結果を返すことを確認する。
  it('returns canonical state for ACP /goal clear', async () => {
    vi.mocked(mockConfig.getExperimentalZedIntegration).mockReturnValue(true);
    mockGetCommands.mockReturnValue([goalCommand]);

    await handleSlashCommand(
      '/goal write a hello world script',
      abortController,
      mockConfig,
      mockSettings,
    );
    const result = await handleSlashCommand(
      '/goal clear',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result).toMatchObject({
      type: 'goal_control',
      operation: { kind: 'clear' },
      cause: 'clear',
      response: {
        snapshot: { v: 2, activity: 'idle', goal: null },
      },
    });
  });

  // 【補足】FILE コマンド（ユーザーが .qwen/commands 等に置いたカスタムコマンド）は、
  // supportedModes を書かなくてもどのモードでも実行できることを確認する。
  it('should execute FILE commands in any mode without explicit supportedModes', async () => {
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Custom prompt' }],
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    const result = await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    if (result.type === 'submit_prompt') {
      expect(result.content).toEqual([{ text: 'Custom prompt' }]);
    }
  });

  // 【補足】コマンドが「このターンだけ別モデルで実行」を指定（modelOverride）した場合、結果に引き継がれること。
  it('passes a submit_prompt modelOverride through to the result', async () => {
    const mockCommand = {
      name: 'custom',
      description: 'Custom command with a per-turn model override',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Run on the override model' }],
        modelOverride: 'glm-5.1',
      }),
    };
    mockGetCommands.mockReturnValue([mockCommand]);

    const result = await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    if (result.type === 'submit_prompt') {
      expect(result.content).toEqual([{ text: 'Run on the override model' }]);
      expect(result.modelOverride).toBe('glm-5.1');
    }
  });

  // 【補足】refreshContextFilesOnWrite（書き込み後に QWEN.md 等のコンテキストファイルを再読込する意図）が
  // 結果に引き継がれることを確認する。
  it('passes context-file refresh intent through submit_prompt results', async () => {
    const mockCommand = {
      name: 'remember',
      description: 'Remember a fact',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Remember this fact' }],
        refreshContextFilesOnWrite: true,
      }),
    };
    mockGetCommands.mockReturnValue([mockCommand]);

    const result = await handleSlashCommand(
      '/remember fact',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    if (result.type === 'submit_prompt') {
      expect(result.refreshContextFilesOnWrite).toBe(true);
    }
  });

  // 【補足】指定が無ければ modelOverride プロパティ自体を結果に含めない（undefined を入れない）。
  it('omits modelOverride when the command does not set one', async () => {
    const mockCommand = {
      name: 'custom',
      description: 'Custom command without a model override',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Run on the session model' }],
      }),
    };
    mockGetCommands.mockReturnValue([mockCommand]);

    const result = await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    if (result.type === 'submit_prompt') {
      expect(result.modelOverride).toBeUndefined();
    }
  });

  // 【補足】ここからスキル利用テレメトリ（uiTelemetryService のセッション別 skills 集計）のテスト。
  // スキルが成功（プロンプト化）したら成功 1 件として集計され、自動生成スキルなら利用記録も呼ばれる。
  it('records successful SKILL submit_prompt commands in session metrics', async () => {
    const mockSkillCommand = {
      name: 'review',
      description: 'Review code',
      kind: CommandKind.SKILL,
      skillDetail: {
        name: 'review-skill',
        level: 'project',
        filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
      },
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Review prompt' }],
      }),
    };
    mockGetCommands.mockReturnValue([mockSkillCommand]);

    const result = await handleSlashCommand(
      '/review',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    expect(
      uiTelemetryService.getMetricsForSession('test-session').skills,
    ).toEqual({
      totalCalls: 1,
      totalSuccess: 1,
      totalFail: 0,
      byName: {
        'review-skill': { count: 1, success: 1, fail: 0 },
      },
    });
    expect(recordAutoSkillUsageMock).toHaveBeenCalledWith('/test/project', {
      name: 'review-skill',
      level: 'project',
      filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
    });
  });

  // 【補足】ACP モードで実行したスキルも同じように集計されることを確認する。
  it('records ACP SKILL submit_prompt commands in session metrics', async () => {
    vi.mocked(mockConfig.getExperimentalZedIntegration).mockReturnValue(true);
    const mockSkillCommand = {
      name: 'review',
      description: 'Review code',
      kind: CommandKind.SKILL,
      supportedModes: ['acp'] as const,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Review prompt' }],
      }),
    };
    mockGetCommands.mockReturnValue([mockSkillCommand]);

    const result = await handleSlashCommand(
      '/review',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    expect(
      uiTelemetryService.getMetricsForSession('test-session').skills,
    ).toEqual({
      totalCalls: 1,
      totalSuccess: 1,
      totalFail: 0,
      byName: {
        review: { count: 1, success: 1, fail: 0 },
      },
    });
  });

  // 【補足】スキルの action が例外を投げた場合は失敗として集計し、例外は呼び出し側へ再送出される。
  it('records failed SKILL commands when action throws', async () => {
    const mockSkillCommand = {
      name: 'review',
      description: 'Review code',
      kind: CommandKind.SKILL,
      action: vi.fn().mockRejectedValue(new Error('boom')),
    };
    mockGetCommands.mockReturnValue([mockSkillCommand]);

    await expect(
      handleSlashCommand('/review', abortController, mockConfig, mockSettings),
    ).rejects.toThrow('boom');

    expect(
      uiTelemetryService.getMetricsForSession('test-session').skills,
    ).toEqual({
      totalCalls: 1,
      totalSuccess: 0,
      totalFail: 1,
      byName: {
        review: { count: 1, success: 0, fail: 1 },
      },
    });
  });

  // 【補足】UserPromptExpansion フックがブロックした場合は失敗扱いにし、
  // 実際には使われていないので自動スキルの利用記録（recordAutoSkillUsage）も呼ばない。
  it('records blocked SKILL submit_prompt commands as failures', async () => {
    mockFireUserPromptExpansionEvent.mockResolvedValue({
      getBlockingError: () => ({
        blocked: true,
        reason: 'Blocked by policy',
      }),
      shouldStopExecution: () => false,
    });
    const mockSkillCommand = {
      name: 'review',
      description: 'Review code',
      kind: CommandKind.SKILL,
      skillDetail: {
        name: 'review',
        level: 'project',
        filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
      },
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: 'Review prompt',
      }),
    };
    mockGetCommands.mockReturnValue([mockSkillCommand]);

    const result = await handleSlashCommand(
      '/review',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('message');
    expect(
      uiTelemetryService.getMetricsForSession('test-session').skills,
    ).toEqual({
      totalCalls: 1,
      totalSuccess: 0,
      totalFail: 1,
      byName: {
        review: { count: 1, success: 0, fail: 1 },
      },
    });
    expect(recordAutoSkillUsageMock).not.toHaveBeenCalled();
  });

  // 【補足】フック自体が例外で落ちた場合も失敗として集計されることを確認する。
  it('records SKILL submit_prompt commands as failures when hooks throw', async () => {
    mockFireUserPromptExpansionEvent.mockRejectedValue(new Error('hook crash'));
    const mockSkillCommand = {
      name: 'review',
      description: 'Review code',
      kind: CommandKind.SKILL,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: 'Review prompt',
      }),
    };
    mockGetCommands.mockReturnValue([mockSkillCommand]);

    await expect(
      handleSlashCommand('/review', abortController, mockConfig, mockSettings),
    ).rejects.toThrow('hook crash');

    expect(
      uiTelemetryService.getMetricsForSession('test-session').skills,
    ).toEqual({
      totalCalls: 1,
      totalSuccess: 0,
      totalFail: 1,
      byName: {
        review: { count: 1, success: 0, fail: 1 },
      },
    });
  });

  // 【補足】FILE コマンドはスキルではないので、スキル集計に含めない。
  it('does not record FILE submit_prompt commands as skill metrics', async () => {
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Custom prompt' }],
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    const result = await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    expect(
      uiTelemetryService.getMetricsForSession('test-session').skills,
    ).toEqual({
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      byName: {},
    });
  });

  // 【補足】ここから UserPromptExpansion フックのテスト。コマンドがプロンプトに展開されたとき、
  // ユーザー設定のフック（settings.json の hooks）に展開結果を渡して検査・追記・ブロックさせる仕組み。
  it('should fire UserPromptExpansion hooks for submit_prompt commands', async () => {
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Expanded prompt' }],
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    const result = await handleSlashCommand(
      '/custom with args',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    expect(mockFireUserPromptExpansionEvent).toHaveBeenCalledWith(
      'custom',
      'with args',
      'Expanded prompt',
      abortController.signal,
    );
  });

  // 【補足】フックが返した追加コンテキスト（additionalContext）がプロンプトの末尾に足されることを確認する。
  it('should append UserPromptExpansion additional context for submit_prompt commands', async () => {
    mockFireUserPromptExpansionEvent.mockResolvedValue({
      getBlockingError: () => ({ blocked: false }),
      shouldStopExecution: () => false,
      getAdditionalContext: () => 'Hook context',
    });
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: 'Expanded prompt' }],
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    const result = await handleSlashCommand(
      '/custom with args',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('submit_prompt');
    if (result.type === 'submit_prompt') {
      expect(result.content).toEqual([
        { text: 'Expanded prompt' },
        { text: '\n\nHook context' },
      ]);
    }
  });

  // 【補足】以下 3 つは「フックを発火させない」条件: 全フック無効化 / 該当イベントのフック未設定 / フックシステム無し。
  it('should not fire UserPromptExpansion hooks when hooks are disabled', async () => {
    vi.mocked(mockConfig.getDisableAllHooks).mockReturnValue(true);
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: 'Expanded prompt',
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    const result = await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(mockFireUserPromptExpansionEvent).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'submit_prompt',
      content: 'Expanded prompt',
      resolvedCommand: { name: 'custom', kind: CommandKind.FILE },
    });
  });

  it('should not fire UserPromptExpansion hooks when no hooks are configured', async () => {
    vi.mocked(mockConfig.hasHooksForEvent).mockReturnValue(false);
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: 'Expanded prompt',
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    const result = await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(mockFireUserPromptExpansionEvent).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'submit_prompt',
      content: 'Expanded prompt',
      resolvedCommand: { name: 'custom', kind: CommandKind.FILE },
    });
  });

  it('should not fire UserPromptExpansion hooks when hook system is unavailable', async () => {
    vi.mocked(mockConfig.getHookSystem).mockReturnValue(undefined);
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: 'Expanded prompt',
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    const result = await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(mockFireUserPromptExpansionEvent).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: 'submit_prompt',
      content: 'Expanded prompt',
      resolvedCommand: { name: 'custom', kind: CommandKind.FILE },
    });
  });

  // 【補足】フックがブロックした場合は submit_prompt を返さず（モデルへ送らず）、理由をメッセージで返す。
  it('should block submit_prompt commands when UserPromptExpansion blocks', async () => {
    mockFireUserPromptExpansionEvent.mockResolvedValue({
      getBlockingError: () => ({
        blocked: true,
        reason: 'Blocked by policy',
      }),
      shouldStopExecution: () => false,
    });
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: 'Expanded prompt',
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    const result = await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'UserPromptExpansion blocked: Blocked by policy',
      resolvedCommand: { name: 'custom', kind: CommandKind.FILE },
    });
  });

  // 【補足】モデルがツール経由でコマンドを呼ぶ経路（setModelInvocableCommandsExecutor に登録された実行関数）でも、
  // フックのブロック理由がエラーとしてモデルへ返ることを確認する。
  it('should return the block reason for blocked model-invocable command execution', async () => {
    mockFireUserPromptExpansionEvent.mockResolvedValue({
      getBlockingError: () => ({
        blocked: true,
        reason: 'Blocked by policy',
      }),
      shouldStopExecution: () => false,
      getEffectiveReason: () => 'fallback reason',
    });
    const mockFileCommand = {
      name: 'custom',
      description: 'Custom file command',
      kind: CommandKind.FILE,
      modelInvocable: true,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: 'Expanded prompt',
      }),
    };
    mockGetCommands.mockReturnValue([mockFileCommand]);

    await handleSlashCommand(
      '/custom',
      abortController,
      mockConfig,
      mockSettings,
    );

    const executor = vi.mocked(mockConfig.setModelInvocableCommandsExecutor)
      .mock.calls[0]?.[0];
    expect(executor).toBeDefined();

    const content = await executor?.('custom', 'with args');

    expect(content).toEqual({
      error: 'UserPromptExpansion blocked: Blocked by policy',
    });
  });

  // 【補足】/quit のような対話 UI 前提のコマンドは非対話では unsupported。
  it('should return unsupported for other built-in commands like /quit', async () => {
    const mockQuitCommand = {
      name: 'quit',
      description: 'Quit application',
      kind: CommandKind.BUILT_IN,
      action: vi.fn(),
    };
    mockGetCommands.mockReturnValue([mockQuitCommand]);

    const result = await handleSlashCommand(
      '/quit',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('unsupported');
    if (result.type === 'unsupported') {
      expect(result.reason).toContain('/quit');
      expect(result.reason).toContain('not supported');
    }
  });

  // 【補足】action を持たないコマンド（サブコマンドの親など）を呼んでも落ちないことを確認する。
  it('should handle command with no action', async () => {
    const mockCommand = {
      name: 'noaction',
      description: 'Command without action',
      kind: CommandKind.FILE,
      // No action property
      // action プロパティなし
    };
    mockGetCommands.mockReturnValue([mockCommand]);

    const result = await handleSlashCommand(
      '/noaction',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('no_command');
  });

  // 【補足】action が何も返さない（void）場合は「実行成功」の info メッセージを返す。
  it('should return message when command returns void', async () => {
    const mockCommand = {
      name: 'voidcmd',
      description: 'Command that returns void',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue(undefined),
    };
    mockGetCommands.mockReturnValue([mockCommand]);

    const result = await handleSlashCommand(
      '/voidcmd',
      abortController,
      mockConfig,
      mockSettings,
    );

    expect(result.type).toBe('message');
    if (result.type === 'message') {
      expect(result.content).toBe('Command executed successfully.');
      expect(result.messageType).toBe('info');
    }
  });

  // 【補足】設定 disabledSlashCommands（Config.getDisabledSlashCommands）で無効化されたコマンドのテスト。
  // 無効化されたコマンドは「未知のコマンド」ではなく「無効化されている」と理由付きで unsupported を返す。
  describe('disabled slash commands', () => {
    const mockDisabledCommand = {
      name: 'help',
      description: 'Show help',
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: vi.fn().mockResolvedValue({
        type: 'message',
        messageType: 'info',
        content: 'Help content',
      }),
    };

    it('should return unsupported with disabled reason for a disabled command', async () => {
      mockGetCommands.mockReturnValue([mockDisabledCommand]);
      vi.mocked(mockConfig.getDisabledSlashCommands).mockReturnValue(['help']);

      const result = await handleSlashCommand(
        '/help',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('unsupported');
      if (result.type === 'unsupported') {
        expect(result.reason).toContain('disabled');
        expect(result.originalType).toBe('filtered_command');
      }
    });

    // 【補足】無効化リストとの照合は大文字小文字を区別しない（/HELP でも止まる）。
    it('should match disabled command names case-insensitively', async () => {
      mockGetCommands.mockReturnValue([mockDisabledCommand]);
      vi.mocked(mockConfig.getDisabledSlashCommands).mockReturnValue(['HELP']);

      const result = await handleSlashCommand(
        '/help',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('unsupported');
      if (result.type === 'unsupported') {
        expect(result.reason).toContain('disabled');
      }
    });

    it('names the legacy bare entry as the blocker of a prefixed skill command', async () => {
      // The gate (`CommandService.create`) drops this command under either
      // spelling. This surface only reports why, so it has to agree with the
      // gate on which names count: matching the registry name alone would send
      // `/demo:pdf` to the model as unknown text when the config in fact
      // removed it.
      // ゲート（`CommandService.create`）はこのコマンドをどちらの綴りでも除外する。この面（handleSlashCommand）は
      // 理由を報告するだけなので、「どの名前が該当するか」についてゲートと一致していなければならない:
      // レジストリ名だけで照合すると、実際には設定で除外されているのに `/demo:pdf` を未知のテキストとして
      // モデルへ送ってしまう。
      // 【補足】「レガシーの素の名前（例: pdf）」で無効化されたとき、接頭辞付きのスキルコマンド（/demo:pdf）も
      // その設定が原因で止まっていると報告できることを確認している。
      mockGetCommands.mockReturnValue([
        {
          name: 'demo:pdf',
          description: 'Run the pdf skill',
          kind: CommandKind.SKILL,
          skillDetail: { name: 'demo:pdf', authoredName: 'pdf' },
          supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
          action: vi.fn().mockResolvedValue({
            type: 'submit_prompt',
            content: [{ text: 'PDF prompt' }],
          }),
        },
      ]);
      vi.mocked(mockConfig.getDisabledSlashCommands).mockReturnValue(['pdf']);

      const result = await handleSlashCommand(
        '/demo:pdf',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('unsupported');
      if (result.type === 'unsupported') {
        expect(result.reason).toContain('disabled');
        expect(result.originalType).toBe('filtered_command');
      }
    });

    // 【補足】無効化リストがあっても、本当に未知のコマンドは従来どおり no_command（モデルへ素通し）。
    it('should still return no_command for genuinely unknown commands even with a denylist', async () => {
      mockGetCommands.mockReturnValue([mockDisabledCommand]);
      vi.mocked(mockConfig.getDisabledSlashCommands).mockReturnValue(['help']);

      const result = await handleSlashCommand(
        '/unknowncommand',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('no_command');
    });

    // 【補足】無効化したコマンドは、モデルが呼べるコマンド一覧（provider）にも、実行関数（executor）にも
    // 現れないことを確認する。SkillTool 経由の「裏口」から無効化を迂回できないようにするため。
    // モックの CommandService.create は、第 3 引数 disabledNames に 'custom' があれば空一覧を返す。
    it('does not expose disabled model-invocable commands through SkillTool', async () => {
      const modelInvocableCommand = {
        name: 'custom',
        description: 'Custom file command',
        kind: CommandKind.FILE,
        modelInvocable: true,
        supportedModes: ['non_interactive'] as ExecutionMode[],
        action: vi.fn().mockResolvedValue({
          type: 'submit_prompt',
          content: 'Expanded prompt',
        }),
      };
      mockGetCommands.mockReturnValue([modelInvocableCommand]);
      vi.mocked(mockConfig.getDisabledSlashCommands).mockReturnValue([
        'custom',
      ]);
      mockCommandServiceCreate.mockImplementation(
        async (_loaders, _signal, disabledNames?: ReadonlySet<string>) => {
          const commands =
            disabledNames?.has('custom') === true
              ? []
              : [modelInvocableCommand];
          return {
            getCommands: () => commands,
            getCommandsForMode: (mode: ExecutionMode) =>
              filterCommandsForMode(commands, mode),
            getModelInvocableCommands: () =>
              commands.filter((command) => command.modelInvocable === true),
          };
        },
      );

      const result = await handleSlashCommand(
        '/custom',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('unsupported');
      if (result.type === 'unsupported') {
        expect(result.reason).toContain('disabled');
      }
      const provider = vi.mocked(mockConfig.setModelInvocableCommandsProvider)
        .mock.calls[0]?.[0];
      expect(provider?.()).toEqual([]);
      const executor = vi.mocked(mockConfig.setModelInvocableCommandsExecutor)
        .mock.calls[0]?.[0];
      await expect(executor?.('custom')).resolves.toBeNull();
    });
  });

  // 【補足】「スキルの重ね掛け（stacked skills）」のテスト。`/feat-dev /e2e-testing 本文` のように
  // 先頭に複数のスキルを並べると、各スキルの本文を連結して 1 つの submit_prompt にまとめる。
  // 上限は MAX_STACKED_SKILLS（5）で、超えた分はスキルとして読み込まずプロンプト本文として残す。
  describe('stacked skill invocations', () => {
    // 【補足】呼ばれると `SKILL_BODY:<名前>:<本文>` を返すスキルの偽物。連結結果から識別しやすくするため。
    const createSkillCommand = (name: string, body: string) => ({
      name,
      description: `Skill ${name}`,
      kind: CommandKind.SKILL,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: [{ text: `SKILL_BODY:${name}:${body}` }],
      }),
    });

    it('combines two stacked skills into a single submit_prompt', async () => {
      const skillA = createSkillCommand('feat-dev', 'feature workflow');
      const skillB = createSkillCommand('e2e-testing', 'e2e workflow');
      mockGetCommands.mockReturnValue([skillA, skillB]);

      const result = await handleSlashCommand(
        '/feat-dev /e2e-testing implement X',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      if (result.type === 'submit_prompt') {
        const content = result.content as Array<{ text: string }>;
        const texts = content.map((c) => c.text);
        expect(texts).toContain('SKILL_BODY:feat-dev:feature workflow');
        expect(texts).toContain('SKILL_BODY:e2e-testing:e2e workflow');
        expect(texts).toContain('implement X');
        expect(result.stackedSkillOverflow).toBeUndefined();
      }
    });

    // 【補足】6 つ並べると最初の 5 つだけ読み込まれ、あふれた旨の警告（stackedSkillOverflow）が付く。
    it('loads exactly MAX_STACKED_SKILLS and reports the overflow for six skills', async () => {
      mockGetCommands.mockReturnValue([
        createSkillCommand('feat-dev', 'feature workflow'),
        createSkillCommand('e2e-testing', 'e2e workflow'),
        createSkillCommand('bugfix', 'bugfix workflow'),
        createSkillCommand('review', 'review workflow'),
        createSkillCommand('simplify', 'simplify workflow'),
        createSkillCommand('structured-debugging', 'debug workflow'),
      ]);

      const result = await handleSlashCommand(
        '/feat-dev /e2e-testing /bugfix /review /simplify /structured-debugging do it',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      if (result.type === 'submit_prompt') {
        const texts = (result.content as Array<{ text: string }>).map(
          (c) => c.text,
        );
        expect(
          texts.filter((text) => text.startsWith('SKILL_BODY:')),
        ).toHaveLength(MAX_STACKED_SKILLS);
        // The 6th token is not loaded as a skill; it stays prompt text.
        // 6 番目のトークンはスキルとして読み込まれず、プロンプト本文として残る。
        expect(texts).not.toContain(
          'SKILL_BODY:structured-debugging:debug workflow',
        );
        expect(texts).toContain('/structured-debugging do it');
        expect(result.stackedSkillOverflow).toBe(
          'Only the first 5 skills were loaded. Additional /skill tokens were treated as prompt text.',
        );
      }
    });

    // 【補足】ちょうど 5 つなら警告は出ない（境界値テスト）。
    it('keeps exactly five stacked skills warning-free', async () => {
      mockGetCommands.mockReturnValue([
        createSkillCommand('feat-dev', 'feature workflow'),
        createSkillCommand('e2e-testing', 'e2e workflow'),
        createSkillCommand('bugfix', 'bugfix workflow'),
        createSkillCommand('review', 'review workflow'),
        createSkillCommand('simplify', 'simplify workflow'),
      ]);

      const result = await handleSlashCommand(
        '/feat-dev /e2e-testing /bugfix /review /simplify do it',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      if (result.type === 'submit_prompt') {
        const texts = (result.content as Array<{ text: string }>).map(
          (c) => c.text,
        );
        expect(
          texts.filter((text) => text.startsWith('SKILL_BODY:')),
        ).toHaveLength(MAX_STACKED_SKILLS);
        expect(texts).toContain('do it');
        expect(result.stackedSkillOverflow).toBeUndefined();
      }
    });

    it('preserves context-file refresh intent from stacked skills', async () => {
      const skillA = {
        ...createSkillCommand('remember-skill', 'remember workflow'),
        action: vi.fn().mockResolvedValue({
          type: 'submit_prompt',
          content: [{ text: 'SKILL_BODY:remember-skill' }],
          refreshContextFilesOnWrite: true,
        }),
      };
      const skillB = createSkillCommand('e2e-testing', 'e2e workflow');
      mockGetCommands.mockReturnValue([skillA, skillB]);

      const result = await handleSlashCommand(
        '/remember-skill /e2e-testing implement X',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      if (result.type === 'submit_prompt') {
        expect(result.refreshContextFilesOnWrite).toBe(true);
      }
    });

    // 【補足】連結処理で同じスキルの action を二重に呼ばないことを確認する。
    it('calls each skill action once', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      const skillB = createSkillCommand('review', 'b');
      mockGetCommands.mockReturnValue([skillA, skillB]);

      await handleSlashCommand(
        '/feat-dev /review do stuff',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(skillA.action).toHaveBeenCalledTimes(1);
      expect(skillB.action).toHaveBeenCalledTimes(1);
    });

    // 【補足】重ね掛けでも、成功した自動生成スキル（.qwen/skills/auto-skill-*）は 1 つずつ利用記録される。
    it('records successful stacked project auto-skills as used', async () => {
      const skillA = {
        ...createSkillCommand('feat-dev', 'a'),
        skillDetail: {
          name: 'feat-dev',
          level: 'project',
          filePath: '/test/project/.qwen/skills/auto-skill-feat-dev/SKILL.md',
        },
      };
      const skillB = {
        ...createSkillCommand('review', 'b'),
        skillDetail: {
          name: 'review',
          level: 'project',
          filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
        },
      };
      mockGetCommands.mockReturnValue([skillA, skillB]);

      const result = await handleSlashCommand(
        '/feat-dev /review do stuff',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      expect(recordAutoSkillUsageMock).toHaveBeenCalledTimes(2);
      expect(recordAutoSkillUsageMock).toHaveBeenCalledWith('/test/project', {
        name: 'feat-dev',
        level: 'project',
        filePath: '/test/project/.qwen/skills/auto-skill-feat-dev/SKILL.md',
      });
      expect(recordAutoSkillUsageMock).toHaveBeenCalledWith('/test/project', {
        name: 'review',
        level: 'project',
        filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
      });
    });

    // 【補足】フックでブロックされた場合は、重ね掛けしたスキルのどれも利用記録しない。
    it('does not record blocked stacked auto-skills as used', async () => {
      mockFireUserPromptExpansionEvent.mockResolvedValue({
        getBlockingError: () => ({
          blocked: true,
          reason: 'Blocked by policy',
        }),
        shouldStopExecution: () => false,
      });
      const skillA = {
        ...createSkillCommand('feat-dev', 'a'),
        skillDetail: {
          name: 'feat-dev',
          level: 'project',
          filePath: '/test/project/.qwen/skills/auto-skill-feat-dev/SKILL.md',
        },
      };
      const skillB = {
        ...createSkillCommand('review', 'b'),
        skillDetail: {
          name: 'review',
          level: 'project',
          filePath: '/test/project/.qwen/skills/auto-skill-review/SKILL.md',
        },
      };
      mockGetCommands.mockReturnValue([skillA, skillB]);

      const result = await handleSlashCommand(
        '/feat-dev /review do stuff',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('message');
      expect(recordAutoSkillUsageMock).not.toHaveBeenCalled();
    });

    // 【補足】スキル名だけで本文が無い入力（`/a /b`）でも正しく連結できることを確認する。
    it('handles stacked skills with no remaining text', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      const skillB = createSkillCommand('bugfix', 'b');
      mockGetCommands.mockReturnValue([skillA, skillB]);

      const result = await handleSlashCommand(
        '/feat-dev /bugfix',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      if (result.type === 'submit_prompt') {
        const content = result.content as Array<{ text: string }>;
        const texts = content.map((c) => c.text);
        expect(texts).toContain('SKILL_BODY:feat-dev:a');
        expect(texts).toContain('SKILL_BODY:bugfix:b');
        expect(texts).toHaveLength(2);
      }
    });

    // 【補足】スキルが 1 つだけなら重ね掛け処理ではなく通常のコマンド実行経路を通る。
    it('falls through to normal dispatch for a single skill', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      mockGetCommands.mockReturnValue([skillA]);

      const result = await handleSlashCommand(
        '/feat-dev build something',
        abortController,
        mockConfig,
        mockSettings,
      );

      // Single skill goes through normal dispatch, not stacked path
      // スキルが 1 つなら重ね掛けの経路ではなく通常のディスパッチを通る
      expect(result.type).toBe('submit_prompt');
      expect(skillA.action).toHaveBeenCalledTimes(1);
    });

    // 【補足】action の無いスキルは飛ばし、残りのスキルだけを連結する。
    it('skips skills whose action is undefined', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      const noActionSkill = {
        name: 'no-action',
        description: 'No action',
        kind: CommandKind.SKILL,
        supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
        action: undefined,
      };
      const skillB = createSkillCommand('review', 'b');
      mockGetCommands.mockReturnValue([skillA, noActionSkill, skillB]);

      const result = await handleSlashCommand(
        '/feat-dev /no-action /review do it',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      if (result.type === 'submit_prompt') {
        const content = result.content as Array<{ text: string }>;
        const texts = content.map((c) => c.text);
        expect(texts).toContain('SKILL_BODY:feat-dev:a');
        expect(texts).toContain('SKILL_BODY:review:b');
      }
    });

    // 【補足】プロンプトを返さなかったスキル（エラーメッセージ等）の内容は連結結果に混ぜない。
    it('excludes non-submit_prompt results from combined content', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      const errorSkill = {
        name: 'error-skill',
        description: 'Skill returning error',
        kind: CommandKind.SKILL,
        supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
        action: vi.fn().mockResolvedValue({
          type: 'message',
          messageType: 'error',
          content: 'Something failed',
        }),
      };
      const skillB = createSkillCommand('review', 'b');
      mockGetCommands.mockReturnValue([skillA, errorSkill, skillB]);

      const result = await handleSlashCommand(
        '/feat-dev /error-skill /review do it',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      if (result.type === 'submit_prompt') {
        const content = result.content as Array<{ text: string }>;
        const texts = content.map((c) => c.text);
        expect(texts).toContain('SKILL_BODY:feat-dev:a');
        expect(texts).toContain('SKILL_BODY:review:b');
        // Error message is not in combined content
        // エラーメッセージは連結結果に含まれない
        expect(texts).not.toContain('Something failed');
      }
    });

    // 【補足】プロンプト以外を返したスキルはテレメトリ上「失敗」として扱われる。
    it('records telemetry success=false for non-submit_prompt results', async () => {
      const skillA = createSkillCommand('feat-dev', 'a');
      const errorSkill = {
        name: 'error-skill',
        description: 'Skill returning error',
        kind: CommandKind.SKILL,
        supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
        action: vi.fn().mockResolvedValue({
          type: 'message',
          messageType: 'error',
          content: 'fail',
        }),
      };
      mockGetCommands.mockReturnValue([skillA, errorSkill]);

      const result = await handleSlashCommand(
        '/feat-dev /error-skill do it',
        abortController,
        mockConfig,
        mockSettings,
      );

      // Verify the error skill's action was actually called
      // (telemetry recording logic is tested in slashCommandProcessor.test.ts)
      // エラーを返したスキルの action が実際に呼ばれたことを検証する
      // （テレメトリ記録ロジック自体は slashCommandProcessor.test.ts でテストしている）
      expect(errorSkill.action).toHaveBeenCalledTimes(1);
      expect(result.type).toBe('submit_prompt');
    });

    // 【補足】重ね掛けでは、最初にプロンプトを返したスキルの modelOverride が結果に引き継がれる。
    it('propagates modelOverride from first submit_prompt skill', async () => {
      const skillA = {
        name: 'feat-dev',
        description: 'Skill with model override',
        kind: CommandKind.SKILL,
        supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
        action: vi.fn().mockResolvedValue({
          type: 'submit_prompt',
          content: [{ text: 'SKILL_BODY:feat-dev' }],
          modelOverride: 'gemini-2.5-pro',
        }),
      };
      const skillB = createSkillCommand('review', 'b');
      mockGetCommands.mockReturnValue([skillA, skillB]);

      const result = await handleSlashCommand(
        '/feat-dev /review do it',
        abortController,
        mockConfig,
        mockSettings,
      );

      expect(result.type).toBe('submit_prompt');
      if (result.type === 'submit_prompt') {
        expect(result.modelOverride).toBe('gemini-2.5-pro');
      }
    });
  });

  // 【補足】「展開前の事前承認（admission）」のテスト。handleSlashCommand の第 8 引数 admitPrompt は、
  // ユーザー入力をコマンドとして展開する前に UserPromptSubmit フック等で許可を得るコールバック。
  // 対象はスキル（同梱・ユーザー・プロジェクト・拡張）と FILE コマンドだけで、
  // 組み込み・MCP プロンプト・保存済みワークフロー・Mod コマンドは従来の経路のまま（admit を呼ばない）。
  // 実装（nonInteractiveCliCommands.ts の admitFrom / isAdmitted）は「どのローダーが作った action か」で判定するため、
  // ここでは各ローダークラスの loadCommands をスパイで差し替え、ローダー単位でコマンドを供給している。
  describe('admission before a command expands', () => {
    const loaderClasses = [
      McpPromptLoader,
      BuiltinCommandLoader,
      BundledSkillLoader,
      SkillCommandLoader,
      SavedWorkflowLoader,
      FileCommandLoader,
    ];
    const loaded = new Map<(typeof loaderClasses)[number], SlashCommand[]>();
    const spies: Array<{ mockRestore: () => void }> = [];
    // 【補足】order には 'admit' と 'action:<名前>' を呼ばれた順に積み、「承認が action より先か」を検証する。
    let order: string[];
    let admit: Mock<() => Promise<boolean>>;

    // 【補足】呼ばれると order に記録し、`<名前> expanded` というプロンプトを返す偽コマンドを作る。
    // `extra` で kind 以外の属性（source、modelInvocable 等）を上書きできる。
    const promptCommand = (
      name: string,
      kind: CommandKind,
      extra: Partial<SlashCommand> = {},
    ) => ({
      name,
      description: name,
      kind,
      ...extra,
      action: vi.fn(async () => {
        order.push(`action:${name}`);
        return {
          type: 'submit_prompt' as const,
          content: [{ text: `${name} expanded` }],
        };
      }),
    });
    // 【補足】handleSlashCommand を呼ぶ短縮ヘルパー。第 5・6 引数は使わないので undefined、
    // 第 7 引数に Mod コマンドのローダー、第 8 引数に admit（unadmitted: true なら渡さない）を渡す。
    const run = (
      query: string,
      options: { modCommands?: ICommandLoader; unadmitted?: boolean } = {},
    ) =>
      handleSlashCommand(
        query,
        abortController,
        mockConfig,
        mockSettings,
        undefined,
        undefined,
        options.modCommands,
        options.unadmitted ? undefined : admit,
      );

    // 【補足】vi.spyOn(クラス.prototype, 'loadCommands') で、全インスタンスの loadCommands を差し替える
    // （Java でいえばクラスのメソッドをテスト中だけ置き換えるイメージ）。afterEach で mockRestore して元に戻す。
    beforeEach(() => {
      order = [];
      admit = vi.fn(async () => {
        order.push('admit');
        return true;
      });
      loaded.clear();
      for (const Loader of loaderClasses) {
        spies.push(
          vi
            .spyOn(Loader.prototype as ICommandLoader, 'loadCommands')
            .mockImplementation(async () => loaded.get(Loader) ?? []),
        );
      }
      // Like CommandService: every loader runs, each command is copied, and a
      // later loader's command takes the name.
      // CommandService と同様に: すべてのローダーを実行し、各コマンドをコピーし、
      // 同名なら後のローダーのコマンドがその名前を取る（上書きする）。
      // 【補足】コピーしても action 関数は同じ参照のままなので、実装側の WeakSet による判定が効く。
      mockCommandServiceCreate.mockImplementation(
        async (loaders: ICommandLoader[], signal: AbortSignal) => {
          const byName = new Map<string, SlashCommand>();
          for (const loader of loaders) {
            for (const command of await loader.loadCommands(signal)) {
              byName.set(command.name, { ...command });
            }
          }
          const commands = [...byName.values()];
          return {
            getCommands: () => commands,
            getCommandsForMode: (mode: ExecutionMode) =>
              filterCommandsForMode(commands, mode),
            getModelInvocableCommands: () =>
              commands.filter((command) => command.modelInvocable),
          };
        },
      );
    });

    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    // 【補足】FILE コマンドは action より先に admit が呼ばれる。
    it('admits a file command before its action runs', async () => {
      loaded.set(FileCommandLoader, [
        promptCommand('deploy', CommandKind.FILE),
      ]);

      const result = await run('/deploy prod');

      expect(order).toEqual(['admit', 'action:deploy']);
      expect(result).toMatchObject({
        type: 'submit_prompt',
        content: [{ text: 'deploy expanded' }],
      });
    });

    // 【補足】admit が false を返したら展開せず、生の入力をそのまま submit_prompt として返す
    // （呼び出し側の通常の送信処理で拒否させるため）。
    it('returns the input unexpanded when admission refuses it', async () => {
      const deploy = promptCommand('deploy', CommandKind.FILE);
      loaded.set(FileCommandLoader, [deploy]);
      admit.mockResolvedValue(false);

      const result = await run('/deploy prod');

      expect(deploy.action).not.toHaveBeenCalled();
      expect(mockFireUserPromptExpansionEvent).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'submit_prompt',
        content: [{ text: '/deploy prod' }],
        resolvedCommand: { name: 'deploy', kind: CommandKind.FILE },
      });
    });

    // 【補足】admit が例外を投げたら、action は一切実行せず例外をそのまま伝える。
    it('runs no action when admission fails', async () => {
      const deploy = promptCommand('deploy', CommandKind.FILE);
      loaded.set(FileCommandLoader, [deploy]);
      admit.mockRejectedValue(new Error('hook failed'));

      await expect(run('/deploy prod')).rejects.toThrow('hook failed');
      expect(deploy.action).not.toHaveBeenCalled();
    });

    // 【補足】ユーザー/プロジェクト/拡張のスキルと、同梱（bundled）スキルのどちらも承認対象。
    it.each([
      ['user, project or extension', SkillCommandLoader],
      ['bundled', BundledSkillLoader],
    ])('admits a %s skill before its action runs', async (_, Loader) => {
      loaded.set(Loader, [promptCommand('review', CommandKind.SKILL)]);

      await run('/review 123');

      expect(order).toEqual(['admit', 'action:review']);
    });

    // 【補足】重ね掛けでも承認は 1 回だけ、かつ最初の action より前。
    it('admits stacked skills once, before the first action', async () => {
      loaded.set(SkillCommandLoader, [
        promptCommand('alpha', CommandKind.SKILL),
      ]);
      loaded.set(BundledSkillLoader, [
        promptCommand('beta', CommandKind.SKILL),
      ]);

      await run('/alpha /beta do it');

      expect(order).toEqual(['admit', 'action:alpha', 'action:beta']);
    });

    // 【補足】承認されなければ重ね掛けのどのスキルも実行しない。
    it('runs no stacked skill when admission refuses the input', async () => {
      const alpha = promptCommand('alpha', CommandKind.SKILL);
      const beta = promptCommand('beta', CommandKind.SKILL);
      loaded.set(SkillCommandLoader, [alpha, beta]);
      admit.mockResolvedValue(false);

      const result = await run('/alpha /beta do it');

      expect(alpha.action).not.toHaveBeenCalled();
      expect(beta.action).not.toHaveBeenCalled();
      expect(result).toEqual({
        type: 'submit_prompt',
        content: [{ text: '/alpha /beta do it' }],
      });
    });

    // 【補足】保存済みワークフロー・MCP プロンプト・組み込みコマンドは承認対象外（従来の経路）であることを確認する。
    // `as const` でタプルの各要素の型をリテラル型に固定し、テスト関数の引数型を正しく推論させている。
    it.each([
      [
        'a saved workflow',
        SavedWorkflowLoader,
        CommandKind.FILE,
        'workflow-command',
      ],
      ['an MCP prompt', McpPromptLoader, CommandKind.MCP_PROMPT, 'mcp-prompt'],
      [
        'a built-in command',
        BuiltinCommandLoader,
        CommandKind.BUILT_IN,
        'builtin-command',
      ],
    ] as const)(
      'leaves %s on its existing path',
      async (_, Loader, kind, source: CommandSource) => {
        const deploy = promptCommand('deploy', kind, {
          source,
          supportedModes: ['non_interactive'],
        });
        loaded.set(Loader, [deploy]);

        await run('/deploy prod');

        expect(admit).not.toHaveBeenCalled();
        expect(deploy.action).toHaveBeenCalledOnce();
      },
    );

    // 【補足】Mod（拡張が提供するコマンド）は、同名の FILE コマンドを上書きした場合でも承認対象外。
    // kind/source が FILE と同じでも、ローダー単位で判定しているので区別できることの確認。
    it('leaves a Mod command on its existing path, also when it replaces a file command', async () => {
      loaded.set(FileCommandLoader, [
        promptCommand('deploy', CommandKind.FILE),
      ]);
      const mod = promptCommand('deploy', CommandKind.FILE, {
        source: 'plugin-command',
        extensionName: 'deploy-mod',
      });

      await run('/deploy prod', {
        modCommands: { loadCommands: async () => [mod] },
      });

      expect(admit).not.toHaveBeenCalled();
      expect(order).toEqual(['action:deploy']);
      expect(mod.action).toHaveBeenCalledOnce();
    });

    // 【補足】逆に、ワークフローを同名の FILE コマンドが上書きした場合は、実行されるのは FILE コマンドなので承認対象。
    it('admits a file command that replaces a workflow of the same name', async () => {
      const workflow = promptCommand('deploy', CommandKind.FILE, {
        source: 'workflow-command',
      });
      loaded.set(SavedWorkflowLoader, [workflow]);
      loaded.set(FileCommandLoader, [
        promptCommand('deploy', CommandKind.FILE),
      ]);

      await run('/deploy prod');

      expect(order).toEqual(['admit', 'action:deploy']);
      expect(workflow.action).not.toHaveBeenCalled();
    });

    // 【補足】未知のコマンドや無効化されたコマンドでは admit を呼ばない（実行しないものに承認は不要）。
    it('does not admit an unknown or disabled command', async () => {
      loaded.set(FileCommandLoader, [
        promptCommand('deploy', CommandKind.FILE),
      ]);
      vi.mocked(mockConfig.getDisabledSlashCommands).mockReturnValue([
        'deploy',
      ]);

      expect(await run('/missing')).toEqual({ type: 'no_command' });
      expect(await run('/deploy prod')).toMatchObject({ type: 'unsupported' });
      expect(admit).not.toHaveBeenCalled();
    });

    // 【補足】admit コールバックが渡されなければ、承認なしで従来どおり実行する（後方互換）。
    it('runs the action unadmitted without a callback', async () => {
      const deploy = promptCommand('deploy', CommandKind.FILE);
      loaded.set(FileCommandLoader, [deploy]);

      await run('/deploy prod', { unadmitted: true });

      expect(deploy.action).toHaveBeenCalledOnce();
    });

    // 【補足】モデルがツール経由で同じコマンドを呼んだ場合は admit しない。
    // admission は「ユーザー入力」に対する確認であり、モデル起点の実行は別の権限経路で扱われるため【推測】。
    it('does not admit the same command when the model invokes it', async () => {
      const deploy = promptCommand('deploy', CommandKind.FILE, {
        modelInvocable: true,
      });
      loaded.set(FileCommandLoader, [deploy]);
      await run('/deploy prod');
      const executor = vi.mocked(mockConfig.setModelInvocableCommandsExecutor)
        .mock.calls[0]![0];

      await expect(executor('deploy', 'prod')).resolves.toBe('deploy expanded');

      expect(order).toEqual(['admit', 'action:deploy', 'action:deploy']);
    });
  });
});

// 【補足】getAvailableCommands() のテスト。ACP クライアント（IDE）へ通知する利用可能コマンド一覧を作り、
// あわせてモデルが呼べるコマンドの provider / executor を Config に登録する関数。
describe('getAvailableCommands', () => {
  let mockConfig: Config;
  let notifyConfigChanged: ReturnType<typeof vi.fn>;
  let fireUserPromptExpansionEvent: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetCommandsForMode.mockImplementation((mode: ExecutionMode) =>
      filterCommandsForMode(mockGetCommands(), mode),
    );
    mockGetModelInvocableCommands.mockImplementation(() =>
      mockGetCommands().filter(
        (command: { modelInvocable?: boolean; hidden?: boolean }) =>
          !command.hidden && command.modelInvocable === true,
      ),
    );
    mockCommandServiceCreate.mockResolvedValue({
      getCommands: mockGetCommands,
      getCommandsForMode: mockGetCommandsForMode,
      getModelInvocableCommands: mockGetModelInvocableCommands,
    });
    notifyConfigChanged = vi.fn().mockResolvedValue(undefined);
    fireUserPromptExpansionEvent = vi.fn().mockResolvedValue(undefined);

    mockConfig = {
      getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
      isInteractive: vi.fn().mockReturnValue(false),
      getSessionId: vi.fn().mockReturnValue('test-session'),
      getFolderTrustFeature: vi.fn().mockReturnValue(false),
      getFolderTrust: vi.fn().mockReturnValue(false),
      getProjectRoot: vi.fn().mockReturnValue('/test/project'),
      getDisabledSlashCommands: vi.fn().mockReturnValue([]),
      getDisableAllHooks: vi.fn().mockReturnValue(false),
      hasHooksForEvent: vi.fn().mockReturnValue(false),
      getHookSystem: vi.fn().mockReturnValue({
        fireUserPromptExpansionEvent,
      }),
      setModelInvocableCommandsProvider: vi.fn(),
      setModelInvocableCommandsExecutor: vi.fn(),
      getSkillManager: vi.fn().mockReturnValue({ notifyConfigChanged }),
      storage: {},
    } as unknown as Config;
  });

  // 【補足】既定のポリシーでは /export が一覧に含まれる。
  it('includes /export in the default non-interactive command list', async () => {
    const exportCommand = {
      name: 'export',
      description: 'Export current session',
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: vi.fn(),
    };
    mockGetCommands.mockReturnValue([exportCommand]);

    const commands = await getAvailableCommands(
      mockConfig,
      new AbortController().signal,
    );

    expect(commands.map((command) => command.name)).toContain('export');
  });

  // 【補足】ポリシーでブロックされた組み込み（/export）は、一覧からもモデル向け一覧からも除かれる。
  // 同じ接頭辞の FILE コマンド（export-custom）は残ることも確認する。
  it('removes policy-blocked built-ins from command and model-invocable lists', async () => {
    const exportCommand = {
      name: 'export',
      description: 'Export current session',
      kind: CommandKind.BUILT_IN,
      modelInvocable: true,
      supportedModes: ['acp'] as const,
      action: vi.fn(),
    };
    const customCommand = {
      name: 'export-custom',
      description: 'Custom export helper',
      kind: CommandKind.FILE,
      modelInvocable: true,
      supportedModes: ['acp'] as const,
      action: vi.fn(),
    };
    mockGetCommands.mockReturnValue([exportCommand, customCommand]);

    const commands = await getAvailableCommands(
      mockConfig,
      new AbortController().signal,
      'acp',
      {
        system: { path: '', settings: {} },
        systemDefaults: { path: '', settings: {} },
        user: { path: '', settings: {} },
        workspace: { path: '', settings: {} },
      } as LoadedSettings,
      restrictedPolicy,
    );

    expect(commands.map((command) => command.name)).toEqual(['export-custom']);
    const provider = vi.mocked(mockConfig.setModelInvocableCommandsProvider)
      .mock.calls[0]?.[0];
    expect(provider?.()).toEqual([
      { name: 'export-custom', description: 'Custom export helper' },
    ]);
  });

  // 【補足】settings が渡されないときは provider / executor の片方だけ登録するような中途半端な状態にせず、
  // どちらも登録しない（スキルマネージャーへの変更通知もしない）。
  it('does not partially register model-invocable commands without settings', async () => {
    mockGetCommands.mockReturnValue([
      {
        name: 'expand-prompt',
        description: 'Expand prompt',
        kind: CommandKind.FILE,
        modelInvocable: true,
        supportedModes: ['acp'] as const,
      },
    ]);

    await getAvailableCommands(mockConfig, new AbortController().signal, 'acp');

    expect(mockConfig.setModelInvocableCommandsProvider).not.toHaveBeenCalled();
    expect(mockConfig.setModelInvocableCommandsExecutor).not.toHaveBeenCalled();
    expect(notifyConfigChanged).not.toHaveBeenCalled();
  });

  // 【補足】ACP 用の一覧取得時に、モデル向けの説明（modelDescription 優先）で provider を登録し、
  // executor が ACP モードでコマンドを実行してフックも通すことを確認する。
  // 一覧取得用の signal が既に中断済みでも、後でモデルが実行するときのフックには
  // 中断されていない別の signal が渡ること（aborted: false）も検証している。
  it('registers model-invocable commands for ACP command snapshots', async () => {
    const promptCommand = {
      name: 'expand-prompt',
      description: 'Fallback description',
      modelDescription: 'Model-facing description',
      kind: CommandKind.FILE,
      modelInvocable: true,
      supportedModes: ['acp'] as const,
      action: vi.fn().mockResolvedValue({
        type: 'submit_prompt',
        content: 'expanded prompt',
      }),
    };
    mockGetCommands.mockReturnValue([promptCommand]);
    vi.mocked(mockConfig.hasHooksForEvent).mockReturnValue(true);
    const expiredSnapshotSignal = new AbortController();
    expiredSnapshotSignal.abort();

    await getAvailableCommands(
      mockConfig,
      expiredSnapshotSignal.signal,
      'acp',
      {
        system: { path: '', settings: {} },
        systemDefaults: { path: '', settings: {} },
        user: { path: '', settings: {} },
        workspace: { path: '', settings: {} },
      } as LoadedSettings,
    );

    const provider = vi.mocked(mockConfig.setModelInvocableCommandsProvider)
      .mock.calls[0]?.[0];
    expect(provider?.()).toEqual([
      {
        name: 'expand-prompt',
        description: 'Model-facing description',
      },
    ]);

    const executor = vi.mocked(mockConfig.setModelInvocableCommandsExecutor)
      .mock.calls[0]?.[0];
    await expect(executor?.('expand-prompt', 'with args')).resolves.toBe(
      'expanded prompt',
    );
    expect(fireUserPromptExpansionEvent).toHaveBeenCalledTimes(1);
    expect(fireUserPromptExpansionEvent.mock.calls[0]?.[3].aborted).toBe(false);
    expect(promptCommand.action).toHaveBeenCalledWith(
      expect.objectContaining({
        executionMode: 'acp',
        invocation: {
          raw: '/expand-prompt with args',
          name: 'expand-prompt',
          args: 'with args',
        },
      }),
      'with args',
    );
    expect(notifyConfigChanged).toHaveBeenCalledTimes(1);
  });
});
