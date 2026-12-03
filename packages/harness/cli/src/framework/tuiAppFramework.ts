/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createElement } from 'react';

import { CLI_DISPLAY_NAME } from '../brand.js';
import { AsyncInitializer } from './asyncInitializer.js';
import { AppFramework, type FrameworkInitInput } from './appFramework.js';
import { ResourceService, type SettingsService } from '@qwen-code/resource';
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
  createQueryEventBus,
  PermissionManager,
  type ConfigParameters,
  type ConfigService,
  type ModelProvider,
  type ModelTransport,
  type McpManager,
  type QueryEventRuntime,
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
import {
  createPublicTransports,
  createPublicProviders,
  disposeInOrder,
  initializeResources,
  initializePlugins,
  initializeMcp,
} from './resourceInitialization.js';
import { PeersPlugin } from '../app-plugins/peersPlugin.js';
import type { LocalSessionHandle } from '../session/localSession.js';
import { AppContainer } from '../ui/AppContainer.js';
import { registerCliUiMessages } from '../ui/i18n/register.js';
import type { AppContainerComponent } from '../ui/AppContainerProps.js';
import { createAuthGate } from '../ui/auth/authGate.js';

// 【補足】このファイルの役割: 対話型 TUI（端末 UI、Ink/React で描画）モードの実行フレームワーク。
// 設定・リソース・i18n・権限・プラグイン・MCP・モデル通信など、TUI セッションが必要とする共通サービスを
// AsyncInitializer（非同期の生成・初期化・破棄の管理、asyncInitializer.ts）で順に起動し、dispose() で逆順に止める。
// 生成元は startup/frameworkFactory.ts（mode が tui のとき `new TuiAppFramework(...)`）。
// 公開 API として framework.ts から再公開され、商用製品はこれを継承して create* 系の protected メソッド
// （createModelTransports / createModelProviders / createAppPlugins / createConfigService 等）を上書きし、
// 独自のプロバイダーや認証・プラグインを差し込む（テンプレートメソッドパターン）。
export class TuiAppFramework extends AppFramework {
  // 【補足】`as const` で型を string ではなくリテラル型 'tui' に固定する（判別可能なユニオンの判別子として使う）。
  readonly mode = 'tui' as const;
  readonly displayName: string = CLI_DISPLAY_NAME;
  /** Open-build session gate; commercial frameworks override the container. */
  // 公開ビルドのセッション開始条件。商用フレームワークはコンテナーを差し替える。
  private readonly sessionGate = createAuthGate();
  // 【補足】以下は各サービスの遅延初期化の入れ物。`?` 付きなのは init() で初めて作られるため。
  // `this.x ??= new AsyncInitializer(...)` で「未作成のときだけ作る」ので、init() を複数回呼んでも二重生成しない。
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
  /** The UI owns this session. A product can borrow it until the returned cleanup. */
  // このセッションの所有者は UI。製品側は、返された後片付けを実行するまで借りて使える。
  bindLocalSession(_session: LocalSessionHandle): () => void {
    return () => {};
  }

  // 【補足】TUI のルートコンポーネントを返す。AppContainer に認証ゲート（SessionGate）を props として注入した
  // 関数コンポーネントを作る（createElement は JSX を使わずに React 要素を作る関数）。
  getAppContainer(): AppContainerComponent {
    const SessionGate = this.sessionGate;
    return (props) => createElement(AppContainer, { ...props, SessionGate });
  }

