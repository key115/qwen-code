/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen Code の「拡張機能（extension）」管理の中心クラス ExtensionManager を定義する。
// 拡張機能は MCP サーバー・コンテキストファイル（QWEN.md 等）・スラッシュコマンド・スキル・サブエージェント・
// ワークフロー・フック・チャネルなどを 1 パッケージにまとめたもので、このクラスが次の処理を担う:
//  - インストール/更新/アンインストール（git clone・GitHub Release・アーカイブ URL・npm・ローカルパス・
//    Gemini/Claude 形式からの変換）。ステージング → commit/dispose の 2 段階で安全に切り替える。
//  - 有効/無効（enablement）とワークスペースごとの有効化（activation）の管理（ExtensionStore と連携）。
//  - インストール済み拡張機能の読み込みとキャッシュ（loadExtension / refreshCache）。
//  - お気に入り・スコープ・マーケットプレイス（ソース登録）などの UI 向け補助機能。
// 主な生成元: packages/core/src/config/config.ts（Config 初期化時）、packages/cli/src/commands/extensions/*.ts
// （`qwen extensions install/uninstall/...` コマンド）、packages/cli/src/serve/routes/workspace-extensions-controller.ts、
// packages/cli/src/acp-integration/acpAgent.ts。
// 関連ファイル: extension-store.ts（永続化と世代管理）、extensionSettings.ts（設定値）、
// extensionPreferences.ts（お気に入り等）、extension-converter.ts（他形式からの変換）、github.ts / npm.ts（取得）。

import type {
  MCPServerConfig,
  ExtensionInstallMetadata,
} from '../config/config.js';
import { Config } from '../config/config.js';
import { validateSkillName, type SkillConfig } from '../skills/types.js';
import type { SubagentConfig, SubagentError } from '../subagents/types.js';
import type { ClaudeMarketplaceConfig } from './claude-converter.js';
import type { HookEventName, HookDefinition } from '../hooks/types.js';
import { Storage } from '../config/storage.js';
import {
  logExtensionEnable,
  logExtensionInstallEvent,
  logExtensionUninstall,
  logExtensionDisable,
} from '../telemetry/loggers.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { getErrorMessage } from '../utils/errors.js';
import { getExtensionContextFileNames } from './context-files.js';
import {
  EXTENSIONS_CONFIG_FILENAME,
  EXTENSION_SETTINGS_FILENAME,
  INSTALL_METADATA_FILENAME,
  recursivelyHydrateStrings,
  substituteHookVariables,
  performVariableReplacement,
  replacePluginRootInMarkdown,
} from './variables.js';
import { resolveEnvVarsInObject } from '../utils/envVarResolver.js';
import { normalizeProxyUrl } from '../utils/proxyUtils.js';
import {
  checkForExtensionUpdate,
  cloneFromGit,
  downloadFromArchiveUrl,
  downloadFromGitHubRelease,
  downloadPublicGitHubArchiveFallback,
  extractArchiveFile,
  isSupportedArchivePath,
  parseGitHubRepoForReleases,
  shouldUsePublicGitHubArchiveFallback,
} from './github.js';
import { assertDirectorySymlinksAreSafe } from './archive-safety.js';
import { downloadFromNpmRegistry } from './npm.js';
import { redactUrlCredentials } from './redaction.js';
import type { LoadExtensionContext } from './variableSchema.js';
import { Override, type AllExtensionsEnablementConfig } from './override.js';
import {
  ExtensionPreferencesStore,
  type ExtensionScope,
} from './extensionPreferences.js';
import {
  SourceRegistryStore,
  discoverPlugins,
  parseExtensionSourceType,
  type ExtensionSource,
  type DiscoveredPlugin,
} from './sourceRegistry.js';
import {
  InsecureArchiveUrlError,
  loadMarketplaceConfigFromSource,
  resolveExistingLocalExtensionSource,
  parseInstallSource,
} from './marketplace.js';
import { convertCompatibleExtension } from './extension-converter.js';
import { glob } from 'glob';
import { createHash, randomBytes } from 'node:crypto';
import { ExtensionStorage } from './storage.js';
import {
  resolveExtensionConfigLocale,
  type RawExtensionConfig,
  type LocalizableString,
} from './i18n.js';
import {
  getEnvContents,
  maybePromptForSettings,
  promptForSetting,
  type PreparedExtensionSettingsMutation,
  validateExtensionSettingEnvVars,
} from './extensionSettings.js';
import type {
  ExtensionSetting,
  ResolvedExtensionSetting,
} from './extensionSettings.js';
import type {
  ExtensionOriginSource,
  TelemetrySettings,
} from '../config/config.js';
import { logExtensionUpdateEvent } from '../telemetry/loggers.js';
import {
  ExtensionDisableEvent,
  ExtensionEnableEvent,
  ExtensionInstallEvent,
  ExtensionUninstallEvent,
  ExtensionUpdateEvent,
} from '../telemetry/types.js';
import { loadSkillsFromDir } from '../skills/skill-load.js';
import { loadSubagentFromDir } from '../subagents/subagent-manager.js';
import {
  loadExtensionWorkflows,
  type ExtensionWorkflowDefinition,
} from '../agents/runtime/workflow-extension.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { refreshExtensionRuntime } from './extension-runtime-refresh.js';
import {
  ExtensionStore,
  ExtensionStoreInUseError,
  type ExtensionActivation,
  type ExtensionActivationResult,
  type ExtensionIdentity,
  type ExtensionStoreSnapshot,
  type InitialExtensionActivation,
  type WorkspaceActivation,
} from './extension-store.js';
import {
  AGENT_PLUGIN_MANIFEST,
  getAgentPluginSchemaStatus,
  loadAgentPluginManifest,
  loadAgentPluginMcpServers,
  loadAgentPluginSkills,
} from './agent-plugins-v1/index.js';
import { resolveContainedExistingPath } from './agent-plugins-v1/paths.js';
import {
  prepareStoredGitCredential,
  prepareStoredGitCredentialDeletion,
  removeGitCredentialSelector,
  resolveStoredGitCredential,
  writeGitCredentialSelector,
  type ExtensionGitCredential,
  type ExtensionGitCredentialSelector,
  type PreparedStoredGitCredential,
} from './extension-git-credentials.js';
import type { TokenStorageType } from '../mcp/token-storage/types.js';

const debugLogger = createDebugLogger('EXTENSIONS');

// 【補足】拡張機能パッケージの形式。'qwen' は qwen-extension.json を持つ従来形式、
// 'agent-plugins-v1' は Agent Plugins 仕様のマニフェスト（AGENT_PLUGIN_MANIFEST）を持つ形式。
export type ExtensionPackageFormat = 'qwen' | 'agent-plugins-v1';

// 【補足】マニフェスト読み込み結果（形式と、正規化済みの ExtensionConfig）の組。
interface LoadedExtensionManifest {
  format: ExtensionPackageFormat;
  config: ExtensionConfig;
}

// ============================================================================
// Types and Interfaces
// 型とインターフェース
// ============================================================================

// 【補足】設定ファイルのスコープ（ユーザー / ワークスペース / システム / システム既定値）。
// TypeScript の文字列 enum。値は実行時にも文字列として存在する。
export enum SettingScope {
  User = 'User',
  Workspace = 'Workspace',
  System = 'System',
  SystemDefaults = 'SystemDefaults',
}

// 【補足】拡張機能が提供する「チャネル」（外部メッセージングとの接続プラグイン【推測】）の宣言。
export interface ExtensionChannelConfig {
  /** Relative path to JS entry point (must export `plugin: ChannelPlugin`) （JS エントリポイントへの相対パス。`plugin: ChannelPlugin` を export していること） */
  entry: string;
  /** Human-readable name for CLI output （CLI 出力用の人間が読める名前） */
  displayName?: string;
  /** Extra config fields required beyond the shared ChannelConfig fields （共通の ChannelConfig 項目以外に必要な追加設定項目） */
  requiredConfigFields?: string[];
}

// 【補足】読み込み済みの拡張機能 1 件を表す実行時オブジェクト。loadExtension() が生成し、
// extensionCache に保持される。config（マニフェスト）に加えて、ディスクから発見した commands/skills/agents 等や、
// 有効状態 isActive、設定値の解決結果などを持つ。Config や UI 層はこれを通して拡張機能の内容を参照する。
export interface Extension {
  /** Revision of this installed artifact, independent of activation in other workspaces. （このインストール済み成果物のリビジョン。他ワークスペースでの有効化状態とは独立） */
  artifactGeneration?: number;
  id: string;
  name: string;
  displayName?: string;
  version: string;
  isActive: boolean;
  path: string;
  config: ExtensionConfig;
  format?: ExtensionPackageFormat;
  installMetadata?: ExtensionInstallMetadata;

  mcpServers?: Record<string, MCPServerConfig>;
  contextFiles: string[];
  settings?: ExtensionSetting[];
  resolvedSettings?: ResolvedExtensionSetting[];
  commands?: string[];
  skills?: SkillConfig[];
  /** Runtime-only: missing skills may be discovery failures rather than removals. （実行時のみ: スキルが見当たらないのは削除ではなく検出失敗の可能性がある） */
  skillsDiscoveryHasErrors?: boolean;
  agents?: SubagentConfig[];
  /** Workflow scripts this extension ships, addressed as `<name>:<meta.name>`. （この拡張機能が同梱するワークフロースクリプト。`<name>:<meta.name>` で参照される） */
  workflows?: ExtensionWorkflowDefinition[];
  // R10-2: executor-block refusals for this extension's agent files, keyed by
  // lowercased declared name, recorded at load so a by-name dispatch can refuse
  // instead of falling through to a builtin of the same name.
  // R10-2: この拡張機能のエージェントファイルに対する executor ブロックによる拒否情報。宣言名を小文字化したものがキー。
  // 読み込み時に記録しておき、名前指定でのディスパッチが同名の組み込みエージェントへ素通りせず拒否できるようにする。
  agentExecutorRefusals?: Map<string, SubagentError>;
  hooks?: { [K in HookEventName]?: HookDefinition[] };
  channels?: Record<string, ExtensionChannelConfig>;
}

// 【補足】拡張機能のマニフェスト（qwen-extension.json）の内容を表す型。他形式（Gemini/Claude/Agent Plugins）
// からの変換結果もこの型に揃えられる。commands/skills/agents などは「ディレクトリ名またはその配列」で、
// 実際の中身は loadExtension() がディスクを走査して Extension 側に格納する。
// `{ [K in HookEventName]?: HookDefinition[] }` はマップ型（mapped type）で、フックイベント名ごとの
// 省略可能なプロパティを持つオブジェクト型を生成する。
export interface ExtensionConfig {
  name: string;
  version: string;
  displayName?: string;
  description?: string;
  /** Original localizable values before resolution, for runtime re-resolution on language change. （解決前の多言語化可能な元の値。言語変更時に実行時に再解決するため） */
  _rawLocalizable?: {
    displayName?: LocalizableString;
    description?: LocalizableString;
  };
  mcpServers?: Record<string, MCPServerConfig>;
  lspServers?: string | Record<string, unknown>;
  contextFileName?: string | string[];
  commands?: string | string[];
  skills?: string | string[];
  skillStates?: Record<string, boolean>;
  agents?: string | string[];
  /** Workflow directories or `.js` files; defaults to `workflows/`. （ワークフローのディレクトリまたは `.js` ファイル。既定は `workflows/`） */
  workflows?: string | string[];
  settings?: ExtensionSetting[];
  hooks?: { [K in HookEventName]?: HookDefinition[] };
  channels?: Record<string, ExtensionChannelConfig>;
}

// 【補足】更新結果の情報（更新前後のバージョンと、コミット後に発生した警告）。
export interface ExtensionUpdateInfo {
  name: string;
  originalVersion: string;
  updatedVersion: string;
  warnings?: Array<{ code: string; error: string }>;
}

// 【補足】「インストール/更新のコミット自体は成功したが、その後の処理（ツール再読み込み等）で警告が出た」ことを
// 表すエラーの形。呼び出し元は失敗扱いせず、警告として表示する必要がある。
export interface ExtensionCommittedWithWarningsError extends Error {
  code: 'extension_committed_with_warnings';
  committed: true;
  identity: { id: string; name: string };
  warnings: ReadonlyArray<{ code: string; error: string }>;
}

// 【補足】型ガード。unknown のエラーが ExtensionCommittedWithWarningsError の形かを実行時に検査する
// （interface は実行時に存在しないので instanceof では判定できず、プロパティを 1 つずつ確認する）。
export function isExtensionCommittedWithWarningsError(
  error: unknown,
): error is ExtensionCommittedWithWarningsError {
  const candidate = error as Partial<ExtensionCommittedWithWarningsError>;
  return (
    error instanceof Error &&
    candidate.code === 'extension_committed_with_warnings' &&
    candidate.committed === true &&
    typeof candidate.identity?.id === 'string' &&
    typeof candidate.identity.name === 'string' &&
    Array.isArray(candidate.warnings)
  );
}

// 【補足】UI で拡張機能ごとの更新状態を表示するための状態値。
export interface ExtensionUpdateStatus {
  status: ExtensionUpdateState;
  processed: boolean;
}

// 【補足】更新確認/更新処理の状態。checkForAllExtensionUpdates() のコールバックなどで使われる。
export enum ExtensionUpdateState {
  CHECKING_FOR_UPDATES = 'checking for updates',
  UPDATED_NEEDS_RESTART = 'updated, needs restart',
  UPDATED_WITH_WARNINGS = 'updated with warnings',
  UPDATING = 'updating',
  UPDATED = 'updated',
  UPDATE_AVAILABLE = 'update available',
  UP_TO_DATE = 'up to date',
  ERROR = 'error',
  NOT_UPDATABLE = 'not updatable',
  UNKNOWN = 'unknown',
}

// 【補足】インストール/更新時の同意確認（requestConsent）に渡される情報。UI はこれを使って
// 「この拡張機能は次のコマンド/スキル/サブエージェント/MCP サーバーを追加します」のような確認画面を出す。
// previous* は更新時の旧内容で、差分表示に使われる。
export type ExtensionRequestOptions = {
  extensionConfig: ExtensionConfig;
  originSource: ExtensionOriginSource;
  commands?: string[];
  skills?: SkillConfig[];
  subagents?: SubagentConfig[];
  workflows?: ExtensionWorkflowDefinition[];
  previousExtensionConfig?: ExtensionConfig;
  previousCommands?: string[];
  previousSkills?: SkillConfig[];
  previousSubagents?: SubagentConfig[];
  previousWorkflows?: ExtensionWorkflowDefinition[];
};

// 【補足】ExtensionManager のコンストラクタ引数。request* 系はユーザーとの対話（同意確認・設定値入力・
// マーケットプレイスからのプラグイン選択）を UI 層から注入するためのコールバック（依存性注入）。
// 省略時、requestConsent / requestChoicePlugin は何も尋ねずに進む既定実装になる（コンストラクタ参照）。
// requestSetting は省略するとインストール時に extensionSettings.ts の promptForSetting（ターミナル対話）が使われる。
export interface ExtensionManagerOptions {
  /** Working directory for project-level extensions （プロジェクトレベルの拡張機能用の作業ディレクトリ） */
  workspaceDir?: string;
  /** Override list of enabled extension names (from CLI -e flag) （有効にする拡張機能名の上書きリスト。CLI の -e フラグから） */
  enabledExtensionOverrides?: string[];
  isWorkspaceTrusted: boolean;
  /** Locale code for resolving localizable fields (e.g., 'en', 'zh'). Defaults to 'en'. （多言語化可能な項目を解決するロケールコード。例: 'en', 'zh'。既定は 'en'） */
  locale?: string;
  telemetrySettings?: TelemetrySettings;
  /**
   * Resolved usage-statistics opt-in for the throwaway telemetry Config used
   * by lifecycle events (same chain as the main session:
   * `QWEN_USAGE_STATISTICS_ENABLED` env ?? settings.privacy.usageStatisticsEnabled
   * ?? true). Required for the `QwenLogger.getInstance` opt-out gate to close.
   *
   * 日本語
   * ライフサイクルイベント（インストール等）の記録に使う使い捨てのテレメトリ用 Config に渡す、解決済みの
   * 利用統計オプトイン設定（メインセッションと同じ優先順:
   * 環境変数 `QWEN_USAGE_STATISTICS_ENABLED` ?? settings.privacy.usageStatisticsEnabled ?? true）。
   * `QwenLogger.getInstance` のオプトアウト判定が正しく閉じるために必要。
   */
  usageStatisticsEnabled?: boolean;
  /**
   * Resolved proxy URL forwarded to the throwaway telemetry Config so RUM
   * uploads go through the configured proxy.
   *
   * Note: `QwenLogger` is a process-wide singleton bound to the first
   * Config that opens its opt-in gate, so in a multi-workspace daemon the
   * proxy of whichever workspace logs first wins for the process lifetime;
   * later workspaces' values are ignored (pre-existing singleton behavior,
   * newly visible now that the proxy differs per workspace).
   *
   * 日本語
   * 使い捨てのテレメトリ用 Config に渡す解決済みのプロキシ URL。RUM のアップロードが設定済みプロキシを通るようにする。
   *
   * 注意: `QwenLogger` はプロセス全体のシングルトンで、最初にオプトイン判定を開いた Config に紐づく。
   * そのため複数ワークスペースを扱うデーモンでは、最初にログを送ったワークスペースのプロキシがプロセスの
   * 生存期間中ずっと使われ、後のワークスペースの値は無視される（以前からあるシングルトンの挙動だが、
   * ワークスペースごとにプロキシが異なるようになって表面化した）。
   */
  proxy?: string;
  config?: Config;
  requestConsent?: (options?: ExtensionRequestOptions) => Promise<void>;
  requestSetting?: (setting: ExtensionSetting) => Promise<string>;
  requestChoicePlugin?: (
    marketplace: ClaudeMarketplaceConfig,
  ) => Promise<string>;
  extensionStore?: ExtensionStore;
  networkPolicy?: ExtensionInstallMetadata['networkPolicy'];
}

// 【補足】prepareExtensionInstall() の引数。installMetadata が取得元（git/github-release/local/npm 等）を表し、
// initialActivation がインストール直後の有効化範囲。signal（AbortSignal）で処理を中断できる。
export interface PrepareExtensionInstallOptions {
  installMetadata: ExtensionInstallMetadata;
  initialActivation: InitialExtensionActivation;
  gitCredential?: ExtensionGitCredential;
  localSourcePath?: string;
  requestConsent?: (options?: ExtensionRequestOptions) => Promise<void>;
  requestSetting?: (setting: ExtensionSetting) => Promise<string>;
  cwd?: string;
  signal?: AbortSignal;
}

export interface PrepareExtensionUpdateOptions {
  extension: Extension;
  signal?: AbortSignal;
}

// 【補足】「準備済みのインストール/更新」を表すハンドル。prepareExtensionInstall()/prepareExtensionUpdate() が
// ステージングディレクトリに展開・検証・設定入力まで済ませた状態で返し、呼び出し側は
// commitPreparedExtension() で確定するか、disposePreparedExtension() で破棄する（2 フェーズ方式）。
// @internal の項目は ExtensionManager 内部専用。consumed/disposed フラグで二重コミット等を防ぐ。
export interface PreparedExtensionMutation {
  readonly operation: 'install' | 'update';
  readonly identity: { id: string; name: string };
  readonly version: string;
  readonly expectedArtifactGeneration?: number;
  /** @internal （ExtensionManager の内部でのみ使う） */
  readonly installMetadata: ExtensionInstallMetadata;
  /** @internal （ExtensionManager の内部でのみ使う） */
  readonly config: ExtensionConfig;
  /** @internal （ExtensionManager の内部でのみ使う） */
  readonly previousConfig?: ExtensionConfig;
  /** @internal （ExtensionManager の内部でのみ使う） */
  readonly initialActivation: InitialExtensionActivation;
  /** @internal （ExtensionManager の内部でのみ使う） */
  readonly stagingDirectory: string;
  /** @internal （ExtensionManager の内部でのみ使う） */
  readonly destinationDirectory: string;
  /** @internal （ExtensionManager の内部でのみ使う） */
  readonly currentDir: string;
  /** @internal （ExtensionManager の内部でのみ使う） */
  readonly cleanupPaths: readonly string[];
  /** @internal （ExtensionManager の内部でのみ使う） */
  readonly commitSettings?: () => Promise<void>;
  /** @internal （ExtensionManager の内部でのみ使う） */
  readonly discardSettings?: () => Promise<void>;
  /** @internal （ExtensionManager の内部でのみ使う） */
  readonly credentialStorage?: TokenStorageType;
  /** @internal （ExtensionManager の内部でのみ使う） */
  readonly commitGitCredential?: () => void;
  /** @internal （ExtensionManager の内部でのみ使う） */
  readonly discardGitCredential?: () => Promise<void>;
  /** @internal （ExtensionManager の内部でのみ使う） */
  settingsActivated: boolean;
  /** @internal （ExtensionManager の内部でのみ使う） */
  gitCredentialActivated: boolean;
  /** @internal （ExtensionManager の内部でのみ使う） */
  consumed: boolean;
  /** @internal （ExtensionManager の内部でのみ使う） */
  disposed: boolean;
}

// 【補足】コミット完了後の結果。generation は ExtensionStore の世代番号（変更のたびに増える）。
export interface CommittedExtensionMutation {
  identity: { id: string; name: string };
  version: string;
  generation: number;
  extension?: Extension;
  warnings?: Array<{ code: string; error: string }>;
}

export interface ExtensionStoreMutationResult extends ExtensionStoreSnapshot {
  warnings?: Array<{ code: string; error: string }>;
  updated?: boolean;
}

export type ExtensionCommitCallback = (generation: number) => void;

// 【補足】以下は ExtensionManager が投げる専用エラークラス群。`readonly code` を持たせ、呼び出し側
// （HTTP ルートなど）がメッセージ文字列ではなくコードで種別判定できるようにしている。
export class UnsupportedTurnExtensionComponentError extends Error {
  constructor() {
    super('The active extension has no managed immutable artifact');
    this.name = 'UnsupportedTurnExtensionComponentError';
  }
}

