/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Keep this entry lightweight: importing the CLI must not start it or load Core.
// このエントリーは軽量に保つこと: CLI を import しただけで起動したり Core を読み込んだりしてはならない。
// 【補足】このファイルの役割: `@qwen-code/cli` パッケージのルートエントリー（package.json の exports "."）。
// 製品ホスト（商用版など）はここから runCli() を呼んで CLI を起動し、AppPlugin 型やスラッシュコマンド型を使う。
// Core（@qwen-code/core）は読み込みが重いため、Core に依存する機能はすべて `await import(...)` の
// 動的 import でラップした async 関数として公開し、実際に呼ばれた時点で初めて読み込む（遅延読み込み）。
// `export type * from` は型だけをまとめて再公開する構文で、実行時コードには影響しない。
// 公開版の実行エントリーは bin.ts、ACP/headless などモード別の拡張面は acp.ts / headless.ts 等のサブパスにある。
export { runCli } from './src/startup/runCli.js';
export { runWorkerCli } from './src/worker/workerRuntime.js';
export {
  createInsightsCommand,
  insightsCommand,
  type InsightsCommandOptions,
} from './src/ui/commands/insightsCommand.js';
export type { CliOptions } from './src/startup/runCli.js';
export type {
  AppFramework,
  FrameworkInitInput,
  FrameworkMode,
} from './src/framework/appFramework.js';
export type { CliFrameworkFactory } from './src/startup/frameworkFactory.js';
export type * from './src/app-plugins/types.js';

export { CommandKind } from './src/ui/commands/types.js';
export type {
  SlashCommand,
  CommandContext,
  SlashCommandActionReturn,
  LocalCommandResultReturn,
} from './src/ui/commands/types.js';
export { getUiLocale, onUiLocaleChange } from './src/ui/i18n/uiLocaleState.js';
export {
  onUpdateSuccess,
  updateEventEmitter,
} from './src/utils/updateEventEmitter.js';

/**
 * Settings helpers for product commands that also run outside the TUI, loaded
 * on demand so the package root stays free of Core.
 *
 * 日本語
 * TUI 外でも動く製品コマンド向けの設定ヘルパー。パッケージルートが Core を読み込まないよう、必要時に読み込む。
 * 【補足】Promise.all で 3 つのモジュールを並列に動的 import し、分割代入（destructuring）で必要な export だけを取り出す。
 * 戻り値の型は明示していないが、TS が return 文から推論する（Java と異なり戻り値型の省略が可能）。
 */
export async function loadCliRuntimeHelpers() {
  const [
    { persistentState },
    { SettingScope, setProcessOnlyEnvironmentVariables },
    { AppFramework },
  ] = await Promise.all([
    import('./src/utils/persistentState.js'),
    import('./src/config/settings.js'),
    import('./src/framework/appFramework.js'),
  ]);
  return {
    persistentState,
    SettingScope,
    setProcessOnlyEnvironmentVariables,
    AppFramework,
  };
}

/** Reuse the shared text input reader without loading Core at package import. （パッケージ import 時に Core を読み込まずに、共有の標準入力読み取り処理を再利用する） */
export async function readStdin(): Promise<string> {
  const { readStdin: read } = await import('./src/utils/readStdin.js');
  return read();
}

/** Preserve the CLI's standard error result format for product commands. （製品コマンドでも CLI 標準のエラー結果フォーマットを維持する） */
// 【補足】`Parameters<typeof import('...').fn>` は「その関数の引数の型をタプルとして取り出す」ユーティリティ型。
// これにより実体を静的 import せずに、元の関数と同じシグネチャ（引数）を型安全に転送できる。
export async function buildErrorResultMessage(
  ...args: Parameters<
    typeof import('./src/utils/errors.js').buildErrorResultMessage
  >
) {
  const { buildErrorResultMessage: build } = await import(
    './src/utils/errors.js'
  );
  return build(...args);
}

/** Reuse the existing artifact registry and state format during host recovery.
 * Keep these Core-backed modules out of the lightweight package entry.
 *
 * 日本語
 * ホストの復旧（セッション再開）時に、既存のアーティファクトレジストリと状態フォーマットを再利用する。
 * Core に依存するこれらのモジュールは軽量なパッケージエントリーから外しておく。
 */
