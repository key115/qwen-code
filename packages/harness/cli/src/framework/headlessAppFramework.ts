/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen -p "..."` などの非対話（ヘッドレス）実行用の Framework。
// 共通リソースに加えて ThreadManager と HeadlessSession（1 回分のプロンプト実行を担うセッション）を
// 起動時に作る。startup/options/headless.ts が getHeadlessSession() でセッションを取り出して実行する。
// initializeResources の snapshot 引数が常に true（--bare でもユーザーリソースを読む）点が ACP 等と異なる。

import { AsyncInitializer } from './asyncInitializer.js';
import { AppFramework, type FrameworkInitInput } from './appFramework.js';
import {
  ResourceService,
  type SettingsService,
} from '@qwen-code/resource';
import {
  EnvConfigService,
  DefaultI18nService,
  installI18nService,
  initializeI18nService,
  resetI18nService,
  getI18nService as installedI18nService,
  type I18nService,
  ModelTransportManager,
  CustomProviderManager,
  Storage,
  installConfigService,
  initializeConfigService,
  stopConfigService,
  getConfigService as installedConfigService,
  raceWithAbortSignal,
  PermissionManager,
  type ConfigParameters,
  type ConfigService,
  type ModelProvider,
  type ModelTransport,
  type McpManager,
  type QueryEventRuntime,
  createQueryEventBus,
  ProxyInstance,
} from '@qwen-code/core';
import { getSettingsResolveOptions } from '../config/settings.js';
import { AppPluginRegistry } from '../app-plugins/registry.js';
import type { AppPlugin } from '../app-plugins/types.js';
import { QwenInstallationPlugin } from '../installation/plugin.js';
import { AuthPlugin } from '../auth/authPlugin.js';
import {
  createDefaultFrameworkMcpManager,
  createMcpManagerSettings,
  collectUserMcpRegistrations,
} from '../mcp/framework.js';
import { ThreadManager } from '../thread-manager/threadManager.js';
import type { HeadlessSession } from '../headless/headlessSession.js';
import {
  createPublicTransports,
  createPublicProviders,
  disposeInOrder,
  initializeResources,
  initializePlugins,
  initializeMcp,
} from './resourceInitialization.js';

// 【補足】各フィールドは AsyncInitializer（framework/asyncInitializer.ts）で包んだリソース。
// `?:` は「まだ作られていないかもしれない」ことを表し、`this.x ??= new AsyncInitializer(...)` で
// 未作成のときだけ作る（`??=` は左辺が null/undefined のときだけ代入する演算子）。
// 生成・初期化はコンストラクタ時点で非同期に始まり、利用側は whenReady() / whenCreated() で待つ。
// `readonly mode = '...' as const` は、EntryFramework ユニオンから mode で型を絞り込む（判別ユニオン）ための目印。
export class HeadlessAppFramework extends AppFramework {
  readonly mode = 'headless' as const;
  resources?: AsyncInitializer<ResourceService>;
  configService?: AsyncInitializer<ConfigService>;
  i18nService?: AsyncInitializer<I18nService>;
  mcpManager?: AsyncInitializer<McpManager>;
  modelTransportManager?: AsyncInitializer<ModelTransportManager>;
  customProviderManager?: AsyncInitializer<CustomProviderManager>;
  proxyInstance?: AsyncInitializer<ProxyInstance>;
  appPlugins?: AsyncInitializer<AppPluginRegistry>;
  permissionManager?: AsyncInitializer<PermissionManager>;
  queryEventRuntime?: AsyncInitializer<QueryEventRuntime>;
  threadManager?: AsyncInitializer<ThreadManager>;
  headlessSession?: AsyncInitializer<HeadlessSession>;
  private initialization?: Promise<void>;
  private disposal?: Promise<void>;
  protected disposed = false;
  constructor(
    readonly signal: AbortSignal,
    readonly settingsService: SettingsService,
    readonly input: FrameworkInitInput,
  ) {
    super();
  }

  // 【補足】起動処理の入口。initialization に Promise を保持するので、何度呼んでも初期化は 1 回だけ。
  // 基底クラス AppFramework.initializeRuntime() が Windows のシェル準備などを済ませてから initialize() を呼ぶ。
  // `void this.initialization.catch(() => {})` は、誰も待っていない間に失敗しても
  // 「未処理の Promise 拒否（unhandled rejection）」でプロセスが落ちないようにするため。
  init(): Promise<void> {
    this.assertStarting();
    this.initialization ??= super.initializeRuntime(
      this.signal,
      this.input,
      () => this.initialize(),
    );
    void this.initialization.catch(() => {});
    return this.initialization;
  }
  // 【補足】初期化の手順（各 await の後に assertStarting() でキャンセル/破棄を確認する）:
  // 1. prepareResources(): 設定・プロキシ・リソース・通信方式・プロバイダー・ConfigService を準備
  // 2. prepareI18nService(): 多言語化サービスを生成
  // 3. startPlugins(): アプリプラグインの登録表を生成・初期化（待たずに進める）
  // 4. PermissionManager（ツール実行の許可/拒否ルールを管理）を初期化して待つ
  // 5. QueryEventRuntime（問い合わせイベントのバス）を生成
  // 6. プラグインの準備ができたら、プラグインが提供するツール単位の権限チェッカーを登録
  // 7. ConfigService と MCP マネージャーを開始
  // 8. ThreadManager を生成し、HeadlessSession を作ってスレッドのホストとして登録（provideHost）
  private async initialize(): Promise<void> {
    this.assertStarting();
    await this.prepareResources();
    this.assertStarting();
    await this.prepareI18nService();
    this.assertStarting();
    this.startPlugins();
    this.permissionManager ??= new AsyncInitializer({
      create: () => new PermissionManager(this.settingsService),
      init: (manager) => manager.initialize(),
      dispose: (manager) => manager.dispose(),
    });
    const permissionManager = await this.permissionManager.whenReady();
    this.queryEventRuntime ??= new AsyncInitializer({
      create: () => createQueryEventBus(),
      dispose: (runtime) => runtime.dispose(),
    });
    void this.appPlugins
      ?.whenReady()
      .then(() => {
        for (const [toolName, checker] of this.appPlugins!.get().getToolCheckers()) {
          permissionManager.registerChecker(toolName, checker);
        }
      })
      .catch(() => {});
    this.startConfigService();
    this.startMcp();
    // 【補足】ThreadManager の生成を待ち、HeadlessSession を作って provideHost で
    // 「スレッドのホスト（実行環境）はこのセッションが作る」と登録する。
    const manager = await this.startThreadManager().whenCreated();
    this.headlessSession ??= new AsyncInitializer({
      create: async () => {
        const session = await this.createSession(manager);
        manager.provideHost({ createHost: () => session.createThreadHost() });
        return session;
      },
      dispose: async () => {},
    });
    await this.headlessSession.whenReady();
  }
  // 【補足】基盤リソースを依存順に準備する。
  // 1. User 設定ファイルの読み込み元を登録 → 2. プロキシ設定 → 3. ResourceService（スキル・エージェント等のユーザー資源）
  // → 4. ModelTransportManager（OpenAI 互換 / Anthropic Messages / Gemini などの通信方式）
  // → 5. CustomProviderManager（設定で定義したカスタムプロバイダー）→ 6. ConfigService（環境変数ベースの設定源）
  // 各段階の間で assertStarting() を呼び、途中でキャンセル・破棄されたら即座に中断する。
  protected async prepareResources(): Promise<void> {
    this.settingsService.getUserSettingsSource(Storage.getGlobalSettingsPath());
    this.proxyInstance ??= new AsyncInitializer<ProxyInstance>({
      create: () =>
        new ProxyInstance({ settingsService: this.settingsService }),
      dispose: async () => {},
    });
    this.resources ??= new AsyncInitializer({
      create: () =>
        initializeResources(
          this.createResourceService(),
          this.input.settings,
          this.signal,
          true,
        ),
      dispose: (resource) => resource.dispose(),
    });
    await this.resources.whenReady();
    await this.proxyInstance.whenReady();
    this.assertStarting();
    this.modelTransportManager ??= new AsyncInitializer({
      create: () => new ModelTransportManager(this.createModelTransports()),
      dispose: async () => {},
    });
    await this.modelTransportManager.whenReady();
    this.assertStarting();
    this.customProviderManager ??= new AsyncInitializer({
      create: () => new CustomProviderManager(this.settingsService),
      dispose: async () => {},
    });
    await this.customProviderManager.whenReady();
    // The source must be available to Client/login before identity-dependent start.
    // 製品の識別に依存する起動処理の前に、Client/login が読み込み元を利用できる必要がある。
    this.configService ??= new AsyncInitializer({
      create: () => this.createConfigService(),
      dispose: (source) =>
        installedConfigService() === source
          ? stopConfigService()
          : source.stop(),
    });
    await this.configService.whenReady();
  }
  // Product services may depend on resources prepared by the derived Framework.
  // 製品のサービスは、Framework の派生クラスが準備したリソースに依存できる。
  protected async prepareI18nService(): Promise<void> {
    this.i18nService ??= new AsyncInitializer({
      create: () => this.createI18nService(),
      dispose: (service) => {
        if (installedI18nService() === service) resetI18nService();
        else service.dispose();
      },
    });
    await this.i18nService.whenReady();
  }
  protected createResourceService(): ResourceService {
    return new ResourceService();
  }
  protected createI18nService(): I18nService {
    return new DefaultI18nService();
  }
  protected startI18nService(): void {
    installI18nService(this.i18nService!.get());
    initializeI18nService();
  }
  protected createConfigService(): ConfigService | Promise<ConfigService> {
    return new EnvConfigService();
  }
  protected createModelTransports(): readonly ModelTransport[] {
    return createPublicTransports();
  }
  /**
   * 会话级 provider 贡献钩子：每次调用都新建一组实例，归调用方会话的 manager
   * 启停。公共层贡献 user scope settings 解析的 CustomModelProvider；产品子类
   * 覆写时追加自己的 provider。
   *
   * 日本語
   * セッション単位でモデルプロバイダー（provider）を提供するフック。呼ぶたびに新しいインスタンス群を作り、
   * その起動・停止は呼び出し元セッションのマネージャーが管理する。共通層は User スコープの設定を解析した
   * CustomModelProvider を提供し、製品側のサブクラスはオーバーライドして独自のプロバイダーを追加する。
   */
  protected createModelProviders(): readonly ModelProvider[] {
    return createPublicProviders(
      this.settingsService,
      this.modelTransportManager!.get(),
      this.input.settings.merged.security?.auth?.selectedType,
      this.input.settings.merged.security?.auth?.qoderRegion,
    );
  }
  /** 会话装配点的取用面：只交出工厂，实例在会话 Config 构造时才建。 */
  // セッションを組み立てる側に渡す窓口。ファクトリー（生成関数）だけを渡し、実インスタンスはセッションの Config 構築時に初めて作る。
  getModelProviderFactory(): NonNullable<
    ConfigParameters['modelProviderFactory']
  > {
    return () => this.createModelProviders();
  }

  // 【補足】ThreadManager を（未作成なら）作る。create ではプラグイン・MCP・イベントバスの準備完了を待って構築し、
  // init でランタイムを初期化する。AbortSignal.any で「起動キャンセル」と「この資源の dispose」の
  // どちらでも中断できるようにしている。
  private startThreadManager(): AsyncInitializer<ThreadManager> {
    this.assertStarting();
    return (this.threadManager ??= new AsyncInitializer({
      create: async () => {
        await this.appPlugins!.whenReady();
        await this.mcpManager!.whenReady();
        await this.queryEventRuntime!.whenReady();
        this.assertStarting();
        return new ThreadManager({
          resourceService: this.resources!.get(),
          pluginManagerFactory: this.pluginManagerFactory,
          getManagedResourcesProvider: () => this.getManagedResourcesProvider(),
          settingsService: this.settingsService,
          modelProviderFactory: this.getModelProviderFactory(),
          permissionManager: this.permissionManager!.get(),
          modelTransportManager: this.modelTransportManager!.get(),
          customProviderManager: this.customProviderManager!.get(),
          mcpManager: this.mcpManager!.get(),
          queryEventRuntime: this.queryEventRuntime!.get(),
        });
      },
      init: (manager, signal) =>
        manager.initializeRuntime({
          builtinPlugins: this.appPlugins!.get(),
          signal: AbortSignal.any([this.signal, signal]),
        }),
      dispose: (manager) => manager.shutdown(),
    }));
  }

  /** Headless 会话由 Framework 在 init 时创建；产品子类替换会话实现。 */
  // ヘッドレスのセッションは Framework が init 時に作る。製品側のサブクラスはセッションの実装を差し替えられる。
  protected async createSession(
    threadManager: ThreadManager,
  ): Promise<HeadlessSession> {
    const { HeadlessSession } = await import('../headless/headlessSession.js');
    return new HeadlessSession({
      settings: this.input.settings,
      cliArgs: this.input.argv,
      threadManager,
      workspaceRoot: this.input.workspaceRoot ?? process.cwd(),
      inheritedWorktreeRequest: this.input.inheritedWorktreeRequest,
    });
  }

  // 【補足】startup/options/headless.ts から呼ばれる。ThreadManager のランタイム初期化完了まで待ってから
  // セッションを返すので、呼び出し側はすぐにプロンプトを実行できる。
  async getHeadlessSession(): Promise<HeadlessSession> {
    if (!this.headlessSession) {
      throw new Error('Headless session is not initialized');
    }
    await this.threadManager!.whenReady();
    return this.headlessSession.get();
  }
  protected createAppPlugins(): readonly AppPlugin[] {
    return [new QwenInstallationPlugin(), new AuthPlugin()];
  }
  protected isLocalSession(): boolean {
    return false;
  }
  // 【補足】アプリプラグイン（インストール管理 QwenInstallationPlugin、認証 AuthPlugin など）の登録表を作る。
  // getLaunchSetting は --settings フラグで渡された原本の設定、isSettingSourceAllowed は
  // --setting-sources の許可判定、runtime.getSetting は指定ワークスペースの設定解決をプラグインに提供する。
  protected startPlugins(): void {
    this.appPlugins ??= new AsyncInitializer({
      create: async () => {
        const registry = new AppPluginRegistry(this.createAppPlugins(), {
          signal: this.signal,
          mode: 'headless',
          localSession: this.isLocalSession(),
          getLaunchSetting: (section) =>
            (
              this.input.settings.flag.originalSettings as
                | Record<string, unknown>
                | undefined
            )?.[section],
          isSettingSourceAllowed: (source) =>
            this.input.argv.settingSources?.includes(source) ?? true,
          runtime: {
            prepare: (path) => this.prepareCommandWorkspace(path),
            getSetting: async (path, section) =>
              (
                this.settingsService.resolve(getSettingsResolveOptions(path))
                  .merged as unknown as Record<string, unknown>
              )[section],
          },
        });
        return initializePlugins(registry, this.signal);
      },
      dispose: (registry) => registry.dispose(),
    });
  }
  protected async prepareCommandWorkspace(_path: string): Promise<void> {
    this.assertStarting();
  }
  // 【補足】i18n とグローバルな ConfigService をインストールし、ConfigService の初期化を待たずに開始する
  // （失敗は whenConfigReady() を待つ側で扱う）。
  protected startConfigService(): void {
    this.startI18nService();
    installConfigService(this.configService!.get());
    void this.whenConfigReady().catch(() => {});
  }
  // 【補足】raceWithAbortSignal は「Promise の完了」と「中断シグナル」の早い方で決着させる。
  // 起動がキャンセルされたら、ConfigService の初期化完了を待たずに拒否される。
  whenConfigReady(): Promise<void> {
    return raceWithAbortSignal(
      Promise.all([
        initializeConfigService(),
      ]).then(() => undefined),
      this.signal,
    );
  }
  protected createMcpManager(): McpManager {
    const settings = createMcpManagerSettings(this.input.settings);
    return createDefaultFrameworkMcpManager(
      this.resources!.get(),
      settings.clientVersion,
      this.input.argv.debug === true,
      settings.sanitizationConfig,
    );
  }
  // Commands such as remote-control request MCP only when they actually use it.
  // remote-control などのコマンドは、実際に使うときだけ MCP を要求する。
  startMcp(): AsyncInitializer<McpManager> {
    this.assertStarting();
    return (this.mcpManager ??= new AsyncInitializer({
      create: async () => {
        await this.resources!.whenReady();
        await this.appPlugins!.whenReady();
        this.assertStarting();
        const manager = this.createMcpManager();
        return initializeMcp(manager, {
          userServers: collectUserMcpRegistrations(this.input.settings),
          signal: this.signal,
        });
      },
      dispose: (manager) => manager.dispose(),
    }));
  }
  // 【補足】破棄済み、または起動キャンセル（signal が abort 済み）なら例外を投げる。
  // 非同期処理の各 await の後に呼び、破棄と初期化が競合したときに古い処理を続行しないためのガード。
  protected assertStarting(): void {
    if (this.disposed) throw new Error('Framework is disposed');
    this.signal.throwIfAborted();
  }
  // 【補足】終了処理。disposed を先に立てて新たな初期化を止め、進行中の初期化（成功・失敗問わず）の
  // 終了を待ってから、リソース → 実行環境の準備（Windows シェル準備・フック差し替え）の順に片付ける。
  // disposal に Promise を保持するので、多重に呼んでも片付けは 1 回だけ。
  dispose(): Promise<void> {
    this.disposed = true;
    this.disposal ??= Promise.resolve().then(async () => {
      await this.initialization?.catch(() => {});
      await disposeInOrder([
        () => this.disposeResources(),
        () => this.disposeRuntimePreparation(),
      ]);
    });
    void this.disposal.catch(() => {});
    return this.disposal;
  }
  // 【補足】依存する側から順に（生成とほぼ逆順に）破棄する。disposeInOrder は途中で失敗しても
  // 残りをすべて試み、最後に失敗をまとめて AggregateError で投げる（resourceInitialization.ts）。
  protected disposeResources(): Promise<void> {
    return disposeInOrder([
      () => this.headlessSession?.dispose(),
      () => this.threadManager?.dispose(),
      () => this.mcpManager?.dispose(),
      () => this.appPlugins?.dispose(),
      () => this.permissionManager?.dispose(),
      () => this.i18nService?.dispose(),
      () => this.configService?.dispose(),
      () => this.customProviderManager?.dispose(),
      () => this.modelTransportManager?.dispose(),
      () => this.resources?.dispose(),
      () => this.proxyInstance?.dispose(),
      () => this.queryEventRuntime?.dispose(),
    ]);
  }
}