  // 【補足】フレームワークの初期化を開始し、その Promise を返す（1 回だけ実行、2 回目以降は同じ Promise）。
  // `void this.initialization.catch(() => {})` は、誰も待っていなくても未処理の拒否（unhandled rejection）として
  // プロセスが落ちないようにするための定型句。呼び出し元は返り値の Promise でエラーを受け取れる。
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
  // 【補足】初期化の本体。各段階の間で assertStarting() を呼び、途中で dispose や中断があれば即座に止める。
  // 順序: リソース準備 → i18n → プラグイン起動（非同期で進行）→ 権限マネージャー → クエリイベント基盤
  //       → プラグインのツールチェッカーを権限マネージャーに登録（プラグイン準備完了後）→ 設定サービス → MCP。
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
        for (const [
          toolName,
          checker,
        ] of this.appPlugins!.get().getToolCheckers()) {
          permissionManager.registerChecker(toolName, checker);
        }
      })
      .catch(() => {});
    this.startConfigService();
    this.startMcp();
  }
  // 【補足】基礎リソースを順に準備する: プロキシ・リソースサービス（--bare でなければユーザーのスキル・エージェント等を先読み）
  // → モデル通信（transport）マネージャー → 独自プロバイダーマネージャー → 設定サービス。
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
          !this.input.argv.bare,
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
    this.registerI18nCatalogs(this.i18nService.get());
  }
  protected createResourceService(): ResourceService {
    return new ResourceService();
  }
  getI18nService(): I18nService {
    return this.i18nService!.get();
  }
  protected registerI18nCatalogs(service: I18nService): void {
    registerCliUiMessages(service);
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
   * セッション単位のプロバイダー（モデル提供元）を提供するフック。呼ぶたびに新しいインスタンス群を作り、
   * その起動・停止は呼び出し元セッションのマネージャーが受け持つ。共通層は user スコープの設定から解析した
   * CustomModelProvider を提供し、製品のサブクラスは上書きして自分のプロバイダーを追加する。
   */
  protected createModelProviders(): readonly ModelProvider[] {
    return createPublicProviders(
      this.settingsService,
      this.modelTransportManager!.get(),
      this.input.settings.merged.security?.auth?.selectedType,
      this.input.settings.merged.security?.auth?.qoderRegion,
    );
  }
  /** 会话装配点的取用面：只交出工厂，实例在会话 Config 构造时才建。 （セッション組み立て時の取得口。渡すのはファクトリー関数だけで、インスタンスはセッションの Config 生成時に初めて作られる） */
  getModelProviderFactory(): NonNullable<
    ConfigParameters['modelProviderFactory']
  > {
    return () => this.createModelProviders();
  }
  protected createAppPlugins(): readonly AppPlugin[] {
    return [
      new QwenInstallationPlugin(this.input.workspaceRoot ?? process.cwd()),
      new AuthPlugin(),
    ];
  }
  protected isLocalSession(): boolean {
    return true;
  }
  // 【補足】アプリプラグインの登録簿（AppPluginRegistry）を非同期に作り始める（ここでは待たない）。
  // PeersPlugin は常に先頭に入り、その後に createAppPlugins() の製品プラグインが続く。
  // getLaunchSetting は起動時フラグ設定、isSettingSourceAllowed は --setting-sources の許可判定、
  // runtime.getSetting は任意パスの設定解決をプラグインに提供する。
  protected startPlugins(): void {
    this.appPlugins ??= new AsyncInitializer({
      create: async () => {
        const registry = new AppPluginRegistry(
          [new PeersPlugin(), ...this.createAppPlugins()],
          {
            signal: this.signal,
            mode: 'interactive',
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
          },
        );
        return initializePlugins(registry, this.signal);
      },
      dispose: (registry) => registry.dispose(),
    });
  }
  protected async prepareCommandWorkspace(_path: string): Promise<void> {
    this.assertStarting();
  }
  // 【補足】i18n と設定サービスをグローバルに導入（install）し、設定サービスの初期化を開始する。
  protected startConfigService(): void {
    this.startI18nService();
    installConfigService(this.configService!.get());
    void this.whenConfigReady().catch(() => {});
  }
  // 【補足】設定サービスの初期化完了を待つ。raceWithAbortSignal により、中断シグナルが先に来たらそちらで拒否される。
  whenConfigReady(): Promise<void> {
    return raceWithAbortSignal(
      Promise.all([initializeConfigService()]).then(() => undefined),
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
  // 【補足】破棄済みまたは中断済みなら例外を投げる。初期化の各段階で呼び、無駄な処理や破棄後の生成を防ぐ。
  protected assertStarting(): void {
    if (this.disposed) throw new Error('Framework is disposed');
    this.signal.throwIfAborted();
  }
  // 【補足】破棄処理（冪等）。進行中の初期化が終わる（失敗も含む）のを待ってから、資源を決められた順に破棄する。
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
  // 【補足】disposeInOrder は配列の順に 1 つずつ破棄する（1 つ失敗しても残りを続け、最後に AggregateError で報告）。
  // 利用する側（MCP・プラグイン）から先に止め、土台（リソース・プロキシ）を後に止める。
  protected disposeResources(): Promise<void> {
    return disposeInOrder([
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
