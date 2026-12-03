/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 対話モード（TUI）でセッションを再開（/resume）したとき、
// 再開対象のセッションが別プロジェクト（別ディレクトリ）に属する場合に、プロセスを再起動せず
// プロジェクト単位のオブジェクト（Config と設定）だけを作り直す。
// 主な呼び出し元:
//   - src/startup/rootCommandHandler.ts の rebuildProject コールバック（rebuildInteractiveProject を動的 import）
//   - src/ui/hooks/useSessionResume.ts / src/ui/AppContainer.tsx（needsProjectRebuild で再構築の要否を判定）
//   - src/ui/hooks/useInteractiveProject.ts（再構築の結果を React の状態として保持）
// プロセス単位の資源（モデル通信の transport、ResourceService、端末モードなど）は引き継ぎ、
// プロジェクト単位の資源（設定・フック・MCP・ストレージ）は新しい cwd で読み直すのが基本方針。
import * as path from 'node:path';
import type { Config, SessionResumeData } from '@qwen-code/core';
import { loadCliConfig, type CliArgs } from './config/config.js';
import { applyEnvironmentDefaults } from './config/cliEnvironment.js';
import { enableInteractiveConfigFeatures } from './startup/interactiveConfig.js';
import {
  clearSettingsCache,
  getSettingsResolveOptions,
  restoreLoadedEnvironment,
  type LoadedSettings,
} from './config/settings.js';
import { validateTheme } from './core/theme.js';

// 【補足】再構築の結果。interactiveCli.tsx の AppWrapper がこの 3 つを使って UI を描き直す。
export interface InteractiveProjectRuntime {
  config: Config;
  settings: LoadedSettings;
  themeError: string | null;
}

// 【補足】再構築関数の型（関数型の型エイリアス。Java なら関数型インターフェースに相当）。
// startInteractiveUI() の引数として受け取り、argv を閉じ込めたクロージャとして rootCommandHandler.ts で作られる。
export type RebuildInteractiveProject = (
  current: Config,
  data: SessionResumeData,
) => Promise<InteractiveProjectRuntime>;

// 【補足】再開対象セッションのプロジェクトルートを決める。優先順位:
//   1. worktree セッションなら元の cwd（worktreeSession.originalCwd）
//   2. セッション記録に残る originalCwd
//   3. トランスクリプト（会話記録）が属するプロジェクトルート
//   4. いずれも無ければ現在の Config のプロジェクトルート（= 再構築不要）
// `?.` はオプショナルチェーン（null/undefined なら undefined を返す）、`??` は null/undefined 時の既定値。
function getResumeResourceRoot(
  config: Config,
  data: SessionResumeData,
): string {
  return path.resolve(
    data.worktreeSession?.originalCwd ??
      data.originalCwd ??
      data.transcriptProjectRoot ??
      config.storage.getProjectRoot(),
  );
}

// 【補足】再開対象のプロジェクトルートが現在のものと異なれば true（= Config の再構築が必要）。
// path.resolve で正規化してから比較するので、末尾スラッシュ等の表記揺れは吸収される。
export function needsProjectRebuild(
  config: Config,
  data: SessionResumeData,
): boolean {
  return (
    getResumeResourceRoot(config, data) !==
    path.resolve(config.storage.getProjectRoot())
  );
}

