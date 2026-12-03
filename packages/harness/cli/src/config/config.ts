/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import process from 'node:process';
import { homedir } from 'node:os';
import {
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_FILE_FILTERING_OPTIONS,
  FileDiscoveryService,
  runLogger,
  beginStartupStep,
  ASK_USER_TOOL_NAME,
  getVersion,
  coreEvents,
  isHeadlessMode,
  isRemoteWorkerMode,
  isSDKMode,
  Config,
  Storage,
  ResourceService,
  type WorktreeSettings,
  type HookDefinition,
  type HookEventName,
  type OutputFormat,
  type ModelConfig,
  type ModelReasoningConfig,
  type ModelThinkingConfig,
  generalistProfile,
  type MCPServerConfig,
  tagScope,
  type AgentSource,
  writeToStderr,
  BRAND_ENV_PREFIX,
  BRAND_FIXED_ENV_PREFIX,
  readBrandEnv,
  ENV_INTEGRATION_TEST,
  normalizeMcpServerConfigs,
  populateMcpServerCommand,
  parseReasoningEffortLevel,
  REASONING_EFFORT_LEVELS,
  isContextWindowSelectionEnabled,
  sessionLogger,
  normalizeWorktreeCreationSettings,
  type StartupPhaseObserver,
} from '@qwen-code/core';
import type { LoadedSettings } from './settings.js';
import { type MergedSettings, saveModelChange } from './settings.js';
import { resolvePath } from '../utils/resolvePath.js';
import { isWorkspaceTrusted } from './trustedFolders.js';
import { McpServerEnablementManager } from './mcp/mcpServerEnablement.js';
import {
  getProjectMcpServerNames,
  filterMcpServersByApproval,
} from './mcp/projectMcpApproval.js';
import { isExternalImportApprovedForProject } from './externalImportApproval.js';
import type { ProjectMcpConfigValidator } from './mcp/projectMcpJson.js';
import { loadProjectMcpJson } from './mcp/projectMcpJson.js';
import { loadSessionPluginRuntime } from '@qwen-code/core/plugin-management';
import { createSettingsContentValidator } from './settingsContentValidator.js';
import {
  getSettingsZodSchema,
  requireSettingsDefinition,
} from './settings-validation.js';
import { SETTINGS_DEFAULTS } from './settingsSchema.js';
import {
  logProxyResolution,
  resolveProxyFromSettings,
} from '../utils/proxySettings.js';
import { getHeadlessPermissionPromptMode } from '../utils/headlessPermissionPrompt.js';
import { getTrimmedEnv } from './cliEnvironment.js';
import { isMultiSessionHost } from '../startup/determineStartupMode.js';
import { isPlanModeRequest } from '../session/permissionMode.js';

// 【補足】このファイルの役割: CLI 引数（CliArgs）と読み込み済み設定（LoadedSettings）から、
// core のセッション設定オブジェクト Config を組み立てる中心モジュール。
// - loadCliConfig(): Config を生成する本体。startup/rootCommandHandler.ts（通常起動）、
//   interactiveProjectRuntime.ts（プロジェクト切り替え）、thread-manager/thread-session/threadSession.ts
//   （マルチセッション）、commands/skills/list.ts などから呼ばれる。
// - MCP サーバー定義の収集（設定ファイル各層 + .mcp.json + --mcp-config + 環境変数）と承認フィルター、
//   推論強度（reasoning effort）・思考（thinking）・コンテキストウィンドウ等の起動フラグの検証、
//   ツールの除外、プランモード開始、リソースビューの準備までを行う。
// - refreshMcpServersFromDisk(): 起動後に MCP 設定をディスクから読み直す（/mcp コマンド等から）。

// 【補足】起動時に参照する環境変数名。BRAND_ENV_PREFIX は製品ごとの接頭辞（既定 'QWEN_'）で、
// 例えば ENV_MODEL は既定で 'QWEN_MODEL' になる。ENV_MCP_LAZY だけは製品に依存しない固定接頭辞を使う。
export const ENV_MCP_CONFIG = `${BRAND_ENV_PREFIX}MCP_CONFIG`;
export const ENV_MCP_LAZY = `${BRAND_FIXED_ENV_PREFIX}MCP_LAZY`;
export const ENV_WORKING_DIR = `${BRAND_ENV_PREFIX}WORKING_DIR`;
export const ENV_SESSION_ID = `${BRAND_ENV_PREFIX}SESSION_ID`;
export const ENV_SESSION_NAME = `${BRAND_ENV_PREFIX}SESSION_NAME`;
export const ENV_PERMISSION_MODE = `${BRAND_ENV_PREFIX}PERMISSION_MODE`;
export const ENV_MODEL = `${BRAND_ENV_PREFIX}MODEL`;
export const ENV_APPEND_SYSTEM_PROMPT = `${BRAND_ENV_PREFIX}APPEND_SYSTEM_PROMPT`;

// 【補足】コマンドラインから解析した引数をまとめた型。commands/index.ts で commander が解析した結果を
// この形に詰め、loadCliConfig() に渡す。`string | undefined` の必須プロパティと `?:` の任意プロパティが
// 混在するのは、古い引数解析（yargs）時代の名残と思われる【推測】。
export interface CliArgs {
  /** Commander option attribute names explicitly supplied on the command line. */
  // コマンドラインで明示した Commander オプションの属性名。
  explicitCliOptionNames?: string[];
  /** Parsed option fields populated from QWEN_* startup environment variables. */
  // QWEN_* の起動時の環境変数から値が入った、解析済みオプションのフィールド。
  environmentOptionNames?: string[];
  query: string | undefined;
  model: string | undefined;
  /** SDK 宿主显式提供的代理地址；SDK 模式未提供时为直连。 （SDK のホストが明示的に指定したプロキシのアドレス。SDK モードで未指定なら直接接続する。） */
  proxy?: string;
  debug: boolean | undefined;
  prompt: string | undefined;
  promptInteractive: string | undefined;
  worktree?: string;
  cwd?: string;
  configDir?: string;
  /** Explicit socket path for cross-session peer messaging. */
  // セッション間のピアメッセージ通信で使う、明示的なソケットパス。
  messagingSocketPath?: string;

  permissionMode: string | undefined;
  allowedMcpServerNames: string[] | undefined;
  tools: string[] | undefined;
  acp?: boolean;
  /** SDK daemon 入口；开源 CLI 保留该 flag，但未安装产品 runner 时直接报不支持。 （SDK デーモンの入口。オープンソース版 CLI もこのフラグを残しているが、製品用のランナーが無い場合は未対応としてエラーにする。） */
  sdk?: boolean;
  extensions: string[] | undefined;
  pluginDir?: string[];
  listExtensions: boolean | undefined;
  continue?: boolean | undefined;
  forkSession?: boolean | undefined;
  resume: string | undefined;
  resumeSessionAt?: string | undefined;
  resumeDropsTurn?: string | undefined;
  name?: string | undefined;
  sessionId?: string | undefined;
  remote?: string | undefined;
  remoteSession?: string | undefined;
  listSessions: boolean | undefined;
  listModels: boolean | undefined;
  deleteSession: string | undefined;
  addDir: string[] | undefined;
  screenReader: boolean | undefined;
  alternateBuffer: boolean | undefined;
  outputFormat: string | undefined;
  inputFormat: string | undefined;
  print?: boolean | undefined;
  replayUserMessages?: boolean;
  fakeResponses: string | undefined;
  recordResponses: string | undefined;
  startupMessages?: string[];
  deprecationWarnings?: string[];
  rawOutput: boolean | undefined;
  acceptRawOutputRisk: boolean | undefined;
  mcpConfig?: string[];
  strictMcpConfig?: boolean;
  allowPluginMcp?: boolean;
  includePartialMessages?: boolean;
  includeHookEvents?: boolean;
  sessionMirror?: boolean;
  sessionPersistence?: boolean;
  emitReferenceContent?: boolean;
  headlessFastHooks?: boolean;
  bare?: boolean;
  settingSources?: string[];
  /** `--settings`: JSON file path or inline JSON merged as the flag layer. */
  // `--settings`：JSON ファイルのパスまたはインライン JSON。フラグ層としてマージする。
  settings?: string;
  disableBuiltinSkills?: boolean;
  enableBuiltinSkills?: string[];
  /** JSON string defining inline agents for this session only. */
  // このセッションだけで使うインラインエージェントを定義する JSON 文字列。
  agents?: string;
  /** Agent name to use as the main session agent. */
  // このセッションの主エージェントとして使う名前。
  agent?: string;
  /** System prompt override. */
  // システムプロンプトの上書き。
  systemPrompt?: string;
  /** System prompt file override. */
  // システムプロンプトを上書きするファイル。
  systemPromptFile?: string;
  /** Text appended to the effective system prompt. */
  // 実際に使用するシステムプロンプトに追記するテキスト。
  appendSystemPrompt?: string;
  /** File content appended to the effective system prompt. */
  // 実際に使用するシステムプロンプトに追記するファイルの内容。
  appendSystemPromptFile?: string;
  /** Output style to apply for this session (from --output-style). Overrides the `outputStyle` setting. */
  // このセッションの出力スタイル（--output-style で指定）。`outputStyle` の設定より優先する。
  outputStyle?: string;
  /** Tool allow-list. */
  // 許可するツールの一覧。
  allowedTools?: string[];
  /** Tool deny-list. */
  // 禁止するツールの一覧。
  disallowedTools?: string[];
  /** External tool for permission prompting ('stdio' or MCP tool name). */
  // 権限確認の入力に使う外部ツール（'stdio' または MCP ツール名）。
  permissionPromptTool?: string;
  /** Maximum model output tokens. */
  // モデルの最大出力トークン数。
  maxOutputTokens?: string;
  /** Explicit reasoning effort for supported models. */
  // 対応モデルで明示的に指定する推論強度。
  reasoningEffort?: string;
  /** Thinking mode for this session. */
  // このセッションの思考モード。
  thinking?: string;
  /** Fixed thinking budget for this session. */
  // このセッションの固定の思考トークン予算。
  thinkingBudget?: string;
  /** Explicit context window for supported models. */
  // 対応モデルで明示的に指定するコンテキストウィンドウ。
  contextWindow?: string;
  /** Quiet mode flag. */
  // 出力を抑えるモードのフラグ。
  quiet?: boolean;
  /** Maximum turns per query. */
  // クエリごとの最大ターン数。
  maxTurns?: number;
  /** Maximum retries for server and Custom Provider model requests. */
  // サーバーおよびカスタムプロバイダーへのモデルリクエストの最大再試行回数。
  maxModelRequestRetries?: string;
}

