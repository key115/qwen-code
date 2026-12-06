/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppPlugin } from '../app-plugins/types.js';
import { type FrameworkInitInput } from './appFramework.js';
import { TuiAppFramework } from './tuiAppFramework.js';
import { AcpAppFramework } from './acpAppFramework.js';
import { DaemonAppFramework } from './daemonAppFramework.js';
import { HeadlessAppFramework } from './headlessAppFramework.js';
import { SdkAppFramework } from './sdkAppFramework.js';
import { RemoteWorkerAppFramework } from './remoteWorkerAppFramework.js';
import { CommandAppFramework } from './commandAppFramework.js';
import { createCliSettingsService } from '../config/createCliSettingsService.js';
import type { EntryFramework } from './entryFramework.js';
import { ResourceService } from '@qwen-code/resource';
import * as core from '@qwen-code/core';
import {
  ModelTransportManager,
  CustomProviderManager,
  PermissionManager,
  type ModelTransport,
  type BuiltinPluginContext,
} from '@qwen-code/core';
import { AsyncInitializer } from './asyncInitializer.js';
import type { HeadlessSession } from '../headless/headlessSession.js';
import { createMockSettings } from '../test-utils/mockConfig.js';

// 【補足】このファイルの役割: 起動モードごとの Framework クラス（./appFramework.ts を基底とする
// TUI / ACP / Daemon / Headless / SDK / RemoteWorker / Command の 7 種）のライフサイクルを検証する。
// Framework は各モードで必要なリソース（ResourceService、モデル転送 ModelTransportManager、
// カスタムプロバイダー、権限管理、アプリプラグイン、MCP、i18n、スレッド管理など）を
// 「init で 1 回だけ生成し、dispose で 1 回だけ破棄する」責務を持つ。本番での生成元は
// startup/frameworkFactory.ts の createFramework()。
// 主な検証観点:
// - init / dispose を何度呼んでも冪等（idempotent）で、リソースは単一インスタンス
// - 製品固有のファクトリー（GoalManager / HookRunner）の登録と復元
// - Windows 環境準備（prepareWindowsEnvironment）の実行条件
// - --bare やサブコマンド種別で起動を省略するリソース
// - 初期化途中の失敗・中断・破棄でもリソースが漏れない
// テスト名の一部は中国語で書かれており、各 it の直前に訳を付けている。

// 【補足】ユーザーリソースの初期化（initializeUserResources）と設定読み込みを差し替える。
// vi.hoisted で作った関数は vi.mock のファクトリー（ファイル先頭へ巻き上げられる）から参照できる。
// userResources は「初期化を途中で止める」テストで deferred の Promise を返すように使う。
const mocks = vi.hoisted(() => ({
  userResources: vi.fn(async () => {}),
  settings: vi.fn(() => ({})),
}));
vi.mock('../config/config.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  initializeUserResources: mocks.userResources,
}));
vi.mock('../config/settings.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  loadSettingsWithService: mocks.settings,
}));

// 【補足】外から resolve できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// `let resolve!: ...` の `!` は「使う前に必ず代入される」とコンパイラに伝える明確な代入アサーション。
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function input(
  argv: Partial<FrameworkInitInput['argv']> = {},
  command?: FrameworkInitInput['command'],
): FrameworkInitInput {
  return {
    argv: argv as FrameworkInitInput['argv'],
    settings: createMockSettings(),
    command,
  };
}
// 【補足】テスト中に作った Framework を記録し、afterEach でまとめて abort・dispose する。
// テストが途中で失敗してもリソース（ファイル監視など）が後続テストに残らないようにするため。
const applications: Array<{
  app: EntryFramework;
  abort: AbortController;
  settings: ReturnType<typeof createCliSettingsService>;
}> = [];
type EntryConstructor =
  | typeof TuiAppFramework
  | typeof AcpAppFramework
  | typeof DaemonAppFramework
  | typeof HeadlessAppFramework
  | typeof SdkAppFramework
  | typeof RemoteWorkerAppFramework
  | typeof CommandAppFramework;
