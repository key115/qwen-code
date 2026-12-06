/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: interactiveProjectRuntime.ts の rebuildInteractiveProject() の単体テスト。
// 対話モードで別プロジェクトのセッションを /resume したときに、プロセスを再起動せず
// Config と設定だけを作り直す処理が、次の契約を守るかを確認する:
//   - 旧プロジェクトの環境変数由来の CLI 既定値を捨て、移動先の環境変数から読み直す（明示 CLI 引数は優先）
//   - 旧 Config を dispose してから新しい設定・Config を読み込む（順序）
//   - プロセス単位の資源（settingsService、managedResourcesProvider、端末背景色など）を引き継ぐ
//   - 初期化失敗時は作りかけの Config を破棄し、注入した環境変数を元に戻す
// loadCliConfig / loadSettings / validateTheme はモックし、引数と呼び出し順だけを検証する。
// 【補足】loadSettings は vi.mock のファクトリ内で使うため vi.hoisted() で作る（import より先に評価される）。
const loadSettings = vi.hoisted(() => vi.fn());
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BRAND_ENV_PREFIX,
  type Config,
  type SessionResumeData,
} from '@qwen-code/core';
import { rebuildInteractiveProject } from './interactiveProjectRuntime.js';
import { loadCliConfig, type CliArgs } from './config/config.js';
import {
  clearSettingsCache,
  restoreLoadedEnvironment,
} from './config/settings.js';
import { validateTheme } from './core/theme.js';
import { createMockSettings } from './test-utils/settings.js';

// 【補足】settings.js は importOriginal で本物を読み込み、テストで観測したい関数だけ差し替える
// （部分モック）。loadSettingsWithService も loadSettings モックへ委譲し、読み込み先 cwd を記録できるようにする。
vi.mock('./config/config.js', () => ({ loadCliConfig: vi.fn() }));
vi.mock('./config/settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config/settings.js')>()),
  loadSettings,
  loadSettingsWithService: (cwd: string) => loadSettings(cwd),
  clearSettingsCache: vi.fn(),
  restoreLoadedEnvironment: vi.fn(),
}));

vi.mock('./core/theme.js', () => ({ validateTheme: vi.fn(() => null) }));