/** 仅重建本地 TUI 的项目对象，不重跑进程启动、路由或终端初始化。 （ローカル TUI のプロジェクトオブジェクトだけを再構築する。プロセスの起動処理・ルーティング・端末の初期化はやり直さない。） */
// 【補足】処理の流れ:
//   1. 旧 Config からプロセス単位で共有すべきもの（transport、端末設定など）を退避する
//   2. 旧 Config を dispose() し、環境変数と設定キャッシュを起動時の状態に戻す
//   3. process.chdir() で新しいプロジェクトに移動し、そこの設定を読み直す
//   4. loadCliConfig() で新しい Config を作り、退避した共有資源を注入する
//   5. 失敗したら作りかけの Config を破棄し、環境を元に戻してから例外を投げ直す
// 【補足】process.chdir() は失敗時に元に戻していない点に注意（catch では cwd を復元しない）。
export async function rebuildInteractiveProject(
  current: Config,
  data: SessionResumeData,
  argv: CliArgs,
): Promise<InteractiveProjectRuntime> {
  const cwd = getResumeResourceRoot(current, data);
  // transports 挂在 framework 上而旧 Config 持有引用；dispose 前先取出供新 Config 复用。
  // transport は framework 側に属するが旧 Config が参照を持っているので、dispose する前に取り出して新しい Config で再利用する。
  const modelTransportManager = current.getModelTransportManager?.();
  const customProviderManager = current.getCustomProviderManager();
  const mcpInitializationWaitStrategy =
    current.getMcpInitializationWaitStrategy();
  // Ink 的终端模式属于进程，Resume 只重建项目对象，不切换已建立的终端协议。
  // Ink の端末モードはプロセスに属する。Resume はプロジェクトオブジェクトだけを作り直し、確立済みの端末プロトコルは切り替えない。
  const screenReader = current.getScreenReader();
  const alternateBuffer = current.getUseAlternateBuffer();
  // 终端背景属于进程级状态；重建时丢失会让 auto 主题停止轮询。
  // 端末の背景色はプロセス単位の状態。再構築で失うと auto テーマ（背景に合わせて配色を切り替える）のポーリングが止まってしまう。
  const terminalBackground = current.getTerminalBackground();
  await current.dispose();
  restoreLoadedEnvironment();
  clearSettingsCache();
  let config: Config | undefined;
  try {
    process.chdir(cwd);
    const settings = current
      .getSettingsService()
      .resolve(getSettingsResolveOptions(cwd));
    const projectArgs: CliArgs & Record<string, unknown> = { ...argv };
    // 仅撤销旧环境展开的值，显式 CLI 参数仍优先于目标项目环境。
    // 旧プロジェクトの環境変数から展開された値だけを取り消す。明示的な CLI 引数は引き続き移動先プロジェクトの環境より優先する。
    for (const name of argv.environmentOptionNames ?? []) {
      delete projectArgs[name];
    }
    // Resume 的项目目录、会话名称和身份由已选会话决定，不重新展开环境默认值。
    // Resume のプロジェクトディレクトリ・セッション名・識別子は選んだセッションで決まるので、環境変数からの既定値を再展開しない。
    // 【補足】applyEnvironmentDefaults() の第 2 引数は除外するオプション名。戻り値は「環境変数から埋めたオプション名」の一覧で、
    // 次回の再構築時に上の delete ループで取り消すために保存しておく。
    projectArgs.environmentOptionNames = applyEnvironmentDefaults(projectArgs, [
      'cwd',
      'name',
      'sessionId',
    ]);
    config = await loadCliConfig(
      settings,
      data.sessionId,
      {
        ...projectArgs,
        cwd,
        resume: undefined,
        continue: undefined,
        forkSession: undefined,
        worktree: undefined,
        name: undefined,
        screenReader,
        alternateBuffer,
      },
      {
        cwd,
        projectHooks: settings.project.settings.hooks,
        localHooks: settings.local.settings.hooks,
        userHooks: settings.user.settings.hooks,
        flagHooks: settings.flag.settings.hooks,
        mcpInitializationWaitStrategy,
        // 复用当前 Config 的进程级 ResourceService，重建后仍与同进程其他会话共享同一实例。
        // 現在の Config が持つプロセス単位の ResourceService を再利用し、再構築後も同じプロセス内の他セッションと同一インスタンスを共有する。
        resourceService: current.getResourceService(),
        managedResourcesProvider: current.getManagedResourcesProvider(),
        pluginManagerFactory: current.getPluginManagerFactory(),
        settingsService: current.getSettingsService(),
        builtinPlugins: current.getBuiltinPluginContributions(),
        builtinPluginsInitialization: current.getBuiltinPluginsInitialization(),
        // 复用装配工厂，新 Config 创建独立 provider、偏好存储和主模型锚点。
        // 組み立て用ファクトリーは再利用し、新しい Config は独自の provider・設定保存先・メインモデルの基準点を作る。
        // 【補足】末尾の `!` は非 null アサーション（TypeScript に「null ではない」と伝えるだけで実行時チェックはない）。
        modelProviderFactory: current.getModelProviderFactory(),
        permissionManager: current.getProcessPermissionManager()!,
        modelTransportManager,
        customProviderManager,
      },
    );
    config.setTerminalBackground(terminalBackground);
    config.queryEventRuntime = current.queryEventRuntime;
    await config.storage.initialize();
    await enableInteractiveConfigFeatures(config, { localSession: true });
    const themeError = validateTheme(settings);
    // 完整初始化仍由挂载后的 TUI 执行，此时权限队列和错误展示已经可用。
    // 完全な初期化はマウント後の TUI が行う。その時点では権限キューとエラー表示がすでに使える状態になっている。
    return { config, settings, themeError };
  } catch (error) {
    try {
      await config?.dispose();
    } finally {
      restoreLoadedEnvironment();
      clearSettingsCache();
    }
    throw error;
  }
}