// 【補足】Framework を生成するテスト用ファクトリー。ジェネリクス T は 7 種のクラス型のどれかで、
// 既定は TuiAppFramework。生成後に 2 つの protected ファクトリーメソッドをスパイで差し替える:
// - createAppPlugins: 引数 plugins をそのまま返す（実プラグインを読み込まない）
// - createConfigService: 何もしない設定ソース（source）を返す。start は ??= で 1 回だけ実行され、
//   start の呼び出し回数で「設定サービスが起動したか」を観測できる
// 戻り値の各要素はテスト内で呼び出し回数や破棄を検証するのに使う。
function createApp<T extends EntryConstructor = typeof TuiAppFramework>(
  Base: T = TuiAppFramework as T,
  options = input(),
  plugins: readonly AppPlugin[] = [],
) {
  let ready: Promise<void> | undefined;
  const start = vi.fn(async () => {});
  const source = {
    start: () => (ready ??= start()),
    stop: vi.fn(async () => {}),
    getValue: () => undefined,
    onValueChange: () => () => {},
    onError: () => () => {},
  };
  const createDefinitions = vi.fn(() => plugins);
  const abort = new AbortController();
  const settings = createCliSettingsService({ environmentPolicy: 'session' });
  const app = new Base(abort.signal, settings, options) as InstanceType<T>;
  const factories = app as unknown as {
    createAppPlugins(): readonly AppPlugin[];
    createConfigService(): typeof source;
  };
  vi.spyOn(factories, 'createAppPlugins').mockImplementation(createDefinitions);
  vi.spyOn(factories, 'createConfigService').mockReturnValue(source);
  applications.push({ app, abort, settings });
  return { app, abort, settings, source, start, createDefinitions };
}
beforeEach(() => {
  mocks.userResources.mockReset().mockResolvedValue(undefined);
  mocks.settings.mockClear();
});
afterEach(async () => {
  for (const { app, abort, settings } of applications.splice(0)) {
    abort.abort();
    try {
      await app.dispose();
    } finally {
      await settings.dispose();
    }
  }
});