describe('rebuildInteractiveProject', () => {
  // 【補足】以下は旧 Config が返す「プロセス単位で共有される資源」のダミー。新しい Config に
  // 同一インスタンスが渡されたか（toBe で参照比較）を確認するために、固定オブジェクトとして用意する。
  // next は loadCliConfig() が返す「新しい Config」の代役。reloadPlugins の中で
  // enableBuiltinPluginsForTui が先に呼ばれたことを確認し、呼び出し順の契約も検証している。
  const settings = createMockSettings();
  const managedResourcesProvider = {
    readSkills: vi.fn(async () => []),
    readMcpServers: vi.fn(async () => []),
    setSkillEnabled: vi.fn(),
    setMcpServerEnabled: vi.fn(),
  };
  const customProviderManager = { list: vi.fn() };
  const permissionManager = {};
  const experimentService = { evaluate: vi.fn(), recordEffective: vi.fn() };
  const modelProviderManager = {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  };
  const settingsService = {
    resolve: ({ projectPath }: { projectPath: string }) =>
      loadSettings(projectPath),
  };
  const next = {
    storage: { initialize: vi.fn() },
    setTerminalBackground: vi.fn(),
    getModelProviderManager: () => modelProviderManager,
    initializeForInteractiveStartup: vi.fn(),
    enableBuiltinPluginsForTui: vi.fn(),
    reloadPlugins: vi.fn(async () => {
      expect(next.enableBuiltinPluginsForTui).toHaveBeenCalledWith();
    }),
    enableEnterpriseCodeSecurityPolicyForTui: vi.fn(),
    dispose: vi.fn(),
  };
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(loadSettings).mockReturnValue(settings);
    vi.mocked(loadCliConfig).mockResolvedValue(next as unknown as Config);
  });
  afterEach(() => vi.unstubAllEnvs());

  // 【補足】環境変数由来の既定値の扱いをパターン別に検証するテーブル駆動テスト（it.each）。
  //   source: 旧プロジェクトで値がどこから来たか（environment=環境変数 / cli=明示引数 / empty=なし）
  //   target: 移動先プロジェクトの loadSettings が設定する環境変数（configured / empty / alias）
  //   permission/model/prompt: 新しい Config に渡るべき期待値
  // 例: source=cli なら、移動先の環境変数があっても旧プロジェクトの明示 CLI 値（source-model 等）が残る。
  // alias では PERMISSION_MODE=acceptEdits が accept_edits に正規化されることも確認する。
  it.each([
    {
      name: 'replaces old environment defaults',
      source: 'environment',
      target: 'configured',
      permission: 'default',
      model: 'target-model',
      prompt: 'TARGET_PROJECT',
    },
    {
      name: 'drops defaults absent from the target environment',
      source: 'environment',
      target: 'empty',
      permission: undefined,
      model: undefined,
      prompt: undefined,
    },
    {
      name: 'loads newly introduced environment defaults and normalizes aliases',
      source: 'empty',
      target: 'alias',
      permission: 'accept_edits',
      model: 'target-model',
      prompt: 'TARGET_PROJECT',
    },
    {
      name: 'preserves explicit CLI overrides',
      source: 'cli',
      target: 'configured',
      permission: 'bypass_permissions',
      model: 'source-model',
      prompt: 'SOURCE_PROJECT',
    },
  ])(
    '$name when rebuilding a project',
    async ({ source, target, permission, model, prompt }) => {
      // 【補足】本物の loadSettings は移動先プロジェクトの .env 等を process.env に注入する。
      // それを vi.stubEnv で再現し（afterEach の unstubAllEnvs で元に戻る）、設定読み込み後に
      // 環境変数から既定値が展開されることを確認する。
      const prefix = BRAND_ENV_PREFIX;
      vi.mocked(loadSettings).mockImplementation(() => {
        vi.stubEnv(
          `${prefix}MODEL`,
          target === 'empty' ? undefined : 'target-model',
        );
        vi.stubEnv(
          `${prefix}PERMISSION_MODE`,
          target === 'empty'
            ? undefined
            : target === 'alias'
              ? 'acceptEdits'
              : 'default',
        );
        vi.stubEnv(
          `${prefix}APPEND_SYSTEM_PROMPT`,
          target === 'empty' ? undefined : 'TARGET_PROJECT',
        );
        return settings;
      });
      const keys = ['model', 'permissionMode', 'appendSystemPrompt'];
      const argv = {
        environmentOptionNames: source === 'environment' ? keys : [],
        explicitCliOptionNames: source === 'cli' ? keys : [],
        ...(source !== 'empty'
          ? {
              model: 'source-model',
              permissionMode: 'bypass_permissions',
              appendSystemPrompt: 'SOURCE_PROJECT',
            }
          : {}),
      } as CliArgs;

      await rebuildInteractiveProject(
        {
          dispose: vi.fn(),
          getMcpInitializationWaitStrategy: () => 'budget',
          getResourceService: () => ({}),
          getManagedResourcesProvider: () => managedResourcesProvider,
          getSettingsService: () => settingsService,
          getPluginManagerFactory: () => undefined,
          getCustomProviderManager: () => customProviderManager,
          getProcessPermissionManager: () => permissionManager,
          getModelProviderFactory: () => () => [],
          getAutoClassifierIntegration: () => undefined,
          getExperimentService: () => experimentService,
          getModelProviderManager: () => ({}),
          getBuiltinPluginContributions: () => undefined,
          getBuiltinPluginsInitialization: () => undefined,
          getScreenReader: () => false,
          getUseAlternateBuffer: () => true,
          getTerminalBackground: () => undefined,
        } as unknown as Config,
        { sessionId: 'selected', originalCwd: process.cwd(), messages: [] },
        argv,
      );

      expect(vi.mocked(loadCliConfig).mock.lastCall?.[3]?.settingsService).toBe(
        settingsService,
      );
      expect(
        vi.mocked(loadCliConfig).mock.lastCall?.[3]?.managedResourcesProvider,
      ).toBe(managedResourcesProvider);

      // Config 接收的是目标项目环境与显式 CLI 的合并结果，不是旧项目参数快照。
      // Config が受け取るのは「移動先プロジェクトの環境変数」と「明示的な CLI 引数」を合成した結果であり、
      // 旧プロジェクトの引数のスナップショットではない。
      // 【補足】loadCliConfig の引数は (settings, sessionId, argv, options)。[2] が argv、[3] が options。
      // 最後の expect は、呼び出し元の argv オブジェクトそのものは書き換えられない（コピーして使う）ことを確認している。
      const received = vi.mocked(loadCliConfig).mock.lastCall?.[2];
      expect({
        permissionMode: received?.permissionMode,
        model: received?.model,
        appendSystemPrompt: received?.appendSystemPrompt,
      }).toEqual({
        permissionMode: permission,
        model,
        appendSystemPrompt: prompt,
      });
      expect(argv.environmentOptionNames).toEqual(
        source === 'environment' ? keys : [],
      );
    },
  );
  // 【補足】再構築の順序と引数の後始末を検証する中心的なテスト。
  //   1. 旧 Config の dispose() 中は、まだ環境の復元も loadCliConfig も呼ばれていない（dispose が先）
  //   2. その後、環境復元・設定キャッシュ消去・originalCwd での loadSettings が行われる
  //   3. worktree / resume / forkSession / name は undefined に上書きされ、再開時の起動専用オプションが残らない
  //   4. WORKING_DIR / SESSION_NAME / SESSION_ID の環境変数は「除外対象」なので展開されない
  //   5. 完全な初期化（initializeForInteractiveStartup、モデルプロバイダ起動など）はここでは行わず、
  //      マウント後の TUI に任せる
  it('loads settings and all resources at originalCwd after old resources have closed', async () => {
    vi.mocked(validateTheme).mockImplementationOnce(() => {
      // 重建项目必须在初始化前恢复 TUI 的内置插件启用契约。
      // プロジェクトを再構築するときは、初期化（テーマ検証）より前に TUI 用の組み込みプラグイン有効化の契約を復元しておく必要がある。
      expect(next.enableBuiltinPluginsForTui).toHaveBeenCalled();
      expect(next.reloadPlugins).toHaveBeenCalledOnce();
      return null;
    });
    const previous = {
      getMcpInitializationWaitStrategy: () => 'budget',
      getResourceService: () => ({}),
      getManagedResourcesProvider: () => managedResourcesProvider,
      getPluginManagerFactory: () => undefined,
      getSettingsService: () => settingsService,
      getCustomProviderManager: () => customProviderManager,
      getProcessPermissionManager: () => permissionManager,
      getModelProviderFactory: () => () => [],
      getAutoClassifierIntegration: () => undefined,
      getExperimentService: () => experimentService,
      getModelProviderManager: () => ({}),
      getBuiltinPluginContributions: () => undefined,
      getBuiltinPluginsInitialization: () => undefined,
      getScreenReader: () => false,
      getUseAlternateBuffer: () => true,
      getTerminalBackground: () => undefined,
      dispose: vi.fn(async () => {
        expect(restoreLoadedEnvironment).not.toHaveBeenCalled();
        expect(loadCliConfig).not.toHaveBeenCalled();
      }),
    };
    const data = {
      sessionId: 'selected',
      originalCwd: process.cwd(),
      sessionPath: '/old-worktree-bucket/selected.jsonl',
      messages: [],
    } satisfies SessionResumeData;
    const argv = {
      worktree: 'old',
      resume: 'old',
      forkSession: true,
    } as CliArgs;
    const prefix = BRAND_ENV_PREFIX;
    vi.stubEnv(`${prefix}WORKING_DIR`, '/unrelated-environment-project');
    vi.stubEnv(`${prefix}SESSION_NAME`, 'Unrelated environment name');
    vi.stubEnv(`${prefix}SESSION_ID`, 'unrelated-environment-session');
    const result = await rebuildInteractiveProject(
      previous as unknown as Config,
      data,
      argv,
    );
    expect(previous.dispose).toHaveBeenCalled();
    expect(restoreLoadedEnvironment).toHaveBeenCalled();
    expect(clearSettingsCache).toHaveBeenCalled();
    expect(loadSettings).toHaveBeenCalledWith(data.originalCwd);
    expect(loadCliConfig).toHaveBeenCalledWith(
      settings,
      'selected',
      expect.objectContaining({
        worktree: undefined,
        resume: undefined,
        forkSession: undefined,
        screenReader: false,
        alternateBuffer: true,
        cwd: data.originalCwd,
        name: undefined,
      }),
      expect.objectContaining({
        cwd: data.originalCwd,
        customProviderManager,
        permissionManager,
        settingsService,
        managedResourcesProvider,
      }),
    );
    expect(vi.mocked(loadCliConfig).mock.lastCall?.[0]).toBe(settings);
    expect(vi.mocked(loadCliConfig).mock.lastCall?.[3]).not.toHaveProperty(
      'loadedSettings',
    );
    expect(next.initializeForInteractiveStartup).not.toHaveBeenCalled();
    expect(modelProviderManager.start).not.toHaveBeenCalled();
    expect(modelProviderManager.stop).not.toHaveBeenCalled();
    expect(experimentService.evaluate).not.toHaveBeenCalled();
    const received = vi.mocked(loadCliConfig).mock.lastCall?.[2];
    expect(received?.environmentOptionNames).not.toContain('cwd');
    expect(received?.environmentOptionNames).not.toContain('name');
    expect(received?.environmentOptionNames).not.toContain('sessionId');
    expect(result.config).toBe(next);
  });
  // 【補足】端末の背景色はプロセス単位の状態。旧 Config の dispose 前に読み取り、新しい Config の
  // storage.initialize() より前に setTerminalBackground() で引き継がれることを確認する。
  // これが失われると auto テーマ（背景色に応じた配色切り替え）が動かなくなる。undefined もそのまま渡る。
  it.each([
    { name: 'dark', background: '#14161e' },
    { name: 'light', background: '#ffffff' },
    { name: 'undefined', background: undefined },
  ])(
    'preserves $name terminal background when rebuilding a project',
    async ({ background }) => {
      const previous = {
        getMcpInitializationWaitStrategy: () => 'budget',
        getResourceService: () => ({}),
        getManagedResourcesProvider: () => managedResourcesProvider,
        getSettingsService: () => ({
          resolve: ({ projectPath }: { projectPath: string }) =>
            loadSettings(projectPath),
        }),
        getPluginManagerFactory: () => undefined,
        getCustomProviderManager: () => customProviderManager,
        getProcessPermissionManager: () => permissionManager,
        getModelProviderFactory: () => () => [],
        getBuiltinPluginContributions: () => undefined,
        getBuiltinPluginsInitialization: () => undefined,
        getScreenReader: () => false,
        getUseAlternateBuffer: () => true,
        getTerminalBackground: vi.fn(() => {
          expect(previous.dispose).not.toHaveBeenCalled();
          return background;
        }),
        dispose: vi.fn(),
      };
      next.storage.initialize.mockImplementationOnce(() => {
        expect(next.setTerminalBackground).toHaveBeenCalledExactlyOnceWith(
          background,
        );
      });

      const result = await rebuildInteractiveProject(
        previous as unknown as Config,
        { sessionId: 'selected', originalCwd: process.cwd(), messages: [] },
        {} as CliArgs,
      );

      expect(previous.getTerminalBackground).toHaveBeenCalledOnce();
      expect(next.setTerminalBackground).toHaveBeenCalledExactlyOnceWith(
        background,
      );
      expect(result.config).toBe(next);
    },
  );
  // 【補足】失敗時の後始末: validateTheme で例外を起こし、作りかけの新 Config（next）が dispose され、
  // 例外が呼び出し元へ再送出されることを確認する。後始末が無いと MCP 接続などの資源がリークする。
  it('disposes a partially initialized replacement and restores its injected environment on failure', async () => {
    vi.mocked(validateTheme).mockImplementationOnce(() => {
      throw new Error('initialization failed');
    });
    await expect(
      rebuildInteractiveProject(
        {
          dispose: vi.fn(),
          getMcpInitializationWaitStrategy: () => 'budget',
          getResourceService: () => ({}),
          getManagedResourcesProvider: () => managedResourcesProvider,
          getSettingsService: () => settingsService,
          getPluginManagerFactory: () => undefined,
          getCustomProviderManager: () => customProviderManager,
          getProcessPermissionManager: () => permissionManager,
          getModelProviderFactory: () => () => [],
          getAutoClassifierIntegration: () => undefined,
          getExperimentService: () => experimentService,
          getModelProviderManager: () => ({}),
          getBuiltinPluginContributions: () => undefined,
          getBuiltinPluginsInitialization: () => undefined,
          getScreenReader: () => false,
          getUseAlternateBuffer: () => true,
          getTerminalBackground: () => undefined,
        } as unknown as Config,
        { sessionId: 'selected', originalCwd: process.cwd(), messages: [] },
        {} as CliArgs,
      ),
    ).rejects.toThrow('initialization failed');
    expect(next.dispose).toHaveBeenCalled();
    // 初始化失败后不得保留目标项目注入值。
    // 初期化に失敗した後は、移動先プロジェクトが注入した環境変数の値を残してはならない。
    expect(restoreLoadedEnvironment).toHaveBeenLastCalledWith();
  });
});