export async function loadSessionArtifactHelpers() {
  const [registry, state, persistence, parser] = await Promise.all([
    import('./src/session/artifacts/artifactRegistry.js'),
    import('./src/session/artifacts/artifactRegistryState.js'),
    import('./src/session/artifacts/artifactRegistryStore.js'),
    import('./src/session/artifacts/sdkArtifactResolver.js'),
  ]);
  return {
    ArtifactRegistry: registry.ArtifactRegistry,
    serializeArtifactRegistryState: state.serializeArtifactRegistryState,
    SessionStateArtifactRegistryPersistence:
      persistence.SessionStateArtifactRegistryPersistence,
    parseResolveSessionArtifactsResponse:
      parser.parseResolveSessionArtifactsResponse,
  };
}

/** Project the session model catalog on demand. （セッションで使えるモデル一覧を必要時に表示用の形へ変換する） */
export async function projectSessionListedModels(
  models: readonly import('@qwen-code/core').Model[],
): Promise<import('./src/session/sessionModels.js').SessionModelInfo[]> {
  const { projectSessionListedModels: project } = await import(
    './src/session/buildSessionModelList.js'
  );
  return project(models);
}

/** Read the shared session permission policy without loading it at CLI import time. （共有のセッション権限ポリシーを、CLI の import 時ではなく呼び出し時に読み込んで参照する） */
export async function computeAvailablePermissionModes(): Promise<
  import('./src/session/permissionMode.js').SdkPermissionMode[]
> {
  const { computeAvailablePermissionModes: compute } = await import(
    './src/session/permissionMode.js'
  );
  return compute();
}

// 【補足】作業ディレクトリ cwd の現在の Git ブランチ名を取得する（会話記録 transcript のメタデータ用）。
export async function getTranscriptGitBranch(cwd: string): Promise<string> {
  const { getTranscriptGitBranch: getBranch } = await import(
    './src/utils/transcriptMetadata.js'
  );
  return getBranch(cwd);
}

// Load the plugin lifecycle only when executing a terminal action.
// ターミナルコマンドのアクションを実行するときにだけ、プラグインのライフサイクル処理を読み込む。
export async function runTerminalCommand(
  ...args: Parameters<
    typeof import('./src/app-plugins/commands.js').runTerminalCommand
  >
): Promise<void> {
  const { runTerminalCommand: execute } = await import(
    './src/app-plugins/commands.js'
  );
  return execute(...args);
}

/** Start an attached terminal command's framework without running an action. （アクションは実行せず、紐づくターミナルコマンドのフレームワークだけを起動する） */
export async function startTerminalCommand(
  ...args: Parameters<
    typeof import('./src/app-plugins/commands.js').startTerminalCommand
  >
): ReturnType<
  typeof import('./src/app-plugins/commands.js').startTerminalCommand
> {
  const { startTerminalCommand: start } = await import(
    './src/app-plugins/commands.js'
  );
  return start(...args);
}

/** Exit through the host cleanup pipeline so cleanup and hooks still run. （ホストの後始末パイプライン経由で終了し、クリーンアップやフックが確実に実行されるようにする） */
export async function exitCli(
  ...args: Parameters<typeof import('./src/utils/exitCli.js').exitCli>
): Promise<void> {
  const { exitCli: exit } = await import('./src/utils/exitCli.js');
  return exit(...args);
}

// Native terminal commands share the host's Commander classes and error identity.
// ネイティブのターミナルコマンドは、ホストと同じ Commander のクラスとエラーの同一性を共有する。
// 【補足】製品側が別インスタンスの commander を読み込むと `instanceof CommanderError` 等の判定が
// 一致しなくなるため、ホストが使っている同じクラスを再公開している。
export { Command, Option } from '@commander-js/extra-typings';
export type { CommandUnknownOpts } from '@commander-js/extra-typings';

// 【補足】起動時に表示するウェルカムヘッダー（React コンポーネント）の props 型と、コンポーネント型。
// `import('react').ComponentType<...>` は型位置での import（型だけを参照し、実行時に react を読み込まない）。
export type { CliWelcomeHeaderProps } from './src/ui/components/WelcomeHeaderProps.js';
export type CliWelcomeHeader = import('react').ComponentType<
  import('./src/ui/components/WelcomeHeaderProps.js').CliWelcomeHeaderProps
>;