// 【補足】環境変数 <接頭辞>WORKING_DIR から作業ディレクトリを取得する（qwen.tsx から呼ばれる）。
export function getWorkingDirFromEnv(): string | undefined {
  return getTrimmedEnv(ENV_WORKING_DIR);
}

/**
 * Parses the --setting-sources flag values into AgentSource types.
 * Valid values: user (personal), project, local, plugin.
 * Note: 'local' is a valid setting source (controls settings.local.json loading)
 * but does not map to an AgentSource — it is silently skipped for agent filtering.
 */
// --setting-sources の値を AgentSource の種別に変換する。
// 有効な値は user（個人）、project、local、plugin。
// 補足：'local' は settings.local.json の読み込みを制御する有効な設定元である。
// ただし、AgentSource には対応しないので、エージェントを絞り込むときは通知せずに読み飛ばす。
// 【注意: 実装との差異】コメントでは有効値に plugin を挙げているが、実装の validSettingSources は
// user / project / local のみで、'plugin' を渡すと例外になる（エラーメッセージも user, project, local のみ）。
// 【補足】空文字は読み飛ばす（`--setting-sources ""` や末尾カンマ対策）。
export function parseSettingSourcesFlag(sources: string[]): AgentSource[] {
  const sourceMap: Record<string, AgentSource> = {
    user: 'user',
    project: 'project',
  };
  const validSettingSources = new Set([...Object.keys(sourceMap), 'local']);
  const result: AgentSource[] = [];
  for (const name of sources) {
    if (name === '') {
      continue;
    }
    if (!validSettingSources.has(name)) {
      throw new Error(
        `Invalid setting source: "${name}". Valid options are: user, project, local`,
      );
    }
    const mapped = sourceMap[name];
    if (mapped) {
      result.push(mapped);
    }
  }
  return result;
}

/**
 * Resolves a system prompt argument: returns the inline text if provided,
 * otherwise reads from the file path. Returns undefined if neither is given.
 * Throws on file read errors so yargs .fail() can surface them cleanly.
 */
