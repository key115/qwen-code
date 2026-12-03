/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エントリポイント qwen.tsx の main() から始まる起動処理のうち、
// 「プロセス単位の準備」と「終了時の後始末（cleanup）」の扱いを検証する。
// main() が呼ぶ依存（設定読み込み・Config 生成・Ink 描画・ACP サーバー・stdin 読み取り・セッション操作など）は
// ほぼ全てモックにして、副作用なしに起動の流れだけを追えるようにしている。
// 起動の後半は startup/rootCommandHandler.ts の handleRootCommand() が担う（下の runCliStartup() 参照）。
// loadSettings は vi.mock より先に参照されるため vi.hoisted() で先に作っている。
const loadSettings = vi.hoisted(() => vi.fn());
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { main } from './qwen.js';
import { handleRootCommand } from './startup/rootCommandHandler.js';
import { FrameworkFixture as AppFramework } from './test-utils/frameworkFixture.js';
import type { CliOptions } from './startup/runCli.js';
import type { CliArgs } from './config/config.js';
import {} from './config/settings.js';
import { createMockConfig } from './test-utils/mockConfig.js';
import {
  SessionEndReason,
  type Config,
  type HookSystem,
} from '@qwen-code/core';

// 【補足】ACP（Agent Client Protocol: エディタなど外部クライアントとの通信プロトコル）サーバーの起動関数をスパイにする。
const acpMocks = vi.hoisted(() => ({ runAcpServer: vi.fn() }));

vi.mock('./acp/acpServer.js', () => ({
  runAcpServer: acpMocks.runAcpServer,
}));

// 【補足】core の本物を読み込んだ上で（importOriginal）、端末出力・標準入出力の差し替え・マウスイベント・
// 代替画面（alternate screen）・プロキシ取得など端末やプロセスに副作用を与える関数だけをダミーにする。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    writeToStdout: vi.fn(),
    patchStdio: vi.fn(() => () => {}),
    setShellIfWindows: vi.fn().mockResolvedValue(undefined),
    ensureLocalFilesGitignored: vi.fn(),
    getProxyFromEnvironment: vi.fn(() => undefined),
    createWorkingStdio: vi.fn(() => ({
      stdout: {
        write: vi.fn(),
        columns: 80,
        rows: 24,
        on: vi.fn(),
        removeListener: vi.fn(),
      },
      stderr: { write: vi.fn() },
    })),
    enableMouseEvents: vi.fn(),
    disableMouseEvents: vi.fn(),
    enterAlternateScreen: vi.fn(),
    disableLineWrapping: vi.fn(),
  };
});

// 【補足】Ink（端末向け React レンダラー）の render() をダミーにし、実際に TUI を描画しないようにする。
vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>();
  return {
    ...actual,
    render: vi.fn(() => ({
      unmount: vi.fn(),
      rerender: vi.fn(),
      cleanup: vi.fn(),
      waitUntilExit: vi.fn(),
    })),
  };
});

// 【補足】設定ファイルを読まず、空に近い設定オブジェクトを返すようにする。
vi.mock('./config/settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./config/settings.js')>();
  return {
    ...actual,
    loadSettings: loadSettings.mockReturnValue({
      merged: { advanced: {}, security: { auth: {} }, ui: {} },
      user: { settings: {} },
      project: { settings: {} },
      local: { settings: {} },
      flag: { settings: {} },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      errors: [],
    }),
  };
});

// 【補足】Config（実行時設定）の生成をモックにする。各テストで loadCliConfig の戻り値を buildMockConfig() に差し替える。
vi.mock('./config/config.js', () => ({
  initializeUserResources: vi.fn(async () => {}),
  loadCliConfig: vi.fn().mockResolvedValue({
    getQuestion: vi.fn(() => ''),
    isInteractive: () => false,
    storage: { initialize: vi.fn().mockResolvedValue(undefined) },
  } as unknown as Config),
  isDebugMode: vi.fn(() => false),
  resolveConfigTargetDir: vi.fn(() => process.cwd()),
  getWorkingDirFromEnv: vi.fn(() => undefined),
}));

