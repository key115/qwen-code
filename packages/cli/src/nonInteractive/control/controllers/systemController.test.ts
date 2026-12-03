/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { InputFormat } from '@qwen-code/qwen-code-core';
import { createMinimalSettings } from '../../../config/settings.js';
import { getAvailableCommands } from '../../../nonInteractiveCliCommands.js';
import { CommandKind } from '../../../ui/commands/types.js';
import type { StreamJsonOutputAdapter } from '../../io/StreamJsonOutputAdapter.js';
import type { IControlContext } from '../ControlContext.js';
import type { IPendingRequestRegistry } from './baseController.js';
import { SystemController } from './systemController.js';

// 【補足】このファイルの役割: ./systemController.ts（SDK から stdio 経由で届くシステム系の制御リクエスト
// initialize / set_workflow_mode / set_effort / supported_commands / get_available_models など）のユニットテスト。
// SDK（ホストアプリ）と CLI の間の制御プロトコルの応答形式と、競合状態・不正値への耐性を確認する。
// Config は必要なメソッドだけを vi.fn() で持つモックで、実際のモデル接続や設定ファイルは使わない。
// ファイル先頭の `@vitest-environment jsdom` はこのテストをブラウザ風の DOM 環境で実行する指定。

// 【補足】デバッグロガーをモック化し、警告ログの文言を検証できるようにする。
// vi.mock のファクトリから参照するので vi.hoisted で先に生成する。
const { mockDebugLogger } = vi.hoisted(() => ({
  mockDebugLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// 【補足】core パッケージは本物を使いつつ、createDebugLogger だけ差し替える（部分モック）。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  createDebugLogger: () => mockDebugLogger,
}));

// 【補足】スラッシュコマンド一覧の取得をモック化し、supported_commands テストで戻り値を制御する。
vi.mock('../../../nonInteractiveCliCommands.js', () => ({
  getAvailableCommands: vi.fn(),
}));

// 【補足】コントローラーに渡す制御コンテキスト（IControlContext）のテスト用ファクトリ。
// 既定値として最小限の Config モックや出力アダプターを用意し、overrides で一部だけ差し替えられる。
// Partial<T> は T の全プロパティを省略可能にした型（必要な項目だけ渡せる）。
function createContext(
  overrides: Partial<IControlContext> = {},
): IControlContext {
  const abortController = new AbortController();

  return {
    config: {
      getDebugMode: vi.fn().mockReturnValue(false),
      getInputFormat: vi.fn().mockReturnValue(InputFormat.STREAM_JSON),
      setSdkMode: vi.fn(),
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      addMcpServers: vi.fn(),
      setSessionSubagents: vi.fn(),
      setApprovalMode: vi.fn(),
      setModel: vi.fn(),
      setReasoningEffort: vi.fn(),
      getReasoningEffort: vi.fn().mockReturnValue(undefined),
      getReasoningEffortOverride: vi.fn().mockReturnValue(undefined),
      getAvailableModels: vi.fn().mockReturnValue([]),
    } as unknown as IControlContext['config'],
    streamJson: {
      send: vi.fn(),
    } as unknown as StreamJsonOutputAdapter,
    sessionId: 'test-session-id',
    abortSignal: abortController.signal,
    debugMode: false,
    settings: createMinimalSettings(),
    permissionMode: 'default',
    sdkCanUseToolTimeoutMs: undefined,
    sdkMcpServers: new Set<string>(),
    mcpClients: new Map(),
    inputClosed: false,
    ...overrides,
  };
}

// 【補足】保留中リクエスト登録簿のダミー。一部のテストでは registerIncomingRequest の実装を差し替え、
// リクエストごとの AbortController を捕まえて外から中断させる。
function createRegistry(): IPendingRequestRegistry {
  return {
    registerIncomingRequest: vi.fn(),
    deregisterIncomingRequest: vi.fn(),
    registerOutgoingRequest: vi.fn(),
    deregisterOutgoingRequest: vi.fn(),
  };
}