describe('entry frameworks', () => {
  // 【補足】製品側が渡した createGoalManager を、init 時に GoalManager.setFactory へ 1 回だけ登録し、
  // dispose 時に 1 回だけ元に戻す（restore）ことを確認する。--bare の有無どちらでも同じ。
  // init / dispose を 2 回ずつ呼んでいるのは冪等性の確認。
  it.each([false, true])(
    'owns the product GoalManager factory and restores it (bare=%s)',
    async (bare) => {
      class ProductGoalManager extends core.GoalManager {}
      const restore = vi.fn();
      const register = vi
        .spyOn(core.GoalManager, 'setFactory')
        .mockReturnValue(restore);
      const { app } = createApp(SdkAppFramework, {
        ...input({ bare }),
        createGoalManager: (storage, sessionId) =>
          new ProductGoalManager(storage, sessionId),
      });
      try {
        expect(register).not.toHaveBeenCalled();
        await app.init();
        await app.init();
        expect(register).toHaveBeenCalledOnce();
        const manager = register.mock.calls[0][0](
          { load: () => null } as unknown as core.GoalStorage,
          'session',
        );
        expect(manager).toBeInstanceOf(ProductGoalManager);
        expect(manager.sessionId).toBe('session');
        await app.dispose();
        await app.dispose();
        expect(restore).toHaveBeenCalledOnce();
      } finally {
        register.mockRestore();
      }
    },
  );

  // 【補足】上と同様に、製品固有のフック実行器（HookRunner）のファクトリーを HookSystem に
  // 1 回だけ登録し、dispose で 1 回だけ解除することを確認する。
  it.each([false, true])(
    'owns the product hook runner registration and restoration (bare=%s)',
    async (bare) => {
      class ProductHookRunner extends core.HookRunner {}
      const restore = vi.fn();
      const register = vi
        .spyOn(core.HookSystem, 'setRunnerFactory')
        .mockReturnValue(restore);
      const { app } = createApp(SdkAppFramework, {
        ...input({ bare }),
        createHookRunner: (config) => new ProductHookRunner(config),
      });
      try {
        expect(register).not.toHaveBeenCalled();
        await app.init();
        await app.init();
        expect(register).toHaveBeenCalledOnce();
        const factory = register.mock.calls[0][0];
        expect(factory({} as core.Config)).toBeInstanceOf(ProductHookRunner);
        expect(restore).not.toHaveBeenCalled();
        await app.dispose();
        await app.dispose();
        expect(restore).toHaveBeenCalledOnce();
      } finally {
        register.mockRestore();
      }
    },
  );

  // 【補足】process.platform を 'win32' に偽装し、Windows 環境準備（prepare）がシェル検出
  // （setShellIfWindows）より先に実行され、戻り値の停止関数が dispose で呼ばれることを確認する。
  // --bare では両方とも実行しない。prepareEnvironment をサブクラスで上書きして順序を記録している。
  it.each([false, true])(
    'schedules Windows preparation before shell discovery and owns cleanup (bare=%s)',
    async (bare) => {
      const events: string[] = [];
      const stop = vi.fn(async () => {});
      const prepare = vi.fn(async () => {
        events.push('prepare');
        return stop;
      });
      const probe = vi
        .spyOn(core, 'setShellIfWindows')
        .mockImplementation(async () => {
          events.push('probe');
        });
      class TestSdkFramework extends SdkAppFramework {
        protected override readonly prepareEnvironment = prepare;
      }
      const { app } = createApp(TestSdkFramework, input({ bare }));
      const platform = vi
        .spyOn(process, 'platform', 'get')
        .mockReturnValue('win32');
      try {
        await app.init();
        await app.dispose();
        expect(events).toEqual(bare ? [] : ['prepare', 'probe']);
        expect(stop).toHaveBeenCalledTimes(bare ? 0 : 1);
      } finally {
        platform.mockRestore();
        probe.mockRestore();
      }
    },
  );

  // 【補足】7 種の Framework × 4 つの（プラットフォーム, bare）の組み合わせで、既定の Windows 準備が
  // 「win32 かつ bare でない」ときだけ中断シグナル付きで 1 回実行されることを網羅的に確認する。
  // 表の各行は [プラットフォーム, bare, 準備が走るべきか]。
  describe.each([
    TuiAppFramework,
    AcpAppFramework,
    DaemonAppFramework,
    HeadlessAppFramework,
    SdkAppFramework,
    RemoteWorkerAppFramework,
    CommandAppFramework,
  ])('%s default Windows preparation', (Base) => {
    it.each([
      ['win32', false, true],
      ['win32', true, false],
      ['darwin', false, false],
      ['linux', false, false],
    ] as const)('platform=%s bare=%s', async (platformName, bare, expected) => {
      const events: string[] = [];
      const stop = vi.fn(async () => {});
      const prepare = vi
        .spyOn(core, 'prepareWindowsEnvironment')
        .mockImplementation(async () => {
          events.push('prepare');
          return stop;
        });
      const probe = vi
        .spyOn(core, 'setShellIfWindows')
        .mockImplementation(async () => {
          events.push('probe');
        });
      const { app, abort } = createApp(Base, input({ bare }));
      const platform = vi
        .spyOn(process, 'platform', 'get')
        .mockReturnValue(platformName);
      try {
        await app.init();
        await app.init();
        await app.dispose();
        expect(events).toEqual(expected ? ['prepare', 'probe'] : []);
        expect(prepare).toHaveBeenCalledTimes(expected ? 1 : 0);
        if (expected) expect(prepare).toHaveBeenCalledWith(abort.signal);
        expect(stop).toHaveBeenCalledTimes(expected ? 1 : 0);
      } finally {
        platform.mockRestore();
        probe.mockRestore();
        prepare.mockRestore();
      }
    });
  });

  // 【補足】コンストラクタではリソースを一切作らず（遅延初期化）、init 前に dispose しても
  // プラグイン生成・設定サービス起動・ユーザーリソース初期化が走らないことを確認する。
  it('construction and early shutdown create no runtime resource', async () => {
    const { app, createDefinitions, start } = createApp();
    expect(app.resources).toBeUndefined();
    expect(app.modelTransportManager).toBeUndefined();
    expect(app.customProviderManager).toBeUndefined();
    expect(app.appPlugins).toBeUndefined();
    await app.dispose();
    expect(createDefinitions).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(mocks.userResources).not.toHaveBeenCalled();
  });
  // 【補足】SettingsService は main（呼び出し側）の所有物を借りているだけなので、
  // Framework の dispose で破棄してはいけない。
  it('borrows settings from main without disposing them', async () => {
    const { app, settings } = createApp();
    const dispose = vi.spyOn(settings, 'dispose');
    await app.init();
    await app.dispose();
    expect(dispose).not.toHaveBeenCalled();
  });
  // 【補足】組み込みプラグインに渡すコンテキスト（BuiltinPluginContext）の mode / localSession が
  // Framework 種別だけで決まることを確認する。TUI だけが interactive（ローカルセッション）、
  // それ以外は headless。remoteSession のような商用版向けフラグは解釈しない。
  it.each([
    [TuiAppFramework, {}, true],
    [TuiAppFramework, { remoteSession: 'remote' }, true],
    [HeadlessAppFramework, {}, false],
    [SdkAppFramework, {}, false],
    [AcpAppFramework, {}, false],
    [DaemonAppFramework, {}, false],
    [RemoteWorkerAppFramework, {}, false],
  ])(
    '%s publishes public mode without interpreting commercial flags',
    async (Base, argv, local) => {
      let context: BuiltinPluginContext | undefined;
      const initialize = vi.fn(async (value: BuiltinPluginContext) => {
        context = value;
      });
      const { app } = createApp(Base, input(argv), [
        { apiVersion: 1, id: 'probe', initialize, dispose: async () => {} },
      ]);
      await app.init();
      const registry = await app.appPlugins!.whenReady();
      await registry.initialize();
      expect(initialize).toHaveBeenCalledOnce();
      expect(context?.localSession).toBe(local);
      expect(context?.mode).toBe(local ? 'interactive' : 'headless');
    },
  );
  // 【補足】TUI で init を 2 回呼んでも、リソース・プラグイン・設定・MCP の初期化はそれぞれ 1 回だけで、
  // 同じハンドル（AsyncInitializer）が返ることを確認する。
  it('TUI starts once and every resource has a single initializer', async () => {
    const initialize = vi.fn(async () => {});
    const { app, start } = createApp(TuiAppFramework, input(), [
      { apiVersion: 1, id: 'probe', initialize, dispose: async () => {} },
    ]);
    await app.init();
    const resources = app.resources;
    await app.init();
    await Promise.all([
      app.appPlugins!.whenReady(),
      app.whenConfigReady(),
      app.mcpManager!.whenReady(),
    ]);
    expect(app.resources).toBe(resources);
    expect(app.resources!.get()).toBe(await resources!.whenReady());
    expect(mocks.userResources).toHaveBeenCalledOnce();
    expect(initialize).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
  });
  // 【補足】テスト名の訳:「%s の transport manager は単一のハンドルを共有し、Framework とともに破棄される」。
  // モデル転送マネージャー（ModelTransportManager: LLM API への通信手段の管理）が
  // AsyncInitializer で包まれて 1 回だけ生成され、モデルプロバイダーのファクトリーが
  // CustomModelProvider を返すこと、権限マネージャーがあればセッション用権限管理を作れることを確認し、
  // dispose 後は get() が 'disposed' エラーになることを確認する。
  it.each([
    TuiAppFramework,
    AcpAppFramework,
    DaemonAppFramework,
    HeadlessAppFramework,
    SdkAppFramework,
    RemoteWorkerAppFramework,
    CommandAppFramework,
  ])('%s 的 transport manager 共用单一句柄并随框架销毁', async (Base) => {
    const { app } = createApp(Base);
    const createTransports = vi.spyOn(
      app as unknown as { createModelTransports(): readonly ModelTransport[] },
      'createModelTransports',
    );
    await app.init();
    const handle = app.modelTransportManager!;
    expect(handle).toBeInstanceOf(AsyncInitializer);
    const manager = handle.get();
    expect(manager).toBeInstanceOf(ModelTransportManager);
    await app.init();
    expect(app.modelTransportManager).toBe(handle);
    expect(await handle.whenReady()).toBe(manager);
    expect(createTransports).toHaveBeenCalledOnce();
    expect(
      app.getModelProviderFactory()({
        listModels: async () => [],
        setSelectionPreparation: vi.fn(),
        setModelAccessCheck: vi.fn(),
      }),
    ).toEqual([expect.any(core.CustomModelProvider)]);
    if (app.permissionManager) {
      const permission = app.permissionManager
        .get()
        .createSessionPermissionManager({
        getSessionId: () => 'test',
        getWorkingDir: () => '/',
        flagSettings: {
          initialMode: 'default',
          rules: { allow: {}, deny: {}, ask: {} },
          additionalDirectories: [],
        },
      });
      expect(permission.isAutoModeJevEnabled()).toBe(true);
    }
    await app.dispose();
    expect(handle.isDisposed()).toBe(true);
    expect(() => handle.get()).toThrow('disposed');
    createTransports.mockRestore();
  });
  // 【補足】テスト名の訳:「%s の設定（カスタムプロバイダー）マネージャーは SettingsService を借りるだけで、
  // 初期化と破棄の繰り返しはいずれも冪等」。
  // - init を並行に 2 回呼んでも CustomProviderManager は 1 つで、SettingsService を参照として持つ
  //   （Config は持たない＝セッション前から使える）
  // - threadManager を持つ Framework では、スレッド管理にも同じマネージャーと権限管理が渡る
  // - dispose を 2 回呼ぶと同じ Promise が返り、ハンドルの破棄は 1 回、SettingsService は破棄しない
  it.each([
    TuiAppFramework,
    AcpAppFramework,
    DaemonAppFramework,
    HeadlessAppFramework,
    SdkAppFramework,
    RemoteWorkerAppFramework,
    CommandAppFramework,
  ])(
    '%s 的配置管理器只借用 SettingsService，重复初始化与销毁均幂等',
    async (Base) => {
      const { app, settings } = createApp(Base);
      const disposeSettings = vi.spyOn(settings, 'dispose');
      expect(app.customProviderManager).toBeUndefined();
      await Promise.all([app.init(), app.init()]);
      const handle = app.customProviderManager!;
      const manager = handle.get();
      expect(manager).toBeInstanceOf(CustomProviderManager);
      expect(Reflect.get(manager, 'settingsService')).toBe(settings);
      expect(Reflect.has(manager, 'config')).toBe(false);
      expect(Reflect.has(app, 'config')).toBe(false);
      await app.init();
      expect(app.customProviderManager).toBe(handle);
      expect(await handle.whenReady()).toBe(manager);
      if ('threadManager' in app) {
        const params = Reflect.get(
          await app.threadManager!.whenCreated(),
          'params',
        );
        expect(params.customProviderManager).toBe(manager);
        expect(params.permissionManager).toBeInstanceOf(PermissionManager);
        expect(params.permissionManager.getModes()).toBeDefined();
      }
      const disposeHandle = vi.spyOn(handle, 'dispose');
      const closing = app.dispose();
      expect(app.dispose()).toBe(closing);
      await closing;
      expect(disposeHandle).toHaveBeenCalledOnce();
      expect(handle.isDisposed()).toBe(true);
      expect(() => handle.get()).toThrow('disposed');
      expect(disposeSettings).not.toHaveBeenCalled();
      disposeHandle.mockRestore();
      disposeSettings.mockRestore();
    },
  );

  // 【補足】テスト名の訳:「Headless のセッションは単一ハンドルを共有し、取得してもセッションは実行されず、
  // 終了時にハンドルが破棄される」。getHeadlessSession() を何度呼んでも同じ HeadlessSession が返り、
  // run() は呼ばれない（実行は呼び出し側の責任）ことを確認する。
  it('Headless 会话共用单一句柄，取用不运行会话，退出销毁句柄', async () => {
    const { app } = createApp(HeadlessAppFramework);
    const createSession = vi.spyOn(
      app as unknown as {
        createSession(manager: unknown): Promise<HeadlessSession>;
      },
      'createSession',
    );
    expect(app.headlessSession).toBeUndefined();
    await app.init();
    const handle = app.headlessSession!;
    expect(handle).toBeInstanceOf(AsyncInitializer);
    const session = handle.get();
    const run = vi.spyOn(session, 'run');
    await app.init();
    expect(app.headlessSession).toBe(handle);
    expect(await app.getHeadlessSession()).toBe(session);
    expect(await app.getHeadlessSession()).toBe(session);
    expect(createSession).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    await app.dispose();
    expect(handle.isDisposed()).toBe(true);
    expect(() => handle.get()).toThrow('disposed');
    createSession.mockRestore();
    run.mockRestore();
  });
  // 【補足】初期化が終わる前に同期 get() を呼ぶと 'not yet initialized' で失敗し、
  // 完了後は ResourceService が取れることを確認する（未完成のリソースを誤って使わせない）。
  it('resource getters reject unfinished initialization', async () => {
    const gate = deferred();
    mocks.userResources.mockReturnValueOnce(gate.promise);
    const { app } = createApp();
    const initializing = app.init();
    expect(() => app.resources!.get()).toThrow('not yet initialized');
    gate.resolve();
    await initializing;
    expect(app.resources!.get()).toBeInstanceOf(ResourceService);
  });
  // 【補足】ACP / デーモンでは、スレッドマネージャーは「生成済み（whenCreated）」と
  // 「ホスト提供後に使用可能（whenReady）」の 2 段階がある。ホスト（セッションを実際に動かす側）が
  // provideHost で渡されるまでは whenReady が解決しないことを、Promise.resolve() で
  // マイクロタスクを 1 回進めた後も ready が false のままであることで確認している。
  it.each([AcpAppFramework, DaemonAppFramework])(
    '%s exposes the manager before waiting for host',
    async (Base) => {
      const { app } = createApp(Base);
      await app.init();
      const manager = await app.threadManager!.whenCreated();
      expect(() => app.threadManager!.get()).toThrow('not yet initialized');
      await app.init();
      expect(await app.threadManager!.whenCreated()).toBe(manager);
      let ready = false;
      const pending = app.threadManager!.whenReady().then((value) => {
        ready = true;
        return value;
      });
      await Promise.resolve();
      expect(ready).toBe(false);
      manager.provideHost({ createHost: vi.fn() });
      expect(await pending).toBe(manager);
      expect(app.threadManager!.get()).toBe(manager);
    },
  );
  // 【補足】ホスト待ちの最中に中断（abort）されたら、whenReady は abort の理由で reject され、
  // その後の dispose も止まらずに完了することを確認する（終了処理がハングしない）。
  it('abort rejects the missing-host wait and shutdown finishes', async () => {
    const { app, abort } = createApp(DaemonAppFramework);
    await app.init();
    const rejected = app.threadManager!.whenReady().catch((error) => error);
    abort.abort(new Error('exiting'));
    expect(await rejected).toMatchObject({ message: 'exiting' });
    await app.dispose();
    expect(() => app.threadManager!.get()).toThrow('disposed');
  });
  // 【補足】dispose でもホスト待ちは AbortError で打ち切られ、生成済みのマネージャーは shutdown される。
  it.each([AcpAppFramework, DaemonAppFramework])(
    '%s disposal cancels the missing-host wait and shuts down the created manager',
    async (Base) => {
      const { app } = createApp(Base);
      await app.init();
      const manager = await app.threadManager!.whenCreated();
      const shutdown = vi.spyOn(manager, 'shutdown');
      const ready = app.threadManager!.whenReady();
      await app.dispose();
      await expect(ready).rejects.toMatchObject({ name: 'AbortError' });
      expect(shutdown).toHaveBeenCalledOnce();
    },
  );
  // 【補足】--bare（最小構成で起動するオプション）の扱いは Framework により異なる。
  // Headless は無視して通常どおり起動、SDK はプラグイン・ユーザーリソース・設定サービスを省略、
  // ローカルサブコマンドも同様に省略、plugins サブコマンドはプラグインだけ用意する。
  it('Headless ignores --bare and starts the regular runtime', async () => {
    const { app } = createApp(HeadlessAppFramework, input({ bare: true }));
    await app.init();
    expect(app.appPlugins).toBeDefined();
    expect(mocks.userResources).toHaveBeenCalledOnce();
  });
  it('SdkAppFramework bare skips plugin and user snapshot startup', async () => {
    const { app, start } = createApp(SdkAppFramework, input({ bare: true }));
    await app.init();
    expect(app.appPlugins).toBeUndefined();
    expect(mocks.userResources).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
  it('local command skips plugins and user snapshots', async () => {
    const { app, start } = createApp(CommandAppFramework, input({}, 'local'));
    await app.init();
    expect(app.appPlugins).toBeUndefined();
    expect('threadManager' in app).toBe(false);
    expect(mocks.userResources).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
  it('plugin command does not create a second thread manager', async () => {
    const { app } = createApp(CommandAppFramework, input({}, 'plugins'));
    await app.init();
    await app.appPlugins!.whenReady();
    expect('threadManager' in app).toBe(false);
  });
  // 【補足】ユーザーリソースの読み込みが失敗して init が reject されても、途中まで作った
  // ResourceService は dispose で確実に破棄される（リソースリークしない）ことを確認する。
  it('partial snapshot failure disposes the created service', async () => {
    mocks.userResources.mockRejectedValueOnce(new Error('snapshot failed'));
    const { app } = createApp();
    const dispose = vi.spyOn(ResourceService.prototype, 'dispose');
    try {
      await expect(app.init()).rejects.toThrow('snapshot failed');
      await app.dispose();
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      dispose.mockRestore();
    }
  });
  // 【補足】プラグイン生成が失敗しても、それ以前に準備したリソース・設定ソース・
  // カスタムプロバイダーマネージャーはすべて dispose で解放される。
  it('plugin creation failure still releases previously prepared resources', async () => {
    const { app, createDefinitions, source } = createApp();
    createDefinitions.mockImplementation(() => {
      throw new Error('plugin failed');
    });
    await app.init();
    await expect(app.appPlugins!.whenReady()).rejects.toThrow('plugin failed');
    const dispose = vi.spyOn(app.resources!.get(), 'dispose');
    await app.dispose();
    expect(dispose).toHaveBeenCalledOnce();
    expect(source.stop).toHaveBeenCalledOnce();
    expect(app.customProviderManager!.isDisposed()).toBe(true);
  });
  // 【補足】プラグインの dispose が例外を投げても、残りのリソースの破棄は続行され、
  // 最終的に 'Framework disposal failed' として失敗が報告される。2 回目の dispose は同じ Promise を返す。
  // 最後に applications を空にしているのは、afterEach で失敗済みの dispose を再度 await しないため。
  it('cleanup failure is retained, remaining resources close and repeated disposal shares the result', async () => {
    const disposePlugin = vi.fn(async () => {
      throw new Error('cleanup failed');
    });
    const { app, abort, settings, source } = createApp(
      HeadlessAppFramework,
      input(),
      [
        {
          apiVersion: 1,
          id: 'probe',
          initialize: async () => {},
          dispose: disposePlugin,
        },
      ],
    );
    await app.init();
    await app.appPlugins!.whenReady();
    const dispose = vi.spyOn(app.resources!.get(), 'dispose');
    abort.abort();
    const closing = app.dispose();
    expect(app.dispose()).toBe(closing);
    await expect(closing).rejects.toThrow('Framework disposal failed');
    expect(disposePlugin).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(source.stop).toHaveBeenCalledOnce();
    expect(app.customProviderManager!.isDisposed()).toBe(true);
    applications.length = 0;
    await settings.dispose();
  });
  // 【補足】各 Framework が自分のモードに無関係なプロパティ（TUI の threadManager など）や、
  // 廃止された旧 API（awaitInitResourceService 等）を持っていないことを `in` 演算子で確認する。
  it('does not expose unrelated entry resources or legacy forwarding methods', () => {
    const { app: tui } = createApp(TuiAppFramework);
    const { app: acp } = createApp(AcpAppFramework);
    const { app: sdk } = createApp(SdkAppFramework);
    expect('threadManager' in tui).toBe(false);
    expect('createAcpServer' in tui).toBe(false);
    expect('createSdkServer' in tui).toBe(false);
    expect('createSdkServer' in acp).toBe(false);
    expect('threadManager' in sdk).toBe(false);
    for (const app of [tui, acp, sdk]) {
      expect('awaitInitResourceService' in app).toBe(false);
      expect('ownsSettingsService' in app).toBe(false);
    }
  });
  // 【補足】初期化の途中（ユーザーリソース読み込み待ち）で dispose した場合の競合を検証する:
  // 1) init は 'Framework is disposed' で失敗する
  // 2) すでに作られた resources は破棄される
  // 3) 後続のリソース（モデル転送・プロバイダー・設定サービス・プラグイン）は作られない
  it('shutdown during preparation waits and does not create later resources', async () => {
    const gate = deferred();
    mocks.userResources.mockReturnValueOnce(gate.promise);
    const { app, start } = createApp();
    const initialized = app.init().catch((error: unknown) => error);
    const closing = app.dispose();
    gate.resolve();
    expect(await initialized).toMatchObject({
      message: 'Framework is disposed',
    });
    await closing;
    expect(app.resources?.isDisposed()).toBe(true);
    expect(app.modelTransportManager).toBeUndefined();
    expect(app.customProviderManager).toBeUndefined();
    expect(app.configService).toBeUndefined();
    expect(app.appPlugins).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
  });
  // 【補足】サブコマンドでは MCP（Model Context Protocol: 外部ツールサーバー連携）を init で起動せず、
  // startMcp() で必要になったときに起動する。複数回呼んでも同じハンドルを共有する。
  it('MCP remains lazy for commands and repeated requests share initialization', async () => {
    const { app } = createApp(CommandAppFramework, input({}, 'plugins'));
    await app.init();
    expect(app.mcpManager).toBeUndefined();
    const first = app.startMcp();
    expect(app.startMcp()).toBe(first);
    expect(await first.whenReady()).toBe(first.get());
  });
});

// 【補足】通常の TUI では prepareSession が何も返さず（undefined）、既存のセッション作成経路を使う。
it('keeps ordinary TUI on its existing session path', async () => {
  const { app } = createApp();
  expect(
    await app.prepareSession({ model: 'model', permissionMode: 'default' }),
  ).toBeUndefined();
});

// 【補足】国際化サービス（I18nService: 表示文言の翻訳）の所有権を検証する。
// 各 Framework は init で自分のインスタンスを core のグローバル（getI18nService）に設置し、
// dispose でそのインスタンスを破棄してグローバルを undefined に戻す。
describe('Framework I18nService ownership', () => {
  it('prepares I18nService with the legacy Framework resources', async () => {
    const { FrameworkFixture } = await import('../test-utils/frameworkFixture.js');
    const app = new FrameworkFixture(new AbortController().signal);
    try {
      await app.initForMain();
      expect(app.i18nService?.isInitialized()).toBe(true);
      expect(app.i18nService!.get().getModelDescription('auto')).not.toBe('');
    } finally {
      await app.dispose();
    }
  });

  it.each([
    [TuiAppFramework, undefined],
    [HeadlessAppFramework, undefined],
    [SdkAppFramework, undefined],
    [AcpAppFramework, undefined],
    [DaemonAppFramework, undefined],
    [RemoteWorkerAppFramework, undefined],
    [CommandAppFramework, 'local'],
    [CommandAppFramework, 'client'],
    [CommandAppFramework, 'plugins'],
  ] as const)(
    'installs and releases its instance for %s (%s)',
    async (Base, command) => {
      const { app } = createApp(Base, input({}, command));
      await app.init();
      expect(core.getI18nService()).toBe(app.i18nService!.get());
      expect(core.getI18nService().getModelDescription('auto')).not.toBe('');
      const dispose = vi.spyOn(app.i18nService!.get(), 'dispose');
      await app.dispose();
      expect(dispose).toHaveBeenCalledOnce();
      expect(core.getI18nService()).toBeUndefined();
    },
  );
});
