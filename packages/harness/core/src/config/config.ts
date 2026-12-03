/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 1 セッション分の実行時設定と依存オブジェクトをまとめて保持する
// 中心クラス `Config` を定義する（harness 版 core）。
// - CLI 引数・settings.json 由来の値（ConfigParameters）を受け取り、モデル選択・権限モード・
//   MCP サーバー・スキル・エージェント・メモリ（QWEN.md 等）・フック・ツールレジストリなどを初期化する。
// - Java でいえば「アプリケーションコンテキスト + 設定 Bean」を兼ねた巨大なファサードで、
//   ほぼすべてのサブシステムが `config.getXxx()` 経由で他の部品にアクセスする。
// - 主な生成元: packages/harness/cli/src/config/config.ts の loadCliConfig() 系（`new Config(...)`）。
//   生成後に initialize() / initializeForInteractiveStartup() を呼んで非同期初期化を完了させる。
// - 関連: ./managedResources.ts（管理対象スキル/MCP）、./worktreeRuntime.ts（worktree 切替）、
//   ../provider/impl/modelProviderManager.ts（モデル一覧と選択）、../tools/tool-registry.ts（ツール登録）。
import type { PrepareModelSelection } from '../provider/model/modelSelector.js';
import { parseMcpToolName } from '../mcp/tools/mcp-names.js';
import { buildMcpToolName } from '../mcp/tools/mcp-tool.js';
import { createModelSelectionPolicy } from '../core/model-policy.js';
import { createModelRequestGuard } from '../provider/session-model.js';

import { backgroundContinuationRegistry } from '../tasks/background-continuation-registry.js';
import { withModelRequestRetryConfig } from '../model-request/retry-context.js';

import type { PluginManagerFactory } from '../plugins/management/pluginManager.js';
import {
  isManagedMcpEnabled,
  managedMcpRefreshNames,
  type ManagedMcpRefreshTarget,
  type ManagedResourcesProvider,
  type ManagedSkillResource,
  type ManagedMcpResource,
} from './managedResources.js';
import type { SessionPluginRuntime } from '../plugins/management/sessionPluginRuntime.js';
import { resetCodeModeSession } from '../codemode/session.js';
import {
  DEFAULT_SKILL_LISTING_MAX_DESC_CHARS,
  DEFAULT_SKILL_LISTING_BUDGET_FRACTION,
} from '../skills/skillListingDefaults.js';

import type { SystemPrompt } from '../prompts/types.js';
import { ModelProviderManager } from '../provider/impl/modelProviderManager.js';
import type { ModelProvider } from '../provider/modelProvider.js';
import type { Model, ModelConfig } from '../provider/model/model.js';
import { resolveModelName } from '../provider/model/resolveModelName.js';
import { ModelTransportManager } from '../provider/transport/modelTransportManager.js';
import { ChatCompletionsTransport } from '../provider/transport/impl/chatCompletionsTransport.js';
import { MessagesTransport } from '../provider/transport/impl/messagesTransport.js';
import { ResponsesTransport } from '../provider/transport/impl/responsesTransport.js';
import { GeminiTransport } from '../provider/transport/impl/geminiTransport.js';
import type { CustomProviderManager } from '../provider/custom/customProviderManager.js';
import type { BuiltinPluginContributions } from '../builtin-plugins/registry.js';
import { syncBuiltinPluginTools } from '../builtin-plugins/tool.js';
import { CONFIG_DIR } from '../utils/paths.js';
import { PermissionModeUnavailableError } from '../permissions/manager/policy.js';

import { createToolFileStateCache } from '../utils/fileStateCache.js';
import * as path from 'node:path';
import process from 'node:process';
import type { FileHistoryManager } from '../file-history/file-history.js';
import type {
  WorktreeCreationSettings,
  WorktreeEntryRequest,
  WorktreeSettings,
} from '../services/worktree/contracts.js';
import {
  enterConfigWorktree,
  restoreConfigWorktree,
  releaseConfigWorktreeOwnership,
} from './worktreeRuntime.js';
export type {
  WorktreeCreationSettings,
  WorktreeSettings,
} from '../services/worktree/contracts.js';
import type {
  ContextManagementConfig,
  ToolOutputMaskingConfig,
} from '../context/types.js';
export type { SessionResumeData } from '../services/sessionResumeData.js';
import {
  AuthType,
  ResourceService,
  SettingsService,
  type LoadedSettings,
} from '@qwen-code/resource';
import {
  getClientMetadata,
  ENV_MCP_INIT_BUDGET_MS,
  ENV_PLAN_MODE_INTERVIEW_PHASE,
  ENV_PLAN_PHASE4_VARIANT,
  getAutoMemoryHeadlessProjectEnvOverride,
  getAutoMemoryHeadlessUserEnvOverride,
  isAutoMemoryHeadlessEnvEnabled,
} from './brand.js';
import { FakeResponseStore } from '../core/fakeResponseStore.js';
import { getModelRequestIdentity } from './modelRequestIdentity.js';
import {
  CustomProviderAccess,
  CustomProviderAccessError,
  type CustomProviderAccessMode,
  type CustomProviderAccessState,
} from './custom-provider-access.js';
import {
  CustomProviderRegistry,
  formatCustomProviderConfigurationWarnings,
  type CustomProviderModelDescriptor,
  type CustomProvidersState,
  type CustomProvidersInactiveReason,
} from '../provider/custom/index.js';
import {
  resolveTasksEnabled,
  resolveWorktreeEnabled,
} from './feature-flags.js';
import { tagScope } from './mcpServerScope.js';
import type {
  EditableSettingSource,
  PermissionsSettingsJson,
} from '../permissions/settings/permissionsLoader.js';
import {
  type SessionState,
  createSessionState,
} from '../thread-manager/session/index.js';
import {
  getAutoMemoryFeatureGateConfig,
  isAutoMemoryFeatureGateEnabled as resolveAutoMemoryFeatureGateEnabled,
  setAutoMemoryFeatureGateChangeHandler,
} from '../config-service/features/autoMemory.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { StreamingToolExecutor } from '../tool-executor/index.js';
import type { ToolExecutor } from '../tool-executor/index.js';
import { ensureConfigReadyForRequest } from '../config-service/index.js';
import {
  getCodeModeFeatureConfig,
  type CodeModeFeatureConfig,
} from '../config-service/features/codeMode.js';
import { isKeptByAllowList } from '../tools/tool-exposure.js';
import {
  isCodeModeSupported,
  resolveCodeModeExposure,
  type CodeModeExposure,
  type CodeModeSetting,
} from '../codemode/settings.js';
import { ReadFileTool } from '../tools/read-file.js';
import { RipGrepTool } from '../tools/ripGrep.js';
import { GlobTool } from '../tools/glob.js';
import { ActivateSkillTool } from '../tools/activate-skill.js';
import { EditTool } from '../tools/edit.js';
import { NotebookEditTool } from '../tools/notebook-edit.js';
import { ShellTool } from '../tools/shell.js';
import { PowerShellTool } from '../tools/powerShell.js';
import {
  resolveShellCapabilitySnapshot,
  type ShellCapabilitySnapshot,
} from '../tools/powerShellFeatureGate.js';
import { getPowerShellRuntime } from '../utils/shell/powerShell.js';
import { MonitorTool } from '../tools/monitor.js';
import { TaskStopTool } from '../tools/task-stop.js';
import {
  BashInputTool,
  BashOutputTool,
  BashResizeTool,
} from '../tools/bash-pty.js';
import { isBashPtyToolsEnabled } from '../tools/bash-pty-feature-gate.js';
import { WriteFileTool } from '../tools/write-file.js';
import { WebFetchTool } from '../tools/web-fetch.js';
import {
  deriveLocalContextFilenames,
  normalizeContextFilenames,
} from '../tools/memoryTool.js';
import { AskUserTool } from '../tools/ask-user.js';
import { AskUserAsyncTool } from '../tools/ask-user-async.js';
import { SleepTool } from '../tools/sleep.js';
import { UpdateTopicTool } from '../tools/topicTool.js';
import { TopicState } from './topicState.js';
import { ExitPlanModeTool } from '../tools/exit-plan-mode.js';
import { EnterPlanModeTool } from '../tools/enter-plan-mode.js';
import { EnterWorktreeTool } from '../tools/enter-worktree.js';
import { ExitWorktreeTool } from '../tools/exitWorktree.js';
import type { HookDefinition, HookEventName } from '../hooks/types.js';

/** Hook definitions keyed by event name — used for per-source hook storage. （イベント名をキーにしたフック定義の表。設定ソースごとにフックを保持するのに使う。【補足】`{ [K in HookEventName]?: ... }` は mapped type で、Java の EnumMap<HookEventName, List<HookDefinition>> に近い） */
type HookDefinitionsByEvent = { [K in HookEventName]?: HookDefinition[] };
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { sessionStatsService } from '../services/session-stats.js';
import { startupProfiler } from '../utils/startupProfiler.js';
import { coreEvents, CoreEvent } from '../utils/events.js';
import {
  DEFAULT_COMPRESSION_CONFIG,
  type CompressionConfig,
} from '../compression-v2/config.js';
import { tokenLimit } from '../core/tokenLimits.js';
import { DEFAULT_EMBEDDING_MODEL } from './models.js';
import { shouldAttemptBrowserLaunch } from '../utils/browser.js';
import type { MCPOAuthConfig } from '../mcp/connector/oauth/provider.js';
import type {
  MCPServerConfig,
  McpPluginOwner,
} from '../mcp/mcpServerConfig.js';
export {
  AuthProviderType,
  MCPServerConfig,
  createSdkMcpServerConfig,
  type MCPServerConfigFields,
  type McpPluginOwner,
  type McpServerScope,
  type McpToolRuntimeOverride,
} from '../mcp/mcpServerConfig.js';
export { findUnavailableConfiguredCustomProviderModel } from './customProviderAvailability.js';
import type { BuiltinSessionContext } from '../builtin-plugins/types.js';
import { getSessionArtifactProjectRoots } from '../services/sessionArtifactRoots.js';
import { CronCreateTool } from '../tools/cron-create.js';
import { CronDeleteTool } from '../tools/cron-delete.js';
import { CronListTool } from '../tools/cron-list.js';
import { ScheduleWakeupTool } from '../tools/schedule-wakeup.js';
import { CronManager } from '../cron/cronManager.js';
import { CronTurn } from '../cron/cron-turn.js';
import type { TurnHookModuleFactory } from '../core/turn-hooks.js';
import type { QueryEventRuntime } from '../event-bus/runtime.js';
import {
  StandardFileSystemService,
  type FileSystemService,
} from '../services/fileSystemService.js';
import {
  TaskCreateTool,
  TaskGetTool,
  TaskListTool,
  TaskUpdateTool,
} from '../tools/taskTools.js';
import {
  GetGoalTool,
  CreateGoalTool,
  UpdateGoalTool,
} from '../tools/goalTools.js';
import { GoalManager } from '../goal/GoalManager.js';
import { GoalStorage } from '../goal/GoalStorage.js';
import { WriteTodosTool } from '../tools/write-todos.js';
import type { FallbackModelHandler } from '../fallback/types.js';
import { ModelAvailabilityService } from '../availability/modelAvailabilityService.js';
import { OutputFormat } from '../output/types.js';
import { PlanStateManager } from '../plan/planStateManager.js';
import {
  type AgentModelConfig,
  resolveConfiguredAgentModel,
} from '../agents/agentModelConfig.js';
import { MemoryContextManager } from '../context/memoryContextManager.js';
import { TaskStore } from '../tasks/task-store.js';
import { resolveTaskListId } from '../tasks/task-list-id.js';
import {
  mergeLlmGenerationConfigs,
  normalizeLlmGenerationConfig,
  type LlmGenerationConfig,
} from './generation-config.js';
import {
  getSupportedContextWindows,
  resolveContextWindow,
} from '../qoder/models/context-windows.js';
import { findUnsupportedModelConfig } from '../provider/model/modelConfig.js';

/** Capability facts of a session model consulted by context-window checks. （コンテキストウィンドウ関連のチェックで参照する、セッションモデルの能力情報） */
interface SessionModelCapabilities {
  /** Server model, direct-connection model, or custom provider model. （サーバー提供モデル・直接接続モデル・カスタムプロバイダーモデルのいずれか） */
  readonly kind: 'qoder' | 'direct' | 'custom';
  maxInputTokens: number;
  readonly availableContextWindows?: readonly number[];
  readonly defaultContextWindow?: number;
}

// 【補足】listedModelCapabilities: モデル一覧（ModelProviderManager.listModels）に載っている Model から
// SessionModelCapabilities を組み立てる。source が 'qoder' 以外ならカスタム、'connection' プロパティを
// 持てば直接接続、それ以外はサーバーモデルと判定する。`...(cond ? {...} : {})` は
// 「条件を満たす時だけプロパティを足す」TypeScript/JS の定番イディオム。
function listedModelCapabilities(model: Model): SessionModelCapabilities {
  const windows = model.capabilities.contextWindows.map(
    (window) => window.tokens,
  );
  const defaultWindow = model.defaultModelConfig?.context?.contextWindow;
  return {
    kind:
      model.source !== 'qoder'
        ? 'custom'
        : 'connection' in model
          ? 'direct'
          : 'qoder',
    maxInputTokens: model.limits.maxContextTokens,
    ...(windows.length > 0 ? { availableContextWindows: windows } : {}),
    ...(defaultWindow !== undefined
      ? { defaultContextWindow: defaultWindow }
      : {}),
  };
}

/** Custom provider route capabilities. （カスタムプロバイダー経由のモデルの能力情報。最大入力トークン数のみ設定する） */
function customProviderModelCapabilities(
  model: CustomProviderModelDescriptor,
): SessionModelCapabilities {
  return { kind: 'custom', maxInputTokens: model.contextWindow };
}
import { isContextWindowSelectionEnabled } from '../config-service/features/contextWindowSelection.js';

/**
 * What a caller knows about a permission mode change that the setter cannot see.
 *
 * `trigger` answers where the change came from; the rest describes the entry point
 * that made it. Used for diagnostics only.
 *
 * 日本語
 * 権限モード変更について、呼び出し側だけが知っていて setter（setPermissionMode）側からは見えない情報。
 * `trigger` は変更の発生源（スラッシュコマンド・ショートカット・リモート・ツール・フック等）を表し、
 * 残りのフィールドは変更を行ったエントリポイントの情報。診断（ログ・テレメトリ）目的でのみ使う。
 */
export interface PermissionModeChangeContext {
  trigger?:
    | 'slash'
    | 'shortcut'
    | 'remote'
    | 'tool'
    | 'hook'
    | 'config'
    | 'startup'
    | 'unknown';
  persisted?: boolean;
  settingScope?: string;
}

// Re-export OAuth config type （OAuth 設定型などを再エクスポートする。【補足】`export type { ... }` は型だけを再公開する構文で、実行時コードには残らない）
export type { MCPOAuthConfig, AnyToolInvocation, AnyDeclarativeTool };
import type { AnyToolInvocation, AnyDeclarativeTool } from '../tools/tools.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import { Storage } from './storage.js';
import type { ShellExecutionConfig } from '../services/shellExecutionService.js';
import {
  initializeShellSession,
  runWithShellSession,
  setCwdChangedCallback,
} from '../utils/Shell.js';
import {
  type AgentResourceView,
  type OutputStyleResourceView,
  type ProjectResource,
  type ProjectResourceOptions,
  type ResourceHandle,
  type SkillResourceView,
  type UserResource,
} from '@qwen-code/resource';
import type {
  AgentResourceDefinition,
  AgentResourceLoadError,
  ResourceChangeEvent,
  SkillDefinition,
  SkillLoadError,
} from '@qwen-code/resource';
import {
  createConfigStartupRuntime,
  type ConfigStartupGate,
  type StartupDegradation,
  type StartupGateResult,
  type StartupRuntime,
  type StartupSnapshot,
} from '../startup/startupRuntime.js';
import { FileExclusions } from '../utils/ignorePatterns.js';
import {
  InMemoryToolCallSnapshotStore,
  type ToolCallSnapshotStore,
} from '../tool-executor/tool-call-snapshot.js';
import type { Message } from '../protocol/transcript/message.js';
import type { EventEmitter } from 'node:events';
import type { PermissionMode } from '../permissions/manager/decision/index.js';
import { permissionRulesFromStartup } from '../permissions/settings/startup-rules.js';
import type { SessionPermissionManager as SessionPermissionAPI } from '../permissions/manager/session-permission-manager.js';
import { loadPermissionRulesFromLoadedSettings } from '../permissions/settings/rule-sources.js';
import {
  hasAutoModeBlock,
  readGlobalAutoModeUserConfig,
} from '../permissions/permission-modes/auto/classifier-init.js';
import { createEagerMcpToolChecker } from '../permissions/config-checker-deps.js';
import { resolveStartupPermissionMode } from '../permissions/settings/startup-mode.js';
import { createClassifierInputsForConfig } from '../permissions/config-checker-deps.js';
import type { PermissionManager } from '../permissions/manager/permission-manager.js';
import {
  AUTO_MODE_UNSUPPORTED_MESSAGE,
  BYPASS_PERMISSIONS_DISABLED_MESSAGE,
  isAutoMode,
  isDefaultMode,
  isPlanStateBlockedByMode,
  isYoloMode,
  PLAN_MODE_FORCE_EXITED_MESSAGE,
} from '../permissions/permission-modes/index.js';
import { PermissionAskChannel } from '../permissions/permission-ask-channel.js';
import { createSettingsAccessor } from '../permissions/settings/settingsAccessorFactory.js';
import {
  permissionRuleValueFromString,
  isMcpName,
  mcpToolNameMatchesRule,
} from '../permissions/manager/decision/index.js';
import {
  loadAllPermissionRulesFromDisk,
  rulesToPermissionRules,
} from '../permissions/settings/permissionsLoader.js';
import { HookSystem, hasBlockingResult } from '../hooks/index.js';
import { getSessionEnvScript as resolveSessionEnvScript } from '../hooks/sessionEnvironment.js';
import type { HierarchicalMemory } from './memory.js';
import { AgentRegistry } from '../agents/registry/agentRegistry.js';
import { readAgentSelectionDefaults } from '../agents/agentModelConfig.js';
import { AgentTool } from '../agents/subagent-tool.js';
import { createAgentTeamTools } from '../agents/teams/agent-team-tools.js';
import {
  isCrossSessionMessagingEnabled,
  isListAgentsToolEnabled,
} from '../messaging/cross-session-feature.js';
import { ListAgentsTool } from '../messaging/list-agents-tool.js';
import {
  deriveSessionTeamName,
  isInProcessTeammateFeatureEnabled,
} from '../agents/teams/agent-teams-feature.js';
import {
  ensureAgentTeam,
  removeAgentTeam,
} from '../agents/teams/agent-team-runtime.js';
import { WorkflowTool } from '../workflows/index.js';
import { runLogger } from '../utils/runLogger.js';
import { SkillManager } from '../skills/skillManager.js';
import { loadOutputStylesFromDir } from '../prompts/outputStyles/loader.js';
import type {
  OutputStyleConfig,
  ResolvedOutputStyle,
} from '../prompts/outputStyles/types.js';
import { OutputStyleManager } from '../prompts/outputStyles/outputStyleManager.js';
import {
  StartupDiagnostics,
  type StartupPhaseObserver,
} from '../startup/startupDiagnostics.js';
import { traceStartupStep } from '../utils/startupTrace.js';
import type { AgentDefinition, AgentSource } from '../agents/types.js';
import { isSubpath, resolveToRealPath } from '../utils/paths.js';
import { isAgentMemoryPath } from '../agents/agentMemory.js';
import { toAgentDefinitionLike } from '../agents/agent-setup.js';
import type { AgentDefinitionLike } from '../prompts/types.js';
import { InjectionService } from './injectionService.js';
import { setTaskOutputDir } from '../utils/task/diskOutput.js';
import type { AgentLoopContext } from './agent-loop-context.js';
import type { TaskRegistry } from '../tasks/task-registry.js';
import { TranscriptStore } from '../services/transcript/store.js';
import { getSessionTranscriptPath } from '../services/transcript-paths.js';
import type {
  TranscriptMessage,
  TranscriptWorktreeSession,
} from '../protocol/transcript/entry.js';
import {
  emitSessionPhaseFinished,
  emitSessionPhaseStarted,
} from '../utils/diagnosticInterceptors.js';

/**
 * Per-session auth snapshot.
 *
 * Only `authType` has persistent readers; the remaining fields are transport
 * inputs that `refreshAuth` callers may pass through.
 *
 * 日本語
 * セッションごとの認証情報のスナップショット。
 * 永続的に読まれるのは `authType` だけで、残りのフィールドは `refreshAuth` の呼び出し側が
 * トランスポート（HTTP 通信層）へ受け渡すための入力値にすぎない。
 */
export type ContentGeneratorConfig = {
  apiKey?: string;
  authType?: AuthType;
  proxy?: string;
  baseUrl?: string;
  customHeaders?: Record<string, string>;
};

function createContentGeneratorConfig(
  config: Config,
  authType: AuthType | undefined,
  baseUrl?: string,
  customHeaders?: Record<string, string>,
): ContentGeneratorConfig {
  return {
    authType,
    proxy: config.getProxy(),
    baseUrl,
    customHeaders,
  };
}

// 【補足】SessionRuntimeRefreshOptions: セッションのランタイム状態を再構築する際のオプション。
// ツール定義の再生成（refreshTools）、システムプロンプトの再生成（refreshSystemPrompt）、
// モデルルーティングのリセットなどを個別に指定できる。SessionRuntimeBinding.refreshRuntimeContext() に渡される。
export interface SessionRuntimeRefreshOptions {
  refreshTools?: boolean;
  refreshSystemPrompt?: boolean;
  resetModelRouting?: boolean;
  /** Drop captured request fields without rebuilding prompt/tool caches. （プロンプト/ツールのキャッシュは作り直さず、取り込み済みのリクエストフィールドだけを破棄する） */
  invalidateRequestSnapshot?: boolean;
}

// 【補足】SessionRuntimeBinding: Config（設定側）と実際の会話ランタイム（チャット履歴・transcript を持つ側）を
// つなぐインターフェース。Config は会話の中身を直接持たないため、ツール再構築・タイトル保存・worktree 状態の
// 記録などはこのバインディング経由で依頼する。registerSessionRuntimeBinding() で登録される。
// メソッド名の後ろの `?` はオプショナルメソッド（実装しなくてもよい）を意味する。
export interface SessionRuntimeBinding {
  refreshRuntimeContext(
    options: SessionRuntimeRefreshOptions,
  ): void | Promise<void>;
  stripThoughtsFromConversationHistory?(): void;
  persistSessionTitle?(title: string): void | Promise<void>;
  recordWorktreeState?(
    state: TranscriptWorktreeSession | null,
    discardLegacyFileHistorySnapshots?: boolean,
  ): void | Promise<void>;
  getTranscriptPath?(): string | undefined;
  synchronizeWorktreeRuntimeState?(
    state: TranscriptWorktreeSession | null,
  ): void;
  activeConversation?: ActiveConversation;
}

/** The persisted conversation the session is currently on, for state derived from it. （セッションが現在対象としている永続化済み会話。そこから導出される状態のために使う） */
export interface ActiveConversation {
  /** Changes whenever the active chain is replaced, such as on resume, rewind or reset. （再開（resume）・巻き戻し（rewind）・リセット等でアクティブな会話チェーンが置き換わるたびに変化する値） */
  revision(): number;
  /** The active chain across Compact Boundaries, oldest first. （コンパクト境界（Compact Boundary＝履歴圧縮の区切り）をまたいだアクティブな会話チェーン。古い順） */
  readChain(): Promise<readonly TranscriptMessage[]>;
}

export interface AccessibilitySettings {
  /** @deprecated Use ui.statusHints instead. （非推奨: 代わりに ui.statusHints を使う） */
  enableLoadingPhrases?: boolean;
  screenReader?: boolean;
}

export interface SummarizeToolOutputSettings {
  tokenBudget?: number;
}

export interface PlanSettings {
  enabled?: boolean;
  directory?: string;
}

export interface OutputSettings {
  format?: OutputFormat;
}

export interface ADKSettings {
  agentSessionNoninteractiveEnabled?: boolean;
  agentSessionInteractiveEnabled?: boolean;
}

export interface AgentRunConfig {
  maxTimeMinutes?: number;
  maxTurns?: number;
}

/**
 * Override configuration for a specific agent.
 * Generic fields (modelConfig, runConfig, enabled) are standard across all agents.
 *
 * 日本語
 * 特定エージェント向けの上書き設定。
 * 汎用フィールド（modelConfig、runConfig、enabled）はすべてのエージェントで共通。
 */
export interface AgentOverride {
  modelConfig?: AgentModelConfig;
  runConfig?: AgentRunConfig;
  enabled?: boolean;
  tools?: string[];
  mcpServers?: Record<string, MCPServerConfig>;
}

export interface AgentSettings {
  overrides?: Record<string, AgentOverride>;
}

export interface CustomTheme {
  type: 'custom';
  name: string;

  text?: {
    primary?: string;
    secondary?: string;
    link?: string;
    accent?: string;
    response?: string;
  };
  background?: {
    primary?: string;
    diff?: {
      added?: string;
      removed?: string;
    };
  };
  border?: {
    default?: string;
  };
  ui?: {
    comment?: string;
    symbol?: string;
    active?: string;
    focus?: string;
    gradient?: string[];
  };
  status?: {
    error?: string;
    success?: string;
    warning?: string;
  };

  // Legacy properties (all optional) （以下はレガシーなプロパティ（すべて任意））
  Background?: string;
  Foreground?: string;
  LightBlue?: string;
  AccentBlue?: string;
  AccentPurple?: string;
  AccentCyan?: string;
  AccentGreen?: string;
  AccentYellow?: string;
  AccentRed?: string;
  DiffAdded?: string;
  DiffRemoved?: string;
  Comment?: string;
  Gray?: string;
  DarkGray?: string;
  GradientColors?: string[];
}

export interface ExtensionInstallMetadata {
  source: string;
  type: 'git' | 'local' | 'link' | 'github-release';
  releaseTag?: string; // Only present for github-release installs. （github-release 形式でインストールした場合のみ存在する）
  ref?: string;
  autoUpdate?: boolean;
  allowPreRelease?: boolean;
}

import {
  DEFAULT_FILE_FILTERING_OPTIONS,
  DEFAULT_MEMORY_FILE_FILTERING_OPTIONS,
  type FileFilteringOptions,
} from './constants.js';
export {
  DEFAULT_CHAT_MODEL_MAX_ATTEMPTS,
  DEFAULT_CHAT_MODEL_MAX_RETRIES,
} from './modelRequestConfig.js';
import { normalizeMaxAttempts } from './modelRequestConfig.js';
import {
  DEFAULT_TOOL_PROTECTION_THRESHOLD,
  DEFAULT_MIN_PRUNABLE_TOKENS_THRESHOLD,
  DEFAULT_PROTECT_LATEST_TURN,
} from '../context/toolOutputMaskingDefaults.js';

import type { LoadedPlugin, PluginError } from '../plugins/types.js';
import { getLoadedPluginId } from '../plugins/management/pluginDependencies.js';
import type { SessionMcpManager } from '../mcp/sessionMcpManager/index.js';
import type { SessionMcpStartupSnapshot } from '../mcp/sessionMcpManager/index.js';
import { McpManager } from '../mcp/mcpManager.js';
import { createDefaultMcpConnectorMap } from '../mcp/connector/defaultConnectorMap.js';
import { registerLazyMcpMetaTools } from '../tools/mcp-lazy/index.js';
import { McpElicitationHost } from '../mcp/elicitation.js';
import { normalizeProxyUrlIfSupported } from '../utils/proxy.js';
import type { EnvironmentSanitizationConfig } from '../services/environmentSanitization.js';
import {
  getErrorMessage,
  FatalAuthenticationError,
  FatalInputError,
} from '../utils/errors.js';
import {
  applyDisallowedTools,
  parseAgentToolExpression,
  AGENT_TOOL_NAME,
  WORKFLOW_TOOL_NAME,
} from '../tools/tool-names.js';
import type { SystemPromptAssembler } from '../prompts/system-prompt-assembler.js';

export type { FileFilteringOptions };
export {
  DEFAULT_FILE_FILTERING_OPTIONS,
  DEFAULT_MEMORY_FILE_FILTERING_OPTIONS,
};

// 【補足】DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD: ツール出力をこの文字数を超えたら切り詰める既定しきい値。
// SETTINGS_WATCH_RETRY_DELAYS_MS: 設定ファイル監視（watch）の開始に失敗したときの再試行間隔（ミリ秒）。
// 回数ごとに待ち時間を伸ばし、最後の値で頭打ちにする。
// PERMISSION_SETTING_SCOPE: 権限設定の書き込み先ソース名を、settings のスコープ名（user/project/local）へ対応付ける表。
export const DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD = 40_000;
const SETTINGS_WATCH_RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

const PERMISSION_SETTING_SCOPE: Record<
  EditableSettingSource,
  'user' | 'project' | 'local'
> = {
  userSettings: 'user',
  projectSettings: 'project',
  localSettings: 'local',
};

/**
 * Default maximum time the non-interactive (`-p`), SDK, and ACP entry points
 * wait for MCP servers to finish their initial `initialize` + `tools/list`
 * handshake before proceeding without them.
 *
 * This is a bounded first-turn window, not the per-server connect deadline
 * ({@link MCP_CONNECT_TIMEOUT_MSEC}, 30s): servers still connecting keep
 * running in the background and are picked up by `applyMcpToolRegistration()`
 * if they succeed late. Keep it well below the connect deadline so a single
 * slow server cannot block the first turn for the full connect timeout.
 *
 * Overridable at runtime via {@link ENV_MCP_INIT_BUDGET_MS}; see
 * {@link getNonInteractiveMcpBudgetMs}.
 *
 * Exported so tests can monkey-patch it via module replacement when they
 * need to exercise budget-exceeded behavior without actually waiting.
 *
 * 日本語
 * 非対話モード（`-p`）・SDK・ACP の各エントリポイントが、MCP サーバーの初回ハンドシェイク
 * （`initialize` + `tools/list`）の完了を待つ既定の最大時間。これを過ぎたら MCP なしで処理を進める。
 *
 * これは最初のターン用の上限付き待機時間であり、サーバーごとの接続期限
 * （{@link MCP_CONNECT_TIMEOUT_MSEC}、30 秒）とは別物。接続中のサーバーはバックグラウンドで
 * 動き続け、遅れて成功すれば `applyMcpToolRegistration()` によってツールが取り込まれる。
 * 遅いサーバー 1 台のせいで最初のターンが接続タイムアウトいっぱいまでブロックされないよう、
 * 接続期限よりも十分短くしておくこと。
 *
 * 実行時に {@link ENV_MCP_INIT_BUDGET_MS} で上書き可能（{@link getNonInteractiveMcpBudgetMs} を参照）。
 *
 * テストがモジュール差し替えでこの値を書き換え、実際に待たずに予算超過時の挙動を
 * 検証できるよう export している。
 */
export const NON_INTERACTIVE_MCP_BUDGET_MS = 5_000;

/** Upper bound accepted for the startup MCP wait budget (10 minutes). （起動時の MCP 待機予算として受け付ける上限値（10 分）） */
const MAX_NON_INTERACTIVE_MCP_BUDGET_MS = 10 * 60 * 1_000;

/**
 * Resolve the MCP initialization wait budget for non-interactive/SDK/ACP
 * startup.
 *
 * Defaults to {@link NON_INTERACTIVE_MCP_BUDGET_MS} and can be overridden via
 * {@link ENV_MCP_INIT_BUDGET_MS} (integer
 * milliseconds). `0` disables the wait entirely; missing, non-integer,
 * negative, hex/scientific, or over-10-minute values fall back to the default
 * with a warning so a misconfiguration cannot silently change startup
 * behavior.
 *
 * 日本語
 * 非対話/SDK/ACP 起動時の MCP 初期化待機予算（ミリ秒）を決定する。
 *
 * 既定値は {@link NON_INTERACTIVE_MCP_BUDGET_MS} で、環境変数 {@link ENV_MCP_INIT_BUDGET_MS}
 * （整数ミリ秒）で上書きできる。`0` を指定すると待機を完全に無効化する。未設定・非整数・負数・
 * 16 進/指数表記・10 分超の値は警告を出して既定値に戻す。設定ミスで起動時の挙動が黙って
 * 変わってしまうことを防ぐため。
 * 【補足】`/^\d+$/` で 10 進数字のみを許可しているので、"0x10" や "1e3" のような表記は Number() で
 * 数値化できても NaN 扱いになり既定値へフォールバックする。
 */
function getNonInteractiveMcpBudgetMs(): number {
  const envValue = process.env[ENV_MCP_INIT_BUDGET_MS]?.trim();
  if (!envValue) return NON_INTERACTIVE_MCP_BUDGET_MS;
  const parsed = /^\d+$/.test(envValue) ? Number(envValue) : Number.NaN;
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < 0 ||
    parsed > MAX_NON_INTERACTIVE_MCP_BUDGET_MS
  ) {
    runLogger.warn(
      `Invalid ${ENV_MCP_INIT_BUDGET_MS}="${envValue}"; ` +
        `expected an integer between 0 and ${MAX_NON_INTERACTIVE_MCP_BUDGET_MS}ms. ` +
        `Falling back to ${NON_INTERACTIVE_MCP_BUDGET_MS}ms.`,
    );
    return NON_INTERACTIVE_MCP_BUDGET_MS;
  }
  return parsed;
}

// 【補足】McpInitializationWaitStrategy: 起動時に MCP 初期化をどこまで待つか。
// 'none' = 待たない（対話 TUI など、後から非同期に取り込む）、'budget' = 上記の予算時間まで待つ、
// 'full' = 全サーバーの初期化完了まで待つ。ユニオン型（文字列リテラルの列挙）は Java の enum に相当する。
export type McpInitializationWaitStrategy = 'none' | 'budget' | 'full';

/** What the startup MCP wait did, for `mcp.wait` diagnostics only. （起動時の MCP 待機が何をしたかの記録。`mcp.wait` 診断ログ専用） */
interface McpStartupWaitResult {
  readonly strategy: McpInitializationWaitStrategy;
  /** 0 unless the strategy is `budget`. （戦略が `budget` のとき以外は 0） */
  readonly budgetMs: number;
  /** Time between kicking off session MCP initialization and this wait starting. （セッションの MCP 初期化を開始してから、この待機を始めるまでの経過時間） */
  readonly elapsedSinceStartMs: number;
  readonly outcome: 'settled' | 'failed' | 'budget_exhausted' | 'skipped';
  readonly before: SessionMcpStartupSnapshot;
  readonly after: SessionMcpStartupSnapshot;
}

const EMPTY_MCP_STARTUP_SNAPSHOT: SessionMcpStartupSnapshot = {
  active: 0,
  pending: 0,
  tools: 0,
};

/**
 * Callbacks for checking MCP server enablement status.
 * These callbacks are provided by the CLI package to bridge
 * the enablement state to the core package.
 *
 * 日本語
 * MCP サーバーが有効かどうかを確認するためのコールバック群。
 * CLI パッケージが提供し、CLI 側で管理している有効/無効状態を core パッケージへ橋渡しする。
 */
export interface McpEnablementCallbacks {
  /** Check if a server is disabled for the current session only （現在のセッション限定で無効化されているサーバーかを確認する） */
  isSessionDisabled: (serverId: string) => boolean;
  /** Check if a server is enabled in the file-based configuration （ファイルベースの設定でサーバーが有効になっているかを確認する） */
  isFileEnabled: (serverId: string) => Promise<boolean>;
}

// 【補足】DreamSettings: 「dream」＝アイドル時にバックグラウンドでメモリ（auto memory）を整理・統合する
// 機能の設定。【推測】minHours / minSessions は実行間隔の下限、scanThrottleMinutes は走査頻度の制限。
export interface DreamSettings {
  enabled?: boolean;
  minHours?: number;
  minSessions?: number;
  scanThrottleMinutes?: number;
}

/**
 * Per-model persisted user preferences. Generation fields are flattened for a
 * hand-editable settings shape; `contextWindow` lives alongside them.
 *
 * 日本語
 * モデルごとに永続化されるユーザー設定。生成パラメータ（temperature 等）は手で編集しやすいよう
 * フラットな形で持ち、`contextWindow` も同じ階層に並べる。
 * 【補足】`extends LlmGenerationConfig` なので temperature / topP / maxTokens / reasoning 等を直接持つ。
 */
export interface ModelPreferenceEntry extends LlmGenerationConfig {
  contextWindow?: number;
  /**
   * Deprecated settings compatibility only. New settings flatten generation
   * fields directly onto this preference entry.
   *
   * 日本語
   * 非推奨の設定形式との互換性のためだけに残しているフィールド。新しい設定では生成パラメータを
   * このエントリに直接フラットに書く。
   * @deprecated Use the flattened generation fields on ModelPreferenceEntry. （非推奨: ModelPreferenceEntry 上のフラットな生成フィールドを使う）
   */
  generation?: LlmGenerationConfig;
  /** @deprecated Function switches were removed; kept so old settings stay valid. （非推奨: Function Switch 機能は削除済み。古い設定ファイルがエラーにならないよう残している） */
  functionSwitchSelections?: Record<string, string>;
}

/**
 * Reads generation fields from a model preference. New flattened fields win
 * over the deprecated nested `generation` object while missing fields continue
 * to fall back during migration.
 *
 * 日本語
 * モデル設定から生成パラメータを読み取る。新しいフラット形式のフィールドが、非推奨のネストした
 * `generation` オブジェクトより優先され、フラット側に無い項目は移行期間中 `generation` 側にフォールバックする。
 */
export function generationConfigFromModelPreference(
  entry: ModelPreferenceEntry | undefined,
): LlmGenerationConfig | undefined {
  if (!entry) return undefined;
  // Flattened fields win over the deprecated nested `generation`; reasoning is
  // merged independently. This is the same precedence boundary transports use.
  // フラットなフィールドが非推奨のネスト `generation` より優先される。reasoning は個別にマージされる。
  // これはトランスポート層が使う優先順位の境界と同じ。
  // 【補足】mergeLlmGenerationConfigs(base, override) は後ろの引数が勝つマージ。
  return mergeLlmGenerationConfigs(entry.generation, entry);
}

/**
 * Replaces all generation fields on a preference using the flattened settings
 * representation and removes the deprecated nested wrapper.
 *
 * 日本語
 * 生成パラメータ一式をフラットな設定表現で置き換え、非推奨のネストしたラッパー（generation）を取り除く。
 * 【補足】分割代入（destructuring）で既存の生成系フィールドを `_xxx` に取り出して捨て、残り（...nonGeneration）に
 * 正規化済みの新しい値を重ねて返す。元の entry は変更しない（イミュータブルな更新）。
 */
export function modelPreferenceWithGeneration(
  entry: ModelPreferenceEntry,
  generation: LlmGenerationConfig | undefined,
): ModelPreferenceEntry {
  const {
    generation: _legacyGeneration,
    temperature: _temperature,
    topP: _topP,
    topK: _topK,
    maxTokens: _maxTokens,
    reasoning: _reasoning,
    ...nonGeneration
  } = entry;
  const normalized = normalizeLlmGenerationConfig(generation);
  return { ...nonGeneration, ...(normalized ?? {}) };
}

// 【補足】SessionSettingsScope: セッションが扱う設定ファイルのスコープ（ユーザー/プロジェクト/ローカル）。
export type SessionSettingsScope =
  | 'userSettings'
  | 'projectSettings'
  | 'localSettings';

/** Session projection over process-owned Settings file sources. （プロセス側が所有する設定ファイルソースを、セッションから見たビュー（projection）として扱う） 【補足】watchChanges は外部での設定ファイル変更を監視し、acceptChange で採用可否を判断、onChange で通知する。戻り値の関数を呼ぶと監視を解除する */
export interface SessionSettingsChangeManager {
  watchChanges(callbacks: {
    acceptChange: (
      source: 'user_settings' | 'project_settings' | 'local_settings',
      filePath: string,
    ) => Promise<boolean | { accepted: boolean; refreshSource: boolean }>;
    onChange: (source: SessionSettingsScope) => void;
  }): Promise<() => void>;
}

// 【補足】ConfigParameters: `new Config(params)` に渡す構築パラメータ。CLI 引数・settings.json・
// SDK オプションなどを CLI 側（packages/harness/cli/src/config/config.ts）で集約してここに詰める。
// ほとんどが任意（`?`）で、未指定なら Config 側の既定値が使われる。
export interface ConfigParameters {
  sessionId: string;
  sessionPersistence?: boolean;
  transcriptStore?: TranscriptStore;
  /**
   * 每个 Config 在构造期调用一次，必须返回本会话独占的新 provider 实例，
   * 由本会话 ModelProviderManager 启停。可借用 framework 的 Client、resolver
   * 和 transport，但不得返回由 framework 启停的共享 provider 单例。
   * 主模型由 Manager 在选模时通过 context 传递；同时绑定本会话选模准备规则。
   *
   * 日本語
   * 各 Config は構築時に 1 回だけこれを呼ぶ。本セッション専用の新しいプロバイダーインスタンスを返す必要があり、
   * その起動・停止は本セッションの ModelProviderManager が担う。framework の Client・resolver・transport を
   * 借用するのは構わないが、framework 側で起動・停止される共有プロバイダーのシングルトンを返してはならない。
   * メインモデルはモデル選択時に Manager から context 経由で渡される。同時に本セッションのモデル選択準備ルールも結び付ける。
   */
  modelProviderFactory?: (
    selection: Pick<
      ModelProviderManager,
      'listModels' | 'setSelectionPreparation' | 'setModelAccessCheck'
    >,
    accessMode?: CustomProviderAccessMode,
  ) => readonly ModelProvider[];
  pluginManagerFactory?: PluginManagerFactory;
  managedResourcesProvider?: ManagedResourcesProvider;
  /** 优先借用传入的注册表；未传入时构造支持三种通用协议的注册表。 （渡されたトランスポートレジストリがあればそれを借用する。無ければ 3 種類の汎用プロトコルに対応したレジストリを構築する） */
  modelTransportManager?: ModelTransportManager;
  /** 借用 framework 的配置管理器，不负责创建和销毁。 （framework の設定マネージャーを借用する。生成・破棄の責任は持たない） */
  customProviderManager?: CustomProviderManager;
  clientName?: string;
  clientVersion?: string;
  embeddingModel?: string;
  targetDir: string;
  debugMode: boolean;
  question?: string;

  coreTools?: string[];
  mainAgentTools?: string[];
  excludeTools?: string[];
  mcpServerCommand?: string;
  mcpServers?: Record<string, MCPServerConfig>;
  /** Whether settings.json / .mcp.json may contribute MCP servers. （settings.json / .mcp.json から MCP サーバーを追加してよいか） */
  mcpSettingsSourcesEnabled?: boolean;
  /** Whether enabled plugins may contribute MCP servers. （有効なプラグインが MCP サーバーを追加してよいか） */
  pluginMcpServersEnabled?: boolean;
  mcpEnablementCallbacks?: McpEnablementCallbacks;
  /**
   * Process-level MCP pool owned by the application framework. Sessions share
   * this instance; embedded/test callers may omit it and get a local pool.
   *
   * 日本語
   * アプリケーション framework が所有するプロセスレベルの MCP 接続プール。セッション間で共有する。
   * 組み込み用途やテストでは省略でき、その場合はセッションローカルなプールが作られる。
   */
  mcpManager?: McpManager;
  mcpInitializationWaitStrategy?: McpInitializationWaitStrategy;
  /** Optional sink for existing per-session config startup phases. （既存のセッション単位の設定起動フェーズを受け取る任意の通知先（計測用）） */
  startupPhaseObserver?: StartupPhaseObserver;
  userMemory?: string | HierarchicalMemory;
  memoryMdFileCount?: number;
  memoryMdFilePaths?: string[];
  permissionMode?: PermissionMode;
  /** --permission-mode 原始值；模式决策在 Config 内完成。 （--permission-mode の生の値。どの権限モードにするかの判断は Config 内で行う） */
  permissionModeFlag?: string;
  /** 进程级权限管理器；会话据此派生自己的权限对象，省略则不建权限对象。 （プロセス全体の権限マネージャー。セッションはこれから自分用の権限オブジェクトを派生させる。省略すると権限オブジェクトは作られない） */
  permissionManager?: PermissionManager;
  /** `--allowed-tools`：只允许这些工具。 （`--allowed-tools`: これらのツールだけを許可する） */
  allowedTools?: string[];
  /** `--disallowed-tools`：禁用这些工具。 （`--disallowed-tools`: これらのツールを無効化する） */
  disallowedTools?: string[];
  contextFileName?: string | string[];
  accessibility?: AccessibilitySettings;
  usageStatisticsEnabled?: boolean;
  /** Caller-owned settings instance; Config does not load or copy it. （呼び出し側が所有する設定インスタンス。Config はこれを読み込んだりコピーしたりしない） */
  loadedSettings: LoadedSettings;
  /**
   * Reader for top-level settings sections, supplied at Config construction
   * by the CLI. Config forwards calls verbatim; it does not store its own
   * copy of the merged settings and does not re-read files. The reader
   * returns the value loaded at process start; hot reloads are not observed
   * by this channel today, which matches AI Tracking's restart-to-apply
   * semantics. Omit to disable the plugin-agnostic settings read path.
   *
   * 日本語
   * トップレベルの設定セクションを読むための関数。Config 構築時に CLI から渡される。
   * Config は呼び出しをそのまま転送するだけで、マージ済み設定のコピーを自分で持たず、ファイルも再読込しない。
   * 返すのはプロセス起動時に読み込んだ値で、ホットリロードはこの経路では今のところ反映されない
   * （AI Tracking の「再起動で反映」という仕様と一致している）。省略するとプラグイン非依存の設定読み出し経路が無効になる。
   */
  getSetting?: (section: string) => unknown;
  /**
   * Reader for the complete merged settings snapshot of this session.
   * Config forwards calls verbatim and does not re-read files.
   *
   * 日本語
   * このセッションのマージ済み設定スナップショット全体を読む関数。
   * Config は呼び出しをそのまま転送し、ファイルの再読込はしない。
   */
  getSettings?: () => unknown;
  /**
   * Reader for invocation-only settings such as SDK `--settings` overrides.
   * Unlike getSetting, this excludes persisted user/project/local values.
   *
   * 日本語
   * SDK の `--settings` 上書きのような、起動時指定だけの設定を読む関数。
   * getSetting と違い、永続化された user/project/local の値は含まない。
   */
  getLaunchSetting?: (section: string) => unknown;
  fileFiltering?: {
    respectGitIgnore?: boolean;
    respectBrandIgnore?: boolean;
    enableRecursiveFileSearch?: boolean;
    enableFuzzySearch?: boolean;
    /** @deprecated Recursive @ completion no longer limits its candidate set. （非推奨: `@` による再帰的な補完は、もう候補数を制限しない） */
    maxFileCount?: number;
    searchTimeout?: number;
    customIgnoreFilePaths?: string[];
  };
  fileCheckpointing?: boolean;
  proxy?: string;
  allowedHttpHookUrls?: string[];
  cwd: string;
  fileDiscoveryService?: FileDiscoveryService;
  includeDirectories?: string[];
  model: string;
  /** model 的输入来源；省略时按配置输入处理。 （model の入力元。省略時は設定由来の入力として扱う） */
  modelSource?: 'cli' | 'config';
  /** UltraCode value resolved from persisted/flag settings at startup. （起動時に永続設定/フラグから解決された UltraCode の値） */
  ultracode?: boolean;
  /** Enables the local-TUI `ultracode` keyword trigger. （ローカル TUI の `ultracode` キーワードトリガーを有効にする） */
  workflowKeywordTriggerEnabled?: boolean;
  /**
   * 启动参数（--reasoning-effort / --thinking / --context-window /
   * --max-output-tokens）归一后的本会话主模型偏好：manager 启动后以
   * session-only 方式写入主模型；显式 undefined 表示清除已存值。
   *
   * 日本語
   * 起動引数（--reasoning-effort / --thinking / --context-window / --max-output-tokens）を正規化した、
   * 本セッションのメインモデル向け設定。manager の起動後に session-only（そのセッションだけ有効、
   * ファイルには保存しない）としてメインモデルに書き込まれる。明示的な undefined は保存済みの値の消去を意味する。
   */
  launchModelConfig?: ModelConfig;
  /** Reasoning effort specified via --reasoning-effort CLI flag. （--reasoning-effort CLI フラグで指定された推論の強さ） */
  cliReasoningEffort?: string;
  /** Context window specified via --context-window CLI flag. （--context-window CLI フラグで指定されたコンテキストウィンドウ） */
  cliContextWindow?: string;
  acpMode?: boolean;
  /** Allows read-only Bash concurrency; each execution host opts in. （読み取り専用 Bash コマンドの並列実行を許可する。各実行ホストが個別にオプトインする） */
  parallelReadOnlyShell?: boolean;
  /** Emits results as available; otherwise finalizes in submission order. （結果ができ次第順に出力する。false なら投入順に確定させる） */
  parallelToolStreaming?: boolean;
  canConsumeAsyncRewake?: boolean;
  enableExtensionReloading?: boolean;
  /** Pre-loaded plugins (from PluginLoader or built-in plugin system). （事前に読み込まれたプラグイン（PluginLoader または組み込みプラグイン機構から）） */
  plugins?: LoadedPlugin[];
  sessionPlugins?: SessionPluginRuntime;
  allowedMcpServers?: string[];
  blockedMcpServers?: string[];
  allowedEnvironmentVariables?: string[];
  blockedEnvironmentVariables?: string[];
  enableEnvironmentVariableRedaction?: boolean;
  noBrowser?: boolean;
  summarizeToolOutput?: Record<string, SummarizeToolOutputSettings>;
  folderTrust?: boolean;
  loadMemoryFromIncludeDirectories?: boolean;
  importFormat?: 'tree' | 'flat';
  discoveryMaxDirs?: number;
  compressionConfig?: Partial<CompressionConfig>;
  interactive?: boolean;
  trustedFolder?: boolean;
  useBackgroundColor?: boolean;
  useAlternateBuffer?: boolean;
  useTerminalBuffer?: boolean;
  useRenderProcess?: boolean;
  useRipgrep?: boolean;
  shellExecutionConfig?: ShellExecutionConfig;
  extensionManagement?: boolean;
  truncateToolOutputThreshold?: number;
  eventEmitter?: EventEmitter;
  output?: OutputSettings;
  adk?: ADKSettings;
  continueOnFailedApiCall?: boolean;
  retryFetchErrors?: boolean;
  maxAttempts?: number;
  shellToolInactivityTimeout?: number;
  fakeResponses?: string;
  recordResponses?: string;
  rawOutput?: boolean;
  acceptRawOutputRisk?: boolean;
  enableHooks?: boolean;
  enableHooksUI?: boolean;
  contextManagement?: Partial<ContextManagementConfig>;
  hooks?: HookDefinitionsByEvent;
  projectHooks?: HookDefinitionsByEvent;
  localHooks?: HookDefinitionsByEvent;
  userHooks?: HookDefinitionsByEvent;
  flagHooks?: HookDefinitionsByEvent;
  enableAgents?: boolean;
  allowedAgentSources?: AgentSource[];
  settingSources?: string[];
  /** Raw JSON string from --agents CLI flag for inline agent definitions. （--agents CLI フラグで渡された、インラインのエージェント定義の生 JSON 文字列） */
  inlineAgentsJson?: string;
  /** Agent name to use as the main session agent (from --agent or settings). （メインセッションのエージェントとして使うエージェント名（--agent または設定から）） */
  sessionAgent?: string;
  /** Custom system prompt from --system-prompt CLI flag. （--system-prompt CLI フラグによるカスタムシステムプロンプト） */
  customSystemPrompt?: string;
  /** Prompt text appended to the effective system prompt from --append-system-prompt CLI flag. （--append-system-prompt CLI フラグで、有効なシステムプロンプトの末尾に追加するテキスト） */
  appendSystemPrompt?: string;
  /**
   * Pre-resolved output style for embedders that construct Config directly.
   * Takes precedence over outputStyleName and skips startup resolution.
   *
   * 日本語
   * Config を直接構築する組み込み利用者向けの、解決済み出力スタイル。
   * outputStyleName より優先され、起動時の解決処理をスキップする。
   */
  outputStyle?: ResolvedOutputStyle;
  /** Requested output style, resolved after workspace resources initialize. （指定された出力スタイル名。ワークスペースのリソース初期化後に解決される） */
  outputStyleName?: string;
  /** Preferred response language (pre-trimmed). （応答に使う優先言語（前後の空白は除去済み）） */
  language?: string;
  enableEventDrivenScheduler?: boolean;
  skillsSupport?: boolean;
  loadSkillsFromAgentsDirectory?: boolean;
  disabledSkills?: string[];
  adminSkillsEnabled?: boolean;
  /**
   * When true, skip the built-in/bundled skills shipped with the CLI binary
   * (both the `packages/core/src/skills/builtin/*.md` filesystem entries and
   * the programmatic bundled skills registered by `initBundledSkills()`).
   * User, project, and plugin skill discovery is unaffected — use
   * `adminSkillsEnabled: false` to disable everything.
   *
   * 日本語
   * true の場合、CLI バイナリに同梱された組み込み/バンドルスキル（`packages/core/src/skills/builtin/*.md` の
   * ファイル群と、`initBundledSkills()` がプログラム的に登録するバンドルスキルの両方）を読み込まない。
   * ユーザー・プロジェクト・プラグインのスキル検出には影響しない。すべて無効にするには `adminSkillsEnabled: false` を使う。
   */
  disableBuiltinSkills?: boolean;
  /**
   * When provided, load only these built-in/bundled skill names. This explicit
   * allowlist takes precedence over `disableBuiltinSkills`, allowing SDK
   * callers to restore a deterministic subset while retaining their default
   * `--disable-builtin-skills` launch policy.
   *
   * 日本語
   * 指定された場合、ここに列挙した組み込み/バンドルスキル名だけを読み込む。この明示的な許可リストは
   * `disableBuiltinSkills` より優先されるため、SDK 呼び出し側は既定の `--disable-builtin-skills` 起動方針を
   * 維持したまま、決まった一部のスキルだけを復活させられる。
   */
  enableBuiltinSkills?: string[];
  disableSkillShellExecution?: boolean;
  skillVisibilityOverrides?: Record<
    string,
    'on' | 'name-only' | 'user-invocable-only' | 'off'
  >;
  skillListingMaxDescChars?: number;
  skillListingBudgetFraction?: number;
  autoDistillation?: boolean;
  autoMemoryEnabled?: boolean;
  autoMemoryUserScopeEnabled?: boolean;
  dream?: DreamSettings;
  worktree?: WorktreeCreationSettings;
  memoryBoundaryMarkers?: string[];
  agentsMdExcludes?: string[];
  topicUpdateNarration?: boolean;

  disableLLMCorrection?: boolean;
  plan?: boolean;
  planSettings?: PlanSettings;
  worktreeSettings?: WorktreeSettings;
  modelSteering?: boolean;
  onModelChange?: (model: string) => boolean | void;
  mcpEnabled?: boolean;
  /**
   * When true, enable the lazy MCP loading scheme — three meta tools
   * (mcp_list / mcp_get / mcp_call) instead of N individual tool schemas.
   * Engages whenever there's at least one connected MCP server; falls back
   * to eager registration when no MCP servers are active or when this
   * setting is false. Defaults to false (opt-in via settings.mcp.lazyLoad
   * or the MCP lazy-load environment variable set to 1). Enabled CodeMode `only` mode uses deferred
   * registration instead. See packages/core/src/tools/mcp-lazy/.
   *
   * 日本語
   * true の場合、MCP の遅延ロード方式を有効にする。N 個の個別ツールスキーマを登録する代わりに、
   * 3 つのメタツール（mcp_list / mcp_get / mcp_call）だけを公開する。接続済み MCP サーバーが 1 つ以上あれば
   * 有効になり、アクティブな MCP サーバーが無い場合やこの設定が false の場合は通常の一括（eager）登録に戻る。
   * 既定は false（settings.mcp.lazyLoad か、MCP 遅延ロード用の環境変数を 1 にしてオプトイン）。
   * CodeMode の `only` モードが有効なときは、代わりに遅延（deferred）登録を使う。packages/core/src/tools/mcp-lazy/ を参照。
   * 【補足】ツールスキーマが多いとプロンプトのトークンを大量に消費するため、それを抑えるための仕組み。
   */
  mcpLazyLoad?: boolean;
  extensionsEnabled?: boolean;
  agents?: AgentSettings;
  onReload?: () => Promise<{
    disabledSkills?: string[];
    adminSkillsEnabled?: boolean;
    agents?: AgentSettings;
    hooks?: HookDefinitionsByEvent;
    projectHooks?: HookDefinitionsByEvent;
    localHooks?: HookDefinitionsByEvent;
    userHooks?: HookDefinitionsByEvent;
    flagHooks?: HookDefinitionsByEvent;
  }>;
  /** Legacy cache invalidation before explicit hook reloads. （明示的なフック再読込の前に行う、レガシーなキャッシュ無効化） */
  onSettingsCacheInvalidate?: () => void;
  /** Explicit hook reloads re-read this session's persisted Settings scopes. （明示的なフック再読込時に、このセッションの永続化された設定スコープを読み直す） */
  onManualSettingsReload?: () => void;
  /** Called when the settings watcher accepts an external file change. （設定ウォッチャーが外部でのファイル変更を受け入れたときに呼ばれる） */
  onExternalSettingsChange?: () => void | Promise<void>;
  /** Session-owned projection; SettingsService owns file reads and watches. （セッションが所有するビュー。ファイルの読み込みと監視は SettingsService が担う） */
  sessionSettingsManager?: SessionSettingsChangeManager;
  /** Raw local settings.providers value, parsed when this runtime supports local providers. （ローカル settings.providers の生の値。このランタイムがローカルプロバイダーに対応している場合に解析される） */
  customProviderSettings?: unknown;
  /** Runtime shape; any product-specific access rules come from providers. （ランタイムの形態。製品固有のアクセス制御ルールはプロバイダー側から来る） */
  customProviderAccessMode?: CustomProviderAccessMode;
  /** Callback to check if external @import references have been approved. （外部の @import 参照が承認済みかを確認するコールバック） */
  isExternalImportApproved?: () => boolean;
  /**
   * 应用共享的文件资源服务，由 Framework / 嵌入宿主创建和关闭。
   * 独立构造未注入时使用私有实例；Config 的设置、权限和运行状态仍属于会话。
   *
   * 日本語
   * アプリケーションで共有するファイルリソースサービス。Framework / 組み込みホストが生成・クローズする。
   * 単独で構築されて注入されなかった場合はプライベートなインスタンスを使う。Config の設定・権限・実行状態は引き続きセッションに属する。
   */
  resourceService?: ResourceService;
  /** Shared across project replacements; the application owns disposal. （プロジェクトの差し替えをまたいで共有される。破棄はアプリケーション側の責任） */
  settingsService?: SettingsService;
  /** 应用拥有 Registry，Config 只读贡献、订阅变化。 （Registry はアプリケーションが所有し、Config は貢献内容を読み取って変更を購読するだけ） */
  builtinPlugins?: BuiltinPluginContributions;
  builtinPluginsInitialization?: Promise<unknown>;
}

// 【補足】normalizeContextWindow: 正の整数ならそのまま返し、それ以外（文字列・小数・負数など）は undefined にする。設定ファイル由来の不正値を弾くため。
function normalizeContextWindow(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

/** 区分「显式给出 undefined（清除）」与「未给出」。 （「明示的に undefined を渡した（＝値の消去）」と「そもそも指定していない」を区別する。【補足】Object.hasOwn でキーの存在自体を調べる。JS では両者を `=== undefined` では区別できないため） */
function hasOwnField<T extends object>(
  value: T | undefined,
  key: keyof T,
): boolean {
  return value !== undefined && Object.hasOwn(value, key);
}

function isContextWindowConfigEnabled(): boolean {
  return isContextWindowSelectionEnabled();
}

/** 命令行 `--context-window` 已由 CLI 校验过；这里只做防御性解析。 （`--context-window` は CLI 側で検証済みなので、ここでは防御的に解析するだけ） */
function parseCliContextWindow(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw.trim());
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * 旧版输入里的 `plan` 是会话级工作状态请求（由 PlanStateManager 承接），不是
 * 权限模式：权限模式的起点是 default，也不该被当成非法值告警。
 *
 * 日本語
 * 旧形式の入力にある `plan` は、セッション単位の作業状態の要求（PlanStateManager が受け持つ）であって
 * 権限モードではない。そのため権限モードは default から始め、不正値として警告すべきでもない。
 * 【補足】記号を除いて小文字化した結果が 'plan' なら 'default' に置き換える（"Plan"、"plan-mode" ではなく "plan" 系の表記ゆれを吸収）。
 */
function permissionModeWithoutPlanRequest(
  raw: string | undefined,
): string | undefined {
  if (!raw) return raw;
  return raw.toLowerCase().replace(/[^a-z0-9]/g, '') === 'plan'
    ? 'default'
    : raw;
}

// 【補足】SkillResourceProjection: スキル定義の一覧と、読み込み時エラーの一覧を組にしたスナップショット。
type SkillResourceProjection = {
  skills: readonly SkillDefinition[];
  loadErrors: readonly SkillLoadError[];
};

/** A session's merged read surface over process and workspace resources. （プロセス共通リソースとワークスペースリソースを統合した、セッション用の読み取りビュー） */
class SessionResourceViews {
  readonly skills: SkillResourceView;
  readonly agents: AgentResourceView;
  readonly outputStyles: OutputStyleResourceView;
  private readonly skillsReady: Promise<void>;
  private readonly skillsWatcherReady: Promise<void>;
  private readonly observedReadiness = new Set<string>();

  // 【補足】SessionResourceViews はユーザー単位（~/.qwen 配下など、プロセス共通）のリソースと、
  // プロジェクト単位（ワークスペース）のリソースを 1 つのビューにまとめるラッパー。
  // skills / agents / outputStyles それぞれについて「両方を連結した一覧」と「読み込みエラー一覧」を返す。
  // スキルだけは変更通知（onDidChange）も合成し、どちらか一方が変わったら両方を合わせた最新一覧をリスナーに渡す。
  // Config.getOrCreateResourceViews() で生成される。
  constructor(
    readonly user: UserResource,
    readonly project: ResourceHandle,
    loadFromAgentsDirectory: boolean,
    includeUserSkillErrors: boolean,
    private readonly diagnostics: StartupDiagnostics,
  ) {
    const projectSkills = project.project.skills;
    const userSkills = user.getSkills({ loadFromAgentsDirectory });
    this.skillsReady = userSkills.ready;
    this.skillsWatcherReady = userSkills.watcherReady;
    this.skills = {
      getAllDiscoveredSkills: () => [
        ...projectSkills.getAllDiscoveredSkills(),
        ...userSkills.getAllDiscoveredSkills(),
      ],
      getLoadErrors: () => [
        ...projectSkills.getLoadErrors(),
        ...(includeUserSkillErrors ? userSkills.getLoadErrors() : []),
      ],
      onDidChange: (listener) => {
        const stopUser = userSkills.onDidChange((events, snapshot) =>
          listener(events, {
            discoveredSkills: [
              ...projectSkills.getAllDiscoveredSkills(),
              ...snapshot.discoveredSkills,
            ],
            loadErrors: [
              ...projectSkills.getLoadErrors(),
              ...(includeUserSkillErrors ? snapshot.loadErrors : []),
            ],
          }),
        );
        const stopProject = projectSkills.onDidChange((events, snapshot) =>
          listener(events, {
            discoveredSkills: [
              ...snapshot.discoveredSkills,
              ...userSkills.getAllDiscoveredSkills(),
            ],
            loadErrors: [
              ...snapshot.loadErrors,
              ...(includeUserSkillErrors ? userSkills.getLoadErrors() : []),
            ],
          }),
        );
        return () => {
          stopUser();
          stopProject();
        };
      },
    };
    this.agents = {
      getAllDiscoveredAgents: () => [
        ...user.agents.getAllDiscoveredAgents(),
        ...project.project.agents.getAllDiscoveredAgents(),
      ],
      getLoadErrors: () => [
        ...user.agents.getLoadErrors(),
        ...project.project.agents.getLoadErrors(),
      ],
    };
    this.outputStyles = {
      getAllDiscoveredOutputStyles: () => [
        ...user.outputStyles.getAllDiscoveredOutputStyles(),
        ...project.project.outputStyles.getAllDiscoveredOutputStyles(),
      ],
      getLoadErrors: () => [
        ...user.outputStyles.getLoadErrors(),
        ...project.project.outputStyles.getLoadErrors(),
      ],
    };
  }

  isForContext(options: ProjectResourceOptions): boolean {
    return this.project.isForContext(options);
  }

  get ready(): Promise<void> {
    return Promise.all([
      this.observeReady('resources.snapshot.user_wait', this.user.ready),
      this.observeReady(
        'resources.snapshot.user_skills_wait',
        this.skillsReady,
      ),
      this.observeReady('resources.snapshot.project_wait', this.project.ready),
    ]).then(() => undefined);
  }

  get watcherReady(): Promise<void> {
    return this.ready.then(() =>
      Promise.all([
        this.observeReady(
          'resources.background.user_watcher_wait',
          this.user.watcherReady,
        ),
        this.observeReady(
          'resources.background.skills_watcher_wait',
          this.skillsWatcherReady,
        ),
        this.observeReady(
          'resources.background.project_watcher_wait',
          this.project.watcherReady,
        ),
      ]).then(() => undefined),
    );
  }

  private observeReady(name: string, promise: Promise<void>): Promise<void> {
    // Observe the existing dependency only once; never start a load or turn a
    // background watcher into a snapshot readiness gate.
    // 既存の依存（Promise）の観測は 1 回だけにする。ここで読み込みを開始したり、
    // バックグラウンドのウォッチャー準備をスナップショットの準備完了条件（readiness gate）にしたりしてはならない。
    // 【補足】diagnostics.phase() は Promise の完了時間を計測して記録するだけ。同じ名前で何度も計測しないよう Set で重複を防ぐ。
    if (!this.observedReadiness.has(name)) {
      this.observedReadiness.add(name);
      this.diagnostics.phase(name, () => promise);
    }
    return promise;
  }

  release(): Promise<void> {
    return this.project.release();
  }
}

// 【補足】Config クラス本体。AgentLoopContext（エージェントループが必要とする情報の取得インターフェース）を実装する。
// 1 つの Config インスタンスが 1 つの会話セッションに対応し、daemon などでは 1 プロセス内に複数存在しうる。
// そのため「モジュールレベル（static 相当）の変数に状態を置かず、インスタンスに持たせる」という方針が随所のコメントに出てくる。
// 以下の builtinPlugins* は組み込みプラグイン（製品が同梱するツール・フック等の追加）の有効化状態を管理するフィールド。
export class Config implements AgentLoopContext {
  private builtinPluginsEnabled = false;
  private builtinPluginsDisposed = false;
  private readonly builtinPlugins?: BuiltinPluginContributions;
  private readonly builtinPluginsInitialization?: Promise<unknown>;
  private unsubscribeBuiltinPlugins?: () => void;
  private builtinRefreshPending = false;
  private builtinRefresh: Promise<void> = Promise.resolve();
  private readonly builtinToolNames = new Set<string>();

  enableBuiltinPluginsForTui(): void {
    this.enableBuiltinPlugins();
  }

  // 【補足】enableBuiltinPlugins: 組み込みプラグインを有効化する。initialize() より前に呼ばないと例外になる
  // （初期化中にツールやフックの登録が終わってしまうため）。フックシステムが未生成ならここで同期的に生成する。
  private enableBuiltinPlugins(): void {
    if (this.initialized || this.initPromise || this.interactiveInitPromise) {
      throw new Error(
        'Builtin plugins must be enabled before Config initialization',
      );
    }
    this.builtinPluginsEnabled = true;
    if (!this.hookSystem) {
      this.initializeHookSystemSync();
    }
  }

  /** Explicit CLI opt-in for SDK, ACP and other non-interactive configurations. （SDK・ACP などの非対話構成向けに、CLI が明示的にオプトインするための入口） */
  enableBuiltinPluginsForHeadless(): void {
    this.enableBuiltinPlugins();
  }

  readonly fileReadState = createToolFileStateCache();
  private _toolRegistry!: ToolRegistry;
  // Keep rollout stable for this session's registered tools and MCP exposure. （このセッションで登録済みのツールと MCP の公開方法について、段階的展開（rollout）の判定結果を安定させるために保持する）
  private codeModeFeatureConfig?: CodeModeFeatureConfig;
  private mcpClientManager?: SessionMcpManager;
  private registeredMcpTools = new Map<string, Set<string>>();
  private readonly mcpManager?: McpManager;
  private resolvedMcpManager?: McpManager;
  private proxyRequestIgnored = false;
  private elicitationHost?: McpElicitationHost;
  private allowedMcpServers: string[];
  private blockedMcpServers: string[];
  private allowedEnvironmentVariables: string[];
  private blockedEnvironmentVariables: string[];
  private readonly enableEnvironmentVariableRedaction: boolean;
  private agentRegistry!: AgentRegistry;
  private skillManager!: SkillManager;
  private goalManager?: GoalManager;
  private outputStyleResourceInitialization: Promise<void> | undefined;
  private outputStyleResourceWorkingDir: string | undefined;
  private sessionOutputStyles: OutputStyleConfig[] | undefined;
  private get resourceProject(): ProjectResource | null {
    return this.resourceViews?.project.project ?? null;
  }
  // The last resource snapshot accepted by this session's ConfigChange hook. （このセッションの ConfigChange フックが最後に受け入れたリソースのスナップショット）
  private skillResourceSnapshot: SkillResourceProjection | undefined;
  private skillResourceChangeId = 0;
  private appliedSkillResourceChangeId = 0;
  private resourceViews: SessionResourceViews | undefined;
  private skillResourceUnsubscribes: Array<() => void> = [];
  private initialSkillsInitializationPromise?: Promise<void>;
  private reloadHooksInFlight: Promise<void> | null = null;
  private reloadHooksPendingAfter = false;
  private reloadSkillsInFlight: Promise<void> | null = null;
  private reloadSkillsPendingAfter = false;
  private reloadAgentsInFlight: Promise<void> | null = null;
  private reloadAgentsPendingAfter = false;
  private _sessionId: string;
  private readonly sessionPersistence: boolean;
  private readonly clientName: string | undefined;
  private clientVersion: string;
  private fileSystemService: FileSystemService;
  private taskStore?: TaskStore;
  readonly topicState = new TopicState(() => this.getSessionId());
  private contentGeneratorConfig!: ContentGeneratorConfig;
  private readonly embeddingModel: string;
  private targetDir: string;
  private workspaceContext: WorkspaceContext;
  private readonly debugMode: boolean;
  private readonly question: string | undefined;
  private worktreeSettings: WorktreeSettings | undefined;

  private readonly coreTools: string[] | undefined;
  private readonly mainAgentTools: string[] | undefined;
  private readonly excludeTools: string[] | undefined;
  private readonly mcpServerCommand: string | undefined;
  private readonly mcpEnabled: boolean;
  private readonly mcpSettingsSourcesEnabled: boolean;
  private readonly pluginMcpServersEnabled: boolean;
  private mcpLazyLoad: boolean;
  private readonly managedResourcesProvider?: ManagedResourcesProvider;
  private managedSkills: readonly ManagedSkillResource[] = [];
  private managedMcpServers: readonly ManagedMcpResource[] = [];
  private managedMcpIdentityGeneration: string | undefined;
  private diskMcpServers: Record<string, MCPServerConfig> | undefined;
  private dynamicMcpServers: Record<string, MCPServerConfig> = {};
  private readonly mcpEnablementCallbacks?: McpEnablementCallbacks;
  private userMemory: string | HierarchicalMemory;
  private memoryMdFileCount: number;
  private memoryMdFilePaths: string[];
  /**
   * The context filenames this session reads memory from, normalized once at
   * construction and never mutated afterwards.
   *
   * Per-Config rather than module-level: which file counts as the project's
   * context file is a property of a session's settings, not of the process. Two
   * sessions in one process may legitimately disagree — one project configures
   * `CUSTOM.md`, another keeps the default — and a shared variable forces the
   * second construction to silently rewrite the first session's memory layout.
   *
   * 日本語
   * このセッションがメモリ（コンテキストファイル）を読み込むファイル名の一覧。構築時に 1 回だけ正規化し、以後は変更しない。
   *
   * モジュールレベルではなく Config ごとに持つ理由: どのファイルをプロジェクトのコンテキストファイルとみなすかは、
   * プロセスではなくセッションの設定に属する性質だから。1 プロセス内の 2 つのセッションで意見が分かれるのは
   * 正当なこと（片方のプロジェクトは `CUSTOM.md` を設定し、もう片方は既定のまま、など）で、共有変数にすると
   * 2 つ目の構築が 1 つ目のセッションのメモリ構成を黙って書き換えてしまう。
   */
  private readonly contextFilenames: string[];
  private readonly accessibility: AccessibilitySettings;
  private readonly usageStatisticsEnabled: boolean;
  private readonly loadedSettings: LoadedSettings;
  private readonly settingsReader: (section: string) => unknown;
  private readonly allSettingsReader: () => unknown;
  private readonly launchSettingsReader: (section: string) => unknown;
  private sessionRuntimeBinding?: SessionRuntimeBinding;
  private readonly modelAvailabilityService: ModelAvailabilityService;
  private readonly fileFiltering: {
    respectGitIgnore: boolean;
    respectBrandIgnore: boolean;
    enableRecursiveFileSearch: boolean;
    enableFuzzySearch: boolean;
    maxFileCount: number;
    searchTimeout: number;
    customIgnoreFilePaths: string[];
  };
  private fileDiscoveryService: FileDiscoveryService | null = null;
  private readonly fileCheckpointing: boolean;
  private fileHistoryManager?: FileHistoryManager;
  private readonly transcriptStore: TranscriptStore;
  private proxy: string | undefined;
  private readonly allowedHttpHookUrls: string[] | undefined;
  private cwd: string;
  private customProviderSettings: unknown;
  private readonly customProviderAccessMode: CustomProviderAccessMode;
  private readonly customProviderAccess: CustomProviderAccess;
  /**
   * `AgentsRefreshed` 的退订句柄。它是会话级事件（payload 带 sessionId，发射侧
   * agentRegistry 打的是自己 Config 的 sessionId），因此订阅必须走 onSessionEvent，
   * 由它返回退订函数，而不是自己配 on/off 对（见 events.ts 的 onSessionEvent 文档：
   * 手写 payload.sessionId 比对会漏、会写错，且无法被门禁检查）。
   *
   * 日本語
   * `AgentsRefreshed` イベントの購読解除ハンドル。これはセッション単位のイベント（payload に sessionId を含み、
   * 発行側の agentRegistry は自分の Config の sessionId を付ける）なので、購読は onSessionEvent 経由で行い、
   * その戻り値の解除関数を使う必要がある。自前で on/off を組にしてはいけない（events.ts の onSessionEvent の
   * ドキュメント参照: payload.sessionId の比較を手書きすると漏れや書き間違いが起き、ゲートでの検査もできない）。
   */
  private agentsRefreshedUnsubscribe: (() => void) | undefined;
  private customProvidersInitialized = false;
  private customProvidersDisposed = false;
  private readonly customProviderRegistry = new CustomProviderRegistry();
  private customProvidersState: CustomProvidersState = {
    status: 'not_configured',
  };
  /** 启动期 UltraCode；主模型已存显式 effort 时在启动参数落地阶段关闭。 （起動時の UltraCode 設定。メインモデルに明示的な effort（推論の強さ）が保存済みなら、起動引数の反映段階でオフにする） */
  private baseUltracode: boolean;
  private ultracodeOverride: boolean | undefined;
  private readonly workflowKeywordTriggerEnabled: boolean;
  /** 启动参数归一的主模型偏好，manager 启动后写入一次。 （起動引数を正規化したメインモデル設定。manager 起動後に 1 回だけ書き込む） */
  private readonly launchModelConfig: ModelConfig | undefined;
  private launchModelConfigApplied = false;
  /** 本会话用户/宿主显式设置过窗口；置位后命令行窗口不再回填。 （このセッション中にユーザー/ホストが明示的にウィンドウサイズを設定したか。true になったらコマンドライン指定のウィンドウで上書きし直さない） */
  private contextWindowChosenInSession = false;
  /** Last disk values applied to this runtime, independent of settings watchers. （このランタイムに最後に適用したディスク上の値。設定ウォッチャーとは独立して管理する） */
  private lastAppliedSavedModel: string | undefined;
  /** 模型输入只存一份，是否已应用由 modelSelectionRevision 判断。 （モデル入力は 1 つだけ保持し、適用済みかどうかは modelSelectionRevision で判定する） */
  private readonly modelInput: Readonly<{
    value: string;
    source: 'cli' | 'config';
  }>;
  private readonly cliReasoningEffort: string | undefined;
  private readonly cliContextWindow: string | undefined;

  /** Unified task registry for tracking background shell + agent tasks. Set by CLI layer. （バックグラウンドのシェルタスクとエージェントタスクを追跡する統合タスクレジストリ。CLI 層が設定する） */
  taskRegistry?: TaskRegistry;
  // null = unknown (quota not fetched); true = has access; false = definitively no access （null = 不明（クォータ未取得）、true = アクセス権あり、false = アクセス権が無いと確定）
  private hasAccessToPreviewModel: boolean | null = null;
  private readonly noBrowser: boolean;
  private readonly folderTrust: boolean;

  private _activeModel: string;
  private readonly enableExtensionReloading: boolean;
  /** Loaded plugins from the plugin system (replacing extensions). （プラグインシステムから読み込んだプラグイン（旧 extensions の置き換え）） */
  private _plugins: LoadedPlugin[];
  /** Errors from the local disk/plugin loading pass. （ローカルディスク/プラグイン読み込み処理で発生したエラー） */
  private _pluginErrors: PluginError[] = [];
  /** Late errors from the managed plugin download/update sync. （管理対象プラグインのダウンロード/更新の同期で後から発生したエラー） */
  private _pluginSyncErrors: PluginError[] = [];
  fallbackModelHandler?: FallbackModelHandler;
  /** Reload plugins from disk for this session.
   *
   * Returns the freshly-loaded enabled plugins plus any errors encountered
   * (broken manifests, missing manifest-declared paths, etc.). The CLI layer
   * surfaces `errors.length` as `error_count` in the `reload_plugins`
   * control response so SDK hosts can detect a partial reload.
   *
   * 日本語
   * このセッション用にプラグインをディスクから再読込する。
   * 新たに読み込んだ有効なプラグインと、発生したエラー（壊れたマニフェスト、マニフェストで宣言されたパスが
   * 存在しない等）を返す。CLI 層は `errors.length` を `reload_plugins` 制御レスポンスの `error_count` として
   * 返すので、SDK ホストは部分的な再読込を検出できる。
   */
  reloadPlugins?: () => Promise<{
    enabled: LoadedPlugin[];
    errors: PluginError[];
  }>;
  /** Injected by CLI layer to validate settings file content before write/edit. （設定ファイルの書き込み/編集前に内容を検証する関数。CLI 層から注入される） */
  private settingsContentValidator?: (
    filePath: string,
    content: string,
  ) => string | null;
  private quotaErrorOccurred: boolean = false;
  private _promptAssembler?: SystemPromptAssembler;
  private modelQuotas: Map<
    string,
    { remaining: number; limit: number; resetTime?: string }
  > = new Map();
  private readonly summarizeToolOutput:
    | Record<string, SummarizeToolOutputSettings>
    | undefined;
  private readonly acpMode: boolean = false;
  private shellCapabilities?: Promise<ShellCapabilitySnapshot>;
  private shellCapabilitySnapshot?: ShellCapabilitySnapshot;
  private powerShellRuntime: Awaited<ReturnType<typeof getPowerShellRuntime>> =
    null;
  private readonly parallelReadOnlyShell: boolean;
  private readonly parallelToolStreaming: boolean;
  private readonly canConsumeAsyncRewake: boolean = false;
  private readonly loadMemoryFromIncludeDirectories: boolean = false;
  private readonly importFormat: 'tree' | 'flat';
  private readonly discoveryMaxDirs: number;
  private readonly compressionConfig: CompressionConfig;
  /** Public for testing only （テストのためだけに public にしている） */
  readonly interactive: boolean;
  private hideInteractiveTools = false;
  private trustedFolder: boolean | undefined;
  private readonly useRipgrep: boolean;
  private readonly useBackgroundColor: boolean;
  private readonly useAlternateBuffer: boolean;
  private readonly useTerminalBuffer: boolean;
  private readonly useRenderProcess: boolean;
  private shellExecutionConfig: ShellExecutionConfig;
  private readonly truncateToolOutputThreshold: number;
  private compressionTruncationCounter = 0;
  private initialized = false;
  private initPromise: Promise<void> | undefined;
  private interactiveInitPromise: Promise<void> | undefined;
  private hydrationPromise: Promise<void> | undefined;
  private readonly agentTeamSessionInitializations = new Map<
    string,
    Promise<string>
  >();
  private readonly ownedAgentTeamNames = new Set<string>();
  private agentTeamSessionsDisposed = false;
  private mcpInitializationPromise: Promise<StartupDegradation[]> | null = null;
  private mcpInitializationStartedAt: number | undefined;
  private readonly mcpInitializationWaitStrategy: McpInitializationWaitStrategy;
  private fakeResponseStorePromise: Promise<FakeResponseStore> | undefined;
  readonly storage: Storage;
  private readonly fileExclusions: FileExclusions;
  private readonly eventEmitter?: EventEmitter;
  private readonly _toolCallSnapshots: ToolCallSnapshotStore;
  private _toolExecutor: ToolExecutor | undefined;
  private readonly outputSettings: OutputSettings;

  private readonly agentSessionNoninteractiveEnabled: boolean;

  private readonly continueOnFailedApiCall: boolean;
  private readonly retryFetchErrors: boolean;
  private readonly maxAttempts: number;
  private readonly shellToolInactivityTimeout: number;
  readonly fakeResponses?: string;
  readonly recordResponses?: string;
  private readonly disableYoloMode: boolean;
  private autoModeWorkspaceWarningIssued = false;
  private permissionAskHandler?: Parameters<
    SessionPermissionAPI['setAskHandler']
  >[0];
  private readonly rawOutput: boolean;
  private readonly acceptRawOutputRisk: boolean;
  private pendingIncludeDirectories: string[];
  private readonly enableHooks: boolean;

  private hooks: HookDefinitionsByEvent | undefined;
  private projectHooks:
    | (HookDefinitionsByEvent & { disabled?: string[] })
    | undefined;
  private localHooks: HookDefinitionsByEvent | undefined;
  private userHooks: HookDefinitionsByEvent | undefined;
  private flagHooks: HookDefinitionsByEvent | undefined;
  private _allHooksDisabled: boolean;
  private releaseCwdChangedCallback?: () => void;
  private hookSystem?: HookSystem;
  private readonly onModelChange:
    | ((model: string) => boolean | void)
    | undefined;
  private readonly onReload:
    | (() => Promise<{
        disabledSkills?: string[];
        adminSkillsEnabled?: boolean;
        agents?: AgentSettings;
        hooks?: HookDefinitionsByEvent;
        projectHooks?: HookDefinitionsByEvent;
        localHooks?: HookDefinitionsByEvent;
        userHooks?: HookDefinitionsByEvent;
        flagHooks?: HookDefinitionsByEvent;
      }>)
    | undefined;

  private readonly onSettingsCacheInvalidate: (() => void) | undefined;
  private readonly onManualSettingsReload: (() => void) | undefined;
  private readonly onExternalSettingsChange:
    | (() => void | Promise<void>)
    | undefined;

  private readonly enableAgents: boolean;
  private readonly allowedAgentSources: AgentSource[] | undefined;
  private readonly settingSources: string[] | undefined;
  private readonly inlineAgentsJson: string | undefined;
  private readonly sessionAgent: string | undefined;
  private readonly customSystemPrompt: string | undefined;
  private readonly appendSystemPrompt: string | undefined;
  private outputStyleManager!: OutputStyleManager;
  private initialResourceProjectConfigDir: string | undefined;
  private readonly language: string | undefined;
  /**
   * When `--agent <name>` or settings.agent is set, this holds the resolved
   * definition so that the system prompt, model, and tool configuration can
   * be applied to the main session.
   *
   * 日本語
   * `--agent <name>` または settings.agent が設定されている場合、解決済みのエージェント定義をここに保持する。
   * システムプロンプト・モデル・ツール構成をメインセッションへ適用するため。
   */
  private sessionAgentDefinition: AgentDefinition | undefined;
  private sessionAgentApplication: Promise<void> | undefined;
  private agents: AgentSettings;
  private readonly enableEventDrivenScheduler: boolean;
  private readonly skillsSupport: boolean;
  /** The current workspace's effective setting for both compatibility sources. （現在のワークスペースにおける、2 つの互換ソース（.agents ディレクトリ系）共通の有効設定） */
  private readonly loadSkillsFromAgentsDirectory: boolean;
  private disabledSkills: string[];
  private readonly adminSkillsEnabled: boolean;
  private readonly disableBuiltinSkills: boolean;
  private readonly enableBuiltinSkills: string[] | undefined;
  private readonly disableSkillShellExecution: boolean;
  private skillVisibilityOverrides: Record<
    string,
    'on' | 'name-only' | 'user-invocable-only' | 'off'
  >;
  private readonly skillListingMaxDescChars?: number;
  private readonly skillListingBudgetFraction?: number;
  private readonly startupRuntime = createConfigStartupRuntime();
  private readonly startupPhaseObserver?: StartupPhaseObserver;
  private readonly skillChangeListeners = new Set<() => void>();
  private readonly deliveredSkillChangeVersions = new Map<() => void, number>();
  private skillChangeVersion = 0;
  private skillChangeDispatchQueued = false;
  private readonly sessionSettingsManager?: SessionSettingsChangeManager;
  private settingsUnwatch?: () => void;
  private settingsWatchStarted = false;
  private settingsWatchDisposed = false;
  private settingsWatchRetryTimer?: ReturnType<typeof setTimeout>;
  private settingsWatchRetryAttempt = 0;
  private reloadHooksNeedsManualSettingsRefresh = false;
  private readonly autoMemoryEnabled: boolean | undefined;
  private readonly autoMemoryUserScopeEnabled: boolean | undefined;
  private readonly dreamSettings: DreamSettings;
  private readonly worktreeCreationSettings: WorktreeCreationSettings;
  private readonly memoryBoundaryMarkers: readonly string[];
  private readonly agentsMdExcludes: readonly string[];
  private readonly topicUpdateNarration: boolean;
  private asyncUserInteractionEnabled = false;
  private readonly planEnabled: boolean;
  private readonly tasksEnabled: boolean;
  private readonly modelSteering: boolean;
  private memoryContextManager?: MemoryContextManager;
  private sdkMemoryRequestActive = false;
  private sdkMemoryGenerationEnabled = false;
  private sdkMemoryConsumptionEnabled = false;
  private sdkMemoryProjectScopeEnabled: boolean | undefined;
  private sdkMemoryUserScopeEnabled: boolean | undefined;
  private sdkMemorySuppressNativeAutoMemory = false;
  private sdkSkillEvolutionRequestActive = false;
  private sdkMemoryContext?: Record<string, string>;
  private sdkMemoryFileStates: ReadonlyArray<{
    filePath: string;
    content: string;
    timestamp: number;
    isPartialView?: boolean;
    retainIfMissing?: boolean;
  }> = [];
  private readonly isExternalImportApproved?: () => boolean;
  private readonly contextManagement: ContextManagementConfig;
  private terminalBackground: string | undefined = undefined;
  private permissionMode: PermissionMode;
  /** 信任降级前用户请求的模式；目录受信任后恢复。 （フォルダ信頼の降格前にユーザーが要求していたモード。ディレクトリが信頼されたら元に戻す） */
  private readonly requestedPermissionMode: PermissionMode;
  private readonly permissionManager?: PermissionManager;
  private readonly allowedTools: string[] | undefined;
  private readonly disallowedTools: string[] | undefined;
  private sessionPermissionManager?: import('../permissions/manager/session-permission-manager.js').SessionPermissionManager;
  /** Debounce timer for heavy side-effects after mode switch. （モード切替後の重い副作用をまとめて実行するためのデバウンス（debounce）タイマー） */
  private _modeSwitchSideEffectTimer: ReturnType<typeof setTimeout> | null =
    null;
  readonly injectionService: InjectionService;
  private approvedPlanPath: string | undefined;
  /** Pre-approved Bash prompt categories from exit_plan_mode.allowedPrompts. （exit_plan_mode の allowedPrompts で事前承認された Bash プロンプトのカテゴリ） */
  private _preApprovedPrompts: Array<{ tool: 'Bash'; prompt: string }> = [];
  /** Session-scoped plan mode lifecycle state manager. （セッション単位のプランモードのライフサイクル状態を管理するオブジェクト） */
  readonly planStateManager: PlanStateManager;
  /**
   * 本会话的 cron 调度器、一次性唤醒定时器与非持久任务存储。
   *
   * 挂在 Config 上而不是模块级：一个进程可以并发跑多个会话，模块级的
   * `scheduler` / `wakeup*` / `sessionTasks` 会让第二个会话复用第一个会话的
   * 调度器、覆盖它的定时器、看到并删掉它的会话级任务。详见
   * `cron/cronManager.ts` 的文件头。
   *
   * 日本語
   * このセッションの cron スケジューラ、1 回限りの起床タイマー、非永続タスクの保存先。
   *
   * モジュールレベルではなく Config に持たせる理由: 1 プロセスで複数セッションを並行実行できるため、
   * モジュールレベルの `scheduler` / `wakeup*` / `sessionTasks` だと 2 つ目のセッションが 1 つ目のスケジューラを
   * 再利用し、タイマーを上書きし、セッション単位のタスクを見えてしまったり削除したりする。
   * 詳しくは `cron/cronManager.ts` のファイル冒頭コメントを参照。
   */
  private readonly cronManager: CronManager;
  /** 会话装配的执行扩展；工厂延迟取得管理器，每轮单独保存领取记录。 （セッションに組み込まれる実行拡張（ターン単位のフック）。ファクトリは manager を遅延取得し、ターンごとに受け取り記録を別々に保存する） */
  readonly turnHookFactories: readonly TurnHookModuleFactory[] = Object.freeze([
    () => new CronTurn(() => this.getCronManager()).turnHookModule,
  ]);
  /**
   * Per-session permission bookkeeping: the check sequence that tells a recheck
   * from the original check, and the ask-settlement facts the presenter records
   * and the gate consumes.
   *
   * One per session, like the permission-owned AutoClassifier. These used to be
   * module-level maps keyed by `sessionId\u241f toolCallId`; a process serving
   * several sessions then shared one eviction cap, so a busy session could drop
   * another's entry, and a tool call id collision across sessions would let one
   * read or consume the other's recorded answer.
   *
   * 日本語
   * セッション単位の権限処理の記録: 再チェックと元のチェックを見分けるためのチェック連番と、
   * 「確認（ask）」の決着結果（presenter が記録し、gate が消費する）を保持する。
   *
   * 権限側が所有する AutoClassifier と同じく、セッションごとに 1 つ。以前は `sessionId␟ toolCallId` を
   * キーにしたモジュールレベルの Map だったが、複数セッションを処理するプロセスでは 1 つの追い出し上限を共有するため、
   * 忙しいセッションが他のセッションのエントリを追い出したり、セッション間で tool call id が衝突すると
   * 一方が他方の記録済み回答を読んだり消費したりできてしまったりした。
   */
  readonly permissionAskChannel: PermissionAskChannel;

  /** 借用应用的文件资源，不接管其生命周期。 （アプリケーションのファイルリソースを借用する。そのライフサイクルは引き受けない） */
  readonly resourceService: ResourceService;
  private readonly settingsService: SettingsService;
  /**
   * 会话级 provider 组合面；构造期建立，本会话内不变，随 Config 释放时停掉。
   *
   * 日本語
   * セッション単位のプロバイダー合成の窓口。構築時に作られ、このセッション内では変わらず、Config の解放時に停止される。
   */
  private readonly modelProviderManager: ModelProviderManager;
  /** 会话级 provider 工厂（入参原样持有）：供重建链为新会话再建一组实例。 （セッション単位のプロバイダーファクトリ（引数をそのまま保持）。再構築チェーンが新しいセッション用のインスタンス一式を作り直すのに使う） */
  private readonly modelProviderFactory?: ConfigParameters['modelProviderFactory'];
  /** 借用 framework 的 provider；项目级 provider 只进 manager，不在此列。 （framework のプロバイダーを借用する。プロジェクト単位のプロバイダーは manager にだけ入り、この一覧には含まれない） */
  private readonly modelProviders: readonly ModelProvider[];
  private readonly pluginManagerFactory?: PluginManagerFactory;
  private readonly modelTransportManager: ModelTransportManager;
  private readonly customProviderManager?: CustomProviderManager;
  /**
   * 会话级状态；Config 平替的「会话」一半。在 Config 构造过程中创建，随会话释放。
   * 会话级对象逐步从 Config 迁移到此。
   *
   * 日本語
   * セッション単位の状態。Config を置き換えていく際の「セッション」側の半分。Config の構築中に生成され、セッションとともに解放される。
   * セッション単位のオブジェクトは段階的に Config からここへ移行していく。
   */
  readonly sessionState: SessionState;

  // 【補足】コンストラクタ: ConfigParameters を各フィールドへ展開し、同期的に作れる部品（権限状態・cron・
  // プランモード管理・フックシステム等）を生成する。非同期 I/O が必要な初期化（MCP 接続・スキル探索・
  // メモリ読込・モデル一覧取得など）は initialize() 側で行う。Java の「コンストラクタは軽く、@PostConstruct で重い処理」に近い分担。
  constructor(params: ConfigParameters) {
    this._sessionId = params.sessionId;
    // 会话共享文件来源，但有效设置和运行状态保持独立。 （セッション間でファイルのソースは共有するが、有効な設定と実行状態はそれぞれ独立させる）
    this.resourceService = params.resourceService ?? new ResourceService();
    this.settingsService = params.settingsService ?? new SettingsService();
    this.modelTransportManager =
      params.modelTransportManager ??
      new ModelTransportManager([
        new ChatCompletionsTransport(),
        new MessagesTransport(),
        new ResponsesTransport(),
        new GeminiTransport(),
      ]);
    this.modelProviderFactory = params.modelProviderFactory;
    let selectionPreparation: PrepareModelSelection | undefined;
    let modelAccessCheck: Parameters<
      ModelProviderManager['setModelAccessCheck']
    >[0];
    this.modelProviders = withModelRequestRetryConfig(
      this,
      () =>
        params.modelProviderFactory?.(
          {
            listModels: (options) =>
              this.modelProviderManager.listModels(options),
            setSelectionPreparation: (prepare) => {
              selectionPreparation = prepare;
            },
            setModelAccessCheck: (check) => {
              modelAccessCheck = check;
            },
          },
          params.customProviderAccessMode ?? 'local',
        ) ?? [],
    );
    this.pluginManagerFactory = params.pluginManagerFactory;
    this.modelProviderManager = new ModelProviderManager({
      readAgentSelectionDefaults: (request, purpose) =>
        readAgentSelectionDefaults(this, request, purpose),
      createSelectionRequestGuard: (signal) =>
        createModelRequestGuard(this, signal),
      userProviders: this.modelProviders,
      modelTransportManager: this.modelTransportManager,
      projectPath: params.cwd,
      settingsService: this.settingsService,
      onModelConfigChange: (model, next, previous) =>
        this.emitModelConfigChanges(model.key, next, previous),
    });
    this.modelProviderManager.setSelectionPreparation(selectionPreparation);
    this.modelProviderManager.setModelAccessCheck(modelAccessCheck);
    this.customProviderManager = params.customProviderManager;
    this.builtinPlugins = params.builtinPlugins;
    this.builtinPluginsInitialization = params.builtinPluginsInitialization;
    this.builtinPluginsEnabled = params.builtinPlugins !== undefined;
    // 会话级状态在 Config 构造过程中创建：一个 Config 对应一个 SessionState。 （セッション単位の状態は Config の構築中に生成する。1 つの Config に 1 つの SessionState が対応する）
    this.sessionState = createSessionState({ sessionId: this._sessionId });
    this.sessionPersistence = params.sessionPersistence ?? true;
    this.transcriptStore = params.transcriptStore ?? new TranscriptStore();
    this.clientName = params.clientName;
    this.clientVersion = params.clientVersion ?? 'unknown';
    this.approvedPlanPath = undefined;
    this.planStateManager = new PlanStateManager();
    this.cronManager = new CronManager({
      // 每次读都走 getSessionId()，/resume、/clear、fork 之后归属门禁自动跟着换，
      // 不需要重启调度器，也不需要外部再注册一个 sessionId provider。
      // 毎回 getSessionId() を通して読むので、/resume・/clear・fork の後も所有者判定（ゲート）が自動的に追従する。
      // スケジューラを再起動する必要も、外部で sessionId プロバイダーを別途登録する必要もない。
      // 【補足】値ではなく関数（アロー関数）を渡すことで「常に最新の値」を参照させるテクニック。
      getSessionId: () => this.getSessionId(),
    });
    this.permissionAskChannel = new PermissionAskChannel();
    this.embeddingModel = params.embeddingModel ?? DEFAULT_EMBEDDING_MODEL;

    this.targetDir = path.resolve(params.targetDir);
    this.folderTrust = params.folderTrust ?? false;
    this.workspaceContext = new WorkspaceContext(this.targetDir, []);
    this.pendingIncludeDirectories = params.includeDirectories ?? [];
    this.debugMode = params.debugMode;
    this.question = params.question;
    this.worktreeSettings = params.worktreeSettings;

    // Assigned before anything that can read it: FileExclusions and the memory
    // context manager both reach these names through `this`.
    // これを読む可能性のあるものより先に代入しておく。FileExclusions とメモリコンテキストマネージャーは
    // どちらも `this` 経由でこれらのファイル名にアクセスするため。
    this.contextFilenames = normalizeContextFilenames(params.contextFileName);

    this.disableYoloMode =
      params.loadedSettings.merged.security?.disableYoloMode === true;
    const startupMode = resolveStartupPermissionMode({
      // plan 不是权限模式：旧版的 plan 请求由会话侧路由到 PlanStateManager，
      // 权限模式的起点是 default，也不该被当成非法值告警。
      // plan は権限モードではない。旧形式の plan 要求はセッション側で PlanStateManager に回され、
      // 権限モードは default から始まる。不正値として警告すべきものでもない。
      flagMode: permissionModeWithoutPlanRequest(params.permissionModeFlag),
      settingsMode: permissionModeWithoutPlanRequest(
        String(
          params.loadedSettings.merged.general?.defaultPermissionMode ?? '',
        ) || undefined,
      ),
      explicitMode: params.permissionMode,
      trustedFolder: params.folderTrust
        ? (params.trustedFolder ?? false)
        : true,
      disableYoloMode: this.disableYoloMode,
    });
    this.permissionMode = startupMode.mode;
    this.requestedPermissionMode = startupMode.requestedMode;
    this.permissionManager = params.permissionManager;
    this.allowedTools = params.allowedTools;
    this.disallowedTools = params.disallowedTools;

    this.fileSystemService = new StandardFileSystemService();

    this.coreTools = params.coreTools;
    this.mainAgentTools = params.mainAgentTools;
    this.excludeTools = params.excludeTools;
    this.mcpServerCommand = params.mcpServerCommand;
    this.diskMcpServers = params.mcpServers;
    this.managedResourcesProvider = params.managedResourcesProvider;
    this.mcpEnablementCallbacks = params.mcpEnablementCallbacks;
    this.mcpManager = params.mcpManager;
    this.mcpEnabled = params.mcpEnabled ?? true;
    this.mcpSettingsSourcesEnabled = params.mcpSettingsSourcesEnabled ?? true;
    this.pluginMcpServersEnabled = params.pluginMcpServersEnabled ?? true;
    this.mcpLazyLoad = params.mcpLazyLoad ?? true;
    this.allowedMcpServers = params.allowedMcpServers ?? [];
    this.blockedMcpServers = params.blockedMcpServers ?? [];
    this.allowedEnvironmentVariables = params.allowedEnvironmentVariables ?? [];
    this.blockedEnvironmentVariables = params.blockedEnvironmentVariables ?? [];
    this.enableEnvironmentVariableRedaction =
      params.enableEnvironmentVariableRedaction ?? false;
    this.userMemory = params.userMemory ?? '';
    this.memoryMdFileCount = params.memoryMdFileCount ?? 0;
    this.memoryMdFilePaths = params.memoryMdFilePaths ?? [];
    this.accessibility = params.accessibility ?? {};
    this.loadedSettings = params.loadedSettings;
    this.lastAppliedSavedModel = this.loadedSettings.merged.model?.name;
    this.settingsReader = params.getSetting ?? (() => undefined);
    this.allSettingsReader = params.getSettings ?? (() => undefined);
    this.launchSettingsReader = params.getLaunchSetting ?? (() => undefined);
    this.usageStatisticsEnabled = params.usageStatisticsEnabled ?? true;

    this.fileFiltering = {
      respectGitIgnore:
        params.fileFiltering?.respectGitIgnore ??
        DEFAULT_FILE_FILTERING_OPTIONS.respectGitIgnore,
      respectBrandIgnore:
        params.fileFiltering?.respectBrandIgnore ??
        DEFAULT_FILE_FILTERING_OPTIONS.respectBrandIgnore,
      enableRecursiveFileSearch:
        params.fileFiltering?.enableRecursiveFileSearch ?? true,
      enableFuzzySearch: params.fileFiltering?.enableFuzzySearch ?? true,
      maxFileCount:
        params.fileFiltering?.maxFileCount ??
        DEFAULT_FILE_FILTERING_OPTIONS.maxFileCount ??
        20000,
      searchTimeout:
        params.fileFiltering?.searchTimeout ??
        DEFAULT_FILE_FILTERING_OPTIONS.searchTimeout ??
        5000,
      customIgnoreFilePaths: params.fileFiltering?.customIgnoreFilePaths ?? [],
    };
    this.fileCheckpointing = params.fileCheckpointing ?? true;
    this.proxy = normalizeProxyUrlIfSupported(params.proxy);
    this.proxyRequestIgnored = Boolean(params.proxy && !this.proxy);
    this.allowedHttpHookUrls = params.allowedHttpHookUrls;
    this.cwd = params.cwd ?? process.cwd();
    this.fileDiscoveryService = params.fileDiscoveryService ?? null;
    this.customProviderSettings = params.customProviderSettings;
    this.customProviderAccessMode = params.customProviderAccessMode ?? 'local';
    this.customProviderAccess = new CustomProviderAccess({
      getIdentity: () => this.getModelRequestIdentity(),
      isEnabled: () => this.isCustomProviderEntryEnabled(),
      check: async () => true,
      onChange: (state) => this.onCustomProviderAccessChanged(state),
    });
    this.isExternalImportApproved = params.isExternalImportApproved;
    this.baseUltracode = params.ultracode ?? false;
    this.workflowKeywordTriggerEnabled =
      params.workflowKeywordTriggerEnabled ?? true;
    this.launchModelConfig = params.launchModelConfig;
    this.modelInput = {
      value: params.model,
      source: params.modelSource ?? 'config',
    };
    this.cliReasoningEffort = params.cliReasoningEffort;
    this.cliContextWindow = params.cliContextWindow;
    this._activeModel = params.model;
    this.enableAgents = params.enableAgents ?? true;
    this.allowedAgentSources = params.allowedAgentSources;
    this.settingSources = params.settingSources;
    this.inlineAgentsJson = params.inlineAgentsJson;
    this.sessionAgent = params.sessionAgent;
    this.customSystemPrompt = params.customSystemPrompt;
    this.appendSystemPrompt = params.appendSystemPrompt;
    // `default` (and unset) collapses to undefined so the assembler does
    // not emit a `# Output Style: default` block. Unresolved styles are loaded
    // during initialization, after additional workspace directories are added.
    // `default`（および未設定）は undefined に畳み込む。そうすることでアセンブラ（システムプロンプト組み立て）が
    // `# Output Style: default` ブロックを出力しないようにする。未解決のスタイルは、追加のワークスペースディレクトリが
    // 加えられた後の初期化中に読み込まれる。
    this.outputStyleManager = new OutputStyleManager({
      name: params.outputStyle?.name ?? params.outputStyleName,
      preResolved: params.outputStyle,
    });
    this.language = params.language || undefined;
    this.agents = params.agents ?? {};
    this.planEnabled = params.plan ?? true;
    this.tasksEnabled = resolveTasksEnabled();
    this.enableEventDrivenScheduler = params.enableEventDrivenScheduler ?? true;
    this.skillsSupport = params.skillsSupport ?? true;
    this.loadSkillsFromAgentsDirectory =
      params.loadSkillsFromAgentsDirectory ?? false;
    this.disabledSkills = params.disabledSkills ?? [];
    this.adminSkillsEnabled = params.adminSkillsEnabled ?? true;
    this.disableBuiltinSkills = params.disableBuiltinSkills ?? false;
    this.enableBuiltinSkills = params.enableBuiltinSkills
      ? [...params.enableBuiltinSkills]
      : undefined;
    this.disableSkillShellExecution =
      params.disableSkillShellExecution ?? false;
    this.skillVisibilityOverrides = params.skillVisibilityOverrides ?? {};
    this.skillListingMaxDescChars = params.skillListingMaxDescChars;
    this.skillListingBudgetFraction = params.skillListingBudgetFraction;
    this.modelAvailabilityService = new ModelAvailabilityService();
    // In TUI sessions an omitted scope setting inherits the QCS auto_memory
    // rollout. Explicit settings remain independent and take precedence.
    // TUI セッションでは、スコープ設定が省略されていれば QCS の auto_memory 段階展開（rollout）設定を引き継ぐ。
    // 明示的な設定はそれとは独立しており、優先される。
    this.autoMemoryEnabled = params.autoMemoryEnabled;
    this.autoMemoryUserScopeEnabled = params.autoMemoryUserScopeEnabled;
    setAutoMemoryFeatureGateChangeHandler(() => {
      this.handleAutoMemoryFeatureGateChange();
    });
    this.dreamSettings = params.dream ?? {};
    this.worktreeCreationSettings = params.worktree ?? {};
    this.memoryBoundaryMarkers = params.memoryBoundaryMarkers ?? ['.git'];
    this.agentsMdExcludes = params.agentsMdExcludes ?? [];
    this.contextManagement = {
      enabled: params.contextManagement?.enabled ?? false,
      tools: {
        outputMasking: {
          protectionThresholdTokens:
            params.contextManagement?.tools?.outputMasking
              ?.protectionThresholdTokens ?? DEFAULT_TOOL_PROTECTION_THRESHOLD,
          minPrunableThresholdTokens:
            params.contextManagement?.tools?.outputMasking
              ?.minPrunableThresholdTokens ??
            DEFAULT_MIN_PRUNABLE_TOKENS_THRESHOLD,
          protectLatestTurn:
            params.contextManagement?.tools?.outputMasking?.protectLatestTurn ??
            DEFAULT_PROTECT_LATEST_TURN,
        },
      },
    };
    this.topicUpdateNarration = params.topicUpdateNarration ?? false;
    this.modelSteering = params.modelSteering ?? false;
    this.injectionService = new InjectionService(() =>
      this.isModelSteeringEnabled(),
    );
    this.acpMode = params.acpMode ?? false;
    this.canConsumeAsyncRewake = params.canConsumeAsyncRewake ?? false;
    const sessionPlugins = params.sessionPlugins;
    this._plugins = sessionPlugins?.plugins ?? params.plugins ?? [];
    if (sessionPlugins) {
      this._pluginErrors = sessionPlugins.errors;
      const reload = sessionPlugins.reload;
      this.reloadPlugins = async () => {
        const { plugins, errors } = await reload();
        this.setPlugins(plugins);
        this.setPluginErrors(errors);
        return { enabled: plugins, errors };
      };
    }
    this.noBrowser = params.noBrowser ?? false;
    this.summarizeToolOutput = params.summarizeToolOutput;
    this.folderTrust = params.folderTrust ?? false;
    this.loadMemoryFromIncludeDirectories =
      params.loadMemoryFromIncludeDirectories ?? false;
    this.importFormat = params.importFormat ?? 'tree';
    this.discoveryMaxDirs = params.discoveryMaxDirs ?? 200;
    this.compressionConfig = {
      autoCompact: {
        maxConsecutiveFailures:
          params.compressionConfig?.autoCompact?.maxConsecutiveFailures ??
          DEFAULT_COMPRESSION_CONFIG.autoCompact.maxConsecutiveFailures,
      },
    };
    this.interactive = params.interactive ?? false;
    this.parallelReadOnlyShell = params.parallelReadOnlyShell ?? false;
    this.parallelToolStreaming = params.parallelToolStreaming ?? false;
    this.trustedFolder = params.trustedFolder;
    this.useRipgrep = params.useRipgrep ?? true;
    this.useBackgroundColor = params.useBackgroundColor ?? true;
    this.useAlternateBuffer = params.useAlternateBuffer ?? false;
    this.useTerminalBuffer = params.useTerminalBuffer ?? true;
    this.useRenderProcess = params.useRenderProcess ?? true;

    this.shellExecutionConfig = {
      pager: params.shellExecutionConfig?.pager ?? 'cat',
      sanitizationConfig: this.sanitizationConfig,
    };
    this.truncateToolOutputThreshold =
      params.truncateToolOutputThreshold ??
      DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD;
    this.mcpInitializationWaitStrategy =
      params.mcpInitializationWaitStrategy ??
      (params.interactive && !params.acpMode ? 'none' : 'budget');
    this.startupPhaseObserver = params.startupPhaseObserver;
    this.enableHooks = params.enableHooks ?? true;
    this._allHooksDisabled = !(params.enableHooks ?? true);

    this.continueOnFailedApiCall = params.continueOnFailedApiCall ?? true;
    this.shellToolInactivityTimeout =
      (params.shellToolInactivityTimeout ?? 300) * 1000; // 5 minutes （5 分）【補足】秒をミリ秒に変換している
    this.enableExtensionReloading = params.enableExtensionReloading ?? false;
    this.storage = new Storage(this.targetDir, this._sessionId);
    this.storage.setCustomPlansDir(params.planSettings?.directory);

    this.fakeResponses = params.fakeResponses;
    this.recordResponses = params.recordResponses;
    this.fileExclusions = new FileExclusions(this);
    this.eventEmitter = params.eventEmitter;

    this._toolCallSnapshots = new InMemoryToolCallSnapshotStore();
    this.skillManager = new SkillManager();
    this.outputSettings = {
      format: params.output?.format ?? OutputFormat.TEXT,
    };

    this.agentSessionNoninteractiveEnabled =
      params.adk?.agentSessionNoninteractiveEnabled ?? false;
    this.retryFetchErrors = params.retryFetchErrors ?? true;
    this.maxAttempts = normalizeMaxAttempts(params.maxAttempts);
    this.rawOutput = params.rawOutput ?? false;
    this.acceptRawOutputRisk = params.acceptRawOutputRisk ?? false;

    if (params.hooks) {
      this.hooks = params.hooks;
    }
    if (params.projectHooks) {
      this.projectHooks = params.projectHooks;
    }
    if (params.localHooks) {
      this.localHooks = params.localHooks;
    }
    if (params.userHooks) {
      this.userHooks = params.userHooks;
    }
    if (params.flagHooks) {
      this.flagHooks = params.flagHooks;
    }

    this.onModelChange = params.onModelChange;
    this.onReload = params.onReload;
    this.onSettingsCacheInvalidate = params.onSettingsCacheInvalidate;
    this.onManualSettingsReload = params.onManualSettingsReload;
    this.onExternalSettingsChange = params.onExternalSettingsChange;
    this.sessionSettingsManager = params.sessionSettingsManager;

    // Initialize HookSystem eagerly during construction.
    // HookSystem only depends on already-available config params (hooks definitions,
    // extensions, trusted folder state, disabled hooks list) — no async I/O needed.
    // This ensures hooks are ready before any lifecycle event fires (e.g., WorktreeCreate,
    // CwdChanged), eliminating
    // timing bugs where early events are silently dropped.
    // 日本語
    // HookSystem は構築中に先行して（eager に）初期化する。
    // HookSystem が依存するのは既に手元にある設定パラメータ（フック定義・拡張・フォルダ信頼状態・無効化されたフック一覧）
    // だけなので、非同期 I/O は不要。これにより、ライフサイクルイベント（WorktreeCreate、CwdChanged など）が
    // 発火する前にフックが準備でき、早期のイベントが黙って捨てられるタイミング起因のバグをなくせる。
    if (this.acpMode) {
      initializeShellSession(this, this.getWorkingDir());
    }
    runWithShellSession(this, () => this.initializeHookSystemSync());

    // Enable iterative interview-phase planning workflow when requested. （要求された場合、反復的なインタビュー段階つきのプランニングワークフローを有効にする）
    if (process.env[ENV_PLAN_MODE_INTERVIEW_PHASE] === 'true') {
      this.planStateManager.enableInterviewPhase();
    }

    // Apply Phase 4 plan instruction variant when requested. （要求された場合、Phase 4 のプラン指示バリアントを適用する）
    const phase4Variant = process.env[ENV_PLAN_PHASE4_VARIANT];
    if (
      phase4Variant &&
      ['control', 'trim', 'cut', 'cap'].includes(phase4Variant)
    ) {
      this.planStateManager.setPhase4Variant(
        phase4Variant as import('../plan/planStateManager.js').PlanPhase4Variant,
      );
    }
  }

  get config(): Config {
    return this;
  }

  /** 进程级状态由调用方持有，在所有会话关闭后负责销毁。 （プロセス単位の状態は呼び出し側が保持し、すべてのセッションが閉じた後に破棄する責任を持つ） */
  getResourceService(): ResourceService {
    return this.resourceService;
  }

  /** 判断全局/托管策略限制；来源由会话权限对象统一持有。 （グローバル/管理ポリシーによる制限を判定する。その情報源はセッションの権限オブジェクトがまとめて保持する） */
  getPermissionModeRestriction(mode: PermissionMode): string | undefined {
    return this.permission?.getModeRestriction(mode);
  }

  /** 显式切换校验模型；初始化尚未选模时可以延后。 （明示的な切替時にモデルを検証する。初期化中でまだモデルが選ばれていなければ後回しにできる） */
  private getLocalPermissionModeRestriction(
    mode: PermissionMode,
    requireModel = true,
  ): string | undefined {
    if (isYoloMode(mode) && this.disableYoloMode) {
      return BYPASS_PERMISSIONS_DISABLED_MESSAGE;
    }
    // 初始化前主模型尚未选定时，延后模型校验。 （初期化前でメインモデルがまだ決まっていない場合は、モデルの検証を後回しにする）
    if (
      isAutoMode(mode) &&
      (requireModel || this.isInitialized() || this.getModel() !== '') &&
      !this.isAutoModeClassifierModelAvailable()
    ) {
      return AUTO_MODE_UNSUPPORTED_MESSAGE;
    }
    if (!this.isTrustedFolder() && !isDefaultMode(mode)) {
      return 'Cannot enable privileged permission modes in an untrusted folder.';
    }
    return undefined;
  }

  getSettingsService(): SettingsService {
    return this.settingsService;
  }

  /** 会话级 provider 组合面；推理依赖它，生命周期由 _initialize 启动。 （セッション単位のプロバイダー合成の窓口。推論はこれに依存し、ライフサイクルは _initialize で開始される） */
  hasModelProviderManager(): boolean {
    return this.modelProviderManager.hasProviders();
  }

  getModelProviderManager(): ModelProviderManager {
    return this.modelProviderManager;
  }

  /** provider 工厂读面：重建链用它给新会话建自己的一组实例，不复用本会话实例。 （プロバイダーファクトリの読み出し口。再構築チェーンが新セッション用に自前のインスタンス一式を作るのに使い、このセッションのインスタンスは再利用しない） */
  getModelProviderFactory(): ConfigParameters['modelProviderFactory'] {
    return this.modelProviderFactory;
  }

  /** Product selection is application-owned; each caller supplies its own settings and cwd. （製品（プラグイン）の選択はアプリケーション側の責務。各呼び出し側が自分の設定と cwd を渡す） */
  getPluginManagerFactory(): PluginManagerFactory | undefined {
    return this.pluginManagerFactory;
  }

  /** 有效 transport 查找面；共享实例或本地缺省实例均供 Custom Provider 与重建链复用。 （有効なトランスポートの検索窓口。共有インスタンスでもローカル既定インスタンスでも、Custom Provider と再構築チェーンで再利用される） */
  getModelTransportManager(): ModelTransportManager {
    return this.modelTransportManager;
  }

  getBuiltinPluginContributions(): BuiltinPluginContributions | undefined {
    return this.builtinPluginsEnabled ? this.builtinPlugins : undefined;
  }

  getBuiltinPluginsInitialization(): Promise<unknown> | undefined {
    return this.builtinPluginsInitialization;
  }

  /** Product-contributed output styles only once the plugin registry is ready. （製品が提供する出力スタイル。プラグインレジストリの準備ができてからのみ返す） */
  private getProductOutputStyles(): readonly OutputStyleConfig[] {
    const contributions = this.getBuiltinPluginContributions();
    return contributions?.isReady()
      ? contributions.getOutputStyleDefinitions()
      : [];
  }

  private refreshBuiltinPluginContributions(): Promise<void> {
    if (this.builtinPluginsDisposed) return Promise.resolve();
    if (!this.initialized) {
      this.builtinRefreshPending = true;
      return Promise.resolve();
    }
    this.builtinRefresh = this.builtinRefresh
      .catch(() => {})
      .then(async () => {
        if (this.builtinPluginsDisposed) return;
        if (this._toolRegistry)
          syncBuiltinPluginTools(
            this._toolRegistry,
            this.builtinToolNames,
            this.builtinPlugins,
          );
        await this.hookSystem?.initialize({ emitToFeed: false });
        await this.initialSkillsInitializationPromise;
        if (!this.builtinPluginsDisposed) await this.reloadSkills();
      });
    return this.builtinRefresh;
  }

  /** 会话级状态（Config 平替的「会话」一半）。 （セッション単位の状態（Config を置き換える際の「セッション」側の半分）） */
  getSessionState(): SessionState {
    return this.sessionState;
  }

  /**
   * Eagerly initializes HookSystem during Config construction.
   *
   * HookRegistry.initialize() is synchronous in practice (reads from already-loaded
   * config params, no disk/network I/O). We invoke it here so that HookSystem is
   * available immediately after Config is created, before `initialize()` is called.
   * This prevents timing bugs where early lifecycle events (WorktreeCreate,
   * CwdChanged, SessionStart) fire before `_initialize()` runs and silently
   * short-circuit through optional chaining on `getHookSystem()`.
   *
   * 日本語
   * Config の構築中に HookSystem を先行初期化する。
   *
   * HookRegistry.initialize() は実質的に同期処理（読み込み済みの設定パラメータを読むだけで、ディスク/ネットワーク I/O は無い）。
   * ここで呼ぶことで、`initialize()` が呼ばれる前、Config 生成直後から HookSystem を使えるようにする。
   * これにより、早期のライフサイクルイベント（WorktreeCreate、CwdChanged、SessionStart）が `_initialize()` より先に発火し、
   * `getHookSystem()` に対するオプショナルチェーン（`?.`）で黙って素通りしてしまうタイミングバグを防ぐ。
   */
  private initializeHookSystemSync(): void {
    if (!this.getEnableHooks() && !this.builtinPluginsEnabled) {
      return;
    }

    this.hookSystem = new HookSystem(this);
    // HookRegistry.initialize() is declared async but is purely synchronous —
    // it calls processHooksFromConfig() which only reads config params and
    // pushes entries into an array. We still need to call it to populate the
    // registry; wrapping in void to handle the resolved promise.
    // HookRegistry.initialize() は async と宣言されているが中身は完全に同期的で、processHooksFromConfig() を呼んで
    // 設定パラメータを読み、配列にエントリを積むだけ。それでもレジストリを埋めるために呼ぶ必要がある。
    // 解決済みの Promise を扱うために void で包んでいる。
    // 【補足】`void promise` は「戻り値の Promise を意図的に待たない」ことを lint に示す書き方。
    void this.hookSystem.initialize();

    // 仅 TUI 使用全局回调；ACP 回调保存在 Config 隔离的 Shell 状态中。
    // Headless 的 Worktree 事务直接通知所属 Hook，不能覆盖其他会话的全局回调。
    // グローバルなコールバックを使うのは TUI のみ。ACP のコールバックは Config ごとに隔離されたシェル状態に保存する。
    // Headless の Worktree トランザクションは所属するフックへ直接通知するので、他セッションのグローバルコールバックを上書きしてはならない。
    if (this.interactive || this.acpMode) {
      this.releaseCwdChangedCallback = setCwdChangedCallback(
        this.hookSystem.onCwdChanged,
      );
    }
  }

  /** Starts MCP servers declared by loaded plugins. （読み込んだプラグインが宣言している MCP サーバーを起動する） */
  private async startPluginMcpServers(): Promise<void> {
    if (!this.getPluginMcpServersEnabled()) return;

    const mcpManager = this.getMcpClientManager();
    if (!mcpManager) return;

    for (const plugin of this.getEnabledPlugins()) {
      if (!plugin.mcpServers || Object.keys(plugin.mcpServers).length === 0) {
        continue;
      }

      const owner: McpPluginOwner = {
        name: plugin.name,
        path: plugin.path,
        mcpServers: plugin.mcpServers,
        id: getLoadedPluginId(plugin),
        ...(plugin.manifest.version !== undefined && {
          version: plugin.manifest.version,
        }),
      };

      await mcpManager.startPlugin(owner);
    }
  }

  // 【補足】起動ゲート（startup gate）: 'base' / 'memory' / 'mcp' / 'skills' などの初期化段階ごとの完了状態。
  // UI や SDK 側は waitForStartupGate() で必要な段階だけを待てるため、全初期化の完了を待たずに画面を表示できる。
  isInitialized(): boolean {
    return this.initialized;
  }

  getStartupRuntime(): StartupRuntime<ConfigStartupGate> {
    return this.startupRuntime;
  }

  getStartupReadinessSnapshot(): StartupSnapshot<ConfigStartupGate> {
    return this.startupRuntime.snapshot();
  }

  waitForStartupGate(
    gate: ConfigStartupGate,
    options?: { signal?: AbortSignal },
  ): Promise<StartupGateResult> {
    return this.startupRuntime.when(gate, options);
  }

  /**
   * Dedups initialization requests using a shared promise that is only resolved
   * once.
   *
   * 日本語
   * 共有 Promise を使って初期化要求の重複を排除する。この Promise は 1 回だけ解決される。
   * 【補足】初期化の入口は 2 種類ある:
   * 1. initialize(): 非対話（-p、SDK、ACP）向け。基本初期化に続くハイドレーション（メモリ・MCP 待機・スキル）まで完了を待つ。
   * 2. initializeForInteractiveStartup(): TUI 向け。基本初期化（base）だけ待ち、ハイドレーションはバックグラウンドで続行する
   *    （最初の描画を早くするため）。その後 hydrateAfterFirstRender() で残りを待てる。
   * どちらも内部で _initialize() を呼び、二重実行しないよう Promise をフィールドにキャッシュする。
   */
  async initialize(): Promise<void> {
    if (this.initPromise) {
      return this.initPromise;
    }
    if (this.interactiveInitPromise) {
      this.initPromise = this.interactiveInitPromise.then(
        () => this.hydrationPromise,
      );
      return this.initPromise;
    }

    this.initPromise = this._initialize({ deferHydration: false });

    return this.initPromise;
  }

  async initializeForInteractiveStartup(): Promise<void> {
    if (this.initialized) {
      return;
    }
    if (this.interactiveInitPromise) {
      return this.interactiveInitPromise;
    }
    if (this.initPromise) {
      await this.initPromise;
      return;
    }

    this.interactiveInitPromise = this._initialize({ deferHydration: true });
    return this.interactiveInitPromise;
  }

  /** 请求的代理未能生效（非法或被规范化丢弃）。 （要求されたプロキシが有効にならなかった（不正な値、または正規化で破棄された）か） */
  isProxyRequestIgnored(): boolean {
    return this.proxyRequestIgnored;
  }

  async hydrateAfterFirstRender(): Promise<void> {
    if (this.hydrationPromise) {
      return this.hydrationPromise;
    }
    if (!this.interactiveInitPromise) {
      await this.initialize();
      return;
    }
    await this.interactiveInitPromise;
    return this.hydrationPromise;
  }

  // 【補足】_initialize: 実処理 _initializeUnchecked() を呼び、失敗時に 'base' ゲートがまだ pending なら
  // failed に遷移させてから例外を再送出する（待機している UI 側が永遠に待ち続けないようにするため）。
  private async _initialize(options: {
    deferHydration: boolean;
  }): Promise<void> {
    try {
      await this._initializeUnchecked(options);
    } catch (err: unknown) {
      if (this.startupRuntime.snapshot().base.status === 'pending') {
        const message =
          err instanceof Error ? err.message : 'Config initialization failed';
        this.startupRuntime.markFailed('base', {
          code: 'config-initialization-failed',
          message,
          error: err,
        });
      }
      throw err;
    }
  }

  // 【補足】_initializeUnchecked の大まかな流れ:
  // 1. 権限の初期化と管理ポリシーの読み込み待ち
  // 2. モデルプロバイダーの起動、組み込みプラグインの購読
  // 3. ワークスペース・ファイル探索・シェル能力・リソース（エージェント/スキル/出力スタイル）の初期化
  // 4. エージェントレジストリ → ツールレジストリの構築
  // 5. MCP マネージャーの生成と接続開始（完了は待たない）
  // 6. 設定ファイル監視の開始、セッションエージェントの適用、エージェントチームの初期化
  // 7. 'base' ゲートを ready にし、残り（メモリ・MCP 待機・スキル）をハイドレーションとして実行
  private async _initializeUnchecked(options: {
    deferHydration: boolean;
  }): Promise<void> {
    this.initPermission();
    const initializationStartedAt = Date.now();
    // 初始化快照等待首读；模式限制在请求和工具执行入口检查。 （初期化時は管理ポリシーのスナップショットの初回読み込みを待つ。モードの制限はリクエスト時とツール実行時の入口でチェックする）
    await this.permissionManager?.getManagedPolicy().whenReady?.();
    const diagnostics = new StartupDiagnostics(
      this.getSessionId(),
      this.getTargetDir(),
      this.startupPhaseObserver,
    );
    runLogger.log('[Config] Initializing storage');
    await diagnostics.phase('config.storage', () => this.storage.initialize());
    setTaskOutputDir(this.storage.getIsolatedTasksDir());
    // 会话级 provider 组合面的生命周期：start 幂等，提前触发过则是空操作。
    // 只做本地装载，不拉远端模型目录：初始化早于认证，目录读取与启动参数
    // 偏好写入统一由认证后的 reconcileModelWithListedModels 承担。
    // セッション単位のプロバイダー合成のライフサイクル: start は冪等で、先に呼ばれていれば何もしない。
    // ここではローカルでの読み込みだけを行い、リモートのモデルカタログは取得しない。初期化は認証より前に行われるため、
    // カタログの読み込みと起動引数の設定の書き込みは、認証後の reconcileModelWithListedModels がまとめて担う。
    await diagnostics.phase('config.model_providers', () =>
      this.modelProviderManager.start(),
    );
    if (this.builtinPluginsEnabled && this.builtinPlugins) {
      // 先订阅再等待，避免初始化期间的变化漏掉；不初始化或关闭共享插件。 （先に購読してから待つことで、初期化中の変更を取りこぼさない。共有プラグインの初期化やクローズはしない）
      this.unsubscribeBuiltinPlugins ??= this.builtinPlugins.subscribeChanged(
        () => this.refreshBuiltinPluginContributions(),
      );
      await diagnostics.phase('config.builtin_plugins', async () => {
        await this.builtinPluginsInitialization;
      });
      await diagnostics.phase('config.hooks', async () => {
        await this.hookSystem?.initialize({ emitToFeed: false });
      });
    }
    // Add pending directories to workspace context （保留中のディレクトリをワークスペースコンテキストに追加する）
    this.workspaceContext.addDirectories(this.pendingIncludeDirectories);

    // Initialize centralized FileDiscoveryService （一元化された FileDiscoveryService を初期化する）
    const discoverToolsHandle = startupProfiler.start('discover_tools');

    this.getFileService();

    // Agent definitions are initialized before the tool registry, so resolve
    // the session shell first to let Windows fallback agents name the actual
    // shell tool instead of assuming Git Bash.
    // エージェント定義はツールレジストリより先に初期化されるので、まずセッションのシェルを解決しておき、
    // Windows のフォールバックエージェントが Git Bash を決め打ちせず、実際のシェルツール名を指定できるようにする。
    await diagnostics.phase('config.shell', () =>
      this.resolveShellCapabilities(),
    );
    // AgentRegistry consumes the initial user/project snapshot from resources.
    // Skills reuse the same manager later during background hydration.
    // AgentRegistry はリソースから初期のユーザー/プロジェクトのスナップショットを受け取る。
    // スキルは後のバックグラウンドのハイドレーションで同じマネージャーを再利用する。
    runLogger.log('[Config] Initializing resources');
    await diagnostics.phase('config.resources', () =>
      this.initializeResources(),
    );
    await diagnostics.phase('config.output_style', () =>
      this.initializeOutputStyle(),
    );
    this.agentRegistry = new AgentRegistry(this);
    runLogger.log('[Config] Initializing agent registry');
    await diagnostics.phase('config.agents', () =>
      this.agentRegistry.initialize(),
    ); // 初始化 subagent （サブエージェントの初期化）

    // 必须按会话过滤：单进程多会话（daemon）下 coreEvents 是进程级总线，裸订阅会让
    // A 会话刷新 agent 时，B/C… 每个会话都跑一遍 registerSubAgentTools +
    // refreshSessionToolsAndPromptIfInitialized()（活的 prompt/工具刷新），
    // 使一次刷新被放大成 N 次副作用。
    // セッションで絞り込む必要がある: 1 プロセス多セッション（daemon）では coreEvents はプロセス全体のバスなので、
    // 素の購読だと A セッションがエージェントを更新したときに B/C… の各セッションでも registerSubAgentTools +
    // refreshSessionToolsAndPromptIfInitialized()（実行中のプロンプト/ツール更新）が走り、1 回の更新が N 回の副作用に増幅される。
    this.agentsRefreshedUnsubscribe = coreEvents.onSessionEvent(
      CoreEvent.AgentsRefreshed,
      this.getSessionId(),
      this.onAgentsRefreshed,
    );

    runLogger.log('[Config] Initializing tool registry');
    this._toolRegistry = await diagnostics.phase('config.tools', () =>
      this.createToolRegistry(),
    ); // 注册 Tool （ツールを登録する）

    discoverToolsHandle?.end();
    const mcpManager = this.mcpManager ?? this.createSessionLocalMcpManager();
    if (!this.mcpManager) await mcpManager.init();
    else await mcpManager.ready();
    this.resolvedMcpManager = mcpManager;
    this.mcpClientManager = mcpManager.createSessionMcpManager(this, {
      cwd: this.getTargetDir(),
      eventEmitter: this.eventEmitter,
      lazyMode: this.getMcpLazyLoad(),
      elicitationHost: this.getElicitationHost(),
      hostDrivenAuth: this.getOutputFormat() === OutputFormat.STREAM_JSON,
    });
    this.permission?.setSessionMcpManager(this.mcpClientManager);
    this.applyMcpToolRegistration();
    // We do not await this promise so that the CLI can start up even if
    // MCP servers are slow to connect.
    // MCP サーバーの接続が遅くても CLI が起動できるよう、この Promise は await しない。
    // 【補足】Promise.allSettled は全 Promise の成否にかかわらず完了を待ち、各結果（fulfilled/rejected）を配列で返す。
    // 失敗したものは 'mcp-budget' ゲートの劣化（degraded）として記録する。
    this.mcpInitializationStartedAt = performance.now();
    this.mcpInitializationPromise = Promise.allSettled([
      this.mcpClientManager.initialize(),
      this.startPluginMcpServers(),
    ]).then((results) => {
      const failures: StartupDegradation[] = [];
      for (const result of results) {
        if (result.status === 'rejected') {
          runLogger.error('Error initializing MCP clients:', result.reason);
          failures.push({
            code: 'mcp-initialization-failed',
            message:
              result.reason instanceof Error
                ? result.reason.message
                : 'MCP initialization failed',
            error: result.reason,
          });
        }
      }
      if (failures.length > 0) {
        this.startupRuntime.markDegraded('mcp-budget', failures);
      }
      this.startupRuntime.emitChange('mcp');
      // NOTE: 'commands' currently has no subscribers, and should not gain one.
      // slashCommandProcessor already subscribes to 'skills', and
      // emitSkillChange() emits both — subscribing to 'commands' would rebuild
      // the whole slash-command catalog twice per skill change.
      // 注意: 'commands' には現在購読者がおらず、今後も増やすべきではない。slashCommandProcessor は既に 'skills' を購読しており、
      // emitSkillChange() は両方を発行するので、'commands' も購読するとスキル変更 1 回ごとにスラッシュコマンド一覧全体を 2 回作り直すことになる。
      this.startupRuntime.emitChange('commands');
      return failures;
    });

    this.startupRuntime.markStarted('commands');
    const skillsInitializationPromise = diagnostics
      .phase('skills.initialize', () => this.initializeSkills(diagnostics))
      .then(() => {
        this.startupRuntime.markReady('commands');
        this.emitSkillChange();
      })
      .catch((err: unknown) => {
        const message =
          err instanceof Error ? err.message : 'Skill discovery failed';
        runLogger.warn('[Config] Skill discovery failed:', message);
        this.startupRuntime.markDegraded('commands', {
          code: 'skills-discovery-failed',
          message,
          error: err,
        });
        this.emitSkillChange();
      });
    void skillsInitializationPromise.catch(() => {});
    this.initialSkillsInitializationPromise = skillsInitializationPromise;

    // Initialize settings file watcher for runtime ConfigChange detection （実行時の ConfigChange 検出のため、設定ファイルのウォッチャーを初期化する）
    this.initializeSettingsWatcher();

    // HookSystem is already initialized eagerly in the constructor via
    // initializeHookSystemSync(). No need to initialize it here again.
    // HookSystem はコンストラクタ内で initializeHookSystemSync() により既に先行初期化されているので、ここで再初期化する必要はない。

    // Apply session agent as soon as the base registry exists. Full hydration
    // can continue in the background for TUI startup.
    // 基本のレジストリができ次第セッションエージェントを適用する。完全なハイドレーションは、TUI 起動時はバックグラウンドで続けられる。
    await this.applySessionAgent();
    runLogger.log('[Config] Initializing agent team');
    await diagnostics.phase('config.agent_team', () =>
      this.initializeAgentTeamSession(),
    );
    this.initialized = true;
    this.startupRuntime.markReady('base');
    if (this.builtinRefreshPending) {
      this.builtinRefreshPending = false;
      void this.refreshBuiltinPluginContributions().catch((error) =>
        runLogger.warn('[Config] builtin contributions refresh failed', error),
      );
    }
    runLogger.log('[Config] Base initialization completed', {
      sessionId: this.getSessionId(),
      pid: process.pid,
      durationMs: Date.now() - initializationStartedAt,
    });

    this.hydrationPromise = this.hydrateRuntimeAfterBaseInitialization(
      skillsInitializationPromise,
      diagnostics,
    );
    if (options.deferHydration) {
      void this.hydrationPromise.catch((err: unknown) => {
        runLogger.warn(
          '[Config] Background startup hydration failed:',
          err instanceof Error ? err.message : err,
        );
      });
      return;
    }

    await this.hydrationPromise;
  }

  private async hydrateRuntimeAfterBaseInitialization(
    skillsInitializationPromise: Promise<void>,
    diagnostics: StartupDiagnostics,
  ): Promise<void> {
    // Refresh project memory first. Memory discovery is local filesystem work
    // whose startup gate declares only `base` as a dependency, so it must not
    // sit behind the MCP wait and skill discovery below — that ordering was an
    // accidental serialization that delayed the memory-file count (and the TUI
    // header's tips) by seconds on repos with MCP servers configured.
    // 日本語
    // 最初にプロジェクトメモリを更新する。メモリ探索はローカルファイルシステムの処理で、その起動ゲートは `base` だけに依存すると
    // 宣言しているため、後続の MCP 待機やスキル探索の後ろに並べてはいけない。以前はその順序が意図せず直列化を生み、
    // MCP サーバーを設定したリポジトリではメモリファイル数（と TUI ヘッダーのヒント表示）が数秒遅れていた。
    this.startupRuntime.markStarted('memory');
    try {
      this.memoryContextManager = new MemoryContextManager(
        this,
        this.isExternalImportApproved,
      );
      // The first measurement notifies even if an internal refresh wins the
      // startup race; hydration itself must not replay that notification.
      // 最初の計測は、内部の更新が起動時の競合に勝った場合でも通知する。ハイドレーション自体がその通知を再送してはならない。
      await diagnostics.phase('memory.refresh', () =>
        this.memoryContextManager!.refresh('session_start', {
          notifyAgentsMdSizeWarning: false,
        }),
      );
      this.startupRuntime.markReady('memory');
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Memory context refresh failed';
      runLogger.warn('[Config] Memory context refresh failed:', message);
      this.startupRuntime.markDegraded('memory', {
        code: 'memory-refresh-failed',
        message,
        error: err,
      });
    }

    try {
      await diagnostics.phase(
        'mcp.wait',
        () => this.waitForMcpInitializationDuringStartup(),
        (result) => ({
          strategy: result.strategy,
          budget_ms: result.budgetMs,
          elapsed_since_start_ms: result.elapsedSinceStartMs,
          outcome: result.outcome,
          active_before: result.before.active,
          pending_before: result.before.pending,
          tools_before: result.before.tools,
          active_after: result.after.active,
          pending_after: result.after.pending,
          tools_after: result.after.tools,
        }),
      );
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'MCP initialization wait failed';
      runLogger.warn('[Config] MCP initialization wait failed:', message);
      this.startupRuntime.markDegraded('mcp-budget', {
        code: 'mcp-initialization-failed',
        message,
        error: err,
      });
    }

    try {
      // Discovery already runs in parallel; this measures only the remaining wait. （探索は既に並行で動いているので、ここで計測するのは残りの待ち時間だけ）
      await diagnostics.phase('skills.wait', () => skillsInitializationPromise);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Skill discovery failed';
      runLogger.warn('[Config] Skill discovery failed:', message);
      this.startupRuntime.markDegraded('commands', {
        code: 'skills-discovery-failed',
        message,
        error: err,
      });
    }
    if (this.skillsSupport) {
      try {
        this.emitSkillChange();
      } catch (err: unknown) {
        const message =
          err instanceof Error ? err.message : 'Skill change emit failed';
        runLogger.warn('[Config] Skill change emit failed:', message);
        this.startupRuntime.markDegraded('commands', {
          code: 'skills-emit-failed',
          message,
          error: err,
        });
      }
    }
  }

  /** Diagnostics only: a snapshot failure must not change the startup wait. （診断専用: スナップショット取得に失敗しても、起動時の待機の挙動を変えてはならない） */
  private mcpStartupSnapshot(): SessionMcpStartupSnapshot {
    try {
      return (
        this.mcpClientManager?.getStartupSnapshot() ??
        EMPTY_MCP_STARTUP_SNAPSHOT
      );
    } catch {
      return EMPTY_MCP_STARTUP_SNAPSHOT;
    }
  }

  private async waitForMcpInitializationDuringStartup(): Promise<McpStartupWaitResult> {
    const strategy = this.mcpInitializationWaitStrategy;
    const before = this.mcpStartupSnapshot();
    const elapsedSinceStartMs =
      this.mcpInitializationStartedAt === undefined
        ? 0
        : Math.round(performance.now() - this.mcpInitializationStartedAt);
    const result = (
      outcome: McpStartupWaitResult['outcome'],
      budgetMs = 0,
    ): McpStartupWaitResult => ({
      strategy,
      budgetMs,
      elapsedSinceStartMs,
      outcome,
      before,
      after: this.mcpStartupSnapshot(),
    });

    if (!this.mcpInitializationPromise) {
      this.startupRuntime.markReady('mcp-budget');
      return result('skipped');
    }

    switch (strategy) {
      case 'none':
        if (
          this.startupRuntime.snapshot()['mcp-budget'].status !== 'degraded'
        ) {
          this.startupRuntime.markReady('mcp-budget');
        }
        return result('skipped');
      case 'full':
        if ((await this.mcpInitializationPromise).length > 0) {
          return result('failed');
        }
        this.startupRuntime.markReady('mcp-budget');
        return result('settled');
      case 'budget':
        break;
      default: {
        const exhaustive: never = strategy;
        return exhaustive;
      }
    }

    // Headless, SDK, and ACP startup should get a bounded chance to discover
    // tools before the first turn. Slow MCP servers continue connecting in the
    // background and register late arrivals through applyMcpToolRegistration().
    // Headless・SDK・ACP の起動では、最初のターンの前にツールを発見する機会を上限付きで与える。
    // 遅い MCP サーバーはバックグラウンドで接続を続け、遅れて到着した分は applyMcpToolRegistration() で登録される。
    // 【補足】Promise.race で「MCP 初期化完了」と「予算時間のタイマー」を競わせ、先に終わった方で待機を打ち切る。
    const budgetMs = getNonInteractiveMcpBudgetMs();
    let budgetTimeout: ReturnType<typeof setTimeout> | undefined;
    const budgetTimer = new Promise<'budget'>((resolve) => {
      budgetTimeout = setTimeout(() => resolve('budget'), budgetMs);
    });
    try {
      const outcome = await Promise.race([
        this.mcpInitializationPromise.then((failures) => ({
          type: 'settled' as const,
          failures,
        })),
        budgetTimer,
      ]);
      if (outcome === 'budget') {
        const message =
          `MCP initialization still running after ${budgetMs}ms; ` +
          `proceeding without waiting. Slow servers will arrive late or fail their own connect timeout.`;
        runLogger.warn(message);
        this.startupRuntime.markDegraded('mcp-budget', {
          code: 'mcp-budget-timeout',
          message,
        });
        return result('budget_exhausted', budgetMs);
      } else if (outcome.failures.length > 0) {
        return result('failed', budgetMs);
      } else {
        this.startupRuntime.markReady('mcp-budget');
        return result('settled', budgetMs);
      }
    } finally {
      // Always clear the pending timeout so a fast-settle doesn't leave a
      // dangling handle that delays Node's graceful exit.
      // 早く完了した場合でもタイマーを必ず解除する。未解除のハンドルが残ると Node.js の正常終了（イベントループの終了）が遅れるため。
      if (budgetTimeout !== undefined) {
        clearTimeout(budgetTimeout);
      }
    }
  }

  private async initializeSkills(
    diagnostics: StartupDiagnostics,
  ): Promise<void> {
    if (this.skillsSupport) {
        this.getSkillManager().setAdminSettings(this.adminSkillsEnabled);
        this.getSkillManager().setDisableBuiltinSkills(
          this.disableBuiltinSkills,
        );
        this.getSkillManager().setEnabledBuiltinSkills(
          this.enableBuiltinSkills,
        );
        if (this.adminSkillsEnabled) {
          await diagnostics.operation('skills.discover', () =>
            this.getSkillManager().discoverSkills({
              allowedSources: this.allowedAgentSources,
              plugins: this.getEnabledPlugins(),
              resourceSkills: this.skillResourceSnapshot?.skills ?? [],
              managedSkills: this.managedSkills,
              resourceSkillLoadErrors:
                this.skillResourceSnapshot?.loadErrors ?? [],
              config: this,
            }),
          );
          this.getSkillManager().setDisabledSkills(this.disabledSkills);
          this.getSkillManager().setSkillVisibilityOverrides(
            this.skillVisibilityOverrides,
          );

          // ActivateSkillTool has a static schema. The discovered skill list is
          // delivered separately, so rebuilding the tool here would only change
          // Map insertion order and destabilize the request prefix.
          // ActivateSkillTool のスキーマは静的。発見したスキル一覧は別経路で届けるので、ここでツールを作り直しても
          // Map の挿入順が変わるだけで、リクエストの先頭部分（プロンプトキャッシュの対象）を不安定にしてしまう。
        }
    }
  }

  /** @internal Load the scoped resource views during loadCliConfig without starting runtime services. （内部用: loadCliConfig 中に、実行時サービスを起動せずにスコープ付きのリソースビューを読み込む） */
  async prepareResourceView(): Promise<void> {
    const views = this.getOrCreateResourceViews();
    await views.ready;
    await Promise.all([this.readManagedSkills(), this.readManagedMcpServers()]);
  }

  private async readManagedSkills(): Promise<void> {
    this.managedSkills =
      (await this.managedResourcesProvider?.readSkills()) ?? [];
  }

  private async readManagedMcpServers(): Promise<void> {
    const generation = this.managedResourcesProvider?.getIdentityGeneration?.();
    const resources = this.mcpSettingsSourcesEnabled
      ? ((await this.managedResourcesProvider?.readMcpServers()) ?? [])
      : [];
    if (generation !== this.managedResourcesProvider?.getIdentityGeneration?.())
      throw Object.assign(new Error('Enterprise identity changed.'), {
        code: 'IDENTITY_CHANGED',
      });
    this.managedMcpServers = resources;
    this.managedMcpIdentityGeneration = generation;
  }

  getManagedResourcesProvider(): ManagedResourcesProvider | undefined {
    return this.managedResourcesProvider;
  }

  getManagedSkillResource(name: string): ManagedSkillResource | undefined {
    return this.managedSkills.find((resource) => resource.name === name);
  }

  async setManagedSkillEnabled(name: string, enabled: boolean): Promise<void> {
    const resource = this.getManagedSkillResource(name);
    if (!resource || !this.managedResourcesProvider)
      throw new Error('Managed Skill is not available.');
    await this.managedResourcesProvider.setSkillEnabled(resource, enabled);
    await this.reloadSkills();
  }

  getManagedMcpServer(name: string): ManagedMcpResource | undefined {
    return this.managedMcpServers.find((resource) => resource.name === name);
  }

  getManagedMcpServers(): readonly ManagedMcpResource[] {
    return this.managedMcpServers;
  }

  getMcpServerPermissionAliases(name: string): readonly string[] {
    const resource = this.getManagedMcpServer(name);
    return resource ? [name, resource.originalName] : [name];
  }

  async setManagedMcpServerEnabled(
    name: string,
    enabled: boolean,
  ): Promise<void> {
    const resource = this.getManagedMcpServer(name);
    if (!resource || !this.managedResourcesProvider)
      throw new Error('Managed MCP server is not available.');
    await this.managedResourcesProvider.setMcpServerEnabled(resource, enabled);
    await this.reloadManagedMcpServers({ serverNames: [name] });
  }

  private managedMcpRefreshTail: Promise<unknown> = Promise.resolve();

  reloadManagedMcpServers(options?: {
    serverNames?: readonly string[];
    managedTargets?: readonly ManagedMcpRefreshTarget[];
    assertCurrent?: () => void;
    beforeReload?: () => Promise<void>;
  }): Promise<readonly string[] | undefined> {
    const provider = this.managedResourcesProvider;
    const generation = provider?.getIdentityGeneration?.();
    const assertCurrent = () => {
      options?.assertCurrent?.();
      if (
        provider?.getIdentityGeneration &&
        generation !== provider.getIdentityGeneration()
      )
        throw Object.assign(new Error('Enterprise identity changed.'), {
          code: 'IDENTITY_CHANGED',
        });
    };
    let scope: readonly string[] | undefined;
    const prepare = async () => {
      assertCurrent();
      const before = this.managedMcpServers;
      const candidate = this.mcpSettingsSourcesEnabled
        ? ((await provider?.readMcpServers()) ?? [])
        : [];
      assertCurrent();
      const identityChanged = this.managedMcpIdentityGeneration !== generation;
      let names = options?.serverNames?.length
        ? [...options.serverNames]
        : undefined;
      if (options?.managedTargets) {
        const applicable = options.managedTargets.filter((target) =>
          [...before, ...candidate].some(
            (entry) =>
              entry.sourceId === target.sourceId && entry.name === target.name,
          ),
        );
        names = [
          ...(names ?? []),
          ...applicable.flatMap((target) => [target.name, target.originalName]),
        ];
        if (!names.length && !identityChanged) {
          scope = [];
          return scope;
        }
      }
      // A targeted reload can preserve old entries only within the same identity. （対象を絞った再読込で古いエントリを残せるのは、同じ識別情報（identity）の範囲内に限る）
      if (identityChanged && names) {
        names.push(
          ...[...before, ...candidate].flatMap((entry) => [
            entry.name,
            entry.originalName,
          ]),
        );
        if (!names.length) {
          scope = [];
          return scope;
        }
      }
      const affected = names
        ? managedMcpRefreshNames(before, candidate, names)
        : undefined;
      await options?.beforeReload?.();
      assertCurrent();
      this.managedMcpServers = affected
        ? [
            ...before.filter((entry) => !affected.has(entry.name)),
            ...candidate.filter((entry) => affected.has(entry.name)),
          ]
        : candidate;
      this.managedMcpIdentityGeneration = generation;
      assertCurrent();
      scope = affected ? [...affected] : undefined;
      return scope;
    };
    if (this.mcpClientManager) {
      return this.mcpClientManager
        .reloadMcpServers({ assertCurrent, prepare })
        .then(() => scope);
    }
    const run = this.managedMcpRefreshTail.then(prepare);
    // A caller's bounded wait does not release this queue; actual work does. （呼び出し側の時間制限つき待機ではこのキューは解放されない。解放されるのは実際の処理が終わったとき）【補足】`.catch(() => {})` で失敗を握りつぶし、次の処理が直列に後ろへ繋がれる「Promise チェーンによる排他キュー」を作っている
    this.managedMcpRefreshTail = run.catch(() => {});
    return run;
  }

  /**
   * Acquires the process-global user resource and this workspace's project
   * handle. The project context is reused while its inputs are unchanged.
   *
   * 日本語
   * プロセス共通のユーザーリソースと、このワークスペースのプロジェクトハンドルを取得する。
   * 入力（ディレクトリ・許可ソース等）が変わらない限り、プロジェクトのコンテキストは再利用する。
   */
  private getOrCreateResourceViews(): SessionResourceViews {
    const allowedSources = this.getAllowedResourceSources();
    const projectOptions: ProjectResourceOptions = {
      cwd: this.getTargetDir(),
      homeDir: path.dirname(Storage.getGlobalAgentsDir()),
      configDirName: path.basename(this.storage.getConfigDir()),
      projectConfigDirOverride: this.storage.getConfigDir(),
      additionalDirectories: this.getIncludeDirectories(),
      isTrusted: this.isTrustedFolder(),
      loadFromAgentsDirectory: this.loadSkillsFromAgentsDirectory,
      projectAgentSkillsDirOverride: this.storage.getProjectAgentSkillsDir(),
      skillSettings: { allowedSources },
      agentSettings: {
        allowedSources: this.isAgentsEnabled() ? allowedSources : [],
      },
    };
    const previousViews = this.resourceViews;
    if (previousViews?.isForContext(projectOptions)) return previousViews;

    const replacementViews = traceStartupStep('resources.acquire_view', () => {
      const service = this.resourceService;
      const user = service.getUserResource();
      const project = service.getProjectResource(projectOptions);
      return new SessionResourceViews(
        user,
        project,
        this.loadSkillsFromAgentsDirectory,
        allowedSources?.includes('user') ?? true,
        new StartupDiagnostics(
          this.getSessionId(),
          this.getTargetDir(),
          this.startupPhaseObserver,
        ),
      );
    });

    for (const unsubscribe of this.skillResourceUnsubscribes.splice(0)) {
      unsubscribe();
    }
    this.resourceViews = replacementViews;
    if (previousViews) {
      void previousViews.release().catch((error) => {
        runLogger.error(
          `[Config] Failed to release previous resource context: ${getErrorMessage(error)}`,
        );
      });
    }
    this.outputStyleResourceInitialization = undefined;
    this.outputStyleResourceWorkingDir = undefined;
    this.sessionOutputStyles = undefined;

    void replacementViews.watcherReady.catch((error) => {
      runLogger.warn(
        '[Config] Resource watcher startup degraded; continuing with initial snapshots',
        {
          sessionId: this.getSessionId(),
          pid: process.pid,
          code: (error as NodeJS.ErrnoException)?.code,
          error: getErrorMessage(error),
        },
      );
    });

    this.initialResourceProjectConfigDir = this.storage.getConfigDir();
    this.skillResourceUnsubscribes.push(
      replacementViews.skills.onDidChange((events, snapshot) =>
        this.applyChangedSkillResource(events, {
          skills: snapshot.discoveredSkills,
          loadErrors: snapshot.loadErrors,
        }).catch((error) => {
          // Explicit reloads propagate failures; file events only log. （明示的な再読込では失敗を呼び出し元に伝播し、ファイル変更イベントの場合はログに出すだけ）
          if (!events?.length) throw error;
          runLogger.error(
            `[Config] Failed to apply changed Skill resource snapshot: ${getErrorMessage(error)}`,
          );
        }),
      ),
    );
    return replacementViews;
  }

  private async initializeResources(): Promise<void> {
    const diagnostics = new StartupDiagnostics(
      this.getSessionId(),
      this.getTargetDir(),
      this.startupPhaseObserver,
    );
    const views = this.getOrCreateResourceViews();
    const startedAt = Date.now();
    await diagnostics.phase('resources.ready', () => views.ready);
    this.skillResourceSnapshot = this.readSkillResourceSnapshot();
    const projectRoot = this.getSessionArtifactProjectRoot();
    if (
      !this.outputStyleResourceInitialization &&
      this.initialResourceProjectConfigDir !== undefined &&
      path.resolve(this.initialResourceProjectConfigDir) ===
        path.resolve(projectRoot, CONFIG_DIR)
    ) {
      // The initial snapshot already read this directory. Worktree/original
      // project mismatches still use the explicit reload path below.
      // 初期スナップショットで既にこのディレクトリは読み込み済み。worktree と元のプロジェクトが食い違う場合は、引き続き下の明示的な再読込経路を使う。
      this.outputStyleResourceWorkingDir = projectRoot;
      this.outputStyleResourceInitialization = views.ready;
    }
    runLogger.log('[Config] Initial resource snapshot completed', {
      sessionId: this.getSessionId(),
      pid: process.pid,
      durationMs: Date.now() - startedAt,
    });
  }

  private readSkillResourceSnapshot(): SkillResourceProjection {
    return {
      skills: this.resourceViews?.skills.getAllDiscoveredSkills() ?? [],
      loadErrors: this.resourceViews?.skills.getLoadErrors() ?? [],
    };
  }

  private async applyChangedSkillResource(
    events: readonly ResourceChangeEvent[] | undefined,
    candidate: SkillResourceProjection,
  ): Promise<void> {
    const changeId = ++this.skillResourceChangeId;
    // Explicit reloads retain their existing behavior; only file changes run
    // the session's current hooks, including hooks registered after startup.
    // 明示的な再読込は従来どおりの挙動。ファイル変更時だけ、起動後に登録されたフックを含む、セッションの現在のフックを実行する。
    if (events?.length) {
      try {
        const result = await this.getHookSystem()?.fireConfigChangeEvent(
          'skills',
          events[0].path,
        );
        if (result && hasBlockingResult(result)) return;
      } catch (error) {
        runLogger.error(
          `[Config] ConfigChange hook failed before Skill resource reload: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    // Resource watching starts before the CLI's initial SkillManager
    // projection is complete. Defer change application until that first
    // projection settles so an older initial discovery cannot overwrite a
    // newer resource Skill snapshot.
    // リソースの監視は、CLI による最初の SkillManager への反映が終わる前に始まる。最初の反映が落ち着くまで変更の適用を
    // 遅らせ、古い初期探索結果が新しいリソースのスキルスナップショットを上書きしないようにする。
    await this.initialSkillsInitializationPromise?.catch(() => undefined);
    // An explicit reload or a newer accepted notification wins over a slow hook. （明示的な再読込や、より新しく受理された通知があれば、遅いフックより優先する）
    if (!this.resourceProject || changeId < this.appliedSkillResourceChangeId)
      return;
    this.appliedSkillResourceChangeId = changeId;
    this.skillResourceSnapshot = candidate;
    await this.reloadSkillsFromResourceSnapshot();
  }

  /**
   * Resolves the session agent from the registry and applies its model and
   * tool restrictions to the main session.  The system prompt is applied
   * lazily in PromptProvider via `getSessionAgentDefinition()`.
   *
   * Public and idempotent: `Config.initialize()` calls this once at the end
   * of startup, but SDK-injected agents arrive later via the `initialize`
   * control request (see headlessSession's `maybeRegisterSdkAgents`). When
   * `--agent <name>` points at an SDK-injected agent, the first call is a
   * no-op and the SDK-side registration path re-invokes this method. The
   * Concurrent callers await the same application. Only a completed application
   * publishes `sessionAgentDefinition`; a failure remains retryable.
   *
   * 日本語
   * レジストリからセッションエージェントを解決し、そのモデルとツール制限をメインセッションに適用する。
   * システムプロンプトは PromptProvider で `getSessionAgentDefinition()` を通じて遅延適用される。
   *
   * public かつ冪等（何度呼んでも結果が同じ）: `Config.initialize()` は起動の最後に 1 回呼ぶが、SDK が注入する
   * エージェントは後から `initialize` 制御リクエスト経由で届く（headlessSession の `maybeRegisterSdkAgents` を参照）。
   * `--agent <name>` が SDK 注入のエージェントを指す場合、最初の呼び出しは何もせず、SDK 側の登録処理がこのメソッドを再度呼ぶ。
   * 並行して呼んだ側は同じ適用処理を待つ。`sessionAgentDefinition` が公開されるのは適用が完了した場合のみで、失敗時は再試行できる。
   * 【注意: 実装との差異】英語原文の「The」の直後で文が途切れている（書きかけの文が残っている）。内容上の矛盾はない。
   */
  async applySessionAgent(): Promise<void> {
    if (!this.sessionAgent) return;
    if (this.sessionAgentDefinition) return; // idempotent: already applied （冪等: 適用済み）
    if (this.sessionAgentApplication) return this.sessionAgentApplication;

    const definition = this.agentRegistry.getDefinition(this.sessionAgent);
    if (!definition) {
      runLogger.debug(
        `Warning: session agent "${this.sessionAgent}" not found in agent registry. Ignoring.`,
      );
      return;
    }

    const application = this.applySessionAgentDefinition(definition);
    this.sessionAgentApplication = application;
    try {
      await application;
    } finally {
      this.sessionAgentApplication = undefined;
    }
  }

  private async applySessionAgentDefinition(
    definition: AgentDefinition,
  ): Promise<void> {
    // Apply the agent's model if specified and not "inherit". （エージェントにモデルが指定されていて "inherit"（親を継承）でなければ、そのモデルを適用する）
    if (definition.kind === 'local') {
      const agentModel = definition.modelConfig?.model?.trim();
      if (agentModel && agentModel !== 'inherit') {
        const resolved = await resolveConfiguredAgentModel(
          this.getModelProviderManager(),
          agentModel,
        );
        if (!(await this.setModel(resolved?.key ?? agentModel, true))) {
          throw new Error(
            `Could not apply model "${agentModel}" for session agent "${this.sessionAgent}".`,
          );
        }
        runLogger.debug(`Session agent model override: ${agentModel}`);
      }

      // Apply tool allow/deny lists to the main tool registry. （メインのツールレジストリにツールの許可/拒否リストを適用する）
      const agentTool = this._toolRegistry.getTool(AGENT_TOOL_NAME);
      const typedAgentTool =
        agentTool instanceof AgentTool ? agentTool : undefined;

      if (definition.disallowedTools && definition.disallowedTools.length > 0) {
        applyDisallowedTools(
          definition.disallowedTools,
          (name) => this._toolRegistry.unregisterTool(name),
          typedAgentTool
            ? (name) => typedAgentTool.disableAgentType(name)
            : undefined,
        );
        runLogger.debug(
          `Session agent disallowed tools: ${definition.disallowedTools.join(', ')}`,
        );
      }

      if (
        definition.toolConfig?.tools &&
        definition.toolConfig.tools.length > 0
      ) {
        // Build the allowed set and collect Agent(name) types in a single pass. （許可セットの構築と Agent(name) 形式の種別収集を 1 回のループで行う）
        const allowed = new Set<string>();
        const agentTypeNames = new Set<string>();

        for (const toolRef of definition.toolConfig.tools) {
          if (typeof toolRef !== 'string') continue;
          const trimmed = toolRef.trim();
          const agentNames = parseAgentToolExpression(trimmed);
          if (agentNames) {
            allowed.add(AGENT_TOOL_NAME);
            for (const n of agentNames) {
              allowed.add(n);
              agentTypeNames.add(n);
            }
          } else {
            allowed.add(trimmed);
          }
        }

        // A wildcard means "all tools" — skip filtering. （ワイルドカードは「全ツール」を意味するので絞り込みを省略する）
        if (!allowed.has('*')) {
          const allNames = this._toolRegistry.getAllToolNames();
          for (const name of allNames) {
            const tool = this._toolRegistry.getKnownTool(name);
            if (tool ? !isKeptByAllowList(tool, allowed) : !allowed.has(name)) {
              this._toolRegistry.unregisterTool(name);
            }
          }
          runLogger.debug(
            `Session agent allowed tools: ${[...allowed].join(', ')}`,
          );
        }

        if (agentTypeNames.size > 0 && typedAgentTool) {
          typedAgentTool.setAllowedAgentTypes(agentTypeNames);
        }
      }
    }
    this.sessionAgentDefinition = definition;
    runLogger.debug(
      `Session agent "${this.sessionAgent}" resolved (kind: ${definition.kind}).`,
    );
  }

  // 【補足】refreshAuth: 認証方式が決まった/切り替わったときに呼ばれ、ContentGeneratorConfig（認証スナップショット）を作り直す。
  // QODER_BROWSER から別方式へ切り替えた場合は、会話履歴から思考（thought）部分を除去する（別プロバイダーへ
  // 送れない形式の内容が残らないようにするため【推測】）。
  async refreshAuth(
    authMethod: AuthType,
    _apiKey?: string,
    baseUrl?: string,
    customHeaders?: Record<string, string>,
    _options?: { skipModelsAwait?: boolean },
  ) {
    const previousAuthType = this.contentGeneratorConfig?.authType;

    // Reset availability service when switching auth （認証方式を切り替えるときはモデル可用性サービスをリセットする）
    this.modelAvailabilityService.reset();

    // Clear stale authType during the transition. （切り替え中は古い authType をクリアしておく）
    if (this.contentGeneratorConfig) {
      this.contentGeneratorConfig.authType = undefined;
    }

    const newContentGeneratorConfig = createContentGeneratorConfig(
      this,
      authMethod,
      baseUrl,
      customHeaders,
    );
    // Only assign to instance properties after successful initialization （初期化が成功した後でのみインスタンスのプロパティに代入する）
    this.contentGeneratorConfig = newContentGeneratorConfig;

    if (
      previousAuthType === AuthType.QODER_BROWSER &&
      this.sessionRuntimeBinding
    ) {
      this.stripThoughtsFromConversationHistory();
    }

    const authType = this.contentGeneratorConfig.authType;
    if (
      !this.fakeResponses &&
      (authType === AuthType.QODER_BROWSER || authType === AuthType.QODER_PAT)
    ) {
      this.setHasAccessToPreviewModel(true);
    }
  }

  private getAvailableModelsErrorHint(models: readonly Model[]): string {
    const visibleModels = models.filter((model) => model.enabled !== false);
    const modelNames = Array.from(
      new Set(
        visibleModels.map((model) => model.displayName.trim() || model.key),
      ),
    );

    if (modelNames.length === 0) return '';

    return [
      '',
      'Available models:',
      ...modelNames.map((modelName) => `  - ${modelName}`),
    ].join('\n');
  }

  private getInvalidModelErrorMessage(
    model: string,
    models: readonly Model[],
  ): string {
    const availableModelsHint = this.getAvailableModelsErrorHint(models);
    const availableModelsSuffix = availableModelsHint
      ? `${availableModelsHint}\n`
      : ' ';
    return (
      `Invalid model "${model}".${availableModelsSuffix}` +
      'Use /model to see available models.'
    );
  }

  /**
   * Degrades the session to the server default model after the listed
   * models confirmed the configured model no longer exists.
   *
   * Preserving an unroutable key would make every request fail with
   * ModelNotFoundError, so this keeps the session usable and tells the user how
   * to pick a different model. `settings.json` is deliberately not rewritten:
   * the miss may be a transient listing gap and the saved preference should
   * survive it. Direct-connection and Custom Provider models are intentionally not
   * eligible because an automatic fallback must not cross provider boundaries.
   *
   * 日本語
   * モデル一覧によって、設定済みのモデルがもう存在しないことが確認された後で、セッションをサーバーの既定モデルへ格下げする。
   *
   * ルーティングできないキーを保持し続けると全リクエストが ModelNotFoundError で失敗するので、セッションを使える状態に保ち、
   * 別のモデルの選び方をユーザーに伝える。`settings.json` はあえて書き換えない: 一覧からの欠落は一時的なものかもしれず、
   * 保存済みの好みはそれを乗り越えて残るべきだから。直接接続モデルと Custom Provider モデルは意図的に対象外にしている。
   * 自動フォールバックがプロバイダーの境界をまたいではならないため。
   */
  private async fallBackToListedDefaultModel(
    models: readonly Model[],
    unavailableModel = this.getModel(),
  ): Promise<void> {
    const defaultKey = models.find(
      (model) => model.isDefault === true && model.enabled !== false,
    )?.key;

    if (!defaultKey || defaultKey === unavailableModel) {
      runLogger.warn(
        `[config] Model "${unavailableModel}" not found in listed models and no server default model is available; keeping the configured model rather than switching providers automatically.`,
      );
      coreEvents.emitFeedback(
        'warning',
        `Model "${unavailableModel}" is not available right now, and no default model can be selected. Use /model to choose another model.`,
      );
      return;
    }

    // Reuse the normal session-only switch path so observers update the TUI
    // immediately and the fallback model's preferences are restored without
    // rewriting the user's saved model choice.
    // 通常の session-only 切替経路を再利用する。これにより監視側（observer）が TUI を即座に更新し、フォールバック先モデルの
    // 設定も復元され、ユーザーが保存したモデル選択は書き換えずに済む。
    if (!(await this.setModel(defaultKey, true))) return;
    runLogger.warn(
      `[config] Model "${unavailableModel}" is not in the listed models; falling back to default model "${defaultKey}" for this session.`,
    );
    coreEvents.emitFeedback(
      'warning',
      `Model "${unavailableModel}" is not available right now; using "${defaultKey}" instead. Use /model to choose another model.`,
    );
  }

  /**
   * Reconcile the saved/CLI-supplied model against the listed models:
   * canonical keys take precedence; startup names resolve to a unique model key.
   * 空模型使用目录默认模型；显式 CLI 模型不存在时，按选项报错、回退或延迟校验。
   * 回退直接切换会话模型 key，不依赖 auto 是否已列出或其 provider 归属。
   * SDK model-policy 会话可延迟校验，等待 policy-selected provider 加载。
   *
   * A saved server model that is missing from an already-trustworthy listing
   * degrades to the listed default instead of being preserved, because the
   * routing layer would otherwise reject every request for it.
   *
   * 日本語
   * 保存済み/CLI 指定のモデルを、一覧（listed）のモデルと照合して確定させる:
   * 正規キー（canonical key）が優先され、起動時に指定された名前は一意なモデルキーへ解決する。
   * モデルが空ならカタログの既定モデルを使う。明示的な CLI 指定モデルが存在しない場合は、オプションに従ってエラー・フォールバック・検証の延期のいずれかを行う。
   * フォールバックはセッションのモデルキーを直接切り替え、auto が一覧に載っているかや、その provider の帰属には依存しない。
   * SDK の model-policy セッションは、policy が選んだ provider の読み込みを待つため検証を延期できる。
   *
   * 既に信頼できる一覧にサーバーモデルが見当たらない場合は、保持せずに一覧の既定モデルへ格下げする。
   * そうしないとルーティング層がそのモデル宛のリクエストをすべて拒否してしまうため。
   * 【補足】呼び出し元は主に認証完了後の CLI 側（起動処理）。listModels() の await 中に別の切替が起きた場合は、
   * revision / 現在キー / identity を比較して古い結果を捨てる（楽観的な競合検出）。
   */
  async reconcileModelWithListedModels(options?: {
    modelsWereAwaited?: boolean;
    onInvalidCliModel?: 'throw' | 'fallback' | 'defer';
  }): Promise<void> {
    const manager = this.modelProviderManager;
    const currentKey = this.getModel();
    const revision = this.modelSelectionRevision;
    const modelKey =
      revision === 0 ? this.modelInput.value || currentKey : currentKey;
    const isCliModel =
      this.modelInput.source === 'cli' && Boolean(this.modelInput.value);
    const identity = this.getModelRequestIdentity();
    const sessionId = this.getSessionId();
    const models = await manager.listModels();
    if (
      revision !== this.modelSelectionRevision ||
      this.getModel() !== currentKey ||
      identity !== this.getModelRequestIdentity()
    )
      return;
    this.dropContextWindowsWhenDisabled(models);
    const hasListedModels = models.length > 0;
    const modelsWereAwaited = options?.modelsWereAwaited ?? true;
    const onInvalidCliModel = options?.onInvalidCliModel ?? 'fallback';

    if (modelKey) {
      let entry: Model | undefined;
      let accessDenied = false;
      try {
        entry = await manager.getModel(modelKey);
      } catch (error) {
        // An unrelated provider may require login while a listed Custom model
        // still resolves through the existing startup display-name path.
        // 無関係なプロバイダーがログインを要求していても、一覧にある Custom モデルは既存の起動時表示名による解決経路で解決できる場合がある。
        const match =
          revision === 0
            ? resolveModelName(models, modelKey.trim())
            : undefined;
        if (error instanceof CustomProviderAccessError) {
          accessDenied = true;
        } else if (
          !(error instanceof FatalAuthenticationError) ||
          (!match?.model && !match?.ambiguous)
        )
          throw error;
      }
      if (
        revision !== this.modelSelectionRevision ||
        this.getModel() !== currentKey ||
        identity !== this.getModelRequestIdentity()
      )
        return;
      // CLI 与 settings 的启动输入均兼容展示名；成功后只使用 canonical key。 （CLI と settings の起動時入力はどちらも表示名を受け付ける。解決に成功した後は canonical key だけを使う）
      if (!entry && revision === 0) {
        const match = resolveModelName(models, modelKey.trim());
        if (match.ambiguous) {
          if (!modelsWereAwaited) return;
          throw new FatalInputError(
            `Ambiguous model "${modelKey}". Specify a model key: ${match.ambiguous.map((model) => model.key).join(', ')}.`,
          );
        }
        entry = match.model;
        // 缓存目录可能只有 auto；保留原始输入，等待完整目录后再校验或回退。 （キャッシュ済みのカタログには auto しか無い場合がある。元の入力を残し、完全なカタログが揃ってから検証またはフォールバックする）
        if (!entry && !modelsWereAwaited) return;
      }
      // Names and keys, including a saved model, must use the same access
      // decision. Keep provisional startup and SDK policy validation deferred.
      // 名前でもキーでも（保存済みモデルを含めて）、同じアクセス判定を使わなければならない。暫定的な起動時の検証と SDK ポリシーの検証は延期したままにする。
      if (
        this.isConfiguredCustomProviderModelKey(entry?.key ?? modelKey, entry)
      ) {
        if (
          (!modelsWereAwaited || onInvalidCliModel === 'defer') &&
          !this.canUseCustomProviders()
        )
          return;
        await this.waitForCustomProviderAccess({ identity });
        if (
          revision !== this.modelSelectionRevision ||
          this.getModel() !== currentKey ||
          identity !== this.getModelRequestIdentity() ||
          sessionId !== this.getSessionId()
        )
          return;
      }
      if (entry) {
        manager.setMainModel(entry);
        this._activeModel = entry.key;
        if (revision === 0) this.modelSelectionRevision++;
        if (entry.key !== modelKey) {
          runLogger.debug(
            `[config] Normalized model key "${modelKey}" → "${entry.key}"`,
          );
        }
      } else if (onInvalidCliModel === 'defer') {
        // SDK 控制会话允许空模型清单及暂时失效的已保存模型，交给推理路由校验。 （SDK 制御セッションでは、空のモデル一覧や一時的に無効な保存済みモデルを許容し、推論ルーティング側の検証に任せる）
        return;
      } else if (accessDenied && !isCliModel) {
        runLogger.warn(
          `[config] Model "${modelKey}" is not allowed for the current account; falling back to the listed default for this session.`,
        );
        await this.fallBackToListedDefaultModel(models, modelKey);
      } else if (isCliModel) {
        // 非阻塞目录可能只有缓存中的 auto，保留输入等待首轮权威校正。 （ノンブロッキングのカタログにはキャッシュ済みの auto しか無い可能性がある。入力を残して、最初の権威ある照合を待つ）
        if (!modelsWereAwaited) return;
        if (onInvalidCliModel === 'throw') {
          throw new FatalInputError(
            this.getInvalidModelErrorMessage(modelKey, models),
          );
        }
        if (!(await this.setModel('auto', true))) return;
        runLogger.warn(
          `[config] Model "${modelKey}" is not in the listed models; falling back to auto for this session.`,
        );
        coreEvents.emitFeedback(
          'warning',
          `Model "${modelKey}" is not available right now; using "auto" instead. Use /model to choose another model.`,
        );
      } else {
        const authType = this.contentGeneratorConfig?.authType;
        const canPreserveForFirstPartyBackend =
          (authType === AuthType.QODER_BROWSER ||
            authType === AuthType.QODER_PAT) &&
          this.hasAccessToPreviewModel === true;

        if (canPreserveForFirstPartyBackend) {
          // A non-empty listed snapshot came from the providers themselves,
          // so a miss there is the same miss inference selection will hit.
          // 空でない一覧スナップショットはプロバイダー自身から来たものなので、そこで見つからないなら推論時のモデル選択でも同じく見つからない。
          if (hasListedModels) {
            // The listing is loaded and confirms the saved model is gone
            // (removed, disabled, or temporarily invisible). Preserving it
            // would make every request fail in routing with no way out except
            // editing settings, so degrade to the listed default for this
            // session instead. The saved preference is intentionally left
            // untouched so a transient listing gap does not silently discard
            // the user's model choice.
            // 一覧は読み込み済みで、保存済みモデルが無くなった（削除・無効化・一時的に非表示）ことが確認された。
            // これを保持すると、設定を手で編集する以外に抜け道がないまま全リクエストがルーティングで失敗するので、
            // このセッションでは一覧の既定モデルに格下げする。一時的な一覧の欠落でユーザーのモデル選択が黙って失われないよう、
            // 保存済みの設定は意図的に触らない。
            await this.fallBackToListedDefaultModel(models);
          } else {
            runLogger.warn(
              `[config] Model "${modelKey}" not found in listed models; preserving saved model for backend validation.`,
            );
          }
        } else if (modelsWereAwaited || hasListedModels) {
          // Model saved in settings is no longer available (removed from
          // the server model list or a direct-connection entry failed to load). Surface the same
          // actionable hint used for invalid CLI-supplied models.
          // 設定に保存されたモデルがもう利用できない（サーバーのモデル一覧から削除された、または直接接続エントリの読み込みに失敗した）。
          // CLI で不正なモデルが指定された場合と同じ、対処方法つきのヒントを示す。
          throw new FatalInputError(
            this.getInvalidModelErrorMessage(modelKey, models),
          );
        } else {
          runLogger.warn(
            `[config] Model "${modelKey}" not found in listed models; passing through to backend for validation.`,
          );
        }
      }
    } else {
      const fallback = models.find(
        (model) => model.isDefault === true && model.enabled !== false,
      );
      if (fallback) {
        manager.setMainModel(fallback);
        this._activeModel = fallback.key;
        if (revision === 0) this.modelSelectionRevision++;
      }
    }

    // 校正后的主模型同步启动参数；已存偏好若与新目录不符，由 select 按能力修正。 （照合後のメインモデルに起動引数を同期する。保存済み設定が新しいカタログと合わない場合は、select が能力に応じて補正する）
    const listed = models.find((model) => model.key === this.getModel());
    if (listed) this.anchorMainModel(listed);
  }

  get promptId(): string {
    return this._sessionId;
  }

  getConversationMessages(): readonly Message[] {
    if (this.getConversationMessagesOverride) {
      return this.getConversationMessagesOverride();
    }
    runLogger.warn(
      '[Config] getConversationMessages called before session binding registered; returning empty history.',
    );
    return [];
  }

  stripThoughtsFromConversationHistory(): void {
    if (this.sessionRuntimeBinding?.stripThoughtsFromConversationHistory) {
      this.sessionRuntimeBinding.stripThoughtsFromConversationHistory();
    }
  }

  /**
   * @deprecated Do not access directly on Config.
   * Use the injected AgentLoopContext instead.
   *
   * 日本語
   * 非推奨: Config から直接アクセスしないこと。注入された AgentLoopContext を使う。
   */
  get toolRegistry(): ToolRegistry {
    return this._toolRegistry;
  }

  /**
   * @deprecated Do not access directly on Config.
   * Use the injected AgentLoopContext instead.
   *
   * 日本語
   * 非推奨: Config から直接アクセスしないこと。注入された AgentLoopContext を使う。
   */
  /**
   * @deprecated Do not access directly on Config.
   * Use the injected AgentLoopContext instead.
   *
   * 日本語
   * 非推奨: Config から直接アクセスしないこと。注入された AgentLoopContext を使う。
   * 【補足】直前に同じ JSDoc が 2 つ重複しているが、動作には影響しない。
   */
  get toolCallSnapshots(): ToolCallSnapshotStore {
    return this._toolCallSnapshots;
  }

  /** Session-level tool executor shared by every agent in this session. （このセッションのすべてのエージェントが共有する、セッション単位のツール実行器）【補足】`??=` は「未設定（null/undefined）のときだけ代入する」演算子で、遅延初期化に使っている */
  getToolExecutor(): ToolExecutor {
    return (this._toolExecutor ??= new StreamingToolExecutor());
  }

  /** Releases the session executor and the root registry's MCP subscription. （セッションの実行器と、ルートレジストリの MCP 購読を解放する） */
  disposeToolExecution(): void {
    this._toolExecutor?.dispose();
    this._toolExecutor = undefined;
    this._toolRegistry?.dispose();
  }

  // ── Fork subagent context accessors ──────────────────────────────────────
  // These are optional on AgentLoopContext and wired at runtime by QueryEngine.
  // ── fork サブエージェント用のコンテキストアクセサ ──
  // これらは AgentLoopContext 上ではオプショナルで、実行時に QueryEngine が設定する。
  // 【補足】fork サブエージェント = 親会話の状態を引き継いで分岐するサブエージェント。親と同じプロンプトを
  // バイト単位で再現することで、LLM プロバイダー側のプロンプトキャッシュを共有しコストと遅延を減らす。

  /** Returns the current conversation history. Set by the active session owner. （現在の会話履歴を返す。アクティブなセッションの所有者が設定する） */
  getConversationMessagesOverride?: () => readonly Message[];

  /**
   * Returns the parent's system prompt blocks. Derived from
   * `getPromptBuildResult` by `registerForkContextAccessors`.
   *
   * 日本語
   * 親のシステムプロンプトのブロックを返す。`registerForkContextAccessors` によって `getPromptBuildResult` から導出される。
   */
  getSystemPrompt?: () => SystemPrompt | undefined;

  /** Returns the parent's last prompt build result. Set by QueryEngine. （親の直近のプロンプト構築結果を返す。QueryEngine が設定する） */
  getPromptBuildResult?: () =>
    | import('../prompts/types.js').PromptBuildResult
    | undefined;

  /** The request snapshot owns inherited schemas; registries only build new requests. （継承されるスキーマはリクエストスナップショットが所有する。レジストリは新規リクエストを組み立てるだけ） */
  getParentToolSchemas = ():
    | import('../core/cache-safe-query-snapshot.js').CacheSafeQuerySnapshot['toolSchemas']
    | undefined => this.getCacheSafeQuerySnapshot?.()?.toolSchemas;

  /** Returns the parent's last cache-safe model request snapshot. Set by QueryEngine. （親の直近の、キャッシュ安全なモデルリクエストのスナップショットを返す。QueryEngine が設定する） */
  getCacheSafeQuerySnapshot?:
    | (() =>
        | import('../core/cache-safe-query-snapshot.js').CacheSafeQuerySnapshot
        | null)
    | undefined;

  /**
   * Registers fork context accessors. Called by QueryEngine once per session.
   * These enable the fork subagent path to access parent state for
   * byte-identical prompt-cache sharing.
   *
   * 日本語
   * fork 用コンテキストアクセサを登録する。QueryEngine がセッションごとに 1 回呼ぶ。
   * これにより fork サブエージェントの経路から親の状態にアクセスでき、バイト単位で同一のプロンプトキャッシュを共有できる。
   */
  registerForkContextAccessors(
    accessors:
      | {
          getConversationMessages: () => readonly Message[];
          /**
           * Single source of truth for the parent prompt: the blocks are
           * derived from it, so the two accessors cannot report different
           * prompts.
           *
           * 日本語
           * 親プロンプトの唯一の情報源（single source of truth）。ブロックはここから導出されるので、
           * 2 つのアクセサが異なるプロンプトを報告することはない。
           */
          getPromptBuildResult: () =>
            | import('../prompts/types.js').PromptBuildResult
            | undefined;
          getCacheSafeQuerySnapshot?: () =>
            | import('../core/cache-safe-query-snapshot.js').CacheSafeQuerySnapshot
            | null;
        }
      | undefined,
  ): void {
    this.getConversationMessagesOverride = accessors?.getConversationMessages;
    const getPromptBuildResult = accessors?.getPromptBuildResult;
    this.getPromptBuildResult = getPromptBuildResult;
    this.getSystemPrompt = getPromptBuildResult
      ? () => getPromptBuildResult()?.blocks
      : undefined;
    this.getCacheSafeQuerySnapshot = accessors?.getCacheSafeQuerySnapshot;
  }

  // 【補足】registerSessionRuntimeBinding: 会話ランタイム（SessionRuntimeBinding）を Config に結び付ける。
  // 以後のツール再構築・システムプロンプト再生成・worktree 状態の記録などはこのバインディング経由で行われる。
  registerSessionRuntimeBinding(
    binding: SessionRuntimeBinding | undefined,
  ): void {
    this.sessionRuntimeBinding = binding;
  }

  synchronizeWorktreeRuntimeState(
    state: TranscriptWorktreeSession | null,
  ): void {
    this.sessionRuntimeBinding?.synchronizeWorktreeRuntimeState?.(state);
  }

  getActiveConversation(): ActiveConversation | undefined {
    return this.sessionRuntimeBinding?.activeConversation;
  }

  /** Writer 就绪后显式调用，不在构造或 initialize 阶段切换工作目录。 （Writer（transcript の書き手）の準備ができた後に明示的に呼ぶ。構築時や initialize 段階では作業ディレクトリを切り替えない） */
  async enterWorktree(
    request: WorktreeEntryRequest,
    record?: Config['recordWorktreeState'],
  ) {
    return enterConfigWorktree(
      this,
      request,
      this.resolveWorktreeStateRecorder(record),
    );
  }

  async restoreWorktree(
    state: TranscriptWorktreeSession,
    record?: Config['recordWorktreeState'],
  ) {
    return restoreConfigWorktree(
      this,
      state,
      this.resolveWorktreeStateRecorder(record),
    );
  }

  private resolveWorktreeStateRecorder(
    record?: Config['recordWorktreeState'],
  ): Config['recordWorktreeState'] {
    if (!this.sessionPersistence) {
      throw new Error(
        'Worktree entry requires session persistence. Enable session persistence and retry.',
      );
    }
    if (record) return record;
    if (!this.sessionRuntimeBinding?.recordWorktreeState) {
      throw new Error(
        'Worktree state requires an active transcript writer and session persistence.',
      );
    }
    return (...args) => this.recordWorktreeState(...args);
  }

  async recordWorktreeState(
    state: TranscriptWorktreeSession | null,
    discardLegacyFileHistorySnapshots?: boolean,
  ): Promise<void> {
    if (
      !this.sessionPersistence ||
      !this.sessionRuntimeBinding?.recordWorktreeState
    ) {
      throw new Error(
        'Worktree state requires an active transcript writer and session persistence.',
      );
    }
    if (discardLegacyFileHistorySnapshots) {
      await this.sessionRuntimeBinding.recordWorktreeState(state, true);
    } else {
      await this.sessionRuntimeBinding.recordWorktreeState(state);
    }
  }

  async persistSessionTitle(title: string): Promise<void> {
    const trimmed = title.trim();
    if (!trimmed) {
      return;
    }

    await this.sessionRuntimeBinding?.persistSessionTitle?.(trimmed);
  }

  /** 工作目录切换后刷新文件发现；项目资源继续绑定原项目，不在此重建。 （作業ディレクトリ切替後にファイル探索を更新する。プロジェクトのリソースは元のプロジェクトに紐付いたままで、ここでは再構築しない） */
  refreshRuntimeWorkspaceServices(): void {
    this.fileDiscoveryService = null;
  }

  getSessionId(): string {
    return this.promptId;
  }

  /**
   * 本会话的 cron / 定时器运行时：调度器生命周期、ScheduleWakeup 一次性定时器、
   * 非持久任务存储，以及 durable 任务的归属指纹。
   *
   * 所有定时器相关的能力都必须从这里进，不要绕过它去碰模块级状态——模块级的
   * 那些槽位已经删掉了，绕过它的调用点编译不过，这是有意为之。
   *
   * 日本語
   * このセッションの cron / タイマーのランタイム: スケジューラのライフサイクル、ScheduleWakeup の 1 回限りのタイマー、
   * 非永続タスクの保存先、および永続（durable）タスクの所有者フィンガープリントを扱う。
   *
   * タイマー関連の機能はすべてここを通すこと。ここを迂回してモジュールレベルの状態に触れてはならない。
   * モジュールレベルのスロットは既に削除済みで、迂回する呼び出し箇所はコンパイルが通らない。これは意図的な設計。
   */
  getCronManager(): CronManager {
    return this.cronManager;
  }

  async initializeAgentTeamSession(): Promise<string | undefined> {
    if (!isInProcessTeammateFeatureEnabled()) {
      return undefined;
    }
    if (this.agentTeamSessionsDisposed) {
      throw new Error('Cannot initialize an Agent Team after config disposal.');
    }

    const sessionId = this.getSessionId();
    const existing = this.agentTeamSessionInitializations.get(sessionId);
    if (existing) {
      return existing;
    }

    const teamName = deriveSessionTeamName(sessionId);
    const initialization = ensureAgentTeam({
      teamName,
      leadSessionId: sessionId,
    })
      .then(() => {
        this.ownedAgentTeamNames.add(teamName);
        return teamName;
      })
      .catch((error) => {
        this.agentTeamSessionInitializations.delete(sessionId);
        throw error;
      });
    this.agentTeamSessionInitializations.set(sessionId, initialization);
    return initialization;
  }

  async waitForAgentTeamSession(): Promise<string | undefined> {
    if (!isInProcessTeammateFeatureEnabled()) {
      return undefined;
    }
    const initialization = this.agentTeamSessionInitializations.get(
      this.getSessionId(),
    );
    if (!initialization) {
      throw new Error(
        'Agent Team session is not initialized. Initialize the config before spawning a teammate.',
      );
    }
    return initialization;
  }

  async cleanupAgentTeamSessions(): Promise<void> {
    if (this.agentTeamSessionsDisposed) {
      return;
    }
    this.agentTeamSessionsDisposed = true;

    await Promise.allSettled(this.agentTeamSessionInitializations.values());
    const teamNames = [...this.ownedAgentTeamNames];
    this.agentTeamSessionInitializations.clear();
    this.ownedAgentTeamNames.clear();
    await Promise.all(teamNames.map((teamName) => removeAgentTeam(teamName)));
  }

  getPromptAssembler(): SystemPromptAssembler | undefined {
    return this._promptAssembler;
  }

  setPromptAssembler(assembler: SystemPromptAssembler): void {
    this._promptAssembler = assembler;
  }

  getWorktreeSettings(): WorktreeSettings | undefined {
    return this.worktreeSettings;
  }

  setWorktreeSettings(settings: WorktreeSettings | undefined): void {
    this.worktreeSettings = settings;
  }

  getClientName(): string | undefined {
    return this.clientName;
  }

  getClientType(): string | undefined {
    return getClientMetadata().client_type;
  }

  setSessionId(sessionId: string): void {
    if (sessionId !== this._sessionId) void resetCodeModeSession(this);
    this._sessionId = sessionId;
    if (this.initialized && isInProcessTeammateFeatureEnabled()) {
      void this.initializeAgentTeamSession().catch((error) => {
        runLogger.error(
          `[Config] Failed to initialize Agent Team for session ${sessionId}:`,
          error,
        );
      });
    }
  }

  setFileHistoryManager(manager: FileHistoryManager | undefined): void {
    this.fileHistoryManager = manager;
  }

  getFileHistoryManager(): FileHistoryManager | undefined {
    return this.fileHistoryManager;
  }

  getTranscriptStore(): TranscriptStore {
    return this.transcriptStore;
  }

  getSessionPersistence(): boolean {
    return this.sessionPersistence;
  }

  async getFakeResponseStore(): Promise<FakeResponseStore | undefined> {
    if (!this.fakeResponses) {
      return undefined;
    }
    this.fakeResponseStorePromise ??= FakeResponseStore.fromFile(
      this.fakeResponses,
    );
    return this.fakeResponseStorePromise;
  }

  setTerminalBackground(terminalBackground: string | undefined): void {
    this.terminalBackground = terminalBackground;
  }

  getTerminalBackground(): string | undefined {
    return this.terminalBackground;
  }

  shouldLoadMemoryFromIncludeDirectories(): boolean {
    return this.loadMemoryFromIncludeDirectories;
  }

  getImportFormat(): 'tree' | 'flat' {
    return this.importFormat;
  }

  getDiscoveryMaxDirs(): number {
    return this.discoveryMaxDirs;
  }

  getContentGeneratorConfig(): ContentGeneratorConfig {
    return this.contentGeneratorConfig;
  }

  /** 主模型 key 的唯一真源是 manager 锚点；Config 不自持一份。 （メインモデルのキーの唯一の真の情報源は manager のアンカー。Config は自分ではコピーを持たない） */
  getModel(): string {
    return this.modelProviderManager.getMainModelKey();
  }

  /**
   * 窗口选择开关关闭时，会话内清除各模型已存的窗口偏好（不写盘），
   * 选模回落到模型默认窗口；开关打开后的新会话照常读取磁盘偏好。
   *
   * 日本語
   * ウィンドウ選択の機能スイッチがオフのときは、セッション内で各モデルの保存済みウィンドウ設定を消去する（ディスクには書かない）。
   * モデル選択はモデル既定のウィンドウに戻る。スイッチがオンになった後の新しいセッションでは、通常どおりディスクの設定を読む。
   */
  private dropContextWindowsWhenDisabled(models: readonly Model[]): void {
    if (isContextWindowConfigEnabled()) return;
    const manager = this.modelProviderManager;
    for (const model of models) {
      if (manager.getModelConfig(model)?.context?.contextWindow === undefined) {
        continue;
      }
      manager.setModelConfig(model, { context: { contextWindow: undefined } });
    }
  }

  /**
   * 锚定主模型。启动参数只在首次目录校正时写入，之后的锚定不再重放；
   * 命令行窗口例外：它是会话级默认值，目标模型没有显式窗口时继续补上。
   *
   * 日本語
   * メインモデルを確定（アンカー）させる。起動引数は最初のカタログ照合時にだけ書き込み、それ以降のアンカーでは再適用しない。
   * 例外はコマンドラインのウィンドウ指定: これはセッション単位の既定値なので、対象モデルに明示的なウィンドウが無ければ引き続き補う。
   */
  private anchorMainModel(main: Model): void {
    this.modelProviderManager.setMainModel(main);
    if (!this.launchModelConfigApplied) {
      this.launchModelConfigApplied = true;
      this.applyLaunchModelConfig(main);
    }
    this.applySessionContextWindowDefault(main);
  }

  private applyLaunchModelConfig(main: Model): void {
    const launch = this.launchModelConfig ?? {};
    let reasoning = launch.reasoning;
    // settings.ultracode 只在用户没有显式 effort 时生效：启动参数未给 effort，
    // 且该模型也没有已存 effort，才补 xhigh；已存 effort 视为显式选择，关闭 UltraCode。
    // settings.ultracode は、ユーザーが明示的な effort を持たない場合にだけ効く: 起動引数に effort が無く、
    // かつそのモデルにも保存済みの effort が無いときに限り xhigh を補う。保存済み effort は明示的な選択とみなし、UltraCode をオフにする。
    if (this.baseUltracode && !hasOwnField(reasoning, 'effort')) {
      if (
        this.modelProviderManager.getModelConfig(main)?.reasoning?.effort !==
        undefined
      ) {
        this.baseUltracode = false;
      } else {
        reasoning = { ...reasoning, effort: 'xhigh' };
      }
    }
    const patch = this.withoutUnsupportedModelConfig(main, {
      ...launch,
      ...(reasoning ? { reasoning } : {}),
    });
    if (
      patch.reasoning === undefined &&
      patch.context === undefined &&
      patch.sampling === undefined
    ) {
      return;
    }
    this.modelProviderManager.setModelConfig(main, patch);
  }

  /**
   * 命令行 `--context-window` 是会话级默认窗口：目标模型没有显式窗口时补上。
   * 用户或宿主在本会话显式设置过窗口后不再回填，显式选择优先。
   *
   * 日本語
   * コマンドラインの `--context-window` はセッション単位の既定ウィンドウ: 対象モデルに明示的なウィンドウが無ければ補う。
   * ユーザーやホストがこのセッション中に明示的にウィンドウを設定した後は補わない（明示的な選択を優先する）。
   */
  private applySessionContextWindowDefault(main: Model): void {
    if (this.contextWindowChosenInSession || !isContextWindowConfigEnabled()) {
      return;
    }
    const contextWindow = parseCliContextWindow(this.cliContextWindow);
    if (contextWindow === undefined) return;
    const manager = this.modelProviderManager;
    if (manager.getModelConfig(main)?.context?.contextWindow !== undefined) {
      return;
    }
    const patch = this.withoutUnsupportedModelConfig(main, {
      context: { contextWindow },
    });
    if (patch.context?.contextWindow === undefined) return;
    manager.setModelConfig(main, patch);
  }

  /** 记录一次显式窗口设置；命令行窗口随后不再回填。 （明示的なウィンドウ設定があったことを記録する。以後コマンドラインのウィンドウは補わない） */
  noteExplicitContextWindowChange(): void {
    this.contextWindowChosenInSession = true;
  }

  /** 逐字段剔除模型不支持的 effort / contextWindow，并告警说明被忽略的启动参数。 （モデルが対応していない effort / contextWindow をフィールドごとに取り除き、無視された起動引数について警告する） */
  private withoutUnsupportedModelConfig(
    model: Model,
    patch: ModelConfig,
  ): ModelConfig {
    let { reasoning, context } = patch;
    if (
      reasoning?.effort !== undefined &&
      findUnsupportedModelConfig(model, {
        reasoning: { effort: reasoning.effort },
      })
    ) {
      runLogger.warn(
        `[Config] Ignoring reasoning effort '${reasoning.effort}': unsupported by model '${model.key}'.`,
      );
      const { effort: _effort, ...rest } = reasoning;
      reasoning = rest;
    }
    if (
      context?.contextWindow !== undefined &&
      (!isContextWindowConfigEnabled() ||
        findUnsupportedModelConfig(model, {
          context: { contextWindow: context.contextWindow },
        }))
    ) {
      runLogger.warn(
        `[Config] Ignoring context window ${context.contextWindow}: unsupported by model '${model.key}'.`,
      );
      const { contextWindow: _contextWindow, ...rest } = context;
      context = rest;
    }
    const { reasoning: _reasoning, context: _context, ...rest } = patch;
    return {
      ...rest,
      ...(reasoning && Object.keys(reasoning).length > 0 ? { reasoning } : {}),
      ...(context && Object.keys(context).length > 0 ? { context } : {}),
    };
  }

  /** 会话恢复按输入来源判断覆盖优先级，不另存一份 CLI 模型值。 （セッション再開時は入力元で上書きの優先度を判断する。CLI のモデル値を別途保存はしない） */
  getCliModel(): string | undefined {
    return this.modelInput.source === 'cli' ? this.modelInput.value : undefined;
  }

  getCliReasoningEffort(): string | undefined {
    return this.cliReasoningEffort;
  }

  getCliContextWindow(): string | undefined {
    return this.cliContextWindow;
  }

  getUltracode(): boolean {
    return this.ultracodeOverride ?? this.baseUltracode;
  }

  setUltracode(enabled: boolean): void {
    this.ultracodeOverride = enabled;
  }

  clearUltracodeOverride(): void {
    this.ultracodeOverride = undefined;
  }

  getWorkflowKeywordTriggerEnabled(): boolean {
    return this.workflowKeywordTriggerEnabled;
  }

  isWorkflowToolAvailable(): boolean {
    const registry = this._toolRegistry as ToolRegistry | undefined;
    return registry ? registry.hasToolEnabled(WORKFLOW_TOOL_NAME) : true;
  }

  isUltracodeAvailable(listed: Model | undefined): boolean {
    return (
      this.isWorkflowToolAvailable() &&
      listed?.capabilities.reasoning.supportedEfforts.includes('xhigh') === true
    );
  }

  isUltracodeActive(listed: Model | undefined): boolean {
    return (
      this.getUltracode() &&
      this.isUltracodeAvailable(listed) &&
      listed !== undefined &&
      this.modelProviderManager.getModelConfig(listed)?.reasoning?.effort ===
        'xhigh'
    );
  }

  /** 已存的 contextWindow 偏好；功能开关关闭时视为未配置。 （保存済みの contextWindow 設定。機能スイッチがオフなら未設定とみなす） */
  private getConfiguredContextWindow(
    target: Model | undefined,
  ): number | undefined {
    if (!target || !isContextWindowConfigEnabled()) return undefined;
    return normalizeContextWindow(
      this.modelProviderManager.getModelConfig(target)?.context?.contextWindow,
    );
  }

  getEffectiveContextWindow(
    model: Model | undefined,
    modelKey: string = model?.key ?? this.getModel(),
  ): number {
    return this.resolveEffectiveContextWindow(
      model,
      this.getConfiguredContextWindow(model),
      modelKey,
    );
  }

  /**
   * Resolve the effective context window for `model` given an explicit
   * configured window, so callers that track their own window state (e.g. the
   * remote-controller proxy) can resolve against it consistently.
   *
   * 日本語
   * 明示的に設定されたウィンドウを前提として、`model` の有効なコンテキストウィンドウを解決する。
   * 自前でウィンドウ状態を管理している呼び出し側（例: リモートコントローラーのプロキシ）が、同じ規則で一貫して解決できるようにするため。
   */
  resolveEffectiveContextWindow(
    model: Model | undefined,
    configured: number | undefined = this.getConfiguredContextWindow(model),
    modelKey: string = model?.key ?? this.getModel(),
  ): number {
    const entry = this.getSessionModelCapabilities(modelKey, model);
    const capacity =
      entry?.kind === 'custom' ? entry.maxInputTokens : tokenLimit(model);
    if (!isContextWindowConfigEnabled()) return capacity;
    return resolveContextWindow(entry, configured, capacity);
  }

  /** 0 表示输入尚未应用；首次应用或会话切模后不再重放原始输入。 （0 は入力がまだ適用されていないことを示す。初回適用後やセッション内でのモデル切替後は、元の入力を再適用しない） */
  private modelSelectionRevision = 0;

  // 【補足】setModel: セッションのメインモデルを切り替える。主な呼び出し元は /model コマンドや TUI のモデル選択、
  // fallBackToListedDefaultModel()。第 2 引数が true なら session-only（settings.json に保存しない）。
  // カスタムプロバイダーのアクセス権を確認し、成功したら modelChanged イベントと、モデルごとの設定差分のイベントを発行する。
  async setModel(
    newModel: string,
    isTemporary: boolean = true,
  ): Promise<boolean> {
    const revision = ++this.modelSelectionRevision;
    const identity = this.getModelRequestIdentity();
    const sessionId = this.getSessionId();
    // 锚点写入前先取旧 key：切换事件的门闩按「切换前后是否同一模型」判定。 （アンカーに書き込む前に旧キーを取得しておく。切替イベントの発火条件は「切替前後で同じモデルか」で判定するため）
    const previousKey = this.getModel();
    const [listed, previousModel] = await Promise.all([
      this.modelProviderManager.getModel(newModel),
      this.modelProviderManager.getModel(previousKey).catch(() => undefined),
    ]);
    // Switching from the TUI must not bypass the startup permission decision
    // or persist a model the current account cannot use.
    // TUI からの切り替えでも、起動時の権限判定を迂回したり、現在のアカウントで使えないモデルを保存したりしてはならない。
    if (
      this.isConfiguredCustomProviderModelKey(listed?.key ?? newModel, listed)
    ) {
      await this.waitForCustomProviderAccess({ identity });
    }
    if (
      revision !== this.modelSelectionRevision ||
      identity !== this.getModelRequestIdentity() ||
      sessionId !== this.getSessionId()
    )
      return false;
    const previous = previousModel
      ? this.modelProviderManager.getModelConfig(previousModel)
      : undefined;
    if (listed) this.modelProviderManager.setMainModel(listed);
    else this.modelProviderManager.setMainModelKey(newModel);
    if (listed) this.applySessionContextWindowDefault(listed);
    if (previousKey !== newModel || this._activeModel !== newModel) {
      // When the user explicitly sets a model, that becomes the active model. （ユーザーが明示的にモデルを設定した場合は、それがアクティブモデルになる）
      this._activeModel = newModel;
      coreEvents.emitModelChanged(this.getSessionId(), newModel);
      // 偏好按模型存放在 provider，切换后只通知新旧模型偏好的差异。 （設定はモデルごとに provider 側に保存されているので、切替後は新旧モデルの設定の差分だけを通知する）
      this.emitModelConfigChanges(
        newModel,
        listed ? this.modelProviderManager.getModelConfig(listed) : undefined,
        previous,
      );
    }
    const saved = isTemporary || this.onModelChange?.(newModel) !== false;
    if (!isTemporary && saved) {
      this.lastAppliedSavedModel = this.loadedSettings.merged.model?.name;
    }
    this.modelAvailabilityService.reset();
    return saved;
  }

  /** 第一轮桥接：偏好变化沿用既有会话事件通知 UI / transcript / remote。 （第 1 段階の橋渡し: 設定の変化は既存のセッションイベントで UI / transcript / リモートへ通知する） */
  private emitModelConfigChanges(
    modelKey: string,
    next: ModelConfig | undefined,
    previous: ModelConfig | undefined,
  ): void {
    const effort = next?.reasoning?.effort;
    if (effort !== previous?.reasoning?.effort) {
      coreEvents.emitReasoningEffortChanged(
        this.getSessionId(),
        effort,
        modelKey,
      );
    }
    const contextWindow = next?.context?.contextWindow;
    if (contextWindow !== previous?.context?.contextWindow) {
      coreEvents.emitContextWindowChanged(
        this.getSessionId(),
        contextWindow,
        modelKey,
      );
    }
  }

  /**
   * Capability view of a session model: local custom-provider models first,
   * then the provider manager's listed snapshot.
   *
   * 日本語
   * セッションモデルの能力ビュー: ローカルのカスタムプロバイダーモデルを先に見て、次に provider manager の一覧スナップショットを見る。
   */
  private getSessionModelCapabilities(
    model: string,
    listed?: Model,
  ): SessionModelCapabilities | undefined {
    const direct = this.customProviderRegistry.getModelDescriptor(model);
    if (direct && this.isConfiguredCustomProviderModelKey(model, listed)) {
      const entry = customProviderModelCapabilities(direct);
      // Implicit models have no declared capacity; a larger configured window
      // is the user's own statement of what the endpoint accepts.
      // 暗黙的（implicit）なモデルには宣言された容量が無い。より大きなウィンドウが設定されていれば、それはエンドポイントが受け付けるサイズについてのユーザー自身の申告とみなす。
      const configured = direct.implicit
        ? this.getConfiguredContextWindow(listed)
        : undefined;
      if (configured !== undefined && configured > entry.maxInputTokens) {
        entry.maxInputTokens = configured;
      }
      return entry;
    }
    return listed ? listedModelCapabilities(listed) : undefined;
  }

  getAvailableContextWindows(model: Model | undefined): number[] {
    if (!isContextWindowConfigEnabled()) return [];
    const entry = this.getSessionModelCapabilities(
      model?.key ?? this.getModel(),
      model,
    );
    return getSupportedContextWindows(
      entry ?? { maxInputTokens: tokenLimit(model) },
    );
  }

  async activateFallbackMode(model: string): Promise<void> {
    if (!(await this.setModel(model, true))) return;
  }

  getActiveModel(): string {
    return this._activeModel || this.getModel();
  }

  setActiveModel(model: string): void {
    if (this._activeModel !== model) {
      this._activeModel = model;
    }
  }

  setFallbackModelHandler(handler: FallbackModelHandler): void {
    this.fallbackModelHandler = handler;
  }

  /** 最终选模后、提示词和工具声明生成前，执行所属产品的会话准备。 （最終的なモデル選択の後、プロンプトとツール宣言を生成する前に、所属する製品のセッション準備を実行する） */
  prepareMainModelRequest?: (
    selection: import('../provider/model/modelSelection.js').ModelSelection,
    signal: AbortSignal,
  ) => Promise<void>;

  // ── Pull-mode model policy（SDK headless 会话） ──
  // 独立辅助请求仍读取回调；query 通过 manager 内绑定的策略执行。
  // ── Pull 型のモデルポリシー（SDK headless セッション） ──
  // 独立した補助リクエストは引き続きコールバックを読む。query は manager 内に結び付けられたポリシーで実行される。
  private _getModelPolicy?: import('@qwen-code/core').GetModelPolicyCallback;

  setModelPolicyCallbacks(
    getModelPolicy:
      | import('@qwen-code/core').GetModelPolicyCallback
      | undefined,
  ): void {
    this._getModelPolicy = getModelPolicy;
    this.modelProviderManager.setSelectionPolicy(
      getModelPolicy ? createModelSelectionPolicy(getModelPolicy) : undefined,
    );
  }

  get getModelPolicy():
    | import('@qwen-code/core').GetModelPolicyCallback
    | undefined {
    return this._getModelPolicy;
  }

  private _queryEventRuntime?: QueryEventRuntime;

  set queryEventRuntime(runtime: QueryEventRuntime | undefined) {
    this._queryEventRuntime = runtime;
  }

  get queryEventRuntime(): QueryEventRuntime | undefined {
    return this._queryEventRuntime;
  }

  /**
   * Register a callback that validates settings file content before writes.
   * The callback receives the absolute file path and the proposed content,
   * and returns an error message string if validation fails, or null if OK.
   *
   * 日本語
   * 設定ファイルへの書き込み前に内容を検証するコールバックを登録する。
   * コールバックはファイルの絶対パスと書き込もうとしている内容を受け取り、検証失敗ならエラーメッセージ文字列、問題なければ null を返す。
   */
  setSettingsContentValidator(
    validator: (filePath: string, content: string) => string | null,
  ): void {
    this.settingsContentValidator = validator;
  }

  /**
   * Validate proposed content for a settings file.
   * Returns an error message if validation fails, null if OK or no validator set.
   *
   * 日本語
   * 設定ファイルに書き込もうとしている内容を検証する。
   * 検証失敗ならエラーメッセージを返し、問題なしかバリデータ未設定なら null を返す。
   */
  validateSettingsContent(filePath: string, content: string): string | null {
    return this.settingsContentValidator?.(filePath, content) ?? null;
  }

  resetTurn(): void {
    this.modelAvailabilityService.resetTurn();
  }

  setQuotaErrorOccurred(value: boolean): void {
    this.quotaErrorOccurred = value;
  }

  getQuotaErrorOccurred(): boolean {
    return this.quotaErrorOccurred;
  }

  private getQuotaField(
    field: 'remaining' | 'limit' | 'resetTime',
  ): number | string | undefined {
    if (
      this.getContentGeneratorConfig()?.authType === AuthType.QODER_BROWSER ||
      this.getContentGeneratorConfig()?.authType === AuthType.QODER_PAT
    ) {
      return undefined;
    }
    const primaryModel = this.getModel();
    return this.modelQuotas.get(primaryModel)?.[field];
  }

  getQuotaRemaining(): number | undefined {
    return this.getQuotaField('remaining') as number | undefined;
  }

  getQuotaLimit(): number | undefined {
    return this.getQuotaField('limit') as number | undefined;
  }

  getQuotaResetTime(): string | undefined {
    return this.getQuotaField('resetTime') as string | undefined;
  }

  getEmbeddingModel(): string {
    return this.embeddingModel;
  }

  getTargetDir(): string {
    return this.targetDir;
  }

  setTargetDir(dir: string): void {
    this.targetDir = path.resolve(dir);
  }

  getProjectRoot(): string {
    return this.targetDir;
  }

  /**
   * 会话归属的稳定项目目录。进入或退出 Worktree 只切换运行目录，主
   * JSONL、子会话记录和任务元数据始终归属进入前的项目目录，避免同一
   * 会话的持久化状态分散到多个目录。
   *
   * 日本語
   * セッションが属する安定したプロジェクトディレクトリ。Worktree への出入りでは実行ディレクトリだけが切り替わり、
   * メインの JSONL（会話記録）、子セッションの記録、タスクのメタデータは常に入る前のプロジェクトディレクトリに属する。
   * 同じセッションの永続化状態が複数のディレクトリに散らばらないようにするため。
   */
  getSessionArtifactProjectRoot(): string {
    return this.worktreeSettings?.originalCwd ?? this.targetDir;
  }

  getActiveSessionTranscriptPath(): string {
    return (
      this.sessionRuntimeBinding?.getTranscriptPath?.() ??
      getSessionTranscriptPath(
        this.getSessionArtifactProjectRoot(),
        this.getSessionId(),
      )
    );
  }

  getWorkspaceContext(): WorkspaceContext {
    return this.workspaceContext;
  }

  getAgentRegistry(): AgentRegistry {
    return this.agentRegistry;
  }

  /**
   * The session's user/project resource allowlist derived from
   * `allowedAgentSources`; undefined means no filtering.
   *
   * 日本語
   * `allowedAgentSources` から導出した、セッションのユーザー/プロジェクトのリソース許可リスト。undefined は絞り込みなしを意味する。
   */
  private getAllowedResourceSources(): Array<'user' | 'project'> | undefined {
    return this.allowedAgentSources?.filter(
      (source): source is 'user' | 'project' =>
        source === 'user' || source === 'project',
    );
  }

  /**
   * Full user/project discovery order from the latest committed snapshots.
   * The resource package no longer filters user/project sources, so the
   * session's allowlist is applied here.
   *
   * 日本語
   * 最新の確定済みスナップショットに基づく、ユーザー/プロジェクトの完全な探索順序。
   * リソースパッケージはもうユーザー/プロジェクトのソースを絞り込まないので、セッションの許可リストはここで適用する。
   */
  getResourceAgentDefinitions(): AgentResourceDefinition[] {
    const allowed = this.getAllowedResourceSources();
    const candidates =
      this.resourceViews?.agents.getAllDiscoveredAgents() ?? [];
    return allowed
      ? candidates.filter((agent) =>
          allowed.includes(agent.metadata.source as 'user' | 'project'),
        )
      : candidates;
  }

  getResourceAgentLoadErrors(): readonly AgentResourceLoadError[] {
    const allowed = this.getAllowedResourceSources();
    const errors = this.resourceViews?.agents.getLoadErrors() ?? [];
    return allowed
      ? errors.filter((error) =>
          allowed.includes(error.source as 'user' | 'project'),
        )
      : errors;
  }

  /** @deprecated Use toolRegistry getter （非推奨: toolRegistry ゲッターを使うこと） */
  getToolRegistry(): ToolRegistry {
    return this.toolRegistry;
  }

  getSkillManager(): SkillManager {
    return this.skillManager;
  }

  /**
   * Lazily create the manager; rebuild after a session switch (e.g. /clear)
   * so persistence follows the new session id.
   *
   * 日本語
   * マネージャーを遅延生成する。セッション切替（例: /clear）後は作り直し、永続化先が新しいセッション ID に追従するようにする。
   */
  getGoalManager(): GoalManager {
    if (!this.goalManager || this.goalManager.sessionId !== this._sessionId) {
      this.goalManager = GoalManager.create(
        new GoalStorage(Storage.getProjectStateDir(), this._sessionId),
        this._sessionId,
      );
    }
    return this.goalManager;
  }

  getSkillVisibilityOverrides(): Record<
    string,
    'on' | 'name-only' | 'user-invocable-only' | 'off'
  > {
    return this.skillVisibilityOverrides;
  }

  getSkillListingMaxDescChars(): number {
    return (
      this.skillListingMaxDescChars ?? DEFAULT_SKILL_LISTING_MAX_DESC_CHARS
    );
  }

  getSkillListingBudgetFraction(): number {
    return (
      this.skillListingBudgetFraction ?? DEFAULT_SKILL_LISTING_BUDGET_FRACTION
    );
  }

  getDebugMode(): boolean {
    return this.debugMode;
  }
  getQuestion(): string | undefined {
    return this.question;
  }

  /**
   * Returns the effective question with the session agent's initialPrompt
   * prepended (if applicable). Call after config.initialize() so the session
   * agent definition is resolved.
   *
   * 日本語
   * 有効な質問文を返す。該当する場合はセッションエージェントの initialPrompt を先頭に付ける。
   * セッションエージェント定義が解決済みになるよう、config.initialize() の後に呼ぶこと。
   */
  getEffectiveQuestion(): string | undefined {
    const question = this.question;
    const sessionAgentDef = this.getSessionAgentDefinition();
    if (sessionAgentDef?.kind === 'local' && sessionAgentDef.initialPrompt) {
      return question
        ? `${sessionAgentDef.initialPrompt}\n\n${question}`
        : sessionAgentDef.initialPrompt;
    }
    return question;
  }

  getHasAccessToPreviewModel(): boolean {
    return this.hasAccessToPreviewModel !== false;
  }

  setHasAccessToPreviewModel(hasAccess: boolean | null): void {
    this.hasAccessToPreviewModel = hasAccess;
  }

  getCoreTools(): string[] | undefined {
    return this.coreTools;
  }

  getMainAgentTools(): string[] | undefined {
    return this.mainAgentTools;
  }

  /**
   * All the excluded tools from static configuration, loaded extensions, or
   * other sources (like the Policy Engine).
   *
   * May change over time.
   *
   * 日本語
   * 静的設定・読み込んだ拡張・その他のソース（Policy Engine など）に由来する、除外されたツールすべて。
   *
   * 時間とともに変わりうる。
   */
  getExcludeTools(
    _toolMetadata?: Map<string, Record<string, unknown>>,
    allToolNames?: Set<string>,
  ): Set<string> | undefined {
    // Right now this is present for backward compatibility with settings.json exclude （現時点では settings.json の exclude との後方互換のために存在する）
    const excludeToolsSet = new Set([...(this.excludeTools ?? [])]);
    // Tool-wide deny rules hide the tool entirely, whichever source wrote them. （ツール全体に対する deny ルールは、どのソースが書いたものでもツールを完全に隠す）
    const denyRules = this.permission?.getRules().deny;
    if (denyRules) {
      for (const ruleList of Object.values(denyRules)) {
        for (const rule of ruleList) {
          // Tool-wide deny rules exclude the tool entirely. The parser treats
          // "Read", "Read()" and "Read(*)" alike, so all three must hide the
          // tool no matter which source (CLI flag or settings) supplied them.
          // Rules with args (e.g. "ShellTool(rm -rf)") are conditional
          // and should NOT exclude the tool entirely.
          // But Agent(name) expressions ARE type-based exclusions that need to
          // flow to _buildExcludedTypesSet() via collectAgentNamesFromToolSpecs().
          // 日本語
          // ツール全体に対する deny ルールはそのツールを完全に除外する。パーサは "Read"、"Read()"、"Read(*)" を同じに扱うので、
          // どのソース（CLI フラグか設定か）由来でも 3 つともツールを隠す必要がある。
          // 引数付きのルール（例: "ShellTool(rm -rf)"）は条件付きなので、ツール全体を除外してはならない。
          // ただし Agent(name) 形式は種別ベースの除外であり、collectAgentNamesFromToolSpecs() を通じて _buildExcludedTypesSet() へ渡す必要がある。
          const { toolName, ruleContent } = permissionRuleValueFromString(rule);
          if (ruleContent === undefined) {
            excludeToolsSet.add(toolName);
          } else if (parseAgentToolExpression(rule)) {
            excludeToolsSet.add(rule);
          }
        }
      }
    }

    if (allToolNames) {
      const exclusions = [...excludeToolsSet].filter(isMcpName);
      if (exclusions.length === 0) return excludeToolsSet;
      for (const knownName of allToolNames) {
        const identity = parseMcpToolName(knownName);
        if (!identity.serverName || !identity.toolName) continue;
        const aliases = this.getMcpServerPermissionAliases(
          identity.serverName,
        ).map((name) => buildMcpToolName(name, identity.toolName!));
        if (
          exclusions.some((rule) =>
            aliases.some((name) => mcpToolNameMatchesRule(name, rule)),
          )
        )
          excludeToolsSet.add(knownName);
      }
    }
    return excludeToolsSet;
  }

  getMcpServerCommand(): string | undefined {
    return this.mcpServerCommand;
  }

  /**
   * Effective MCP server map: disk source merged with dynamic source. When
   * the same name exists in both buckets, the dynamic entry overrides the
   * disk entry (CC-aligned overlay semantics — see
   * docs/design/mcp-source-model.md).
   *
   * Returns `undefined` only when neither bucket has been populated (matches
   * legacy behavior so callers gating on `getMcpServers() != null` keep
   * working).
   *
   * Does NOT include MCP servers configured by extensions/plugins (those
   * are merged at a later stage by AppContainer).
   *
   * 日本語
   * 有効な MCP サーバーの対応表: ディスク由来のソースに動的ソースをマージしたもの。同じ名前が両方にある場合は動的な
   * エントリがディスクのエントリを上書きする（CC と揃えた重ね合わせの意味論。docs/design/mcp-source-model.md を参照）。
   *
   * `undefined` を返すのは、どちらのバケットにも値が入っていない場合だけ（従来の挙動に合わせており、
   * `getMcpServers() != null` で判定している呼び出し側が引き続き動くようにするため）。
   *
   * 拡張/プラグインが設定した MCP サーバーは含まない（それらは後段で AppContainer がマージする）。
   */
  getMcpServers(): Record<string, MCPServerConfig> | undefined {
    const disk = this.diskMcpServers;
    const dyn = this.dynamicMcpServers;
    if (
      !disk &&
      Object.keys(dyn).length === 0 &&
      this.managedMcpServers.length === 0
    )
      return undefined;
    const merged = { ...(disk ?? {}), ...dyn };
    for (const resource of this.managedMcpServers)
      delete merged[resource.originalName];
    for (const resource of this.managedMcpServers)
      merged[resource.name] = resource.config;
    return merged;
  }

  /** Disk-backed MCP servers only (settings.json / .mcp.json / flag). （ディスク由来の MCP サーバーのみ（settings.json / .mcp.json / フラグ）） */
  getDiskMcpServers(): Record<string, MCPServerConfig> | undefined {
    return this.diskMcpServers;
  }

  /**
   * Runtime-injected MCP servers only (ACP session/new, mcp_set_servers
   * control command). Always returns a (possibly empty) object.
   *
   * 日本語
   * 実行時に注入された MCP サーバーのみ（ACP の session/new、mcp_set_servers 制御コマンド）。常にオブジェクトを返す（空の場合もある）。
   */
  getDynamicMcpServers(): Record<string, MCPServerConfig> {
    return this.dynamicMcpServers;
  }

  getMcpEnabled(): boolean {
    return this.mcpEnabled;
  }

  /** Whether ambient settings.json / .mcp.json MCP sources are allowed. （環境に由来する settings.json / .mcp.json の MCP ソースを許可するか） */
  getMcpSettingsSourcesEnabled(): boolean {
    return this.mcpSettingsSourcesEnabled;
  }

  getPluginMcpServersEnabled(): boolean {
    return this.pluginMcpServersEnabled;
  }

  /**
   * 有效的 MCP lazy 配置。开启时始终使用元工具，不依赖已连接的工具数量。
   * 有 CodeMode 时不论此偏好如何，MCP 工具都完整注册并交由脚本发现，见 resolveMcpRegistration。
   * 管理器在注册表接入和配置变化时同步应用。
   *
   * 日本語
   * 有効な MCP 遅延ロード設定。オンのときは、接続済みツールの数に関係なく常にメタツールを使う。
   * CodeMode があるときは、この設定にかかわらず MCP ツールはすべて登録され、スクリプト側の探索に任される（resolveMcpRegistration を参照）。
   * manager はレジストリへの接続時と設定変更時にこれを同期的に適用する。
   * 【注意: 実装との差異】ConfigParameters.mcpLazyLoad の英語コメント（約 1048 行目）は「接続済み MCP サーバーが 1 つ以上あるときに有効」としているが、こちらの説明は「接続数に依存しない」としている。どちらが現行仕様かは manager 側の実装を確認すること。
   */
  getMcpLazyLoad(): boolean {
    return this.mcpLazyLoad;
  }

  /** Current rollout for settings that take effect after restart, regardless of local mode. （再起動後に有効になる設定の現在の段階展開状態。ローカルのモードとは無関係） */
  isCodeModeFeatureGateEnabled(): boolean {
    return getCodeModeFeatureConfig().enabled;
  }

  /** What an unset `codeMode.mode` resolves to on the next start; reads the live gate like isCodeModeFeatureGateEnabled. （未設定の `codeMode.mode` が次回起動時に何に解決されるか。isCodeModeFeatureGateEnabled と同様にライブのゲートを読む） */
  getCodeModeDefaultMode(): CodeModeSetting {
    const gate = getCodeModeFeatureConfig();
    return isCodeModeSupported() && gate.enabled ? gate.defaultMode : 'off';
  }

  /**
   * CodeMode exposure when it is enabled and this runtime supports it. MCP
   * registration and tool exposure read this instead of the tool registry.
   *
   * 日本語
   * CodeMode が有効かつこのランタイムが対応している場合の CodeMode の公開方式。MCP の登録とツールの公開は、ツールレジストリではなくこちらを読む。
   */
  getCodeModeExposure(): CodeModeExposure | undefined {
    if (!isCodeModeSupported()) return undefined;
    const gate = this.codeModeFeatureConfig ?? getCodeModeFeatureConfig();
    return gate.enabled
      ? resolveCodeModeExposure(this.getSetting('codeMode'), gate.defaultMode)
      : undefined;
  }

  /** Visible for testing / runtime override. （テスト用 / 実行時の上書き用に公開している） */
  setMcpLazyLoad(value: boolean): void {
    this.mcpLazyLoad = value;
    this.mcpClientManager?.setLazyMode(value);
  }

  getMcpEnablementCallbacks(): McpEnablementCallbacks | undefined {
    return this.mcpEnablementCallbacks;
  }

  getMcpClientManager(): SessionMcpManager | undefined {
    return this.mcpClientManager;
  }

  /** Session-level elicitation service; only session-owned servers receive it. （セッション単位の elicitation（MCP サーバーからユーザーへの入力要求）サービス。セッションが所有するサーバーだけがこれを受け取る） */
  getElicitationHost(): McpElicitationHost {
    if (!this.elicitationHost) {
      this.elicitationHost = new McpElicitationHost({
        getHookSystem: () => this.getHookSystem(),
        emitDiagnostic: (severity, message, error, serverName) => {
          if (this.mcpClientManager) {
            this.mcpClientManager.emitDiagnostic(
              severity,
              message,
              error,
              serverName,
            );
          } else {
            coreEvents.emitFeedback(severity, message, error);
          }
        },
      });
    }
    return this.elicitationHost;
  }

  /** Alias for the session MCP manager (new-architecture naming). （セッション MCP マネージャーの別名（新アーキテクチャでの命名）） */
  getSessionMcpManager(): SessionMcpManager | undefined {
    return this.mcpClientManager;
  }

  /** Process-level pool borrowed by nested session configs (ACP). （ネストしたセッション Config（ACP）が借用する、プロセス単位の接続プール） */
  getProcessMcpManager(): McpManager | undefined {
    return this.resolvedMcpManager ?? this.mcpManager;
  }

  /**
   * Builds a session-local pool for embedded/test callers that have no
   * application-level McpManager. Production entries inject the framework pool.
   *
   * 日本語
   * アプリケーションレベルの McpManager を持たない組み込み/テスト用の呼び出し側のために、セッションローカルなプールを構築する。
   * 本番のエントリポイントでは framework のプールが注入される。
   */
  private createSessionLocalMcpManager(): McpManager {
    return new McpManager(
      this.resourceService,
      createDefaultMcpConnectorMap(),
      this.clientVersion,
      this.getDebugMode(),
      this.sanitizationConfig,
    );
  }

  // ── McpSessionContext (consumed by SessionMcpManager) ────────────────────
  // ── McpSessionContext の実装（SessionMcpManager が利用する） ──
  // 【補足】以下のメソッドは SessionMcpManager から逆に呼ばれるコールバック群で、MCP 側の状態変化（ツール一覧の変更など）を Config・ツールレジストリへ反映する。

  mcpToolListChange(): void {
    this.applyMcpToolRegistration();
    void this.refreshMcpContext();
  }

  registerLazyMetaTools(registry: ToolRegistry): void {
    registerLazyMcpMetaTools(registry, this);
  }

  isServerEnabled(name: string): boolean {
    const managed = this.getManagedMcpServer(name);
    if (managed) return isManagedMcpEnabled(managed);
    const callbacks = this.getMcpEnablementCallbacks();
    if (callbacks?.isSessionDisabled?.(name)) return false;
    const config = this.getMcpServers()?.[name];
    if (config?.disabled && config.scope !== 'dynamic') return false;
    return true;
  }

  getMcpServerDenyMessage(serverName: string): string | undefined {
    return this.mcpClientManager?.getMcpServerDenyMessage(serverName);
  }

  /** Registers exactly the set the session manager says is injectable. （セッションマネージャーが「注入可能」と判断したツール集合を、過不足なくそのまま登録する） */
  private applyMcpToolRegistration(): void {
    const plan = this.mcpClientManager?.getInjectedMcpTools();
    if (!plan) return;

    // 【補足】処理の流れ:
    // 1. 今回の注入計画（plan.tools）をサーバー名ごとの Set にまとめつつ、未登録または定義が変わったツールを登録する。
    // 2. 前回登録したツールのうち今回の計画に無いものを登録解除する（サーバー切断・ツール削除に追従）。
    // 3. 遅延ロード時はメタツール（mcp_list/mcp_get/mcp_call）を登録し、最後にツール順を並べ直す（リクエストの安定化のため）。
    const nextByServer = new Map<string, Set<string>>();
    for (const entry of plan.tools) {
      let set = nextByServer.get(entry.serverName);
      if (!set) {
        set = new Set();
        nextByServer.set(entry.serverName, set);
      }
      set.add(entry.qualifiedName);
      // A rediscovered tool can keep its name but carry a new definition. （再発見されたツールは、名前が同じでも定義が新しくなっている場合がある）
      if (this._toolRegistry.getKnownTool(entry.qualifiedName) !== entry.tool) {
        this._toolRegistry.registerTool(entry.tool);
      }
    }
    for (const [serverName, previous] of this.registeredMcpTools) {
      const next = nextByServer.get(serverName) ?? new Set<string>();
      for (const name of previous) {
        if (!next.has(name)) this._toolRegistry.unregisterTool(name);
      }
    }
    this.registeredMcpTools = nextByServer;

    if (plan.includeMetaTools) {
      this.registerLazyMetaTools(this._toolRegistry);
    }
    this._toolRegistry.sortTools();
  }

  getAllowedMcpServers(): string[] | undefined {
    return this.allowedMcpServers;
  }

  getBlockedMcpServers(): string[] | undefined {
    return this.blockedMcpServers;
  }

  get sanitizationConfig(): EnvironmentSanitizationConfig {
    return {
      allowedEnvironmentVariables: this.allowedEnvironmentVariables,
      blockedEnvironmentVariables: this.blockedEnvironmentVariables,
      enableEnvironmentVariableRedaction:
        this.enableEnvironmentVariableRedaction,
    };
  }

  /**
   * Replace the disk-backed MCP server map. Does NOT touch the dynamic
   * bucket. Use this for plugin merges and UI delete operations that
   * rewrite settings on disk.
   *
   * 日本語
   * ディスク由来の MCP サーバー表を置き換える。動的バケットには触れない。
   * プラグインのマージや、ディスク上の設定を書き換える UI の削除操作で使う。
   */
  setDiskMcpServers(mcpServers: Record<string, MCPServerConfig>): void {
    this.diskMcpServers = mcpServers;
  }

  /**
   * Replace the runtime-injected MCP server map (ACP session/new,
   * `mcp_set_servers` control command). Each entry's `scope` is forced to
   * `'dynamic'`; the disk bucket is unchanged.
   *
   * 日本語
   * 実行時に注入された MCP サーバー表（ACP の session/new、`mcp_set_servers` 制御コマンド）を置き換える。
   * 各エントリの `scope` は強制的に `'dynamic'` に設定され、ディスクのバケットは変更されない。
   */
  setDynamicMcpServers(mcpServers: Record<string, MCPServerConfig>): void {
    if (
      Object.keys(mcpServers).some((name) => name.startsWith('enterprise_'))
    ) {
      throw new Error(
        'The enterprise_ MCP namespace is reserved for managed resources.',
      );
    }
    this.dynamicMcpServers = tagScope(mcpServers, 'dynamic');
  }

  getUserMemory(): string | HierarchicalMemory {
    if (this.memoryContextManager) {
      return {
        global: this.memoryContextManager.getGlobalMemory(),
        plugin: this.memoryContextManager.getPluginMemory(),
        project: this.memoryContextManager.getEnvironmentMemory(),
        local: this.memoryContextManager.getLocalMemory(),
        jit: this.memoryContextManager.getJitMemory(),
      };
    }
    return this.userMemory;
  }

  /**
   * Refreshes the MCP context, including memory, tools, and system instructions.
   *
   * 日本語
   * メモリ・ツール・システム指示を含め、MCP のコンテキストを更新する。
   */
  async refreshMcpContext(): Promise<void> {
    const sessionId = this.getSessionId();
    const startedAt = Date.now();
    emitSessionPhaseStarted({
      sessionId,
      phase: 'mcp_context.refresh',
    });
    try {
      if (this.memoryContextManager) {
        await this.memoryContextManager.refresh('session_start', {
          notifyAgentsMdSizeWarning: false,
        });
      }
      await this.refreshSessionToolsAndPromptIfInitialized();
      emitSessionPhaseFinished({
        sessionId,
        phase: 'mcp_context.refresh',
        durationMs: Date.now() - startedAt,
        success: true,
      });
    } catch (error) {
      emitSessionPhaseFinished({
        sessionId,
        phase: 'mcp_context.refresh',
        durationMs: Date.now() - startedAt,
        success: false,
        error,
      });
      throw error;
    }
  }

  /**
   * Returns memory for the system instruction (Tier 1).
   * Returns Tier 1 (global) memory.
   *
   * Previously injected into the system instruction; now global memory is
   * delivered via prependUserContext() (ephemeral first user message). This method
   * is still used by subagent prompt construction (run-agent.ts).
   *
   * 日本語
   * システム指示用のメモリ（Tier 1）を返す。Tier 1（グローバル）メモリを返す。
   *
   * 以前はシステム指示に注入していたが、現在グローバルメモリは prependUserContext()（一時的な最初のユーザーメッセージ）で届ける。
   * このメソッドはサブエージェントのプロンプト構築（run-agent.ts）でまだ使われている。
   * 【補足】Tier 1 = ユーザー全体の共通メモリ（例: ~/.qwen/QWEN.md）、Tier 2 = 拡張・プロジェクト・ローカルのメモリ。
   */
  getSystemInstructionMemory(): string | HierarchicalMemory {
    if (this.memoryContextManager) {
      return this.memoryContextManager.getGlobalMemory();
    }
    return this.userMemory;
  }

  /**
   * Returns Tier 2 memory (extension + project + local) for injection into
   * the first user message. Extension, project, and local memory are placed
   * here per the tiered context model.
   *
   * 日本語
   * 最初のユーザーメッセージに注入する Tier 2 メモリ（拡張 + プロジェクト + ローカル）を返す。
   * 階層化コンテキストモデルに従い、拡張・プロジェクト・ローカルのメモリはここに置かれる。
   */
  getSessionMemory(): string {
    if (!this.memoryContextManager) {
      return '';
    }
    const sections: string[] = [];
    const plugin = this.memoryContextManager.getPluginMemory();
    const project = this.memoryContextManager.getEnvironmentMemory();
    const local = this.memoryContextManager.getLocalMemory();
    if (plugin?.trim()) {
      sections.push(`<plugin_context>\n${plugin.trim()}\n</plugin_context>`);
    }
    if (project?.trim()) {
      sections.push(`<project_context>\n${project.trim()}\n</project_context>`);
    }
    if (local?.trim()) {
      sections.push(`<local_context>\n${local.trim()}\n</local_context>`);
    }
    if (sections.length === 0) return '';
    return `\n<loaded_context>\n${sections.join('\n')}\n</loaded_context>`;
  }

  getMemoryContextManager(): MemoryContextManager | undefined {
    return this.memoryContextManager;
  }

  configureSdkMemory(params: {
    active: boolean;
    generationEnabled: boolean;
    consumptionEnabled: boolean;
    projectScope?: boolean;
    userScope?: boolean;
    suppressNativeAutoMemory?: boolean;
  }): void {
    this.sdkMemoryRequestActive = params.active;
    this.sdkMemoryGenerationEnabled = params.generationEnabled;
    this.sdkMemoryConsumptionEnabled = params.consumptionEnabled;
    this.sdkMemoryProjectScopeEnabled = params.projectScope;
    this.sdkMemoryUserScopeEnabled = params.userScope;
    this.sdkMemorySuppressNativeAutoMemory =
      params.suppressNativeAutoMemory ?? false;
  }

  isSdkMemoryRequestActive(): boolean {
    return this.sdkMemoryRequestActive;
  }

  configureSdkSkillEvolution(active: boolean): void {
    this.sdkSkillEvolutionRequestActive = active;
  }

  /** True when the SDK owns any post-turn review pipeline for this session. （SDK がこのセッションのターン後レビュー処理（メモリ生成やスキル進化）を担っている場合に true） */
  isSdkManagedReviewActive(): boolean {
    return this.sdkMemoryRequestActive || this.sdkSkillEvolutionRequestActive;
  }

  isAutoMemoryConsumptionEnabled(): boolean {
    if (!this.interactive && this.sdkMemoryRequestActive) {
      return this.sdkMemoryConsumptionEnabled;
    }
    return this.isAutoMemoryEnabled();
  }

  setSdkMemoryContext(context: Record<string, string> | undefined): void {
    this.sdkMemoryContext = context;
  }

  getSdkMemoryContext(): Record<string, string> | undefined {
    return this.sdkMemoryContext;
  }

  shouldSuppressNativeAutoMemoryForSdk(): boolean {
    return this.sdkMemorySuppressNativeAutoMemory;
  }

  setSdkMemoryFileStates(
    states: ReadonlyArray<{
      filePath: string;
      content: string;
      timestamp: number;
      isPartialView?: boolean;
      retainIfMissing?: boolean;
    }>,
  ): void {
    this.sdkMemoryFileStates = states;
  }

  getSdkMemoryFileStates(): typeof this.sdkMemoryFileStates {
    return this.sdkMemoryFileStates;
  }

  isContextManagementEnabled(): boolean {
    return this.contextManagement.enabled;
  }

  getMemoryBoundaryMarkers(): readonly string[] {
    return this.memoryBoundaryMarkers;
  }

  getAgentsMdExcludes(): readonly string[] {
    return this.agentsMdExcludes;
  }

  isAutoMemoryEnabled(): boolean {
    // Single method gating every auto-memory call site (read-file JIT,
    // memoryContextManager, agent-setup, system-prompt assembler, /memory
    // manage, AppContainer hooks, acp/remote propagation, background
    // extraction). Headless sessions use their own independent environment
    // master switch so existing CI and scripted calls remain silent by default.
    // 日本語
    // auto memory のすべての呼び出し箇所（read-file の JIT 読み込み、memoryContextManager、agent-setup、システムプロンプトのアセンブラ、
    // /memory manage、AppContainer のフック、acp/remote への伝搬、バックグラウンド抽出）を制御する唯一のメソッド。
    // Headless セッションは独立した環境変数のマスタースイッチを使うので、既存の CI やスクリプトからの呼び出しは既定で静かなまま（メモリ生成しない）。
    if (!this.interactive && this.sdkMemoryRequestActive) {
      return this.sdkMemoryGenerationEnabled;
    }

    if (!this.interactive && !isAutoMemoryHeadlessEnvEnabled()) return false;

    if (!this.interactive) {
      const projectEnabled = getAutoMemoryHeadlessProjectEnvOverride() ?? true;
      const userEnabled = getAutoMemoryHeadlessUserEnvOverride() ?? true;
      return projectEnabled || userEnabled;
    }

    const scopes = this.resolveInteractiveAutoMemoryScopes();
    return scopes.projectEnabled || scopes.userEnabled;
  }

  isAutoMemoryFeatureGateEnabled(): boolean {
    return resolveAutoMemoryFeatureGateEnabled();
  }

  isAutoMemoryManuallyEnabled(): boolean {
    return this.isAutoMemoryEnabled();
  }

  private handleAutoMemoryFeatureGateChange(): void {
    // Headless and SDK sessions do not consume the TUI QCS default. When both
    // local scope settings are explicit, QCS cannot change the effective state.
    // Headless と SDK のセッションは TUI 用の QCS 既定値を使わない。ローカルのスコープ設定が両方とも明示されている場合は、QCS で有効状態が変わることはない。
    if (
      !this.interactive ||
      (this.autoMemoryEnabled !== undefined &&
        this.autoMemoryUserScopeEnabled !== undefined) ||
      !this.initialized
    ) {
      return;
    }

    void (async () => {
      await this.memoryContextManager?.refresh('session_start', {
        notifyAgentsMdSizeWarning: false,
      });
      this._promptAssembler?.clearCache();
      this.updateSystemInstructionIfInitialized();
    })().catch((error: unknown) => {
      runLogger.warn('[Config] Failed to apply auto_memory feature gate:', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private resolveInteractiveAutoMemoryScopes(): {
    projectEnabled: boolean;
    userEnabled: boolean;
  } {
    const remote = getAutoMemoryFeatureGateConfig();
    return {
      projectEnabled: this.autoMemoryEnabled ?? remote.projectEnabled,
      userEnabled: this.autoMemoryUserScopeEnabled ?? remote.userEnabled,
    };
  }

  /**
   * Whether PROJECT-scope auto-memory is active for generation or consumption.
   * SDK may override this scope per Query.
   *
   * 日本語
   * プロジェクトスコープの auto memory が生成または利用のために有効か。SDK は Query ごとにこのスコープを上書きできる。
   */
  isAutoMemoryProjectScopeEnabled(): boolean {
    const autoMemoryActive =
      this.isAutoMemoryEnabled() || this.isAutoMemoryConsumptionEnabled();
    if (!autoMemoryActive) return false;
    if (this.sdkMemoryRequestActive) {
      return this.sdkMemoryProjectScopeEnabled ?? true;
    }
    if (!this.interactive) {
      return getAutoMemoryHeadlessProjectEnvOverride() ?? true;
    }
    return this.resolveInteractiveAutoMemoryScopes().projectEnabled;
  }

  /**
   * Whether USER-scope (cross-project) auto-memory is active for generation or
   * consumption. SDK may override this scope per Query.
   *
   * 日本語
   * ユーザースコープ（プロジェクト横断）の auto memory が生成または利用のために有効か。SDK は Query ごとにこのスコープを上書きできる。
   */
  isAutoMemoryUserScopeEnabled(): boolean {
    const autoMemoryActive =
      this.isAutoMemoryEnabled() || this.isAutoMemoryConsumptionEnabled();
    if (!autoMemoryActive) return false;
    if (this.sdkMemoryRequestActive) {
      return this.sdkMemoryUserScopeEnabled ?? true;
    }
    if (!this.interactive) {
      return getAutoMemoryHeadlessUserEnvOverride() ?? true;
    }
    return this.resolveInteractiveAutoMemoryScopes().userEnabled;
  }

  getDreamSettings(): DreamSettings {
    return this.dreamSettings;
  }

  /**
   * Creation defaults applied when this session explicitly requests a worktree.
   * Never consulted for sessions that do not ask for one.
   *
   * 日本語
   * このセッションが明示的に worktree を要求したときに適用される作成時の既定値。要求しないセッションでは一切参照されない。
   */
  getWorktreeCreationSettings(): WorktreeCreationSettings {
    return this.worktreeCreationSettings;
  }

  isTopicUpdateNarrationEnabled(): boolean {
    return this.topicUpdateNarration;
  }

  isModelSteeringEnabled(): boolean {
    return this.modelSteering;
  }

  async getToolOutputMaskingConfig(): Promise<ToolOutputMaskingConfig> {
    return { ...this.contextManagement.tools.outputMasking };
  }

  getMemoryMdFileCount(): number {
    if (this.memoryContextManager) {
      return this.memoryContextManager.getLoadedPaths().size;
    }
    return this.memoryMdFileCount;
  }

  /**
   * Returns memory file paths grouped by type (global, project, local, extension).
   * Includes JIT-discovered nested memory files so the Memory management UI
   * reflects files that have been injected on-demand.
   *
   * 日本語
   * 種類別（global、project、local、extension）にまとめたメモリファイルのパスを返す。
   * JIT（必要時）に発見された入れ子のメモリファイルも含むので、メモリ管理 UI はオンデマンドで注入されたファイルも表示できる。
   */
  getCategorizedMemoryPaths(): {
    global: readonly string[];
    plugin: readonly string[];
    project: readonly string[];
    local: readonly string[];
  } | null {
    return this.memoryContextManager?.getCategorizedPathsWithJit() ?? null;
  }

  /**
   * The primary context filename for this session, e.g. `AGENTS.md`.
   *
   * Callers that only name one file want this one; discovery walks the full
   * list from {@link getAllContextFileNames}.
   *
   * 日本語
   * このセッションの主たるコンテキストファイル名（例: `AGENTS.md`）。
   * 1 つのファイル名だけを必要とする呼び出し側はこれを使う。探索処理は {@link getAllContextFileNames} の全リストをたどる。
   */
  getCurrentContextFileName(): string {
    return this.contextFilenames[0];
  }

  /** Every context filename this session treats as project memory. （このセッションがプロジェクトメモリとして扱うすべてのコンテキストファイル名） */
  getAllContextFileNames(): readonly string[] {
    return this.contextFilenames;
  }

  /**
   * The private `.local.md` counterparts of {@link getAllContextFileNames},
   * e.g. `AGENTS.md` -> `AGENTS.local.md`.
   *
   * 日本語
   * {@link getAllContextFileNames} に対応する非公開の `.local.md` 版のファイル名（例: `AGENTS.md` → `AGENTS.local.md`）。
   */
  getAllLocalContextFileNames(): string[] {
    return deriveLocalContextFilenames(this.contextFilenames);
  }

  getMemoryMdFilePaths(): string[] {
    if (this.memoryContextManager) {
      return Array.from(this.memoryContextManager.getLoadedPaths());
    }
    return this.memoryMdFilePaths;
  }

  getFailedMemoryFiles(): ReadonlyArray<{ path: string; error: string }> {
    return this.memoryContextManager?.getFailedFiles() ?? [];
  }

  /**
   * The current permission mode.
   *
   * The module owns the mode once the CLI has assembled it. The locally requested
   * mode is the answer only before that — during early startup, and in tests that
   * never build one.
   *
   * 日本語
   * 現在の権限モード。
   *
   * CLI が権限モジュールを組み立てた後は、そのモジュールがモードを所有する。ローカルに要求されたモードが答えになるのは
   * それより前（起動初期と、権限モジュールを作らないテスト）だけ。
   * 【補足】`a?.b() ?? c` は「a があれば a.b() の結果、無ければ（または結果が null/undefined なら）c」という意味。
   */
  getPermissionMode(): PermissionMode {
    return this.permission?.getPermissionMode() ?? this.permissionMode;
  }

  setHideInteractiveTools(value: boolean): void {
    this.hideInteractiveTools = value;
  }

  shouldHideInteractiveTools(): boolean {
    return this.hideInteractiveTools;
  }

  isPlanMode(): boolean {
    return this.planStateManager.isActive;
  }

  isAsyncUserInteractionEnabled(): boolean {
    return this.asyncUserInteractionEnabled;
  }

  async setAsyncUserInteractionEnabled(enabled: boolean): Promise<void> {
    if (this.asyncUserInteractionEnabled === enabled) {
      return;
    }
    this.asyncUserInteractionEnabled = enabled;
    await this.refreshSessionToolsAndPromptIfInitialized();
  }

  /**
   * Notify the system that plan state has changed (entered or exited).
   *
   * Triggers the same side effects that setPermissionMode('plan') used to:
   * - Rebuilds session tools (plan mode has a different tool set)
   * - Rebuilds system instructions (plan mode uses specialized prompts)
   *
   * 日本語
   * プラン状態が変わった（入った/出た）ことをシステムに通知する。
   *
   * 以前 setPermissionMode('plan') が起こしていたのと同じ副作用を発生させる:
   * - セッションのツールを作り直す（プランモードではツールの構成が異なる）
   * - システム指示を作り直す（プランモードは専用のプロンプトを使う）
   */
  notifyPlanStateChanged(): void {
    // Persist plan state into the active goal (for resume after restart) （再起動後の再開に備え、プラン状態をアクティブなゴールに保存する）
    this.getGoalManager().syncPlanState(this.planStateManager.isActive);
    // Emit event so subscribers (query-engine, TUI) can react （購読者（query-engine、TUI）が反応できるようイベントを発行する）
    coreEvents.emitPlanStateChanged(
      this.getSessionId(),
      this.planStateManager.isActive,
    );
    // Trigger rebuilds (same as the deferred timer in setPermissionMode) （作り直しを起動する（setPermissionMode の遅延タイマーと同じ処理））
    this.refreshSessionToolsIfInitialized({
      resetModelRouting: true,
    }).catch((err) => {
      runLogger.error('Failed to update tools after plan state change', err);
    });
    this.updateSystemInstructionIfInitialized();
  }

  /**
   * Clear pre-approved prompts (called on plan mode entry to reset
   * authorizations from a previous plan session).
   *
   * 日本語
   * 事前承認されたプロンプトをクリアする（プランモードに入るときに、前回のプランセッションの承認をリセットするために呼ばれる）。
   */
  resetPreApprovedPrompts(): void {
    this._preApprovedPrompts = [];
  }

  /**
   * Sets the permission mode using PermissionMode string.
   * This is the canonical setter; it updates the local fallback and, when
   * available, the permission pipeline context.
   *
   * 日本語
   * PermissionMode 文字列で権限モードを設定する。これが正規の setter で、ローカルのフォールバック値を更新し、
   * 利用可能なら権限パイプラインのコンテキストも更新する。
   * 【注意: 実装との差異】この JSDoc は setPermissionMode() 用の説明だが、実際には直後の isAutoModeClassifierModelAvailable() の上に置かれており、setPermissionMode() 本体（数十行下）には JSDoc が付いていない。
   */
  /**
   * Whether a classifier model resolves for this session.
   *
   * Auto mode hands every tool decision to that model, so a session without one
   * can only fail closed. This deliberately checks the *model*, not whether the
   * classifier delegate has finished initialising — that happens later in
   * startup, and testing it here would make a healthy session look unsupported.
   *
   * 日本語
   * このセッションで分類器（classifier）モデルが解決できるか。
   *
   * auto モードではすべてのツール判定をそのモデルに委ねるので、モデルが無いセッションは安全側に倒して失敗（fail closed）するしかない。
   * ここではあえて「分類器のデリゲートが初期化済みか」ではなく「モデル」を確認する。初期化は起動の後のほうで行われるため、
   * それをここで調べると正常なセッションまで非対応に見えてしまう。
   */
  private isAutoModeClassifierModelAvailable(): boolean {
    if (!this.permission) return !!this.getModel();
    const settings = this.permission.getAutoJudgmentSettings();
    if (
      settings.classifier === 'jev' &&
      this.permission.isAutoModeJevEnabled()
    ) {
      return !!settings.judgment;
    }
    return !!this.getModel();
  }

  // 【補足】setPermissionMode: 権限モード（default / auto / plan 系 / yolo(bypassPermissions) など）を切り替える。
  // Shift+Tab、スラッシュコマンド、SDK/リモートの control_request、ゴール制御などから呼ばれる。手順:
  // 1. 管理ポリシー等で禁止されたモードなら PermissionModeUnavailableError を投げる。
  // 2. プラン状態と両立しないモードならプランを強制終了して警告を出す。
  // 3. 権限オブジェクトとローカル値を更新し、重いツール再構築はタイマーで後回し（デバウンス）にする。
  // 4. モードが変わった場合は permissionModeChanged イベントを発行する。
  setPermissionMode(
    mode: PermissionMode,
    changeContext: PermissionModeChangeContext = {},
  ): void {
    const restriction = this.getLocalPermissionModeRestriction(mode);
    if (restriction !== undefined) {
      throw new PermissionModeUnavailableError(restriction);
    }
    const currentMode = this.getPermissionMode();
    if (currentMode !== mode) {
      runLogger.log(
        `[permission-mode] ${currentMode} → ${mode}` +
          (changeContext.trigger
            ? ` trigger=${changeContext.trigger}`
            : ''),
      );
    }

    // Plan lifecycle is managed by planStateManager + notifyPlanStateChanged().
    // Exception — some modes are mutually exclusive with plan state (see
    // isPlanStateBlockedByMode): switching into one force-exits the active plan
    // session with a user notice. Centralised here so every entry point
    // (Shift+Tab, SDK/RC control_request, goal orchestration) is covered.
    // プランのライフサイクルは planStateManager と notifyPlanStateChanged() が管理する。
    // 例外として、一部のモードはプラン状態と排他的（isPlanStateBlockedByMode を参照）で、そのモードへ切り替えるとアクティブなプランセッションを
    // ユーザーへの通知付きで強制終了する。すべてのエントリポイント（Shift+Tab、SDK/RC の control_request、ゴールの制御）をカバーするためにここに集約している。
    if (isPlanStateBlockedByMode(mode) && this.planStateManager.isActive) {
      this.planStateManager.exit();
      this.notifyPlanStateChanged();
      coreEvents.emitFeedback('warning', PLAN_MODE_FORCE_EXITED_MESSAGE);
    }

    this.permission?.setPermissionMode(mode);
    this.permissionMode = mode;

    // Defer heavy side-effects (tool recalculation, system
    // instruction rebuild) so the keypress handler returns immediately and the
    // UI re-renders without blocking.  These operations are only needed before
    // the next LLM turn, not for the mode indicator to update.
    //
    // Debounce: if the user presses Shift+Tab rapidly, cancel the previous
    // pending side-effect work and only run once for the final mode.
    // 日本語
    // 重い副作用（ツールの再計算、システム指示の再構築）を後回しにして、キー入力ハンドラがすぐ戻り UI がブロックされずに再描画されるようにする。
    // これらは次の LLM ターンの前に必要なだけで、モード表示の更新には不要。
    //
    // デバウンス: ユーザーが Shift+Tab を連打した場合は、保留中の前回の副作用処理を取り消し、最終的なモードに対して 1 回だけ実行する。
    // 【補足】setTimeout(..., 0) は「現在の同期処理が終わった後、イベントループの次の周回で実行する」ための定番手法。
    if (this._modeSwitchSideEffectTimer !== null) {
      clearTimeout(this._modeSwitchSideEffectTimer);
    }
    this._modeSwitchSideEffectTimer = setTimeout(() => {
      this._modeSwitchSideEffectTimer = null;

      // Only rebuild tools/system-instruction on transitions that change
      // the available tool set (bypassPermissions ↔ non-bypassPermissions).
      // Plan transitions are handled by notifyPlanStateChanged().
      // 利用可能なツール集合が変わる遷移（bypassPermissions ↔ それ以外）のときだけ、ツール/システム指示を作り直す。
      // プランの遷移は notifyPlanStateChanged() が扱う。
      const finalMode = this.getPermissionMode();
      const needsToolRebuild = isYoloMode(finalMode) || isYoloMode(currentMode);

      if (needsToolRebuild) {
        this.refreshSessionToolsIfInitialized({
          resetModelRouting: true,
        }).catch((err) => {
          runLogger.error('Failed to update tools', err);
        });
        this.updateSystemInstructionIfInitialized();
      }
    }, 0);

    if (currentMode !== mode) {
      coreEvents.emitPermissionModeChanged(
        this.getSessionId(),
        mode,
        currentMode,
      );
    }
  }

  getUsageStatisticsEnabled(): boolean {
    return this.usageStatisticsEnabled;
  }

  isYoloModeDisabled(): boolean {
    return this.disableYoloMode || !this.isTrustedFolder();
  }

  getRawOutput(): boolean {
    return this.rawOutput;
  }

  getAcceptRawOutputRisk(): boolean {
    return this.acceptRawOutputRisk;
  }

  getPendingIncludeDirectories(): string[] {
    return this.pendingIncludeDirectories;
  }

  /**
   * Returns additional directories (from --add-dir, trusted permission
   * directories, IDE workspaces, and runtime addDirectory calls) excluding the
   * project root. Used to discover skills from these extra directories.
   *
   * 日本語
   * プロジェクトルートを除く追加ディレクトリ（--add-dir、信頼済みの権限ディレクトリ、IDE のワークスペース、実行時の addDirectory 呼び出し由来）を返す。
   * これらの追加ディレクトリからスキルを探索するのに使う。
   */
  private getIncludeDirectories(): string[] {
    return this.getWorkspaceContext()
      .getDirectories()
      .filter((d) => d !== this.targetDir);
  }

  clearPendingIncludeDirectories(): void {
    this.pendingIncludeDirectories = [];
  }

  /**
   * Returns the parsed value for a top-level settings section by delegating
   * to the reader supplied at Config construction. Returns undefined when
   * the CLI omitted the reader or the section is absent. Config does not
   * store a copy of the settings map and does not re-read files here.
   *
   * 日本語
   * Config 構築時に渡された読み取り関数に委譲して、トップレベルの設定セクションの解析済みの値を返す。
   * CLI が読み取り関数を省略した場合やセクションが無い場合は undefined を返す。Config は設定のコピーを保持せず、ここでファイルを再読込することもない。
   */
  getSetting(section: string): unknown {
    return this.settingsReader(section);
  }

  /**
   * Returns the caller-owned instance for scoped reads, writes and subscriptions.
   *
   * 日本語
   * スコープ付きの読み書きや購読のための、呼び出し側が所有するインスタンスを返す。
   */
  getLoadedSettings(): LoadedSettings {
    return this.loadedSettings;
  }

  /** Returns the complete merged settings snapshot of this session. （このセッションのマージ済み設定スナップショット全体を返す） */
  getSettings(): unknown {
    return this.allSettingsReader();
  }

  /** Returns one invocation-only setting without reading persisted config. （永続化された設定を読まずに、起動時指定の設定を 1 つ返す） */
  getLaunchSetting(section: string): unknown {
    return this.launchSettingsReader(section);
  }

  // 【補足】refreshSession*IfInitialized 群: 初期化済み（会話ランタイムが登録済み）の場合だけ、SessionRuntimeBinding.refreshRuntimeContext()
  // を通じてツール定義やシステムプロンプトを作り直す。スキルの増減・メモリ更新・権限モード変更などから呼ばれる。
  async refreshSessionToolsIfInitialized(
    options: Pick<SessionRuntimeRefreshOptions, 'resetModelRouting'> = {},
  ): Promise<void> {
    if (!this.sessionRuntimeBinding) {
      return;
    }

    await this.sessionRuntimeBinding.refreshRuntimeContext({
      refreshTools: true,
      resetModelRouting: options.resetModelRouting,
    });
  }

  private async refreshSessionSystemPromptIfInitialized(): Promise<void> {
    if (!this.sessionRuntimeBinding) {
      return;
    }

    await this.sessionRuntimeBinding.refreshRuntimeContext({
      refreshSystemPrompt: true,
    });
  }

  /**
   * Batched refresh of both tools and system prompt in a single
   * `refreshRuntimeContext` call. Preferred over calling the two
   * individual methods sequentially.
   *
   * 日本語
   * ツールとシステムプロンプトの両方を 1 回の `refreshRuntimeContext` 呼び出しでまとめて更新する。
   * 2 つの個別メソッドを順に呼ぶよりこちらを推奨する。
   */
  private async refreshSessionToolsAndPromptIfInitialized(): Promise<void> {
    if (!this.sessionRuntimeBinding) {
      return;
    }

    await this.sessionRuntimeBinding.refreshRuntimeContext({
      refreshTools: true,
      refreshSystemPrompt: true,
    });
  }

  /**
   * Invalidates cached system prompt sections and triggers a rebuild.
   * Called when runtime state that feeds into the system prompt changes
   * (e.g. skills discovered/removed, user memory updated).
   *
   * 日本語
   * キャッシュされたシステムプロンプトのセクションを無効化し、再構築を起動する。
   * システムプロンプトに入る実行時状態（例: スキルの発見/削除、ユーザーメモリの更新）が変わったときに呼ばれる。
   */
  updateSystemInstructionIfInitialized(): void {
    void this.refreshSessionSystemPromptIfInitialized();
  }

  getModelAvailabilityService(): ModelAvailabilityService {
    return this.modelAvailabilityService;
  }

  getEnableRecursiveFileSearch(): boolean {
    return this.fileFiltering.enableRecursiveFileSearch;
  }

  getFileFilteringEnableFuzzySearch(): boolean {
    return this.fileFiltering.enableFuzzySearch;
  }

  getFileFilteringRespectGitIgnore(): boolean {
    return this.fileFiltering.respectGitIgnore;
  }

  getFileFilteringRespectBrandIgnore(): boolean {
    return this.fileFiltering.respectBrandIgnore;
  }

  getCustomIgnoreFilePaths(): string[] {
    return this.fileFiltering.customIgnoreFilePaths;
  }

  getFileFilteringOptions(): FileFilteringOptions {
    return {
      respectGitIgnore: this.fileFiltering.respectGitIgnore,
      respectBrandIgnore: this.fileFiltering.respectBrandIgnore,
      maxFileCount: this.fileFiltering.maxFileCount,
      searchTimeout: this.fileFiltering.searchTimeout,
      customIgnoreFilePaths: this.fileFiltering.customIgnoreFilePaths,
    };
  }

  /**
   * Gets custom file exclusion patterns from configuration.
   * TODO: This is a placeholder implementation. In the future, this could
   * read from settings files, CLI arguments, or environment variables.
   *
   * 日本語
   * 設定からカスタムのファイル除外パターンを取得する。
   * TODO: これは仮実装。将来は設定ファイル、CLI 引数、環境変数から読むようにできる。
   */
  getCustomExcludes(): string[] {
    // Placeholder implementation - returns empty array for now
    // Future implementation could read from:
    // - User settings file
    // - Project-specific configuration
    // - Environment variables
    // - CLI arguments
    // 仮実装 - 今のところ空配列を返す。将来の実装で読む可能性があるもの:
    // - ユーザー設定ファイル
    // - プロジェクト固有の設定
    // - 環境変数
    // - CLI 引数
    return [];
  }

  getFileCheckpointingEnabled(): boolean {
    return this.fileCheckpointing;
  }

  private businessType?: string;

  setBusinessType(type: string | undefined): void {
    this.businessType = type;
  }

  getBusinessType(): string | undefined {
    return this.businessType;
  }

  private businessModelKey?: string;

  setBusinessModelKey(modelKey: string | undefined): void {
    this.businessModelKey = modelKey;
  }

  getBusinessModelKey(): string | undefined {
    return this.businessModelKey;
  }

  getProxy(): string | undefined {
    return this.proxy;
  }

  getAllowedHttpHookUrls(): readonly string[] | undefined {
    return this.allowedHttpHookUrls;
  }

  setProxy(proxy: string | undefined): void {
    this.proxy = normalizeProxyUrlIfSupported(proxy);
    this.proxyRequestIgnored = Boolean(proxy && !this.proxy);
  }

  getWorkingDir(): string {
    return this.cwd;
  }

  /** Session-scoped spill directory for oversized MCP tool output. （大きすぎる MCP ツール出力を書き出す、セッション単位の退避ディレクトリ） */
  getToolResultsDir(): string {
    return this.storage.getProjectTempToolResultsDir();
  }

  setWorkingDir(dir: string): void {
    this.cwd = path.resolve(dir);
  }

  /**
   * Re-read local model configuration written by another process and apply it
   * to this running session.
   *
   * The `/model` panel's `r` refresh used to refetch only the server catalog
   * and account data. Local provider definitions were read once at startup,
   * so providers edited by another session or by hand stayed invisible until
   * restart. Re-reading the settings snapshot here also adopts a saved model
   * name that changed on disk, keeping the panel's current model in step with
   * the file.
   *
   * 日本語
   * 別プロセスが書き込んだローカルのモデル設定を読み直し、実行中のこのセッションに適用する。
   *
   * `/model` パネルの `r`（更新）は、以前はサーバーのカタログとアカウント情報だけを再取得していた。ローカルのプロバイダー定義は
   * 起動時に 1 回読むだけだったので、別セッションや手作業で編集したプロバイダーは再起動まで見えなかった。ここで設定スナップショットを
   * 読み直すことで、ディスク上で変更された保存済みモデル名も取り込み、パネルの現在モデルをファイルと同期させる。
   */
  async reloadModelConfigFromDisk(): Promise<void> {
    const revision = ++this.modelSelectionRevision;
    const identity = this.getModelRequestIdentity();
    this.onSettingsCacheInvalidate?.();
    this.loadedSettings.reload({ rejectInvalid: true });

    const settings = this.loadedSettings.merged;

    if (
      !this.customProvidersDisposed &&
      this.customProviderAccessMode !== 'disabled'
    ) {
      if (
        settings.providers &&
        Object.keys(settings.providers).length > 0 &&
        !this.canUseCustomProviders()
      ) {
        await this.ensureCustomProvidersAccess();
      }
      if (this.customProvidersDisposed) return;
      await this.replaceCustomProviderSettings(settings.providers);
    }

    if (
      revision !== this.modelSelectionRevision ||
      identity !== this.getModelRequestIdentity()
    )
      return;
    // 模型偏好由 provider 自持；磁盘上偏好的热更新留待第二轮方案。 （モデルの設定は provider 自身が保持する。ディスク上の設定のホットリロードは第 2 段階の方式で扱う予定）
    await this.adoptSavedModelFromSettings(settings.model?.name);
  }

  /**
   * Switch this session to the saved model when another process changed
   * `model.name` on disk. The switch stays session-scoped: the refresh reads
   * the file, it never writes the session's current model back to it.
   *
   * Models the refreshed catalog cannot resolve are skipped so a refresh never
   * strands the session on a model the router would reject.
   *
   * 日本語
   * 別プロセスがディスク上の `model.name` を変更した場合に、このセッションを保存済みのモデルへ切り替える。
   * 切替はセッション単位に留まる: 更新処理はファイルを読むだけで、セッションの現在モデルをファイルへ書き戻すことはない。
   *
   * 更新後のカタログで解決できないモデルはスキップする。更新によってセッションがルーターに拒否されるモデルで立ち往生しないようにするため。
   */
  private async adoptSavedModelFromSettings(
    nextSavedModel?: string,
  ): Promise<void> {
    if (!nextSavedModel || nextSavedModel === this.lastAppliedSavedModel)
      return;
    const revision = this.modelSelectionRevision;
    const identity = this.getModelRequestIdentity();
    const entry = await this.modelProviderManager.getModel(nextSavedModel);
    if (
      revision !== this.modelSelectionRevision ||
      identity !== this.getModelRequestIdentity() ||
      this.loadedSettings.merged.model?.name !== nextSavedModel
    )
      return;
    if (!entry) {
      runLogger.warn(
        `[config] Saved model "${nextSavedModel}" is not in the refreshed catalog; keeping "${this.getModel()}".`,
      );
      return;
    }
    if (entry.key !== this.getModel()) {
      if (!(await this.setModel(entry.key, true))) return;
    }
    this.lastAppliedSavedModel = nextSavedModel;
  }

  private getCustomProviderSettingsRecord():
    | Record<string, unknown>
    | undefined {
    const settings = this.customProviderSettings;
    if (
      typeof settings !== 'object' ||
      settings === null ||
      Array.isArray(settings)
    ) {
      return undefined;
    }
    return settings as Record<string, unknown>;
  }

  /** Apply an explicit local TUI settings edit to the live provider projection. （ローカル TUI での明示的な設定編集を、稼働中のプロバイダーのビューに適用する） */
  async replaceCustomProviderSettings(
    settings: unknown,
  ): Promise<CustomProvidersState> {
    if (this.customProvidersDisposed) {
      throw new Error('Custom Providers runtime has been disposed');
    }
    this.customProviderSettings = settings;
    const state = await this.activateCustomProvidersFromSettings();
    if (
      this.customProvidersDisposed ||
      settings !== this.customProviderSettings ||
      (state.status !== 'active' && state.status !== 'not_configured')
    )
      return state;

    const loaded = this.loadedSettings;
    const projectIds = new Set(
      loaded.isTrusted
        ? [
            ...Object.keys(loaded.project.settings.providers ?? {}),
            ...Object.keys(loaded.local.settings.providers ?? {}),
          ]
        : [],
    );
    const isProject = (id: string) =>
      projectIds.has(id) &&
      !Object.hasOwn(loaded.flag.settings.providers ?? {}, id);
    const entries = Object.entries(
      this.getCustomProviderSettingsRecord() ?? {},
    );
    await withModelRequestRetryConfig(this, () =>
      this.modelProviderManager.replaceCustomProviders(
        Object.fromEntries(entries.filter(([id]) => !isProject(id))),
        Object.fromEntries(entries.filter(([id]) => isProject(id))),
      ),
    );
    return state;
  }

  hasCustomProviderSettings(): boolean {
    const settings = this.getCustomProviderSettingsRecord();
    return settings !== undefined && Object.keys(settings).length > 0;
  }

  getCustomProviderManager(): CustomProviderManager {
    if (!this.customProviderManager) {
      throw new Error('CustomProviderManager is not provided by the framework');
    }
    return this.customProviderManager;
  }

  getCustomProviderRegistry(): CustomProviderRegistry {
    return this.customProviderRegistry;
  }

  canUseCustomProviders(): boolean {
    return this.customProviderAccess.state === 'allowed';
  }

  getModelRequestIdentity(): string {
    return getModelRequestIdentity(
      this.customProviderAccessMode,
      this.modelProviders,
    );
  }

  private isCustomProviderEntryEnabled(): boolean {
    return (
      !this.customProvidersDisposed &&
      this.customProviderAccessMode !== 'disabled'
    );
  }

  private getCustomProviderInactiveReason(): CustomProvidersInactiveReason {
    return this.customProviderAccessMode === 'disabled'
      ? 'remote_worker'
      : 'feature_disabled';
  }

  getCustomProviderAccessMode(): CustomProviderAccessMode {
    return this.customProviderAccessMode;
  }

  async ensureCustomProvidersAccess(): Promise<boolean> {
    await this.customProviderAccess.refresh();
    return this.canUseCustomProviders();
  }

  waitForCustomProviderAccess(options: {
    identity: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<void> {
    return this.customProviderAccess.waitUntilReady(options);
  }

  assertCustomProviderAccess(identity: string): void {
    this.customProviderAccess.assertReady(identity);
  }

  private onCustomProviderAccessChanged(
    state: CustomProviderAccessState,
  ): void {
    if (!this.customProvidersInitialized || this.customProvidersDisposed)
      return;
    if (state === 'allowed' && this.customProvidersState.status !== 'active') {
      void this.activateCustomProvidersFromSettings().catch((error: unknown) =>
        runLogger.warn('[custom-providers] Activation failed', error),
      );
    } else if (state === 'denied') {
      this.deactivateCustomProviders(this.getCustomProviderInactiveReason());
    }
  }

  async initializeCustomProviders(): Promise<void> {
    if (this.hasCustomProviderSettings()) {
      await this.ensureCustomProvidersAccess();
    }
    if (!this.customProvidersDisposed)
      await this.activateCustomProvidersFromSettings();
  }

  getCustomProvidersState(): CustomProvidersState {
    return this.customProvidersState;
  }

  /**
   * Tear down the custom-provider registry (routes + secrets) so no exit path
   * leaves a partially-active provider behind.
   *
   * 日本語
   * カスタムプロバイダーのレジストリ（ルートとシークレット）を破棄し、どの終了経路でも中途半端に有効なプロバイダーが残らないようにする。
   */
  private clearCustomProviderProjection(): void {
    this.customProviderRegistry.clear();
  }

  /**
   * Parse and activate local provider settings after the server catalog and
   * host-injected direct-connection overlays are ready, so model-key collision checks are stable.
   *
   * 日本語
   * サーバーのカタログと、ホストが注入する直接接続のオーバーレイの準備が整った後で、ローカルのプロバイダー設定を解析して有効化する。
   * こうすることでモデルキーの衝突チェックの結果が安定する。
   * 【補足】カスタムプロバイダー = ユーザーが settings.providers に定義した独自の LLM エンドポイント（OpenAI 互換 API 等）。
   */
  async activateCustomProvidersFromSettings(): Promise<CustomProvidersState> {
    const settings = this.customProviderSettings;
    const identity = this.getModelRequestIdentity();
    const listed = this.hasCustomProviderSettings()
      ? await this.modelProviderManager.listModels()
      : [];
    if (
      this.customProvidersDisposed ||
      settings !== this.customProviderSettings ||
      identity !== this.getModelRequestIdentity()
    )
      return this.customProvidersState;
    this.customProvidersInitialized = true;
    if (!this.hasCustomProviderSettings()) {
      this.clearCustomProviderProjection();
      this.customProvidersState = { status: 'not_configured' };
      return this.customProvidersState;
    }

    const allowed = this.canUseCustomProviders();
    runLogger.log('[custom-providers] Runtime access checked', {
      source: this.customProviderAccessMode,
      allowed,
    });
    const mainModelKey = this.getModel();
    const parsed = this.customProviderRegistry.replace(
      this.customProviderSettings,
      mainModelKey ? [mainModelKey] : [],
    );
    for (const issue of parsed.issues) {
      runLogger.warn('[custom-providers] Invalid provider configuration', {
        providerId: issue.providerId,
        field: issue.field,
        message: issue.message,
      });
    }

    if (parsed.providers.length === 0) {
      this.clearCustomProviderProjection();
      return this.publishCustomProvidersState({
        status: 'invalid_configuration',
        issues: parsed.issues,
      });
    }

    if (!allowed) {
      return this.deactivateCustomProviders(
        this.getCustomProviderInactiveReason(),
      );
    }

    const models = this.customProviderRegistry.getPublicModels();
    // Platform (and direct-connection) models own their keys; a local provider model may
    // not shadow one that the platform provider already lists.
    // プラットフォーム（および直接接続）のモデルは自分のキーを所有する。ローカルのプロバイダーモデルが、プラットフォームのプロバイダーが既に一覧に載せているキーを隠してはならない。
    const platformKeys = new Set(
      listed
        .filter((model) => model.source === 'qoder')
        .map((model) => model.key),
    );
    const rejected = models
      .map((model) => model.key)
      .filter((key) => platformKeys.has(key));
    if (rejected.length > 0) {
      const collisionIssues = rejected.map((key) => ({
        providerId: key.slice(0, key.indexOf('/')) || '*',
        field: 'models',
        message: `model key '${key}' conflicts with an existing catalog model`,
      }));
      this.clearCustomProviderProjection();
      return this.publishCustomProvidersState({
        status: 'invalid_configuration',
        issues: [...parsed.issues, ...collisionIssues],
      });
    }

    return this.publishCustomProvidersState({
      status: 'active',
      providerCount: parsed.providers.length,
      modelCount: models.length,
      ...(parsed.issues.length > 0 ? { issues: parsed.issues } : {}),
    });
  }

  /**
   * Records the new state and surfaces its non-fatal issues, so every exit of
   * activateCustomProvidersFromParsed reports the warnings that go with the
   * state it publishes. States assigned elsewhere either carry no issues
   * (`not_configured`, `inactive`) or are set while an error is already
   * being thrown, where the throw — not a warning — is the report.
   *
   * 日本語
   * 新しい状態を記録し、その致命的でない問題を表に出す。これにより activateCustomProvidersFromParsed のどの終了経路でも、
   * 公開する状態に伴う警告が報告される。他の場所で代入される状態は、問題を持たない（`not_configured`、`inactive`）か、
   * 既にエラーを投げている最中に設定されるもので、その場合は警告ではなく throw が報告手段になる。
   */
  private publishCustomProvidersState(
    state: CustomProvidersState,
  ): CustomProvidersState {
    this.customProvidersState = state;
    for (const warning of this.getCustomProviderConfigurationWarnings()) {
      coreEvents.emitFeedback('warning', warning);
    }
    return state;
  }

  getCustomProviderConfigurationWarnings(): readonly string[] {
    return formatCustomProviderConfigurationWarnings(this.customProvidersState);
  }

  deactivateCustomProviders(
    reason: CustomProvidersInactiveReason,
  ): CustomProvidersState {
    this.customProvidersState = {
      status: 'inactive',
      reason,
    };
    this.customProviderRegistry.clearCredentials();
    return this.customProvidersState;
  }

  /**
   * Recognize a configured provider key even when the current runtime shape
   * does not activate it, so explicit `-m provider/model` requests never leak
   * through to first-party servers.
   *
   * 日本語
   * 現在のランタイム形態では有効化されない場合でも、設定済みのプロバイダーキーを認識する。
   * 明示的な `-m provider/model` リクエストが、ファーストパーティのサーバーへ漏れて送られないようにするため。
   */
  isConfiguredCustomProviderModelKey(
    modelKey: string | undefined,
    listed?: Model,
  ): boolean {
    const settings = this.getCustomProviderSettingsRecord();
    if (!modelKey || !settings) {
      return false;
    }
    // Platform BYOK owns its listed key even if local settings use that key. （プラットフォームの BYOK（Bring Your Own Key）は、ローカル設定が同じキーを使っていても、一覧にあるそのキーを所有する）
    if (listed?.key === modelKey && listed.source === 'qoder') return false;
    const separator = modelKey.indexOf('/');
    if (separator <= 0) return false;
    const providerId = modelKey.slice(0, separator);
    return Object.prototype.hasOwnProperty.call(settings, providerId);
  }

  getTaskStore(): TaskStore {
    const sessionId = this.getSessionId();
    const taskListId = resolveTaskListId({
      sessionId: isInProcessTeammateFeatureEnabled()
        ? deriveSessionTeamName(sessionId)
        : sessionId,
    });
    if (!this.taskStore || this.taskStore.taskListId !== taskListId) {
      this.taskStore = new TaskStore(
        path.join(Storage.getGlobalConfigDir(), 'tasks'),
        taskListId,
      );
    }
    return this.taskStore;
  }

  getFileService(): FileDiscoveryService {
    if (!this.fileDiscoveryService) {
      this.fileDiscoveryService = new FileDiscoveryService(this.targetDir, {
        respectGitIgnore: this.fileFiltering.respectGitIgnore,
        respectBrandIgnore: this.fileFiltering.respectBrandIgnore,
        customIgnoreFilePaths: this.fileFiltering.customIgnoreFilePaths,
      });
    }
    return this.fileDiscoveryService;
  }

  getAcpMode(): boolean {
    return this.acpMode;
  }

  isParallelReadOnlyShellEnabled(): boolean {
    return this.parallelReadOnlyShell;
  }

  isParallelToolStreamingEnabled(): boolean {
    return this.parallelToolStreaming;
  }

  canRunAsyncRewakeHooks(): boolean {
    return this.interactive || this.canConsumeAsyncRewake;
  }

  getMcpInitializationWaitStrategy(): McpInitializationWaitStrategy {
    return this.mcpInitializationWaitStrategy;
  }

  getCliVersion(): string {
    return this.clientVersion;
  }

  async waitForMcpInit(): Promise<void> {
    if (this.mcpInitializationPromise) {
      await this.mcpInitializationPromise;
    }
  }

  /**
   * Returns all loaded plugins (replacing the extension system).
   * Plugins are pre-loaded and passed via ConfigParameters.
   *
   * 日本語
   * 読み込み済みのすべてのプラグインを返す（拡張システムの置き換え）。
   * プラグインは事前に読み込まれ、ConfigParameters 経由で渡される。
   */
  getPlugins(): LoadedPlugin[] {
    return this._plugins;
  }

  /**
   * Returns only enabled plugins.
   *
   * 日本語
   * 有効なプラグインだけを返す。
   */
  getEnabledPlugins(): LoadedPlugin[] {
    return this._plugins.filter((p) => p.enabled !== false);
  }

  /**
   * Replace the loaded plugins array at runtime (used by reload).
   *
   * 日本語
   * 実行時に、読み込み済みプラグインの配列を置き換える（再読込で使う）。
   */
  setPlugins(plugins: LoadedPlugin[]): void {
    this._plugins = plugins;
  }

  getPluginErrors(): PluginError[] {
    return [...this._pluginErrors, ...this._pluginSyncErrors];
  }

  /** Replace errors produced by the local plugin loading pass. （ローカルのプラグイン読み込み処理で発生したエラーを置き換える） */
  setPluginErrors(errors: PluginError[]): void {
    this._pluginErrors = errors;
  }

  /**
   * Replace errors reported by the managed plugin sync without erasing local
   * loader errors. A later successful sync passes an empty array to clear
   * stale failures.
   *
   * 日本語
   * 管理対象プラグインの同期で報告されたエラーを、ローカルのローダーエラーを消さずに置き換える。
   * 後続の同期が成功したら空配列を渡して、古い失敗をクリアする。
   */
  setPluginSyncErrors(errors: PluginError[]): void {
    this._pluginSyncErrors = errors;
  }

  private _pluginInstallPromise: Promise<unknown> | null = null;

  setPluginInstallPromise(promise: Promise<unknown>): void {
    this._pluginInstallPromise = promise;
  }

  getPluginInstallPromise(): Promise<unknown> | null {
    return this._pluginInstallPromise;
  }

  /**
   * Bin paths from enabled plugins, prepended to the Bash tool's PATH so
   * executables shipped in `<plugin>/bin/` can be invoked as bare commands.
   *
   * 日本語
   * 有効なプラグインの bin パス。Bash ツールの PATH の先頭に追加され、`<plugin>/bin/` に同梱された実行ファイルをコマンド名だけで実行できるようにする。
   */
  getPluginBinPaths(): string[] {
    return this.getEnabledPlugins()
      .map((p) => p.binPath)
      .filter((p): p is string => p !== undefined);
  }

  getEnableExtensionReloading(): boolean {
    return this.enableExtensionReloading;
  }

  isPlanEnabled(): boolean {
    return this.planEnabled;
  }

  isTasksEnabled(): boolean {
    return this.tasksEnabled;
  }

  isWorktreeEnabled(): boolean {
    return resolveWorktreeEnabled();
  }

  getApprovedPlanPath(): string | undefined {
    return this.approvedPlanPath;
  }

  setApprovedPlanPath(path: string | undefined): void {
    this.approvedPlanPath = path;
  }

  /**
   * Store allowed prompts declared by exit_plan_mode for the implementation phase.
   * These are semantic Bash command categories pre-authorized by the model during plan approval.
   *
   * 日本語
   * exit_plan_mode が宣言した、実装フェーズ用の許可プロンプトを保存する。
   * これらは、プラン承認時にモデルが事前承認を得た、意味ベースの Bash コマンドのカテゴリ。
   */
  setAllowedPrompts(prompts: Array<{ tool: 'Bash'; prompt: string }>): void {
    this._preApprovedPrompts = prompts ?? [];
  }

  /**
   * Get the pre-approved Bash prompts for the current implementation phase.
   *
   * 日本語
   * 現在の実装フェーズで事前承認されている Bash プロンプトを取得する。
   */
  getPreApprovedPrompts(): ReadonlyArray<{ tool: 'Bash'; prompt: string }> {
    return this._preApprovedPrompts;
  }

  isAgentsEnabled(): boolean {
    return this.enableAgents;
  }

  getAllowedAgentSources(): AgentSource[] | undefined {
    return this.allowedAgentSources;
  }

  isAgentSourceAllowed(source: AgentSource): boolean {
    // Plugin source is always allowed — plugins are gated by enabledPlugins,
    // not by --setting-sources.
    // プラグインのソースは常に許可する。プラグインは --setting-sources ではなく enabledPlugins で制御されるため。
    if (source === 'plugin') return true;
    if (!this.allowedAgentSources) return true;
    return this.allowedAgentSources.includes(source);
  }

  /**
   * Checks whether a given setting source is allowed by the --setting-sources
   * flag. Valid CLI values are: user, project, local. Plugin source is always
   * allowed (gated by enabledPlugins, not by this flag). When the flag is not
   * provided, all sources are allowed.
   *
   * 日本語
   * 指定された設定ソースが --setting-sources フラグで許可されているかを確認する。CLI で有効な値は user、project、local。
   * プラグインのソースは常に許可される（このフラグではなく enabledPlugins で制御される）。フラグが指定されていなければ、すべてのソースが許可される。
   */
  isSettingSourceAllowed(source: string): boolean {
    if (source === 'plugin') return true;
    if (!this.settingSources) return true;
    return this.settingSources.includes(source);
  }

  getInlineAgentsJson(): string | undefined {
    return this.inlineAgentsJson;
  }

  getSessionAgent(): string | undefined {
    return this.sessionAgent;
  }

  getCustomSystemPrompt(): string | undefined {
    return this.customSystemPrompt;
  }

  getAppendSystemPrompt(): string | undefined {
    return this.appendSystemPrompt;
  }

  /**
   * Returns the resolved session agent definition, or undefined if no session
   * agent is configured or the named agent was not found.
   *
   * 日本語
   * 解決済みのセッションエージェント定義を返す。セッションエージェントが設定されていないか、指定の名前のエージェントが見つからなければ undefined。
   */
  getSessionAgentDefinition(): AgentDefinition | undefined {
    return this.sessionAgentDefinition;
  }

  /**
   * Returns the session agent definition adapted to the AgentDefinitionLike
   * interface for use by buildEffectiveSystemPrompt (Priority 1 path).
   *
   * 日本語
   * buildEffectiveSystemPrompt（優先度 1 の経路）で使うために、AgentDefinitionLike インターフェースに合わせたセッションエージェント定義を返す。
   */
  getSessionAgentDefinitionLike(): AgentDefinitionLike | undefined {
    const def = this.sessionAgentDefinition;
    if (!def) return undefined;
    return toAgentDefinitionLike(def, {
      config: this,
      toolRegistry: this._toolRegistry,
    });
  }

  isEventDrivenSchedulerEnabled(): boolean {
    return this.enableEventDrivenScheduler;
  }

  getNoBrowser(): boolean {
    return this.noBrowser;
  }

  getAgentsSettings(): AgentSettings {
    return this.agents;
  }

  isBrowserLaunchSuppressed(): boolean {
    return this.getNoBrowser() || !shouldAttemptBrowserLaunch();
  }

  getSummarizeToolOutputConfig():
    | Record<string, SummarizeToolOutputSettings>
    | undefined {
    return this.summarizeToolOutput;
  }

  /**
   * Returns 'true' if the folder trust feature is enabled.
   *
   * 日本語
   * フォルダ信頼（folder trust）機能が有効なら 'true' を返す。
   */
  getFolderTrust(): boolean {
    return this.folderTrust;
  }

  /**
   * Returns 'true' if the workspace is considered "trusted".
   * 'false' for untrusted.
   *
   * 日本語
   * ワークスペースが「信頼済み」とみなされるなら 'true'、信頼されていなければ 'false' を返す。
   * 【補足】フォルダ信頼: 初めて開くディレクトリのプロジェクト設定（.qwen/settings.json の権限ルール・フック・MCP 等）を、
   * ユーザーが信頼を承認するまで読み込まない安全機構。悪意あるリポジトリを開いただけでコマンドが実行されるのを防ぐ。
   */
  isTrustedFolder(): boolean {
    // Default to untrusted if folder trust is enabled and no explicit value is set. （フォルダ信頼が有効で明示的な値が無ければ、未信頼をデフォルトとする）
    return this.folderTrust ? (this.trustedFolder ?? false) : true;
  }

  /**
   * Updates the trusted folder state at runtime without requiring a process restart.
   * This is called when the user makes a trust decision via the folder trust dialog
   * or the /permissions command.
   *
   * 日本語
   * プロセスを再起動せずに、実行時に信頼済みフォルダの状態を更新する。
   * ユーザーがフォルダ信頼ダイアログや /permissions コマンドで信頼の判断をしたときに呼ばれる。
   */
  setTrustedFolder(isTrusted: boolean): void {
    if (this.trustedFolder === isTrusted) return;
    this.trustedFolder = isTrusted;

    if (isTrusted) {
      // Project-level rules were unreadable while the workspace was untrusted,
      // so deny/allow/ask from <project>/.qwen/settings.json had never been
      // applied. Read them now and merge: replacing would drop the rules from
      // the sources that were readable all along. Anything already waiting on a
      // decision gets re-checked by the module against the new set.
      // ワークスペースが未信頼の間はプロジェクトレベルのルールを読めなかったので、<project>/.qwen/settings.json の deny/allow/ask は一度も適用されていない。
      // ここで読み込んでマージする: 置き換えてしまうと、最初から読めていたソースのルールが失われるため。
      // 判断待ちのものは、権限モジュールが新しいルール集合に照らして再チェックする。
      const accessor = createSettingsAccessor({ storage: this.storage });
      const trustGatedRules = loadAllPermissionRulesFromDisk(accessor).filter(
        (rule) =>
          rule.source === 'projectSettings' || rule.source === 'localSettings',
      );

      if (trustGatedRules.length > 0) {
        this.permission?.setRules(rulesToPermissionRules(trustGatedRules), {
          merge: true,
        });
      }

      // 启动期因未信任被降级的请求模式，信任后恢复；仍受限时保持降级。 （起動時に未信頼のため格下げされた要求モードを、信頼後に元に戻す。まだ制限がある場合は格下げのまま）
      if (
        this.requestedPermissionMode !== this.getPermissionMode() &&
        this.getLocalPermissionModeRestriction(this.requestedPermissionMode) ===
          undefined
      ) {
        this.setPermissionMode(this.requestedPermissionMode);
      }
    }

    coreEvents.emitTrustChanged(this.getSessionId(), isTrusted);

    // Reload trust-dependent subsystems. AgentRegistry reloads via
    // its own TrustChanged listener; MCP, hooks, and skills are
    // reloaded directly here since Config owns them.
    // 信頼に依存するサブシステムを再読込する。AgentRegistry は自身の TrustChanged リスナーで再読込する。
    // MCP・フック・スキルは Config が所有しているので、ここで直接再読込する。
    if (isTrusted) {
      this.mcpClientManager?.initialize()?.catch((e) => {
        runLogger.error(
          '[Config] Failed to start MCP servers after trust change:',
          e,
        );
      });
      // 普通配置启动不包含插件 MCP；首次信任后重试此前被信任门禁跳过的插件。 （通常の設定起動ではプラグインの MCP は含まれない。初めて信頼されたときに、それまで信頼ゲートでスキップされていたプラグインを再試行する）
      this.startPluginMcpServers().catch((e) => {
        runLogger.error(
          '[Config] Failed to start plugin MCP servers after trust change:',
          e,
        );
      });
      this.reloadHooks().catch((e) => {
        runLogger.error(
          '[Config] Failed to reload hooks after trust change:',
          e,
        );
      });
      this.memoryContextManager?.refresh()?.catch((e) => {
        runLogger.error(
          '[Config] Failed to refresh memory context after trust change:',
          e,
        );
      });
    }
    // SkillResource applies trust in both directions. Reload when trust is
    // revoked as well, otherwise project Skills remain in the resource
    // snapshot.
    // SkillResource は信頼の付与・取り消しの両方向を反映する。信頼が取り消されたときも再読込しないと、
    // プロジェクトのスキルがリソースのスナップショットに残ってしまう。
    this.reloadSkills()?.catch((e) => {
      runLogger.error(
        '[Config] Failed to reload skills after trust change:',
        e,
      );
    });
  }

  /**
   * Get the current FileSystemService
   *
   * 日本語
   * 現在の FileSystemService を取得する。
   */
  getFileSystemService(): FileSystemService {
    return this.fileSystemService;
  }

  /**
   * Checks if a given absolute path is allowed for file system operations.
   * A path is allowed if it's within the workspace context or the project's temporary directory.
   *
   * 日本語
   * 指定された絶対パスがファイルシステム操作で許可されているかを確認する。
   * ワークスペースコンテキスト内か、プロジェクトの一時ディレクトリ内であれば許可される。
   * 【補足】ツール（read/write/edit 等）が対象パスを検査する際の基準。シンボリックリンクを実体パスに解決（resolveToRealPath）してから判定するため、リンク経由でワークスペース外に抜けることを防ぐ。
   *
   * @param absolutePath The absolute path to check. （確認する絶対パス）
   * @returns true if the path is allowed, false otherwise. （許可されていれば true、そうでなければ false）
   */
  isPathAllowed(absolutePath: string): boolean {
    const resolvedPath = resolveToRealPath(absolutePath);

    const workspaceContext = this.getWorkspaceContext();
    if (workspaceContext.isPathWithinWorkspace(resolvedPath)) {
      return true;
    }

    const projectTempDir = this.storage.getProjectTempDir();
    const resolvedTempDir = resolveToRealPath(projectTempDir);

    if (isSubpath(resolvedTempDir, resolvedPath)) {
      return true;
    }

    // Plans directory is always writable.
    // plansDir lives outside the workspace (e.g. ~/${CONFIG_DIR}/plans/) but must be
    // accessible for plan file writes in plan mode.
    // プランのディレクトリは常に書き込み可能。
    // plansDir はワークスペースの外（例: ~/${CONFIG_DIR}/plans/）にあるが、プランモードでプランファイルを書き込むためにアクセスできる必要がある。
    const plansDir = this.storage.getPlansDir();
    const resolvedPlansDir = resolveToRealPath(plansDir);

    if (isSubpath(resolvedPlansDir, resolvedPath)) {
      return true;
    }

    // Agent 记忆属于原项目，不随 Worktree 切换；仅放行记忆目录，
    // 不把原 checkout 的其他文件重新加入可写 workspace。
    // エージェントのメモリは元のプロジェクトに属し、Worktree の切替に追従しない。メモリディレクトリだけを許可し、
    // 元の checkout のその他のファイルを書き込み可能なワークスペースに戻すことはしない。
    const projectRoot = resolveToRealPath(this.storage.getProjectRoot());
    if (isAgentMemoryPath(resolvedPath, projectRoot)) {
      return true;
    }

    return false;
  }

  /**
   * Validates if a path is allowed and returns a detailed error message if not.
   *
   * 日本語
   * パスが許可されているかを検証し、許可されていなければ詳細なエラーメッセージを返す。
   *
   * @param absolutePath The absolute path to validate. （検証する絶対パス）
   * @param checkType The type of access to check ('read' or 'write'). Defaults to 'write' for safety. （確認するアクセス種別。安全のため既定は 'write'）
   * @returns An error message string if the path is disallowed, null otherwise. （許可されていなければエラーメッセージ文字列、許可されていれば null）
   */
  validatePathAccess(
    absolutePath: string,
    checkType: 'read' | 'write' = 'write',
  ): string | null {
    // For read operations, check read-only paths first （読み取り操作では、まず読み取り専用パスを確認する）
    if (checkType === 'read') {
      if (this.getWorkspaceContext().isPathReadable(absolutePath)) {
        return null;
      }
    }

    // Then check standard allowed paths (Workspace + Temp)
    // This covers 'write' checks and acts as a fallback/temp-dir check for 'read'
    // 次に標準の許可パス（ワークスペース + 一時ディレクトリ）を確認する。
    // これは 'write' のチェックを兼ね、'read' に対しては一時ディレクトリのチェックとしてのフォールバックになる。
    if (this.isPathAllowed(absolutePath)) {
      return null;
    }

    const workspaceDirs = this.getWorkspaceContext().getDirectories();
    const projectTempDir = this.storage.getProjectTempDir();
    return `Path not in workspace: Attempted path "${absolutePath}" resolves outside the allowed workspace directories: ${workspaceDirs.join(', ')} or the project temp directory: ${projectTempDir}`;
  }

  /**
   * Set a custom FileSystemService
   *
   * 日本語
   * カスタムの FileSystemService を設定する。
   */
  setFileSystemService(fileSystemService: FileSystemService): void {
    this.fileSystemService = fileSystemService;
  }

  getCompressionConfig(): CompressionConfig {
    return this.compressionConfig;
  }

  /**
   * Returns whether the user has access to Pro models.
   *
   * 日本語
   * ユーザーが Pro モデルへのアクセス権を持つかを返す。
   * 【注意: 実装との差異】メソッド名は「NoAccess（アクセス権が無いか）」で、戻り値 true は「アクセス権なし」を意味する。説明文の「has access」とは真偽が逆に読めるので注意。
   */
  async getProModelNoAccess(): Promise<boolean> {
    return this.getProModelNoAccessSync();
  }

  /**
   * Returns whether the user has access to Pro models synchronously.
   *
   * 日本語
   * ユーザーが Pro モデルへのアクセス権を持つかを同期的に返す。
   * 【注意: 実装との差異】上と同様、戻り値は「アクセス権が無いか」。常に false（＝アクセス可）を返す。
   */
  getProModelNoAccessSync(): boolean {
    // First-party auth always has access to Pro models （ファーストパーティ認証では常に Pro モデルにアクセスできる）
    return false;
  }

  /**
   * Returns whether Gen 3.1 Pro has been launched.
   *
   * 日本語
   * Gen 3.1 Pro がリリース済みかを返す。
   */
  async getGen31Launched(): Promise<boolean> {
    return this.getGen31LaunchedSync();
  }

  /**
   * Returns whether Gen 3.1 Flash Lite has been launched.
   *
   * 日本語
   * Gen 3.1 Flash Lite がリリース済みかを返す。
   */
  async getGen31FlashLiteLaunched(): Promise<boolean> {
    return this.getGen31FlashLiteLaunchedSync();
  }

  /**
   * Returns whether the custom tool model should be used.
   *
   * 日本語
   * カスタムのツールモデルを使うべきかを返す。
   */
  async getUseCustomToolModel(): Promise<boolean> {
    // First-party auth uses the custom tool model （ファーストパーティ認証ではカスタムのツールモデルを使う）
    return true;
  }

  /**
   * Returns whether the custom tool model should be used.
   *
   * 日本語
   * カスタムのツールモデルを使うべきかを返す（同期版）。
   */
  getUseCustomToolModelSync(): boolean {
    // First-party auth uses the custom tool model （ファーストパーティ認証ではカスタムのツールモデルを使う）
    return true;
  }

  /**
   * Returns whether Gen 3.1 has been launched.
   *
   * 日本語
   * Gen 3.1 がリリース済みかを返す。
   * 【補足】以上の Pro/Gen 系メソッドは上流（Gemini CLI）由来の互換 API で、このリポジトリでは固定値を返すだけ。
   */
  getGen31LaunchedSync(): boolean {
    return true;
  }

  /**
   * Returns whether Gen 3.1 Flash Lite has been launched.
   *
   * 日本語
   * Gen 3.1 Flash Lite がリリース済みかを返す。
   */
  getGen31FlashLiteLaunchedSync(): boolean {
    return true;
  }

  isSkillsSupportEnabled(): boolean {
    return this.skillsSupport;
  }

  /** Whether this workspace loads project and nested `.agents/skills`. （このワークスペースがプロジェクトおよび入れ子の `.agents/skills` を読み込むか） */
  shouldLoadSkillsFromAgentsDirectory(): boolean {
    return this.loadSkillsFromAgentsDirectory;
  }

  /** Whether this session consumes the shared user compatibility skills. （このセッションが共有のユーザー互換スキルを利用するか） */
  shouldLoadUserSkillsFromAgentsDirectory(): boolean {
    return this.loadSkillsFromAgentsDirectory;
  }

  /**
   * Subscribe to changes in the CLI's applied Skill runtime view. Returns
   * an unsubscribe function. Once initial Skill discovery has completed, late
   * subscribers are replayed once so consumers can repair startup races
   * without knowing the scoped resource internals.
   *
   * 日本語
   * CLI が適用したスキルのランタイムビューの変更を購読する。購読解除関数を返す。
   * 最初のスキル探索が完了した後に購読した遅い購読者には 1 回だけ再通知（replay）するので、利用側はスコープ付きリソースの内部を
   * 知らなくても起動時の競合を修復できる。
   */
  onSkillChange(
    listener: () => void,
    options: { replay?: boolean } = {},
  ): () => void {
    this.skillChangeListeners.add(listener);
    if (options.replay !== false && this.skillChangeVersion > 0) {
      const replayVersion = this.skillChangeVersion;
      queueMicrotask(() => {
        if (!this.skillChangeListeners.has(listener)) return;
        this.deliverSkillChange(listener, replayVersion);
      });
    }
    return () => {
      this.skillChangeListeners.delete(listener);
      this.deliveredSkillChangeVersions.delete(listener);
    };
  }

  /**
   * Notifies runtime consumers after in-memory skill availability changes.
   * Use this when skills have already been updated without a filesystem reload,
   * such as JIT discovery in a workspace subdirectory. This invalidates cached
   * skill-dependent prompt sections and refreshes the slash-command catalog.
   *
   * 日本語
   * メモリ上のスキルの利用可否が変わった後で、実行時の利用者へ通知する。
   * ファイルシステムからの再読込なしにスキルが既に更新された場合（例: ワークスペースのサブディレクトリでの JIT 探索）に使う。
   * スキルに依存するプロンプトのセクションのキャッシュを無効化し、スラッシュコマンドの一覧を更新する。
   */
  notifySkillsChanged(): void {
    this._promptAssembler?.clearCache();
    this.updateSystemInstructionIfInitialized();
    this.emitSkillChange();
  }

  private emitSkillChange(): void {
    this.skillChangeVersion++;
    // 'skills' is the channel slashCommandProcessor subscribes to for
    // debounced command-catalog reloads. Do not also subscribe to 'commands'
    // below — both fire here, so that would rebuild the catalog twice.
    // 'skills' は slashCommandProcessor が、デバウンス付きのコマンド一覧再読込のために購読しているチャネル。
    // 下の 'commands' も購読してはならない。ここでは両方が発火するので、一覧が 2 回作り直されてしまう。
    this.startupRuntime.emitChange('skills');
    this.startupRuntime.emitChange('commands');
    if (this.skillChangeDispatchQueued) {
      return;
    }
    this.skillChangeDispatchQueued = true;
    queueMicrotask(() => {
      this.skillChangeDispatchQueued = false;
      const dispatchVersion = this.skillChangeVersion;
      for (const listener of [...this.skillChangeListeners]) {
        this.deliverSkillChange(listener, dispatchVersion);
      }
    });
  }

  private deliverSkillChange(listener: () => void, version: number): void {
    if ((this.deliveredSkillChangeVersions.get(listener) ?? 0) >= version) {
      return;
    }
    this.deliveredSkillChangeVersions.set(listener, version);
    try {
      listener();
    } catch {
      // Don't let one skill-change consumer break the others. （1 つのスキル変更購読者の失敗で、他の購読者が動かなくならないようにする）
    }
  }

  /** Connect this session's Settings manager to shared SettingsService sources. （このセッションの Settings マネージャーを、共有の SettingsService のソースに接続する） */
  private initializeSettingsWatcher(): void {
    if (this.settingsWatchStarted || !this.sessionSettingsManager) return;
    this.settingsWatchStarted = true;
    void this.sessionSettingsManager
      .watchChanges({
        acceptChange: async (source, filePath) => {
          try {
            const result = await this.getHookSystem()?.fireConfigChangeEvent(
              source,
              filePath,
            );
            return {
              accepted: !result || !hasBlockingResult(result),
              // A hook can edit settings before this session adopts the change. （このセッションが変更を採用する前に、フックが設定を編集する可能性がある）
              refreshSource: !!result && result.hooksSkipped !== true,
            };
          } catch (error) {
            runLogger.error(
              `[Config] ConfigChange hook failed: ${error instanceof Error ? error.message : String(error)}`,
            );
            return true;
          }
        },
        onChange: (source) => {
          if (this.settingsWatchDisposed) return;
          void this.reloadAfterExternalSettingsChange(source);
        },
      })
      .then((unwatch) => {
        this.settingsWatchRetryAttempt = 0;
        if (this.settingsWatchDisposed) unwatch();
        else this.settingsUnwatch = unwatch;
      })
      .catch((err) => {
        this.settingsWatchStarted = false;
        runLogger.error(
          `[Config] Failed to initialize settings watcher: ${err instanceof Error ? err.message : String(err)}`,
        );
        const retryDelayMs =
          SETTINGS_WATCH_RETRY_DELAYS_MS[this.settingsWatchRetryAttempt];
        if (
          retryDelayMs !== undefined &&
          !this.settingsWatchDisposed &&
          !this.settingsWatchRetryTimer
        ) {
          this.settingsWatchRetryAttempt += 1;
          this.settingsWatchRetryTimer = setTimeout(() => {
            this.settingsWatchRetryTimer = undefined;
            if (!this.settingsWatchDisposed) this.initializeSettingsWatcher();
          }, retryDelayMs);
          this.settingsWatchRetryTimer.unref?.();
        }
      });
  }

  private async reloadAfterExternalSettingsChange(
    source: string,
  ): Promise<void> {
    try {
      await this.onExternalSettingsChange?.();
    } catch (err) {
      runLogger.error(
        `[Config] Failed to refresh settings after external change (${source}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    const results = await Promise.allSettled([
      this.reloadHooks('settings-event'),
      this.reloadSkills(),
    ]);
    const labels = ['hooks', 'skills'];
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        runLogger.error(
          `[Config] Failed to reload ${labels[index]} after settings change (${source}): ${
            result.reason instanceof Error
              ? result.reason.message
              : String(result.reason)
          }`,
        );
      }
    }
  }

  /**
   * Reloads skills by re-discovering them from extensions and local directories.
   * Uses a coalescing guard: at most one reload runs at a time, and concurrent
   * requests are coalesced into a single follow-up reload.
   *
   * 日本語
   * 拡張とローカルディレクトリからスキルを再探索して再読込する。
   * 合流（coalescing）ガードを使う: 同時に実行される再読込は最大 1 つで、並行した要求は 1 回の追加の再読込にまとめられる。
   */
  async reloadSkills(): Promise<void> {
    if (!this.skillsSupport) {
      return;
    }

    if (this.resourceProject) {
      const views = this.getOrCreateResourceViews();
      await views.ready;
      // Refresh the project scope silently first, then reload user with
      // notify: the user resource is process-shared, so its notification
      // reaches every workspace's session exactly once and each listener
      // already reads the freshest project view.
      // まずプロジェクトスコープを通知なしで更新し、その後ユーザー側を通知付きで再読込する。ユーザーリソースはプロセス共有なので、
      // その通知は各ワークスペースのセッションにちょうど 1 回ずつ届き、各リスナーは既に最新のプロジェクトビューを読める。
      await views.project.project.reloadSkills({ notify: false });
      await views.user.reloadSkills({ notify: true });
      // Notify every sharing session; a subscriber failure rejects this reload. （共有しているすべてのセッションに通知する。購読者が失敗するとこの再読込は reject される）
      return;
    }

    await this.reloadSkillsFromResourceSnapshot();
  }

  /**
   * Rebuilds the CLI's existing builtin/plugin/session view from the latest
   * resource Skill snapshot. Resource-owned file changes enter here after the
   * scoped resources have already refreshed their snapshots.
   *
   * 日本語
   * 最新のリソースのスキルスナップショットから、CLI の既存の builtin/plugin/session ビューを作り直す。
   * リソースが所有するファイルの変更は、スコープ付きリソースがスナップショットを更新した後でここに入ってくる。
   */
  private async reloadSkillsFromResourceSnapshot(): Promise<void> {
    if (!this.skillsSupport) {
      return;
    }

    // If a reload is already in flight, mark that we need another round and wait （既に再読込が進行中なら、もう 1 周必要だと印を付けて待つ）
    if (this.reloadSkillsInFlight) {
      this.reloadSkillsPendingAfter = true;
      await this.reloadSkillsInFlight;
      return;
    }

    do {
      this.reloadSkillsPendingAfter = false;
      this.reloadSkillsInFlight = this.doReloadSkills();
      try {
        await this.reloadSkillsInFlight;
      } finally {
        this.reloadSkillsInFlight = null;
      }
    } while (this.reloadSkillsPendingAfter);
  }

  /**
   * Actual reload implementation, extracted for the coalescing guard.
   *
   * 日本語
   * 実際の再読込の実装。合流ガードのために切り出している。
   */
  private async doReloadSkills(): Promise<void> {
    await this.readManagedSkills();
    if (this.onReload) {
      const refreshed = await this.onReload();
      this.disabledSkills = refreshed.disabledSkills ?? [];
      this.getSkillManager().setAdminSettings(
        refreshed.adminSkillsEnabled ?? this.adminSkillsEnabled,
      );
    }

    this.getSkillManager().setDisableBuiltinSkills(this.disableBuiltinSkills);
    this.getSkillManager().setEnabledBuiltinSkills(this.enableBuiltinSkills);

    if (this.getSkillManager().isAdminEnabled()) {
      await this.getSkillManager().discoverSkills({
        allowedSources: this.allowedAgentSources,
        plugins: this.getEnabledPlugins(),
        emitToFeed: false,
        resourceSkills: this.skillResourceSnapshot?.skills ?? [],
        managedSkills: this.managedSkills,
        resourceSkillLoadErrors: this.skillResourceSnapshot?.loadErrors ?? [],
        config: this,
      });
      this.getSkillManager().setDisabledSkills(this.disabledSkills);
      this.getSkillManager().setSkillVisibilityOverrides(
        this.skillVisibilityOverrides,
      );

      // ActivateSkillTool is intentionally kept registered with its static
      // schema. Skill availability is refreshed through SkillManager and the
      // skill-list attachment, without mutating the request tool table.
      // ActivateSkillTool は意図的に静的スキーマのまま登録しておく。スキルの利用可否は SkillManager とスキル一覧の添付情報を通じて更新し、
      // リクエストのツール表は変更しない。
    } else {
      this.getSkillManager().clearSkills();
    }

    this.notifySkillsChanged();
  }

  /**
   * Reloads agent settings with a coalescing guard so that concurrent callers
   * collapse into at most one follow-up round instead of racing.
   * Fires a ConfigChange hook before reloading — if blocked, the reload is skipped.
   *
   * 日本語
   * 並行した呼び出しが競合せず、最大 1 回の追加ラウンドにまとまるよう、合流ガード付きでエージェント設定を再読込する。
   * 再読込の前に ConfigChange フックを発火し、ブロックされた場合は再読込をスキップする。
   * 【補足】合流ガードの仕組み:
   * 1. 実行中でなければ doReloadAgents() を実行し、そのフラグを立てる。
   * 2. 実行中に別の要求が来たら「後でもう 1 回」フラグ（PendingAfter）だけ立てて、進行中の処理を待つ。
   * 3. 実行が終わったときにフラグが立っていれば 1 回だけ再実行する。こうして N 回の要求が最大 2 回の実行に圧縮される。
   */
  async reloadAgents(): Promise<void> {
    // If a reload is already in flight, mark that we need another round and wait （既に再読込が進行中なら、もう 1 周必要だと印を付けて待つ）
    if (this.reloadAgentsInFlight) {
      this.reloadAgentsPendingAfter = true;
      await this.reloadAgentsInFlight;
      return;
    }

    do {
      this.reloadAgentsPendingAfter = false;
      this.reloadAgentsInFlight = this.doReloadAgents();
      try {
        await this.reloadAgentsInFlight;
      } finally {
        this.reloadAgentsInFlight = null;
      }
    } while (this.reloadAgentsPendingAfter);
  }

  /**
   * Actual agent reload implementation, extracted for the coalescing guard.
   *
   * 日本語
   * 実際のエージェント再読込の実装。合流ガードのために切り出している。
   */
  private async doReloadAgents(): Promise<void> {
    // Fire ConfigChange hook before applying the reload （再読込を適用する前に ConfigChange フックを発火する）
    try {
      const hookResult =
        await this.getHookSystem()?.fireConfigChangeEvent('agents');
      if (hookResult && hasBlockingResult(hookResult)) {
        const reason =
          hookResult.finalOutput?.getEffectiveReason?.() ||
          hookResult.allOutputs
            .map((o) => o.reason)
            .filter(Boolean)
            .join('; ') ||
          'unknown reason';
        runLogger.debug(
          `[Config] ConfigChange hook blocked agents reload: ${reason}`,
        );
        return;
      }
    } catch {
      // Don't let hook errors prevent legitimate agent reloads （フックのエラーで正当なエージェントの再読込を妨げない）
    }

    if (this.onReload) {
      const refreshed = await this.onReload();
      if (refreshed.agents) {
        this.agents = refreshed.agents;
      }
    }

    if (this.resourceProject) {
      const views = this.getOrCreateResourceViews();
      await views.ready;
      await Promise.all([
        views.user.reloadAgents(),
        views.project.project.reloadAgents(),
      ]);
    }
  }

  /**
   * Reloads hook definitions from disk via the onReload callback,
   * then re-initializes the hook registry so changes take effect
   * without restarting the session.
   * Uses a coalescing guard: at most one reload runs at a time, and
   * concurrent requests are coalesced into a single follow-up reload.
   *
   * 日本語
   * onReload コールバック経由でディスクからフック定義を再読込し、その後フックレジストリを再初期化して、
   * セッションを再起動せずに変更を反映する。
   * 合流ガードを使う: 同時に実行される再読込は最大 1 つで、並行した要求は 1 回の追加の再読込にまとめられる。
   */
  async reloadHooks(
    source: 'manual' | 'settings-event' = 'manual',
  ): Promise<void> {
    if (!this.onReload) return;
    if (source === 'manual') this.reloadHooksNeedsManualSettingsRefresh = true;

    if (this.reloadHooksInFlight) {
      this.reloadHooksPendingAfter = true;
      await this.reloadHooksInFlight;
      return;
    }

    do {
      this.reloadHooksPendingAfter = false;
      this.reloadHooksInFlight = this.doReloadHooks();
      try {
        await this.reloadHooksInFlight;
      } catch (error) {
        coreEvents.emit(CoreEvent.HookDiagnosticsChanged, {
          sessionId: this.getSessionId(),
          failed: true,
        });
        throw error;
      } finally {
        this.reloadHooksInFlight = null;
      }
    } while (this.reloadHooksPendingAfter);
  }

  /**
   * Actual hook reload implementation, extracted for the coalescing guard.
   *
   * 日本語
   * 実際のフック再読込の実装。合流ガードのために切り出している。
   */
  private async doReloadHooks(): Promise<void> {
    if (!this.onReload) return;

    const needsManualRefresh = this.reloadHooksNeedsManualSettingsRefresh;
    this.reloadHooksNeedsManualSettingsRefresh = false;
    if (needsManualRefresh) {
      this.onSettingsCacheInvalidate?.();
      this.onManualSettingsReload?.();
    }

    const refreshed = await this.onReload();
    this.updateHookDefinitions({
      hooks: refreshed.hooks,
      projectHooks: refreshed.projectHooks,
      localHooks: refreshed.localHooks,
      userHooks: refreshed.userHooks,
      flagHooks: refreshed.flagHooks,
    });

    // Re-initialize hook registry with the updated definitions.
    // Same pattern used by setTrustedFolder() — initialize() preserves
    // Runtime-sourced entries and re-processes config-sourced hooks.
    // 更新された定義でフックレジストリを再初期化する。
    // setTrustedFolder() と同じパターン: initialize() は Runtime 由来のエントリを保持し、設定由来のフックを処理し直す。
    await this.hookSystem?.initialize({ emitToFeed: false });

    runLogger.debug('[Config] Hooks reloaded from settings');
  }

  isInteractive(): boolean {
    return this.interactive;
  }

  getUseRipgrep(): boolean {
    return this.useRipgrep;
  }

  getUseBackgroundColor(): boolean {
    return this.useBackgroundColor;
  }

  getUseAlternateBuffer(): boolean {
    return this.useAlternateBuffer;
  }

  getUseTerminalBuffer(): boolean {
    return this.useTerminalBuffer;
  }

  getUseRenderProcess(): boolean {
    return this.useRenderProcess;
  }

  getLanguage(): string | undefined {
    return this.language;
  }

  /**
   * Returns the resolved output style for this session, or `undefined`
   * when the default style is active. Selection changes take effect only at
   * the next conversation reset; `'default'` maps to `undefined` so the
   * assembler never emits `# Output Style: default`.
   *
   * 日本語
   * このセッションの解決済み出力スタイルを返す。既定スタイルが有効なら `undefined`。
   * 選択の変更は次の会話リセット時にのみ反映される。アセンブラが `# Output Style: default` を出力しないよう、`'default'` は `undefined` に対応付ける。
   */
  getOutputStyle(): ResolvedOutputStyle | undefined {
    return this.outputStyleManager.getOutputStyle();
  }

  /**
   * Resolves the session output style from built-in, plugin, user, and project
   * sources. Called once during Config initialization, after additional workspace
   * directories and resource snapshots are ready. Repeated calls share the first
   * initialization. A forced plugin style overrides the requested name.
   *
   * 日本語
   * 組み込み・プラグイン・ユーザー・プロジェクトの各ソースから、セッションの出力スタイルを解決する。
   * Config の初期化中、追加のワークスペースディレクトリとリソースのスナップショットが揃った後で 1 回呼ばれる。
   * 繰り返し呼んでも最初の初期化を共有する。強制指定のプラグインスタイルは、要求された名前より優先される。
   *
   * @internal Embedders can pass a pre-resolved style
   * through ConfigParameters instead.
   * （内部用: 組み込み利用者は解決済みスタイルを ConfigParameters 経由で渡すこともできる）
   */
  initializeOutputStyle(name?: string): Promise<void> {
    return this.outputStyleManager.initialize(async () => ({
      name,
      plugins: this.getEnabledPlugins(),
      resourceOutputStyles: await this.getResourceOutputStyles(),
      productOutputStyles: this.getProductOutputStyles(),
    }));
  }

  private reloadOutputStyleResource(): Promise<void> {
    const views = this.getOrCreateResourceViews();
    this.outputStyleResourceWorkingDir = this.getSessionArtifactProjectRoot();
    const projectConfigDir = path.join(
      this.outputStyleResourceWorkingDir,
      CONFIG_DIR,
    );
    if (
      path.resolve(projectConfigDir) !==
      path.resolve(this.storage.getConfigDir())
    ) {
      // An attached worktree can use a session-specific original project.
      // Keep that Output Style snapshot out of the shared workspace resource.
      // アタッチされた worktree は、セッション固有の元プロジェクトを使える。その Output Style のスナップショットは共有のワークスペースリソースに入れない。
      const refresh = this.outputStyleResourceInitialization !== undefined;
      this.outputStyleResourceInitialization = (async () => {
        await views.ready;
        if (refresh) {
          await views.user.reloadOutputStyles();
        }
        const projectStyles = await loadOutputStylesFromDir(
          path.join(projectConfigDir, 'output-styles'),
          'projectSettings',
        );
        this.sessionOutputStyles = [
          ...views.user.outputStyles.getAllDiscoveredOutputStyles(),
          ...projectStyles,
        ];
      })();
    } else {
      this.sessionOutputStyles = undefined;
      this.outputStyleResourceInitialization = (async () => {
        await Promise.all([
          views.user.reloadOutputStyles(),
          views.project.project.reloadOutputStyles({
            projectConfigDirOverride: projectConfigDir,
          }),
        ]);
      })();
    }
    return this.outputStyleResourceInitialization;
  }

  private async getResourceOutputStyles(): Promise<OutputStyleConfig[]> {
    this.getOrCreateResourceViews();
    if (
      !this.outputStyleResourceInitialization ||
      this.outputStyleResourceWorkingDir !==
        this.getSessionArtifactProjectRoot()
    ) {
      // Stores the shared initialization promise synchronously; awaited below. （共有の初期化 Promise を同期的に保存する。下で await する）
      this.reloadOutputStyleResource();
    }
    await this.outputStyleResourceInitialization;
    if (this.sessionOutputStyles) return this.sessionOutputStyles;
    for (const error of this.resourceViews?.outputStyles.getLoadErrors() ??
      []) {
      runLogger.debug(`[output-styles] ${error.filePath}: ${error.message}`);
    }
    // User candidates precede project candidates, matching the previous
    // discovery order and the host's project-over-user selection.
    // ユーザーの候補をプロジェクトの候補より前に置く。従来の探索順と、ホスト側の「プロジェクトがユーザーより優先」という選択規則に合わせるため。
    return (
      this.resourceViews?.outputStyles.getAllDiscoveredOutputStyles() ?? []
    );
  }

  /**
   * Selects a name for the next conversation without changing the current
   * session's resolved style or prompt caches. Persistence belongs to CLI.
   *
   * 日本語
   * 現在のセッションの解決済みスタイルやプロンプトのキャッシュは変えずに、次の会話で使う名前を選ぶ。永続化は CLI の責務。
   */
  setRequestedOutputStyleName(name: string): void {
    this.outputStyleManager.setRequestedName(name);
  }

  /**
   * @internal Called only by the local TUI conversation reset (/clear, /new).
   * Resolve against the current plugin/filesystem state, then let the reset
   * lifecycle rebuild the prompt. Never refresh the outgoing runtime here.
   * Plugin reload and compaction must not call this method.
   *
   * 日本語
   * 内部用: ローカル TUI の会話リセット（/clear、/new）からのみ呼ばれる。
   * 現在のプラグイン/ファイルシステムの状態に照らして解決し、その後リセットのライフサイクルにプロンプトを作り直させる。
   * ここで終了しようとしている（outgoing）ランタイムを更新してはならない。プラグインの再読込やコンパクション（履歴圧縮）からこのメソッドを呼んではならない。
   */
  async resetOutputStyleForNewSession(): Promise<void> {
    await this.reloadOutputStyleResource();
    await this.outputStyleManager.resetForNewSession(async () => ({
      plugins: this.getEnabledPlugins(),
      resourceOutputStyles: await this.getResourceOutputStyles(),
      productOutputStyles: this.getProductOutputStyles(),
    }));
  }

  /**
   * Returns the merged set of available output styles for this session:
   * built-in + (active) plugin + user + project, keyed by name.
   * Used by the `/output-style` picker and by SDK init responses that
   * report `available_output_styles`.
   *
   * 日本語
   * このセッションで利用可能な出力スタイルを統合した集合を返す: 組み込み + （有効な）プラグイン + ユーザー + プロジェクトを、名前をキーにしたもの。
   * `/output-style` の選択画面と、`available_output_styles` を報告する SDK の init レスポンスで使われる。
   */
  async getAvailableOutputStyles(): Promise<
    Record<string, OutputStyleConfig | null>
  > {
    return this.outputStyleManager.getAvailableStyles({
      plugins: this.getEnabledPlugins(),
      resourceOutputStyles: await this.getResourceOutputStyles(),
      productOutputStyles: this.getProductOutputStyles(),
    });
  }

  /**
   * Returns user-visible definitions before same-name precedence is applied.
   * The TUI uses this to show shadowed definitions alongside the effective
   * map returned by `getAvailableOutputStyles()`.
   *
   * 日本語
   * 同名時の優先順位を適用する前の、ユーザーに見える定義を返す。
   * TUI はこれを使って、`getAvailableOutputStyles()` が返す有効な表と並べて、隠された（shadowed）定義も表示する。
   */
  async getAvailableOutputStyleDefinitions(): Promise<OutputStyleConfig[]> {
    return this.outputStyleManager.getAvailableDefinitions({
      plugins: this.getEnabledPlugins(),
      resourceOutputStyles: await this.getResourceOutputStyles(),
      productOutputStyles: this.getProductOutputStyles(),
    });
  }

  getContinueOnFailedApiCall(): boolean {
    return this.continueOnFailedApiCall;
  }

  getRetryFetchErrors(): boolean {
    return this.retryFetchErrors;
  }

  getMaxAttempts(): number {
    return this.maxAttempts;
  }

  getShellToolInactivityTimeout(): number {
    return this.shellToolInactivityTimeout;
  }

  private shellProgressEnabled = false;

  setShellProgressEnabled(enabled: boolean): void {
    this.shellProgressEnabled = enabled;
  }

  getShellExecutionConfig(): ShellExecutionConfig {
    // 会话级 Shell 输入随 Config 一起下发：ShellProvider 按 shellType 全局缓存
    // 并被所有会话复用，插件 bin 目录这类会话事实只能在每条命令上现取。
    // セッション単位のシェル入力は Config と一緒に渡す: ShellProvider は shellType ごとにグローバルにキャッシュされ全セッションで再利用されるので、
    // プラグインの bin ディレクトリのようなセッション固有の情報はコマンドごとにその場で取得するしかない。
    return {
      ...this.shellExecutionConfig,
      ...(this.shellProgressEnabled ? { exactOutputLineCount: true } : {}),
      sessionContext: this,
      // Non-tool launches reuse only the registered shell's common environment. （ツール以外からの起動では、登録済みシェルの共通の環境だけを再利用する）
      environmentPreparation: async (config) => {
        const tool = this._toolRegistry?.getKnownTool(
          this.getDefaultShellToolName(),
        );
        return tool instanceof ShellTool || tool instanceof PowerShellTool
          ? tool.prepareEnvironment(config)
          : undefined;
      },
    };
  }

  /**
   * 本会话 hook 写出的环境脚本（`session-env/<sessionId>/*.sh` 拼接结果），
   * bashProvider 在每条命令前 source。作为 ShellSessionContext 的一员随命令
   * 下发，避免多会话共用一个进程级 provider 时互相串环境。
   *
   * 日本語
   * このセッションのフックが書き出した環境スクリプト（`session-env/<sessionId>/*.sh` を連結したもの）。
   * bashProvider が各コマンドの前に source する。ShellSessionContext の一部としてコマンドごとに渡すことで、
   * 複数セッションが 1 つのプロセス単位の provider を共有するときに環境が混ざらないようにする。
   */
  getSessionEnvScript(): Promise<string | null> {
    return resolveSessionEnvScript(this.getSessionId());
  }

  /**
   * Returns true if skill shell execution (!`cmd` and ```! ```) is disabled
   * by the `skills.disableShellExecution` setting.
   *
   * 日本語
   * `skills.disableShellExecution` 設定によって、スキル内のシェル実行（!`cmd` と ```! ```）が無効化されていれば true を返す。
   */
  isSkillShellExecutionDisabled(): boolean {
    return this.disableSkillShellExecution;
  }

  setShellExecutionConfig(config: ShellExecutionConfig): void {
    this.shellExecutionConfig = {
      pager: config.pager ?? this.shellExecutionConfig.pager,
      sanitizationConfig:
        config.sanitizationConfig ??
        this.shellExecutionConfig.sanitizationConfig,
    };
  }
  getScreenReader(): boolean {
    return this.accessibility.screenReader ?? false;
  }

  // 【補足】getTruncateToolOutputThreshold: ツール出力を切り詰める文字数のしきい値を返す。
  // 「残りのコンテキストウィンドウ（トークン数 × 4 文字で概算）」と「設定上のしきい値」の小さいほうを採用し、
  // 1 回のツール出力でコンテキストがあふれるのを防ぐ。
  getTruncateToolOutputThreshold(
    listed: Model | undefined,
    contextWindow: number = this.getEffectiveContextWindow(listed),
  ): number {
    return Math.min(
      // Estimate remaining context window in characters (1 token ~= 4 chars). （残りのコンテキストウィンドウを文字数で見積もる（1 トークン ≒ 4 文字））
      4 * (contextWindow - sessionStatsService.getLastPromptTokenCount()),
      this.truncateToolOutputThreshold,
    );
  }

  getNextCompressionTruncationId(): number {
    return ++this.compressionTruncationCounter;
  }

  getOutputFormat(): OutputFormat {
    return this.outputSettings?.format
      ? this.outputSettings.format
      : OutputFormat.TEXT;
  }

  getFileExclusions(): FileExclusions {
    return this.fileExclusions;
  }

  getEnableHooks(): boolean {
    return this.enableHooks;
  }

  getAgentSessionNoninteractiveEnabled(): boolean {
    return this.agentSessionNoninteractiveEnabled;
  }

  private resolveShellCapabilities(): Promise<ShellCapabilitySnapshot> {
    return (this.shellCapabilities ??= resolveShellCapabilitySnapshot().then(
      async (snapshot) => {
        this.powerShellRuntime = snapshot.exposePowerShell
          ? await getPowerShellRuntime()
          : null;
        if (snapshot.exposePowerShell && !this.powerShellRuntime) {
          snapshot.exposePowerShell = false;
          snapshot.exposeBash = true;
          snapshot.defaultShell = 'bash';
          runLogger.warn(
            '[PowerShellTool] PowerShell runtime unavailable; keeping the existing Bash preparation and execution path.',
          );
        }
        this.shellCapabilitySnapshot = snapshot;
        return snapshot;
      },
    ));
  }

  getDefaultShellToolName(): 'Bash' | 'PowerShell' {
    return this.shellCapabilitySnapshot?.defaultShell === 'powershell'
      ? 'PowerShell'
      : 'Bash';
  }

  // 【補足】createToolRegistry（このメソッド）: セッションのメインのツールレジストリを構築し、組み込みツール
  // （Read/Edit/Shell/Glob/Grep/WebFetch/タスク/ゴール/worktree/サブエージェント等）を登録する。
  // 機能フラグや CodeMode の設定によって登録するツールが変わる。どのツールを実際に LLM へ公開するかは、別途権限ルールで制御される。
  async createToolRegistry(): Promise<ToolRegistry> {
    const registry = new ToolRegistry(this, /* isMainRegistry= （メインのレジストリか） */ true);
    const shellCapabilities = await this.resolveShellCapabilities();
    const powerShellRuntime = this.powerShellRuntime;

    // Register all tools unconditionally — the previous `maybeRegister`
    // filtered by coreTools class-name matching, which duplicated the
    // permission layer and broke on minified names. Deny enforcement is
    // now handled solely by toolPermissionContext.alwaysDenyRules.
    // 日本語
    // すべてのツールを無条件に登録する。以前の `maybeRegister` は coreTools のクラス名一致で絞り込んでいたが、
    // それは権限レイヤーと重複していたうえ、ミニファイ（minify）でクラス名が変わると壊れていた。
    // 拒否の強制は現在 toolPermissionContext.alwaysDenyRules だけが担っている。
    registry.registerTool(new UpdateTopicTool(this));
    registry.registerTool(new ReadFileTool(this));
    registry.registerTool(new RipGrepTool(this));
    registry.registerTool(new GlobTool(this));
    registry.registerTool(new ActivateSkillTool(this));
    registry.registerTool(new EditTool(this));
    registry.registerTool(new NotebookEditTool(this));
    registry.registerTool(new WriteFileTool(this));
    const codeModeSettings = this.getSetting('codeMode');
    if (!isCodeModeSupported()) {
      if (resolveCodeModeExposure(codeModeSettings))
        runLogger.warn(
          `CodeMode is unsupported on this runtime (${process.platform}-${process.arch}); registration skipped`,
        );
    } else {
      if (this.codeModeFeatureConfig === undefined) {
        this.codeModeFeatureConfig = { enabled: false, defaultMode: 'off' };
        // An omitted local mode may be enabled by the remote default. Only an
        // explicit local off (or invalid mode) can skip waiting for that default.
        // ローカルのモードが省略されている場合、リモートの既定値で有効になる可能性がある。その既定値を待たずに済むのは、ローカルで明示的にオフ（または不正なモード）の場合だけ。
        if (resolveCodeModeExposure(codeModeSettings, 'on')) {
          try {
            // Interactive startup prewarms QCS without awaiting it. Resolve the
            // current identity's initial configuration before fixing tool exposure.
            // 対話型の起動では QCS（リモート設定サービス）を await せずに事前読み込みしている。ツールの公開方式を確定する前に、現在の識別情報に対する初期設定を解決しておく。
            await ensureConfigReadyForRequest();
            this.codeModeFeatureConfig = getCodeModeFeatureConfig();
          } catch (error) {
            runLogger.warn(
              '[CodeMode] Failed to load feature gate; registration skipped',
              { error: getErrorMessage(error) },
            );
          }
        }
      }
      if (this.getCodeModeExposure()) {
        // 下の oxlint 指示の訳: CodeMode への唯一の遅延読み込み（動的 import）の入口なので、制限付き import の lint ルールを除外している。
        // 【補足】`await import(...)` は動的インポート。CodeMode を使わないセッションではモジュール自体を読み込まず、起動を軽くする。
        // oxlint-disable-next-line no-restricted-imports -- the one lazy entry point to CodeMode
        const { CodeModeTool, CodeModeWaitTool } = await import(
          '../tools/code-mode.js'
        );
        registry.registerTool(new CodeModeTool(this));
        registry.registerTool(new CodeModeWaitTool(this));
      }
    }
    registry.registerTool(new WebFetchTool(this));
    if (shellCapabilities.exposeBash) {
      registry.registerTool(new ShellTool(this));
      registry.registerTool(new MonitorTool(this));
    }
    if (shellCapabilities.exposePowerShell) {
      registry.registerTool(
        new PowerShellTool(this, powerShellRuntime!.edition),
      );
    }
    registry.registerTool(new TaskStopTool(this));
    if (shellCapabilities.exposeBash && isBashPtyToolsEnabled()) {
      registry.registerTool(new BashInputTool(this));
      registry.registerTool(new BashOutputTool(this));
      registry.registerTool(new BashResizeTool(this));
    }
    registry.registerTool(new CronCreateTool(this));
    registry.registerTool(new CronDeleteTool(this));
    registry.registerTool(new CronListTool(this));
    registry.registerTool(new ScheduleWakeupTool(this));
    registry.registerTool(new AskUserTool(this));
    registry.registerTool(new AskUserAsyncTool(this));
    registry.registerTool(new SleepTool(this));
    if (this.isPlanEnabled()) {
      registry.registerTool(new ExitPlanModeTool(this));
      registry.registerTool(new EnterPlanModeTool(this));
    }

    // Worktree isolation tools — gated by worktree feature flag （Worktree による分離用ツール。worktree の機能フラグで有効/無効が決まる）
    if (this.isWorktreeEnabled()) {
      registry.registerTool(new EnterWorktreeTool(this));
      registry.registerTool(new ExitWorktreeTool(this));
    }

    // Persistent task tools and the in-context TodoWrite fallback are
    // mutually exclusive.
    // 永続タスク用ツールと、コンテキスト内の TodoWrite フォールバックは排他的（どちらか一方だけを登録する）。
    if (this.isTasksEnabled()) {
      registry.registerTool(new TaskCreateTool(this));
      registry.registerTool(new TaskGetTool(this));
      registry.registerTool(new TaskUpdateTool(this));
      registry.registerTool(new TaskListTool(this));
    } else {
      registry.registerTool(new WriteTodosTool());
    }

    // SendMessage backs both in-process teammates and cross-session peers, so
    // either feature being on is enough to need it registered.
    // SendMessage はプロセス内のチームメイトとセッション間のピアの両方を支えるので、どちらかの機能がオンなら登録が必要。
    if (
      isInProcessTeammateFeatureEnabled() ||
      isCrossSessionMessagingEnabled()
    ) {
      for (const tool of createAgentTeamTools({ config: this })) {
        registry.registerTool(tool);
      }
    }

    if (isListAgentsToolEnabled()) {
      registry.registerTool(new ListAgentsTool(this));
    }

    // Goal tools （ゴール用ツール）
    registry.registerTool(new GetGoalTool(this));
    registry.registerTool(new CreateGoalTool(this));
    registry.registerTool(new UpdateGoalTool(this));

    registry.registerTool(new WorkflowTool(this));
    // Register Subagents as Tools （サブエージェントをツールとして登録する）
    this.registerSubAgentTools(registry);

    registry.sortTools();
    if (this.builtinPluginsEnabled && this.builtinPlugins?.isReady())
      syncBuiltinPluginTools(
        registry,
        this.builtinToolNames,
        this.builtinPlugins,
      );
    return registry;
  }

  /**
   * Registers the unified AgentTool for all available agents.
   * On hot-reload, re-uses the existing tool instance — updating its description
   * and re-applying disabled agent types — instead of destroying and recreating it.
   *
   * 日本語
   * 利用可能なすべてのエージェント向けに、統合された AgentTool を登録する。
   * ホットリロード時は既存のツールインスタンスを再利用し（説明文を更新し、無効化されたエージェント種別を適用し直す）、破棄して作り直すことはしない。
   */
  private registerSubAgentTools(registry: ToolRegistry): void {
    if (!this.isAgentsEnabled()) {
      return;
    }

    const discoveredNames = this.agentRegistry.getAllDiscoveredAgentNames();

    // TODO 这段逻辑是无法触发的 （TODO: このロジックには到達できない）
    if (discoveredNames.length === 0) {
      return;
    }

    const existingTool = registry.getTool(AGENT_TOOL_NAME);

    /**
     * 已存在 Agent Tool 热刷新
     * 场景：
     * 1. /agents reload
     * 2. plugin 热加载，
     * 3. Trust 状态变化
     * 4. SDK 动态注册
     * 5. 模型信息刷新 —— TODO 为什么会出现 Agent Registry 更新
     *
     *
     * 日本語
     * 既存の Agent Tool のホットリフレッシュ。
     * 発生する場面:
     * 1. /agents reload
     * 2. プラグインのホットロード
     * 3. Trust（フォルダ信頼）状態の変化
     * 4. SDK による動的登録
     * 5. モデル情報の更新 —— TODO: なぜ Agent Registry の更新が起きるのか
     */
    if (existingTool instanceof AgentTool) {
      // Hot-reload path: update existing tool in-place （ホットリロードの経路: 既存のツールをその場で更新する）
      existingTool.refreshDescription(); // 刷新 Tool description （ツールの説明文を更新する）
      existingTool.clearDisabledAgentTypes(); // 清空禁用的 Agent 类型 （無効化されたエージェント種別をクリアする）
      registry.invalidateSchemaCache(); // 使 Schema 缓存失效 （スキーマのキャッシュを無効化する）

      // Re-apply per-agent disabling from settings （設定によるエージェントごとの無効化を適用し直す）
      const agentsOverrides = this.getAgentsSettings().overrides ?? {};
      for (const agentName of discoveredNames) {
        if (agentsOverrides[agentName]?.enabled === false) {
          existingTool.disableAgentType(agentName); // settings.json 里 agents.overrides.<agentName>.enable （settings.json の agents.overrides.<agentName>.enable）
        }
      }

      // Re-apply session agent disallowedTools (lost after hot-reload) （セッションエージェントの disallowedTools を適用し直す（ホットリロードで失われるため））
      if (this.sessionAgentDefinition?.kind === 'local') {
        const disallowed = this.sessionAgentDefinition.disallowedTools; // 当前主会话禁用的工具 （現在のメインセッションで禁止されているツール）
        if (disallowed && disallowed.length > 0) {
          applyDisallowedTools(
            disallowed,
            () => {},
            (name) => existingTool.disableAgentType(name),
          );
        }
      }

      return;
    }

    try {
      const agentTool = new AgentTool(this.agentRegistry, this);

      // Apply per-agent disabling from settings （設定によるエージェントごとの無効化を適用する）
      const agentsOverrides = this.getAgentsSettings().overrides ?? {};
      for (const agentName of discoveredNames) {
        if (agentsOverrides[agentName]?.enabled === false) {
          agentTool.disableAgentType(agentName);
        }
      }

      registry.registerTool(agentTool);
    } catch (e: unknown) {
      runLogger.warn(`Failed to register Agent tool: ${getErrorMessage(e)}`);
    }
  }

  /**
   * Get the hook system instance
   *
   * 日本語
   * フックシステムのインスタンスを取得する。
   */
  getHookSystem(): HookSystem | undefined {
    return this.hookSystem;
  }

  // ── Permission ──
  // ── 権限（Permission）まわりのメソッド ──

  /** 进程级权限管理器；会话权限从它派生，供重建会话等场景复用。 （プロセス単位の権限マネージャー。セッションの権限はここから派生し、セッション再構築などで再利用される） */
  getProcessPermissionManager(): PermissionManager | undefined {
    return this.permissionManager;
  }

  /**
   * The session's permission object, assembled at initialize.
   *
   * Config carries it so that background services holding nothing but a Config
   * — memory extraction, autoDream, the work-memory sink — reach the same object
   * the interactive session uses rather than inventing a policy of their own. It
   * is that object, not a copy: a mode switch is visible everywhere at once.
   *
   * Undefined before {@link _initializeUnchecked} has run; callers that can
   * observe that window must guard instead of asking Config to build one.
   *
   * 日本語
   * initialize 時に組み立てられる、このセッションの権限オブジェクト。
   *
   * Config がこれを保持するのは、Config しか持たないバックグラウンドサービス（メモリ抽出、autoDream、ワークメモリの書き出し先）が、
   * 独自のポリシーをでっち上げるのではなく、対話セッションと同じオブジェクトにたどり着けるようにするため。
   * コピーではなくそのオブジェクト自体なので、モード切替は即座にすべての場所から見える。
   *
   * {@link _initializeUnchecked} の実行前は undefined。その期間を観測しうる呼び出し側は、Config に作らせるのではなく自分でガードすること。
   */
  get permission():
    | import('../permissions/manager/session-permission-manager.js').SessionPermissionManager
    | undefined {
    return this.sessionPermissionManager;
  }

  /**
   * 新会话重建会话权限：保留当前模式，规则与目录重新取自当前设置，
   * 旧会话授予的会话级规则随之丢弃。
   *
   * 日本語
   * 新しいセッション向けにセッション権限を作り直す: 現在のモードは保持し、ルールとディレクトリは現在の設定から取り直す。
   * 旧セッションで付与されたセッション単位のルールは破棄される。
   */
  resetPermissionSession(): void {
    const mode = this.getPermissionMode();
    const previous = this.sessionPermissionManager;
    this.sessionPermissionManager = undefined;
    if (previous) void previous.dispose();
    this.initPermission(mode);
  }

  /**
   * 会话权限对象在会话装配提供 manager 时存在。启动规则、目录、模式全部来自
   * 本对象自己的状态；initialize 时创建一次，重建会话时再创建。
   *
   * 日本語
   * セッション権限オブジェクトは、セッションの組み立て時に manager が提供される場合に存在する。起動時のルール・ディレクトリ・モードは
   * すべてこのオブジェクト自身の状態から来る。initialize 時に 1 回作成され、セッションの再構築時に再作成される。
   */
  /** 会话权限可能尚未创建；先保存，创建/重建时统一安装。 （セッション権限はまだ作成されていない場合がある。まず保存しておき、作成/再構築時にまとめて設定する） */
  setPermissionAskHandler(
    handler: Parameters<SessionPermissionAPI['setAskHandler']>[0],
  ): void {
    this.permissionAskHandler = handler;
    this.sessionPermissionManager?.setAskHandler(handler);
  }

  private warnIgnoredWorkspaceAutoMode(): void {
    if (this.autoModeWorkspaceWarningIssued) return;
    const paths = [
      this.storage.getWorkspaceSettingsPath?.(),
      this.storage.getWorkspaceLocalSettingsPath?.(),
    ].filter((p): p is string => typeof p === 'string' && p.length > 0);
    for (const path of paths) {
      if (!hasAutoModeBlock(path)) continue;
      this.autoModeWorkspaceWarningIssued = true;
      runLogger.warn(
        `[auto-mode] autoMode classifier rules in ${path} are ignored — only the user settings file may set them.`,
      );
      return;
    }
  }

  initPermission(
    initialMode?: PermissionMode,
  ):
    | import('../permissions/manager/session-permission-manager.js').SessionPermissionManager
    | undefined {
    if (this.sessionPermissionManager) return this.sessionPermissionManager;
    const manager = this.permissionManager;
    if (!manager) return undefined;
    const mcpServerAlwaysAllow: Record<string, string[]> = {};
    for (const [serverName, serverConfig] of Object.entries(
      this.diskMcpServers ?? {},
    )) {
      if (serverConfig.alwaysAllow && serverConfig.alwaysAllow.length > 0) {
        mcpServerAlwaysAllow[serverName] = serverConfig.alwaysAllow;
      }
    }
    this.sessionPermissionManager = manager.createSessionPermissionManager({
      getSessionId: () => this.getSessionId(),
      getWorkingDir: () => this.getWorkingDir(),
      getProjectAutoMemoryDir: () =>
        this.isAutoMemoryProjectScopeEnabled()
          ? this.storage.getInitializedProjectMemoryDir()
          : undefined,
      flagSettings: {
        initialMode: initialMode ?? this.permissionMode,
        rules: permissionRulesFromStartup({
          allowedTools: this.allowedTools,
          disallowedTools: this.disallowedTools,
          coreTools: this.coreTools,
          mcpServerAlwaysAllow,
          rulesFromSettings: loadPermissionRulesFromLoadedSettings(
            this.loadedSettings,
          ),
        }),
        additionalDirectories: [
          ...new Set([
            ...this.pendingIncludeDirectories,
            ...(this.loadedSettings.merged.permissions?.additionalDirectories ??
              []),
          ]),
        ],
      },
      skill: this.getSkillManager(),
      // /new、/clear 会重建会话权限对象；首个构造早于 mcpClientManager 创建，由 initialize 补注入。 （/new、/clear はセッション権限オブジェクトを作り直す。最初の構築は mcpClientManager の生成より前なので、initialize で後から注入する）
      sessionMcpManager: this.mcpClientManager,
      getMcpServerPermissionAliases: (name) =>
        this.getMcpServerPermissionAliases(name),
      permissionSettings: {
        getSettingsForSource: (source) => {
          const file = this.loadedSettings.forScope(
            PERMISSION_SETTING_SCOPE[source],
          );
          return file ? (file.settings as PermissionsSettingsJson) : null;
        },
        mutateSettingsForSource: (source, mutation) => {
          const scope = PERMISSION_SETTING_SCOPE[source];
          const target = this.loadedSettings.forScope(scope);
          if (target.readOnly || !target.path) {
            return {
              error: new Error(`Settings source is not writable: ${source}`),
            };
          }
          const success = this.loadedSettings.mutateScope(scope, (editor) => {
            const root = editor.get([]) as PermissionsSettingsJson;
            if (!mutation(root)) return;
            if (root.permissions === undefined) {
              editor.delete('permissions');
            } else {
              editor.set('permissions', root.permissions);
            }
          });
          return success ? {} : { error: new Error('Settings write failed') };
        },
      },
      createSessionJudges: () =>
        manager.getAutoClassifier().createSessionJudges(this),
      autoModeUserConfig: () => {
        this.warnIgnoredWorkspaceAutoMode();
        return readGlobalAutoModeUserConfig();
      },
      autoModeUserInstructions: () => {
        const memory = this.getSystemInstructionMemory();
        const text = typeof memory === 'string' ? memory : memory.global;
        return text?.trim() ? text : undefined;
      },
      createMcpToolChecker: (entry) =>
        createEagerMcpToolChecker({
          serverName: entry.serverName,
          toolName: entry.toolName,
          getPermissionAliases: () =>
            this.getMcpServerPermissionAliases(entry.serverName),
        }),
      getSessionModeRestriction: (mode) =>
        this.getLocalPermissionModeRestriction(mode, false),
      classifierInputs: createClassifierInputsForConfig(this),
    });
    this.sessionPermissionManager.setAskHandler(this.permissionAskHandler);
    const restriction = this.getLocalPermissionModeRestriction(
      initialMode ?? this.permissionMode,
      false,
    );
    if (restriction !== undefined) {
      const session = this.sessionPermissionManager;
      this.sessionPermissionManager = undefined;
      void session.dispose();
      throw new PermissionModeUnavailableError(restriction);
    }
    return this.sessionPermissionManager;
  }

  /**
   * The host prompt for confirmations that are not permission questions.
   *
   * Separate from `permission` on purpose: the doom-loop guard asks about the
   * shape of the conversation, not about whether a tool may act, so no rule or
   * mode should get a vote on it. The CLI implements both with the same dialog.
   *
   * 日本語
   * 権限に関する質問ではない確認のための、ホスト側のプロンプト。
   *
   * 意図的に `permission` とは分けている: doom-loop ガード（同じ処理の無限ループ検出）が尋ねるのは会話の形についてであり、
   * ツールが動作してよいかではないので、どのルールやモードにも投票権を与えるべきではない。CLI は両方を同じダイアログで実装している。
   */
  confirmContinuation?: import('../core/doom-loop-guard.js').ConfirmContinuation;

  /**
   * The current turn's interrupt, installed by whichever host drives the turn.
   *
   * A PermissionRequest hook that denies with `interrupt` must stop the turn, but
   * the hook bridge is built before any turn exists — on the TUI before the React
   * tree renders, in headless before the first prompt — so it cannot capture the
   * per-turn AbortController. Config is the one object both sides already hold,
   * and it lives exactly as long as the session, so an installed interrupt dies
   * with the session instead of outliving it.
   *
   * Per-session rather than process-wide because a process hosts several sessions:
   * a module-level slot is last-installer-wins, so one session's hook deny would
   * abort another session's turn. The TUI has the same hazard across a project
   * rebuild, where the outgoing tree's cleanup would otherwise disarm the incoming
   * tree's bridge.
   *
   * Channels that build their bridge where the controller is already in scope —
   * ACP, the remote worker — override `PermissionRequestHookBridge.onInterrupt`
   * directly and never install here.
   *
   * 日本語
   * 現在のターンの中断処理。ターンを駆動するホスト側が設定する。
   *
   * `interrupt` 付きで拒否する PermissionRequest フックはターンを止めなければならないが、フックのブリッジはターンが存在する前に作られる
   * （TUI では React ツリーの描画前、headless では最初のプロンプトの前）ため、ターンごとの AbortController を取り込めない。
   * Config は両側が既に持っている唯一のオブジェクトで、寿命もちょうどセッションと同じなので、設定された中断処理はセッションより長生きせず、セッションとともに消える。
   *
   * プロセス全体ではなくセッション単位にしているのは、1 プロセスが複数セッションをホストするため。モジュールレベルのスロットだと
   * 最後に設定した者が勝つので、あるセッションのフックの拒否が別セッションのターンを中断してしまう。TUI でもプロジェクトの再構築をまたぐと
   * 同じ危険があり、出ていく側のツリーの後片付けが、入ってくる側のツリーのブリッジを無効化してしまう。
   *
   * コントローラーが既にスコープ内にある場所でブリッジを作るチャネル（ACP、リモートワーカー）は、
   * `PermissionRequestHookBridge.onInterrupt` を直接上書きし、ここには設定しない。
   */
  private currentTurnInterrupt: (() => void) | undefined;

  /** Install, or with `undefined` clear, the current turn's interrupt. （現在のターンの中断処理を設定する。`undefined` を渡すとクリアする） */
  setTurnInterrupt(fn: (() => void) | undefined): void {
    this.currentTurnInterrupt = fn;
  }

  /** Stop the current turn, when the host has installed a way to. （ホストが手段を設定していれば、現在のターンを停止する） */
  invokeTurnInterrupt(): void {
    this.currentTurnInterrupt?.();
  }

  /**
   * Last rendered screen per PTY pid, owned by the session that spawned the
   * PTY. `PtySessionService` already scopes sessions by owner key; keeping
   * this cache process-wide would let one session's background-execution
   * closures read (or overwrite) another session's terminal output when pids
   * are passed around. Dies with the Config.
   *
   * 日本語
   * PTY の pid ごとの最後に描画された画面。その PTY を起動したセッションが所有する。
   * `PtySessionService` は既に所有者キーでセッションを区別しているので、このキャッシュをプロセス全体で持つと、
   * pid が受け渡されたときに、あるセッションのバックグラウンド実行のクロージャが他セッションの端末出力を読んだり上書きしたりできてしまう。Config とともに消える。
   */
  private readonly ptyLastOutputs = new Map<number, string>();

  getPtyLastOutputs(): Map<number, string> {
    return this.ptyLastOutputs;
  }

  private readonly sessionDisposeListeners = new Set<() => void>();
  private sessionDisposed = false;
  private builtinSessionContext?: BuiltinSessionContext;
  private resumeArtifactStates?: {
    sessionId: string;
    states: readonly TranscriptWorktreeSession[];
  };

  /** Preserve sidecar and runtime restore information before resume data is released. （resume データが解放される前に、サイドカーと実行時の復元情報を保存しておく） */
  setSessionArtifactWorktreeStates(
    states: readonly TranscriptWorktreeSession[] | undefined,
  ): void {
    this.resumeArtifactStates = states
      ? { sessionId: this.getSessionId(), states }
      : undefined;
  }

  getBuiltinSessionContext(): BuiltinSessionContext {
    // 下の oxlint 指示の訳: アクセサ内の this は所有元の Config ではなく公開ハンドルなので、this の別名（エイリアス）禁止ルールを除外している。
    // oxlint-disable-next-line typescript/no-this-alias -- Accessor this is the public handle, not its owning Config.
    const config = this;
    return (this.builtinSessionContext ??= {
      get sessionId() {
        return config.getSessionId();
      },
      get projectRoot() {
        return config.getSessionArtifactProjectRoot();
      },
      get workingDir() {
        return config.getWorkingDir();
      },
      get transcriptPath() {
        return config.getActiveSessionTranscriptPath();
      },
      get taskRegistry() {
        return config.taskRegistry;
      },
      get disposed() {
        return config.sessionDisposed;
      },
      onDispose: (callback) => {
        if (config.sessionDisposed) {
          callback();
          return () => {};
        }
        config.sessionDisposeListeners.add(callback);
        return () => {
          config.sessionDisposeListeners.delete(callback);
        };
      },
      getArtifactProjectRoots: () =>
        getSessionArtifactProjectRoots(
          config.getSessionArtifactProjectRoot(),
          config.getSessionId(),
          config.getActiveSessionTranscriptPath(),
          config.resumeArtifactStates?.sessionId === config.getSessionId()
            ? config.resumeArtifactStates.states
            : undefined,
        ),
    });
  }

  /**
   * Get hooks configuration
   *
   * 日本語
   * フックの設定を取得する。
   */
  getHooks(): HookDefinitionsByEvent | undefined {
    return this.hooks;
  }

  /**
   * Get project-specific hooks configuration
   *
   * 日本語
   * プロジェクト固有のフック設定を取得する。
   */
  getProjectHooks(): HookDefinitionsByEvent | undefined {
    return this.projectHooks;
  }

  /**
   * Get local hooks configuration (from settings.local.json)
   *
   * 日本語
   * ローカルのフック設定（settings.local.json 由来）を取得する。
   */
  getLocalHooks(): HookDefinitionsByEvent | undefined {
    return this.localHooks;
  }

  /**
   * Get user-level hooks configuration (from user settings)
   *
   * 日本語
   * ユーザーレベルのフック設定（ユーザー設定由来）を取得する。
   */
  getUserHooks(): HookDefinitionsByEvent | undefined {
    return this.userHooks;
  }

  /**
   * Get flag hooks configuration (from --settings CLI flag)
   *
   * 日本語
   * フラグのフック設定（--settings CLI フラグ由来）を取得する。
   */
  getFlagHooks(): HookDefinitionsByEvent | undefined {
    return this.flagHooks;
  }

  /**
   * Update hook definitions at runtime from freshly-loaded settings.
   * Called when settings files change on disk so that hook changes take
   * effect without restarting the session.
   *
   * 日本語
   * 新たに読み込んだ設定から、実行時にフック定義を更新する。
   * ディスク上の設定ファイルが変わったときに呼ばれ、セッションを再起動せずにフックの変更を反映する。
   */
  updateHookDefinitions(defs: {
    hooks?: HookDefinitionsByEvent;
    projectHooks?: HookDefinitionsByEvent;
    localHooks?: HookDefinitionsByEvent;
    userHooks?: HookDefinitionsByEvent;
    flagHooks?: HookDefinitionsByEvent;
  }): void {
    if (defs.hooks !== undefined) this.hooks = defs.hooks;
    if (defs.projectHooks !== undefined) this.projectHooks = defs.projectHooks;
    if (defs.localHooks !== undefined) this.localHooks = defs.localHooks;
    if (defs.userHooks !== undefined) this.userHooks = defs.userHooks;
    if (defs.flagHooks !== undefined) this.flagHooks = defs.flagHooks;
  }

  /**
   * Check whether all hooks are currently disabled at runtime.
   * Unlike the readonly `enableHooks`, this field can be toggled dynamically
   * in response to `CoreEvent.SettingsChanged` so that flipping
   * `disableAllHooks` back to `false` takes immediate effect.
   *
   * 日本語
   * 現在、実行時にすべてのフックが無効化されているかを確認する。
   * readonly の `enableHooks` と違い、このフィールドは `CoreEvent.SettingsChanged` に応じて動的に切り替えられるので、
   * `disableAllHooks` を `false` に戻すと即座に反映される。
   */
  isAllHooksDisabled(): boolean {
    return this._allHooksDisabled;
  }

  /**
   * Dynamically update the "all hooks disabled" flag.
   * Called from the SettingsChanged listener when `disableAllHooks` changes.
   *
   * 日本語
   * 「すべてのフックを無効化」フラグを動的に更新する。
   * `disableAllHooks` が変わったときに SettingsChanged リスナーから呼ばれる。
   */
  setAllHooksDisabled(disabled: boolean): void {
    this._allHooksDisabled = disabled;
  }

  private onAgentsRefreshed = async () => {
    if (this._toolRegistry) {
      this.registerSubAgentTools(this._toolRegistry);
    }
    if (this.sessionRuntimeBinding) {
      await this.refreshSessionToolsAndPromptIfInitialized();
    } else {
      runLogger.debug(
        '[Config] No active session runtime; skipping live prompt/tool refresh.',
      );
    }
  };

  /**
   * Disposes of resources and removes event listeners.
   *
   * 日本語
   * リソースを破棄し、イベントリスナーを取り除く。
   * 【補足】セッション終了時（/clear で作り直す前、プロセス終了時など）に呼ばれる後片付け。worktree の所有権解放、組み込みプラグインのツール登録解除、
   * cron タイマー停止、プロバイダー停止、カスタムプロバイダーの API キー消去、各種購読解除などを行う。これを呼ばないとタイマーやファイル監視が残り、
   * プロセスが終了しない・別セッションに影響するなどの問題が起きる。
   */
  async dispose(): Promise<void> {
    this.prepareMainModelRequest = undefined;
    this.disposeToolExecution();
    try {
      await releaseConfigWorktreeOwnership(this);
    } catch (error) {
      runLogger.warn(
        'Failed to release worktree process ownership during session disposal.',
        error,
      );
    }
    backgroundContinuationRegistry.clearOwner(this.getBuiltinSessionContext());
    await resetCodeModeSession(this);
    this.unsubscribeBuiltinPlugins?.();
    this.unsubscribeBuiltinPlugins = undefined;
    if (this.builtinPlugins) {
      this.builtinPluginsDisposed = true;
      for (const name of this.builtinToolNames)
        this._toolRegistry?.unregisterTool(name);
      this.builtinToolNames.clear();
    }
    this.releaseCwdChangedCallback?.();
    // 定时器要在会话结束时彻底停掉：调度器的文件 watcher 与 1s interval 会一直
    // 跑，ScheduleWakeup 的 setTimeout 还持有本 Config 的闭包——不取消的话它会
    // 在一个已经结束的会话上触发，把 prompt 塞进别人（或空无一人）的队列。
    // セッション終了時にタイマーを完全に止める必要がある: スケジューラのファイルウォッチャーと 1 秒間隔の interval は動き続け、
    // ScheduleWakeup の setTimeout はこの Config のクロージャを保持している。取り消さないと終了済みのセッション上で発火し、
    // 他人の（あるいは誰もいない）キューへプロンプトを押し込んでしまう。
    this.cronManager.cancelWakeup();
    this.cronManager.stop();
    // Notify this runtime's subscribers; plugins own their resource cleanup. （このランタイムの購読者に通知する。プラグインは自分のリソースの後片付けを自分で行う）
    this.sessionDisposed = true;
    const listeners = [...this.sessionDisposeListeners];
    this.sessionDisposeListeners.clear();
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        runLogger.warn('[Config] session disposal listener failed', error);
      }
    }
    await this.permission?.dispose();
    this.memoryContextManager?.dispose?.();
    this.hookSystem?.dispose();
    this.customProvidersDisposed = true;
    this.customProviderAccess.invalidate();
    // 只释放 manager 自建的项目实例与锚点，外部 provider 的生命周期由 framework 管理。 （manager が自前で作ったプロジェクトのインスタンスとアンカーだけを解放する。外部 provider のライフサイクルは framework が管理する）
    await this.modelProviderManager.stop();
    // Provider API keys live only in the per-Config in-memory registry. Clear
    // them, and remove their catalog projection, as soon as this session ends.
    // プロバイダーの API キーは Config ごとのメモリ内レジストリにしか存在しない。このセッションが終わったら直ちに、それらとカタログ上の表示を消去する。
    this.clearCustomProviderProjection();
    this.agentsRefreshedUnsubscribe?.();
    this.agentsRefreshedUnsubscribe = undefined;
    this.agentRegistry?.dispose();
    await this.cleanupAgentTeamSessions();
    for (const unsubscribe of this.skillResourceUnsubscribes.splice(0)) {
      unsubscribe();
    }
    const resourceViews = this.resourceViews;
    this.resourceViews = undefined;
    if (resourceViews) await resourceViews.release();
    this.skillResourceSnapshot = undefined;
    this.skillChangeListeners.clear();
    this.deliveredSkillChangeVersions.clear();
    this.startupRuntime.dispose();
    this.settingsWatchDisposed = true;
    if (this.settingsWatchRetryTimer) {
      clearTimeout(this.settingsWatchRetryTimer);
      this.settingsWatchRetryTimer = undefined;
    }
    this.settingsUnwatch?.();
    this.settingsUnwatch = undefined;
    if (this.mcpClientManager) {
      await this.mcpClientManager.dispose();
    }
    await this.transcriptStore.close();
    // Release per-session section cache to prevent long-running process memory leaks. （長時間動作するプロセスでのメモリリークを防ぐため、セッション単位のセクションキャッシュを解放する）
    this._promptAssembler?.clearCache();
  }
}