describe('SystemController', () => {
  // 【補足】initialize で workflowMode: false が明示された場合、すぐに確定（setWorkflowMode）させず
  // stageInitialWorkflowMode で「初期値として予約」するだけであること、応答には「設定可能」という能力
  // （can_set_workflow_mode）だけを返し、適用済みのような requested フィールドを含めないことを確認する。
  // 【推測】Workflow モードはセッション初期化の完了後に確定するため、初期化中は予約にとどめている。
  it('stages explicit false during initialize without claiming durable application', async () => {
    const context = createContext();
    context.config.stageInitialWorkflowMode = vi.fn();
    context.config.isWorkflowModeSupported = vi.fn(() => true);
    context.config.setWorkflowMode = vi.fn();
    const controller = new SystemController(
      context,
      createRegistry(),
      'SystemController',
    );
    const response = await controller.handleRequest(
      { subtype: 'initialize', workflowMode: false },
      'init-mode',
    );
    expect(
      context.config.stageInitialWorkflowMode,
    ).toHaveBeenCalledExactlyOnceWith(false);
    expect(context.config.setWorkflowMode).not.toHaveBeenCalled();
    expect(response).toMatchObject({
      capabilities: { can_set_workflow_mode: true },
    });
    expect(response).not.toHaveProperty('requested');
  });

  // 【補足】get_workflow_mode / set_workflow_mode はどちらも waitForInitialization（セッション初期化完了）を
  // 待ってから Config を読み書きすることを確認する。await Promise.resolve() で 1 マイクロタスク進めても
  // まだ呼ばれていないこと、ready() で初期化完了を通知した後に初めて呼ばれることで順序を検証している。
  it('waits for authoritative initialization for both read and write', async () => {
    const context = createContext();
    let ready!: () => void;
    context.waitForInitialization = () =>
      new Promise<void>((resolve) => {
        ready = resolve;
      });
    context.config.isWorkflowModeSupported = vi.fn(() => true);
    const state = { requested: true, available: true, effective: true };
    context.config.getWorkflowMode = vi.fn(() => state);
    context.config.setWorkflowMode = vi.fn(async () => state);
    const controller = new SystemController(
      context,
      createRegistry(),
      'SystemController',
    );
    const get = controller.handleRequest(
      { subtype: 'get_workflow_mode' },
      'get-mode',
    );
    await Promise.resolve();
    expect(context.config.getWorkflowMode).not.toHaveBeenCalled();
    ready();
    await expect(get).resolves.toEqual(state);
    const set = controller.handleRequest(
      { subtype: 'set_workflow_mode', enabled: false },
      'set-mode',
    );
    await Promise.resolve();
    expect(context.config.setWorkflowMode).not.toHaveBeenCalled();
    ready();
    await set;
    expect(context.config.setWorkflowMode).toHaveBeenCalledExactlyOnceWith(
      false,
    );
    expect(context.config.setReasoningEffort).not.toHaveBeenCalled();
  });

  // 【補足】初期化自体が失敗した場合、そのエラーをそのまま返し、モードを変更しないことを確認する。
  it('propagates a rejected initialization without mutating mode', async () => {
    const context = createContext({
      waitForInitialization: async () => {
        throw new Error('recording failed');
      },
    });
    context.config.setWorkflowMode = vi.fn();
    const controller = new SystemController(
      context,
      createRegistry(),
      'SystemController',
    );
    await expect(
      controller.handleRequest(
        { subtype: 'set_workflow_mode', enabled: true },
        'failed-mode',
      ),
    ).rejects.toThrow('recording failed');
    expect(context.config.setWorkflowMode).not.toHaveBeenCalled();
  });

  // 【補足】set_workflow_mode の応答は setWorkflowMode が返した「確定時点のスナップショット」であり、
  // その後に getWorkflowMode で読み直した（別の変更が入ったかもしれない）値ではないことを確認する。
  it('returns the committed Workflow mode snapshot without reading a later mutation', async () => {
    const context = createContext();
    const committed = { requested: true, available: true, effective: true };
    context.config.isWorkflowModeSupported = vi.fn(() => true);
    context.config.setWorkflowMode = vi.fn(async () => committed);
    context.config.getWorkflowMode = vi.fn(() => ({
      requested: false,
      available: true,
      effective: false,
    }));
    const controller = new SystemController(
      context,
      createRegistry(),
      'SystemController',
    );
    await expect(
      controller.handleRequest(
        { subtype: 'set_workflow_mode', enabled: true },
        'committed-mode',
      ),
    ).resolves.toEqual(committed);
    expect(context.config.getWorkflowMode).not.toHaveBeenCalled();
  });

  // 【補足】setWorkflowMode の確定（commit Promise の解決）後、応答を返す前にセッションが切り替わった／
  // リクエストが中断された場合、'Session changed or request aborted' で失敗させることを確認する。
  // 古いセッション向けの応答を新しいセッションに返してしまう競合を防ぐため。
  // `as const` を付けると配列要素がリテラル型になり、change の型が 'session switch' | 'request cancellation' になる。
  it.each(['session switch', 'request cancellation'] as const)(
    'rejects %s after the Workflow mode setter commits but before its response resumes',
    async (change) => {
      const context = createContext();
      const committed = { requested: true, available: true, effective: true };
      let sessionId = 'original-session';
      let completeCommit!: (state: typeof committed) => void;
      const commit = new Promise<typeof committed>((resolve) => {
        completeCommit = resolve;
      });
      context.config.getSessionId = vi.fn(() => sessionId);
      context.config.isWorkflowModeSupported = vi.fn(() => true);
      context.config.setWorkflowMode = vi.fn(() => commit);
      context.config.getWorkflowMode = vi.fn(() => ({
        requested: false,
        available: true,
        effective: false,
      }));
      const registry = createRegistry();
      let requestAbort!: AbortController;
      vi.mocked(registry.registerIncomingRequest).mockImplementation(
        (_id, _name, abortController) => {
          requestAbort = abortController;
        },
      );
      const controller = new SystemController(
        context,
        registry,
        'SystemController',
      );
      const response = controller.handleRequest(
        { subtype: 'set_workflow_mode', enabled: true },
        'retired-mode',
      );
      await vi.waitFor(() =>
        expect(context.config.setWorkflowMode).toHaveBeenCalledExactlyOnceWith(
          true,
        ),
      );
      completeCommit(committed);
      if (change === 'session switch') sessionId = 'replacement-session';
      else requestAbort.abort();
      await expect(response).rejects.toThrow(
        'Session changed or request aborted',
      );
      expect(context.config.getWorkflowMode).not.toHaveBeenCalled();
    },
  );

  // 【補足】supported_commands はコマンド名の一覧だけを返すこと、getAvailableCommands にはセッションの
  // settings が渡されること（Skill などファイルベースのコマンド登録に設定が必要なため）を確認する。
  it('loads supported commands with the session settings for Skill registration', async () => {
    const context = createContext();
    const controller = new SystemController(
      context,
      createRegistry(),
      'SystemController',
    );
    vi.mocked(getAvailableCommands).mockResolvedValueOnce([
      {
        name: 'demo:analysis',
        description: 'Analyze a local dataset',
        kind: CommandKind.FILE,
      },
    ]);

    const result = await controller.handleRequest(
      { subtype: 'supported_commands' },
      'supported-commands',
    );

    expect(result).toEqual({
      subtype: 'supported_commands',
      commands: ['demo:analysis'],
    });
    expect(getAvailableCommands).toHaveBeenCalledWith(
      context.config,
      expect.any(AbortSignal),
      'non_interactive',
      context.settings,
    );
  });

  // 【補足】initialize の timeout.canUseTool（SDK 側のツール使用許可判定を待つ時間）の検証。
  // 1〜600,000ms（10 分）の有限の正の数だけを受け付け、上限超過・負数・0・Infinity・NaN・巨大値は
  // 無視して未設定（undefined＝既定値を使う）にする。SDK から不正値が来ても永久待ちや即時タイムアウトを防ぐ。
  describe('initialize timeout validation', () => {
    it('accepts valid timeout within bounds', async () => {
      const context = createContext();
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      await controller.handleRequest(
        {
          subtype: 'initialize',
          timeout: { canUseTool: 120_000 },
        },
        'test-1',
      );

      expect(context.sdkCanUseToolTimeoutMs).toBe(120_000);
    });

    it('accepts timeout at maximum boundary (600_000ms)', async () => {
      const context = createContext();
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      await controller.handleRequest(
        {
          subtype: 'initialize',
          timeout: { canUseTool: 600_000 },
        },
        'test-2',
      );

      expect(context.sdkCanUseToolTimeoutMs).toBe(600_000);
    });

    it('ignores timeout exceeding maximum boundary', async () => {
      const context = createContext();
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      await controller.handleRequest(
        {
          subtype: 'initialize',
          timeout: { canUseTool: 600_001 },
        },
        'test-3',
      );

      expect(context.sdkCanUseToolTimeoutMs).toBeUndefined();
    });

    it('ignores Number.MAX_VALUE timeout', async () => {
      const context = createContext();
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      await controller.handleRequest(
        {
          subtype: 'initialize',
          timeout: { canUseTool: Number.MAX_VALUE },
        },
        'test-4',
      );

      expect(context.sdkCanUseToolTimeoutMs).toBeUndefined();
    });

    it('ignores negative timeout', async () => {
      const context = createContext();
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      await controller.handleRequest(
        {
          subtype: 'initialize',
          timeout: { canUseTool: -1000 },
        },
        'test-5',
      );

      expect(context.sdkCanUseToolTimeoutMs).toBeUndefined();
    });

    it('ignores zero timeout', async () => {
      const context = createContext();
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      await controller.handleRequest(
        {
          subtype: 'initialize',
          timeout: { canUseTool: 0 },
        },
        'test-6',
      );

      expect(context.sdkCanUseToolTimeoutMs).toBeUndefined();
    });

    it('ignores Infinity timeout', async () => {
      const context = createContext();
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      await controller.handleRequest(
        {
          subtype: 'initialize',
          timeout: { canUseTool: Infinity },
        },
        'test-7',
      );

      expect(context.sdkCanUseToolTimeoutMs).toBeUndefined();
    });

    it('ignores NaN timeout', async () => {
      const context = createContext();
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      await controller.handleRequest(
        {
          subtype: 'initialize',
          timeout: { canUseTool: NaN },
        },
        'test-8',
      );

      expect(context.sdkCanUseToolTimeoutMs).toBeUndefined();
    });
  });

  // 【補足】initialize で渡された MCP サーバー設定のうち、バージョン交渉（versionNegotiation）や
  // MCP App リソースの上限（サイズ・タイムアウト）といった項目が欠落せず Config.addMcpServers に渡ることを確認する。
  describe('initialize MCP configuration', () => {
    it('preserves MCP negotiation and App resource limits', async () => {
      const context = createContext();
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      await controller.handleRequest(
        {
          subtype: 'initialize',
          mcpServers: {
            automatic: {
              command: 'node',
              versionNegotiation: 'auto',
              appResourceMaxBytes: 4_194_304,
              appResourceTimeoutMs: 30_000,
            },
          },
        },
        'mcp-1',
      );

      expect(context.config.addMcpServers).toHaveBeenCalledWith({
        automatic: expect.objectContaining({
          command: 'node',
          versionNegotiation: 'auto',
          appResourceMaxBytes: 4_194_304,
          appResourceTimeoutMs: 30_000,
        }),
      });
    });
  });

  // 【補足】continue_last_turn（中断された直前のターンを再開する要求）は、セッション側が登録したコールバック
  // （onContinueLastTurn）に委譲し、その結果を応答にマージする。コールバック未登録なら明示的にエラーにする。
  describe('continue_last_turn', () => {
    it('delegates to the session callback and merges its payload', async () => {
      const onContinueLastTurn = vi.fn().mockResolvedValue({
        accepted: true,
        interruption: 'interrupted_turn',
      });
      const controller = new SystemController(
        createContext({ onContinueLastTurn }),
        createRegistry(),
        'SystemController',
      );

      const result = await controller.handleRequest(
        { subtype: 'continue_last_turn' },
        'continue-1',
      );

      expect(onContinueLastTurn).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        subtype: 'continue_last_turn',
        accepted: true,
        interruption: 'interrupted_turn',
      });
    });

    it('fails loudly when no session callback is registered', async () => {
      const controller = new SystemController(
        createContext(),
        createRegistry(),
        'SystemController',
      );

      await expect(
        controller.handleRequest(
          { subtype: 'continue_last_turn' },
          'continue-2',
        ),
      ).rejects.toThrow(/was not registered on ControlContext/);
    });
  });

  // 【補足】set_effort（推論の深さ reasoning effort の変更）の検証。設定後に getReasoningEffort で読み戻し、
  // 一致すれば applied: true。一致しない（thinking 無効など）場合や、より優先度の高い設定
  // （samplingParams.enable_thinking など）が上書きしている場合は applied: false と override 情報を返す。
  // `as ReturnType<typeof vi.fn>` は Config 型のメソッドをモック関数として扱うためのキャスト。
  describe('set_effort', () => {
    it('sets effort and returns applied=true when read-back matches', async () => {
      const context = createContext();
      (
        context.config.getReasoningEffort as ReturnType<typeof vi.fn>
      ).mockReturnValue('high');
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      const result = await controller.handleRequest(
        { subtype: 'set_effort', effort: 'high' },
        'effort-1',
      );

      expect(context.config.setReasoningEffort).toHaveBeenCalledWith('high');
      expect(result).toEqual({
        subtype: 'set_effort',
        effort: 'high',
        applied: true,
        override: null,
      });
    });

    it('returns applied=false when thinking is disabled (read-back mismatch)', async () => {
      const context = createContext();
      (
        context.config.getReasoningEffort as ReturnType<typeof vi.fn>
      ).mockReturnValue('medium');
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      const result = await controller.handleRequest(
        { subtype: 'set_effort', effort: 'high' },
        'effort-2',
      );

      expect(result).toEqual({
        subtype: 'set_effort',
        effort: 'high',
        applied: false,
        override: null,
      });
    });

    it('returns the higher-priority wire override', async () => {
      const context = createContext();
      (
        context.config.getReasoningEffort as ReturnType<typeof vi.fn>
      ).mockReturnValue('high');
      (
        context.config.getReasoningEffortOverride as ReturnType<typeof vi.fn>
      ).mockReturnValue({
        source: 'samplingParams',
        field: 'enable_thinking',
      });
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      const result = await controller.handleRequest(
        { subtype: 'set_effort', effort: 'high' },
        'effort-override',
      );

      expect(result).toEqual({
        subtype: 'set_effort',
        effort: 'high',
        applied: false,
        override: {
          source: 'samplingParams',
          field: 'enable_thinking',
        },
      });
    });

    it('rejects invalid effort value', async () => {
      const controller = new SystemController(
        createContext(),
        createRegistry(),
        'SystemController',
      );

      await expect(
        controller.handleRequest(
          { subtype: 'set_effort', effort: 'banana' },
          'effort-3',
        ),
      ).rejects.toThrow('Invalid effort value');
    });

    it('rejects empty effort string', async () => {
      const controller = new SystemController(
        createContext(),
        createRegistry(),
        'SystemController',
      );

      await expect(
        controller.handleRequest(
          { subtype: 'set_effort', effort: '  ' },
          'effort-4',
        ),
      ).rejects.toThrow('Invalid effort specified');
    });
  });

  // 【補足】利用可能なモデル一覧を返す際、baseUrl（社内プロキシ URL）や envKey（API キーの環境変数名）などの
  // 内部情報を SDK に漏らさないこと、画像生成専用モデル（imageOnly）は一覧から除外されることを確認する。
  describe('get_available_models', () => {
    it('returns models without exposing baseUrl or envKey', async () => {
      const context = createContext();
      (
        context.config.getAvailableModels as ReturnType<typeof vi.fn>
      ).mockReturnValue([
        {
          id: 'qwen-max',
          label: 'Qwen Max',
          capabilities: { vision: true },
          contextWindowSize: 128000,
          baseUrl: 'https://internal-proxy.corp/v1',
          envKey: 'SECRET_API_KEY',
        },
        {
          id: 'qwen-image-2.0',
          label: 'Qwen Image 2.0',
          imageOnly: true,
        },
      ]);
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      const result = await controller.handleRequest(
        { subtype: 'get_available_models' },
        'models-1',
      );

      expect(result).toEqual({
        subtype: 'get_available_models',
        models: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            capabilities: { vision: true },
            contextWindowSize: 128000,
          },
        ],
      });
    });

    it('returns empty models list when none available', async () => {
      const controller = new SystemController(
        createContext(),
        createRegistry(),
        'SystemController',
      );

      const result = await controller.handleRequest(
        { subtype: 'get_available_models' },
        'models-2',
      );

      expect(result).toEqual({
        subtype: 'get_available_models',
        models: [],
      });
    });
  });

  // 【補足】使用量ダッシュボード情報の応答に subtype・生成時刻・サマリーが含まれることを確認する（range は任意）。
  describe('get_usage_info', () => {
    it('returns dashboard with subtype when range is provided', async () => {
      const controller = new SystemController(
        createContext(),
        createRegistry(),
        'SystemController',
      );

      const result = await controller.handleRequest(
        { subtype: 'get_usage_info', range: 'week' },
        'usage-1',
      );

      expect(result).toHaveProperty('subtype', 'get_usage_info');
      expect(result).toHaveProperty('generatedAt');
      expect(result).toHaveProperty('summary');
    });

    it('returns dashboard without range filter', async () => {
      const controller = new SystemController(
        createContext(),
        createRegistry(),
        'SystemController',
      );

      const result = await controller.handleRequest(
        { subtype: 'get_usage_info' },
        'usage-2',
      );

      expect(result).toHaveProperty('subtype', 'get_usage_info');
      expect(result).toHaveProperty('generatedAt');
    });
  });

  // 【補足】initialize 時に effort を指定した場合の検証。結果は応答の effort_status に入り、適用されなかった場合は
  // reason（理由。複数あれば '; ' で連結）付きで返し、デバッグログに警告を出す。不正値なら initialize 自体を失敗させる。
  describe('initialize with effort', () => {
    it('sets effort during initialize when provided', async () => {
      const context = createContext();
      (
        context.config.getReasoningEffort as ReturnType<typeof vi.fn>
      ).mockReturnValue('high');
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      const result = await controller.handleRequest(
        { subtype: 'initialize', effort: 'high' },
        'init-effort-1',
      );

      expect(context.config.setReasoningEffort).toHaveBeenCalledWith('high');
      expect(result).toHaveProperty('subtype', 'initialize');
      expect(result).toHaveProperty('session_id', 'test-session-id');
      expect(result).toHaveProperty('effort_status', {
        effort: 'high',
        applied: true,
        override: null,
      });
    });

    it('warns when effort not applied during initialize (thinking disabled)', async () => {
      mockDebugLogger.warn.mockClear();
      const context = createContext();
      (
        context.config.getReasoningEffort as ReturnType<typeof vi.fn>
      ).mockReturnValue('medium');
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      const result = await controller.handleRequest(
        { subtype: 'initialize', effort: 'high' },
        'init-effort-2',
      );

      expect(context.config.setReasoningEffort).toHaveBeenCalledWith('high');
      expect(context.config.getReasoningEffort).toHaveBeenCalled();
      expect(result).toHaveProperty('subtype', 'initialize');
      expect(result).toHaveProperty('effort_status', {
        effort: 'high',
        applied: false,
        override: null,
        reason: 'thinking may be disabled',
      });
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        "[SystemController] Effort 'high' was not applied (thinking may be disabled)",
      );
    });

    it('reports the higher-priority override during initialize', async () => {
      mockDebugLogger.warn.mockClear();
      const context = createContext();
      (
        context.config.getReasoningEffort as ReturnType<typeof vi.fn>
      ).mockReturnValue('high');
      (
        context.config.getReasoningEffortOverride as ReturnType<typeof vi.fn>
      ).mockReturnValue({
        source: 'samplingParams',
        field: 'enable_thinking',
      });
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      const result = await controller.handleRequest(
        { subtype: 'initialize', effort: 'high' },
        'init-effort-override',
      );

      expect(result).toHaveProperty('effort_status', {
        effort: 'high',
        applied: false,
        override: {
          source: 'samplingParams',
          field: 'enable_thinking',
        },
        reason: 'samplingParams.enable_thinking takes precedence',
      });
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        "[SystemController] Effort 'high' was not applied (samplingParams.enable_thinking takes precedence)",
      );
    });

    it('joins every held cause in the effort_status reason during initialize', async () => {
      mockDebugLogger.warn.mockClear();
      const context = createContext();
      (
        context.config.getReasoningEffort as ReturnType<typeof vi.fn>
      ).mockReturnValue('medium');
      (
        context.config.getReasoningEffortOverride as ReturnType<typeof vi.fn>
      ).mockReturnValue({
        source: 'extra_body',
        field: 'thinking_budget',
      });
      const controller = new SystemController(
        context,
        createRegistry(),
        'SystemController',
      );

      const result = await controller.handleRequest(
        { subtype: 'initialize', effort: 'high' },
        'init-effort-both-causes',
      );

      expect(result).toHaveProperty('effort_status', {
        effort: 'high',
        applied: false,
        override: {
          source: 'extra_body',
          field: 'thinking_budget',
        },
        reason:
          'thinking may be disabled; extra_body.thinking_budget takes precedence',
      });
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        "[SystemController] Effort 'high' was not applied (thinking may be disabled; extra_body.thinking_budget takes precedence)",
      );
    });

    it('rejects invalid effort during initialize', async () => {
      const controller = new SystemController(
        createContext(),
        createRegistry(),
        'SystemController',
      );

      await expect(
        controller.handleRequest(
          { subtype: 'initialize', effort: 'banana' },
          'init-effort-3',
        ),
      ).rejects.toThrow('Invalid effort value');
    });
  });
});