// システムプロンプトの引数を解決する。本文が直接指定されていればそれを返し、
// なければ指定のファイルから読む。どちらもなければ undefined を返す。
// ファイル読み込みに失敗したら例外を投げ、yargs の .fail() から正しく報告できるようにする。
function resolveSystemPromptArg(
  inlineText: string | undefined,
  filePath: string | undefined,
): string | undefined {
  if (inlineText) return inlineText;
  if (!filePath) return undefined;
  const resolved = path.resolve(filePath);
  try {
    return fs.readFileSync(resolved, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new Error(`System prompt file not found: ${resolved}`);
    }
    throw new Error(
      `Error reading system prompt file: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// 【補足】`--debug` フラグ、または環境変数 DEBUG / DEBUG_MODE が 'true' か '1' ならデバッグモード。
// loadCliConfig() でログの最小レベル（runLogger.minLevel）を決めるのに使われる。
export function isDebugMode(argv: CliArgs): boolean {
  return (
    argv.debug ||
    [process.env['DEBUG'], process.env['DEBUG_MODE']].some(
      (v) => v === 'true' || v === '1',
    )
  );
}

/**
 * Returns project-level MCP servers that are in 'pending' approval state.
 * Used by the UI to show the approval dialog at startup.
 */
// 承認状態が 'pending' のプロジェクト単位の MCP サーバーを返す。
// 起動時に承認ダイアログを表示するため、UI が利用する。
// 【補足】呼び出し元は ui/AppContainer.tsx。リポジトリ由来（project / local / .mcp.json）の MCP サーバーは
// 任意コマンドを実行し得るため、利用者が承認するまで起動しない設計。
export function getPendingProjectMcpServers(
  loaded: LoadedSettings,
  cwd: string,
  validator?: ProjectMcpConfigValidator,
): Record<string, MCPServerConfig> {
  const settings = loaded.merged;
  const mcpJsonServers = loadProjectMcpJson(cwd, validator);
  const allMcpServers = resolveSettingsBackedMcpServers(
    cwd,
    loaded,
    validator,
  );
  const projectServerNames = getProjectMcpServerNames(loaded, mcpJsonServers);
  const { pending } = filterMcpServersByApproval(
    allMcpServers,
    projectServerNames,
    settings.mcp,
    false,
  );
  return pending;
}

/**
 * MCP servers a session was given explicitly — `--mcp-config` (an SDK Query's
 * `mcpServers`) and `QODER_MCP_CONFIG` — as they stood after startup filtering
 * and normalization. They come from neither settings file nor plugin, so a
 * refresh, which re-reads settings, lays them back on top.
 */
// `--mcp-config`（SDK クエリでは `mcpServers`）や
// `QODER_MCP_CONFIG` でセッションに直接渡された MCP サーバーを、
// 起動時の絞り込みと正規化が済んだ状態で保持する。設定ファイルにもプラグインに
// も属さないため、設定の再読み込み後に優先して重ね直す。
// 【補足】コメント中の `QODER_MCP_CONFIG` は製品ごとの名前で、実装上は ENV_MCP_CONFIG
// （`${BRAND_ENV_PREFIX}MCP_CONFIG`、既定では QWEN_MCP_CONFIG）を指す。
// WeakMap のキーを Config にしているので、Config が破棄されればこの記録も自動的に回収される。
const explicitMcpServersByConfig = new WeakMap<
  Config,
  Record<string, MCPServerConfig>
>();

/** Keeps the explicit servers that survived startup, with their final config. */
// 起動時の処理を通った明示指定のサーバーを、その時点の最終設定で保持する。
// 【補足】loadCliConfig() の Config 生成直後に呼ばれ、明示指定されたサーバー名のうち
// 承認フィルター・正規化を経て最終的に残ったものだけを、その最終設定とともに記録する。
function rememberExplicitMcpServers(config: Config, names: readonly string[]) {
  const assembled = config.getDiskMcpServers() ?? {};
  explicitMcpServersByConfig.set(
    config,
    Object.fromEntries(
      names.filter((name) => name in assembled).map((name) => [name, assembled[name]]),
    ),
  );
}

/**
 * Re-read MCP server definitions from disk and write the approved subset back
 * onto `Config.mcpServers` so `mcpClientManager.restart()` picks up servers
 * added after startup (e.g. via the `/mcp-config` skill or `qwen mcp add`).
 *
 * Plugin/extension-provided servers are kept as-is — they live in
 * `McpClientManager.allServerConfigs`, not on disk, so we don't try to refresh
 * them here.
 *
 * Servers the session was given explicitly (`--mcp-config`,
 * `QODER_MCP_CONFIG`) are not in any settings file either; they are laid back
 * on top with their startup precedence.
 *
 * When settings-backed MCP sources are disabled (for example by
 * `--strict-mcp-config`), the current disk bucket is preserved verbatim. This
 * keeps explicitly supplied MCP servers alive across a restart without
 * re-introducing settings.json / .mcp.json sources.
 *
 * Returns the still-pending project-level servers so the caller can prompt
 * the user (the `MCP server approval` dialog).
 */
// ディスクから MCP サーバー定義を読み直し、承認済みのものを `Config.mcpServers` に
// 書き戻す。これにより、起動後に `/mcp-config` スキルや `qwen mcp add` で
// 追加したサーバーも `mcpClientManager.restart()` に反映される。
// プラグインや拡張機能が提供するサーバーはそのまま維持する。ディスクでは
// なく `McpClientManager.allServerConfigs` で管理されるため、ここでは
// 更新しない。
// `--mcp-config` や `QODER_MCP_CONFIG` で
// セッションに直接渡したサーバーも、設定ファイルには含まれない。
// 起動時と同じ優先順位でもう一度重ねる。
// `--strict-mcp-config` などで設定ファイル由来の
// MCP を無効にした場合、現在のディスク由来の設定群は変更しない。こうすると、
// 再起動をまたいでも明示指定の MCP サーバーを保ち、settings.json
// や .mcp.json の読み込み元を再導入せずに済む。
// まだ承認待ちのプロジェクト単位のサーバーを返し、呼び出し元が `MCP server approval`
// ダイアログを表示できるようにする。
// 【補足】呼び出し元: ui/commands/mcpCommand.tsx（/mcp の再読み込み）、thread-manager/mcp/sessionControl.ts。
// 処理手順:
//   1. 設定由来の MCP が無効（--strict-mcp-config）なら、現在の値をそのまま返す。
//   2. 設定ファイルを再読み込み（loaded.reload()）し、各層 + .mcp.json の定義を集める。
//   3. 承認フィルターで approved / pending に分ける。
//   4. approved に明示指定サーバーを上書きし、プラグイン由来のサーバーは以前の値から引き継ぐ。
//   5. 正規化して Config に書き戻し、approved と pending を返す。
export function refreshMcpServersFromDisk(
  config: Config,
  cwd: string,
): {
  approved: Record<string, MCPServerConfig>;
  pending: Record<string, MCPServerConfig>;
} {
  if (!config.getMcpSettingsSourcesEnabled()) {
    return {
      approved: config.getDiskMcpServers() ?? {},
      pending: {},
    };
  }

  const loaded = config.getLoadedSettings();
  loaded.reload();

  const validator = config.getProcessMcpManager();
  const projectMcpServers = loadProjectMcpJson(cwd, validator);
  const allFromDisk = resolveSettingsBackedMcpServers(cwd, loaded, validator);
  const projectServerNames = getProjectMcpServerNames(
    loaded,
    projectMcpServers,
  );
  const { approved, pending } = filterMcpServersByApproval(
    allFromDisk,
    projectServerNames,
    loaded.merged.mcp,
    false,
  );

  // Preserve plugin/extension-provided servers from the existing in-memory
  // disk bucket — they are not persisted in settings files and therefore
  // never appear in `allFromDisk`. Dynamic entries live in a separate bucket
  // and are unaffected by /mcp refresh.
  // メモリー上のディスク由来の設定群にある、プラグイン・拡張機能提供の
  // サーバーを維持する。これらは設定ファイルに保存されず、
  // `allFromDisk` には現れない。動的エントリーは別に管理され、
  // /mcp refresh の影響を受けない。
  const previous = config.getDiskMcpServers() ?? {};
  // Startup precedence: what the session was given explicitly wins.
  // 起動時と同様、セッションに明示的に渡した設定を優先する。
  const next: Record<string, MCPServerConfig> = {
    ...approved,
    ...explicitMcpServersByConfig.get(config),
  };
  for (const [name, cfg] of Object.entries(previous)) {
    if (cfg.plugin && !(name in next)) {
      next[name] = cfg;
    }
  }

  config.setDiskMcpServers(normalizeMcpServerConfigs(next));
  return { approved: next, pending };
}

// 【補足】設定ファイル由来の MCP サーバー定義を 1 つのオブジェクトにまとめる。
// tagScope() で各定義に出所スコープの印を付け、スプレッドの後勝ちで優先度を表現する:
// user < project(settings.json) < project(.mcp.json) < local（信頼済みのみ）< flag（--settings）。
function resolveSettingsBackedMcpServers(
  cwd: string,
  loaded: LoadedSettings,
  validator?: ProjectMcpConfigValidator,
): Record<string, MCPServerConfig> {
  const projectMcpServers = loadProjectMcpJson(cwd, validator);

  // Settings and MCP use the same user/project/local scope names.
  // The project MCP source also includes the separately loaded .mcp.json.
  // 設定と MCP では、同じスコープ名 user/project/local を使う。
  // プロジェクトの MCP の読み込み元には、別途読み込む .mcp.json も含む。
  const userServers = tagScope(loaded.user.settings.mcpServers, 'user');
  const projectServers = tagScope(
    loaded.project.settings.mcpServers,
    'project',
  );
  const projectFileServers = tagScope(projectMcpServers, 'project');
  const localServers = loaded.isTrusted
    ? tagScope(loaded.local.settings.mcpServers, 'local')
    : {};
  // --settings CLI flag is user-explicit and overrides all other sources.
  // CLI の --settings フラグはユーザーの明示指定なので、他のすべての読み込み元より優先する。
  const flagServers = tagScope(loaded.flag.settings.mcpServers, 'flag');

  return {
    ...userServers,
    ...projectServers,
    ...projectFileServers,
    ...localServers,
    ...flagServers,
  };
}

// 【補足】`skills.loadFromAgentsDirectory`（.agents ディレクトリからスキルを読むか）を、
// flag → local（信頼済みのみ）→ project → user の順に、明示的な boolean が見つかった時点で採用する。
// どこにも無ければ SDK モード以外で true（SDK では既定で読まない）。
function resolveLoadSkillsFromAgentsDirectory(loaded: LoadedSettings): boolean {
  // Read explicit sources: the merged schema default cannot distinguish an
  // SDK opt-in from omission. Both modes use the same source precedence.
  // 読み込み元を明示した値から読む。マージ後のスキーマ既定値では SDK から明示的に有効化した
  // 場合と省略した場合を区別できない。どちらのモードでも読み込み元の優先順位は同じ。
  const scopes = [
    loaded.flag.settings,
    loaded.isTrusted ? loaded.local.settings : undefined,
    loaded.project.settings,
    loaded.user.settings,
  ];

  for (const scope of scopes) {
    const value = scope?.skills?.loadFromAgentsDirectory;
    if (typeof value === 'boolean') return value;
  }
  return !isSDKMode();
}

// 【補足】loadCliConfig() の第 4 引数。主に「プロセス全体で共有する部品（MCP プール、権限管理、
// リソースサービス、プロバイダー工場など）をセッションに貸し出す」ための注入口。
// `import('@qwen-code/core').X` は型だけを参照するインライン import 型。
// `{ [K in HookEventName]?: HookDefinition[] }` はマップ型（mapped type）で、
// 「各フックイベント名をキーに、フック定義の配列を値に持つオブジェクト」を表す。
export interface LoadCliConfigOptions {
  pluginManagerFactory?: import('@qwen-code/core').PluginManagerFactory;
  managedResourcesProvider?: import('@qwen-code/core').ManagedResourcesProvider;
  /** Host 不绑定会话项目；会话配置必须在收到 cwd 后独立加载。 （ホストはセッションのプロジェクトに結び付かない。セッションの設定は cwd を受け取った後に個別に読み込む必要がある。） */
  scope?: 'host' | 'session';
  cwd?: string;
  projectHooks?: { [K in HookEventName]?: HookDefinition[] } & {
    disabled?: string[];
  };
  localHooks?: { [K in HookEventName]?: HookDefinition[] };
  userHooks?: { [K in HookEventName]?: HookDefinition[] };
  flagHooks?: { [K in HookEventName]?: HookDefinition[] };
  worktreeSettings?: WorktreeSettings;
  /** Pre-resolved trust for non-interactive sessions; omitted uses CLI rules. */
  // 非対話セッション向けに事前に判定した信頼状態。省略時は CLI の規則を使う。
  trustedFolder?: boolean;
  /** 会话所属的产品启动面（含 SDK daemon 的 'sdk' 语义），不等于 CLI 路由。 （セッションが属する製品の起動形態（SDK デーモンの 'sdk' の意味を含む）。CLI のルーティングとは一致しない。） */
  startupMode?:
    | 'interactive'
    | 'headless'
    | 'sdk'
    | 'acp'
    | 'daemon'
    | 'remoteWorker'
    | 'command';
  /** Startup-mode-specific MCP wait behavior for Config.initialize(). */
  // Config.initialize() で MCP を待つ方法。起動モードによって異なる。
  mcpInitializationWaitStrategy?: 'none' | 'budget' | 'full';
  /** Process-level MCP pool; session configs borrow it from the framework. */
  // プロセス単位で共有する MCP プール。セッションの設定はフレームワークから借りて使う。
  mcpManager?: import('@qwen-code/core').McpManager;
  /** 会话级调用方从 Config/params 借共享成员时直接传入；Config 只释放自己的项目 handle。 （セッション単位の呼び出し元が Config/params から共有メンバーを借りる場合に直接渡す。Config は自分のプロジェクトのハンドルだけを解放する。） */
  resourceService?: ResourceService;
  settingsService?: import('@qwen-code/resource').SettingsService;
  /**
   * 会话级 provider 工厂；缺省时从 framework 借用。Config 构造时调用，实例归本会话。
   *
   * 日本語
   * セッション単位のプロバイダー（provider）生成関数。省略時はフレームワークから借りる。
   * Config の生成時に呼ばれ、生成されたインスタンスはこのセッションが所有する。
   */

  modelProviderFactory?: import('@qwen-code/core').ConfigParameters['modelProviderFactory'];
  /** 进程级权限管理器；会话只从它派生自己的会话对象。 （プロセス単位の権限マネージャー。セッションはここから自分用のセッションオブジェクトを派生させるだけ。） */
  permissionManager?: import('@qwen-code/core').PermissionManager;
  /** 进程级 transport 查找面；缺省时使用通用注册表。 （プロセス単位のトランスポート（transport）検索口。省略時は汎用のレジストリを使う。） */
  modelTransportManager?: import('@qwen-code/core').ModelTransportManager;
  customProviderManager?: import('@qwen-code/core').CustomProviderManager;
  builtinPlugins?: import('@qwen-code/core').BuiltinPluginContributions;
  builtinPluginsInitialization?: Promise<unknown>;
  /** 接收启动阶段记录，写入会话阶段日志。 （起動フェーズの記録を受け取り、セッションのフェーズログに書き込む。） */
  startupPhaseObserver?: StartupPhaseObserver;
}

// 【補足】JSON 値から `{ "mcpServers": { ... } }` の mcpServers 部分を取り出す。形が違えば null。
function extractMcpServers(
  parsed: unknown,
): Record<string, MCPServerConfig> | null {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const servers = (parsed as Record<string, unknown>)['mcpServers'];
  if (
    servers === undefined ||
    servers === null ||
    typeof servers !== 'object' ||
    Array.isArray(servers)
  ) {
    return null;
  }
  return servers as Record<string, MCPServerConfig>;
}

// 【補足】`--mcp-config` / 環境変数 MCP_CONFIG の 1 項目を解決する。
// `{` で始まればインライン JSON、それ以外は cwd 基準のファイルパスとして読む。
// 形式不正・読み込み失敗は起動時の致命的な設定エラーとして、終了コード 1 で即時終了する。
function resolveMcpConfigEntry(
  entry: string,
  cwd: string,
  sourceLabel = '--mcp-config',
): Record<string, MCPServerConfig> {
  if (entry.trimStart().startsWith('{')) {
    try {
      const extracted = extractMcpServers(JSON.parse(entry));
      if (extracted) {
        return extracted;
      }
    } catch {
      // fall through to error
      // 後続のエラー処理へ進む。
    }
    writeToStderr(
      `[mcp-config] Invalid inline JSON for ${sourceLabel}: expected {"mcpServers": {...}}: ${entry}\n`,
    );
    sessionLogger.setExitContext({
      reason: 'config_error',
      exit_code: 1,
      message: `Invalid inline JSON for ${sourceLabel}`,
      source: 'config.resolveMcpConfigEntry',
    });
    process.exit(1);
  }

  const resolved = path.resolve(cwd, entry);
  try {
    const content = fs.readFileSync(resolved, 'utf-8');
    const extracted = extractMcpServers(JSON.parse(content));
    if (!extracted) {
      writeToStderr(
        `[mcp-config] Invalid format in ${resolved}: expected {"mcpServers": {...}}\n`,
      );
      sessionLogger.setExitContext({
        reason: 'config_error',
        exit_code: 1,
        message: `Invalid format in MCP config file: ${resolved}`,
        source: 'config.resolveMcpConfigEntry',
      });
      process.exit(1);
    }
    return extracted;
  } catch (e) {
    writeToStderr(
      `[mcp-config] Failed to load ${resolved}: ${e instanceof Error ? e.message : String(e)}\n`,
    );
    sessionLogger.setExitContext({
      reason: 'config_error',
      exit_code: 1,
      message: `Failed to load MCP config file: ${resolved}`,
      source: 'config.resolveMcpConfigEntry',
      error_name: e instanceof Error ? e.name : undefined,
      error_stack: e instanceof Error ? e.stack : undefined,
    });
    process.exit(1);
  }
}

// 【補足】旧来の `--max-output-tokens` 値（'16k' / '32k' のみ）をトークン数に変換する。それ以外は無視。
function parseLegacyMaxOutputTokens(
  maxOutputTokens: string | undefined,
): number | undefined {
  switch (maxOutputTokens) {
    case '16k':
      return 16 * 1024;
    case '32k':
      return 32 * 1024;
    default:
      return undefined;
  }
}

/** Sentinel that clears a persisted effort instead of selecting a level. */
// 強度を選ばず、保存済みの推論強度を消去するための特別な値。
const AUTO_EFFORT = 'auto';

/**
 * Parses --thinking / --thinking-budget into a launch reasoning patch;
 * `auto` clears the stored thinking mode (explicit undefined).
 */
// --thinking / --thinking-budget を解析し、起動時の推論設定の差分を作る。
// `auto` は保存済みの思考モードを消去する（undefined を明示）。
// 【補足】組み合わせの規則（mode = --thinking、budget = --thinking-budget）:
// - mode なし・budget あり → enabled + budget
// - auto → 保存済み設定を消す（{ thinking: undefined }）
// - adaptive / disabled → budget との併用はエラー
// - enabled → budget が必須
// 戻り値が undefined なら「指定なし」、{ thinking: undefined } なら「明示的に消去」と区別される。
function parseCliThinking(
  rawMode: string | undefined,
  rawBudget: string | undefined,
): { thinking: ModelThinkingConfig | undefined } | undefined {
  const mode = rawMode?.trim().toLowerCase();
  const budget = parsePositiveIntegerFlag(rawBudget);
  if (rawBudget !== undefined && budget === undefined) {
    throw new Error(
      `Invalid thinking budget: ${rawBudget}. Must be a positive integer.`,
    );
  }

  if (mode === undefined) {
    return budget === undefined
      ? undefined
      : { thinking: { type: 'enabled', budgetTokens: budget } };
  }
  if (![AUTO_EFFORT, 'adaptive', 'enabled', 'disabled'].includes(mode)) {
    throw new Error(
      `Invalid thinking mode: ${rawMode}. Valid values are: auto, adaptive, enabled, disabled.`,
    );
  }
  if ((mode === 'adaptive' || mode === 'disabled') && budget !== undefined) {
    throw new Error(
      `--thinking-budget cannot be used with --thinking ${mode}.`,
    );
  }
  if (mode === 'enabled') {
    if (budget === undefined) {
      throw new Error(
        '--thinking enabled requires --thinking-budget <tokens>.',
      );
    }
    return { thinking: { type: 'enabled', budgetTokens: budget } };
  }
  if (mode === AUTO_EFFORT) return { thinking: undefined };
  return { thinking: { type: mode === 'adaptive' ? 'adaptive' : 'disabled' } };
}

/** Strict positive-integer flag parser shared by context and thinking budgets. */
// コンテキストと推論の予算に共通の、正の整数だけを受け付けるフラグパーサー。
function parsePositiveIntegerFlag(
  value: string | number | undefined,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : undefined;
  }
  // 【補足】parseInt は "10abc" を 10 と解釈してしまうため、文字列に戻して元の値と一致するかも確認する
  // （"010" や "1e3" も不一致として拒否される）。
  const parsed = Number.parseInt(value, 10);
  return String(parsed) === value.trim() && parsed > 0 ? parsed : undefined;
}

// 【補足】`--max-model-request-retries` を数値に変換する（空なら未指定、数値でなければ undefined）。
function parseModelRequestRetries(
  value: string | undefined,
): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

// 【補足】「再試行回数」を「最大試行回数」（初回 + 再試行）に変換する。負数は 0、小数は切り捨て、
// オーバーフローしないよう上限を Number.MAX_SAFE_INTEGER - 1 に丸めてから 1 を足す。
function modelMaxAttemptsFromRetries(value: number): number {
  const retries = Math.min(
    Math.max(0, Math.trunc(value)),
    Number.MAX_SAFE_INTEGER - 1,
  );
  return retries + 1;
}

/** Resolves the interactive behavior configured for a CLI invocation. */
// CLI の呼び出しで使用する対話動作を決定する。
// 【補足】`-i`（promptInteractive）や ACP モードなら対話、それ以外はヘッドレス判定（core の
// utils/headless.ts の isHeadlessMode: CI 環境、TTY でない、プロンプト指定、stream-json 入力、--print など）に
// 該当しなければ対話とみなす。
export function resolveConfigInteractive(argv: CliArgs): boolean {
  return (
    !!argv.promptInteractive ||
    !!argv.acp ||
    !isHeadlessMode({
      prompt: argv.prompt,
      inputFormat: argv.inputFormat,
      print: argv.print,
    })
  );
}

export function resolveConfigTargetDir(cwd = process.cwd()): string {
  return path.resolve(cwd);
}

/** Resolve process-owned user paths after the startup settings bootstrap. */
// 起動時の設定を準備した後で、プロセスが管理するユーザーパスを解決する。
export async function initializeUserResources(
  resourceService: ResourceService,
  settings?: LoadedSettings,
): Promise<void> {
  await resourceService.initializeUserResources({
    homeDir: path.dirname(Storage.getGlobalAgentsDir()),
    globalConfigDirOverride: Storage.getGlobalConfigDir(),
    userAgentSkillsDirOverride: Storage.getUserAgentSkillsDir(),
    // Startup settings may preload the shared user source. A later session's
    // effective setting can activate it on demand without a second user resource.
    // 起動時の設定で共有のユーザーリソースを先読みできる。後からセッションの
    // 実効設定で有効になった場合も、第 2 のリソースを作らずに同じものを使い始められる。
    loadFromAgentsDirectory:
      settings?.flag.settings.skills?.loadFromAgentsDirectory ??
      settings?.user.settings.skills?.loadFromAgentsDirectory ??
      !isSDKMode(),
  });
}

// 【補足】Config を組み立てる本体。大まかな流れ:
//   1. 設定サービスを確定させ（無ければ createCliSettingsService で作成）、LoadedSettings に結び付ける。
//   2. ホスト用（scope 'host'、daemon 以外）または `--bare` なら、最小限の Config を作ってすぐ返す。
//   3. フォルダー信頼・ファイル探索・追加ディレクトリ・プラグイン読み込みを準備する。
//   4. 推論強度 / 思考 / コンテキストウィンドウ / 再試行回数などの起動フラグを検証し、
//      セッション限りのモデル設定差分（launchModelConfig）を作る。
//   5. MCP サーバー定義を集めて承認フィルター・正規化を行う。
//   6. 巨大な configParams を組み立てて new Config(...) し、プランモード開始とリソースビュー準備をして返す。
// 不正なフラグ値は Error を投げ、呼び出し側（起動処理）がエラーとして表示する。
export async function loadCliConfig(
  loadedSettings: LoadedSettings,
  sessionId: string,
  argv: CliArgs,
  options: LoadCliConfigOptions,
): Promise<Config> {
  if (
    options.scope !== 'host' &&
    isMultiSessionHost(argv) &&
    options.cwd === undefined
  ) {
    throw new Error(
      'A session cwd is required when loading host session configuration.',
    );
  }
  // Keep the rules that produced the settings projection for later edits.
  // 後から設定を編集するときのため、この設定ビューを作った規則を保持する。
  const resolvedSettingsService = loadedSettings.getSettingsService();
  if (resolvedSettingsService && !resolvedSettingsService.getDefinition()) {
    resolvedSettingsService.configureDefaults(
      { defaults: SETTINGS_DEFAULTS, createValidation: getSettingsZodSchema },
      {},
    );
  }
  let settingsService = resolvedSettingsService ?? options.settingsService;
  if (
    !settingsService ||
    (!resolvedSettingsService &&
      (!settingsService.isInitialized || !settingsService.getDefinition()))
  ) {
    const { createCliSettingsService } = await import(
      './createCliSettingsService.js'
    );
    settingsService = createCliSettingsService({
      service: settingsService,
      environmentPolicy: 'session',
    });
  }
  const { validation } = requireSettingsDefinition(settingsService);
  loadedSettings.refreshSettingsRules();
  const validateSettingsContent = createSettingsContentValidator(validation);
  const useHostConfig =
    (options.scope === 'host' && options.startupMode !== 'daemon') || argv.bare;
  // Host and bare projections adopt product rules without adding file sources.
  // ホスト用のビューと最小構成のビューは、ファイルの読み込み元を増やさずに製品の規則を採用する。
  loadedSettings.attachSettingsService(settingsService, {
    bindFileSources: !useHostConfig,
  });
  const settings = loadedSettings.merged;
  const {
    cwd = options.scope === 'host' ? homedir() : process.cwd(),
    projectHooks = loadedSettings.project.settings.hooks,
    localHooks = loadedSettings.local.settings.hooks,
    userHooks = loadedSettings.user.settings.hooks,
    flagHooks = loadedSettings.flag.settings.hooks,
  } = options;
  const debugMode = isDebugMode(argv);
  runLogger.minLevel = debugMode ? 'DEBUG' : 'LOG';
  const startupStep = (name: string) =>
    beginStartupStep(
      name,
      false,
      options.startupPhaseObserver
        ? (durationMs, status) =>
            options.startupPhaseObserver?.({
              kind: 'phase',
              name,
              durationMs,
              status: status ?? 'resolved',
            })
        : undefined,
    );

  const proxyResolution = resolveProxyFromSettings(settings, {
    explicitProxy: argv.proxy,
    sdkMode: isSDKMode(),
  });
  logProxyResolution(proxyResolution);
  const proxy = proxyResolution.proxy;

  const borrowedResourceService = options.resourceService;
  const borrowedPlugins = options.builtinPlugins;
  const borrowedPluginsInitialization = options.builtinPluginsInitialization;
  const borrowedMcpManager = options.mcpManager;
  const borrowedModelTransportManager = options.modelTransportManager;
  const borrowedCustomProviderManager = options.customProviderManager;

  if (useHostConfig) {
    // ACP 的 Config 暂承载认证、Store 和 ResourceService，不加载未来会话的资源。
    // daemon 查询接口仍需要用户级资源投影，沿用下方完整加载，但不读取会话项目。
    //
    // 日本語
    // ACP の Config は当面、認証・Store・ResourceService だけを担い、将来のセッションのリソースは読み込まない。
    // daemon の問い合わせ API にはユーザー単位のリソースビューが必要なため、下の完全な読み込みを使うが、
    // セッションのプロジェクトは読まない。
    // 【補足】このホスト用 Config ではエージェント・スキル・自動メモリー・設定/プラグイン由来の MCP を
    // すべて無効にし、設定元も user のみに限定している。
    const config = new Config({
      loadedSettings,
      sessionId,
      targetDir: cwd,
      cwd,
      resourceService: borrowedResourceService,
      pluginManagerFactory: options.pluginManagerFactory,
      managedResourcesProvider: options.managedResourcesProvider,
      settingsService,
      startupPhaseObserver: options.startupPhaseObserver,
      modelProviderFactory: options.modelProviderFactory,
      modelTransportManager: borrowedModelTransportManager,
      customProviderManager: borrowedCustomProviderManager,
      mcpManager: borrowedMcpManager,
      builtinPlugins: borrowedPlugins,
      builtinPluginsInitialization: borrowedPluginsInitialization,
      debugMode,
      clientVersion: await getVersion(),
      sessionPersistence: false,
      acpMode: argv.acp === true,
      interactive: argv.acp === true,
      proxy,
      model: argv.model ?? '',
      fakeResponses: argv.fakeResponses,
      enableAgents: false,
      allowedAgentSources: ['user'],
      settingSources: ['user'],
      skillsSupport: false,
      autoMemoryEnabled: false,
      mcpSettingsSourcesEnabled: false,
      pluginMcpServersEnabled: false,
      mcpInitializationWaitStrategy: 'none',
      customProviderAccessMode: 'disabled',
      output: {
        format:
          (argv.outputFormat as OutputFormat) ??
          (settings.output?.format as OutputFormat),
      },
      getSetting: (section) =>
        (settings as unknown as Record<string, unknown>)[section],
      getSettings: () => settings,
      getLaunchSetting: (section) =>
        (
          loadedSettings.flag.originalSettings as unknown as Record<
            string,
            unknown
          >
        )[section],
    });
    config.setSettingsContentValidator(validateSettingsContent);
    return config;
  }

  const worktreeSettings = options.worktreeSettings;

  // 【補足】folderTrust はフォルダー信頼機能そのものの有効/無効（統合テストや vitest 実行中は常に無効）。
  // trustedFolder はこの cwd が信頼済みかどうかの判定結果（呼び出し側で事前判定済みならその値を使う）。
  const folderTrust =
    readBrandEnv(ENV_INTEGRATION_TEST) === 'true' ||
    process.env['VITEST'] === 'true'
      ? false
      : (settings.security?.folderTrust?.enabled ?? false);
  const trustedFolder =
    options.trustedFolder ??
    (isWorkspaceTrusted(settings, cwd, undefined, {
      prompt: argv.prompt,
    })?.isTrusted ?? false);

  const fileDiscoveryDone = startupStep('file_discovery');
  const fileService = new FileDiscoveryService(cwd);
  fileDiscoveryDone();

  const fileFiltering = {
    ...DEFAULT_FILE_FILTERING_OPTIONS,
    ...settings.context?.fileFiltering,
  };

  // Resolve extra workspace directories from the supported trust inputs.
  // resolvePath only expands ~/ and normalizes; anchor relative values to the
  // session cwd so they can match the absolute paths tools resolve.
  // 対応する信頼情報を使って追加のワークスペースディレクトリを解決する。
  // resolvePath は ~/ の展開と正規化だけを行うので、相対値はセッションの
  // cwd を基準にして、ツールが解決する絶対パスと照合できるようにする。
  const resolveTrustDir = (dir: string): string => {
    const expanded = resolvePath(dir);
    return path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
  };
  const includeDirectories = (argv.addDir || [])
    .map(resolveTrustDir)
    .concat(
      (settings.permissions?.additionalDirectories || []).map(resolveTrustDir),
    );

  const pluginsDone = startupStep('plugins_load');
  const sessionPlugins = await loadSessionPluginRuntime(loadedSettings, {
    cwd,
    initialSettings: settings,
    factory: options.pluginManagerFactory,
    pluginDirs: argv.pluginDir,
    // daemon 路由：root 这次加载不碰企业插件，因此也不碰登录态——企业插件的 lazy auth
    // init 会认证进程级 authManager 单例，而 daemon 的身份要等 SDK 握手帧才到、且必须
    // 来自帧里的凭据。managed 插件的下载/同步由进程级 ManagedPluginsService 跟随 auth
    // 状态自动起停；账号面清单读盘只读合并（accountQueries.listPlugins）。
    //
    // 只跳 root 这一次：下面 config.reloadPlugins 里的常规重载不跳（身份落地后企业
    // 加载因「已认证」短路，不会换身份），会话级 Config（startupMode 'sdk'）也不跳——
    // 那里的加载发生在身份落地之后。
    //
    // 日本語
    // daemon の経路: ルートでのこの読み込みでは企業向けプラグインに触れないため、ログイン状態にも触れない。
    // 企業向けプラグインの遅延認証（lazy auth）の初期化はプロセス単位の authManager シングルトンを認証してしまうが、
    // daemon の身元（identity）は SDK のハンドシェイクフレームが届くまで決まらず、しかもそのフレーム内の
    // 資格情報から得なければならない。managed プラグインのダウンロード/同期は、プロセス単位の
    // ManagedPluginsService が認証状態に従って自動的に開始・停止する。アカウント側の一覧はディスクから
    // 読み取り専用でマージする（accountQueries.listPlugins）。
    //
    // スキップするのはルートでのこの 1 回だけ。下の config.reloadPlugins による通常の再読み込みはスキップしない
    // （身元の確定後は企業向けの読み込みが「認証済み」で短絡するため、身元が入れ替わらない）。
    // セッション単位の Config（startupMode 'sdk'）もスキップしない。そちらの読み込みは身元の確定後に行われるため。
    skipAdditionalPlugins: options.startupMode === 'daemon',
  });
  pluginsDone();

  const extensionPlanSettings = undefined;

  // 【補足】`-i` の初期プロンプト、または `-p` のプロンプト。どちらも無ければ空文字。
  const question = argv.promptInteractive || argv.prompt || '';

  const interactive = resolveConfigInteractive(argv);
  const headlessPermissionPromptMode = getHeadlessPermissionPromptMode({
    inputFormat: argv.inputFormat,
    permissionPromptTool: argv.permissionPromptTool,
  });

  if (argv.sessionPersistence === false && !argv.print) {
    throw new Error(
      '--no-session-persistence can only be used with --print mode.',
    );
  }

  const coreTools = argv.tools ?? settings.tools?.core;
  const allowedToolsCli = argv.allowedTools ?? [];
  const disallowedToolsCli = argv.disallowedTools ?? [];
  const legacyMaxOutputTokens = parseLegacyMaxOutputTokens(
    argv.maxOutputTokens,
  );

  const isAcpMode = !!argv.acp;

  // In non-interactive mode, exclude ask_user unless the Host has the stdio
  // permission channel that can return structured answers.
  // 非対話モードでは、ホストが構造化された回答を返せる stdio の権限確認
  // チャネルを備えている場合だけ、ask_user を含める。
  const extraExcludes: string[] = [];
  if (
    !interactive &&
    !isSDKMode() &&
    !isRemoteWorkerMode() &&
    !headlessPermissionPromptMode.useStdioPermissionPrompt
  ) {
    extraExcludes.push(ASK_USER_TOOL_NAME);
  }

  const excludeTools = mergeExcludeTools(settings, extraExcludes);

  // 主模型求解归口在 MainModelAnchor：此处只透传 `--model` 入参，settings 档与
  // 兜底档由锚点在初始化时按优先级求解。
  //
  // 日本語
  // メインモデルの決定は MainModelAnchor に集約している。ここでは `--model` の値を渡すだけで、
  // 設定ファイルの値とフォールバック値は、初期化時にアンカー（anchor）が優先順位に従って決める。
  const resolvedModel = argv.model ?? '';
  // ACP does not inherit new interactive/session policies from the shared
  // Config assembly path. It must be enabled through an ACP-specific design.
  // 共有の Config 組み立て処理に対話・セッション用の方針を追加しても、
  // ACP には自動的に適用しない。ACP 専用の設計で有効にする必要がある。
  const ultracodeAllowed = !isAcpMode;
  // 【補足】`--reasoning-effort` の検証。有効値は auto（保存値の消去）、REASONING_EFFORT_LEVELS の各段階、
  // および ACP 以外での 'ultracode'（内部的には effort 'xhigh' + ultracode モードとして扱う）。
  const rawCliEffort = argv.reasoningEffort?.trim().toLowerCase();
  const cliRequestsUltracode = rawCliEffort === 'ultracode';
  const cliEnablesUltracode = ultracodeAllowed && cliRequestsUltracode;
  if (
    rawCliEffort !== undefined &&
    rawCliEffort !== AUTO_EFFORT &&
    !cliRequestsUltracode &&
    parseReasoningEffortLevel(rawCliEffort) === undefined
  ) {
    throw new Error(
      `Invalid reasoning effort: ${argv.reasoningEffort}. Valid values are: ${[
        AUTO_EFFORT,
        ...REASONING_EFFORT_LEVELS,
        ...(ultracodeAllowed ? ['ultracode'] : []),
      ].join(', ')}.`,
    );
  }
  const cliThinking = parseCliThinking(argv.thinking, argv.thinkingBudget);
  // settings.ultracode only applies when the launch carries no ordinary
  // effort/thinking; Config additionally yields to a stored effort.
  // 起動時に通常の推論強度や思考設定を渡していない場合だけ、settings.ultracode を
  // 適用する。Config では保存済みの推論強度も優先する。
  const hasExplicitOrdinaryEffort =
    (rawCliEffort !== undefined && !cliRequestsUltracode) ||
    cliThinking !== undefined;
  const cliEffort: Pick<ModelReasoningConfig, 'effort'> | undefined =
    rawCliEffort === AUTO_EFFORT
      ? { effort: undefined }
      : cliRequestsUltracode
        ? cliEnablesUltracode
          ? { effort: 'xhigh' }
          : undefined
        : rawCliEffort !== undefined
          ? { effort: parseReasoningEffortLevel(rawCliEffort) }
          : undefined;
  // 【補足】`--context-window` は機能が有効な場合だけ受け付け、正の整数でなければエラーにする。
  const rawContextWindow = isContextWindowSelectionEnabled()
    ? argv.contextWindow
    : undefined;
  const resolvedContextWindow = parsePositiveIntegerFlag(rawContextWindow);
  if (rawContextWindow !== undefined && resolvedContextWindow === undefined) {
    throw new Error(
      `Invalid context window: ${String(rawContextWindow)}. Must be a positive integer.`,
    );
  }
  // Launch flags become a session-only patch on the main model's config,
  // applied by Config through the ModelProviderManager after startup.
  // 起動フラグはメインモデルの設定に対するセッション限りの差分になる。
  // 起動後に Config が ModelProviderManager を介して適用する。
  const launchModelConfig: ModelConfig = {
    ...(cliEffort || cliThinking
      ? { reasoning: { ...cliEffort, ...cliThinking } }
      : {}),
    ...(resolvedContextWindow !== undefined ||
    legacyMaxOutputTokens !== undefined
      ? {
          context: {
            ...(resolvedContextWindow !== undefined
              ? { contextWindow: resolvedContextWindow }
              : {}),
            ...(legacyMaxOutputTokens !== undefined
              ? { maxOutputTokens: legacyMaxOutputTokens }
              : {}),
          },
        }
      : {}),
  };
  const rawMaxModelRequestRetries = argv.maxModelRequestRetries;
  const resolvedMaxModelRequestRetries = parseModelRequestRetries(
    rawMaxModelRequestRetries,
  );
  if (
    rawMaxModelRequestRetries !== undefined &&
    resolvedMaxModelRequestRetries === undefined
  ) {
    throw new Error(
      `Invalid max model request retries: ${String(rawMaxModelRequestRetries)}. Must be a finite number.`,
    );
  }

  const screenReader =
    argv.screenReader !== undefined
      ? argv.screenReader
      : (settings.ui?.accessibility?.screenReader ?? false);

  const useAlternateBuffer =
    argv.alternateBuffer !== undefined
      ? argv.alternateBuffer
      : (settings.ui?.useAlternateBuffer ?? false);

  // Create MCP enablement manager and callbacks
  // MCP の有効・無効を管理するマネージャーとコールバックを作る。
  const mcpEnablementManager = McpServerEnablementManager.getInstance();
  const mcpEnablementCallbacks =
    mcpEnablementManager.getEnablementCallbacks(loadedSettings);

  // 【補足】MCP の遅延読み込み（lazy load）: 環境変数 MCP_LAZY=1 なら必ず有効、設定ファイルで明示されていれば
  // その値、どちらも無ければ既定で有効（下の configParams.mcpLazyLoad を参照）。
  // --strict-mcp-config 指定時は設定ファイル由来の MCP を一切読まず、明示指定のサーバーだけを使う。
  const mcpServerCommand = settings.mcp?.serverCommand;
  const mcpLazyLoadFromEnvironment = process.env[ENV_MCP_LAZY] === '1';
  const mcpLazyLoadFromSettings = hasExplicitMcpLazyLoadSetting(loadedSettings);
  const mcpSettingsSourcesEnabled = !argv.strictMcpConfig;
  let mcpServers = mcpSettingsSourcesEnabled
    ? resolveSettingsBackedMcpServers(cwd, loadedSettings, borrowedMcpManager)
    : {};

  // The legacy ACP path used to inject MCP servers by writing into
  // settings.mcpServers, which loadCliConfig ignores. Warn so misuse is
  // observable; the new injection path is Config.setDynamicMcpServers.
  // Skip in strict mode because the disk map is intentionally empty
  // there, which would make every disk entry look "runtime-only".
  // 従来の ACP は settings.mcpServers に書き込んで MCP
  // サーバーを渡していたが、loadCliConfig はその値を使わない。誤用が分かるように
  // 警告を出す。現在の追加先は Config.setDynamicMcpServers。
  // 厳密モードではディスク由来の対応表を意図的に空にしている。
  // すべてのディスク上のエントリーを「実行時のみ」と誤認するため、ここでは確認を省く。
  if (
    !argv.strictMcpConfig &&
    settings.mcpServers &&
    Object.keys(settings.mcpServers).length > 0
  ) {
    const diskNames = new Set(Object.keys(mcpServers));
    const runtimeOnly = Object.keys(settings.mcpServers).filter(
      (name) => !diskNames.has(name),
    );
    if (runtimeOnly.length > 0) {
      runLogger.warn(
        `[loadCliConfig] settings.mcpServers contains entries not present in any disk scope: ` +
          `${runtimeOnly.join(', ')}. This is NOT a runtime-injection path. ` +
          `Use Config.setDynamicMcpServers() (see docs/design/mcp-source-model.md). Ignored.`,
      );
    }
  }

  // Handle ENV_MCP_CONFIG before --mcp-config so CLI values override env.
  // CLI の値を環境変数より優先するため、ENV_MCP_CONFIG、--mcp-config の順に処理する。
  let explicitMcpServers: Record<string, MCPServerConfig> = {};
  const envMcpConfig = getTrimmedEnv(ENV_MCP_CONFIG);
  if (envMcpConfig) {
    const external = resolveMcpConfigEntry(
      envMcpConfig,
      cwd,
      ENV_MCP_CONFIG,
    );
    explicitMcpServers = { ...explicitMcpServers, ...tagScope(external, 'flag') };
  }

  // Handle --mcp-config and --strict-mcp-config
  // --mcp-config と --strict-mcp-config を処理する。
  for (const entry of argv.mcpConfig ?? []) {
    const external = resolveMcpConfigEntry(entry, cwd);
    explicitMcpServers = { ...explicitMcpServers, ...tagScope(external, 'flag') };
  }
  mcpServers = { ...mcpServers, ...explicitMcpServers };

  // Filter project-level MCP servers by approval status.
  // Project servers (from Project, Local, or .mcp.json) require
  // explicit user approval. Pending servers are excluded here and will be
  // presented to the user via the approval dialog at startup.
  // 承認状態に基づいて、プロジェクト単位の MCP サーバーを絞り込む。
  // Project、Local、.mcp.json から取得した
  // プロジェクトのサーバーには、利用者の明示的な承認が必要。
  // 承認待ちはここでは除外し、起動時に承認ダイアログで提示する。
  const projectMcpServers = loadProjectMcpJson(cwd, borrowedMcpManager);
  const projectServerNames = getProjectMcpServerNames(
    loadedSettings,
    projectMcpServers,
  );
  // ACP previously omitted LoadedSettings and did not run this startup
  // approval filter. Its interactive Config flag does not imply a TUI MCP
  // approval dialog. Passing session settings must not change that policy.
  // 従来の ACP は LoadedSettings を渡さず、起動時の
  // 承認フィルターを使わなかった。Config に対話フラグがあっても、TUI の MCP
  // 承認ダイアログを使うとは限らない。セッション設定を渡してもこの方針は維持する。
  if (!isAcpMode && projectServerNames.size > 0) {
    const isNonInteractive = !interactive;
    const { approved } = filterMcpServersByApproval(
      mcpServers,
      projectServerNames,
      settings.mcp,
      isNonInteractive,
    );
    mcpServers = approved;
  }

  // Normalize MCP server type values (e.g. 'streamable-http' -> 'http')
  // and warn about unrecognized types.
  // MCP サーバー種別を正規化し（例：'streamable-http' →
  // 'http'）、未知の種別は警告する。
  mcpServers = populateMcpServerCommand(
    normalizeMcpServerConfigs(mcpServers),
    mcpServerCommand,
  );

  // Nothing reads Config.getClientName() today; keep a stable placeholder
  // instead of sniffing the hosting IDE for a value no consumer observes.
  // 現時点で Config.getClientName() の値を読む箇所はない。
  // 使われない値のためにホスト IDE を調べず、固定の代替値を返す。
  const clientName = isAcpMode ? 'vscode' : undefined;

  const useGeneralistProfile =
    settings.experimental?.generalistProfile ?? false;
  const useContextManagement =
    settings.experimental?.contextManagement ?? false;
  const contextManagement = {
    ...(useGeneralistProfile ? generalistProfile : {}),
    ...(useContextManagement ? settings?.contextManagement : {}),
    enabled: useContextManagement || useGeneralistProfile,
  };

  // Select the requested output style name. Core resolves it against its own
  // workspace and plugin set during initialization.
  // Requested-name precedence (highest → lowest): `--output-style` CLI flag →
  // top-level `outputStyle` setting → `general.outputStyle`. Core applies the
  // default and may override the request with a forced plugin style.
  // 要求された出力スタイル名を選ぶ。Core は初期化時に、自身のワークスペースと
  // プラグインの集合を基に名前を解決する。
  // 要求名の優先順位は、高い順に CLI フラグ `--output-style`、最上位の
  // `outputStyle` 設定、`general.outputStyle`。
  // Core が既定値を適用し、プラグインがスタイルを強制する場合はそちらを優先できる。
  const outputStyleName =
    (typeof argv.outputStyle === 'string' && argv.outputStyle) ||
    (typeof settings.outputStyle === 'string' && settings.outputStyle) ||
    (typeof (settings.general as { outputStyle?: unknown } | undefined)
      ?.outputStyle === 'string' &&
      (settings.general as { outputStyle?: string }).outputStyle) ||
    undefined;

  // 【補足】カスタムプロバイダー（利用者が設定で定義する LLM 接続先）の利用可否。
  // リモートワーカーでは無効、SDK 起動では 'sdk'、それ以外は 'local'。
  const customProviderAccessMode = isRemoteWorkerMode()
    ? 'disabled'
    : options.startupMode === 'sdk'
      ? 'sdk'
      : 'local';
  const isLocalInteractiveSession =
    interactive &&
    !isAcpMode &&
    !isSDKMode() &&
    !isRemoteWorkerMode() &&
    (options.startupMode === undefined ||
      options.startupMode === 'interactive') &&
    (argv.outputFormat ?? settings.output?.format ?? 'text') === 'text';
  // Root startup has already fixed the user resource. Embedded callers that
  // enter here directly need the same process-owned initialization first.
  // Only user/flag sources determine the initial shared user resource.
  // Project opt-ins are applied by the session resource view.
  // ルートから起動した場合は、すでにユーザーリソースが確定している。
  // ここへ直接入る組み込み先では、まず同じプロセス単位の初期化を行う。
  // 最初に共有するユーザーリソースを決めるのは user と flag の読み込み元だけ。
  // プロジェクト単位で明示的に有効化したものは、セッションのリソースビューで適用する。
  const resourceService = borrowedResourceService ?? new ResourceService();
  if (resourceService.loadFromAgentsDirectory === undefined) {
    const userResourcesDone = startupStep('user_resources');
    await initializeUserResources(resourceService, loadedSettings);
    userResourcesDone();
  }
  // 【補足】Config のコンストラクター引数。CLI 引数（argv）が設定ファイル（settings）より優先される項目が多い。
  // onModelChange / onReload / onManualSettingsReload などのコールバックで、Config 側から設定の保存や
  // 再読み込みを依頼できるようにしている（core が CLI の設定実装に直接依存しないための依存性逆転）。
  const configParams = {
    pluginManagerFactory: options.pluginManagerFactory,
    managedResourcesProvider: options.managedResourcesProvider,
    resourceService,
    settingsService,
    startupPhaseObserver: options.startupPhaseObserver,
    modelProviderFactory: options.modelProviderFactory,
    permissionManager: options.permissionManager,
    modelTransportManager: borrowedModelTransportManager,
    customProviderManager: borrowedCustomProviderManager,
    mcpManager: borrowedMcpManager,
    builtinPlugins: borrowedPlugins,
    builtinPluginsInitialization: borrowedPluginsInitialization,
    loadedSettings,
    sessionSettingsManager: loadedSettings,
    acpMode: isAcpMode,
    // Reviewed execution hosts opt in independently of their result-order policy.
    // Daemon-only and unspecified integration hosts retain the core default.
    // 確認済みの実行ホストは、結果の順序を扱う方針とは独立にこの機能を有効化できる。
    // デーモン専用のホストと指定のない統合ホストには、Core の既定値を使う。
    parallelReadOnlyShell:
      isLocalInteractiveSession ||
      options.startupMode === 'interactive' ||
      options.startupMode === 'headless' ||
      options.startupMode === 'sdk' ||
      options.startupMode === 'acp',
    parallelToolStreaming: isLocalInteractiveSession,
    canConsumeAsyncRewake:
      argv.inputFormat === 'stream-json' || isRemoteWorkerMode(),
    clientName,
    sessionId,
    sessionPersistence: argv.sessionPersistence !== false,
    clientVersion: await getVersion(),
    embeddingModel: DEFAULT_EMBEDDING_MODEL,
    targetDir: cwd,
    includeDirectories,
    loadMemoryFromIncludeDirectories:
      settings.context?.loadMemoryFromIncludeDirectories || false,
    discoveryMaxDirs: settings.context?.discoveryMaxDirs,
    memoryBoundaryMarkers: settings.context?.memoryBoundaryMarkers,
    agentsMdExcludes: settings.agentsMdExcludes,
    importFormat: settings.context?.importFormat,
    contextFileName: settings.context?.fileName,
    debugMode,
    question,
    worktreeSettings,

    coreTools,
    excludeTools,
    mcpServerCommand,
    mcpServers,
    mcpSettingsSourcesEnabled,
    pluginMcpServersEnabled:
      !argv.strictMcpConfig || argv.allowPluginMcp === true,
    mcpInitializationWaitStrategy: options.mcpInitializationWaitStrategy,
    mcpLazyLoad: mcpLazyLoadFromEnvironment
      ? true
      : mcpLazyLoadFromSettings
        ? settings.mcp?.lazyLoad === true
        : true,
    mcpEnablementCallbacks,
    allowedMcpServers: argv.allowedMcpServerNames ?? settings.mcp?.allowed,
    blockedMcpServers: argv.allowedMcpServerNames
      ? undefined
      : settings.mcp?.excluded,
    agents: settings.agents,
    blockedEnvironmentVariables:
      settings.security?.environmentVariableRedaction?.blocked,
    allowedEnvironmentVariables:
      settings.security?.environmentVariableRedaction?.allowed,
    enableEnvironmentVariableRedaction:
      settings.security?.environmentVariableRedaction?.enabled,
    userMemory: '',
    memoryMdFileCount: 0,
    geminiMdFilePaths: [],
    permissionModeFlag: argv.permissionMode,
    allowedTools: allowedToolsCli,
    disallowedTools: disallowedToolsCli,
    usageStatisticsEnabled: settings.privacy?.usageStatisticsEnabled,
    accessibility: {
      ...settings.ui?.accessibility,
      screenReader,
    },
    fileFiltering,
    fileCheckpointing: settings.general?.fileCheckpointing?.enabled,
    proxy,
    allowedHttpHookUrls: settings.allowedHttpHookUrls,
    cwd,
    fileDiscoveryService: fileService,
    model: resolvedModel,
    modelSource: argv.model === undefined ? 'config' : 'cli',
    ultracode:
      ultracodeAllowed &&
      (cliRequestsUltracode ||
        (settings.ultracode === true && !hasExplicitOrdinaryEffort)),
    workflowKeywordTriggerEnabled:
      ultracodeAllowed && settings.workflowKeywordTriggerEnabled !== false,
    launchModelConfig,
    cliReasoningEffort: argv.reasoningEffort,
    cliContextWindow: argv.contextWindow,
    sessionPlugins,
    enableExtensionReloading: settings.experimental?.extensionReloading,
    enableAgents: settings.experimental?.enableAgents,
    allowedAgentSources:
      options.scope === 'host'
        ? ['user']
        : argv.settingSources
          ? parseSettingSourcesFlag(argv.settingSources)
          : undefined,
    settingSources: options.scope === 'host' ? ['user'] : argv.settingSources,
    inlineAgentsJson: argv.agents,
    sessionAgent: argv.agent ?? settings.agent,
    customSystemPrompt: resolveSystemPromptArg(
      argv.systemPrompt,
      argv.systemPromptFile,
    ),
    appendSystemPrompt: resolveSystemPromptArg(
      argv.appendSystemPrompt,
      argv.appendSystemPromptFile,
    ),
    outputStyleName,
    language: settings.language?.trim() || undefined,
    plan: settings.general?.plan?.enabled ?? true,
    planSettings: settings.general?.plan?.directory
      ? settings.general.plan
      : (extensionPlanSettings ?? settings.general?.plan),
    enableEventDrivenScheduler: true,
    skillsSupport: settings.skills?.enabled ?? true,
    loadSkillsFromAgentsDirectory:
      resolveLoadSkillsFromAgentsDirectory(loadedSettings),
    disableBuiltinSkills: argv.disableBuiltinSkills,
    enableBuiltinSkills: argv.enableBuiltinSkills,
    disabledSkills: settings.skills?.disabled,
    disableSkillShellExecution: settings.skills?.disableShellExecution,
    skillVisibilityOverrides: settings.skillOverrides,
    skillListingMaxDescChars: settings.skillListingMaxDescChars,
    skillListingBudgetFraction: settings.skillListingBudgetFraction,
    dream: settings.dream,
    worktree: normalizeWorktreeCreationSettings(settings.worktree),
    autoMemoryEnabled: settings.autoMemoryEnabled,
    autoMemoryUserScopeEnabled: settings.autoMemoryUserScopeEnabled,
    contextManagement,
    modelSteering: settings.experimental?.modelSteering,
    topicUpdateNarration: settings.experimental?.topicUpdateNarration,
    noBrowser: !!process.env['NO_BROWSER'],
    summarizeToolOutput: settings.model?.summarizeToolOutput,
    folderTrust,
    interactive,
    trustedFolder,
    useBackgroundColor: settings.ui?.useBackgroundColor,
    useAlternateBuffer,
    useTerminalBuffer: settings.ui?.terminalBuffer,
    useRenderProcess: settings.ui?.renderProcess,
    useRipgrep: settings.tools?.useRipgrep,
    shellToolInactivityTimeout: settings.tools?.shell?.inactivityTimeout,
    truncateToolOutputThreshold: settings.tools?.truncateToolOutputThreshold,
    eventEmitter: coreEvents,
    output: {
      format: (argv.outputFormat ?? settings.output?.format) as OutputFormat,
    },
    adk: settings.experimental?.adk,
    fakeResponses: argv.fakeResponses,
    recordResponses: argv.recordResponses,
    retryFetchErrors: settings.general?.retryFetchErrors,
    maxAttempts:
      resolvedMaxModelRequestRetries === undefined
        ? settings.general?.maxAttempts
        : modelMaxAttemptsFromRetries(resolvedMaxModelRequestRetries),
    disableLLMCorrection: settings.tools?.disableLLMCorrection,
    rawOutput: argv.rawOutput,
    acceptRawOutputRisk: argv.acceptRawOutputRisk,
    // TODO: loading of hooks based on workspace trust
    // TODO: ワークスペースの信頼状態に応じてフックを読み込む。
    enableHooks:
      settings.disableAllHooks !== true && settings.hooksConfig.enabled,
    enableHooksUI:
      settings.disableAllHooks !== true && settings.hooksConfig.enabled,
    hooks: settings.hooks || {},
    projectHooks: projectHooks || {},
    localHooks: localHooks || {},
    userHooks: userHooks || {},
    flagHooks: flagHooks || {},
    onModelChange: (model: string) => saveModelChange(loadedSettings, model),
    onReload: async () => {
      const refreshedSettings = loadedSettings;
      return {
        disabledSkills: refreshedSettings.merged.skills.disabled,
        agents: refreshedSettings.merged.agents,
        // Hook definitions from each source, matching the shape used at
        // initial config construction in the TUI entry module. Use `?? {}` so that
        // removing all hooks from a file yields an empty object (not
        // `undefined`), which lets updateHookDefinitions() clear stale defs.
        // 各読み込み元から得たフック定義。TUI のエントリーモジュールで Config を
        // 最初に作るときの構造に合わせる。`?? {}` を使うと、ファイルからフックを
        // すべて削除した場合も `undefined` ではなく空のオブジェクトが
        // 渡り、updateHookDefinitions() が古い定義を消去できる。
        hooks: refreshedSettings.merged.hooks ?? {},
        projectHooks: refreshedSettings.project.settings.hooks ?? {},
        localHooks: refreshedSettings.local.settings.hooks ?? {},
        userHooks: refreshedSettings.user.settings.hooks ?? {},
        flagHooks: refreshedSettings.flag.settings.hooks ?? {},
      };
    },
    onManualSettingsReload: () => loadedSettings.reload(),
    isExternalImportApproved: () =>
      isExternalImportApprovedForProject(cwd, settings.security),
    customProviderSettings:
      customProviderAccessMode === 'disabled' ? undefined : settings.providers,
    customProviderAccessMode,
    compressionConfig: settings.compression as unknown as
      | Partial<import('@qwen-code/core').CompressionConfig>
      | undefined,
    getSetting: (section: string) =>
      (settings as unknown as Record<string, unknown>)[section],
    getSettings: () => settings,
    getLaunchSetting: (section: string) =>
      (
        loadedSettings.flag.originalSettings as unknown as Record<
          string,
          unknown
        >
      )[section],
  };

  const configBuildDone = startupStep('config_build');
  const config = new Config(
    configParams as ConstructorParameters<typeof Config>[0],
  );
  rememberExplicitMcpServers(config, Object.keys(explicitMcpServers));
  configBuildDone();

  config.enableBuiltinPluginsForHeadless();

  // Inject settings file content validator so that Edit/Write tools
  // reject writes that would produce invalid settings JSON.
  // 設定ファイルの内容を検証する関数を注入し、不正な設定 JSON を
  // 生成する書き込みを Edit/Write ツールで拒否する。
  config.setSettingsContentValidator(validateSettingsContent);

  // 【補足】「素の」ヘッドレス = 非対話で、外部の権限確認手段（stdio 権限プロンプトや MCP ツール）も無い状態。
  // この場合は ask_user などの対話ツールを隠し、プランモードも使わない。
  let isPlainHeadless = false;

  isPlainHeadless =
    !interactive && !headlessPermissionPromptMode.hasExternalPermissionHandler;
  config.setHideInteractiveTools(isPlainHeadless);

  // Activate plan work state when plan was requested at startup. Plan is a
  // session-level work state, not a permission mode: the permission mode starts
  // at "default" and the request is routed to PlanStateManager here.
  // Plan is fully disabled in plain headless mode (no user to approve).
  // 起動時にプランを要求されたら、セッションの作業状態をプランにする。
  // これは権限モードではない。権限モードは "default" で開始し、
  // ここで PlanStateManager に要求を渡す。
  // 通常のヘッドレスモードには承認する利用者がいないため、プラン機能を無効にする。
  const startupModeRequest =
    argv.permissionMode || settings.general?.defaultPermissionMode;
  if (isPlanModeRequest(startupModeRequest) && !isPlainHeadless) {
    if (config.isPlanEnabled()) {
      config.planStateManager.enter();
      config.notifyPlanStateChanged();
      runLogger.log('Started in plan mode (permission mode = default).');
    } else {
      runLogger.warn(
        'Permission mode "plan" is disabled in your settings. Falling back to "default".',
      );
    }
  }

  // Acquire the workspace resource view here, before runtime initialization.
  // Config.initialize reuses it, or reacquires if its workspace context changes.
  // 実行環境の初期化より先に、ここでワークスペースのリソースビューを取得する。
  // Config.initialize は同じビューを再利用し、ワークスペースのコンテキストが変わった場合だけ取得し直す。
  const prepareResourceViewDone = startupStep('prepare_resource_view');
  try {
    await config.prepareResourceView();
  } catch (error) {
    // The acquired resource handle is refcounted; without a Config.dispose the
    // shared entry and its watchers would leak in long-lived processes.
    // 取得したリソースハンドルには参照カウントがある。Config.dispose を
    // 呼ばないと、長時間稼働するプロセスで共有エントリーとその監視が解放されない。
    runLogger.error(
      `[Config] Failed to prepare resource view: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    await config.dispose().catch(() => undefined);
    throw error;
  } finally {
    prepareResourceViewDone();
  }
  return config;
}

// 【補足】いずれかの設定ファイル層で `mcp.lazyLoad` が明示されているか。
// マージ後の設定ではスキーマ既定値と区別できないため、各層を直接調べる。
function hasExplicitMcpLazyLoadSetting(
  loadedSettings: LoadedSettings,
): boolean {
  return [
    loadedSettings.user,
    loadedSettings.project,
    loadedSettings.local,
    loadedSettings.flag,
  ].some((source) => source.settings.mcp?.lazyLoad !== undefined);
}

// 【補足】設定の tools.exclude と追加の除外ツール（非対話時の ask_user など）を Set で重複排除して結合する。
function mergeExcludeTools(
  settings: MergedSettings,
  extraExcludes: string[] = [],
): string[] {
  const allExcludeTools = new Set([
    ...(settings.tools.exclude || []),
    ...extraExcludes,
  ]);
  return Array.from(allExcludeTools);
}