// main() ends by parsing process.argv through the real command tree, which would
// route on vitest's own argv. The tree is stubbed out so main() stops right
// after the process-level setup these tests are about.
// main() は最後に実際のコマンドツリーで process.argv を解析するため、そのままでは
// vitest 自身の引数でコマンドが選ばれてしまう。ツリーをスタブに置き換え、このテストの対象で
// あるプロセス単位の準備を終えたところで main() が止まるようにする。
vi.mock('./commands/index.js', () => ({
  createCommand: vi.fn(async () => ({
    parseAsync: vi.fn(async () => {}),
  })),
}));

vi.mock('read-package-up', () => ({
  readPackageUp: vi.fn().mockResolvedValue({
    packageJson: { name: 'test-pkg', version: 'test-version' },
    path: '/fake/path/package.json',
  }),
}));

vi.mock('update-notifier', () => ({
  default: vi.fn(() => ({ notify: vi.fn() })),
}));

vi.mock('./utils/events.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./utils/events.js')>();
  return { ...actual, appEvents: { emit: vi.fn() } };
});

vi.mock('./ui/utils/mouse.js', () => ({
  enableMouseEvents: vi.fn(),
  disableMouseEvents: vi.fn(),
  parseMouseEvent: vi.fn(),
  isIncompleteMouseSequence: vi.fn(),
}));

vi.mock('./ink/layout/yoga.js', () => ({
  ensureYogaLoaded: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./headlessSession.js', () => ({
  runHeadlessSession: vi.fn().mockResolvedValue(undefined),
}));

// 【補足】終了時の後始末の登録関数をスパイにする。registerSessionEndCleanup に登録されたコールバックを
// テストで取り出して直接実行し、SessionEnd フックの呼ばれ方を確認するため。
vi.mock('./utils/cleanup.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./utils/cleanup.js')>();
  return {
    ...actual,
    registerCleanup: vi.fn(),
    registerSessionEndCleanup: vi.fn(),
    registerSyncCleanup: vi.fn(),
    runExitCleanupWithTimeout: vi.fn().mockResolvedValue(true),
  };
});

vi.mock('./zed-integration/zedIntegration.js', () => ({
  runZedIntegration: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./utils/readStdin.js', () => ({
  readStdin: vi.fn(async () => ''),
}));

// 【補足】起動後に遅延実行される掃除処理（古いセッション等の削除）の開始・取り消しをスパイにする。
vi.mock('./utils/deferredStartupTasks.js', () => ({
  cancelDeferredStartupCleanup: vi.fn(),
  startDeferredStartupCleanup: vi.fn(),
}));

vi.mock('./utils/sessions.js', () => ({
  deleteSession: vi.fn().mockResolvedValue(undefined),
  listSessions: vi.fn().mockResolvedValue(undefined),
}));