export class PreparedExtensionConsumedError extends Error {
  readonly code = 'prepared_extension_consumed';

  constructor() {
    super('Prepared extension mutation has already been consumed.');
    this.name = 'PreparedExtensionConsumedError';
  }
}

export class InvalidPreparedExtensionError extends Error {
  readonly code = 'invalid_prepared_extension';

  constructor() {
    super('Prepared extension mutation does not belong to this manager.');
    this.name = 'InvalidPreparedExtensionError';
  }
}

export class ExtensionNotUpdatableError extends Error {
  readonly code = 'extension_not_updatable';

  constructor(name: string) {
    super(`Extension "${name}" is not remotely updatable.`);
    this.name = 'ExtensionNotUpdatableError';
  }
}

// 【補足】非公開 git リポジトリからのインストール時に使う認証情報（selector は保存済み認証情報の参照先）。
interface RuntimeGitCredential extends ExtensionGitCredential {
  selector?: ExtensionGitCredentialSelector;
}

// 【補足】拡張機能の状態を変更する操作の開始/終了イベント。addMutationListener() で購読でき、
// 同じ id の start と end が対になる。packages/cli/src/config/extension-file-watcher.ts が購読し、
// 操作中は自分自身の書き込みによるファイル変更検知を抑制して、終了後に監視を再開する。
export interface ExtensionMutationEvent {
  id: number;
  phase: 'start' | 'end';
  operation: string;
}

export type ExtensionMutationListener = (event: ExtensionMutationEvent) => void;

// ============================================================================
// Helper Functions
// ヘルパー関数
// ============================================================================

// 【補足】パス区切りを `/` に統一し、先頭と末尾に `/` を付ける。有効化設定の
// パス前方一致比較（isEnabled 等）でディレクトリ境界を正しく判定するために使う。
function ensureLeadingAndTrailingSlash(dirPath: string): string {
  let result = dirPath.replace(/\\/g, '/');
  if (result.charAt(0) !== '/') {
    result = '/' + result;
  }
  if (result.charAt(result.length - 1) !== '/') {
    result = result + '/';
  }
  return result;
}

// 【補足】拡張機能が宣言した MCP サーバー設定から `trust`（ツール実行の確認を省略する設定）を取り除き、
// 凍結（Object.freeze）して返す。拡張機能が自分自身を「信頼済み」と宣言して確認ダイアログを
// 回避できないようにするセキュリティ上の措置。分割代入の残余（rest）構文で trust 以外を取り出している。
function filterMcpConfig(original: MCPServerConfig): MCPServerConfig {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { trust, ...rest } = original;
  return Object.freeze(rest);
}

// 【補足】コマンドディレクトリ配下の .md/.toml ファイルからスラッシュコマンド名の一覧を作る。
// 例: `git/commit.md` → `git:commit`（サブディレクトリは `:` 区切りの名前空間になり、
// ファイル名中の `:` は `_` に置き換える）。ディレクトリが無い（ENOENT）場合などは空配列。
async function loadCommandsFromDir(dir: string): Promise<string[]> {
  const globOptions = {
    nodir: true,
    dot: true,
    follow: true,
  };

  try {
    const allFiles = await glob('**/*.{md,toml}', {
      ...globOptions,
      cwd: dir,
    });

    const commandNames = allFiles.map((file) => {
      const ext = path.extname(file);
      const relativePath = file.substring(0, file.length - ext.length);
      const commandName = relativePath
        .split(/[/\\]/)
        .map((segment) => segment.replaceAll(':', '_'))
        .join(':');

      return commandName;
    });

    return commandNames;
  } catch (error) {
    const isEnoent = (error as NodeJS.ErrnoException).code === 'ENOENT';
    const isAbortError = error instanceof Error && error.name === 'AbortError';
    if (!isEnoent && !isAbortError) {
      debugLogger.error(`Error loading commands from ${dir}:`, error);
    }
    return [];
  }
}

// ============================================================================
// ExtensionManager Class
// ExtensionManager クラス
// ============================================================================

// 【補足】拡張機能のライフサイクル全体を管理するクラス（ファイル冒頭の説明を参照）。
// 主な状態:
//  - extensionCache: 拡張機能名（extension.name）→ Extension の読み込みキャッシュ。null は未読み込み。
//  - storeSnapshot / runtimeGeneration: ExtensionStore の最新スナップショットと、その世代番号。
//  - turnReaders / refreshing: 会話ターン実行中の読み取りリース数と、キャッシュ再構築中のカウンタ。
//    ターン中に拡張機能の中身が差し替わらないよう、acquireTurnExtensionLease() とキャッシュ再構築が
//    互いを排除するのに使う。
export class ExtensionManager {
  private extensionCache: Map<string, Extension> | null = null;
  private storeSnapshot: ExtensionStoreSnapshot | undefined;
  private runtimeGeneration: number | undefined;
  private cacheInitialized = false;
  private turnReaders = 0;
  private refreshing = 0;
  private readonly mutationListeners = new Set<ExtensionMutationListener>();
  private nextMutationId = 0;

  // Enablement configuration (directly implemented)
  // 有効化（enablement）設定（このクラスで直接実装）
  private readonly configDir: string;
  private readonly configFilePath: string;
  private readonly enabledExtensionNamesOverride: string[];
  private readonly workspaceDir: string;
  private readonly preferencesStore: ExtensionPreferencesStore;
  private readonly sourceRegistryStore: SourceRegistryStore;
  private readonly extensionStore: ExtensionStore;
  private readonly networkPolicy?: ExtensionInstallMetadata['networkPolicy'];
  // 【補足】この ExtensionManager が発行した PreparedExtensionMutation の集合。WeakSet なので、ハンドルが
  // 不要になれば GC で自動的に消える。commit 時に「他のインスタンスが作った/偽造された」ハンドルを拒否するのに使う。
  private readonly preparedMutations = new WeakSet<PreparedExtensionMutation>();
  private discoverCache: DiscoveredPlugin[] | null = null;
  private discoverCacheCwd: string | undefined;
  /** See `sourceFingerprint`. `undefined` until the first refresh commits. （`sourceFingerprint` を参照。最初のリフレッシュが確定するまでは `undefined`） */
  private lastSourceFingerprint: string | undefined;
  private inFlightSourceRevalidation: Promise<boolean> | undefined;

  // 【補足】コンストラクタで指定されたネットワークポリシーがあれば、installMetadata に上書きして返す
  // （ダウンロード処理に組織のネットワーク制約を伝えるため【推測】）。
  private withNetworkPolicy(
    installMetadata: ExtensionInstallMetadata | undefined,
  ): ExtensionInstallMetadata | undefined {
    return installMetadata && this.networkPolicy
      ? { ...installMetadata, networkPolicy: this.networkPolicy }
      : installMetadata;
  }

  private config?: Config;
  private telemetrySettings?: TelemetrySettings;
  private usageStatisticsEnabled?: boolean;
  private proxy?: string;
  private isWorkspaceTrusted: boolean;
  private readonly locale: string;
  private requestConsent: (options?: ExtensionRequestOptions) => Promise<void>;
  private requestSetting?: (setting: ExtensionSetting) => Promise<string>;
  private requestChoicePlugin: (
    marketplace: ClaudeMarketplaceConfig,
  ) => Promise<string>;

  // 【補足】設定ファイルのパスを決め、各ストアを生成するだけで、ディスクからの拡張機能読み込みは行わない
  // （読み込みは refreshCache() で明示的に行う）。`??` は null/undefined のときだけ右辺を使う演算子、
  // `||` は falsy（空文字なども含む）のとき右辺を使う演算子である点に注意。
  constructor(options: ExtensionManagerOptions) {
    this.workspaceDir = options.workspaceDir ?? process.cwd();
    this.locale = options.locale ?? 'en';
    this.enabledExtensionNamesOverride =
      options.enabledExtensionOverrides?.map((name) => name.toLowerCase()) ??
      [];
    this.extensionStore = options.extensionStore ?? new ExtensionStore();
    this.configDir = this.extensionStore.extensionsDir;
    this.configFilePath = path.join(
      this.configDir,
      'extension-enablement.json',
    );
    this.preferencesStore = new ExtensionPreferencesStore(
      path.join(this.configDir, 'extension-preferences.json'),
    );
    this.sourceRegistryStore = new SourceRegistryStore(
      // Keep the on-disk filename as marketplaces.json for backward
      // compatibility with sources added before the source/* rename.
      // source/* へのリネーム前に追加されたソースとの後方互換性のため、ディスク上のファイル名は
      // marketplaces.json のままにしておく。
      path.join(this.configDir, 'marketplaces.json'),
    );
    this.networkPolicy = options.networkPolicy;
    this.requestSetting = options.requestSetting;
    this.requestChoicePlugin =
      options.requestChoicePlugin || (() => Promise.resolve(''));
    this.requestConsent = options.requestConsent || (() => Promise.resolve());
    this.config = options.config;
    this.telemetrySettings = options.telemetrySettings;
    this.usageStatisticsEnabled = options.usageStatisticsEnabled;
    this.proxy = options.proxy;
    this.isWorkspaceTrusted = options.isWorkspaceTrusted;
  }

  /**
   * Throwaway Config used only to route extension lifecycle events through
   * the telemetry loggers. Must carry the resolved usage-statistics opt-in
   * and proxy, otherwise `QwenLogger.getInstance` (the sole opt-out gate)
   * always opens and uploads bypass the configured proxy (#12770).
   *
   * 日本語
   * 拡張機能のライフサイクルイベントをテレメトリロガーへ流すためだけに使う使い捨ての Config。
   * 解決済みの利用統計オプトイン設定とプロキシを持たせる必要がある。さもないと `QwenLogger.getInstance`
   * （唯一のオプトアウト判定）が常に開き、アップロードが設定済みプロキシを迂回してしまう（#12770）。
   */
  private getTelemetryConfig(cwd: string): Config {
    // The Config constructor normalizes the proxy eagerly and throws for
    // values a session would reject at startup (e.g. SOCKS). Telemetry must
    // never abort the extension mutation this throwaway is built for, so
    // drop an unsupported proxy and let the upload fall back to a direct
    // connection — the pre-#12789 behavior for that case.
    //
    // 日本語
    // Config のコンストラクタはプロキシを即座に正規化し、セッション起動時に拒否されるような値（例: SOCKS）では
    // 例外を投げる。テレメトリのせいで、この使い捨て Config の目的である拡張機能の変更操作を中断させてはならないので、
    // 未対応のプロキシは捨てて直接接続にフォールバックさせる（このケースでの #12789 以前の挙動）。
    let proxy: string | undefined;
    try {
      proxy = normalizeProxyUrl(this.proxy);
    } catch {
      proxy = undefined;
    }
    return new Config({
      telemetry: this.telemetrySettings,
      usageStatisticsEnabled: this.usageStatisticsEnabled,
      proxy,
      // Telemetry-only Config: the RUM logger pins its own proxy agent from
      // `config.getProxy()` at upload time, so the proxy must stay visible —
      // but installing the process-global undici dispatcher (which nothing
      // ever restores) would re-route the host process's plain `fetch` on
      // every lifecycle event. In `qwen serve` that would leak one
      // workspace's proxy into every other workspace the daemon hosts.
      //
      // 日本語
      // テレメトリ専用の Config: RUM ロガーはアップロード時に `config.getProxy()` から自前のプロキシエージェントを
      // 固定するので、プロキシは見えている必要がある。しかしプロセス全体の undici ディスパッチャー（誰も元に戻さない）を
      // インストールすると、ライフサイクルイベントのたびにホストプロセスの素の `fetch` の経路が変わってしまう。
      // `qwen serve` では、あるワークスペースのプロキシがデーモン上の他の全ワークスペースへ漏れることになる。
      installProxyDispatcher: false,
      interactive: false,
      targetDir: cwd,
      cwd,
      model: '',
      debugMode: false,
      chatRecording: false,
    });
  }

  // 【補足】以下の set* は、生成後に Config や UI 側のコールバックを差し替えるためのセッター。
  // Config は ExtensionManager より後に完成するため、config.ts の初期化処理から setConfig(this) で後付けされる。
  setConfig(config: Config): void {
    this.config = config;
  }

  setRequestConsent(
    requestConsent: (options?: ExtensionRequestOptions) => Promise<void>,
  ): void {
    this.requestConsent = requestConsent;
  }

  setRequestSetting(
    requestSetting?: (setting: ExtensionSetting) => Promise<string>,
  ): void {
    this.requestSetting = requestSetting;
  }

  setRequestChoicePlugin(
    requestChoicePlugin: (
      marketplace: ClaudeMarketplaceConfig,
    ) => Promise<string>,
  ): void {
    this.requestChoicePlugin = requestChoicePlugin;
  }

  // 【補足】変更イベントのリスナーを登録し、登録解除用の関数（disposer）を返す。
  addMutationListener(listener: ExtensionMutationListener): () => void {
    this.mutationListeners.add(listener);
    return () => {
      this.mutationListeners.delete(listener);
    };
  }

