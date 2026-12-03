/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI の起動モード（TUI / ヘッドレス / SDK / ACP / デーモン /
// リモートワーカー / サブコマンド）ごとの「Framework」クラスの共通基底クラス。
// Framework は、そのモードで必要なリソース（設定サービス、MCP、認証、i18n など）の
// 生成・初期化・破棄の順序を管理する、いわばアプリケーションのライフサイクル管理者。
// 派生クラス: framework/tuiAppFramework.ts・headlessAppFramework.ts・sdkAppFramework.ts・
// acpAppFramework.ts・daemonAppFramework.ts・remoteWorkerAppFramework.ts・commandAppFramework.ts。
// startup/frameworkFactory.ts の createFramework() が FrameworkMode に応じて動的 import で生成する。

import {
  createDefaultPluginManager,
  prepareWindowsEnvironment,
  HookSystem,
  GoalManager,
  type GoalStorage,
  setShellIfWindows,
  startupProfiler,
  traceStartupStepAsync,
  type Config,
  type HookRunner,
  type PluginManager,
  type PluginManagerFactory,
  type PluginManagerHost,
} from '@qwen-code/core';
import type { SettingsService } from '@qwen-code/resource';
import type { SessionHandle, SessionSettings } from '../session/session.js';
import type { CliArgs } from '../config/config.js';
import type { LoadedSettings } from '../config/settings.js';
import type { WorktreeStartupRequest } from '../utils/worktreeStartupRequest.js';
import {
  setCliSettingsServiceFactory,
  type SettingsServiceFactory,
} from '../config/createCliSettingsService.js';

/** Each entry owns its resource preparation and shutdown order. */
// 各エントリーが自分のリソースの準備と終了順序を管理する。
// 【補足】abstract class は Java の抽象クラスと同じく直接 new できない。init()/dispose() と
// settingsService を派生クラスが必ず実装する。
export abstract class AppFramework {
  /** Install product Settings before the entry creates its first service. */
  // 各エントリーが最初のサービスを作る前に、製品の Settings を組み込む。
  static setSettingsServiceFactory(
    factory: SettingsServiceFactory,
  ): () => void {
    return setCliSettingsServiceFactory(factory);
  }

  /** The entry's Settings；进程级权限管理器从它读规则与设置。 */
  // エントリーの Settings。
  // プロセス単位の権限マネージャーが、ここからルールと設定を読み取る。
  abstract readonly settingsService: SettingsService;

  private stopBackgroundPreparation?: () => Promise<void>;
  private restoreHookRunner?: () => void;
  private restoreGoalManager?: () => void;

  /** Registers background work; products may override the download sources. */
  // バックグラウンド処理を登録する。製品側でダウンロード元を差し替えられる。
  protected readonly prepareEnvironment: (
    signal: AbortSignal,
  ) => Promise<() => Promise<void>> = (signal) =>
    prepareWindowsEnvironment(signal);

  // 【補足】派生クラスの init() から呼ばれる共通の初期化。
  // 1. 製品が渡したファクトリーで GoalManager / HookRunner の生成方法を差し替える
  //    （setFactory は元に戻す関数を返すので、dispose 時に restore* で復元する）
  // 2. Windows 以外、または --bare 指定なら、そのまま派生クラスの initialize を実行
  // 3. Windows ではシェル（Git Bash 等）の準備を済ませてから initialize を実行
  // 引数の `{ argv, createHookRunner, createGoalManager }` は分割代入（オブジェクトから必要なプロパティだけ取り出す）。
  protected initializeRuntime(
    signal: AbortSignal,
    { argv, createHookRunner, createGoalManager }: FrameworkInitInput,
    initialize: () => Promise<void>,
  ): Promise<void> {
    if (createGoalManager) {
      this.restoreGoalManager = GoalManager.setFactory(createGoalManager);
    }
    if (createHookRunner) {
      this.restoreHookRunner = HookSystem.setRunnerFactory(createHookRunner);
    }
    if (process.platform !== 'win32' || argv.bare) return initialize();
    return this.prepareWindowsShell(signal).then(initialize);
  }

  private async prepareWindowsShell(signal: AbortSignal): Promise<void> {
    const setupShell = startupProfiler.start('setup_shell');
    try {
      await traceStartupStepAsync('framework.setup_shell', async () => {
        this.stopBackgroundPreparation = await this.prepareEnvironment(signal);
        // 【補足】準備中に起動がキャンセル（Ctrl+C 等）されていたら、ここで例外を投げて中断する。
        signal.throwIfAborted();
        await setShellIfWindows();
      });
    } finally {
      setupShell?.end();
    }
  }

  protected async disposeRuntimePreparation(): Promise<void> {
    try {
      await this.stopBackgroundPreparation?.();
    } finally {
      this.restoreHookRunner?.();
      this.restoreGoalManager?.();
    }
  }

  async getManagedResourcesProvider(): Promise<
    import('@qwen-code/core').ManagedResourcesProvider | undefined
  > {
    return undefined;
  }

  // 【補足】プラグインマネージャーの生成関数。アロー関数で this を束縛しておくので、
  // メソッド参照として他へ渡しても this が失われない（JS では通常のメソッドを切り出すと this が外れる）。
  // 派生クラスは createPluginManager() をオーバーライドして独自実装に差し替えられる。
  readonly pluginManagerFactory: PluginManagerFactory = (host) =>
    this.createPluginManager(host);

  createPluginManager(host: PluginManagerHost): PluginManager {
    return createDefaultPluginManager(host);
  }

  abstract init(): Promise<void>;
  abstract dispose(): Promise<void>;
  /** Product handoff only. Ordinary local TUI keeps its existing creation path. */
  // 製品側に引き渡す場合専用。通常のローカル TUI は従来の生成処理を使う。
  async prepareSession(
    _fallbackSettings: SessionSettings,
  ): Promise<SessionHandle | undefined> {
    return undefined;
  }
}

export interface FrameworkInitInput {
  argv: CliArgs;
  settings: LoadedSettings;
  /** Product factory for new session hook runners. */
  // 新しいセッションのフック実行器を作る製品側のファクトリー。
  createHookRunner?: (config: Config) => HookRunner;
  createGoalManager?: (storage: GoalStorage, sessionId: string) => GoalManager;
  /** 入口已确定的会话工作目录；会话打开时用它声明 cwd，不再回读入口 Config。 */
  // エントリーで確定したセッションの作業ディレクトリ。セッションを開くときにこれで cwd を宣言し、エントリーの Config を読み直さない。
  workspaceRoot?: string;
  /** 启动期继承到的 Worktree 请求；入口只做传递，由会话在 Writer 就绪后处理。 */
  // 起動時に引き継いだ Worktree の要求。エントリーは受け渡すだけで、処理はセッションが Writer の準備完了後に行う。
  inheritedWorktreeRequest?: WorktreeStartupRequest;
  /** 短操作在发起时就确定需要的节点，action 不再补启动。 */
  // 短時間で終わるコマンドは、開始時点で必要なノード（リソース）を決めておき、action 側で追加の起動をしない。
  command?: 'local' | 'resources' | 'auth' | 'client' | 'plugins';
}
// 【補足】起動モードの一覧。startup/frameworkFactory.ts の switch でこの値ごとに派生クラスを選ぶ。
export type FrameworkMode =
  | 'tui'
  | 'headless'
  | 'sdk'
  | 'acp'
  | 'daemon'
  | 'remoteWorker'
  | 'command';