describe('qwen.tsx main function cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(loadSettings).mockReturnValue({
      merged: { advanced: {}, hooksConfig: {}, security: { auth: {} }, ui: {} },
      user: { settings: {} },
      project: { settings: {} },
      local: { settings: {} },
      flag: { settings: {} },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      errors: [],
    } as unknown as ReturnType<typeof loadSettings>);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * In production main() parses argv through the command tree and the root
   * command's action runs handleRootCommand with the argv it parsed. The command
   * tree is mocked here, so tests supply that argv themselves with setCliArgs()
   * and runCliStartup() re-creates the wiring: main() performs the
   * process-level setup, then the startup tail runs with the given argv.
   */
  // 本番では main() がコマンドツリーで argv を解析し、ルートコマンドの
  // アクションが解析結果を handleRootCommand に渡す。このテストでは
  // ツリーをモックにするため、setCliArgs() で argv を与え、
  // runCliStartup() で同じ呼び出し順を再現する。main() が
  // プロセスの準備を終えた後、指定した argv で残りの起動処理を実行する。
  let stubbedCliArgs: Partial<CliArgs> = {};

  function setCliArgs(args: Partial<CliArgs>): void {
    stubbedCliArgs = args;
  }

  async function runCliStartup(): Promise<void> {
    // 命令树被打桩，main 不会经根 action 调 handleRootCommand；用工厂回捕同一个
    // Framework，使显式调用复用 main 的入口资源，避免二次装载插件 Registry。
    //
    // 日本語
    // コマンドツリーがスタブなので、main() はルートのアクション経由で handleRootCommand を呼ばない。
    // そこでファクトリで main() が作ったものと同じ Framework を捕まえ、明示的な呼び出しでも
    // main() の入口で用意したリソースを再利用し、プラグインのレジストリを二重に読み込まないようにする。
    // 【補足】手順: 1) createFramework 経由で main() を実行し Framework を捕捉
    // 2) モック createCommand に渡された引数（設定と起動関数）を取り出す
    // 3) テストが setCliArgs() で決めた引数で handleRootCommand() を呼ぶ。
    let framework!: AppFramework;
    const createFramework: NonNullable<CliOptions['createFramework']> = (
      signal,
      settings,
      mode,
      input,
    ) => {
      framework = new AppFramework(signal, settings, input, mode);
      return framework;
    };
    await main({ createFramework });
    const { createCommand } = await import('./commands/index.js');
    const [settings, , startFramework] = vi
      .mocked(createCommand)
      .mock.calls.at(-1)!;
    await handleRootCommand(
      stubbedCliArgs as CliArgs,
      undefined,
      settings!,
      startFramework!,
    );
  }

  // 【補足】--acp 指定時は ACP サーバーを 1 回起動し、遅延掃除処理を 5 秒後・ref: false
  // （タイマーがプロセス終了を妨げない設定）で予約することを確認する。
  it('starts ACP without app initialization', async () => {
    const { loadCliConfig } = await import('./config/config.js');
    const { startDeferredStartupCleanup } = await import(
      './utils/deferredStartupTasks.js'
    );
    acpMocks.runAcpServer.mockResolvedValue(undefined);

    setCliArgs({
      acp: true,
      promptInteractive: undefined,
    });

    const mockConfig = buildMockConfig({
      getAcpMode: vi.fn(() => true),
    });
    vi.mocked(loadCliConfig).mockResolvedValue(mockConfig);

    await runCliStartup();

    expect(acpMocks.runAcpServer).toHaveBeenCalledOnce();
    expect(startDeferredStartupCleanup).toHaveBeenCalledWith(
      expect.any(Object),
      undefined,
      { delayMs: 5000, ref: false },
    );
  });

  // skip: 现存失败
  // （上の行の訳）skip: 既存の失敗のため一時的にスキップ中。
  // 【補足】--delete-session では、削除対象のセッションを特定する前に遅延掃除処理を走らせない（対象を先に消してしまわない）ことを確認するテスト。
  // process.exit を例外に置き換えて、終了コード 0 で終わることを検証している。
  it.skip('does not run session cleanup before --delete-session resolves the target', async () => {
    const { loadCliConfig } = await import('./config/config.js');
    const { deleteSession } = await import('./utils/sessions.js');
    const { startDeferredStartupCleanup } = await import(
      './utils/deferredStartupTasks.js'
    );

    setCliArgs({
      deleteSession: '1',
      promptInteractive: undefined,
    });

    const mockConfig = buildMockConfig();
    vi.mocked(loadCliConfig).mockResolvedValue(mockConfig);

    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new Error(`PROCESS_EXIT_${String(code)}`);
      });

    try {
      await expect(runCliStartup()).rejects.toThrow('PROCESS_EXIT_0');

      expect(startDeferredStartupCleanup).not.toHaveBeenCalled();
      expect(deleteSession).toHaveBeenCalledWith(mockConfig, '1');
    } finally {
      processExitSpy.mockRestore();
    }
  });

  // skip: 现存失败
  // （上の行の訳）skip: 既存の失敗のため一時的にスキップ中。
  // 【補足】非対話モードの終了時、登録された後始末が SessionEnd フック（ユーザー定義のフック処理）の完了を待ち、
  // フックを 1 回だけ発火することを確認するテスト。フックの完了 Promise を手動で解決するまで後始末が終わらないことを見ている。
  it.skip('should await the SessionEnd hook exactly once in non-interactive mode', async () => {
    const { loadCliConfig } = await import('./config/config.js');
    const { registerSessionEndCleanup } = await import('./utils/cleanup.js');

    let finishSessionEnd!: () => void;
    const sessionEndCompletion = new Promise<void>((resolve) => {
      finishSessionEnd = resolve;
    });
    const mockHookSystem = {
      fireSessionEndEvent: vi.fn(() => sessionEndCompletion),
      fireSessionStartEvent: vi.fn().mockResolvedValue(undefined),
    } as unknown as HookSystem;

    setCliArgs({
      promptInteractive: undefined,
    });

    vi.mocked(loadCliConfig).mockResolvedValue(
      buildMockConfig({
        getHookSystem: vi.fn(() => mockHookSystem),
      }),
    );

    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

    await runCliStartup();

    const registeredCallbacks = vi
      .mocked(registerSessionEndCleanup)
      .mock.calls.map(([fn]) => fn);

    let cleanupFinished = false;
    const cleanupCompletion = Promise.all(
      registeredCallbacks.map((fn) => fn(SessionEndReason.Other)),
    ).then(() => {
      cleanupFinished = true;
    });

    await vi.waitFor(() => {
      expect(mockHookSystem.fireSessionEndEvent).toHaveBeenCalledTimes(1);
    });
    expect(cleanupFinished).toBe(false);

    finishSessionEnd();
    await cleanupCompletion;

    expect(mockHookSystem.fireSessionEndEvent).toHaveBeenCalledTimes(1);
    expect(mockHookSystem.fireSessionEndEvent).toHaveBeenCalledWith(
      SessionEndReason.Other,
    );
  });

  // 【補足】起動処理が参照する Config のメソッドを一通りダミーで用意し、テストごとに overrides で必要な部分だけ上書きする。
  function buildMockConfig(overrides: Partial<Config> = {}): Config {
    return Object.assign(createMockConfig(), {
      isInteractive: vi.fn(() => false),
      getQuestion: vi.fn(() => 'test'),
      getEffectiveQuestion: vi.fn(() => 'test'),
      getDebugMode: vi.fn(() => false),
      getEnableHooks: vi.fn(() => true),
      getHookSystem: vi.fn(() => undefined),
      initialize: vi.fn(),
      storage: { initialize: vi.fn().mockResolvedValue(undefined) },
      getContentGeneratorConfig: vi.fn(),
      getMcpClientManager: vi.fn(),
      getAcpMode: vi.fn(() => false),
      getScreenReader: vi.fn(() => false),
      getMemoryMdFileCount: vi.fn(() => 0),
      getProjectRoot: vi.fn(() => '/'),
      getTargetDir: vi.fn(() => '/'),
      getSessionId: vi.fn(() => 'test-session-id'),
      getToolRegistry: vi.fn(),
      getEnabledPlugins: vi.fn(() => []),
      getModel: vi.fn(() => 'gemini-pro'),
      getEmbeddingModel: vi.fn(() => 'embedding-001'),
      getPermissionMode: vi.fn(() => 'default'),
      getCoreTools: vi.fn(() => []),
      getUsageStatisticsEnabled: vi.fn(() => false),
      getFileFilteringRespectGitIgnore: vi.fn(() => true),
      getOutputFormat: vi.fn(() => 'text'),
      setTerminalBackground: vi.fn(),
      refreshAuth: vi.fn(),

      getUseAlternateBuffer: vi.fn(() => false),
      getUseTerminalBuffer: vi.fn(() => false),
      ...overrides,
    }) as unknown as Config;
  }
});

// 【補足】設定サービスの resolve() を、モックの loadSettings() に委譲するよう差し替える。
// 読み込み元（sources）が既定（3 つ or 未指定）なら引数を省略して呼ぶ。
// vi.mock はファイル末尾に書いても先頭へ巻き上げられるので、記述位置に関係なく有効。
vi.mock('./config/createCliSettingsService.js', async (original) => {
  const actual =
    await original<typeof import('./config/createCliSettingsService.js')>();
  return {
    ...actual,
    createCliSettingsService: (
      ...args: Parameters<typeof actual.createCliSettingsService>
    ) => {
      const service = actual.createCliSettingsService(...args);
      vi.spyOn(service, 'resolve').mockImplementation(
        ({ projectPath, sources }) =>
          sources?.length === 3 || sources === undefined
            ? loadSettings(projectPath)
            : loadSettings(projectPath, sources),
      );
      return service;
    },
  };
});