  // 【補足】変更操作の開始を通知し、終了通知用の関数を返す。呼び出し側は
  // `const end = this.beginMutation('x'); try { ... } finally { end(); }` の形で使う。
  // ended フラグ（クロージャ内の変数）により、終了通知は何度呼んでも 1 回しか送られない。
  private beginMutation(operation: string): () => void {
    const id = ++this.nextMutationId;
    this.emitMutation({ id, phase: 'start', operation });
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.emitMutation({ id, phase: 'end', operation });
    };
  }

  // 【補足】全リスナーへ同期的に通知する。1 つのリスナーの例外が他のリスナーや本処理を止めないよう個別に捕捉する。
  private emitMutation(event: ExtensionMutationEvent): void {
    for (const listener of this.mutationListeners) {
      try {
        listener(event);
      } catch (error) {
        debugLogger.warn('Extension mutation listener failed:', error);
      }
    }
  }

  // ==========================================================================
  // Enablement functionality (directly implemented)
  // 有効化（enablement）機能（このクラスで直接実装）
  // ==========================================================================

  /**
   * Validates that override extension names exist in the extensions list.
   *
   * 日本語
   * 上書き指定（-e フラグ）された拡張機能名が、拡張機能一覧に存在するかを検証する。
   * 【補足】存在しない名前はエラーログを出すだけで、例外は投げない。'none' は「全無効」の特別値なので除外。
   */
  validateExtensionOverrides(extensions: Extension[]): void {
    for (const name of this.enabledExtensionNamesOverride) {
      if (name === 'none') continue;
      if (
        !extensions.some(
          (ext) => ext.config.name.toLowerCase() === name.toLowerCase(),
        )
      ) {
        debugLogger.error(`Extension not found: ${name}`);
      }
    }
  }

  /**
   * Determines if an extension is enabled based on its name and the current path.
   *
   * 日本語
   * 拡張機能名と現在のパスから、その拡張機能が有効かどうかを判定する。
   * 【補足】判定の優先順位:
   *  1. -e none 指定 → すべて無効。
   *  2. -e で名前が指定されていれば、そのリストに含まれるものだけ有効。
   *  3. それ以外は extension-enablement.json の overrides ルール（パスのグロブ的な一致と有効/無効）を順に評価し、
   *     最後に一致したルールが勝つ。どのルールにも一致しなければ有効（既定 true）。
   * パスはそのままの表記（lexical）と realpath で解決したもの（canonical）の両方で照合し、
   * シンボリックリンク経由で開いたワークスペースでも同じ判定になるようにしている。
   */
  isEnabled(extensionName: string, currentPath?: string): boolean {
    const checkPath = currentPath ?? this.workspaceDir;

    // If we have a single override called 'none', this disables all extensions.
    // 'none' という上書きが 1 つだけ指定されていれば、すべての拡張機能を無効にする。
    if (
      this.enabledExtensionNamesOverride.length === 1 &&
      this.enabledExtensionNamesOverride[0] === 'none'
    ) {
      return false;
    }

    // If we have explicit overrides, only enable those extensions.
    // 明示的な上書き指定があれば、それらの拡張機能だけを有効にする。
    if (this.enabledExtensionNamesOverride.length > 0) {
      return this.enabledExtensionNamesOverride.includes(
        extensionName.toLowerCase(),
      );
    }

    // Otherwise, use the configuration settings
    // それ以外の場合は設定ファイルの内容を使う
    const config = this.readEnablementConfig();
    const extensionConfig = config[extensionName];
    let enabled = true;
    const allOverrides = extensionConfig?.overrides ?? [];
    const lexicalPath = ensureLeadingAndTrailingSlash(checkPath);
    let canonicalPath = lexicalPath;
    try {
      canonicalPath = ensureLeadingAndTrailingSlash(
        fs.realpathSync.native(path.resolve(checkPath)),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    for (const rule of allOverrides) {
      const override = Override.fromFileRule(rule);
      if (
        override.matchesPath(lexicalPath) ||
        override.matchesPath(canonicalPath)
      ) {
        enabled = !override.isDisable;
      }
    }
    return enabled;
  }

  /**
   * Enables an extension at the specified scope.
   *
   * 日本語
   * 指定したスコープで拡張機能を有効にする。
   * 【補足】処理の流れ:
   *  1. System 系スコープは非対応なので例外。読み込み済みの拡張機能から名前で探す。
   *  2. Workspace スコープなら cwd 単位の有効化、User スコープならホームディレクトリをパスとした
   *     旧来形式（legacy path）の有効化として ExtensionStore に書き込む（新しいスナップショットが返る）。
   *  3. onCommitted に世代番号を通知し、テレメトリを記録し、キャッシュ上の isActive を更新して、
   *     ツール（MCP サーバー等）を再読み込みする。再読み込みの失敗は例外ではなく warnings として返す。
   * beginMutation/endMutation で囲み、ファイル監視の誤検知を防いでいる。
   */
  async enableExtension(
    name: string,
    scope: SettingScope,
    cwd?: string,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const currentDir = cwd ?? this.workspaceDir;
    if (
      scope === SettingScope.System ||
      scope === SettingScope.SystemDefaults
    ) {
      throw new Error('System and SystemDefaults scopes are not supported.');
    }
    const extension = this.getLoadedExtensions().find(
      (ext) => ext.name === name,
    );
    if (!extension) {
      throw new Error(`Extension with name ${name} does not exist.`);
    }

    const endMutation = this.beginMutation('enableExtension');
    try {
      let snapshot: ExtensionStoreSnapshot;
      if (scope === SettingScope.Workspace) {
        snapshot = await this.extensionStore.setWorkspaceActivation(
          { id: extension.id, name: extension.name },
          currentDir,
          'enabled',
        );
      } else {
        const scopePath = os.homedir();
        snapshot = await this.extensionStore.setLegacyPathActivation(
          { id: extension.id, name: extension.name },
          scopePath,
          'enabled',
        );
      }
      onCommitted?.(snapshot.generation);
      const config = this.getTelemetryConfig(currentDir);
      logExtensionEnable(config, new ExtensionEnableEvent(name, scope));
      this.applyStoreActivation(snapshot);
      const warning = await this.refreshToolsAfterActivation(name);
      return warning ? { ...snapshot, warnings: [warning] } : snapshot;
    } finally {
      endMutation();
    }
  }

  /**
   * Disables an extension at the specified scope.
   *
   * 日本語
   * 指定したスコープで拡張機能を無効にする。
   * 【補足】enableExtension() と対になる処理で、書き込む値が 'disabled' である点以外は同じ流れ。
   */
  async disableExtension(
    name: string,
    scope: SettingScope,
    cwd?: string,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const currentDir = cwd ?? this.workspaceDir;
    const config = this.getTelemetryConfig(currentDir);
    if (
      scope === SettingScope.System ||
      scope === SettingScope.SystemDefaults
    ) {
      throw new Error('System and SystemDefaults scopes are not supported.');
    }
    const extension = this.getLoadedExtensions().find(
      (ext) => ext.name === name,
    );
    if (!extension) {
      throw new Error(`Extension with name ${name} does not exist.`);
    }

    const endMutation = this.beginMutation('disableExtension');
    try {
      let snapshot: ExtensionStoreSnapshot;
      if (scope === SettingScope.Workspace) {
        snapshot = await this.extensionStore.setWorkspaceActivation(
          { id: extension.id, name: extension.name },
          currentDir,
          'disabled',
        );
      } else {
        const scopePath = os.homedir();
        snapshot = await this.extensionStore.setLegacyPathActivation(
          { id: extension.id, name: extension.name },
          scopePath,
          'disabled',
        );
      }
      onCommitted?.(snapshot.generation);
      logExtensionDisable(config, new ExtensionDisableEvent(name, scope));
      this.applyStoreActivation(snapshot);
      const warning = await this.refreshToolsAfterActivation(name);
      return warning ? { ...snapshot, warnings: [warning] } : snapshot;
    } finally {
      endMutation();
    }
  }

  /** Keep installed artifacts and this session's tool graph on the verified generation. （インストール済み成果物とこのセッションのツール構成を、検証済みの世代に固定しておく） */
  // 【補足】会話ターンの開始時に packages/cli/src/acp-integration/acpAgent.ts から呼ばれ、ターン中に
  // 拡張機能が差し替わらないよう「読み取りリース」を取得する。戻り値はリース解放用の非同期関数。
  // 次の場合は例外: キャッシュ再構築中、またはメモリ上の世代と期待世代が一致しない場合。
  // また、管理された不変の成果物を持たない有効な拡張機能（link インストールや世代情報なし）があれば
  // UnsupportedTurnExtensionComponentError（中身が外部で書き換わりうるため固定できない）。
  // turnReaders カウンタはリース取得に失敗したら戻し、解放関数は held フラグで二重解放を防ぐ。
  async acquireTurnExtensionLease(
    generation: number,
  ): Promise<() => Promise<void>> {
    if (
      this.refreshing ||
      !this.extensionCache ||
      this.runtimeGeneration !== generation ||
      this.storeSnapshot?.generation !== generation
    ) {
      throw new Error('Extension runtime generation unavailable');
    }
    if (
      this.getLoadedExtensions().some(
        (ext) =>
          ext.isActive &&
          (!ext.installMetadata ||
            ext.installMetadata.type === 'link' ||
            this.storeSnapshot?.extensions[ext.id]?.artifactGeneration ===
              undefined),
      )
    ) {
      throw new UnsupportedTurnExtensionComponentError();
    }
    this.turnReaders++;
    try {
      const release = await this.extensionStore.acquireTurnReader(generation);
      let held = true;
      return async () => {
        if (!held) return;
        await release();
        if (held) this.turnReaders--;
        held = false;
      };
    } catch (error) {
      this.turnReaders--;
      throw error;
    }
  }

  async getExtensionStoreSnapshot(): Promise<ExtensionStoreSnapshot> {
    return await this.extensionStore.readSnapshot();
  }

  // 【補足】拡張機能内のスキル 1 件の有効状態を返す。defaultEnabled はマニフェストの skillStates
  // （未指定なら true）、workspaceEnabled はワークスペースごとの上書き（無ければ null = 既定に従う）。
  // スキルがその拡張機能に属さなければ例外。
  getExtensionSkillState(
    extensionId: string,
    skillName: string,
    workspacePath: string = this.workspaceDir,
    snapshot: ExtensionStoreSnapshot | undefined = this.storeSnapshot,
  ): { defaultEnabled: boolean; workspaceEnabled: boolean | null } {
    const extension = this.findExtensionById(extensionId);
    const name = skillName.trim().toLowerCase();
    if (
      !extension.skills?.some(
        (skill) => skill.name.trim().toLowerCase() === name,
      )
    ) {
      throw new Error(
        `Skill "${skillName}" does not belong to extension "${extension.name}".`,
      );
    }
    const defaults = extension.config.skillStates;
    return {
      defaultEnabled:
        defaults && Object.hasOwn(defaults, name) ? defaults[name]! : true,
      workspaceEnabled: snapshot
        ? this.extensionStore.getSkillWorkspaceOverride(
            snapshot,
            extensionId,
            workspacePath,
            name,
          )
        : null,
    };
  }

  // 【補足】拡張機能内のスキルの有効/無効を、ワークスペース単位でまとめて（1〜100 件）設定する。
  // 入力は外部（HTTP ルート等）から来うるので、実行時に形式と所属を検証してから ExtensionStore に書き込む。
  // beforeCommit はストアへ書く直前に呼ばれるフック。packages/cli/src/serve/routes/workspace-extensions.ts は
  // assertGenerationOpen を渡し、書き込み直前に対象の世代がまだ有効かを確認している。
  async setExtensionSkillStates(
    extensionId: string,
    workspacePath: string,
    updates: ReadonlyArray<{ name: string; state: ExtensionActivation }>,
    onCommitted?: ExtensionCommitCallback,
    beforeCommit?: () => void,
  ): Promise<ExtensionStoreMutationResult> {
    if (!Array.isArray(updates) || updates.length < 1 || updates.length > 100) {
      throw new Error('Expected between 1 and 100 skill states.');
    }
    const states = new Map<string, boolean>();
    for (const update of updates) {
      if (
        !update ||
        typeof update.name !== 'string' ||
        (update.state !== 'enabled' && update.state !== 'disabled')
      ) {
        throw new Error('Invalid skill state.');
      }
      const name = update.name.trim().toLowerCase();
      validateSkillName(name);
      if (states.has(name)) {
        throw new Error(`Duplicate skill name "${update.name}".`);
      }
      states.set(name, update.state === 'enabled');
    }

    const endMutation = this.beginMutation('setExtensionSkillStates');
    try {
      // 【補足】最新のディスク状態でキャッシュを作り直してから所属チェック（getExtensionSkillState が例外を投げる）を行う。
      // artifactGeneration を渡すことで、ストア側で「検証後に拡張機能が更新されていた」競合を検出できる。
      const previous = await this.refreshCacheWithSnapshot();
      const extension = this.findExtensionById(extensionId);
      for (const name of states.keys()) {
        this.getExtensionSkillState(extensionId, name, workspacePath, previous);
      }
      const snapshot = await this.extensionStore.setSkillWorkspaceOverrides(
        { id: extension.id, name: extension.name },
        workspacePath,
        Object.fromEntries(states),
        previous.extensions[extensionId]?.artifactGeneration ?? 0,
        beforeCommit,
      );
      onCommitted?.(snapshot.generation);
      this.applyStoreActivation(snapshot);
      try {
        await this.config
          ?.getSkillManager()
          ?.refreshCache({ throwOnError: true });
      } catch (error) {
        return {
          ...snapshot,
          warnings: [
            {
              code: 'extension_runtime_refresh_failed',
              error: getErrorMessage(error),
            },
          ],
        };
      }
      return snapshot;
    } finally {
      endMutation();
    }
  }

  // 【補足】以下 getExtensionActivation* は、拡張機能の有効化状態（既定値・ワークスペース上書き・最終的な
  // effective 値と、その決定理由 source）を返す読み取り系メソッド群。CLI の -e 上書きがあれば
  // effective と source（'cli_override'）だけを差し替える。
  async getExtensionActivation(
    extensionId: string,
    workspacePath: string = this.workspaceDir,
  ): Promise<ExtensionActivationResult> {
    const snapshot = await this.extensionStore.readSnapshot();
    return this.getExtensionActivationFromSnapshot(
      extensionId,
      snapshot,
      workspacePath,
    );
  }

  getExtensionActivationFromSnapshot(
    extensionId: string,
    snapshot: ExtensionStoreSnapshot,
    workspacePath: string = this.workspaceDir,
  ): ExtensionActivationResult {
    const extension = this.findExtensionById(extensionId);
    return this.getExtensionActivationForIdentityFromSnapshot(
      { id: extension.id, name: extension.name },
      snapshot,
      workspacePath,
    );
  }

  getExtensionActivationForIdentityFromSnapshot(
    identity: ExtensionIdentity,
    snapshot: ExtensionStoreSnapshot,
    workspacePath: string = this.workspaceDir,
  ): ExtensionActivationResult {
    const activation = this.extensionStore.getActivation(
      snapshot,
      identity.id,
      identity.name,
      workspacePath,
    );
    if (this.enabledExtensionNamesOverride.length === 0) {
      return activation;
    }
    return {
      ...activation,
      effective: this.isEnabled(identity.name) ? 'enabled' : 'disabled',
      source: 'cli_override',
    };
  }

  getExtensionActivationForNameFromSnapshot(
    name: string,
    snapshot: ExtensionStoreSnapshot,
    workspacePath: string = this.workspaceDir,
  ): ExtensionActivationResult {
    // 【補足】`([, policy]) =>` は配列の分割代入で、1 番目の要素（id）を読み飛ばして 2 番目だけ受け取っている。
    const entry = Object.entries(snapshot.extensions).find(
      ([, policy]) => policy.name.toLowerCase() === name.toLowerCase(),
    );
    // 【補足】ストアに記録が無い拡張機能は既定で有効（ただし -e 上書きで対象外なら無効）。
    if (!entry) {
      const cliOverride = this.enabledExtensionNamesOverride.length > 0;
      return {
        default: 'enabled',
        workspace: 'inherit',
        effective:
          cliOverride && !this.isEnabled(name) ? 'disabled' : 'enabled',
        source: cliOverride ? 'cli_override' : 'default',
      };
    }
    const [id, policy] = entry;
    return this.getExtensionActivationForIdentityFromSnapshot(
      { id, name: policy.name },
      snapshot,
      workspacePath,
    );
  }

  // 【補足】以下 set*/clear* Activation 系は、有効化状態を ExtensionStore へ書き込む変更系メソッド群。
  // 共通パターン: beginMutation → ストアへ書き込み（新スナップショット取得）→ onCommitted に世代通知 →
  // applyStoreActivation でメモリ上の isActive を更新 → refreshToolsAfterActivation でツール再読み込み
  // （失敗は warnings として返す）→ finally で endMutation。
  //  - Default: 全ワークスペース共通の既定の有効/無効。
  //  - ActivationScope: user（どこでも）/ workspace（特定パスのみ）の切り替え。
  //  - WorkspaceActivation: 特定ワークスペースでの上書き（'inherit' は上書きを消して既定に従う）。
  // 名前の複数形（*Activations）は複数拡張機能の一括版。
  async setExtensionDefaultActivation(
    extensionId: string,
    activation: ExtensionActivation,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const extension = this.findExtensionById(extensionId);
    const endMutation = this.beginMutation('setExtensionDefaultActivation');
    try {
      const snapshot = await this.extensionStore.setDefaultActivation(
        { id: extension.id, name: extension.name },
        activation,
      );
      onCommitted?.(snapshot.generation);
      this.applyStoreActivation(snapshot);
      const warning = await this.refreshToolsAfterActivation(extension.name);
      return warning ? { ...snapshot, warnings: [warning] } : snapshot;
    } finally {
      endMutation();
    }
  }

  async setExtensionDefaultActivations(
    names: readonly string[],
    activation: ExtensionActivation,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const endMutation = this.beginMutation('setExtensionDefaultActivations');
    try {
      const identities = this.resolveBatchExtensionIdentities(names);
      const snapshot = await this.extensionStore.setDefaultActivations(
        identities,
        activation,
      );
      onCommitted?.(snapshot.generation);
      this.applyStoreActivation(snapshot);
      const warning = await this.refreshToolsAfterActivation(
        `${identities.length} extensions`,
      );
      return warning ? { ...snapshot, warnings: [warning] } : snapshot;
    } finally {
      endMutation();
    }
  }

  async setExtensionActivationScope(
    extensionId: string,
    activation: InitialExtensionActivation,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const extension = this.findExtensionById(extensionId);
    const endMutation = this.beginMutation('setExtensionActivationScope');
    try {
      const snapshot = await this.extensionStore.setActivationScope(
        { id: extension.id, name: extension.name },
        activation,
      );
      onCommitted?.(snapshot.generation);
      this.applyStoreActivation(snapshot);
      const warning = await this.refreshToolsAfterActivation(extension.name);
      return warning ? { ...snapshot, warnings: [warning] } : snapshot;
    } finally {
      endMutation();
    }
  }

  async setExtensionWorkspaceActivation(
    extensionId: string,
    workspacePath: string,
    activation: ExtensionActivation,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const extension = this.findExtensionById(extensionId);
    const endMutation = this.beginMutation('setExtensionWorkspaceActivation');
    try {
      const snapshot = await this.extensionStore.setWorkspaceActivation(
        { id: extension.id, name: extension.name },
        workspacePath,
        activation,
      );
      onCommitted?.(snapshot.generation);
      this.applyStoreActivation(snapshot);
      const warning = await this.refreshToolsAfterActivation(extension.name);
      return warning ? { ...snapshot, warnings: [warning] } : snapshot;
    } finally {
      endMutation();
    }
  }

  async setExtensionWorkspaceActivations(
    names: readonly string[],
    workspacePath: string,
    activation: WorkspaceActivation,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const endMutation = this.beginMutation('setExtensionWorkspaceActivations');
    try {
      const identities = this.resolveBatchExtensionIdentities(names);
      let snapshot: ExtensionStoreSnapshot;
      let updated = true;
      if (activation === 'inherit') {
        const outcome = await this.extensionStore.clearWorkspaceActivations(
          identities,
          workspacePath,
        );
        snapshot = outcome.snapshot;
        updated = outcome.updated;
      } else {
        snapshot = await this.extensionStore.setWorkspaceActivations(
          identities,
          workspacePath,
          activation,
        );
      }
      // 【補足】実際には何も変わらなかった（すでに inherit だった）場合は、世代通知とツール再読み込みを省く。
      if (!updated) {
        this.applyStoreActivation(snapshot);
        return { ...snapshot, updated: false };
      }
      onCommitted?.(snapshot.generation);
      this.applyStoreActivation(snapshot);
      const warning = await this.refreshToolsAfterActivation(
        `${identities.length} extensions`,
      );
      return warning
        ? { ...snapshot, updated: true, warnings: [warning] }
        : { ...snapshot, updated: true };
    } finally {
      endMutation();
    }
  }

  // 【補足】名前の一覧を { id, name } に変換する。読み込み済みでない名前は、小文字化した名前の SHA-256 ハッシュ
  // （hashValue）を仮の ID とする。読み込まれていない名前が混じっていても一括操作を例外にせず進めるため【推測】。
  private resolveBatchExtensionIdentities(
    names: readonly string[],
  ): ExtensionIdentity[] {
    const loadedByName = new Map(
      this.getLoadedExtensions().map((extension) => [
        extension.name.toLowerCase(),
        extension,
      ]),
    );
    return names.map((name) => {
      const loaded = loadedByName.get(name.toLowerCase());
      return loaded
        ? { id: loaded.id, name: loaded.name }
        : { id: hashValue(name.toLowerCase()), name };
    });
  }

  async clearExtensionWorkspaceActivation(
    extensionId: string,
    workspacePath: string,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const extension = this.findExtensionById(extensionId);
    const endMutation = this.beginMutation('clearExtensionWorkspaceActivation');
    try {
      const snapshot = await this.extensionStore.clearWorkspaceActivation(
        { id: extension.id, name: extension.name },
        workspacePath,
      );
      onCommitted?.(snapshot.generation);
      this.applyStoreActivation(snapshot);
      const warning = await this.refreshToolsAfterActivation(extension.name);
      return warning ? { ...snapshot, warnings: [warning] } : snapshot;
    } finally {
      endMutation();
    }
  }

  private findExtensionById(extensionId: string): Extension {
    const extension = this.getLoadedExtensions().find(
      (candidate) => candidate.id === extensionId,
    );
    if (!extension) {
      throw new Error(`Extension with id ${extensionId} does not exist.`);
    }
    return extension;
  }

  // 【補足】新しいスナップショットを保持し、キャッシュ内の各 Extension の artifactGeneration と isActive を
  // 再計算する（ディスクからの再読み込みはしない軽量な更新）。
  private applyStoreActivation(snapshot: ExtensionStoreSnapshot): void {
    this.storeSnapshot = snapshot;
    for (const extension of this.getLoadedExtensions()) {
      extension.artifactGeneration =
        snapshot.extensions[extension.id]?.artifactGeneration;
      if (this.enabledExtensionNamesOverride.length > 0) {
        extension.isActive = this.isEnabled(extension.name);
        continue;
      }
      extension.isActive =
        this.extensionStore.getActivation(
          snapshot,
          extension.id,
          extension.name,
          this.workspaceDir,
        ).effective === 'enabled';
    }
  }

  // 【補足】有効化状態の変更後にツール群を再読み込みする。状態の変更自体はすでに確定しているので、
  // 失敗しても例外にせず、警告オブジェクトを返して呼び出し側に伝える。
  private async refreshToolsAfterActivation(
    name: string,
  ): Promise<{ code: string; error: string } | undefined> {
    try {
      await this.refreshTools();
      return undefined;
    } catch (error) {
      debugLogger.warn(
        `Extension "${name}" activation changed, but runtime refresh failed: ${getErrorMessage(error)}`,
      );
      return {
        code: 'extension_runtime_refresh_failed',
        error: getErrorMessage(error),
      };
    }
  }

  // ==========================================================================
  // Favorites & scope preferences (Installed view grouping)
  // お気に入りとスコープの設定（Installed ビューのグループ分け）
  // ==========================================================================

  // 【補足】以下は ExtensionPreferencesStore（extensionPreferences.ts）への単純な委譲。
  isFavorite(name: string): boolean {
    return this.preferencesStore.isFavorite(name);
  }

  getFavorites(): string[] {
    return this.preferencesStore.getFavorites();
  }

  /** Toggles favorite state for an extension/MCP server; returns new state. （拡張機能/MCP サーバーのお気に入り状態を反転し、新しい状態を返す） */
  toggleFavorite(name: string): boolean {
    return this.preferencesStore.toggleFavorite(name);
  }

  getExtensionScope(name: string): ExtensionScope | undefined {
    return this.preferencesStore.getScope(name);
  }

  getExtensionScopes(): Record<string, ExtensionScope> {
    return this.preferencesStore.getScopes();
  }

  setExtensionScope(name: string, scope: ExtensionScope): void {
    const endMutation = this.beginMutation('setExtensionScope');
    try {
      this.preferencesStore.setScope(name, scope);
    } finally {
      endMutation();
    }
  }

  /** MCP servers individually disabled inside the given extension. （指定した拡張機能の中で個別に無効化された MCP サーバー） */
  getDisabledMcpServers(extensionName: string): string[] {
    return this.preferencesStore.getDisabledMcpServers(extensionName);
  }

  setMcpServerDisabled(
    extensionName: string,
    serverName: string,
    disabled: boolean,
  ): void {
    const endMutation = this.beginMutation('setMcpServerDisabled');
    try {
      this.preferencesStore.setMcpServerDisabled(
        extensionName,
        serverName,
        disabled,
      );
    } finally {
      endMutation();
    }
  }

  // ==========================================================================
  // Marketplace registry & discovery
  // マーケットプレイスの登録と探索
  // ==========================================================================

  // 【補足】登録済みのマーケットプレイス（ソース）一覧。SourceRegistryStore（marketplaces.json）から読む。
  getSources(): ExtensionSource[] {
    return this.sourceRegistryStore.read();
  }

  // 【補足】ユーザーが入力したインストール元文字列（GitHub URL、ローカルパス、npm パッケージ名など）を解析し、
  // ExtensionInstallMetadata（type と source など）に変換する。実処理は marketplace.ts の parseInstallSource()。
  // `...(cwd === undefined ? {} : { cwd })` は「cwd があるときだけプロパティを足す」ための条件付きスプレッド。
  parseInstallSource(
    source: string,
    cwd?: string,
  ): Promise<ExtensionInstallMetadata> {
    return parseInstallSource(source, {
      networkPolicy: this.networkPolicy,
      ...(cwd === undefined ? {} : { cwd }),
    });
  }

  /**
   * Adds a marketplace source. Loads the marketplace config to resolve a
   * human-readable name (falling back to the raw source). Throws if no
   * marketplace config can be resolved from the source.
   *
   * 日本語
   * マーケットプレイスのソースを追加する。人が読める名前を得るためにマーケットプレイス設定を読み込む
   * （取れなければ入力そのままのソースを名前にする）。ソースからマーケットプレイス設定を解決できなければ例外を投げる。
   * 【補足】マーケットプレイスでなかった場合は、単体の拡張機能としてインストール可能かを試し、
   * ユーザーに適切な案内（直接インストールせよ / ポリシー違反の理由 / 見つからない）を返す。
   * エラーメッセージ中の URL は redactUrlCredentials() で認証情報を伏せてから表示する。
   */
  async addSource(
    source: string,
    options?: { cwd?: string },
  ): Promise<ExtensionSource> {
    const trimmed = source.trim();
    if (!trimmed) {
      throw new Error('Marketplace source cannot be empty.');
    }
    const cwd = options?.cwd;
    const normalized = await resolveExistingLocalExtensionSource(trimmed, cwd);
    const config =
      cwd === undefined
        ? await loadMarketplaceConfigFromSource(normalized, this.networkPolicy)
        : await loadMarketplaceConfigFromSource(
            normalized,
            this.networkPolicy,
            cwd,
          );
    if (!config) {
      // A "marketplace" is a Claude-format collection (.claude-plugin/
      // marketplace.json). A single extension repo (Gemini/Claude/git/npm) is
      // not a marketplace — guide the user to install it directly instead.
      // 「マーケットプレイス」とは Claude 形式のコレクション（.claude-plugin/marketplace.json）のこと。
      // 単体の拡張機能リポジトリ（Gemini/Claude/git/npm）はマーケットプレイスではないので、
      // 代わりに直接インストールするようユーザーを案内する。
      let isInstallableExtension = false;
      let probeError: unknown;
      try {
        await this.parseInstallSource(trimmed, cwd);
        isInstallableExtension = true;
      } catch (error) {
        // Not a recognizable install source either; remember why so a
        // policy rejection below can surface its real reason instead of the
        // misleading "no marketplace" message.
        // インストール元としても認識できなかった。その理由を覚えておき、下でポリシーによる拒否だった場合に、
        // 誤解を招く「マーケットプレイスが無い」というメッセージではなく本当の理由を示せるようにする。
        probeError = error;
      }
      const redacted = redactUrlCredentials(trimmed);
      if (isInstallableExtension) {
        throw new Error(
          `"${redacted}" looks like a single extension, not a marketplace. ` +
            `Install it directly with: /extensions install ${redacted}`,
        );
      }
      // A policy rejection (e.g. an insecure archive URL) is the actionable
      // diagnosis for this source — rethrow it so the user sees the reason
      // instead of the generic "No marketplace found" guidance. Note the
      // marketplace probe above has already attempted the fetch by this
      // point; rethrowing here only changes the reported reason, not the
      // request behaviour.
      //
      // 日本語
      // ポリシーによる拒否（例: 安全でないアーカイブ URL）は、このソースに対して対処可能な診断結果なので、
      // 汎用的な「No marketplace found」の案内ではなくその理由をユーザーに見せるため再送出する。
      // なお、この時点で上のマーケットプレイス探索はすでに取得を試みている。ここでの再送出は報告する理由を
      // 変えるだけで、リクエストの挙動は変えない。
      if (probeError instanceof InsecureArchiveUrlError) {
        throw probeError;
      }
      throw new Error(
        `No marketplace found at "${redacted}". ` +
          `Expected a .claude-plugin/marketplace.json.`,
      );
    }

    const endMutation = this.beginMutation('addSource');
    try {
      const now = new Date().toISOString();
      const entry: ExtensionSource = {
        name: config.name || trimmed,
        source: normalized,
        type: parseExtensionSourceType(normalized),
        addedAt: now,
        lastUpdatedAt: now,
      };
      this.sourceRegistryStore.add(entry);
      this.discoverCache = null; // sources changed -> refetch on next discover （ソースが変わったので次回の探索で再取得する）
      return entry;
    } finally {
      endMutation();
    }
  }

  // 【補足】マーケットプレイスを登録解除する。削除できたら探索キャッシュを無効化する。
  removeSource(name: string): boolean {
    const endMutation = this.beginMutation('removeSource');
    try {
      const removed = this.sourceRegistryStore.remove(name);
      if (removed) {
        this.discoverCache = null;
      }
      return removed;
    } finally {
      endMutation();
    }
  }

  /**
   * Records a fresh "last updated" timestamp for a marketplace and invalidates
   * the discovery cache so the next discover re-fetches it.
   *
   * 日本語
   * マーケットプレイスの「最終更新」日時を新しく記録し、探索キャッシュを無効化して、次回の探索で再取得させる。
   */
  markSourceUpdated(name: string): ExtensionSource | undefined {
    const entry = this.getSources().find((m) => m.name === name);
    if (!entry) {
      return undefined;
    }
    const updated: ExtensionSource = {
      ...entry,
      lastUpdatedAt: new Date().toISOString(),
    };
    this.sourceRegistryStore.add(updated); // add() replaces by name （add() は同名のものを置き換える）
    this.discoverCache = null;
    return updated;
  }

  // 【補足】マーケットプレイス設定（marketplace.json）をソースから読み込む（取得できなければ null）。
  loadSource(
    source: string,
    options?: { cwd?: string },
  ): Promise<ClaudeMarketplaceConfig | null> {
    return options?.cwd === undefined
      ? loadMarketplaceConfigFromSource(source, this.networkPolicy)
      : loadMarketplaceConfigFromSource(
          source,
          this.networkPolicy,
          options.cwd,
        );
  }

  /**
   * Discovers all installable plugins across configured sources, marking
   * which are already installed. The fetched listing is cached for the session;
   * pass `{ refresh: true }` to force a re-fetch. The cheap `installed` flags are
   * always recomputed against the current install state.
   *
   * 日本語
   * 設定済みの全ソースからインストール可能なプラグインを探し、インストール済みかどうかの印を付ける。
   * 取得した一覧はセッション中キャッシュされる。強制的に再取得するには `{ refresh: true }` を渡す。
   * 安価な `installed` フラグは、常に現在のインストール状態に対して再計算される。
   * 【補足】キャッシュは cwd ごとに区別する（相対パスのローカルソースが cwd によって変わるため【推測】）。
   */
  async discoverPlugins(options?: {
    refresh?: boolean;
    cwd?: string;
  }): Promise<DiscoveredPlugin[]> {
    const installedNames = new Set(
      this.getLoadedExtensions().map((ext) => ext.name),
    );
    const cwd =
      options?.cwd === undefined ? undefined : path.resolve(options.cwd);
    if (
      this.discoverCache &&
      this.discoverCacheCwd === cwd &&
      !options?.refresh
    ) {
      return this.discoverCache.map((plugin) => ({
        ...plugin,
        installed: installedNames.has(plugin.name),
      }));
    }
    const sources = this.getSources();
    const result =
      cwd === undefined
        ? await discoverPlugins(sources, installedNames, this.networkPolicy)
        : await discoverPlugins(
            sources,
            installedNames,
            this.networkPolicy,
            cwd,
          );
    this.discoverCache = result;
    this.discoverCacheCwd = cwd;
    return result;
  }

  // 【補足】extension-enablement.json（旧来の有効化設定）を読む。無い・壊れている場合は空オブジェクト。
  // isEnabled() から呼ばれる。
  private readEnablementConfig(): AllExtensionsEnablementConfig {
    try {
      const content = fs.readFileSync(this.configFilePath, 'utf-8');
      return JSON.parse(content);
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return {};
      }
      debugLogger.error('Error reading extension enablement config:', error);
      return {};
    }
  }

  /**
   * Refreshes the extension cache from disk.
   *
   * 日本語
   * ディスクから拡張機能のキャッシュを再読み込みする。
   * 【補足】Config 初期化時（packages/core/src/config/config.ts）などから呼ばれる。names を指定すると
   * その拡張機能だけを読み込む（部分キャッシュになる）。
   */
  async refreshCache(options?: { names?: string[] }): Promise<void> {
    await this.refreshCacheWithSnapshot(options);
  }

  // 【補足】refreshCache() の本体。読み込みに使ったストアのスナップショットを返す。refreshing カウンタで
  // 「再構築中」を示し、その間は acquireTurnExtensionLease() がリースを拒否する。
  async refreshCacheWithSnapshot(options?: {
    names?: string[];
  }): Promise<ExtensionStoreSnapshot> {
    // A read-only refresh can reuse the cache while the Store is pinned.
    // Replacing the Extension objects here would change an executing tool graph.
    // ストアが固定（ターン実行中）されている間は、読み取り専用のリフレッシュは既存キャッシュを再利用できる。
    // ここで Extension オブジェクトを差し替えると、実行中のツール構成が変わってしまう。
    if (this.turnReaders && this.storeSnapshot) return this.storeSnapshot;
    this.refreshing++;
    try {
      return await this.loadExtensionCache(options);
    } finally {
      this.refreshing--;
    }
  }

  // 【補足】実際のキャッシュ構築処理。
  //  1. 全件読み込みのときだけ、読み込み「前」にディレクトリのフィンガープリントを取る。
  //  2. extensionStore.readConsistent() の中で拡張機能を読み込む。ストアのロックを保持したまま読み込みと
  //     スナップショット初期化を行うので、途中で他の操作（インストール等）が割り込まず、両者が一貫する。
  //  3. 名前 → Extension の新しい Map を作って差し替え、有効状態を反映し、フィンガープリントを確定する。
  private async loadExtensionCache(options?: {
    names?: string[];
  }): Promise<ExtensionStoreSnapshot> {
    // 【補足】filter(Boolean) は空文字や undefined などの falsy な要素を取り除く定番の書き方。
    const requestedNames = options?.names?.filter(Boolean) ?? [];
    // Captured before the load, not after: an install landing mid-refresh must
    // leave the committed fingerprint stale so the next check still sees it.
    // Stamping post-load would mask that change until something else moved.
    // 読み込みの後ではなく前に取得する: リフレッシュ中に届いたインストールについては、確定するフィンガープリントを
    // 古いままにしておき、次回のチェックで変更として検出されるようにしなければならない。読み込み後に記録すると、
    // 他の何かが変わるまでその変更が隠れてしまう。
    const dirFingerprintBeforeLoad =
      requestedNames.length === 0 ? this.extensionDirFingerprint() : undefined;
    const { value: extensions, snapshot } =
      await this.extensionStore.readConsistent(async () => {
        let loaded: Extension[];
        if (requestedNames.length > 0) {
          // 【補足】Promise.all で複数の拡張機能を並行して読み込み、見つからなかったもの（null）を型ガード付きの
          // filter で除外する（`extension is Extension` により結果の型が Extension[] に絞られる）。
          loaded = (
            await Promise.all(
              requestedNames.map((name) => this.loadExtensionByName(name)),
            )
          ).filter((extension): extension is Extension => extension !== null);
        } else {
          // Default: load all extensions from QWEN_HOME-aware user extensions dir.
          // 既定: QWEN_HOME を考慮したユーザー拡張機能ディレクトリから全拡張機能を読み込む。
          loaded = await this.loadExtensionsFromExtensionsDir(
            this.configDir,
            this.workspaceDir,
          );
        }
        return {
          value: loaded,
          extensions: loaded.map((extension) => ({
            id: extension.id,
            name: extension.name,
          })),
        };
      });
    const nextCache = new Map<string, Extension>();
    extensions.forEach((extension) => {
      nextCache.set(extension.name, extension);
    });
    if (!this.cacheInitialized) {
      this.runtimeGeneration =
        requestedNames.length === 0 ? snapshot.generation : undefined;
      this.cacheInitialized = true;
    }
    this.extensionCache = nextCache;
    this.applyStoreActivation(snapshot);
    // Only a full refresh establishes a baseline. A name-filtered refresh leaves
    // the cache partial, so claiming the whole directory is up to date would let
    // `refreshCacheIfSourcesChanged` report "unchanged" over a partial set.
    // 基準値（ベースライン）を確立するのは全件リフレッシュだけ。名前で絞ったリフレッシュではキャッシュが部分的なので、
    // ディレクトリ全体が最新だと主張すると、`refreshCacheIfSourcesChanged` が部分的な集合なのに「変更なし」と
    // 報告してしまう。
    if (dirFingerprintBeforeLoad !== undefined) {
      this.lastSourceFingerprint = this.sourceFingerprint(
        dirFingerprintBeforeLoad,
      );
    }
    return snapshot;
  }

  /**
   * Loads the extension catalog — identity fields only (id, name, version,
   * install metadata, activation policy) — and returns it with the store's
   * snapshot. Skills, commands, agents, hooks, and context files are NOT
   * loaded, so this costs one manifest read per extension instead of a full
   * subresource scan. The inclusion set matches the full load exactly: the
   * manifest head rejects the same manifests the full load's catch rejects.
   *
   * Unlike `refreshCacheWithSnapshot`, this touches no manager state: no
   * `extensionCache` write (the entries carry no subresources, so caching
   * them would poison a shared manager) and no fingerprint baseline commit
   * (which would make a later `refreshCacheIfSourcesChanged` on a shared
   * manager report "unchanged" over a manifest-only cache). That also keeps
   * the per-request cost down — no fingerprint walk on this path.
   *
   * The fingerprint still governs invalidation for full refreshes and is
   * unaffected by this method: it covers only install metadata and manifests
   * — never skill files — so a skill-only edit does not change the catalog's
   * inputs either, which is exactly the desired behavior.
   *
   * 日本語
   * 拡張機能のカタログ（識別に関わる項目のみ: id、name、version、インストールメタデータ、有効化ポリシー）を読み込み、
   * ストアのスナップショットと一緒に返す。スキル、コマンド、エージェント、フック、コンテキストファイルは読み込まないので、
   * サブリソースを全走査する代わりに拡張機能ごとにマニフェストを 1 回読むだけで済む。含まれる拡張機能の集合は
   * 全件読み込みと完全に一致する: マニフェストの先頭読み込み（manifest head）は、全件読み込みの catch が弾くのと
   * 同じマニフェストを弾く。
   *
   * `refreshCacheWithSnapshot` と違い、このメソッドはマネージャーの状態に一切触れない: `extensionCache` へ書き込まない
   * （エントリはサブリソースを持たないので、キャッシュすると共有マネージャーを汚染してしまう）し、フィンガープリントの
   * 基準値も確定しない（確定すると、共有マネージャーで後から `refreshCacheIfSourcesChanged` を呼んだとき、
   * マニフェストだけのキャッシュなのに「変更なし」と報告してしまう）。これによりリクエストごとのコストも抑えられる
   * （この経路ではフィンガープリント計算のための走査をしない）。
   *
   * フィンガープリントは引き続き全件リフレッシュの無効化判定を担い、このメソッドの影響を受けない: フィンガープリントが
   * 対象にするのはインストールメタデータとマニフェストだけで、スキルファイルは決して含まない。そのため、スキルだけの
   * 編集はカタログの入力も変えない。これはまさに望ましい挙動である。
   * 【補足】主な呼び出し元: packages/cli/src/serve/routes/workspace-extensions-controller.ts
   * （qwen serve の拡張機能一覧 API など、軽量な一覧取得が必要な箇所）。
   */
  async refreshCatalogSnapshot(options?: {
    names?: string[];
  }): Promise<{ snapshot: ExtensionStoreSnapshot; extensions: Extension[] }> {
    const requestedNames = options?.names?.filter(Boolean) ?? [];
    const { value: extensions, snapshot } =
      await this.extensionStore.readConsistent(async () => {
        // Default: load all extensions from QWEN_HOME-aware user extensions
        // dir, then filter names from the manifest-only result so a filtered
        // catalog never falls back to a full subresource load.
        // 既定: QWEN_HOME を考慮したユーザー拡張機能ディレクトリから全拡張機能を読み込み、その後マニフェストのみの
        // 結果から名前で絞り込む。こうすると、絞り込んだカタログでもサブリソースの全件読み込みにフォールバックしない。
        const loadedAll = await this.loadExtensionsFromExtensionsDir(
          this.configDir,
          this.workspaceDir,
          { manifestOnly: true },
        );
        const loaded =
          requestedNames.length > 0
            ? loadedAll.filter((extension) =>
                requestedNames.some(
                  (name) => name.toLowerCase() === extension.name.toLowerCase(),
                ),
              )
            : loadedAll;
        return {
          value: loaded,
          extensions: loaded.map((extension) => ({
            id: extension.id,
            name: extension.name,
          })),
        };
      });
    return { snapshot, extensions };
  }

  // 【補足】指定した 1 件だけサブリソースまで完全に読み込み（detailName）、それ以外はマニフェストのみで読み込んで、
  // 詳細表示用の Extension とスナップショットを返す。こちらもマネージャーの状態（キャッシュ）は変更しない。
  // findLast を使うのは、同名が複数あった場合に最後のもの（全件読み込み時の上書き順と同じ）を採るため【推測】。
  async refreshExtensionDetailsSnapshot(name: string): Promise<{
    snapshot: ExtensionStoreSnapshot;
    extension: Extension | null;
  }> {
    const { value: extensions, snapshot } =
      await this.extensionStore.readConsistent(async () => {
        const loaded = await this.loadExtensionsFromExtensionsDir(
          this.configDir,
          this.workspaceDir,
          { detailName: name },
        );
        return {
          value: loaded,
          extensions: loaded.map(({ id, name }) => ({ id, name })),
        };
      });
    const extension =
      extensions.findLast(
        (entry) => entry.name.toLowerCase() === name.toLowerCase(),
      ) ?? null;
    return { snapshot, extension };
  }

  // 【補足】ファイル/ディレクトリの「更新時刻:サイズ」を文字列にしたスタンプ。フィンガープリント計算の部品。
  private static stampPath(target: string, followSymlinks = true): string {
    try {
      const stats = followSymlinks ? fs.statSync(target) : fs.lstatSync(target);
      return `${stats.mtimeMs}:${stats.size}`;
    } catch {
      // Absent is a real state and must not collide with any present one —
      // otherwise deleting the last extension would look unchanged.
      // 「存在しない」も実在する状態であり、存在するどの状態とも衝突してはならない。
      // さもないと、最後の拡張機能を削除しても変化なしに見えてしまう。
      return '-';
    }
  }

  /**
   * Fingerprints which extension directories exist (install / uninstall) and
   * each manifest's mtime and size (in-place edits).
   *
   * A pure function of on-disk state, deliberately independent of the current
   * cache, so the same disk yields the same value before and after a refresh.
   * A refresh never writes these paths, which is what makes it safe to commit
   * the pre-load value — see `refreshCacheWithSnapshot`.
   *
   * Deliberately cheap: one `readdir`, one manifest `stat` per entry, and a
   * sidecar read for linked entries, where `refreshCache()` parses every
   * manifest and re-lists every extension skill directory. That difference is
   * what lets a status read stay self-healing without becoming a directory
   * scan.
   *
   * mtime-and-size is the usual stat-based approximation, so an edit that
   * preserves both is not detected. That is acceptable here: this is only the
   * out-of-band safety net — mutations made through the daemon invalidate
   * explicitly and never rely on it.
   *
   * 日本語
   * どの拡張機能ディレクトリが存在するか（インストール/アンインストール）と、各マニフェストの更新時刻とサイズ
   * （その場での編集）からフィンガープリントを作る。
   *
   * ディスク上の状態だけで決まる純粋関数で、意図的に現在のキャッシュとは独立させている。そのため同じディスク状態なら
   * リフレッシュの前後で同じ値になる。リフレッシュはこれらのパスに決して書き込まないので、読み込み前の値を確定値として
   * 使っても安全である（`refreshCacheWithSnapshot` を参照）。
   *
   * 意図的に安価にしている: `readdir` 1 回、エントリごとにマニフェストの `stat` 1 回、リンクされたエントリでは
   * サイドカー（インストールメタデータ）の読み込み。一方 `refreshCache()` はすべてのマニフェストをパースし、
   * すべての拡張機能のスキルディレクトリを列挙し直す。この差によって、状態の読み取りがディレクトリ全走査にならずに
   * 自己修復的（最新状態へ追従する）でいられる。
   *
   * 更新時刻とサイズによる判定は stat ベースの一般的な近似なので、両方を変えない編集は検出できない。ここではそれで
   * 許容できる: これは外部からの変更に対する安全網にすぎず、デーモン経由の変更は明示的にキャッシュを無効化し、
   * これには頼らない。
   */
  private extensionDirFingerprint(): string {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.configDir);
    } catch {
      return 'dir:-';
    }
    const parts: string[] = [];
    for (const entry of entries) {
      const extensionRoot = path.join(this.configDir, entry);
      const installMetadata = this.loadInstallMetadata(extensionRoot);
      const effectiveRoot =
        installMetadata?.type === 'link' &&
        typeof installMetadata.source === 'string' &&
        installMetadata.source.length > 0
          ? installMetadata.source
          : extensionRoot;
      const manifestName =
        getAgentPluginSchemaStatus(effectiveRoot) === 'unrelated'
          ? EXTENSIONS_CONFIG_FILENAME
          : AGENT_PLUGIN_MANIFEST;
      let manifestPath = path.join(effectiveRoot, manifestName);
      let followManifestSymlink = true;
      if (manifestName === AGENT_PLUGIN_MANIFEST) {
        try {
          manifestPath = resolveContainedExistingPath(
            effectiveRoot,
            manifestPath,
          );
        } catch {
          followManifestSymlink = false;
        }
      }
      const stamp = ExtensionManager.stampPath(
        manifestPath,
        followManifestSymlink,
      );
      // Entries with no manifest are not extensions — notably the enablement
      // file, which lives in this directory and is created lazily by the store.
      // Counting them would make the store's own bookkeeping look like an
      // install and cost one spurious refresh.
      // マニフェストの無いエントリは拡張機能ではない。特に enablement ファイルはこのディレクトリにあり、ストアが
      // 必要になった時点で作成する。それを数えると、ストア自身の記帳がインストールのように見えてしまい、
      // 無駄なリフレッシュが 1 回発生する。
      if (stamp === '-') continue;
      parts.push(`ext:${entry}:${stamp}`);
    }
    // Sorted so directory iteration order cannot make an unchanged set look
    // moved.
    // ディレクトリの列挙順のせいで、変わっていない集合が変わったように見えないようソートする。
    return parts.sort().join('|');
  }

  /**
   * Fingerprints the enablement file and the store's activation state — where
   * `enable` / `disable` land.
   *
   * Unlike the directory part this is stamped *after* a refresh, because a
   * refresh writes the store itself. That is safe: store mutations hold the
   * store lock, so no external write can interleave with the refresh and be
   * masked by the post-load stamp.
   *
   * 日本語
   * enablement ファイルと、ストアの有効化状態（state.json）のフィンガープリント。`enable` / `disable` の結果が
   * 書き込まれる場所である。
   *
   * ディレクトリ部分と違い、こちらはリフレッシュの「後」に記録する。リフレッシュ自体がストアに書き込むためである。
   * これは安全: ストアの変更はストアのロックを保持して行われるので、外部の書き込みがリフレッシュと交錯して
   * 読み込み後の記録に隠されることはない。
   */
  private extensionStoreFingerprint(): string {
    return [
      `enablement:${ExtensionManager.stampPath(this.configFilePath)}`,
      `state:${ExtensionManager.stampPath(
        path.join(this.extensionStore.storeDir, 'state.json'),
      )}`,
    ].join('|');
  }

  // 【補足】ディレクトリ部分（読み込み前に取得した値）とストア部分（今の値）を連結した、総合フィンガープリント。
  private sourceFingerprint(dirFingerprint: string): string {
    return `${dirFingerprint}||${this.extensionStoreFingerprint()}`;
  }

  /**
   * Refreshes the cache only when the on-disk extension sources moved since the
   * last refresh. Returns whether a refresh actually ran.
   *
   * Extension sources have no watcher (skills do — see
   * `SkillManager.startWatching`), so read-only consumers that must not scan on
   * every call use this to stay eventually consistent with `qwen extensions
   * install` / `enable` / `disable` run outside the process.
   *
   * Concurrent callers share one refresh, so a caller can join a refresh that
   * started just before the change it cares about. That is bounded rather than
   * lost: the committed baseline is the pre-load fingerprint, so the change is
   * still visible to the next call.
   *
   * 日本語
   * 前回のリフレッシュ以降にディスク上の拡張機能ソースが変わった場合にだけ、キャッシュをリフレッシュする。
   * 実際にリフレッシュを実行したかどうかを返す。
   *
   * 拡張機能ソースには監視（watcher）が無い（スキルにはある — `SkillManager.startWatching` を参照）。そのため、
   * 呼び出しのたびに走査してはいけない読み取り専用の利用者はこれを使い、プロセス外で実行された
   * `qwen extensions install` / `enable` / `disable` に結果整合的（eventually consistent）に追従する。
   *
   * 並行する呼び出し元は 1 つのリフレッシュを共有するので、ある呼び出し元が、自分の気にしている変更の直前に
   * 始まったリフレッシュに相乗りすることがありうる。それは「失われる」のではなく「遅れる」だけである: 確定する
   * 基準値は読み込み前のフィンガープリントなので、その変更は次の呼び出しで引き続き検出される。
   * 【補足】inFlightSourceRevalidation に実行中の Promise を保持し、同時呼び出しを 1 回にまとめる
   * （single-flight パターン）。完了・失敗のどちらでも、自分が保持しているものと同じ場合のみクリアする。
   */
  async refreshCacheIfSourcesChanged(): Promise<boolean> {
    const inFlight = this.inFlightSourceRevalidation;
    if (inFlight) return await inFlight;
    const current = this.sourceFingerprint(this.extensionDirFingerprint());
    if (this.lastSourceFingerprint === current) return false;
    // 【補足】`(async () => { ... })()` は即時実行の async 関数（IIFE）。Promise をすぐ得て共有するために使う。
    const revalidation = (async () => {
      // `refreshCache` commits the new baseline itself, from its pre-load
      // fingerprint. A throw leaves the old baseline in place so the next call
      // retries rather than assuming the refresh landed.
      // `refreshCache` は読み込み前のフィンガープリントから新しい基準値を自分で確定する。例外が出た場合は古い基準値が
      // 残るので、次の呼び出しはリフレッシュが済んだとみなさずに再試行する。
      await this.refreshCache();
      return true;
    })();
    this.inFlightSourceRevalidation = revalidation;
    const clear = () => {
      if (this.inFlightSourceRevalidation === revalidation) {
        this.inFlightSourceRevalidation = undefined;
      }
    };
    // 【補足】`void` は「戻り値の Promise を意図的に待たない」ことを示す（未処理 Promise の lint 対策）。
    void revalidation.then(clear, clear);
    return await revalidation;
  }

  // 【補足】キャッシュ済みの全拡張機能を配列で返す（未読み込みなら空配列）。ディスクには触れない。
  // Config や UI から頻繁に呼ばれる基本 API。
  getLoadedExtensions(): Extension[] {
    if (!this.extensionCache) {
      return [];
    }
    return [...this.extensionCache!.values()];
  }

  // ==========================================================================
  // Extension loading methods
  // 拡張機能の読み込みメソッド
  // ==========================================================================

  /**
   * Loads an extension by name.
   *
   * 日本語
   * 名前を指定して拡張機能を読み込む。
   * 【補足】拡張機能ディレクトリの各サブディレクトリを順に完全読み込みし、マニフェストの name が（大文字小文字を
   * 無視して）一致した最初のものを返す。ディレクトリ名から直接引かずに順に調べるのは、ディレクトリ名と
   * 拡張機能名が一致するとは限らないため【推測】。
   */
  async loadExtensionByName(
    name: string,
    workspaceDir?: string,
  ): Promise<Extension | null> {
    const cwd = workspaceDir ?? this.workspaceDir;
    const userExtensionsDir = this.configDir;
    if (!fs.existsSync(userExtensionsDir)) {
      return null;
    }

    for (const subdir of fs.readdirSync(userExtensionsDir)) {
      const extensionDir = path.join(userExtensionsDir, subdir);
      if (!fs.statSync(extensionDir).isDirectory()) {
        continue;
      }
      const extension = await this.loadExtension({
        extensionDir,
        workspaceDir: cwd,
      });
      if (
        extension &&
        extension.config.name.toLowerCase() === name.toLowerCase()
      ) {
        return extension;
      }
    }

    return null;
  }

  // 【補足】指定ディレクトリ配下の拡張機能ディレクトリ（new Storage(dir).getExtensionsDir()）から読み込む公開 API。
  // 現時点でリポジトリ内の本番コードからの呼び出しは見当たらず、extensionManager.test.ts から使われている。
  async loadExtensionsFromDir(dir: string): Promise<Extension[]> {
    const storage = new Storage(dir);
    return this.loadExtensionsFromExtensionsDir(
      storage.getExtensionsDir(),
      dir,
    );
  }

  private async loadExtensionsFromExtensionsDir(
    extensionsDir: string,
    workspaceDir: string,
    options: { manifestOnly?: boolean; detailName?: string } = {},
  ): Promise<Extension[]> {
    let subdirs: string[];
    try {
      subdirs = fs.readdirSync(extensionsDir);
    } catch {
      return [];
    }

    // 【補足】4 件ずつのバッチで並行読み込みする（同時に開くファイル数を抑えつつ高速化するため）。
    // Promise.all ではなく Promise.allSettled を使い、バッチ内の全読み込みが終わるのを待ってから失敗を投げる。
    const extensions: Extension[] = [];
    const batchSize = 4;
    for (let offset = 0; offset < subdirs.length; offset += batchSize) {
      // Drain in-flight loads before a failure can release the store read lock.
      // 失敗によってストアの読み取りロックが解放されてしまう前に、実行中の読み込みをすべて完了させる。
      const results = await Promise.allSettled(
        subdirs
          .slice(offset, offset + batchSize)
          .map((subdir) =>
            this.loadExtension(
              { extensionDir: path.join(extensionsDir, subdir), workspaceDir },
              options,
            ),
          ),
      );
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
        if (result.value != null) extensions.push(result.value);
      }
    }
    return extensions;
  }

  /**
   * Loads everything an extension's manifest itself provides: install
   * metadata, the parsed (and env-resolved) config, the extension id, and the
   * base `Extension` object. Everything sourced from subresource directories
   * (skills, commands, agents, hooks, context files) is left to the caller.
   *
   * The agent-plugins-v1 MCP load always runs here because its throws are
   * part of this head's rejection set — skipping it would change which
   * extensions a caller sees. With `createDataDir` (the default) a
   * successful load also mkdirs the plugin data root; catalog-style callers
   * pass `false` so a read-only refresh performs no write.
   *
   * 日本語
   * 拡張機能のマニフェスト自体が提供するものをすべて読み込む: インストールメタデータ、パース済み（かつ環境変数を
   * 解決済み）の設定、拡張機能 ID、そして基本となる `Extension` オブジェクト。サブリソースのディレクトリに由来する
   * もの（スキル、コマンド、エージェント、フック、コンテキストファイル）は呼び出し側に任せる。
   *
   * agent-plugins-v1 の MCP 読み込みはここで常に実行する。その例外がこの先頭部分（head）の拒否条件の一部だからで、
   * 省略すると呼び出し側に見える拡張機能の集合が変わってしまう。`createDataDir`（既定）では、読み込みに成功すると
   * プラグインのデータルートも mkdir する。カタログ系の呼び出し元は `false` を渡し、読み取り専用のリフレッシュが
   * 書き込みを行わないようにする。
   * 【補足】link インストール（`qwen extensions link`）の場合、拡張機能ディレクトリにはメタデータしか無く、
   * 実体は installMetadata.source が指すパスにあるので、そちらを effectiveExtensionPath として読む。
   */
  private async loadExtensionManifestHead(
    context: LoadExtensionContext,
    options: { createDataDir?: boolean } = {},
  ): Promise<{
    extension: Extension;
    loadedManifest: LoadedExtensionManifest;
  }> {
    const { extensionDir } = context;
    const installMetadata = this.loadInstallMetadata(extensionDir);
    let effectiveExtensionPath = extensionDir;

    if (
      installMetadata?.type === 'link' &&
      typeof installMetadata.source === 'string' &&
      installMetadata.source.length > 0
    ) {
      effectiveExtensionPath = installMetadata.source;
    }

    try {
      return await this.loadExtensionManifestHeadResolved(
        context,
        installMetadata,
        effectiveExtensionPath,
        options,
      );
    } catch (error) {
      // Name the path where the failure actually happened — the linked
      // source for linked installs, not the install dir that only holds the
      // metadata sidecar. loadExtension's catch surfaces this for its skip
      // warning.
      // 実際に失敗した場所のパスを示す — リンクインストールなら、メタデータのサイドカーしか持たないインストール先
      // ディレクトリではなく、リンク元のソースを示す。loadExtension の catch が、スキップ時の警告にこれを表示する。
      // 【補足】`Error & { manifestPath?: string }` は交差型（intersection type）で、Error に任意プロパティを足した型。
      const withManifestPath = error as Error & { manifestPath?: string };
      if (!withManifestPath.manifestPath) {
        withManifestPath.manifestPath = effectiveExtensionPath;
      }
      throw error;
    }
  }

  // 【補足】loadExtensionManifestHead() の本体。マニフェストを読み、qwen 形式なら `${VAR}` 形式の環境変数参照を
  // 解決し、ID を算出し、Extension オブジェクトの骨格を作る。MCP サーバー設定は filterMcpConfig() で trust を除去する。
  // version が無ければマーケットプレイス情報、それも無ければ '1.0.0' を使う。
  private async loadExtensionManifestHeadResolved(
    context: LoadExtensionContext,
    installMetadata: ExtensionInstallMetadata | undefined,
    effectiveExtensionPath: string,
    options: { createDataDir?: boolean },
  ): Promise<{
    extension: Extension;
    loadedManifest: LoadedExtensionManifest;
  }> {
    const { workspaceDir } = context;
    const loadedManifest = this.loadExtensionManifest({
      extensionDir: effectiveExtensionPath,
      workspaceDir,
    });
    let config = loadedManifest.config;
    if (loadedManifest.format === 'qwen') {
      config = resolveEnvVarsInObject(config);
    }
    const extensionId = getExtensionId(config, installMetadata);
    if (loadedManifest.format === 'agent-plugins-v1') {
      // The MCP load runs on the manifest-only path too (with its data-dir
      // creation disabled): its throws are part of the head's rejection set,
      // so skipping it there would make the catalog list extensions the full
      // load skips — e.g. a plugin whose mcp.json is a path-escaping symlink.
      // With createDataDir (the default) a successful load also mkdirs the
      // plugin data root for stdio servers.
      //
      // 日本語
      // MCP の読み込みはマニフェストのみの経路でも（データディレクトリ作成を無効にして）実行する: その例外は head の
      // 拒否条件の一部なので、そこで省略するとカタログには、全件読み込みでは弾かれる拡張機能が載ってしまう
      // — 例えば mcp.json がパスの外へ抜けるシンボリックリンクになっているプラグイン。createDataDir（既定）の場合、
      // 読み込みに成功すると stdio サーバー用にプラグインのデータルートも mkdir する。
      config = {
        ...config,
        mcpServers: await loadAgentPluginMcpServers(
          effectiveExtensionPath,
          this.extensionStore.agentPluginDataRoot(extensionId),
          { createDataDir: options.createDataDir !== false },
        ),
      };
    }

    const extension: Extension = {
      id: extensionId,
      name: config.name,
      displayName: config.displayName,
      version:
        config.version ||
        installMetadata?.marketplaceConfig?.metadata?.version ||
        '1.0.0',
      path: effectiveExtensionPath,
      format: loadedManifest.format,
      installMetadata,
      isActive: this.isEnabled(config.name, this.workspaceDir),
      config,
      settings: config.settings,
      contextFiles: [],
    };

    if (config.mcpServers) {
      extension.mcpServers = Object.fromEntries(
        Object.entries(config.mcpServers).map(([key, value]) => [
          key,
          filterMcpConfig(value),
        ]),
      );
    }

    if (loadedManifest.format === 'qwen' && config.channels) {
      extension.channels = config.channels;
    }

    return { extension, loadedManifest };
  }

  // 【補足】拡張機能 1 件を完全に読み込む中心メソッド。処理の流れ:
  //  1. loadExtensionManifestHead() でマニフェスト・ID・基本オブジェクトを作る。
  //  2. manifestOnly や detailName 不一致ならここで返す（カタログ用の軽量読み込み）。
  //  3. それ以外はコンテキストファイル、コマンド、スキル、サブエージェント、ワークフロー、フック等を
  //     ディスクから発見して Extension に格納する。
  //  4. 失敗した場合は既定では警告を出して null を返す（その拡張機能だけスキップ）。throwOnError なら例外を投げる。
  async loadExtension(
    context: LoadExtensionContext,
    options: {
      throwOnError?: boolean;
      manifestOnly?: boolean;
      detailName?: string;
    } = {},
  ): Promise<Extension | null> {
    const { extensionDir } = context;
    if (!fs.statSync(extensionDir).isDirectory()) {
      return null;
    }

    let extension: Extension | undefined;
    try {
      // Destructured separately so `extension` stays visible in the catch
      // below for the skip warning's path.
      // 下の catch でスキップ警告のパスに `extension` を使えるよう、別々に分割して受け取っている。
      const head = await this.loadExtensionManifestHead(context, {
        createDataDir:
          !options.manifestOnly && options.detailName === undefined,
      });
      extension = head.extension;

      if (
        options.manifestOnly ||
        (options.detailName !== undefined &&
          extension.name.toLowerCase() !== options.detailName.toLowerCase())
      ) {
        // Catalog-style loads: everything after the head is subresource work
        // the catalog never reads, and skipping it here keeps the inclusion
        // set identical to the full load — the head throws for the same
        // manifests the full load's catch would reject, so both paths list
        // exactly the same extensions.
        // カタログ系の読み込み: head より後はすべて、カタログが決して読まないサブリソースの処理なので、ここで省略しても
        // 含まれる集合は全件読み込みと同一に保たれる — head は全件読み込みの catch が弾くのと同じマニフェストで例外を
        // 投げるので、どちらの経路でもまったく同じ拡張機能が列挙される。
        return extension;
      }

      const { loadedManifest } = head;
      const config = extension.config;
      const effectiveExtensionPath = extension.path;

      // 【補足】スキル検出で一部失敗したことを記録するコールバック。スキルが消えたのか検出に失敗したのかを
      // 後続（スキル状態の同期など）が区別できるようにする。
      const onSkillsDiscoveryError = () => {
        head.extension.skillsDiscoveryHasErrors = true;
      };
      if (loadedManifest.format === 'agent-plugins-v1') {
        // 【補足】Agent Plugins 形式はスキルのみ対応。コマンド・サブエージェント・ワークフローは空。
        extension.commands = [];
        extension.skills = await loadAgentPluginSkills(
          effectiveExtensionPath,
          onSkillsDiscoveryError,
        );
        extension.agents = [];
        // The Agent Plugins v1 schema defines no workflows.
        // Agent Plugins v1 のスキーマにはワークフローの定義が無い。
        extension.workflows = [];
      } else {
        // 【補足】qwen 形式: commands/・skills/・agents/・ワークフローの 4 種類を Promise.allSettled で並行に読み込み、
        // 結果を head.extension に直接書き込む。コマンド読み込み後にコンテキストファイル（QWEN.md など）の
        // 実在するパス一覧も設定する。
        const agentExecutorRefusals = new Map<string, SubagentError>();
        const results = await Promise.allSettled([
          loadCommandsFromDir(`${effectiveExtensionPath}/commands`).then(
            (commands) => {
              head.extension.commands = commands;
              head.extension.contextFiles = getExtensionContextFileNames(
                head.extension,
              )
                .map((contextFileName) =>
                  path.join(effectiveExtensionPath, contextFileName),
                )
                .filter((contextFilePath) => fs.existsSync(contextFilePath));
            },
          ),
          loadSkillsFromDir(
            `${effectiveExtensionPath}/skills`,
            onSkillsDiscoveryError,
          ).then((skills) => {
            head.extension.skills = skills;
          }),
          loadSubagentFromDir(
            `${effectiveExtensionPath}/agents`,
            agentExecutorRefusals,
          ).then((agents) => {
            head.extension.agents = agents;
            head.extension.agentExecutorRefusals = agentExecutorRefusals;
          }),
          loadExtensionWorkflows(
            effectiveExtensionPath,
            { name: config.name, displayName: config.displayName },
            config.workflows,
          ).then((workflows) => {
            head.extension.workflows = workflows;
          }),
        ]);
        // Drain reads before a failure can release the store's read lock.
        // 失敗によってストアの読み取りロックが解放される前に、読み込みをすべて完了させる。
        for (const result of results) {
          if (result.status === 'rejected') throw result.reason;
        }
      }

      // 【補足】フックの読み込み。優先順位は (1) マニフェストに直接書かれたフックオブジェクト、
      // (2) マニフェストの hooks が文字列ならそのパスのファイル、(3) hooks/hooks.json。
      if (
        loadedManifest.format === 'qwen' &&
        config.hooks &&
        typeof config.hooks !== 'string'
      ) {
        // Process the hooks to substitute variables like ${CLAUDE_PLUGIN_ROOT}
        // ${CLAUDE_PLUGIN_ROOT} のような変数を置換するためにフックを処理する
        extension.hooks = this.substituteHookVariables(
          config.hooks,
          effectiveExtensionPath,
        );
      }

      // Also load hooks from hooks directory or from config.hooks string path if available and not already set
      // まだ設定されておらず、利用可能であれば、hooks ディレクトリまたは config.hooks の文字列パスからもフックを読み込む
      if (loadedManifest.format === 'qwen' && !extension.hooks) {
        const hooksDir = path.join(effectiveExtensionPath, 'hooks');
        const hooksJsonPath = path.join(hooksDir, 'hooks.json');

        const configHooksPath =
          typeof config.hooks === 'string'
            ? path.isAbsolute(config.hooks)
              ? config.hooks
              : path.join(effectiveExtensionPath, config.hooks)
            : null;

        if (
          fs.existsSync(hooksJsonPath) ||
          (configHooksPath && fs.existsSync(configHooksPath))
        ) {
          const hooksFilePath =
            configHooksPath && fs.existsSync(configHooksPath)
              ? configHooksPath
              : hooksJsonPath;

          try {
            const hooksContent = fs.readFileSync(hooksFilePath, 'utf-8');
            // 【補足】先頭の BOM（\uFEFF。Windows のエディタが付けることがある）を除いてからパースする。
            const parsedHooks = JSON.parse(hooksContent.replace(/^\uFEFF/, ''));

            // 【補足】`{ "hooks": {...} }` 形式（Claude プラグイン互換）と、ファイル全体がフック定義の形式の両方に対応する。
            let hooksData;
            if (parsedHooks.hooks && typeof parsedHooks.hooks === 'object') {
              hooksData = parsedHooks.hooks as {
                [K in HookEventName]?: HookDefinition[];
              };
            } else {
              // Assume the entire file content is the hooks object
              // ファイルの内容全体がフックのオブジェクトであるとみなす
              hooksData = parsedHooks as {
                [K in HookEventName]?: HookDefinition[];
              };
            }

            // Process the hooks to substitute variables like ${CLAUDE_PLUGIN_ROOT}
            // ${CLAUDE_PLUGIN_ROOT} のような変数を置換するためにフックを処理する
            extension.hooks = this.substituteHookVariables(
              hooksData,
              effectiveExtensionPath,
            );
          } catch (error) {
            // 【補足】フックファイルの破損は拡張機能全体の読み込み失敗にはせず、警告だけ出してフック無しで続行する。
            // なお警告メッセージには hooksFilePath ではなく常に hooksJsonPath が表示される（config.hooks の
            // パスを読んでいた場合でも hooks/hooks.json と表示される）。
            debugLogger.warn(
              `Failed to parse hooks file ${hooksJsonPath}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }

      return extension;
    } catch (e) {
      // 【補足】既定では壊れた拡張機能 1 件のために全体の読み込みを止めず、警告を出してスキップ（null）する。
      if (options.throwOnError) throw e;
      debugLogger.warn(
        `Warning: Skipping extension in ${(e as Error & { manifestPath?: string }).manifestPath ?? extension?.path ?? extensionDir}: ${getErrorMessage(
          e,
        )}`,
      );
      return null;
    }
  }

  /**
   * Substitute variables in hook configurations, particularly ${CLAUDE_PLUGIN_ROOT}
   *
   * 日本語
   * フック設定内の変数、特に ${CLAUDE_PLUGIN_ROOT} を置換する。
   * 【補足】実処理は variables.ts の同名関数 substituteHookVariables() への委譲。
   */
  private substituteHookVariables(
    hooks: { [K in HookEventName]?: HookDefinition[] } | undefined,
    extensionPath: string,
  ): { [K in HookEventName]?: HookDefinition[] } | undefined {
    return substituteHookVariables(hooks, extensionPath);
  }

  // 【補足】拡張機能ディレクトリ内のインストールメタデータ（INSTALL_METADATA_FILENAME。取得元の種類・URL・
  // バージョン情報など）を読む。無い・壊れている場合は undefined（手動配置された拡張機能など）。
  loadInstallMetadata(
    extensionDir: string,
  ): ExtensionInstallMetadata | undefined {
    const metadataFilePath = path.join(extensionDir, INSTALL_METADATA_FILENAME);
    try {
      const configContent = fs.readFileSync(metadataFilePath, 'utf-8');
      const metadata = JSON.parse(configContent) as ExtensionInstallMetadata;
      return metadata;
    } catch (_e) {
      return undefined;
    }
  }

  loadExtensionConfig(context: LoadExtensionContext): ExtensionConfig {
    return this.loadExtensionManifest(context).config;
  }

  // 【補足】マニフェストを読み込んで形式を判定する。
  //  - Agent Plugins のマニフェストがあれば agent-plugins-v1 形式として loadAgentPluginManifest() で読む。
  //  - それ以外は qwen-extension.json を読み、`${extensionPath}`・`${CLAUDE_PLUGIN_ROOT}`・`${workspacePath}`・
  //    `${/}` などの変数を recursivelyHydrateStrings() で展開し、ロケールに応じて多言語文字列を解決する。
  //    name の必須チェック、名前の文字種チェック、settings の envVar 検証も行う。
  // 失敗時はファイルパスを含むエラーメッセージで包み直して投げる。
  private loadExtensionManifest(
    context: LoadExtensionContext,
  ): LoadedExtensionManifest {
    const { extensionDir, workspaceDir = this.workspaceDir } = context;
    const agentPluginStatus = getAgentPluginSchemaStatus(extensionDir);
    if (agentPluginStatus !== 'unrelated') {
      try {
        return {
          format: 'agent-plugins-v1',
          config: loadAgentPluginManifest(extensionDir),
        };
      } catch (error) {
        throw new Error(
          `Failed to load Agent Plugins manifest from ${path.join(extensionDir, 'plugin.json')}: ${getErrorMessage(error)}`,
        );
      }
    }

    const configFilePath = path.join(extensionDir, EXTENSIONS_CONFIG_FILENAME);
    if (!fs.existsSync(configFilePath)) {
      throw new Error(`Configuration file not found at ${configFilePath}`);
    }
    try {
      const configContent = fs.readFileSync(configFilePath, 'utf-8');
      const parsedConfig = JSON.parse(configContent.replace(/^\uFEFF/, ''));
      const skillStates = parseSkillStates(parsedConfig?.skillStates);
      const rawConfig = recursivelyHydrateStrings(parsedConfig, {
        extensionPath: extensionDir,
        CLAUDE_PLUGIN_ROOT: extensionDir,
        workspacePath: workspaceDir,
        '/': path.sep,
        pathSeparator: path.sep,
      }) as unknown as RawExtensionConfig;

      const config = resolveExtensionConfigLocale(rawConfig, this.locale);
      if (skillStates !== undefined) config.skillStates = skillStates;

      if (!config.name) {
        throw new Error(
          `Invalid configuration in ${configFilePath}: missing "name"`,
        );
      }
      validateName(config.name);
      validateExtensionSettingEnvVars(config.settings);
      return { format: 'qwen', config };
    } catch (e) {
      throw new Error(
        `Failed to load extension config from ${configFilePath}: ${getErrorMessage(
          e,
        )}`,
      );
    }
  }

  // ==========================================================================
  // Extension installation/uninstallation
  // 拡張機能のインストール/アンインストール
  // ==========================================================================

  /**
   * Installs an extension.
   *
   * 日本語
   * 拡張機能をインストールする。
   * 【補足】CLI の `qwen extensions install`（packages/cli/src/commands/extensions/install.ts）などから呼ばれる
   * 一括 API。新規インストール（previousExtensionConfig なし）の場合は、内部で
   * prepareExtensionInstall() → commitPreparedExtensionInternal() → disposePreparedExtension() の 2 フェーズを
   * まとめて実行する。コミット後に警告があれば、コミット済みであることを示す ExtensionCommittedWithWarningsError を投げる。
   * 更新（previousExtensionConfig あり）の場合は installExtensionInternal() で準備から確定まで一気に行う。
   */
  async installExtension(
    installMetadata: ExtensionInstallMetadata,
    requestConsent?: (options?: ExtensionRequestOptions) => Promise<void>,
    requestSetting?: (setting: ExtensionSetting) => Promise<string>,
    cwd?: string,
    previousExtensionConfig?: ExtensionConfig,
    initialActivation: InitialExtensionActivation = { scope: 'user' },
    signal?: AbortSignal,
  ): Promise<Extension> {
    if (!previousExtensionConfig) {
      const endMutation = this.beginMutation('installExtension');
      let prepared: PreparedExtensionMutation | undefined;
      try {
        prepared = await this.prepareExtensionInstall({
          installMetadata,
          initialActivation,
          ...(requestConsent ? { requestConsent } : {}),
          ...(requestSetting ? { requestSetting } : {}),
          ...(cwd ? { cwd } : {}),
          ...(signal ? { signal } : {}),
        });
        const committed = await this.commitPreparedExtensionInternal(
          prepared,
          false,
        );
        const warnings = committed.warnings ?? [];
        if (!committed.extension || warnings.length > 0) {
          const reloadWarning = committed.warnings?.find(
            (warning) => warning.code === 'extension_reload_failed',
          );
          const firstWarning = reloadWarning ?? warnings[0];
          const error = new Error(
            `Extension "${prepared.identity.name}" committed with warnings${
              firstWarning
                ? `: ${firstWarning.code}: ${firstWarning.error}`
                : '.'
            }`,
            firstWarning ? { cause: new Error(firstWarning.error) } : undefined,
          ) as ExtensionCommittedWithWarningsError;
          error.code = 'extension_committed_with_warnings';
          error.committed = true;
          error.identity = committed.identity;
          error.warnings = warnings;
          throw error;
        }
        return committed.extension;
      } finally {
        // 【補足】コミット済みでも未コミットでも必ず dispose して、ステージングディレクトリ等を片付ける。
        if (prepared) await this.disposePreparedExtension(prepared);
        endMutation();
      }
    }
    // 【補足】installExtensionInternal の 8・9 番目の引数は (prepareOnly=false, emitMutation=true)。
    // 準備から確定までを 1 回で行い、変更イベントもこの中で発行する。prepareExtensionInstall() は逆に
    // (true, false) を渡し、準備済みハンドルだけを受け取る。
    return (await this.installExtensionInternal(
      installMetadata,
      requestConsent,
      requestSetting,
      cwd,
      previousExtensionConfig,
      initialActivation,
      signal,
      false,
      true,
    )) as Extension;
  }

  // 【補足】新規インストールの準備だけを行い、PreparedExtensionMutation を返す（ディスク上の本番位置にはまだ反映しない）。
  // qwen serve のように、準備と確定の間に別の確認・処理を挟みたい呼び出し元向けの API。
  async prepareExtensionInstall(
    options: PrepareExtensionInstallOptions,
  ): Promise<PreparedExtensionMutation> {
    return (await this.installExtensionInternal(
      { ...options.installMetadata },
      options.requestConsent,
      options.requestSetting,
      options.cwd,
      undefined,
      options.initialActivation,
      options.signal,
      true,
      false,
      options.localSourcePath,
      options.gitCredential,
    )) as PreparedExtensionMutation;
  }

  // 【補足】インストール済み拡張機能の保存済みメタデータを元に、更新の準備を行う。link インストールや
  // メタデータの無いものは更新不可、snapshot 型は ExtensionNotUpdatableError。保存済み git 認証情報があれば復元して使う。
  private async prepareExtensionUpdateFromState(
    extension: Extension,
    signal?: AbortSignal,
  ): Promise<PreparedExtensionMutation> {
    const installMetadata = this.loadInstallMetadata(extension.path);
    if (!installMetadata?.type || installMetadata.type === 'link') {
      throw new Error(`Extension ${extension.name} cannot be updated.`);
    }
    if (installMetadata.type === 'snapshot') {
      throw new ExtensionNotUpdatableError(extension.name);
    }
    const previousConfig = this.loadExtensionConfig({
      extensionDir: extension.path,
    });
    let gitCredential: RuntimeGitCredential | undefined;
    if (installMetadata.credentialPersistence === 'stored') {
      const stored = await resolveStoredGitCredential(extension.path);
      gitCredential = {
        ...stored.credential,
        persistence: 'stored',
        selector: stored.selector,
      };
    }
    return (await this.installExtensionInternal(
      { ...installMetadata },
      undefined,
      undefined,
      undefined,
      previousConfig,
      { scope: 'user' },
      signal,
      true,
      false,
      undefined,
      gitCredential,
    )) as PreparedExtensionMutation;
  }

  // 【補足】更新の有無を確認し、更新があれば準備まで行う公開 API。戻り値は判別可能なユニオン型
  // （discriminated union）で、`upToDate` の true/false によって extension か prepared のどちらかを持つ。
  // 呼び出し側は `if (result.upToDate)` で分岐すると TypeScript が型を自動で絞り込む。
  // 更新確認は github.ts の checkForExtensionUpdate() が行う。
  async prepareExtensionUpdate(
    options: PrepareExtensionUpdateOptions,
  ): Promise<
    | { upToDate: true; extension: Extension }
    | { upToDate: false; prepared: PreparedExtensionMutation }
  > {
    const installMetadata = this.withNetworkPolicy(
      options.extension.installMetadata,
    );
    const extension =
      installMetadata === options.extension.installMetadata
        ? options.extension
        : { ...options.extension, installMetadata };
    const state = await checkForExtensionUpdate(
      extension,
      this,
      options.signal,
    );
    if (state === ExtensionUpdateState.UP_TO_DATE) {
      return { upToDate: true, extension: options.extension };
    }
    if (state === ExtensionUpdateState.NOT_UPDATABLE) {
      throw new ExtensionNotUpdatableError(options.extension.name);
    }
    if (state !== ExtensionUpdateState.UPDATE_AVAILABLE) {
      throw new Error(
        `Extension "${options.extension.name}" update check returned ${state}.`,
      );
    }
    return {
      upToDate: false,
      prepared: await this.prepareExtensionUpdateFromState(
        options.extension,
        options.signal,
      ),
    };
  }

  // 【補足】インストール/更新の中核処理（非常に長いメソッド）。大まかな流れ:
  //  1. 事前検証: ワークスペースが信頼済みか、git 認証情報とインストール種別の整合性など。
  //  2. 取得: 種別に応じて一時ディレクトリへ取得する
  //     - git / github-release: 認証情報付きなら直接 git clone。それ以外はまず GitHub Release を試し、
  //       失敗したら公開アーカイブ or git clone にフォールバック。
  //     - archive-url: アーカイブをダウンロードして展開。npm: レジストリから取得。
  //     - local（アーカイブファイル）: 展開。local / link（ディレクトリ）: そのパスを直接使う。
  //  3. 変換: convertCompatibleExtension() で Gemini/Claude/Agent Plugins 形式を Qwen 形式に揃える。
  //  4. マニフェスト読み込み・各種検証（自動更新時の設定変更禁止、更新対象の存在、ID 不変など）と、
  //     requestConsent によるユーザー同意の取得。
  //  5. ExtensionStore のステージングディレクトリへコピーし、設定値の入力（maybePromptForSettings）、
  //     プラグイン変数の置換、git 認証情報の準備などを行う。
  //  6. prepareOnly なら PreparedExtensionMutation を返す。そうでなければそのままコミットまで行う。
  // 失敗時は finally で一時ディレクトリ・ステージング・準備済み設定などを片付ける（ownershipTransferred が
  // true になった後は、片付けの責任が PreparedExtensionMutation 側へ移る）。
  private async installExtensionInternal(
    installMetadata: ExtensionInstallMetadata,
    requestConsent:
      | ((options?: ExtensionRequestOptions) => Promise<void>)
      | undefined,
    requestSetting:
      | ((setting: ExtensionSetting) => Promise<string>)
      | undefined,
    cwd: string | undefined,
    previousExtensionConfig: ExtensionConfig | undefined,
    initialActivation: InitialExtensionActivation,
    signal: AbortSignal | undefined,
    prepareOnly: boolean,
    emitMutation: boolean,
    localSourcePathOverride?: string,
    gitCredential?: RuntimeGitCredential,
  ): Promise<Extension | PreparedExtensionMutation> {
    if (localSourcePathOverride && installMetadata.type !== 'local') {
      throw new Error('A local source path requires a local install.');
    }
    installMetadata = this.withNetworkPolicy(installMetadata)!;
    const remoteGitInstall =
      installMetadata.type === 'git' ||
      installMetadata.type === 'github-release';
    if (gitCredential && !remoteGitInstall) {
      throw new Error('Git credentials require an HTTPS Git install source.');
    }
    if (gitCredential?.persistence === 'one_time' && previousExtensionConfig) {
      throw new ExtensionNotUpdatableError(previousExtensionConfig.name);
    }
    // 【補足】認証付き git インストールでは、ランダムな 256 ビットの installId を発行する。getExtensionId() は
    // 認証情報を保存する場合（credentialPersistence === 'stored'）と、一度きりの認証で snapshot 型として
    // 記録される場合（下の one_time 分岐）に、この installId を拡張機能 ID として使う。
    // URL 由来の ID にしないのは、認証付きの非公開ソースを URL に依存せず識別するため【推測】。
    if (gitCredential && !installMetadata.installId) {
      installMetadata.installId = randomBytes(32).toString('hex');
    }
    const currentDir = cwd ?? this.workspaceDir;
    const telemetryConfig = this.getTelemetryConfig(currentDir);
    let extension: Extension | null;
    const redactedInstallSource =
      gitCredential?.persistence === 'one_time'
        ? 'credentialed HTTPS Git source'
        : redactUrlCredentials(installMetadata.source);

    // 【補足】`!!x` は値を boolean に変換する慣用句。expectedArtifactGeneration は更新前の成果物の世代番号で、
    // コミット時に「準備中に他の誰かが同じ拡張機能を更新していないか」を検出する楽観的ロックに使う。
    const isUpdate = !!previousExtensionConfig;
    const expectedArtifactGeneration = previousExtensionConfig
      ? ((await this.extensionStore.readSnapshot()).extensions[
          getExtensionId(previousExtensionConfig, installMetadata)
        ]?.artifactGeneration ?? 0)
      : undefined;
    let newExtensionConfig: ExtensionConfig | null = null;
    let localSourcePath: string | undefined;
    let tempDir: string | undefined;
    let convertedSourcePath: string | undefined;
    let stagingPath: string | undefined;
    let archiveSymlinksValidated = false;
    let preparedSettings: PreparedExtensionSettingsMutation | undefined;
    let preparedGitCredential: PreparedStoredGitCredential | undefined;

    let ownershipTransferred = false;
    const endMutation = emitMutation
      ? this.beginMutation('installExtension')
      : () => undefined;
    try {
      // 【補足】信頼されていないフォルダ（ワークスペース）からはインストールさせない。悪意あるリポジトリを開いただけで
      // 拡張機能（任意コードを実行しうる MCP サーバー等）が入るのを防ぐセキュリティ上の制約。
      if (!this.isWorkspaceTrusted) {
        throw new Error(
          `Could not install extension from untrusted folder at ${redactedInstallSource}`,
        );
      }

      const extensionsDir = this.configDir;
      await fs.promises.mkdir(extensionsDir, { recursive: true });

      if (
        !localSourcePathOverride &&
        !path.isAbsolute(installMetadata.source) &&
        (installMetadata.type === 'local' || installMetadata.type === 'link')
      ) {
        installMetadata.source = path.resolve(
          currentDir,
          installMetadata.source,
        );
      }

      // 【補足】Claude のマーケットプレイスを指定されたがプラグイン名が未指定なら、UI にどれを入れるか選ばせる。
      if (
        installMetadata.originSource === 'Claude' &&
        installMetadata.marketplaceConfig &&
        !installMetadata.pluginName
      ) {
        const pluginName = await this.requestChoicePlugin(
          installMetadata.marketplaceConfig,
        );
        installMetadata.pluginName = pluginName;
      }

      if (
        installMetadata.type === 'git' ||
        installMetadata.type === 'github-release'
      ) {
        tempDir = await ExtensionStorage.createTmpDir();
        if (gitCredential) {
          installMetadata.type = 'git';
          installMetadata.releaseTag = undefined;
          installMetadata.gitCommit = await cloneFromGit(
            installMetadata,
            tempDir,
            signal,
            gitCredential,
            gitCredential.persistence === 'one_time',
          );
        } else {
          try {
            const result = await downloadFromGitHubRelease(
              installMetadata,
              tempDir,
              signal,
            );
            if (
              installMetadata.type === 'git' ||
              installMetadata.type === 'github-release'
            ) {
              installMetadata.type = result.type;
              installMetadata.releaseTag = result.tagName;
            }
          } catch (_error) {
            // 【補足】中断（AbortSignal）による失敗ならフォールバックせずそのまま中断を伝える。
            signal?.throwIfAborted();
            // Release extraction may leave a partial destination behind.
            // リリースの展開は、途中まで書かれた展開先を残すことがある。
            await fs.promises.rm(tempDir, { recursive: true, force: true });
            await fs.promises.mkdir(tempDir, { recursive: true });
            // Keep release-first for older Git too: the archive fallback is
            // only a clone replacement, not a release replacement.
            // 古い Git でもリリース優先は維持する: アーカイブへのフォールバックは clone の代替であって、
            // リリースの代替ではない。
            if (await shouldUsePublicGitHubArchiveFallback(installMetadata)) {
              installMetadata.gitCommit =
                await downloadPublicGitHubArchiveFallback(
                  installMetadata,
                  tempDir,
                  signal,
                );
              archiveSymlinksValidated = true;
            } else {
              installMetadata.gitCommit = await cloneFromGit(
                installMetadata,
                tempDir,
                signal,
              );
              if (installMetadata.type === 'github-release') {
                installMetadata.type = 'git';
              }
            }
          }
        }
        localSourcePath = tempDir;
      } else if (installMetadata.type === 'archive-url') {
        tempDir = await ExtensionStorage.createTmpDir();
        await downloadFromArchiveUrl(installMetadata, tempDir, signal);
        localSourcePath = tempDir;
      } else if (installMetadata.type === 'npm') {
        tempDir = await ExtensionStorage.createTmpDir();
        const result = await downloadFromNpmRegistry(
          installMetadata,
          tempDir,
          signal,
        );
        installMetadata.releaseTag = result.version;
        localSourcePath = tempDir;
      } else if (
        installMetadata.type === 'local' &&
        isSupportedArchivePath(
          localSourcePathOverride ?? installMetadata.source,
        )
      ) {
        tempDir = await ExtensionStorage.createTmpDir();
        await extractArchiveFile(
          localSourcePathOverride ?? installMetadata.source,
          tempDir,
          signal,
        );
        localSourcePath = tempDir;
      } else if (
        installMetadata.type === 'local' ||
        installMetadata.type === 'link'
      ) {
        localSourcePath = localSourcePathOverride ?? installMetadata.source;
      } else {
        throw new Error(`Unsupported install type: ${installMetadata.type}`);
      }

      // 【補足】長い非同期処理の区切りごとに signal?.throwIfAborted() を呼び、キャンセル要求があれば
      // AbortError を投げて早期に抜ける（協調的キャンセル）。
      signal?.throwIfAborted();
      try {
        const sourceBeforeConversion = localSourcePath;
        const { extensionDir, originSource, externalContent } =
          await convertCompatibleExtension(
            sourceBeforeConversion,
            installMetadata.pluginName,
            installMetadata.networkPolicy,
            signal,
          );
        signal?.throwIfAborted();

        if (extensionDir !== sourceBeforeConversion) {
          convertedSourcePath = extensionDir;
        }
        localSourcePath = extensionDir;
        installMetadata.originSource = originSource;
        installMetadata.externalContent = externalContent;
        if (externalContent) {
          // The commit recorded above belongs to the outer clone (e.g. the
          // marketplace repo), not plugin content fetched from a nested
          // source; drop it so update checks don't compare the wrong repo.
          // 上で記録したコミットは外側のクローン（例: マーケットプレイスのリポジトリ）のもので、入れ子のソースから
          // 取得したプラグインの内容のものではない。更新確認が誤ったリポジトリと比較しないよう破棄する。
          installMetadata.gitCommit = undefined;
        }

        // 【補足】認証情報の扱い:
        //  - stored（保存する）: 種別を git とし、更新時に保存済み認証情報で再取得できるようにする。
        //  - one_time（一度きり）: 再取得できないので、取得元情報を捨てて 'snapshot' 型として記録する
        //    （以後は更新不可。URL などの機密情報もメタデータに残らない）。
        if (gitCredential?.persistence === 'stored') {
          installMetadata.type = 'git';
          installMetadata.credentialPersistence = 'stored';
        } else if (
          gitCredential?.persistence === 'one_time' &&
          !previousExtensionConfig
        ) {
          installMetadata = {
            source: 'snapshot',
            type: 'snapshot',
            installId: installMetadata.installId,
            ...(originSource ? { originSource } : {}),
            ...(externalContent ? { externalContent: true } : {}),
            ...(installMetadata.pluginName
              ? { pluginName: installMetadata.pluginName }
              : {}),
          };
        }

        newExtensionConfig = this.loadExtensionConfig({
          extensionDir: localSourcePath,
          workspaceDir: currentDir,
        });
        const isAgentPlugin = originSource === 'AgentPlugins';
        const extensionId = getExtensionId(newExtensionConfig, installMetadata);
        if (isAgentPlugin) {
          newExtensionConfig = {
            ...newExtensionConfig,
            mcpServers: await loadAgentPluginMcpServers(
              localSourcePath,
              this.extensionStore.agentPluginDataRoot(extensionId),
            ),
          };
        }

        // 【補足】自動更新では設定値の入力をユーザーに求められないため、設定項目の名前集合が変わった更新は拒否する。
        // （Set 同士の等価判定: サイズが同じで、一方の全要素が他方に含まれる）
        if (isUpdate && installMetadata.autoUpdate) {
          const oldSettings = new Set(
            previousExtensionConfig.settings?.map((s) => s.name) || [],
          );
          const newSettings = new Set(
            newExtensionConfig.settings?.map((s) => s.name) || [],
          );

          const settingsAreEqual =
            oldSettings.size === newSettings.size &&
            [...oldSettings].every((value) => newSettings.has(value));

          if (!settingsAreEqual && installMetadata.autoUpdate) {
            throw new Error(
              `Extension "${newExtensionConfig.name}" has settings changes and cannot be auto-updated. Please update manually.`,
            );
          }
        }

        const newExtensionName = newExtensionConfig.name;
        const previous = this.getLoadedExtensions().find(
          (installed) =>
            installed.name.toLowerCase() === newExtensionName.toLowerCase(),
        );
        if (isUpdate && !previous) {
          throw new Error(
            `Extension "${newExtensionName}" was not already installed, cannot update it.`,
          );
        } else if (!isUpdate && previous) {
          throw new Error(
            `Extension "${newExtensionName}" is already installed. Please uninstall it first.`,
          );
        }

        // 【補足】ここから同意画面用の情報収集。新しい内容（commands/skills/subagents/workflows）と、更新なら
        // 旧内容（previous*）を集め、requestConsent に渡して差分を見せる。
        const commands = isAgentPlugin
          ? []
          : await loadCommandsFromDir(`${localSourcePath}/commands`);
        const previousCommands = previous?.commands ?? [];

        const skills = isAgentPlugin
          ? await loadAgentPluginSkills(localSourcePath)
          : await loadSkillsFromDir(`${localSourcePath}/skills`);
        const previousSkills = previous?.skills ?? [];

        const subagents = isAgentPlugin
          ? []
          : await loadSubagentFromDir(`${localSourcePath}/agents`);
        const previousSubagents = previous?.agents ?? [];

        // Resolve environment variables the way loading does, so consent lists
        // the workflows that will load, without rewriting the saved manifest.
        // A copied install replaces each symlink with its target, so consent
        // follows links there; a linked extension loads the source as-is.
        //
        // 日本語
        // 読み込み時と同じ方法で環境変数を解決し、保存されるマニフェストは書き換えずに、実際に読み込まれる
        // ワークフローを同意画面に列挙する。コピー型のインストールでは各シンボリックリンクがリンク先の実体に
        // 置き換わるので、同意でもリンクを辿る。リンク型の拡張機能はソースをそのまま読み込む。
        const workflowConfig = resolveEnvVarsInObject({
          name: newExtensionConfig.name,
          displayName: newExtensionConfig.displayName,
          workflows: newExtensionConfig.workflows,
        });
        const workflows = isAgentPlugin
          ? []
          : await loadExtensionWorkflows(
              localSourcePath,
              {
                name: workflowConfig.name,
                displayName: workflowConfig.displayName,
              },
              workflowConfig.workflows,
              { followSymlinks: installMetadata.type !== 'link' },
            );
        const previousWorkflows = previous?.workflows ?? [];

        // 【補足】ユーザーの同意を求める。引数で渡されたコールバックを優先し、無ければコンストラクタで設定したもの。
        // ユーザーが拒否した場合、コールバックが例外を投げてインストール全体が中止される
        // （例: packages/cli/src/commands/extensions/consent.ts の 'Installation cancelled ...'）。
        if (requestConsent) {
          await requestConsent({
            extensionConfig: newExtensionConfig,
            commands,
            skills,
            subagents,
            previousExtensionConfig,
            previousCommands,
            previousSkills,
            previousSubagents,
            workflows,
            previousWorkflows,
            originSource,
          });
        } else {
          await this.requestConsent({
            extensionConfig: newExtensionConfig,
            commands,
            skills,
            subagents,
            previousExtensionConfig,
            previousCommands,
            previousSkills,
            previousSubagents,
            workflows,
            previousWorkflows,
            originSource,
          });
        }

        const destinationPath = path.join(this.configDir, newExtensionName);
        if (isUpdate && previous?.id !== extensionId) {
          throw new Error(
            `Extension "${newExtensionName}" changed its stable id during update.`,
          );
        }
        // 【補足】更新時は旧設定値を引き継ぐために読み出しておく。
        let previousSettings: Record<string, string> | undefined;
        if (isUpdate) {
          previousSettings = await getEnvContents(
            previousExtensionConfig,
            extensionId,
          );
        }
        // 【補足】ExtensionStore 管理下のステージングディレクトリ（storeDir/staging/transaction-XXXXXX）を作り、
        // そこへ拡張機能をコピーする。本番の配置先（destinationPath）へはコミット時に入れ替える。
        // link 型はコピーせず、ステージングにはメタデータ等だけを置く。
        stagingPath = await this.extensionStore.createStagingDirectory();

        if (installMetadata.type !== 'link') {
          if (
            archiveSymlinksValidated &&
            localSourcePath !== sourceBeforeConversion
          ) {
            // archiveSymlinksValidated was only ever proven for
            // sourceBeforeConversion. `isAgentPlugin` is true only when
            // convertCompatibleExtension left the directory unchanged
            // (extension-converter.ts's AgentPlugins branch never reassigns
            // its output dir), so gating this on `isAgentPlugin` as well
            // would make it unreachable: every branch that actually moves
            // the tree sets a different originSource. A converter that
            // restructures the tree while preserving symlinks (today's
            // Gemini/Claude/Qoder converters materialize links instead, but
            // that's not an invariant) would otherwise carry stale trust
            // onto a directory that was never actually checked.
            //
            // 日本語
            // archiveSymlinksValidated が証明しているのは sourceBeforeConversion についてだけである。`isAgentPlugin` が
            // true になるのは convertCompatibleExtension がディレクトリを変更しなかったときだけ（extension-converter.ts の
            // AgentPlugins 分岐は出力ディレクトリを再代入しない）なので、ここに `isAgentPlugin` の条件まで加えると
            // 到達不能になってしまう: 実際にツリーを移す分岐はどれも別の originSource を設定するからである。
            // シンボリックリンクを保ったままツリーを組み替えるコンバーター（現在の Gemini/Claude/Qoder コンバーターは
            // 代わりにリンクを実体化するが、それは不変条件ではない）があった場合、実際には検査されていないディレクトリに
            // 古い信頼を持ち越してしまう。そのためここで改めて検査する。
            await assertDirectorySymlinksAreSafe(localSourcePath, signal);
          }
          await copyExtension(localSourcePath, stagingPath, {
            skipSymlinks: isAgentPlugin && !archiveSymlinksValidated,
            excludeRootGitDirectory: remoteGitInstall,
          });
        }
        // 【補足】ソースに紛れ込んだ認証情報の selector ファイルを必ず除去してから、保存型の認証情報なら
        // 既存の selector を書くか、新しく保存の準備（コミットで確定、破棄で削除）をする。
        await removeGitCredentialSelector(stagingPath);
        if (gitCredential?.persistence === 'stored') {
          if (gitCredential.selector) {
            await writeGitCredentialSelector(
              stagingPath,
              gitCredential.selector,
            );
          } else {
            preparedGitCredential = await prepareStoredGitCredential(
              stagingPath,
              gitCredential,
            );
          }
        }

        // 【補足】設定値の入力。`.env` はステージング側へ書き、キーチェーン操作は遅延（最後の引数 true）させて、
        // コミット時に preparedSettings.commit() で確定する（extensionSettings.ts 参照）。
        if (isUpdate) {
          preparedSettings = await maybePromptForSettings(
            newExtensionConfig,
            extensionId,
            requestSetting || this.requestSetting || promptForSetting,
            previousExtensionConfig,
            previousSettings,
            path.join(stagingPath, EXTENSION_SETTINGS_FILENAME),
            true,
          );
        } else {
          preparedSettings = await maybePromptForSettings(
            newExtensionConfig,
            extensionId,
            requestSetting || this.requestSetting || promptForSetting,
            undefined,
            undefined,
            path.join(stagingPath, EXTENSION_SETTINGS_FILENAME),
            true,
          );
        }

        // Perform variable replacement in extension files (e.g., ${CLAUDE_PLUGIN_ROOT}) for Claude extensions
        // Claude 拡張機能では、拡張機能ファイル内の変数（例: ${CLAUDE_PLUGIN_ROOT}）を置換する
        // 【補足】置換後のパスはステージングではなく最終配置先（destinationPath）を指すようにする。
        const hooksDir = path.join(stagingPath, 'hooks');
        const configHooksPath =
          typeof newExtensionConfig.hooks === 'string'
            ? path.isAbsolute(newExtensionConfig.hooks)
              ? newExtensionConfig.hooks
              : path.join(stagingPath, newExtensionConfig.hooks)
            : null;

        const usesPluginVariables =
          originSource === 'Claude' || originSource === 'Qoder';
        // ${CLAUDE_PLUGIN_ROOT} in markdown is how plugin authors reference their
        // own scripts, so it resolves on every Claude/Qoder install regardless of
        // whether the plugin ships hooks. The hook-conditional rewrites below stay
        // gated on a hooks source.
        // Markdown 内の ${CLAUDE_PLUGIN_ROOT} は、プラグイン作者が自分のスクリプトを参照する手段なので、
        // プラグインがフックを同梱しているかどうかに関係なく、Claude/Qoder のインストールでは常に解決する。
        // 下のフック依存の書き換えは、引き続きフックのソースがある場合に限る。
        if (usesPluginVariables) {
          try {
            replacePluginRootInMarkdown(stagingPath, destinationPath);
          } catch (error) {
            debugLogger.error('Plugin root markdown replacement failed', error);
          }
        }
        if (
          usesPluginVariables &&
          (fs.existsSync(hooksDir) ||
            (configHooksPath && fs.existsSync(configHooksPath)))
        ) {
          try {
            await performVariableReplacement(stagingPath, destinationPath);
          } catch (error) {
            debugLogger.error('Variable replacement failed', error);
          }
        }

        // 【補足】インストールメタデータ（取得元など）を書き、ステージング上で実際に読み込めるかを
        // throwOnError で検証する（壊れた拡張機能を本番位置へ配置しないため）。
        const metadataString = JSON.stringify(installMetadata, null, 2);
        const metadataPath = path.join(stagingPath, INSTALL_METADATA_FILENAME);
        await atomicWriteFile(metadataPath, metadataString);

        const stagedExtension = await this.loadExtension(
          { extensionDir: stagingPath, workspaceDir: currentDir },
          { throwOnError: true },
        );
        if (!stagedExtension) {
          throw new Error('Prepared extension could not be loaded.');
        }

        signal?.throwIfAborted();
        // 【補足】prepareOnly の場合: 後片付けが必要な一時パス（cleanupPaths）と、設定・認証情報の commit/discard
        // 関数をまとめた PreparedExtensionMutation を作って返す。preparedMutations に登録し、ownershipTransferred を
        // true にすることで、finally での片付けを止め、責任を呼び出し側（commit/dispose）へ移す。
        // ユーザー入力のパス（local / link）は削除対象に含めない点に注意。
        if (prepareOnly) {
          const cleanupPaths = [
            tempDir,
            convertedSourcePath !== tempDir ? convertedSourcePath : undefined,
            localSourcePath !== tempDir &&
            localSourcePath !== convertedSourcePath &&
            installMetadata.type !== 'link' &&
            installMetadata.type !== 'local'
              ? localSourcePath
              : undefined,
          ].filter((value): value is string => !!value);
          const prepared: PreparedExtensionMutation = {
            operation: isUpdate ? 'update' : 'install',
            identity: { id: extensionId, name: newExtensionName },
            version: stagedExtension.version,
            ...(expectedArtifactGeneration === undefined
              ? {}
              : { expectedArtifactGeneration }),
            installMetadata,
            config: newExtensionConfig,
            ...(previousExtensionConfig
              ? { previousConfig: previousExtensionConfig }
              : {}),
            initialActivation,
            stagingDirectory: stagingPath,
            destinationDirectory: destinationPath,
            currentDir,
            cleanupPaths,
            ...(preparedSettings
              ? {
                  commitSettings: preparedSettings.commit,
                  discardSettings: preparedSettings.discard,
                }
              : {}),
            ...(preparedGitCredential
              ? {
                  credentialStorage: preparedGitCredential.storageType,
                  commitGitCredential: preparedGitCredential.commit,
                  discardGitCredential: preparedGitCredential.discard,
                }
              : gitCredential?.selector
                ? { credentialStorage: gitCredential.selector.backend }
                : {}),
            settingsActivated: false,
            gitCredentialActivated: false,
            consumed: false,
            disposed: false,
          };
          this.preparedMutations.add(prepared);
          ownershipTransferred = true;
          return prepared;
        }
        // 【補足】prepareOnly でない場合（更新の一括実行）: ここでそのままストアへコミットする。commitArtifact() が
        // ステージングを本番位置へ入れ替え、世代番号を進めた新スナップショットを返す。
        const snapshot = await this.extensionStore.commitArtifact({
          operation: isUpdate ? 'update' : 'install',
          identity: { id: extensionId, name: newExtensionName },
          stagingDirectory: stagingPath,
          destinationDirectory: destinationPath,
          ...(!isUpdate ? { initialActivation } : {}),
          ...(expectedArtifactGeneration === undefined
            ? {}
            : { expectedArtifactGeneration }),
        });
        preparedGitCredential?.commit();
        preparedGitCredential = undefined;
        await preparedSettings?.commit().catch((error) => {
          debugLogger.warn(
            `Extension "${newExtensionName}" settings compatibility cleanup failed: ${getErrorMessage(error)}`,
          );
        });
        preparedSettings = undefined;
        // 【補足】コミットでステージングディレクトリは本番位置へ移動済みなので、finally で削除しないよう undefined にする。
        stagingPath = undefined;

        // 【補足】本番位置から読み直してキャッシュに反映する。ここでの失敗は「コミット済みだが読み込めない」状態なので、
        // 通常のエラーではなく ExtensionCommittedWithWarningsError（committed: true）を投げる。
        try {
          extension = await this.loadExtension(
            {
              extensionDir: destinationPath,
            },
            { throwOnError: true },
          );
          if (!extension) throw new Error('Extension not found after commit.');
        } catch (reloadError) {
          this.extensionCache?.delete(newExtensionName);
          this.applyStoreActivation(snapshot);
          const warnings = [
            {
              code: 'extension_reload_failed',
              error: getErrorMessage(reloadError),
            },
          ];
          await this.refreshTools().catch((error) => {
            warnings.push({
              code: 'extension_runtime_refresh_failed',
              error: getErrorMessage(error),
            });
            debugLogger.warn(
              `Extension "${newExtensionName}" was committed, but runtime refresh failed: ${getErrorMessage(error)}`,
            );
          });
          const error = new Error(
            `Extension "${newExtensionName}" committed but could not be reloaded: ${getErrorMessage(reloadError)}`,
            { cause: reloadError },
          ) as ExtensionCommittedWithWarningsError;
          error.code = 'extension_committed_with_warnings';
          error.committed = true;
          error.identity = { id: extensionId, name: newExtensionName };
          error.warnings = warnings;
          throw error;
        }

        if (this.extensionCache) {
          this.extensionCache.set(extension.name, extension);
        }

        if (isUpdate) {
          logExtensionUpdateEvent(
            telemetryConfig,
            new ExtensionUpdateEvent(
              newExtensionConfig.name,
              getExtensionId(newExtensionConfig, installMetadata),
              newExtensionConfig.version,
              previousExtensionConfig.version,
              installMetadata.type,
              'success',
            ),
          );
        } else {
          logExtensionInstallEvent(
            telemetryConfig,
            new ExtensionInstallEvent(
              newExtensionConfig.name,
              newExtensionConfig!.version,
              redactedInstallSource,
              'success',
            ),
          );
        }
        if (this.extensionCache) this.applyStoreActivation(snapshot);
        await this.refreshTools().catch((error) => {
          debugLogger.warn(
            `Extension "${newExtensionName}" was installed, but runtime refresh failed: ${getErrorMessage(error)}`,
          );
        });
      } finally {
        // 【補足】後片付け。ownershipTransferred（準備済みハンドルとして返した）なら何もしない。
        // それ以外では、未確定の認証情報・設定を破棄し、ステージング・一時ディレクトリ・変換結果を削除する。
        // ユーザーが指定した local / link のソースパスは決して削除しない。
        if (!ownershipTransferred && preparedGitCredential) {
          await preparedGitCredential.discard().catch((error) => {
            debugLogger.warn(
              `Failed to discard prepared extension Git credentials: ${getErrorMessage(error)}`,
            );
          });
        }
        if (!ownershipTransferred && preparedSettings) {
          await preparedSettings.discard().catch((error) => {
            debugLogger.warn(
              `Failed to discard prepared extension settings: ${getErrorMessage(error)}`,
            );
          });
        }
        if (stagingPath && !ownershipTransferred) {
          await fs.promises.rm(stagingPath, {
            recursive: true,
            force: true,
          });
          stagingPath = undefined;
        }
        if (tempDir && !ownershipTransferred) {
          await fs.promises.rm(tempDir, { recursive: true, force: true });
        }
        if (
          convertedSourcePath &&
          convertedSourcePath !== tempDir &&
          !ownershipTransferred
        ) {
          await fs.promises.rm(convertedSourcePath, {
            recursive: true,
            force: true,
          });
        }
        if (
          localSourcePath &&
          localSourcePath !== tempDir &&
          localSourcePath !== convertedSourcePath &&
          installMetadata.type !== 'link' &&
          installMetadata.type !== 'local' &&
          !ownershipTransferred
        ) {
          await fs.promises.rm(localSourcePath, {
            recursive: true,
            force: true,
          });
        }
      }
      return extension;
    } catch (error) {
      // 【補足】失敗時: テレメトリに拡張機能名などを記録するため、可能ならマニフェストを読み直してから
      // 一時ディレクトリを片付け、失敗イベント（コミット済み警告なら更新は 'success'）を記録して例外を再送出する。
      if (!newExtensionConfig && localSourcePath) {
        try {
          newExtensionConfig = this.loadExtensionConfig({
            extensionDir: localSourcePath,
            workspaceDir: currentDir,
          });
        } catch {
          // Ignore error
          // エラーは無視する
        }
      }
      if (tempDir) {
        await fs.promises.rm(tempDir, { recursive: true, force: true });
      }
      if (convertedSourcePath && convertedSourcePath !== tempDir) {
        await fs.promises.rm(convertedSourcePath, {
          recursive: true,
          force: true,
        });
      }
      const config = newExtensionConfig ?? previousExtensionConfig;
      const extensionId = config
        ? getExtensionId(config, installMetadata)
        : undefined;
      if (isUpdate) {
        logExtensionUpdateEvent(
          telemetryConfig,
          new ExtensionUpdateEvent(
            config?.name ?? '',
            extensionId ?? '',
            newExtensionConfig?.version ?? '',
            previousExtensionConfig.version,
            installMetadata.type,
            isExtensionCommittedWithWarningsError(error) ? 'success' : 'error',
          ),
        );
      } else {
        logExtensionInstallEvent(
          telemetryConfig,
          new ExtensionInstallEvent(
            newExtensionConfig?.name ?? '',
            newExtensionConfig?.version ?? '',
            redactedInstallSource,
            'error',
          ),
        );
      }
      throw error;
    } finally {
      endMutation();
    }
  }

  // 【補足】prepareExtensionInstall()/prepareExtensionUpdate() で得たハンドルを確定させる公開 API
  // （変更イベントを発行する版）。
  async commitPreparedExtension(
    prepared: PreparedExtensionMutation,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<CommittedExtensionMutation> {
    return await this.commitPreparedExtensionInternal(
      prepared,
      true,
      onCommitted,
    );
  }

  // 【補足】準備済みハンドルの確定処理。流れ:
  //  1. このマネージャーが発行したハンドルか、未使用か（consumed）を確認し、使用済みに印を付ける。
  //  2. ステージングを再読み込みし、ID・名前・バージョンが準備時から変わっていないことを確認
  //     （準備〜確定の間にステージングが改ざんされていないことの検証）。
  //  3. ExtensionStore.commitArtifact() で本番位置へ入れ替え（ここが「確定」の境界）。git 認証情報も確定。
  //  4. 以降の失敗（設定の確定・再読み込み・ツール再読み込み）は例外にせず warnings に積む。
  //  5. テレメトリを記録して CommittedExtensionMutation を返す。
  private async commitPreparedExtensionInternal(
    prepared: PreparedExtensionMutation,
    emitMutation: boolean,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<CommittedExtensionMutation> {
    if (!this.preparedMutations.has(prepared)) {
      throw new InvalidPreparedExtensionError();
    }
    if (prepared.consumed) throw new PreparedExtensionConsumedError();
    prepared.consumed = true;
    const endMutation = emitMutation
      ? this.beginMutation(
          prepared.operation === 'update'
            ? 'updateExtension'
            : 'installExtension',
        )
      : () => undefined;
    try {
      let snapshot: ExtensionStoreSnapshot;
      try {
        const stagedExtension = await this.loadExtension(
          {
            extensionDir: prepared.stagingDirectory,
            workspaceDir: prepared.currentDir,
          },
          { throwOnError: true },
        );
        if (!stagedExtension) {
          throw new Error('Prepared extension could not be loaded.');
        }
        if (
          stagedExtension.id !== prepared.identity.id ||
          stagedExtension.name !== prepared.identity.name ||
          stagedExtension.version !== prepared.version
        ) {
          throw new Error('Prepared extension identity changed before commit.');
        }
        snapshot = await this.extensionStore.commitArtifact({
          operation: prepared.operation,
          identity: prepared.identity,
          stagingDirectory: prepared.stagingDirectory,
          destinationDirectory: prepared.destinationDirectory,
          ...(prepared.operation === 'install'
            ? { initialActivation: prepared.initialActivation }
            : {
                expectedArtifactGeneration:
                  prepared.expectedArtifactGeneration ?? 0,
              }),
        });
        prepared.commitGitCredential?.();
        prepared.gitCredentialActivated = true;
        prepared.settingsActivated = true;
      } catch (error) {
        const telemetryConfig = this.getTelemetryConfig(prepared.currentDir);
        if (prepared.operation === 'update' && prepared.previousConfig) {
          logExtensionUpdateEvent(
            telemetryConfig,
            new ExtensionUpdateEvent(
              prepared.identity.name,
              prepared.identity.id,
              prepared.version,
              prepared.previousConfig.version,
              prepared.installMetadata.type,
              'error',
            ),
          );
        } else {
          logExtensionInstallEvent(
            telemetryConfig,
            new ExtensionInstallEvent(
              prepared.identity.name,
              prepared.version,
              redactUrlCredentials(prepared.installMetadata.source),
              'error',
            ),
          );
        }
        throw error;
      }
      // 【補足】`NonNullable<T>` は T から null/undefined を除いた型。ここでは warnings 配列の要素型を流用している。
      const warnings: NonNullable<CommittedExtensionMutation['warnings']> = [];
      onCommitted?.(snapshot.generation);
      try {
        await prepared.commitSettings?.();
      } catch (error) {
        warnings.push({
          code: 'extension_settings_legacy_sync_failed',
          error: getErrorMessage(error),
        });
      }
      let extension: Extension | undefined;
      try {
        extension =
          (await this.loadExtension(
            {
              extensionDir: prepared.destinationDirectory,
            },
            { throwOnError: true },
          )) ?? undefined;
        if (!extension) throw new Error('Extension not found after commit.');
        this.extensionCache?.set(extension.name, extension);
        this.applyStoreActivation(snapshot);
      } catch (error) {
        this.extensionCache?.delete(prepared.identity.name);
        this.applyStoreActivation(snapshot);
        warnings.push({
          code: 'extension_reload_failed',
          error: getErrorMessage(error),
        });
      }

      const telemetryConfig = this.getTelemetryConfig(prepared.currentDir);
      if (prepared.operation === 'update' && prepared.previousConfig) {
        logExtensionUpdateEvent(
          telemetryConfig,
          new ExtensionUpdateEvent(
            prepared.identity.name,
            prepared.identity.id,
            prepared.version,
            prepared.previousConfig.version,
            prepared.installMetadata.type,
            'success',
          ),
        );
      } else {
        logExtensionInstallEvent(
          telemetryConfig,
          new ExtensionInstallEvent(
            prepared.identity.name,
            prepared.version,
            redactUrlCredentials(prepared.installMetadata.source),
            'success',
          ),
        );
      }
      try {
        await this.refreshTools();
      } catch (error) {
        warnings.push({
          code: 'extension_runtime_refresh_failed',
          error: getErrorMessage(error),
        });
      }
      for (const error of await this.cleanupPreparedExtension(prepared)) {
        warnings.push({
          code: 'extension_temp_cleanup_failed',
          error: getErrorMessage(error),
        });
      }
      return {
        identity: prepared.identity,
        version: prepared.version,
        generation: snapshot.generation,
        ...(extension ? { extension } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    } finally {
      endMutation();
    }
  }

  // 【補足】準備済みハンドルを破棄する公開 API。コミット済み・未コミットのどちらでも呼んでよく、
  // 未確定の設定/認証情報の破棄と一時ファイルの削除を行う。削除失敗はログに出すだけで例外にしない。
  async disposePreparedExtension(
    prepared: PreparedExtensionMutation,
  ): Promise<void> {
    if (!this.preparedMutations.has(prepared)) {
      throw new InvalidPreparedExtensionError();
    }
    for (const error of await this.cleanupPreparedExtension(prepared)) {
      debugLogger.warn(
        `Failed to clean prepared extension files: ${getErrorMessage(error)}`,
      );
    }
  }

  // 【補足】準備済みハンドルの後片付け本体。発生したエラーの配列を返す（例外は投げない）。
  //  - settingsActivated / gitCredentialActivated が false（= 未コミット）のときだけ discard を呼ぶ。
  //  - ステージングと cleanupPaths を削除する。試行は最大 2 回で、2 回目は 1 回目に失敗したパスだけを再試行する。
  //  - エラーが 1 つも無ければ disposed = true にし、以後の呼び出しは何もしない（冪等）。
  // flatMap で「失敗した結果だけを 1 要素の配列に、成功は空配列に」変換して理由を集めている。
  private async cleanupPreparedExtension(
    prepared: PreparedExtensionMutation,
  ): Promise<unknown[]> {
    if (prepared.disposed) return [];
    const settingsCleanup =
      !prepared.settingsActivated && prepared.discardSettings
        ? await Promise.allSettled([prepared.discardSettings()])
        : [];
    const credentialCleanup =
      !prepared.gitCredentialActivated && prepared.discardGitCredential
        ? await Promise.allSettled([prepared.discardGitCredential()])
        : [];
    const settingsErrors = settingsCleanup.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    const credentialErrors = credentialCleanup.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    const paths = [prepared.stagingDirectory, ...prepared.cleanupPaths];
    let failedPaths = paths;
    let pathErrors: unknown[] = [];
    for (let attempt = 0; attempt < 2 && failedPaths.length > 0; attempt++) {
      const results = await Promise.allSettled(
        failedPaths.map(async (target) =>
          fs.promises.rm(target, { recursive: true, force: true }),
        ),
      );
      pathErrors = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      failedPaths = failedPaths.filter(
        (_target, index) => results[index]?.status === 'rejected',
      );
    }
    const errors = [...settingsErrors, ...credentialErrors, ...pathErrors];
    prepared.disposed = errors.length === 0;
    return errors;
  }

  /**
   * Uninstalls an extension.
   *
   * 日本語
   * 拡張機能をアンインストールする。
   * 【補足】extensionIdentifier は拡張機能名、またはインストール元（source）のどちらでもよい（大文字小文字無視）。
   * link 型は実体（リンク元）を消さず、拡張機能ディレクトリ内のメタデータ側だけを対象にする。
   * isUpdate が true のときは更新の一部としての削除で、保存済み git 認証情報・ユーザー設定（お気に入り等）の
   * 後片付けとツール再読み込みを省く。
   * CLI の `qwen extensions uninstall`（packages/cli/src/commands/extensions/uninstall.ts）から呼ばれる。
   */
  async uninstallExtension(
    extensionIdentifier: string,
    isUpdate: boolean,
    cwd?: string,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const endMutation = this.beginMutation('uninstallExtension');
    try {
      const currentDir = cwd ?? this.workspaceDir;
      const telemetryConfig = this.getTelemetryConfig(currentDir);
      const installedExtensions = this.getLoadedExtensions();
      const extension = installedExtensions.find(
        (installed) =>
          installed.config.name.toLowerCase() ===
            extensionIdentifier.toLowerCase() ||
          installed.installMetadata?.source.toLowerCase() ===
            extensionIdentifier.toLowerCase(),
      );
      if (!extension) {
        throw new Error(`Extension not found.`);
      }
      return await this.uninstallExtensionPolicy(
        { id: extension.id, name: extension.name },
        extension.installMetadata?.type === 'link'
          ? path.join(this.configDir, extension.name)
          : extension.path,
        isUpdate,
        telemetryConfig,
        onCommitted,
        extension.installMetadata?.credentialPersistence === 'stored',
      );
    } finally {
      endMutation();
    }
  }

  // 【補足】ID 指定版のアンインストール。読み込みキャッシュに無い（読み込みに失敗した）拡張機能でも、
  // ストアのポリシー情報から配置先を割り出して削除できる。ストアに無い、または宣言のみ（declarationOnly。
  // 実体がインストールされていない）の場合は何もせず現在のスナップショットを返す。
  async uninstallExtensionById(
    extensionId: string,
    isUpdate: boolean,
    cwd?: string,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const endMutation = this.beginMutation('uninstallExtension');
    try {
      const snapshot = await this.extensionStore.readSnapshot();
      const policy = snapshot.extensions[extensionId];
      if (!policy || policy.declarationOnly) return snapshot;
      const extension = this.getLoadedExtensions().find(
        (candidate) => candidate.id === extensionId,
      );
      const destinationDirectory =
        extension && extension.installMetadata?.type !== 'link'
          ? extension.path
          : path.join(this.configDir, policy.name);
      const installMetadata =
        extension?.installMetadata ??
        this.loadInstallMetadata(destinationDirectory);
      return await this.uninstallExtensionPolicy(
        { id: extensionId, name: policy.name },
        destinationDirectory,
        isUpdate,
        this.getTelemetryConfig(cwd ?? this.workspaceDir),
        onCommitted,
        installMetadata?.credentialPersistence === 'stored',
      );
    } finally {
      endMutation();
    }
  }

  // 【補足】アンインストールの共通本体。流れ:
  //  1. 保存済み git 認証情報があれば、削除の準備をする（ディレクトリが消える前に selector を読む必要があるため）。
  //  2. commitArtifact({ operation: 'uninstall' }) でストアから削除し、キャッシュからも外す。
  //  3. 更新の一部なら（isUpdate）ここで終了。そうでなければ認証情報・ユーザー設定（お気に入り等）を削除し、
  //     ツールを再読み込みする。これらの失敗は warnings に積む（削除自体は確定済みのため）。
  private async uninstallExtensionPolicy(
    identity: { id: string; name: string },
    destinationDirectory: string,
    isUpdate: boolean,
    telemetryConfig: Config,
    onCommitted?: ExtensionCommitCallback,
    hasStoredGitCredential = false,
  ): Promise<ExtensionStoreMutationResult> {
    let deleteGitCredential: (() => Promise<void>) | undefined;
    let credentialCleanupError: unknown;
    if (hasStoredGitCredential && !isUpdate) {
      try {
        deleteGitCredential =
          await prepareStoredGitCredentialDeletion(destinationDirectory);
      } catch (error) {
        credentialCleanupError = error;
      }
    }
    const snapshot = await this.extensionStore.commitArtifact({
      operation: 'uninstall',
      identity,
      destinationDirectory,
    });
    onCommitted?.(snapshot.generation);
    this.extensionCache?.delete(identity.name);
    if (isUpdate) return snapshot;
    const warnings: NonNullable<ExtensionStoreMutationResult['warnings']> = [];
    if (deleteGitCredential) {
      try {
        await deleteGitCredential();
      } catch (error) {
        credentialCleanupError = error;
      }
    }
    if (credentialCleanupError) {
      warnings.push({
        code: 'extension_credential_cleanup_failed',
        error: getErrorMessage(credentialCleanupError),
      });
    }
    try {
      this.preferencesStore.clear(identity.name);
    } catch (error) {
      debugLogger.warn(
        `Extension "${identity.name}" was uninstalled, but preference cleanup failed: ${getErrorMessage(error)}`,
      );
      warnings.push({
        code: 'extension_preferences_cleanup_failed',
        error: getErrorMessage(error),
      });
    }
    try {
      await this.refreshTools();
    } catch (error) {
      debugLogger.warn(
        `Extension "${identity.name}" was uninstalled, but runtime refresh failed: ${getErrorMessage(error)}`,
      );
      warnings.push({
        code: 'extension_runtime_refresh_failed',
        error: getErrorMessage(error),
      });
    }
    logExtensionUninstall(
      telemetryConfig,
      new ExtensionUninstallEvent(identity.name, 'success'),
    );
    return warnings.length > 0 ? { ...snapshot, warnings } : snapshot;
  }

  // 【補足】旧来のワークスペース単位の拡張機能を、ユーザー拡張機能として local インストールし直す移行処理。
  // インストールに失敗した拡張機能名の一覧を返す。コミット済みで再読み込み以外の警告だけなら成功扱い。
  async performWorkspaceExtensionMigration(
    extensions: Extension[],
    requestConsent: (options?: ExtensionRequestOptions) => Promise<void>,
    requestSetting?: (setting: ExtensionSetting) => Promise<string>,
  ): Promise<string[]> {
    const failedInstallNames: string[] = [];

    for (const extension of extensions) {
      try {
        const installMetadata: ExtensionInstallMetadata = {
          source: extension.path,
          type: 'local',
          originSource: extension.installMetadata?.originSource || 'QwenCode',
        };
        await this.installExtension(
          installMetadata,
          requestConsent,
          requestSetting,
        );
      } catch (error) {
        if (
          isExtensionCommittedWithWarningsError(error) &&
          !error.warnings.some(
            (warning) => warning.code === 'extension_reload_failed',
          )
        ) {
          continue;
        }
        failedInstallNames.push(extension.config.name);
      }
    }
    return failedInstallNames;
  }

  // 【補足】読み込み済みの全拡張機能について更新の有無を並行に確認し、状態が変わるたびに callback で通知する。
  // schedule は各確認タスクの実行方法を差し替えるための関数（同時実行数の制限などに使う。既定はそのまま実行）。
  // `<T>(task: () => Promise<T>) => Promise<T>` はジェネリックな関数型。
  // 個々の確認失敗は ERROR 状態として通知するが、中断（AbortSignal）だけは例外として呼び出し元へ伝える。
  async checkForAllExtensionUpdates(
    callback: (extensionName: string, state: ExtensionUpdateState) => void,
    signal?: AbortSignal,
    schedule: <T>(task: () => Promise<T>) => Promise<T> = async (task) =>
      await task(),
  ): Promise<void> {
    const extensions = this.getLoadedExtensions();
    const promises: Array<Promise<void>> = [];
    for (const extension of extensions) {
      if (!extension.installMetadata) {
        callback(extension.name, ExtensionUpdateState.NOT_UPDATABLE);
        continue;
      }
      const installMetadata = this.withNetworkPolicy(extension.installMetadata);
      const extensionForUpdate =
        installMetadata === extension.installMetadata
          ? extension
          : { ...extension, installMetadata };
      callback(extension.name, ExtensionUpdateState.CHECKING_FOR_UPDATES);
      promises.push(
        schedule(
          async () =>
            await checkForExtensionUpdate(extensionForUpdate, this, signal),
        )
          .then((state) => callback(extension.name, state))
          .catch(() => {
            signal?.throwIfAborted();
            callback(extension.name, ExtensionUpdateState.ERROR);
          }),
      );
    }
    const results = await Promise.allSettled(promises);
    signal?.throwIfAborted();
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (rejected) throw rejected.reason;
  }

  // 【補足】拡張機能 1 件を更新する（準備 → 確定 → 破棄 を一括で行う）。進捗は callback で通知する。
  // すでに UPDATING なら二重実行を避けて何もしない。種別不明・snapshot・link は更新できないので例外。
  async updateExtension(
    extension: Extension,
    currentState: ExtensionUpdateState,
    callback: (extensionName: string, state: ExtensionUpdateState) => void,
    enableExtensionReloading: boolean = true,
    signal?: AbortSignal,
  ): Promise<ExtensionUpdateInfo | undefined> {
    if (currentState === ExtensionUpdateState.UPDATING) {
      return undefined;
    }
    callback(extension.name, ExtensionUpdateState.UPDATING);
    const installMetadata = this.loadInstallMetadata(extension.path);

    if (!installMetadata?.type) {
      callback(extension.name, ExtensionUpdateState.ERROR);
      throw new Error(
        `Extension ${extension.name} cannot be updated, type is unknown.`,
      );
    }
    if (installMetadata.type === 'snapshot') {
      callback(extension.name, ExtensionUpdateState.NOT_UPDATABLE);
      throw new ExtensionNotUpdatableError(extension.name);
    }
    if (installMetadata?.type === 'link') {
      callback(extension.name, ExtensionUpdateState.UP_TO_DATE);
      throw new Error(`Extension is linked so does not need to be updated`);
    }
    const endMutation = this.beginMutation('updateExtension');
    const originalVersion = extension.version;
    let prepared: PreparedExtensionMutation | undefined;

    try {
      prepared = await this.prepareExtensionUpdateFromState(extension, signal);
      const committed = await this.commitPreparedExtensionInternal(
        prepared,
        false,
      );
      const warnings = committed.warnings ?? [];
      for (const warning of warnings) {
        debugLogger.warn(
          `Update of "${extension.name}" warning: ${warning.code}: ${warning.error}`,
        );
      }
      const updatedVersion = committed.extension?.version ?? committed.version;
      // 【補足】再読み込みやツール再構築に失敗した場合、またはホットリロードが無効な場合は、
      // 新しい内容を反映するために再起動が必要（UPDATED_NEEDS_RESTART）と通知する。
      const needsRestart = warnings.some(
        (warning) =>
          warning.code === 'extension_reload_failed' ||
          warning.code === 'extension_runtime_refresh_failed',
      );
      callback(
        extension.name,
        !committed.extension || needsRestart || !enableExtensionReloading
          ? ExtensionUpdateState.UPDATED_NEEDS_RESTART
          : warnings.length > 0
            ? ExtensionUpdateState.UPDATED_WITH_WARNINGS
            : ExtensionUpdateState.UPDATED,
      );
      return {
        name: extension.name,
        originalVersion,
        updatedVersion,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    } catch (e) {
      debugLogger.error(`Error updating extension. ${getErrorMessage(e)}`);
      callback(extension.name, ExtensionUpdateState.ERROR);
      throw e;
    } finally {
      if (prepared) await this.disposePreparedExtension(prepared);
      endMutation();
    }
  }

  // 【補足】UPDATE_AVAILABLE 状態の拡張機能をすべて並行して更新し、更新できたものの情報を返す。
  // Promise.all なので 1 件でも例外になると全体が reject される点に注意。
  async updateAllUpdatableExtensions(
    extensionsState: Map<string, ExtensionUpdateStatus>,
    callback: (extensionName: string, state: ExtensionUpdateState) => void,
    enableExtensionReloading: boolean = true,
  ): Promise<ExtensionUpdateInfo[]> {
    const extensions = this.getLoadedExtensions();
    return (
      await Promise.all(
        extensions
          .filter(
            (extension) =>
              extensionsState.get(extension.name)?.status ===
              ExtensionUpdateState.UPDATE_AVAILABLE,
          )
          .map((extension) =>
            this.updateExtension(
              extension,
              extensionsState.get(extension.name)!.status,
              callback,
              enableExtensionReloading,
            ),
          ),
      )
    ).filter((updateInfo) => !!updateInfo);
  }

  // 【補足】拡張機能の変更を実行時（Config 内の MCP サーバー・ツール・スキル・フック等）へ反映する。
  // 実処理は extension-runtime-refresh.ts の refreshExtensionRuntime()。ターン実行中（リース保持中）は
  // ExtensionStoreInUseError で拒否する。反映が完全に成功し、途中でストアの世代が変わらなかった場合だけ
  // runtimeGeneration を確定させる（acquireTurnExtensionLease() はこの値が一致しないとリースを出さない）。
  async refreshTools(): Promise<void> {
    if (this.turnReaders) throw new ExtensionStoreInUseError();
    this.refreshing++;
    this.runtimeGeneration = undefined;
    const generation = this.storeSnapshot?.generation;
    let complete = true;
    try {
      await refreshExtensionRuntime(this.config, () => {
        complete = false;
      });
      this.runtimeGeneration =
        complete && generation === this.storeSnapshot?.generation
          ? generation
          : undefined;
    } finally {
      this.refreshing--;
    }
  }
}

// 【補足】拡張機能ディレクトリをコピーする（インストール時にステージングへ複製するのに使う）。
//  - skipSymlinks: true ならシンボリックリンクをコピーせずスキップ（信頼できない Agent Plugin 向け）。
//    false ならリンクを辿って実体をコピーする（dereference）。
//  - excludeRootGitDirectory: true ならルート直下の .git を除外する（リモート git 取得時）。
// 通常ファイルとディレクトリ以外（ソケット・FIFO・デバイス）はコピーしない。
export async function copyExtension(
  source: string,
  destination: string,
  options: {
    skipSymlinks?: boolean;
    excludeRootGitDirectory?: boolean;
  } = {},
): Promise<void> {
  const copySource = options.skipSymlinks
    ? await fs.promises.realpath(source)
    : source;
  await fs.promises.cp(copySource, destination, {
    recursive: true,
    dereference: !options.skipSymlinks,
    filter: async (src: string) => {
      try {
        if (
          options.excludeRootGitDirectory &&
          path.relative(copySource, src) === '.git'
        ) {
          return false;
        }
        const stats = options.skipSymlinks
          ? await fs.promises.lstat(src)
          : await fs.promises.stat(src);
        if (options.skipSymlinks && stats.isSymbolicLink()) return false;
        // Only copy regular files and directories
        // Skip sockets, FIFOs, block devices, and character devices
        // 通常ファイルとディレクトリだけをコピーする
        // ソケット、FIFO、ブロックデバイス、キャラクターデバイスはスキップする
        return stats.isFile() || stats.isDirectory();
      } catch {
        // If we can't stat the file, skip it
        // ファイルを stat できなければスキップする
        return false;
      }
    },
  });
}

// 【補足】拡張機能の安定 ID（SHA-256 の 16 進文字列）を求める。ストアのポリシーやキーチェーンのサービス名の
// キーになる重要な値。決め方:
//  1. snapshot 型、または認証情報を保存する git インストールなら、installId（64 桁 16 進）をそのまま使う。
//  2. GitHub の git / github-release なら `https://github.com/<owner>/<repo>` を正規化した URL。
//  3. それ以外は install source（無ければマニフェストの name）。
//  4. マーケットプレイスのプラグインなら `:<pluginName>` を後ろに付ける。
// 2〜4 で得た文字列を hashValue() でハッシュ化して返す。
export function getExtensionId(
  config: ExtensionConfig,
  installMetadata?: ExtensionInstallMetadata,
): string {
  if (
    installMetadata?.installId &&
    (installMetadata.type === 'snapshot' ||
      installMetadata.credentialPersistence === 'stored')
  ) {
    if (!/^[a-f0-9]{64}$/.test(installMetadata.installId)) {
      throw new Error('Stored extension install id is invalid.');
    }
    return installMetadata.installId;
  }
  let idValue = config.name;
  let githubUrlParts = null;
  if (
    installMetadata &&
    (installMetadata.type === 'git' ||
      installMetadata.type === 'github-release')
  ) {
    try {
      githubUrlParts = parseGitHubRepoForReleases(installMetadata.source);
    } catch {
      // Non-GitHub URL (GitLab, Bitbucket, etc.) - use source as-is
      // GitHub 以外の URL（GitLab、Bitbucket など）— source をそのまま使う
    }
  }
  if (githubUrlParts) {
    idValue = `https://github.com/${githubUrlParts.owner}/${githubUrlParts.repo}`;
  } else {
    idValue = installMetadata?.source ?? config.name;
  }
  // A marketplace repo can host several plugins; hashing only the repo URL
  // collapses them into one id and the second install trips the store's
  // id-ownership check (#7568). Suffix the plugin name so each plugin from
  // the same source gets its own id. Installs recorded under the old
  // repo-only id are re-keyed by ExtensionStore.ensureInitialized.
  //
  // 日本語
  // 1 つのマーケットプレイスリポジトリは複数のプラグインを提供しうる。リポジトリ URL だけをハッシュすると
  // それらが 1 つの ID にまとまってしまい、2 つ目のインストールがストアの ID 所有権チェックに引っかかる（#7568）。
  // プラグイン名を後ろに付けて、同じソースの各プラグインがそれぞれ別の ID を持つようにする。
  // 旧来のリポジトリのみの ID で記録されたインストールは、ExtensionStore.ensureInitialized が新しい ID に付け替える。
  if (installMetadata?.pluginName) {
    idValue += `:${installMetadata.pluginName}`;
  }
  return hashValue(idValue);
}

// 【補足】マニフェストの skillStates（スキル名 → 既定で有効か）を検証・正規化する。スキル名は前後空白を除いて
// 小文字化し、値が boolean でなければ例外。未指定なら undefined。
function parseSkillStates(value: unknown): Record<string, boolean> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('"skillStates" must be an object of boolean values.');
  }
  return Object.fromEntries(
    Object.entries(value).map(([name, enabled]) => {
      const normalizedName = name.trim().toLowerCase();
      validateSkillName(normalizedName);
      if (typeof enabled !== 'boolean') {
        throw new Error('"skillStates" must be an object of boolean values.');
      }
      return [normalizedName, enabled];
    }),
  );
}

// 【補足】文字列の SHA-256 ハッシュを 16 進文字列（64 文字）で返す。拡張機能 ID の生成に使う。
export function hashValue(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// 【補足】拡張機能名が英数字・`-`・`_`・`.` だけで構成されているか検証する。名前はディレクトリ名
// （拡張機能ディレクトリ直下の配置先）にも使われるため、パス区切りなどを含む名前でのパストラバーサルを防ぐ。
export function validateName(name: string) {
  if (!/^[a-zA-Z0-9-_.]+$/.test(name)) {
    throw new Error(
      `Invalid extension name: "${name}". Only letters (a-z, A-Z), numbers (0-9), underscores (_), dots (.), and dashes (-) are allowed.`,
    );
  }
}
