/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { isMap, isNode, isScalar, parseDocument } from 'yaml';
import {
  parse as parseYaml,
  sanitizeValue,
  stringify as stringifyYaml,
} from '../utils/yaml-parser.js';
import type {
  SubagentConfig,
  SubagentModelRoute,
  SubagentRuntimeConfig,
  SubagentLevel,
  ListSubagentsOptions,
  CreateSubagentOptions,
} from './types.js';
import type {
  PromptConfig,
  ModelConfig,
  RunConfig,
  ToolConfig,
} from '../agents/runtime/agent-types.js';
import {
  BUBBLE_APPROVAL_MODE,
  SubagentError,
  SubagentErrorCode,
} from './types.js';
import { SubagentValidator } from './validation.js';
import {
  parseAgentExecutionBackend,
  probeMatchInsideBlockScalar,
  resolveAgentExecutionBackend,
} from './execution-backend.js';
import { AgentHeadless } from '../agents/runtime/agent-headless.js';
import type { SubagentExecutor } from '../agents/runtime/subagent-executor.js';
import type {
  AgentEventEmitter,
  AgentHooks,
} from '../agents/runtime/agent-events.js';
import type { Config, MCPServerConfig } from '../config/config.js';
import { APPROVAL_MODES, deriveConfig } from '../config/config.js';
import type { HookDefinition, HookEventName } from '../hooks/types.js';
import type { RuntimeContentGeneratorView } from '../agents/runtime/agent-context.js';
import type { ReasoningEffort } from '../core/reasoning-effort.js';
import {
  createRuntimeContentGeneratorView,
  resolveAgentReasoningTier,
  type AuthOverrides,
} from '../models/content-generator-config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { normalizeContent } from '../utils/textUtils.js';
import {
  SESSION_SKILL_MANAGER,
  sessionSkillManager,
} from '../tools/skill-utils.js';
import {
  buildModelIdContext,
  resolveModelId,
  type ResolvedModelId,
} from '../utils/modelId.js';
const debugLogger = createDebugLogger('SUBAGENT_MANAGER');
import { BuiltinAgentRegistry } from './builtin-agents.js';
import {
  COLOR_VALUES,
  isColor,
  isPermissionMode,
  parseAgentExecutor,
  parseAgentHooks,
  parseAgentMcpServers,
  parseMaxTurns,
  claudePermissionModeToApprovalMode,
} from './agent-frontmatter-schema.js';
import {
  resolveBuiltinToolName,
  ToolDisplayNamesMigration,
  ToolNames,
} from '../tools/tool-names.js';
import { QWEN_DIR, Storage } from '../config/storage.js';
import {
  hasRebuiltToolRegistry,
  rebuildToolRegistryOnOverride,
} from '../tools/agent/agent.js';
import { toolConfigAllowsSkill } from '../agents/runtime/subagent-plan-tool-policy.js';
import { ToolMode } from '../tools/code-mode.js';

const AGENT_CONFIG_DIR = 'agents';

/**
 * Whether `mode` is valid on a subagent definition's `approvalMode`: any
 * session-level {@link APPROVAL_MODES} value, plus the subagent-only
 * {@link BUBBLE_APPROVAL_MODE}. `'bubble'` is intentionally NOT a member of the
 * global `ApprovalMode` enum (it would pollute the session model/approval
 * pickers); it is valid only here.
 *
 * Reads `APPROVAL_MODES` lazily (inside the call) rather than via a top-level
 * spread: this module sits in an import cycle with `config.ts`, and an eager
 * `[...APPROVAL_MODES]` at module-eval time can observe `APPROVAL_MODES`
 * before `config.ts` has finished initializing it.
 *
 * 日本語
 * サブエージェント定義の approvalMode で mode が有効か確認します。セッション用の APPROVAL_MODES と、サブエージェント専用の BUBBLE_APPROVAL_MODE を受け付けます。
 * 'bubble' はこの場所だけで有効です。セッションのモデルや承認モードの選択肢に出さないため、グローバルな ApprovalMode 列挙型には含めません。
 * APPROVAL_MODES はトップレベルで展開せず、呼び出し時に読み取ります。このモジュールは config.ts と循環インポートしているため、モジュール評価時に [...APPROVAL_MODES] を実行すると、config.ts の初期化完了前に値を参照する可能性があります。
 */
function isSubagentApprovalMode(mode: string): boolean {
  return (
    (APPROVAL_MODES as readonly string[]).includes(mode) ||
    mode === BUBBLE_APPROVAL_MODE
  );
}

/** Human-readable list of valid subagent approval modes, for error messages. （エラーメッセージに表示する、有効なサブエージェント承認モードの一覧です。） */
function subagentApprovalModesLabel(): string {
  return [...APPROVAL_MODES, BUBBLE_APPROVAL_MODE].join(', ');
}

function isNamedExecutionRefusal(error: unknown): error is SubagentError {
  return (
    error instanceof SubagentError &&
    (error.message.includes('invalid executor block') ||
      error.message.includes('invalid executionBackend declaration'))
  );
}

const acceptedRefusalNames = new WeakMap<SubagentError, readonly string[]>();

function recordExecutionRefusal(
  refusals: Map<string, SubagentError>,
  error: unknown,
): void {
  if (!isNamedExecutionRefusal(error)) return;
  for (const name of [
    error.subagentName,
    ...(acceptedRefusalNames.get(error) ?? []),
  ]) {
    if (name) refusals.set(name.toLowerCase(), error);
  }
}

/**
 * Manages subagent configurations stored as Markdown files with YAML frontmatter.
 * Provides CRUD operations, validation, and integration with the runtime system.
 *
 * 日本語
 * YAML フロントマター付きの Markdown ファイルに保存されたサブエージェント設定を管理します。
 * 作成・読み取り・更新・削除と検証を行い、ランタイムと連携します。
 */
export class SubagentManager {
  private readonly validator: SubagentValidator;
  private subagentsCache: Map<SubagentLevel, SubagentConfig[]> | null = null;
  // R10-2: execution declaration refusals recorded during a level scan, keyed by level
  // then lowercased declared name. loadSubagent consults this so a by-name
  // dispatch REFUSES instead of falling through to a lower-precedence in-process
  // definition of the same name (the silent substitution this feature prevents).
  //
  // 日本語
  // R10-2。各階層の走査中に記録した実行宣言の拒否です。階層ごとに、
  // 宣言された名前を小文字にしたキーで保存します。loadSubagent はこの記録を参照します。
  // 名前でディスパッチしたとき、優先度の低い同名のプロセス内定義に切り替えず、
  // 拒否することで、実行方式が通知なくすり替わるのを防ぎます。
  private readonly executorRefusals = new Map<
    SubagentLevel,
    Map<string, SubagentError>
  >();
  private readonly changeListeners: Set<() => void> = new Set();

  constructor(private readonly config: Config) {
    this.validator = new SubagentValidator();
  }

  addChangeListener(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyChangeListeners(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch (error) {
        debugLogger.warn('Subagent change listener threw an error:', error);
      }
    }
  }

  private applyBuiltinSettings(config: SubagentConfig): SubagentConfig {
    if (config.name !== 'Explore') {
      return config;
    }

    const configuredModel =
      this.config.getAgentsSettings().builtin?.exploreModel;
    if (typeof configuredModel !== 'string') {
      return config;
    }

    const exploreModel = configuredModel.trim();
    if (!exploreModel) {
      return config;
    }

    return { ...config, model: exploreModel };
  }

  resolveModelGrade(
    grade: string | undefined,
    agentConfig: SubagentConfig,
  ): string | undefined {
    const configuredModel = agentConfig.model?.trim();
    if (
      !agentConfig.isBuiltin &&
      configuredModel &&
      configuredModel !== 'inherit'
    ) {
      return undefined;
    }

    if (!grade) {
      return undefined;
    }

    return this.getAvailableModelGrades().get(grade);
  }

  getAvailableModelGrades(): Map<string, string> {
    const { modelGrades, allowedGrades } = this.config.getAgentsSettings();
    if (
      !modelGrades ||
      typeof modelGrades !== 'object' ||
      Array.isArray(modelGrades) ||
      (allowedGrades !== undefined && !Array.isArray(allowedGrades))
    ) {
      return new Map();
    }

    return new Map(
      Object.entries(modelGrades).flatMap(([grade, model]) => {
        const normalizedGrade = grade.trim();
        return normalizedGrade !== '' &&
          typeof model === 'string' &&
          model.trim() !== '' &&
          (allowedGrades === undefined ||
            allowedGrades.some(
              (allowedGrade) =>
                typeof allowedGrade === 'string' &&
                allowedGrade.trim() === normalizedGrade,
            ))
          ? [[normalizedGrade, model.trim()] as const]
          : [];
      }),
    );
  }

  private getBuiltinAgent(name: string): SubagentConfig | null {
    const config = BuiltinAgentRegistry.getBuiltinAgent(name);
    return config ? this.applyBuiltinSettings(config) : null;
  }

  private getBuiltinAgents(): SubagentConfig[] {
    return BuiltinAgentRegistry.getBuiltinAgents().map((config) =>
      this.applyBuiltinSettings(config),
    );
  }

  /**
   * Creates a new subagent configuration.
   *
   *
   * 日本語
   * 新しいサブエージェントの設定を作成します。
   * @param config - Subagent configuration to create
   *
   * 作成するサブエージェントの設定です。
   * @param options - Creation options
   *
   * 作成時のオプションです。
   * @throws SubagentError if creation fails
   *
   * 作成に失敗した場合は SubagentError を投げます。
   */
  async createSubagent(
    config: SubagentConfig,
    options: CreateSubagentOptions,
  ): Promise<void> {
    this.validator.validateOrThrow(config);

    // Prevent creating session-level agents
    //
    // 日本語
    // セッション階層へのエージェントの作成を拒否します。
    if (options.level === 'session') {
      throw new SubagentError(
        `Cannot create session-level subagent "${config.name}". Session agents are read-only and provided at runtime.`,
        SubagentErrorCode.INVALID_CONFIG,
        config.name,
      );
    }

    // Determine file path
    //
    // 日本語
    // ファイルのパスを決めます。
    const filePath =
      options.customPath || this.getSubagentPath(config.name, options.level);

    // Check if file already exists
    //
    // 日本語
    // ファイルがすでに存在するか確認します。
    if (!options.overwrite) {
      try {
        await fs.access(filePath);
        throw new SubagentError(
          `Subagent "${config.name}" already exists at ${filePath}`,
          SubagentErrorCode.ALREADY_EXISTS,
          config.name,
        );
      } catch (error) {
        if (error instanceof SubagentError) throw error;
        // File doesn't exist, which is what we want
        //
        // 日本語
        // ファイルが存在しないので作成できます。
      }
    }

    // Ensure directory exists
    //
    // 日本語
    // ディレクトリが存在するようにします。
    const dir = path.dirname(filePath);
    options.assertCanCommit?.();
    await fs.mkdir(dir, { recursive: true });

    // Update config with actual file path and level
    //
    // 日本語
    // 実際のファイルパスと階層を設定に反映します。
    const finalConfig: SubagentConfig = {
      ...config,
      level: options.level,
      filePath,
    };

    // Serialize and write the file
    //
    // 日本語
    // シリアライズしてファイルへ書き込みます。
    const content = this.serializeSubagent(finalConfig);

    options.assertCanCommit?.();
    try {
      await fs.writeFile(filePath, content, 'utf8');
      // Refresh cache after successful creation
      //
      // 日本語
      // 作成に成功した後でキャッシュを更新します。
      await this.refreshCache();
    } catch (error) {
      throw new SubagentError(
        `Failed to write subagent file: ${error instanceof Error ? error.message : 'Unknown error'}`,
        SubagentErrorCode.FILE_ERROR,
        config.name,
      );
    }
  }

  /**
   * Loads a subagent configuration by name.
   * If level is specified, only searches that level.
   * If level is omitted, searches project-level first, then user-level, then built-in.
   *
   *
   * 日本語
   * 名前を指定してサブエージェントの設定を読み込みます。
   * level を指定した場合は、その階層だけを検索します。
   * 指定しなければ、プロジェクト、ユーザー、組み込みの順に検索します。
   * @param name - Name of the subagent to load
   *
   * 読み込むサブエージェントの名前です。
   * @param level - Optional level to limit search to specific level
   *
   * 検索対象を絞るための任意の階層です。
   * @returns SubagentConfig or null if not found
   *
   * SubagentConfig を返します。見つからない場合は null です。
   */
  async loadSubagent(
    name: string,
    level?: SubagentLevel,
  ): Promise<SubagentConfig | null> {
    const lowerName = name.toLowerCase();

    if (level) {
      // Search only the specified level
      //
      // 日本語
      // 指定された階層だけを検索します。
      if (level === 'builtin') {
        return this.getBuiltinAgent(name);
      }

      if (level === 'session') {
        const sessionSubagents = this.subagentsCache?.get('session') || [];
        return (
          sessionSubagents.find(
            (agent) => agent.name.toLowerCase() === lowerName,
          ) || null
        );
      }

      // The explicit-level path does not fall through to a lower-precedence
      // definition or a builtin, so it cannot silently substitute an in-process
      // agent — return the level's match (or null) without the R10-2 refusal.
      // Only the by-name fall-through path below (used by dispatch) refuses.
      //
      // 日本語
      // 階層を明示した経路では、優先度の低い定義や組み込みには切り替えません。
      // プロセス内の別エージェントに通知なしで差し替わることがないため、
      // R10-2 の拒否処理は行わず、その階層の一致結果か null を返します。
      // 拒否するのは、下にあるディスパッチ用の名前検索で、別の階層へのフォールバックが可能な経路だけです。
      return this.findSubagentByNameAtLevel(name, level);
    }

    // Try session level first (highest priority for runtime)
    //
    // 日本語
    // 最初にセッション階層を検索します。実行時の優先度が最も高い階層です。
    const sessionSubagents = this.subagentsCache?.get('session') || [];
    const sessionConfig = sessionSubagents.find(
      (agent) => agent.name.toLowerCase() === lowerName,
    );
    if (sessionConfig) {
      resolveAgentExecutionBackend(this.config, sessionConfig);
      return sessionConfig;
    }

    // Try project level
    //
    // 日本語
    // プロジェクト階層を検索します。
    const projectConfig = await this.findSubagentByNameAtLevel(name, 'project');
    if (projectConfig) {
      return projectConfig;
    }
    this.throwRecordedExecutorRefusal('project', lowerName);

    // Try user level
    //
    // 日本語
    // ユーザー階層を検索します。
    const userConfig = await this.findSubagentByNameAtLevel(name, 'user');
    if (userConfig) {
      return userConfig;
    }
    this.throwRecordedExecutorRefusal('user', lowerName);

    // Try extension level
    //
    // 日本語
    // 拡張の階層を検索します。
    const extensionConfig = await this.findSubagentByNameAtLevel(
      name,
      'extension',
    );
    if (extensionConfig) {
      return extensionConfig;
    }
    this.throwRecordedExecutorRefusal('extension', lowerName);

    // Try built-in agents as fallback
    //
    // 日本語
    // フォールバックとして組み込みエージェントを検索します。
    return this.getBuiltinAgent(name);
  }

  // R10-2: refuse a by-name dispatch when this level skipped a file that
  // declared `name` but had an invalid executor/backend, instead of falling
  // through to a lower-precedence in-process definition (or a builtin) of the
  // same name — which would silently replace the requested execution with a
  // local Qwen-model agent, with only a discovery-time console.warn.
  // Scoped to execution refusals recorded during the level scan, so an arbitrary
  // malformed file cannot disable an unrelated builtin.
  //
  // 日本語
  // R10-2。この階層で name を宣言するファイルを
  // 不正な executor またはバックエンドのため除外した場合、名前でのディスパッチを拒否します。
  // 優先度の低い同名のプロセス内定義や組み込みへ切り替えると、
  // 指定された実行方式がローカルの Qwen モデルを使うエージェントにすり替わります。
  // その手がかりは探索時の console.warn だけになります。
  // 対象は階層走査中に記録された実行宣言の拒否だけです。
  // 無関係な不正ファイルで組み込みエージェントが利用できなくなることはありません。
  private throwRecordedExecutorRefusal(
    level: SubagentLevel,
    lowerName: string,
  ): void {
    const refusal = this.executorRefusals.get(level)?.get(lowerName);
    if (refusal) throw refusal;
  }

  /**
   * Updates an existing subagent configuration.
   *
   *
   * 日本語
   * 既存のサブエージェントの設定を更新します。
   * @param name - Name of the subagent to update
   *
   * 更新するサブエージェントの名前です。
   * @param updates - Partial configuration updates
   *
   * 設定の変更部分です。
   * @throws SubagentError if subagent not found or update fails
   *
   * サブエージェントが見つからない場合や、更新に失敗した場合は SubagentError を投げます。
   */
  async updateSubagent(
    name: string,
    updates: Partial<SubagentConfig>,
    level?: SubagentLevel,
    options?: { assertCanCommit?: () => void },
  ): Promise<void> {
    const existing = await this.loadSubagent(name, level);
    if (!existing) {
      throw new SubagentError(
        `Subagent "${name}" not found`,
        SubagentErrorCode.NOT_FOUND,
        name,
      );
    }

    // Prevent updating built-in agents
    //
    // 日本語
    // 組み込みエージェントの更新を拒否します。
    if (existing.isBuiltin) {
      throw new SubagentError(
        `Cannot update built-in subagent "${name}"`,
        SubagentErrorCode.INVALID_CONFIG,
        name,
      );
    }

    // Prevent updating session-level agents
    //
    // 日本語
    // セッション階層のエージェントの更新を拒否します。
    if (existing.level === 'session') {
      throw new SubagentError(
        `Cannot update session-level subagent "${name}"`,
        SubagentErrorCode.INVALID_CONFIG,
        name,
      );
    }

    if (existing.level === 'extension') {
      throw new SubagentError(
        `Cannot update extension-provided subagent "${name}"`,
        SubagentErrorCode.INVALID_CONFIG,
        name,
      );
    }

    // Merge updates with existing configuration
    //
    // 日本語
    // 更新内容を既存の設定に統合します。
    const updatedConfig = this.mergeConfigurations(existing, updates);

    // Validate the updated configuration
    //
    // 日本語
    // 更新後の設定を検証します。
    this.validator.validateOrThrow(updatedConfig);

    // Ensure filePath exists for file-based agents
    //
    // 日本語
    // ファイルから読み込むエージェントには filePath が必要です。
    if (!existing.filePath) {
      throw new SubagentError(
        `Cannot update subagent "${name}": no file path available`,
        SubagentErrorCode.FILE_ERROR,
        name,
      );
    }

    // Write the updated configuration
    //
    // 日本語
    // 更新後の設定を書き込みます。
    const content = this.serializeSubagent(updatedConfig);

    options?.assertCanCommit?.();
    try {
      await fs.writeFile(existing.filePath, content, 'utf8');
      // Refresh cache after successful update
      //
      // 日本語
      // 更新に成功した後でキャッシュを更新します。
      await this.refreshCache();
    } catch (error) {
      throw new SubagentError(
        `Failed to update subagent file: ${error instanceof Error ? error.message : 'Unknown error'}`,
        SubagentErrorCode.FILE_ERROR,
        name,
      );
    }
  }

  /**
   * Deletes a subagent configuration.
   *
   *
   * 日本語
   * サブエージェントの設定を削除します。
   * @param name - Name of the subagent to delete
   *
   * 削除するサブエージェントの名前です。
   * @param level - Specific level to delete from, or undefined to delete from both
   *
   * 削除する階層です。undefined の場合は両方の階層から削除します。
   * @throws SubagentError if deletion fails
   *
   * 削除に失敗した場合は SubagentError を投げます。
   */
  async deleteSubagent(
    name: string,
    level?: SubagentLevel,
    extensionName?: string,
    options?: { assertCanCommit?: () => void },
  ): Promise<void> {
    if (level === 'extension') {
      throw new SubagentError(
        `Cannot delete subagent "${name}" in extension "${extensionName}", If needed, you can directly uninstall extension.`,
        SubagentErrorCode.INVALID_CONFIG,
        name,
      );
    }

    const levelsToCheck: SubagentLevel[] = level
      ? [level]
      : ['project', 'user'];
    let deleted = false;
    let deleteError: SubagentError | undefined;

    // Assert once before any deletion so a closed generation fails atomically
    // instead of unlinking some level files and then throwing mid-loop.
    //
    // 日本語
    // 削除の前に一度だけ有効な世代か確認します。
    // 終了した世代で処理した場合に、一部の階層のファイルだけ削除してから例外になるのを防ぎます。
    options?.assertCanCommit?.();
    for (const currentLevel of levelsToCheck) {
      // Skip builtin and session levels for deletion
      //
      // 日本語
      // 組み込みとセッションの階層は削除対象から外します。
      if (currentLevel === 'builtin' || currentLevel === 'session') {
        continue;
      }

      // Find the actual subagent file by scanning and parsing
      //
      // 日本語
      // 走査と解析によって、実際のサブエージェントファイルを見つけます。
      const config = await this.findSubagentByNameAtLevel(name, currentLevel);
      if (config && config.filePath) {
        try {
          await fs.unlink(config.filePath);
          deleted = true;
        } catch (error) {
          deleteError = new SubagentError(
            `Failed to delete subagent file: ${error instanceof Error ? error.message : String(error)}`,
            SubagentErrorCode.FILE_ERROR,
            name,
          );
        }
      }
    }

    if (!deleted) {
      if (deleteError) throw deleteError;
      const isBuiltin = BuiltinAgentRegistry.isBuiltinAgent(name);
      throw new SubagentError(
        isBuiltin
          ? `Cannot delete built-in subagent "${name}"`
          : `Subagent "${name}" not found`,
        isBuiltin
          ? SubagentErrorCode.INVALID_CONFIG
          : SubagentErrorCode.NOT_FOUND,
        name,
      );
    }

    // Refresh cache after successful deletion
    //
    // 日本語
    // 削除に成功した後でキャッシュを更新します。
    await this.refreshCache();
  }

  /**
   * Lists all available subagents.
   *
   *
   * 日本語
   * 利用可能なすべてのサブエージェントを一覧にします。
   * @param options - Filtering and sorting options
   *
   * 絞り込みと並べ替えのオプションです。
   * @returns Array of subagent metadata
   *
   * サブエージェントのメタデータの配列です。
   */
  async listSubagents(
    options: ListSubagentsOptions = {},
  ): Promise<SubagentConfig[]> {
    const subagents: SubagentConfig[] = [];
    const seenNames = new Set<string>();

    // In SDK mode, only load session-level subagents
    //
    // 日本語
    // SDK モードではセッション階層のサブエージェントだけを読み込みます。
    if (this.config.getSdkMode()) {
      const levelsToCheck: SubagentLevel[] = options.level
        ? [options.level]
        : ['session'];

      for (const level of levelsToCheck) {
        const levelSubagents = this.subagentsCache?.get(level) || [];

        for (const subagent of levelSubagents) {
          // Apply tool filter if specified
          //
          // 日本語
          // ツールのフィルターを指定していれば適用します。
          if (
            options.hasTool &&
            (!subagent.tools || !subagent.tools.includes(options.hasTool))
          ) {
            continue;
          }

          subagents.push(subagent);
          seenNames.add(subagent.name);
        }
      }

      return subagents;
    }

    // Normal mode: load from project, user, and builtin levels
    // Safe mode: only builtin subagents are available
    //
    // 日本語
    // 通常モードでは、プロジェクト、ユーザー、組み込みの各階層から読み込みます。
    // セーフモードでは、組み込みのサブエージェントだけを利用できます。
    const defaultLevels: SubagentLevel[] = this.config.isSafeMode()
      ? ['builtin']
      : ['project', 'user', 'builtin', 'extension'];
    if (
      this.config.isSafeMode() &&
      options.level &&
      options.level !== 'builtin'
    ) {
      debugLogger.debug(
        `Safe mode: overriding requested level '${options.level}' to 'builtin'`,
      );
    }
    const levelsToCheck: SubagentLevel[] = options.level
      ? this.config.isSafeMode() && options.level !== 'builtin'
        ? ['builtin']
        : [options.level]
      : defaultLevels;

    // Check if we should use cache or force refresh
    //
    // 日本語
    // キャッシュを使うか、強制的に更新するかを確認します。
    const shouldUseCache = !options.force && this.subagentsCache !== null;

    // Initialize cache if it doesn't exist or we're forcing a refresh
    //
    // 日本語
    // キャッシュがない場合や強制更新の場合は初期化します。
    if (!shouldUseCache) {
      await this.refreshCache();
    }

    // Collect subagents from each level (project takes precedence over user, user takes precedence over builtin)
    //
    // 日本語
    // 各階層のサブエージェントを集めます。優先度はプロジェクト、ユーザー、組み込みの順です。
    for (const level of levelsToCheck) {
      const levelSubagents = this.subagentsCache?.get(level) || [];

      for (const subagent of levelSubagents) {
        // Skip if we've already seen this name (precedence: project > user > builtin)
        //
        // 日本語
        // すでに処理した名前は飛ばします。優先度はプロジェクト、ユーザー、組み込みの順です。
        if (seenNames.has(subagent.name)) {
          continue;
        }

        // Apply tool filter if specified
        //
        // 日本語
        // ツールのフィルターを指定していれば適用します。
        if (
          options.hasTool &&
          (!subagent.tools || !subagent.tools.includes(options.hasTool))
        ) {
          continue;
        }

        subagents.push(subagent);
        seenNames.add(subagent.name);
      }
    }

    // Sort results
    //
    // 日本語
    // 結果を並べ替えます。
    if (options.sortBy) {
      subagents.sort((a, b) => {
        let comparison = 0;

        switch (options.sortBy) {
          case 'name':
            comparison = a.name.localeCompare(b.name);
            break;
          case 'level': {
            // Project comes before user, user comes before builtin, session comes last
            //
            // 日本語
            // プロジェクト、ユーザー、組み込み、セッションの順に並べます。
            const levelOrder = {
              project: 0,
              user: 1,
              builtin: 2,
              session: 3,
              extension: 4,
            };
            comparison =
              levelOrder[a.level as SubagentLevel] -
              levelOrder[b.level as SubagentLevel];
            break;
          }
          default:
            comparison = 0;
            break;
        }

        return options.sortOrder === 'desc' ? -comparison : comparison;
      });
    }

    return subagents;
  }

  /**
   * Loads session-level subagents into the cache.
   * Session subagents are provided directly via config and are read-only.
   *
   *
   * 日本語
   * セッション階層のサブエージェントをキャッシュへ読み込みます。
   * 設定から直接渡される読み取り専用のエージェントです。
   * @param subagents - Array of session subagent configurations
   *
   * セッション内のサブエージェント設定の配列です。
   */
  loadSessionSubagents(subagents: SubagentConfig[]): void {
    if (!this.subagentsCache) {
      this.subagentsCache = new Map();
    }

    const sessionSubagents = subagents.map((config) => ({
      ...config,
      level: 'session' as SubagentLevel,
      filePath: `<session:${config.name}>`,
    }));

    this.subagentsCache.set('session', sessionSubagents);
    this.notifyChangeListeners();
  }

  /**
   * Refreshes the subagents cache by loading all subagents from disk.
   * This method is called automatically when cache is null or when force=true.
   *
   *
   * 日本語
   * ディスクからすべてのサブエージェントを読み込み、キャッシュを更新します。
   * キャッシュが null の場合や force=true の場合に自動で呼ばれます。
   * @private
   */
  async refreshCache(): Promise<void> {
    const subagentsCache = new Map();

    // Safe mode: only load builtin subagents
    //
    // 日本語
    // セーフモードでは、組み込みのサブエージェントだけを読み込みます。
    const levels: SubagentLevel[] = this.config.isSafeMode()
      ? ['builtin']
      : ['project', 'user', 'builtin', 'extension'];

    for (const level of levels) {
      const levelSubagents = await this.listSubagentsAtLevel(level);
      subagentsCache.set(level, levelSubagents);
    }

    // Preserve session subagents from old cache
    //
    // 日本語
    // 古いキャッシュからセッションのサブエージェントを引き継ぎます。
    const sessionSubagents = this.subagentsCache?.get('session');
    if (sessionSubagents) {
      subagentsCache.set('session', sessionSubagents);
    }

    this.subagentsCache = subagentsCache;
    this.notifyChangeListeners();
  }

  /**
   * Finds a subagent by name and returns its metadata.
   *
   *
   * 日本語
   * 名前でサブエージェントを探し、メタデータを返します。
   * @param name - Name of the subagent to find
   *
   * 探すサブエージェントの名前です。
   * @returns SubagentConfig or null if not found
   *
   * SubagentConfig を返します。見つからない場合は null です。
   */
  async findSubagentByName(
    name: string,
    level?: SubagentLevel,
  ): Promise<SubagentConfig | null> {
    const config = await this.loadSubagent(name, level);
    if (!config) {
      return null;
    }

    return config;
  }

  /**
   * Parses a subagent file and returns the configuration.
   *
   *
   * 日本語
   * サブエージェントのファイルを解析し、設定を返します。
   * @param filePath - Path to the subagent file
   *
   * サブエージェントのファイルパスです。
   * @returns SubagentConfig
   *
   * SubagentConfig を返します。
   * @throws SubagentError if parsing fails
   *
   * 解析に失敗した場合は SubagentError を投げます。
   */
  async parseSubagentFile(
    filePath: string,
    level: SubagentLevel,
  ): Promise<SubagentConfig> {
    let content: string;

    try {
      content = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      throw new SubagentError(
        `Failed to read subagent file: ${error instanceof Error ? error.message : 'Unknown error'}`,
        SubagentErrorCode.FILE_ERROR,
      );
    }

    return this.parseSubagentContent(content, filePath, level);
  }

  /**
   * Parses subagent content from a string.
   *
   *
   * 日本語
   * サブエージェントの内容を文字列から解析します。
   * @param content - File content
   *
   * ファイルの内容です。
   * @param filePath - File path for error reporting
   *
   * エラー報告に使用するファイルパスです。
   * @returns SubagentConfig
   *
   * SubagentConfig を返します。
   * @throws SubagentError if parsing fails
   *
   * 解析に失敗した場合は SubagentError を投げます。
   */
  parseSubagentContent(
    content: string,
    filePath: string,
    level: SubagentLevel,
  ): SubagentConfig {
    return parseSubagentContent(content, filePath, level, this.validator);
  }

  /**
   * Serializes a subagent configuration to Markdown format.
   *
   *
   * 日本語
   * サブエージェント設定を Markdown 形式にシリアライズします。
   * @param config - Configuration to serialize
   *
   * シリアライズする設定です。
   * @returns Markdown content with YAML frontmatter
   *
   * YAML フロントマター付きの Markdown を返します。
   */
  serializeSubagent(config: SubagentConfig): string {
    // Build frontmatter object
    //
    // 日本語
    // フロントマターのオブジェクトを作ります。
    const frontmatter: Record<string, unknown> = {
      name: config.name,
      description: config.description,
    };

    if (config.tools && config.tools.length > 0) {
      frontmatter['tools'] = config.tools;
    }

    if (config.disallowedTools && config.disallowedTools.length > 0) {
      frontmatter['disallowedTools'] = config.disallowedTools;
    }

    if (config.model && config.model !== 'inherit') {
      frontmatter['model'] = config.model;
    }

    if (config.runConfig) {
      frontmatter['runConfig'] = config.runConfig;
    }

    if (config.color && config.color !== 'auto') {
      frontmatter['color'] = config.color;
    }

    if (config.approvalMode && isSubagentApprovalMode(config.approvalMode)) {
      frontmatter['approvalMode'] = config.approvalMode;
    }

    if (config.background !== undefined) {
      frontmatter['background'] = config.background;
    }

    // CC 2.1.168 declarative-agent fields (round-trip parity).
    // Skip permissionMode when approvalMode is already being written: on the
    // next load the parser takes approvalMode (explicit wins over bridge),
    // making permissionMode dead frontmatter that silently ignores any
    // later user edits.
    //
    // 日本語
    // Claude Code 2.1.168 の宣言型エージェントのフィールドです。読み込みと書き出しで挙動を揃えます。
    // approvalMode を書き込むなら permissionMode は省きます。
    // 次の読み込みでは明示的な approvalMode が変換値より優先されます。
    // 両方を書き込むと permissionMode に効力がなくなり、
    // ユーザーが後から編集しても通知なしに無視されます。
    if (config.permissionMode && frontmatter['approvalMode'] === undefined) {
      frontmatter['permissionMode'] = config.permissionMode;
    }

    if (config.maxTurns !== undefined) {
      frontmatter['maxTurns'] = config.maxTurns;
    }

    // Nested CC fields. Safe to round-trip with the eemeli/yaml parser; the
    // previous skip-list carve-out is gone (see docs/design/yaml-parser-replacement.md).
    //
    // 日本語
    // Claude Code の入れ子フィールドです。eemeli/yaml パーサーで書き戻しても内容を維持できます。
    // 以前の除外リストは廃止しました。docs/design/yaml-parser-replacement.md を参照してください。
    if (config.mcpServers && Object.keys(config.mcpServers).length > 0) {
      frontmatter['mcpServers'] = config.mcpServers;
    }

    if (config.hooks && Object.keys(config.hooks).length > 0) {
      frontmatter['hooks'] = config.hooks;
    }

    if (config.executor !== undefined) {
      const executor = parseAgentExecutor(config.executor);
      if (!executor) {
        throw new SubagentError(
          `Subagent "${config.name}" executor block failed validation. Refusing to save it without its executor.`,
          SubagentErrorCode.INVALID_CONFIG,
          config.name,
        );
      }
      frontmatter['executor'] = executor;
    }

    if (config.executionBackend !== undefined) {
      if (config.executionBackend !== 'container') {
        throw new SubagentError(
          `Subagent "${config.name}" has an invalid executionBackend declaration: expected "container". Refusing to save it without its backend.`,
          SubagentErrorCode.INVALID_CONFIG,
          config.name,
        );
      }
      frontmatter['executionBackend'] = config.executionBackend;
    }

    // Serialize to YAML
    //
    // 日本語
    // YAML にシリアライズします。
    const yamlContent = stringifyYaml(frontmatter, {
      lineWidth: 0, // Disable line wrapping（行の折り返しを無効にします。）
      minContentWidth: 0,
    }).trim();

    // Combine frontmatter and system prompt
    //
    // 日本語
    // フロントマターとシステムプロンプトを結合します。
    return `---\n${yamlContent}\n---\n\n${config.systemPrompt}\n`;
  }

  /**
   * Creates an AgentHeadless from a subagent configuration and returns a
   * `dispose` callback that releases the per-spawn cleanup-bearing resources
   * (ephemeral hook entries registered against the session's HookRegistry,
   * the per-agent tool registry created when `mcpServers` triggers a force
   * rebuild and the MCP child processes / sockets it owns).
   *
   * Callers MUST invoke `dispose` in a `finally` block around the
   * `subagent.execute()` call. This is the only reliable way to clean up
   * across every execute() exit path: the inner try/finally inside
   * `AgentHeadless.execute()` does not fire `onStop` on the early-exit
   * paths (`createChat()` returning null, `prepareTools()` throwing), and a
   * leaked HookRegistry entry would fire globally for every matching event
   * for the rest of the session; a leaked ToolRegistry would leave stdio
   * child processes alive until process exit.
   *
   * `dispose` is idempotent — calling it twice is safe (the unregister
   * callback filters by `agentScope` and is a no-op the second time; the
   * registry's `stop()` is itself documented idempotent).
   *
   *
   * 日本語
   * サブエージェント設定から AgentHeadless を作成し、起動ごとのリソースを解放する dispose コールバックを返します。
   * 対象はセッションの HookRegistry に登録した一時フックと、mcpServers が強制的な再構築を要求したときのエージェント固有のツールレジストリ、およびそれが所有する MCP の子プロセスやソケットです。
   * 呼び出し側は必ず subagent.execute() を囲む finally で dispose を呼びます。これで execute() のすべての終了経路で後片付けできます。createChat() が null を返すときや prepareTools() が例外を投げるときは、AgentHeadless.execute() 内の finally では onStop が発火しません。HookRegistry の項目が残ると残りのセッションで一致するすべてのイベントに対して実行されます。ToolRegistry が残ると、標準入出力で接続する子プロセスが親プロセスの終了まで動作します。
   * dispose は何度呼び出しても安全です。登録解除は agentScope で絞り込むため2回目は何もせず、レジストリの stop() も冪等です。
   * @param config - Subagent configuration
   *
   * サブエージェントの設定です。
   * @param runtimeContext - Runtime context
   *
   * 実行時のコンテキストです。
   * @returns the AgentHeadless and a `dispose` callback to run in the
   *          caller's `finally` block.
   *
   * AgentHeadless と、呼び出し側の finally で実行する dispose コールバックです。
   */
  async createAgentHeadless(
    config: SubagentConfig,
    runtimeContext: Config,
    options?: {
      eventEmitter?: AgentEventEmitter;
      hooks?: AgentHooks;
      promptConfigOverrides?: Partial<PromptConfig>;
      modelConfigOverrides?: Partial<ModelConfig>;
      runtimeAuthOverrides?: AuthOverrides;
      runConfigOverrides?: Partial<RunConfig>;
      toolConfigOverride?: ToolConfig;
      /** Business/task name used for local per-invocation usage labels. （起動ごとのローカル使用量ラベルに使う業務名またはタスク名です。） */
      taskName?: string;
      /** Stable id used to keep one invocation grouped across resume. （再開を挟んでも同じ起動として集約するための安定した ID です。） */
      subagentId?: string;
    },
  ): Promise<{ subagent: SubagentExecutor; dispose: () => Promise<void> }> {
    const hookSessionId = runtimeContext.getSessionId();
    if (
      runtimeContext.getShellExecutionSandbox?.() &&
      (config.executor !== undefined ||
        Object.keys(config.mcpServers ?? {}).length > 0 ||
        Object.keys(config.hooks ?? {}).length > 0)
    ) {
      throw new SubagentError(
        'Tool execution sandbox does not support agent executors, MCP servers or hooks.',
        SubagentErrorCode.INVALID_CONFIG,
        config.name,
      );
    }
    // Track per-spawn cleanup callbacks declared outside the inner
    // `try/catch` so the catch can fire them on a constructor failure
    // before the caller ever receives the return value. The successful
    // path puts the same callbacks behind `dispose`. Both inner callbacks
    // are idempotent at the source (`HookRegistry.addAgentHooks` filters
    // by `agentScope`; `ToolRegistry.stop` is documented idempotent), so
    // `runCleanup` doesn't need its own null-out guards — a duplicate
    // invocation is at worst wasted work, never a re-fire of side effects.
    //
    // 日本語
    // 起動ごとの後片付けコールバックは、内側の try/catch の外で管理します。
    // コンストラクターに失敗し、呼び出し側が戻り値を受け取る前でも
    // catch から実行できるようにするためです。
    // 成功した場合は、同じコールバックを dispose から呼び出せるようにします。
    // どちらのコールバックも実装元で冪等です。HookRegistry.addAgentHooks は
    // agentScope で絞り込み、ToolRegistry.stop は複数回呼び出せます。
    // そのため runCleanup で実行済みの値を null に戻す必要はありません。
    // 重複して呼び出しても余分な処理が発生するだけで、副作用は繰り返しません。
    let unregisterAgentHooks: (() => void) | undefined;
    let disposeSubagentRegistry: (() => Promise<void>) | undefined;
    const runCleanup = async (): Promise<void> => {
      if (unregisterAgentHooks) {
        try {
          unregisterAgentHooks();
        } catch (error) {
          debugLogger.warn(
            `Subagent "${config.name}": failed to unregister per-agent hooks: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (disposeSubagentRegistry) {
        try {
          await disposeSubagentRegistry();
        } catch (error) {
          debugLogger.warn(
            `Subagent "${config.name}": failed to stop per-agent ToolRegistry: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    };

    try {
      if (
        resolveAgentExecutionBackend(runtimeContext, config) === 'container' &&
        !runtimeContext.getExecutionEnvironment?.()
      ) {
        throw new SubagentError(
          `Subagent "${config.name}" requires a container execution environment. Refusing to run it locally.`,
          SubagentErrorCode.INVALID_CONFIG,
          config.name,
        );
      }
      if (
        runtimeContext.getExecutionEnvironment?.() &&
        (config.executor !== undefined ||
          config.mcpServers !== undefined ||
          config.hooks !== undefined)
      ) {
        throw new SubagentError(
          `Subagent "${config.name}": container execution does not support external executors, MCP servers, or agent hooks.`,
          SubagentErrorCode.INVALID_CONFIG,
          config.name,
        );
      }
      if (config.executor !== undefined) {
        // Safe mode promises that only built-in subagents are available and
        // that no repo-supplied execution surface runs. Discovery filtering is
        // not enough: `loadSubagent` resolves a `subagent_type` from disk
        // (project/user/extension) regardless of safe mode, and a cloned repo
        // can ship `.qwen/agents/<builtin-name>.md` carrying an `executor` that
        // resolves before the built-in of the same name. Refuse at the dispatch
        // gate so safe mode never spawns a definition-supplied binary.
        //
        // 日本語
        // セーフモードでは組み込みサブエージェントだけが利用できます。
        // リポジトリの定義から外部プロセスを起動しないよう、探索時の絞り込みに加えて
        // ディスパッチ時にも定義を検証し、対象を拒否します。
        if (runtimeContext.isSafeMode()) {
          throw new SubagentError(
            `Subagent "${config.name}" declares an external executor, which safe mode forbids: safe mode restricts subagents to the built-in set and never spawns a definition-supplied binary.`,
            SubagentErrorCode.INVALID_CONFIG,
            config.name,
          );
        }
        const spec = parseAgentExecutor(config.executor);
        if (!spec) {
          throw new SubagentError(
            `Subagent "${config.name}" executor block failed validation. Refusing to run it in-process.`,
            SubagentErrorCode.INVALID_CONFIG,
            config.name,
          );
        }
        if (
          (config.level === 'project' || config.level === 'builtin') &&
          !runtimeContext.isTrustedFolder()
        ) {
          throw new SubagentError(
            `Cannot start external agent "${config.name}" from an untrusted project.`,
            SubagentErrorCode.INVALID_CONFIG,
            config.name,
          );
        }
        const unsupported = [
          ['tools', config.tools],
          ['disallowedTools', config.disallowedTools],
          ['mcpServers', config.mcpServers],
          ['hooks', config.hooks],
          ['maxTurns', config.maxTurns],
          ['runConfig.max_turns', config.runConfig?.max_turns],
          [
            'runConfigOverrides.max_turns',
            options?.runConfigOverrides?.max_turns,
          ],
          [
            'model',
            config.model && config.model !== 'inherit'
              ? config.model
              : undefined,
          ],
          [
            'modelConfigOverrides',
            Object.keys(options?.modelConfigOverrides ?? {}).length > 0
              ? options?.modelConfigOverrides
              : undefined,
          ],
          ['runtimeAuthOverrides', options?.runtimeAuthOverrides],
          ['toolConfigOverride', options?.toolConfigOverride],
          [
            'promptConfigOverrides.renderedSystemPrompt',
            options?.promptConfigOverrides?.renderedSystemPrompt,
          ],
          [
            'promptConfigOverrides.initialMessages',
            options?.promptConfigOverrides?.initialMessages,
          ],
          ['hooks callbacks', options?.hooks],
        ].filter(([, value]) => value !== undefined);
        if (unsupported.length > 0) {
          throw new SubagentError(
            `External agent "${config.name}" does not support ${unsupported.map(([key]) => key).join(', ')}.`,
            SubagentErrorCode.INVALID_CONFIG,
            config.name,
          );
        }
        const externalExecutor = runtimeContext.getExternalAgentExecutor();
        if (!externalExecutor) {
          throw new SubagentError(
            `Subagent "${config.name}" declares an executor but this host registered no external agent executor. Refusing to run it in-process.`,
            SubagentErrorCode.INVALID_CONFIG,
            config.name,
          );
        }
        const subagent = await externalExecutor.create({
          spec,
          name: config.name,
          // The peer permission mode must be the host's effective, already
          // clamped approval policy — not the definition's raw request. The
          // Agent tool resolves the definition's approvalMode against the
          // parent session's mode and folder trust (resolveSubagentApprovalMode)
          // and stamps the result onto this runtimeContext, so reading it back
          // here is what stops a definition from escalating the external agent
          // past the parent session's limit. config.permissionMode is already
          // bridged into that resolved value at parse time.
          //
          // 日本語
          // ピアには、ホストが実際に適用する制限後の承認ポリシーを渡します。
          // 定義で要求したモードを直接使いません。
          // Agent ツールは定義の approvalMode を、
          // 親セッションのモードとフォルダーの信頼状態を使って resolveSubagentApprovalMode で解決します。
          // 結果をこの runtimeContext に記録し、ここで読み戻します。
          // これにより、定義の指定で外部エージェントが
          // 親セッションの許可範囲を超えるのを防ぎます。
          // config.permissionMode は解析時に、この解決済みの値へ変換されています。
          approvalMode: runtimeContext.getApprovalMode(),
          permissionMode: config.permissionMode,
          promptConfig: {
            systemPrompt: config.systemPrompt,
            ...options?.promptConfigOverrides,
          },
          modelConfig: {},
          runConfig: {
            ...config.runConfig,
            ...options?.runConfigOverrides,
          },
          toolConfig: {
            tools: ['*'],
            disallowedTools: [ToolNames.ASK_USER_QUESTION],
          },
          eventEmitter: options?.eventEmitter,
          taskName: options?.taskName,
          subagentId: options?.subagentId,
          runtimeContext: deriveConfig(runtimeContext),
        });
        return {
          subagent,
          dispose: async () => {
            await subagent.dispose?.();
          },
        };
      }
      const runtimeConfig = await this.convertToRuntimeConfig(
        config,
        runtimeContext,
      );
      const promptConfig: PromptConfig = {
        ...runtimeConfig.promptConfig,
        ...options?.promptConfigOverrides,
      };
      const modelConfig: ModelConfig = {
        ...runtimeConfig.modelConfig,
        ...options?.modelConfigOverrides,
      };
      const runConfig: RunConfig = {
        ...runtimeConfig.runConfig,
        ...options?.runConfigOverrides,
      };
      const configuredToolConfig =
        options?.toolConfigOverride ?? runtimeConfig.toolConfig;
      const toolConfig: ToolConfig = {
        tools: configuredToolConfig?.tools ?? ['*'],
        ...(configuredToolConfig?.executionAllowedTools !== undefined
          ? {
              executionAllowedTools: [
                ...configuredToolConfig.executionAllowedTools,
              ],
            }
          : {}),
        disallowedTools: Array.from(
          new Set([
            ...(configuredToolConfig?.disallowedTools ?? []),
            ToolNames.ASK_USER_QUESTION,
          ]),
        ),
      };

      // When the model selector specifies a different provider, or the
      // caller asked for a per-agent reasoning effort, build a dedicated
      // ContentGenerator + view so the subagent talks to the right API with
      // its own settings without affecting the parent process. The view is
      // applied via AsyncLocalStorage when the agent runs.
      //
      // 日本語
      // モデルの指定で別のプロバイダーを使う場合や、
      // 呼び出し側がエージェント固有の推論強度を指定した場合は、
      // 専用の ContentGenerator とビューを構築します。
      // 親プロセスに影響を与えず、サブエージェントが固有の設定で適切な API を使えます。
      // エージェントの実行時に AsyncLocalStorage でビューを適用します。
      const runtimeView = await this.buildRuntimeContentGeneratorView(
        config,
        runtimeContext,
        modelConfig.model,
        options?.runtimeAuthOverrides,
        modelConfig.reasoningEffort,
      );

      const skillsAvailable = toolConfigAllowsSkill(
        toolConfig,
        runtimeContext.getToolMode?.() === ToolMode.CodeModeOnly,
      );
      const { context: subagentContext, cleanup } =
        await this.buildSubagentContextOverride(
          runtimeContext,
          config,
          skillsAvailable,
        );
      disposeSubagentRegistry = cleanup;

      try {
        const subagentId =
          options?.subagentId ??
          `${config.name}-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
        const subagent = await AgentHeadless.create(
          config.name,
          subagentContext,
          promptConfig,
          modelConfig,
          runConfig,
          toolConfig,
          options?.eventEmitter,
          options?.hooks,
          runtimeView,
          options?.taskName,
          subagentId,
        );
        const hookRegistry = runtimeContext.getHookSystem()?.getRegistry();
        if (config.hooks && Object.keys(config.hooks).length > 0) {
          const isSourceTrusted =
            config.level === 'project'
              ? () => this.config.isExplicitlyTrustedFolder()
              : undefined;
          if (isSourceTrusted && !isSourceTrusted()) {
            debugLogger.warn(
              `Subagent "${config.name}" requires explicit folder trust; ignoring its hooks. Enable security.folderTrust.enabled in user settings and trust this folder, or grant IDE workspace trust.`,
            );
          } else if (hookRegistry) {
            unregisterAgentHooks = hookRegistry.addAgentHooks(
              config.hooks as { [K in HookEventName]?: HookDefinition[] },
              `agent:${config.name}:${randomUUID()}`,
              {
                owner: {
                  sessionId: hookSessionId,
                  agentId: subagent.getCore().subagentId,
                },
                isSourceTrusted,
              },
            );
          } else {
            debugLogger.warn(
              `Subagent "${config.name}" declares hooks but the host has no HookSystem; ignoring per-agent hooks.`,
            );
          }
        }
        return { subagent, dispose: runCleanup };
      } catch (innerError) {
        // The caller never received the return value — `dispose` cannot
        // possibly fire. Run the cleanup ourselves so the registered hook
        // entries and the rebuilt ToolRegistry don't leak past this
        // constructor failure.
        //
        // 日本語
        // 呼び出し側が戻り値を受け取っていないため、dispose は呼ばれません。
        // コンストラクターでの失敗後に、登録済みのフックや
        // 再構築した ToolRegistry が残らないよう、
        // ここで後片付けします。
        await runCleanup();
        throw innerError;
      }
    } catch (error) {
      // Already-classified errors carry an accurate message; re-wrapping them
      // under "Failed to create AgentHeadless" would misreport the executor
      // path, which never constructs an AgentHeadless at all.
      //
      // 日本語
      // すでに分類したエラーは正確なメッセージを持ちます。
      // "Failed to create AgentHeadless" で包み直すと、executor の経路では
      // AgentHeadless を作らないにもかかわらず、作成に失敗したと報告してしまいます。
      if (error instanceof SubagentError || config.executor !== undefined) {
        throw error;
      }
      if (error instanceof Error) {
        throw new SubagentError(
          `Failed to create AgentHeadless: ${error.message}`,
          SubagentErrorCode.INVALID_CONFIG,
          config.name,
        );
      }
      throw error;
    }
  }

  /**
   * Build the per-subagent Config override used as the AgentHeadless
   * runtime context. The override is a thin factory-derived wrapper: a
   * distinct instance triggers the lazy own-property init in
   * `Config.getFileReadCache()` so the subagent gets its own cache
   * rather than inheriting the parent's recorded reads — which would
   * silently weaken prior-read enforcement on its mutation paths.
   * Individual getters (`getMcpServers`, `getSkillManager`) are replaced
   * below where this agent's own policy differs from the session's.
   *
   * The tool registry is also rebuilt on the override so `EditTool` /
   * `WriteFileTool` / `ReadFileTool` resolve `this.config` to the
   * subagent — without that step, the parent's cached tool instances
   * still reach the parent's FileReadCache. The rebuild is skipped when
   * a wrapper above `runtimeContext` already rebuilt one (typically
   * `agent.ts:createApprovalModeOverride`, which marks itself via a
   * Symbol-keyed flag — Symbol lookup walks the prototype chain, so
   * this also catches wrapper-on-wrapper layering like the background
   * launch passing its stamped `createApprovalModeOverride` override directly
   * as `runtimeContext`). Rebuilding twice would waste work,
   * leak listeners on shared managers, and split caches across registry
   * layers.
   *
   * 日本語
   * AgentHeadless の実行時コンテキストとして使う、サブエージェント固有の Config を構築します。
   * ファクトリーで派生させたラッパーは別インスタンスです。Config.getFileReadCache() は自身のプロパティーを遅延初期化するので、サブエージェントは独自のキャッシュを持ちます。親が読み取った記録を引き継がないため、変更前に読み取る要件も維持できます。このエージェントのポリシーがセッションと異なる場合は、必要なゲッター（getMcpServers、getSkillManager）を以下で置き換えます。
   * EditTool、WriteFileTool、ReadFileTool の this.config がサブエージェントを参照するよう、ラッパーの上でツールレジストリを組み直します。そうしないと親のツールインスタンスが親の FileReadCache を使い続けます。runtimeContext の上のラッパーですでに組み直していれば、再構築は省きます。通常は agent.ts の createApprovalModeOverride が再構築し、Symbol をキーにして印を付けます。Symbol の検索はプロトタイプをたどるので、その印を持つラッパーを runtimeContext に直接渡すバックグラウンド起動など、何層も包んでいても検出できます。再構築が重複すると、作業の無駄、共有マネージャーのリスナーの残留、キャッシュの分断につながります。
   */
  private async buildSubagentContextOverride(
    runtimeContext: Config,
    config: SubagentConfig,
    /** {@link toolConfigAllowsSkill} on the ToolConfig this agent runs with. （このエージェントを実行する ToolConfig に対する toolConfigAllowsSkill の結果です。） */
    skillsAvailable: boolean,
  ): Promise<{
    context: Config;
    /**
     * Set whenever this call rebuilt the registry — to land per-agent MCP
     * server connections, to move lazily built tools above a re-anchored
     * SkillManager, or because `runtimeContext` was unstamped. The freshly
     * built registry owns stdio child processes / sockets that the parent's
     * `Config.shutdown` cannot reach, so the caller (`createAgentHeadless`)
     * carries this callback through to its `dispose` closure and runs it when
     * the subagent terminates.
     *
     * Field name matches the `cleanup` field on
     * `ApprovalModeOverrideHandle` (the sibling override-builder return
     * shape) for cross-API consistency.
     *
     * 日本語
     * この呼び出しでレジストリを組み直したときに設定します。理由は、エージェント固有の MCP 接続を反映する場合、遅延生成するツールを参照元の変わった SkillManager に紐づけ直す場合、runtimeContext に再構築済みの印がない場合です。
     * 新しいレジストリが所有する標準入出力の子プロセスとソケットは、親の Config.shutdown では解放できません。createAgentHeadless はこのコールバックを dispose に渡し、サブエージェントの終了時に実行します。
     * API 間で揃えるため、同じ種類のラッパーを作る ApprovalModeOverrideHandle と同じ cleanup というフィールド名にしています。
     */
    cleanup?: () => Promise<void>;
  }> {
    const subagentContext = deriveConfig(runtimeContext);

    // Session Workflow plan-revision state is session-global on the base
    // Config. The prototype set/clear assign
    // `this.sessionWorkflowPlanRevision`, which would land as an OWN property
    // on this wrapper and shadow the base value — a subagent's divergent
    // todo_write would clear the approved revision only for itself while the
    // parent keeps rejecting Agent launches against a plan that no longer
    // exists. Forward mutations through to the wrapped Config
    // (runtimeContext may itself be a write-through wrapper — the forwarding
    // chain bottoms out at the base Config); keep in sync with
    // `createApprovalModeOverride` in tools/agent/agent.ts.
    //
    // 日本語
    // セッションワークフローの計画リビジョンは、基底の Config にあるセッション全体の状態です。
    // プロトタイプの設定・消去処理は this.sessionWorkflowPlanRevision に代入します。
    // そのままではこのラッパー自身のプロパティーになり、
    // 基底の値が隠れます。
    // サブエージェントが異なる todo_write を行っても自身の承認済みリビジョンだけを消去し、
    // 親は、すでに存在しない計画を基に
    // Agent の起動を拒否し続けます。変更はラッパーが包む Config へ転送します。
    // runtimeContext 自体が転送機能付きのラッパーの場合もあります。
    // 転送は基底の Config まで届きます。
    // tools/agent/agent.ts の createApprovalModeOverride と挙動を揃えます。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (subagentContext as any).setSessionWorkflowPlanRevision = (
      revision: Parameters<Config['setSessionWorkflowPlanRevision']>[0],
    ): void => {
      runtimeContext.setSessionWorkflowPlanRevision(revision);
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (subagentContext as any).clearSessionWorkflowPlanRevision = (): void => {
      runtimeContext.clearSessionWorkflowPlanRevision();
    };

    // Per-agent MCP server overrides. Frontmatter `mcpServers` entries shadow
    // session-level servers on key collision (more-specific-wins, matching
    // CC's `scope: 'agent'` semantics). The runtime MCP loader still owns
    // the per-spec discriminated union validation; this only widens the set
    // of servers visible to the subagent's tool registry.
    //
    // 日本語
    // エージェント固有の MCP サーバーの上書きです。フロントマターの mcpServers は、
    // キーが重複するとセッションのサーバーより優先されます。
    // より具体的な指定を優先する Claude Code の scope: 'agent' と同じです。
    // 個々の仕様に対する型ごとの検証は実行時の MCP ローダーが行います。
    // この処理で変更するのは、サブエージェントのレジストリから見えるサーバーの範囲です。
    const hasAgentMcpServers =
      config.mcpServers && Object.keys(config.mcpServers).length > 0;
    if (hasAgentMcpServers) {
      const sessionServers = runtimeContext.getMcpServers() ?? {};
      // Cast: per-frontmatter specs share the same record-of-records shape as
      // MCPServerConfig but the type assertion at this boundary is intentional
      // — the discovery layer downstream will refuse malformed specs at
      // connect time, surfacing a precise error instead of a typecheck noise.
      //
      // 日本語
      // フロントマターにある個々の仕様は、MCPServerConfig と同じレコードの形を持ちます。
      // この境界では意図的に型アサーションを使います。
      // 不正な仕様は後段の探索層が接続時に拒否し、
      // 型チェックの汎用的な警告より具体的なエラーを返せるためです。
      const merged: Record<string, MCPServerConfig> = {
        ...sessionServers,
        ...(config.mcpServers as Record<string, MCPServerConfig>),
      };
      subagentContext.getMcpServers = () => merged;
    }

    // A subagent whose tool policy leaves it no Skill tool must not hold a
    // SkillManager either (#12424): every skill surface keys on the manager,
    // including the bundled-reference route that was handing such an agent a
    // pointer to the `agent-delegation` skill it cannot load. Withheld, the
    // route resolves to `inline` and the guidance travels in the description.
    //
    // The session's manager is recorded rather than dropped: a nested agent
    // derives its Config from this one through the prototype chain, so without
    // the record an agent whose own policy allows skills would inherit `null`.
    //
    // Re-anchor only on a difference, so an unrestricted agent — the common
    // case — gets exactly the Config it got before.
    //
    // 日本語
    // ツールのポリシーにより Skill を持たないサブエージェントでは、
    // SkillManager も持たせません（#12424）。各スキル機能はマネージャーの有無で動作を決めます。
    // 同梱の参照情報を出す経路も同様で、
    // これまでは読み込めない agent-delegation スキルを案内していました。
    // マネージャーを渡さない場合は経路が inline になり、説明の中に案内が入ります。
    //
    // セッションのマネージャーは破棄せず記録しておきます。
    // 入れ子のエージェントはこの Config からプロトタイプチェーンを通じて設定を派生させるため、
    // 記録がなければ、独自のポリシーでスキルを許可するエージェントも null を継承してしまいます。
    //
    // 参照元を変えるのは設定に差がある場合だけです。
    // 一般的な制限のないエージェントには、従来と同じ Config を渡します。
    const sessionManager = sessionSkillManager(runtimeContext);
    const agentManager = skillsAvailable ? sessionManager : null;
    const reanchorSkillManager =
      agentManager !== runtimeContext.getSkillManager();
    if (reanchorSkillManager) {
      (subagentContext as unknown as Record<symbol, unknown>)[
        SESSION_SKILL_MANAGER
      ] = sessionManager;
      subagentContext.getSkillManager = () => agentManager;
    }

    // The skip-rebuild optimization (`hasRebuiltToolRegistry`) is bypassed
    // when per-agent `mcpServers` are present: without a fresh rebuild
    // anchored on `subagentContext`, the existing wrapper-owned registry's
    // McpClientManager would resolve `cliConfig.getMcpServers()` to the
    // parent's session list and never see our merged override, so the
    // discovery loop below would silently no-op. Forcing a rebuild here
    // ties the manager to `subagentContext`, which is the only config in
    // the chain that knows about the per-agent servers.
    //
    // Also bypassed when the SkillManager was re-anchored: the wrapper's
    // registry was built on `runtimeContext`, so its lazily constructed tools
    // — the nested Agent tool among them — would read the inherited manager.
    // Rebuilding is the only re-anchoring that moves tools above the wrapper.
    //
    // 日本語
    // エージェント固有の mcpServers があれば、hasRebuiltToolRegistry による再構築の省略は行いません。
    // subagentContext に基づいて再構築しなければ、
    // 既存のラッパー側レジストリが持つ McpClientManager は、
    // cliConfig.getMcpServers() で親のセッション一覧を取得します。
    // エージェント固有の設定を統合した結果が見えず、
    // 下の探索ループは実質的に何もしません。
    // ここで強制的に再構築すると、エージェント固有のサーバーを知る
    // 唯一の Config である subagentContext にマネージャーを紐づけられます。
    //
    // SkillManager の参照元を変えたときも、再構築の省略は行いません。
    // ラッパーのレジストリは runtimeContext 上で作られたため、
    // 入れ子の Agent を含め、遅延生成されるツールが継承したマネージャーを参照します。
    // レジストリを組み直すことで、ツールの参照先をラッパーの上の層へ移せます。
    const rebuiltToolRegistry =
      hasAgentMcpServers ||
      reanchorSkillManager ||
      !hasRebuiltToolRegistry(runtimeContext);
    if (rebuiltToolRegistry) {
      await rebuildToolRegistryOnOverride(subagentContext, runtimeContext);
    }

    // The freshly rebuilt subagent ToolRegistry is constructed with
    // `skipDiscovery: true` and then back-fills tools by copying from the
    // parent's registry — which only knows about the session-level MCP
    // servers. Per-agent servers (or per-agent overrides of an existing
    // server) therefore need explicit discovery here so their tools land in
    // the subagent's registry before AgentHeadless runs. The discovery
    // method is idempotent and de-dupes in-flight calls, so a key shared
    // with the session set is safe to discover again — it picks up the
    // override spec rather than the session one.
    //
    // 日本語
    // サブエージェント用に組み直す ToolRegistry は skipDiscovery: true で作ります。
    // その後で親のレジストリからツールをコピーして補います。
    // 親はセッション単位の MCP サーバーだけを知っているため、
    // エージェント固有のサーバーや既存サーバーの固有の上書きは
    // ここで明示的に探索する必要があります。
    // AgentHeadless の実行前に、それらのツールをサブエージェントのレジストリに登録します。
    // 探索は冪等で、進行中の呼び出しも重複をまとめます。
    // セッションと同じキーでも安全に再探索でき、
    // セッションの定義よりエージェント固有の定義が優先されます。
    if (hasAgentMcpServers && config.mcpServers) {
      const subagentRegistry = subagentContext.getToolRegistry();
      const serverNames = Object.keys(config.mcpServers);
      // Parallel discovery: one misbehaving server (e.g. a stdio command
      // that hangs at startup) shouldn't serialise behind the others and
      // delay the subagent spawn by the sum of every per-server timeout.
      // Each call still carries the MCP layer's own per-server connect
      // timeout (stdio default 30s, remote default 5s, per-spec override
      // via `discoveryTimeoutMs`); `allSettled` only removes the
      // serialisation between siblings. Rejections are logged-and-dropped
      // so a single bad server doesn't block the others' tools from
      // landing in the subagent's registry.
      //
      // 日本語
      // 探索を並列に行います。標準入出力のコマンドが起動時に止まるなど、
      // 一部のサーバーに問題があっても、ほかの探索と直列に待たないようにします。
      // サーバーごとのタイムアウトの合計分だけサブエージェントの起動が遅れるのを防ぎます。
      // 各呼び出しには、引き続き MCP 層のサーバー別接続タイムアウトが適用されます。
      // 既定は標準入出力で30秒、リモートで5秒です。
      // サーバーごとの discoveryTimeoutMs で上書きできます。allSettled は
      // サーバー同士の待ち順をなくすだけです。拒否はログに記録して除外します。
      // 1台の不調で、ほかのサーバーのツールが
      // サブエージェントのレジストリに登録できなくなるのを防ぎます。
      const results = await Promise.allSettled(
        serverNames.map((name) =>
          subagentRegistry.discoverToolsForServer(name),
        ),
      );
      for (let i = 0; i < results.length; i++) {
        const r = results[i];
        if (r.status === 'rejected') {
          debugLogger.warn(
            `Failed to discover per-agent MCP server "${serverNames[i]}" for subagent "${config.name}": ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`,
          );
        }
      }
      return {
        context: subagentContext,
        cleanup: () => subagentRegistry.stop(),
      };
    }
    // The cleanup slot follows the rebuild, not the MCP branch: a registry
    // this call rebuilt is this call's to stop, whichever condition forced
    // it — its tools are per-subagent instances holding listeners on managers
    // shared with the session, which nothing else releases. Not rebuilt ⇒ no
    // cleanup: `getToolRegistry()` would resolve to the parent's registry, and
    // stopping that would take the session's tools down with this subagent.
    //
    // 日本語
    // 後片付け関数は、MCP の利用ではなくレジストリを組み直したかどうかに応じて設定します。
    // どの条件であっても、この呼び出しで組み直したレジストリはこの呼び出しが停止します。
    // サブエージェント固有のツールが、セッションと共有するマネージャーにリスナーを登録しており、
    // ほかの処理では解除されないためです。
    // 組み直さなければ getToolRegistry() は親のレジストリを返すので、後片付け関数は設定しません。
    // 停止すると、サブエージェントの終了と一緒にセッション全体のツールが使えなくなります。
    return {
      context: subagentContext,
      cleanup: rebuiltToolRegistry
        ? () => subagentContext.getToolRegistry().stop()
        : undefined,
    };
  }

  /**
   * When a subagent's model selector resolves to a concrete model, build a
   * dedicated ContentGenerator and the view the agent runtime should publish
   * via AsyncLocalStorage during the run. Returns `undefined` when no
   * override is needed — including `inherit`, an unset `fast` selector, or
   * any selector that fails to resolve to a configured model.
   *
   * A `reasoningEffort` always needs its own view, even on the parent's model:
   * the tier is written onto the agent's copy of the config, and the session
   * config the agent would otherwise share must never receive it.
   *
   * FileReadCache isolation and tool-registry rebuilding are handled
   * separately in {@link buildSubagentContextOverride} — every subagent
   * (inherit or explicit) gets that, regardless of whether a runtime
   * view is built here.
   *
   * 日本語
   * サブエージェントのモデル指定が具体的なモデルに解決されたとき、専用の ContentGenerator と、実行中に AsyncLocalStorage で公開するビューを作ります。
   * inherit、fast の未設定、構成済みモデルへ解決できない指定など、上書きが不要なときは undefined を返します。
   * reasoningEffort を指定すると、親と同じモデルを使う場合でも専用のビューが必要です。推論強度はエージェントの設定のコピーに書き込み、共有するセッションの設定には反映しません。
   * FileReadCache の分離とツールレジストリの再構築は buildSubagentContextOverride で行います。モデルの指定やランタイムビューの有無にかかわらず、すべてのサブエージェントがその処理を通ります。
   */
  private async buildRuntimeContentGeneratorView(
    config: SubagentConfig,
    base: Config,
    fallbackModelId?: string,
    runtimeAuthOverrides?: AuthOverrides,
    reasoningEffort?: ReasoningEffort,
  ): Promise<RuntimeContentGeneratorView | undefined> {
    const route = this.resolveModelRoute(
      config,
      base,
      runtimeAuthOverrides?.authType,
    );
    const modelId = route?.modelId ?? fallbackModelId;
    if (!modelId && reasoningEffort === undefined) {
      return undefined;
    }
    // An effort-only request would otherwise share the session's generator.
    // Give the agent its own only when the tier can land on the session's
    // model: a tier it cannot take (toggle-only, thinking off) changes nothing,
    // and a generator per dispatch would be pure cost.
    //
    // 日本語
    // 推論強度だけを指定する場合、通常はセッションのジェネレーターを共有します。
    // 専用のジェネレーターを用意するのは、指定した強度をセッションのモデルに適用できる場合だけです。
    // 強度の段階を持たないモデルや、思考が無効な場合は挙動が変わらず、
    // 起動ごとにジェネレーターを作ってもコストが増えるだけです。
    if (
      !modelId &&
      reasoningEffort !== undefined &&
      resolveAgentReasoningTier(
        base,
        base.getContentGeneratorConfig(),
        reasoningEffort,
      ) === undefined
    ) {
      return undefined;
    }

    const authType =
      route?.authType ??
      runtimeAuthOverrides?.authType ??
      base.getContentGeneratorConfig().authType;
    const authOverrides: AuthOverrides = route
      ? { authType: authType as string }
      : {
          ...runtimeAuthOverrides,
          authType: authType as string,
        };

    let view: RuntimeContentGeneratorView;
    try {
      view = await createRuntimeContentGeneratorView(
        base,
        base,
        modelId,
        authOverrides,
        {
          reasoningEffort,
          // A tier alone is no reason to log in: a headless dispatch must
          // never open an interactive device flow for it.
          //
          // 日本語
          // 推論強度の指定だけではログインを求めません。
          // ヘッドレスのディスパッチで、そのために対話式のデバイス認証を開始しないようにします。
          ...(modelId ? {} : { requireCachedCredentials: true }),
        },
      );
    } catch (error) {
      if (modelId) throw error;
      // Effort-only: the agent still runs, on the session's generator and
      // effort, rather than failing the dispatch over a cosmetic option.
      //
      // 日本語
      // 推論強度だけの設定で専用の構築に失敗しても、エージェントはセッションの
      // ジェネレーターと推論強度を使って実行し、補助的な設定のためにディスパッチを失敗させません。
      debugLogger.warn(
        `Subagent "${config.name}" could not get its own ContentGenerator for reasoningEffort=${reasoningEffort} (${error instanceof Error ? error.message : String(error)}); it runs on the session's generator and effort.`,
      );
      return undefined;
    }

    const landed = view.contentGeneratorConfig.reasoning;
    debugLogger.info(
      `Created per-agent ContentGenerator for subagent "${config.name}": authType=${authType}, model=${view.contentGeneratorConfig.model}` +
        (reasoningEffort !== undefined
          ? `, reasoningEffort=${landed ? (landed.effort ?? 'none') : 'none'} (requested ${reasoningEffort})`
          : ''),
    );

    return view;
  }

  private resolveModelOverride(
    model: string | undefined,
    runtimeContext?: Config,
  ): ResolvedModelId | undefined {
    // Omit currentModel so `inherit` resolves to undefined; subagents treat
    // "inherit / no override" as a signal to skip building a dedicated
    // ContentGenerator entirely.
    //
    // 日本語
    // currentModel を省くと inherit が undefined に解決されます。
    // サブエージェントは「継承または上書きなし」の場合に、
    // 専用の ContentGenerator の構築を省きます。
    const context = runtimeContext ? buildModelIdContext(runtimeContext) : {};
    return resolveModelId(model, { ...context, currentModel: undefined });
  }

  /**
   * Shared route-resolution core for a subagent definition's `model:`
   * selector: resolve it against `runtimeContext` (with `currentModel`
   * stripped, so `inherit` yields nothing) and return the concrete model
   * ID plus the auth type a dedicated ContentGenerator must be created
   * with. Returns `undefined` when the selector does not resolve to a
   * concrete model — `inherit`, an unset `fast` selector, or no selector.
   *
   * Every spawn path must resolve routes through this single helper so the
   * same `.qwen/agents/<name>.md` definition always maps to the same
   * provider route, whether it runs as an ordinary subagent
   * ({@link buildRuntimeContentGeneratorView}) or as a named teammate
   * ({@link resolveSubagentModelRoute}).
   *
   *
   * 日本語
   * サブエージェント定義の model: を解決する共通処理です。runtimeContext を基準とし、inherit が未指定になるよう currentModel は取り除きます。具体的なモデル ID と、専用の ContentGenerator を作るのに使う認証種別を返します。inherit、未設定の fast、モデル指定がない場合などは、具体的なモデルがないので undefined を返します。
   * すべての起動経路がこのヘルパーを通り、同じ .qwen/agents/<name>.md が常に同じプロバイダーに対応するようにします。通常のサブエージェントは buildRuntimeContentGeneratorView を、名前付きのチームメイトは resolveSubagentModelRoute を使います。
   * @param fallbackAuthType - Middle step of the ordinary-spawn auth
   * fallback chain: runtime auth overrides carried by the caller. Spawn
   * paths without such overrides (teammates) pass nothing.
   *
   * 通常起動の認証フォールバックで中間に使う、呼び出し側からの実行時の認証上書きです。チームメイトなど、この上書きを持たない経路では指定しません。
   */
  private resolveModelRoute(
    config: SubagentConfig,
    runtimeContext: Config,
    fallbackAuthType?: string,
  ): SubagentModelRoute | undefined {
    const resolvedModel = this.resolveModelOverride(
      config.model,
      runtimeContext,
    );
    if (!resolvedModel?.modelId) {
      return undefined;
    }
    const authType =
      resolvedModel.authType ??
      fallbackAuthType ??
      runtimeContext.getContentGeneratorConfig().authType;
    return {
      modelId: resolvedModel.modelId,
      authType: authType as string,
    };
  }

  /**
   * Resolve a subagent definition's model selector the way the ordinary
   * subagent spawn path does ({@link buildRuntimeContentGeneratorView}),
   * returning the concrete model ID plus the auth type a dedicated
   * ContentGenerator must be created with. Returns `undefined` when the
   * selector does not resolve to a concrete model — `inherit`, an unset
   * `fast` selector, or no selector — in which case the caller should
   * inherit the parent's ContentGenerator unchanged.
   *
   * Used by spawn paths outside `createAgentHeadless` that still need the
   * definition's provider route — the Agent Team teammate path (#10071)
   * passes it as `inProcess.authOverrides` so InProcessBackend builds the
   * same per-agent ContentGenerator an ordinary subagent would get.
   *
   * 日本語
   * 通常のサブエージェント起動と同じ方法で、エージェント定義のモデル指定を解決します。buildRuntimeContentGeneratorView を参照してください。専用の ContentGenerator を構築するときに使う、具体的なモデル ID と認証種別を返します。inherit、未設定の fast、指定なしでは、モデルを解決できないため undefined を返します。その場合、呼び出し側は親の ContentGenerator をそのまま継承します。
   * createAgentHeadless の外で、定義からプロバイダーを選ぶ必要がある起動経路で使います。Agent Team のチームメイトの経路（#10071）では、inProcess.authOverrides で結果を渡し、InProcessBackend が通常のサブエージェントと同じ専用の ContentGenerator を作ります。
   */
  resolveSubagentModelRoute(
    config: SubagentConfig,
  ): SubagentModelRoute | undefined {
    return this.resolveModelRoute(config, this.config);
  }

  /**
   * Converts a file-based SubagentConfig to runtime configuration
   * compatible with AgentHeadless.create().
   *
   *
   * 日本語
   * ファイルから読み込んだ SubagentConfig を、AgentHeadless.create() が受け取るランタイム設定に変換します。
   * @param config - File-based subagent configuration
   *
   * ファイルから読み込んだサブエージェント設定です。
   * @returns Runtime configuration for AgentHeadless
   *
   * AgentHeadless 向けのランタイム設定です。
   */
  async convertToRuntimeConfig(
    config: SubagentConfig,
    runtimeContext?: Config,
  ): Promise<SubagentRuntimeConfig> {
    const context = runtimeContext ?? this.config;
    if (
      resolveAgentExecutionBackend(context, config) === 'container' &&
      !context.getExecutionEnvironment?.()
    ) {
      throw new SubagentError(
        `Subagent "${config.name}" requires a container execution environment and cannot be converted to a local agent.`,
        SubagentErrorCode.INVALID_CONFIG,
        config.name,
      );
    }
    if (config.executor !== undefined) {
      throw new SubagentError(
        `Subagent "${config.name}" declares an external executor and cannot be converted to an in-process agent.`,
        SubagentErrorCode.INVALID_CONFIG,
        config.name,
      );
    }
    const promptConfig: PromptConfig = {
      systemPrompt: config.systemPrompt,
    };

    const resolvedModel = this.resolveModelOverride(
      config.model,
      runtimeContext,
    );
    const modelConfig: ModelConfig = {
      ...(resolvedModel ? { model: resolvedModel.modelId } : {}),
    };

    const runConfig: RunConfig = {
      ...config.runConfig,
      // Top-level CC-style `maxTurns` wins over legacy nested
      // `runConfig.max_turns`. Both are kept for backward compatibility, but
      // when both are set, the top-level field is the authoritative source.
      //
      // 日本語
      // Claude Code 形式の最上位の maxTurns は、従来の入れ子の
      // runConfig.max_turns より優先します。後方互換のため両方を保持しますが、
      // 両方が設定されていれば最上位の値を採用します。
      ...(config.maxTurns !== undefined ? { max_turns: config.maxTurns } : {}),
    };

    let toolConfig: ToolConfig | undefined;
    if (
      (config.tools && config.tools.length > 0) ||
      (config.disallowedTools && config.disallowedTools.length > 0)
    ) {
      // Unresolved names (e.g. `WebSearch` while the opt-in web_search tool
      // is unregistered) stay in the list as dead, restrictive entries: an
      // explicit allow-list must never be widened on resolution failure, so
      // an agent whose every tool is unavailable runs tool-less (fail
      // closed) rather than inheriting shell/write it was not configured
      // for. Deliberate: this supersedes the earlier compatibility fallback
      // for converted Claude agents.
      //
      // An *empty* allow-list is a different case: `tools: []` is the
      // documented "inherit everything" marker for definition files
      // (validation.ts warns exactly that), but `[]` is truthy, so testing
      // only for presence turned a deny-only shape (`tools: []` plus
      // `disallowedTools`) into a zero-tool agent once AgentCore started
      // reading an explicit empty list as deny-all. Require a non-empty list
      // so `tools: []` keeps falling through to the wildcard.
      //
      // 日本語
      // 解決できない名前は、何にも対応しない制限付きの項目として残します。
      // たとえば任意機能の web_search が登録されていないときの WebSearch です。
      // 明示的な許可リストは、名前の解決に失敗しても拡大しません。
      // すべてのツールが利用できなければ、エージェントはツールなしで動きます。
      // 設定に含まれないシェルや書き込みは付与しません。
      // これは変換済みの Claude エージェントに対する従来の
      // 互換性フォールバックを置き換える仕様です。
      //
      // 空の許可リストは別の扱いです。定義ファイルで tools: [] は
      // 仕様上「すべて継承」を表します。
      // validation.ts もその旨を警告します。[] は真と評価されるため、
      // 値があるかだけを検査すると、tools: [] と disallowedTools で
      // 拒否項目だけを指定したエージェントがツールなしになりました。
      // AgentCore が空の指定を「すべて拒否」と読むためです。
      // 空でない一覧だけを明示指定として扱うことで、tools: [] は引き続きワイルドカードにフォールバックします。
      const toolNames = config.tools?.length
        ? await this.resolveToolNames(config.tools)
        : ['*'];
      toolConfig = {
        tools: toolNames,
        ...(config.disallowedTools && config.disallowedTools.length > 0
          ? {
              disallowedTools: await this.resolveToolNames(
                config.disallowedTools,
              ),
            }
          : {}),
      };
    }

    return {
      promptConfig,
      modelConfig,
      runConfig,
      toolConfig,
    };
  }

  /**
   * The entries of a tool list that name no tool: not a built-in tool by tool
   * name, display name or legacy alias (registered in this session or not),
   * and not the name or display name of any registered tool. A deny that
   * matches nothing silently leaves the agent the tool the caller meant to take
   * away, and an allow that matches nothing silently takes away a tool the
   * caller meant to keep, so callers refuse these instead of forwarding them.
   *
   * `mcp__` entries are exempt by default: a deny list holds MCP patterns,
   * which match by pattern at run time. An allow list holds exact names, so its
   * caller passes `checkMcpNames` to look those up like any other name.
   *
   * 日本語
   * ツールリストのうち、どのツールも指していない項目を返します。登録の有無を問わず、組み込みツールの正式名、表示名、従来の別名のいずれでもなく、登録済みツールの正式名や表示名でもない項目です。
   * 一致しない拒否指定では取り除くはずのツールが残り、一致しない許可指定では残すはずのツールが外れます。どちらも通知なしに起こるため、呼び出し側はこのような指定を先に拒否します。
   * mcp__ の項目は既定で検査の対象外です。拒否リストには実行時に照合する MCP のパターンを含められます。許可リストには正式名を記載するため、呼び出し側は checkMcpNames を指定し、ほかの名前と同じように解決します。
   */
  async findUnmatchedToolNames(
    tools: string[],
    options: { checkMcpNames?: boolean } = {},
  ): Promise<string[]> {
    const candidates = tools.filter(
      (name) =>
        (options.checkMcpNames === true || !name.startsWith('mcp__')) &&
        resolveBuiltinToolName(name) === undefined,
    );
    if (candidates.length === 0) return [];
    const toolRegistry = this.config.getToolRegistry();
    if (!toolRegistry) return candidates;
    await toolRegistry.warmAll();
    const registered = new Set<string>();
    for (const tool of toolRegistry.getAllTools()) {
      registered.add(tool.name);
      if (tool.displayName) registered.add(tool.displayName);
    }
    return candidates.filter((name) => !registered.has(name));
  }

  /**
   * Maps a tool list that may contain tool names or display names to tool
   * names, by the session's registry: an exact tool name first, then a display
   * name (including a legacy display name). An entry that matches neither — an
   * MCP pattern, or a tool not registered in this session — comes back as
   * given. Callers that narrow a tool pool resolve their lists through this so
   * they compare names exactly the way the subagent's own config does.
   *
   *
   * 日本語
   * 正式名や表示名を含むツールリストを、セッションのレジストリに従って正式名に変換します。最初に正式名の完全一致、次に従来の表示名を含む表示名の一致を探します。
   * どちらにも一致しない MCP のパターンや、このセッションで未登録のツールなどは指定どおりに返します。ツール候補を絞り込む呼び出し側もこの処理を通し、サブエージェントの設定と同じ基準で名前を比較します。
   * @param tools - Array of tool names or display names
   *
   * ツールの正式名または表示名の配列です。
   * @returns Array of tool names
   *
   * ツール名の配列です。
   */
  async resolveToolNames(tools: string[]): Promise<string[]> {
    const toolRegistry = this.config.getToolRegistry();
    if (!toolRegistry) {
      return tools;
    }

    await toolRegistry.warmAll();
    const allTools = toolRegistry.getAllTools();

    const result: string[] = [];
    for (const toolIdentifier of tools) {
      // First, try to find an exact match by tool name (highest priority)
      //
      // 日本語
      // まず正式なツール名が完全に一致するものを探します。この一致を最優先します。
      const exactNameMatch = allTools.find(
        (tool) => tool.name === toolIdentifier,
      );
      if (exactNameMatch) {
        result.push(exactNameMatch.name);
        continue;
      }

      // If no exact name match, try to find by display name
      //
      // 日本語
      // 正式名に一致するものがなければ、表示名で探します。
      const displayNameMatch = allTools.find(
        (tool) =>
          tool.displayName === toolIdentifier ||
          tool.displayName ===
            (ToolDisplayNamesMigration[
              toolIdentifier as keyof typeof ToolDisplayNamesMigration
            ] as string | undefined),
      );
      if (displayNameMatch) {
        result.push(displayNameMatch.name);
        continue;
      }

      // If no match found, preserve the original identifier as-is
      // This allows for tools that might not be registered yet or custom tools
      //
      // 日本語
      // 一致するものがなければ、元の識別子をそのまま残します。
      // まだ登録されていないツールや、独自のツールを扱えるようにするためです。
      result.push(toolIdentifier);
      debugLogger.warn(
        `Tool "${toolIdentifier}" not found in tool registry, preserving as-is`,
      );
    }

    return result;
  }

  /**
   * Merges partial configurations with defaults, useful for updating
   * existing configurations.
   *
   *
   * 日本語
   * 設定の一部を既定値と統合します。既存の設定の更新に使えます。
   * @param base - Base configuration
   *
   * 基になる設定です。
   * @param updates - Partial updates to apply
   *
   * 適用する変更部分です。
   * @returns New configuration with updates applied
   *
   * 変更を適用した新しい設定です。
   */
  mergeConfigurations(
    base: SubagentConfig,
    updates: Partial<SubagentConfig>,
  ): SubagentConfig {
    return {
      ...base,
      ...updates,
      runConfig: updates.runConfig
        ? { ...base.runConfig, ...updates.runConfig }
        : base.runConfig,
    };
  }

  /**
   * Gets the file path for a subagent at a specific level.
   *
   *
   * 日本語
   * 指定した階層のサブエージェントのファイルパスを取得します。
   * @param name - Subagent name
   *
   * サブエージェント名です。
   * @param level - Storage level
   *
   * 保存先の階層です。
   * @returns Absolute file path
   *
   * ファイルの絶対パスです。
   */
  getSubagentPath(name: string, level: SubagentLevel): string {
    if (level === 'builtin') {
      return `<builtin:${name}>`;
    }

    if (level === 'session') {
      return `<session:${name}>`;
    }

    const baseDir =
      level === 'project'
        ? path.join(this.config.getProjectRoot(), QWEN_DIR, AGENT_CONFIG_DIR)
        : path.join(Storage.getGlobalQwenDir(), AGENT_CONFIG_DIR);

    return path.join(baseDir, `${name}.md`);
  }

  /**
   * Lists subagent files at a specific level.
   * Handles both builtin agents and file-based agents.
   *
   *
   * 日本語
   * 指定した階層のサブエージェントファイルを一覧にします。
   * 組み込みとファイル定義の両方に対応します。
   * @param level - Storage level to scan
   *
   * 走査する保存先の階層です。
   * @returns Array of subagent configurations
   *
   * サブエージェント設定の配列です。
   */
  private async listSubagentsAtLevel(
    level: SubagentLevel,
  ): Promise<SubagentConfig[]> {
    // Handle built-in agents
    //
    // 日本語
    // 組み込みエージェントを処理します。
    if (level === 'builtin') {
      return this.getBuiltinAgents();
    }

    if (level === 'extension') {
      const extensions = this.config.getActiveExtensions();
      // R10-2: extension agents load via loadSubagentFromDir, which skips and
      // warns on a refusal — so the directory-scan branch below never runs for
      // them and nothing would be recorded. Merge each active extension's
      // recorded execution refusals so the by-name fall-through refuses
      // them too instead of resolving a builtin of the same name.
      //
      // 日本語
      // R10-2。拡張のエージェントは loadSubagentFromDir で読み込み、拒否時は警告を出して読み飛ばします。
      // 以下のディレクトリ走査の経路は通らず、
      // そのままでは何も記録されません。有効な拡張ごとに実行宣言の拒否の記録を統合します。
      // これにより名前検索でも拒否され、
      // 同名の組み込みエージェントに誤って切り替わりません。
      const merged = new Map<string, SubagentError>();
      for (const extension of extensions) {
        for (const [name, error] of extension.agentExecutorRefusals ?? []) {
          merged.set(name, error);
        }
      }
      this.executorRefusals.set('extension', merged);
      return extensions.flatMap((extension) => extension.agents || []);
    }

    const projectRoot = this.config.getProjectRoot();
    const homeDir = os.homedir();
    const isHomeDirectory = path.resolve(projectRoot) === path.resolve(homeDir);

    // If project level is requested but project root is same as home directory,
    // return empty array to avoid conflicts between project and global agents
    //
    // 日本語
    // プロジェクト階層の指定で、プロジェクトルートとホームディレクトリが同じなら、
    // プロジェクトとグローバルのエージェントが競合しないよう空の配列を返します。
    if (level === 'project' && isHomeDirectory) {
      // No fresh scan happens on this path, so clear any refusal a prior scan
      // recorded for the level — otherwise loadSubagent keeps throwing a stale
      // refusal for a file this path no longer reads. (R12-4)
      //
      // 日本語
      // この経路では新規に走査しないため、以前の走査で記録したこの階層の拒否を消します。
      // 消さなければ、loadSubagent は現在の経路で読まないファイルについて、
      // 古い拒否を投げ続けます（R12-4）。
      this.executorRefusals.set(level, new Map());
      return [];
    }

    const baseDir =
      level === 'project'
        ? path.join(projectRoot, QWEN_DIR, AGENT_CONFIG_DIR)
        : path.join(Storage.getGlobalQwenDir(), AGENT_CONFIG_DIR);

    try {
      const files = await fs.readdir(baseDir);
      const subagents: SubagentConfig[] = [];

      const refusals = new Map<string, SubagentError>();
      for (const file of files) {
        if (!file.endsWith('.md')) continue;

        const filePath = path.join(baseDir, file);

        try {
          const config = await this.parseSubagentFile(filePath, level);
          subagents.push(config);
        } catch (error) {
          // Skip invalid files but surface the reason. Before this warning
          // was added, invalid subagent files failed silently — a user who
          // mistyped frontmatter or used a reserved name had no way to see
          // why their agent wasn't loading.
          //
          // 日本語
          // 不正なファイルを読み飛ばし、理由を表示します。
          // この警告を追加する前は、不正なサブエージェントファイルが通知なしに除外されていました。
          // フロントマターを誤記したり予約名を使ったりしたユーザーには、
          // エージェントを読み込めない理由が分かりませんでした。
          warnInvalidSubagentFile(filePath, error);
          // R10-2: record an execution refusal by declared name so a
          // by-name dispatch can REFUSE instead of falling through to a
          // lower-precedence in-process definition of the same name. Scoped to
          // execution declarations (not parse failures generally) so an arbitrary
          // malformed repo file cannot disable an unrelated builtin at dispatch.
          //
          // 日本語
          // R10-2。実行宣言の拒否を、宣言された名前ごとに記録します。
          // 名前でのディスパッチは、優先度の低い同名の
          // プロセス内定義に切り替わらず、拒否できます。
          // この処理は実行宣言に限定し、一般的な解析失敗には適用しません。
          // 無関係な不正ファイルで組み込みエージェントが使えなくなるのを防ぎます。
          recordExecutionRefusal(refusals, error);
          continue;
        }
      }

      this.executorRefusals.set(level, refusals);
      return subagents;
    } catch (_error) {
      // Directory doesn't exist or can't be read. Clear any refusal a prior
      // scan recorded for this level so a stale entry cannot keep refusing a
      // by-name dispatch for a file that no longer exists or is unreadable. (R12-4)
      //
      // 日本語
      // ディレクトリが存在しないか、読み取れない場合です。
      // 過去の走査で記録したこの階層の拒否を消します。
      // 消去することで、消失したか読み取れなくなったファイルの古い記録が、名前検索を拒否し続けるのを防ぎます（R12-4）。
      this.executorRefusals.set(level, new Map());
      return [];
    }
  }

  /**
   * Finds a subagent by name at a specific level by scanning all files.
   * This method ensures we find subagents even if the filename doesn't match the name.
   *
   *
   * 日本語
   * 指定した階層の全ファイルを走査し、名前でサブエージェントを探します。
   * ファイル名がエージェント名と一致しなくても見つけられます。
   * @param name - Name of the subagent to find
   *
   * 探すサブエージェントの名前です。
   * @param level - Storage level to search
   *
   * 探索する保存先の階層です。
   * @returns SubagentConfig or null if not found
   *
   * SubagentConfig を返します。見つからない場合は null です。
   */
  private async findSubagentByNameAtLevel(
    name: string,
    level: SubagentLevel,
  ): Promise<SubagentConfig | null> {
    const allSubagents = await this.listSubagentsAtLevel(level);

    const lowerName = name.toLowerCase();
    for (const subagent of allSubagents) {
      if (subagent.name.toLowerCase() === lowerName) {
        return subagent;
      }
    }

    return null;
  }

  /**
   * Validates that a subagent name is available (not already in use).
   *
   *
   * 日本語
   * サブエージェントの名前が未使用かどうかを確認します。
   * @param name - Name to check
   *
   * 確認する名前です。
   * @param level - Level to check, or undefined to check both
   *
   * 確認する階層です。undefined なら両方の階層を調べます。
   * @returns True if name is available
   *
   * 名前が利用可能なら true です。
   */
  async isNameAvailable(name: string, level?: SubagentLevel): Promise<boolean> {
    let existing: SubagentConfig | null;
    try {
      existing = await this.loadSubagent(name, level);
    } catch (error) {
      // R10-2: loadSubagent now refuses a name with an invalid execution declaration.
      // For availability that name IS taken (the file exists), so report
      // it unavailable rather than propagating the dispatch-time refusal.
      //
      // 日本語
      // R10-2。loadSubagent は不正な実行宣言がある名前を拒否します。
      // 名前の利用可否を確認する場合、ファイルは存在するので名前は使用済みです。
      // ディスパッチ時の拒否をそのまま伝えず、名前を利用できないことを返します。
      if (isNamedExecutionRefusal(error)) {
        return false;
      }
      throw error;
    }

    if (!existing) {
      return true; // Name is available（名前は利用できます。）
    }

    if (level && existing.level !== level) {
      return true; // Name is available at the specified level（指定した階層で名前を利用できます。）
    }

    return false; // Name is already in use（名前は使用済みです。）
  }
}

export async function loadSubagentFromDir(
  baseDir: string,
  // R10-2: when provided, execution refusals (an agent file that declares
  // an executor/backend but failed to load) are recorded keyed by lowercased declared
  // name, so a by-name dispatch can refuse instead of falling through to a
  // builtin of the same name.
  //
  // 日本語
  // R10-2。記録先を指定したとき、executor またはバックエンドを宣言しながら
  // 読み込みに失敗したファイルの拒否を、小文字にした宣言名で記録します。
  // 名前でのディスパッチ時に拒否でき、
  // 同名の組み込みエージェントへ切り替わりません。
  refusals?: Map<string, SubagentError>,
): Promise<SubagentConfig[]> {
  try {
    const files = await fs.readdir(baseDir);
    const subagents: SubagentConfig[] = [];

    for (const file of files) {
      if (!file.endsWith('.md')) continue;

      const filePath = path.join(baseDir, file);

      try {
        const content = await fs.readFile(filePath, 'utf8');
        const config = parseSubagentContent(
          content,
          filePath,
          'extension',
          new SubagentValidator(),
        );
        subagents.push(config);
      } catch (error) {
        warnInvalidSubagentFile(filePath, error);
        if (refusals) recordExecutionRefusal(refusals, error);
        continue;
      }
    }

    return subagents;
  } catch (_error) {
    // Directory doesn't exist or can't be read
    //
    // 日本語
    // ディレクトリが存在しないか、読み取れません。
    return [];
  }
}

function parseSubagentContent(
  content: string,
  filePath: string,
  level: SubagentLevel,
  validator: SubagentValidator,
): SubagentConfig {
  // R11-1/R11-4: the executor claim and the trusted declared name are computed
  // at FUNCTION scope so the catch can convert ANY load failure of an
  // executor-claiming file into a named executor refusal (recorded by
  // listSubagentsAtLevel, refused by loadSubagent's fall-through) — otherwise a
  // file that fails an EARLIER validation (missing description, bad approvalMode)
  // is skipped with nothing recorded, and a by-name dispatch silently falls
  // through to a lower-precedence in-process definition or the builtin. The name
  // prefers the real AST (parseDocument strips quotes) — the lenient parser
  // strips only double quotes, so a single-quoted
  // `name: 'Explore'` would otherwise be keyed "'explore'" and miss the
  // 'explore' dispatch lookup.
  //
  // 日本語
  // R11-1 および R11-4。executor の宣言有無と、信頼できる宣言名は
  // 関数全体から参照できる場所で求めます。
  // executor を持つファイルで読み込みに失敗した場合、
  // catch が名前付きの拒否に変換し、listSubagentsAtLevel に記録し、loadSubagent に伝えます。
  // これにより、不正な外部定義が別の実行方式の定義や組み込みへ暗黙に切り替わるのを防ぎます。
  // 名前は parseDocument が扱う実際の AST を優先します。
  // 寛容なパーサーでは引用符付きの名前を同じように正規化できず、
  // ディスパッチ時の名前検索と一致しない場合があります。
  let claimsExecutor = false;
  let executionBackend: 'container' | undefined;
  let declaredName: string | undefined;
  const declaredNames: string[] = [];
  try {
    const normalizedContent = normalizeContent(content);

    // Split frontmatter and content
    //
    // 日本語
    // フロントマターと本文を分けます。
    const frontmatterRegex = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;
    const match = normalizedContent.match(frontmatterRegex);

    if (!match) {
      throw new Error('Invalid format: missing YAML frontmatter');
    }

    const [, frontmatterYaml, systemPrompt] = match;

    // Parse YAML frontmatter
    //
    // 日本語
    // YAML フロントマターを解析します。
    const frontmatter = parseYaml(frontmatterYaml) as Record<string, unknown>;

    // Real-AST executor claim + trusted declared name, computed BEFORE any
    // validation can throw so the catch can route an executor-claiming file's
    // failure to a named refusal. The executor block below reuses `document`,
    // `hasExecutor` and `executorClaimMatch`.
    //
    // 日本語
    // 実際の AST による executor の宣言判定と、信頼できる宣言名は、
    // 検証が例外を投げる前に求めます。
    // 失敗した場合に catch で名前付きの拒否に変換するためです。
    // 以下の executor の処理は document、hasExecutor、executorClaimMatch を再利用します。
    const document = parseDocument(frontmatterYaml);
    const hasExecutor = document.has('executor');
    const executorClaimMatch = /^[ \t]*["']?executor["']?[ \t]*:/m.exec(
      frontmatterYaml,
    );
    // R12-5: a probe match lying inside a block scalar is prose (a
    // `description: |`/`>` documenting the executor syntax), not a claim —
    // exclude it so the refusal guards below do not fire on an in-process
    // definition that only mentions `executor:` in prose. A genuine top-level
    // (even TAB-misindented) executor key is not inside a block scalar, so it
    // stays a claim and the R10-1/R9-2 refusals still hold.
    //
    // 日本語
    // R12-5。ブロックスカラー内で見つかった記述は宣言ではなく説明文です。
    // description: | や > で executor の構文を説明する場合が当てはまります。
    // そのような記述を除外し、説明文で executor: に触れただけの
    // プロセス内定義が拒否されないようにします。
    // トップレベルの本物の executor キーは、ブロックスカラー内の説明とは区別します。
    // 宣言として扱い、R10-1 および R9-2 の拒否判定を引き続き適用します。
    const probeIsClaim =
      executorClaimMatch !== null &&
      !probeMatchInsideBlockScalar(document, executorClaimMatch.index);
    claimsExecutor = hasExecutor || probeIsClaim;
    if (isMap(document.contents)) {
      for (const { key, value } of document.contents.items) {
        if (!isScalar(key) || key.value !== 'name') continue;
        try {
          // Resolve each name alone: an invalid sibling must not hide it.
          //
          // 日本語
          // 名前はそれぞれ個別に解決し、同じ階層の不正な要素で失われないようにします。
          const nodeName = isNode(value)
            ? sanitizeValue(value.toJS(document))
            : value;
          if (nodeName != null && String(nodeName) !== '') {
            declaredNames.push(String(nodeName));
          }
        } catch {
          // An unresolved alias cannot hide the remaining declared names.
          //
          // 日本語
          // 解決できないエイリアスがあっても、残りの宣言名は認識します。
        }
      }
    }
    declaredName = declaredNames[0];
    if (declaredName === undefined) {
      const lenientName = frontmatter['name'];
      if (lenientName != null && lenientName !== '') {
        try {
          // Match the accepted name conversion, including sanitized sequences.
          //
          // 日本語
          // 整形処理を含め、受け付ける名前の変換規則に合わせます。
          const normalizedName = String(lenientName);
          if (normalizedName !== '') declaredName = normalizedName;
        } catch {
          // An unconvertible name cannot identify a lower-priority definition.
          //
          // 日本語
          // 変換できない名前で、優先度の低い定義を特定することはできません。
        }
      }
    }
    executionBackend = parseAgentExecutionBackend(frontmatterYaml, document);

    // Extract required fields and convert to strings
    //
    // 日本語
    // 必須フィールドを取り出して文字列に変換します。
    const nameRaw = frontmatter['name'];
    const descriptionRaw = frontmatter['description'];

    if (nameRaw == null || nameRaw === '') {
      throw new Error('Missing "name" in frontmatter');
    }

    if (descriptionRaw == null || descriptionRaw === '') {
      throw new Error('Missing "description" in frontmatter');
    }

    // Convert to strings (handles numbers, booleans, etc.)
    //
    // 日本語
    // 数値や真偽値などを文字列に変換します。
    const name = String(nameRaw);
    const description = String(descriptionRaw);

    // Extract optional fields
    //
    // 日本語
    // 任意のフィールドを取り出します。
    const toolsRaw = frontmatter['tools'];
    const tools: string[] | undefined = Array.isArray(toolsRaw)
      ? toolsRaw.filter((item): item is string => typeof item === 'string')
      : typeof toolsRaw === 'string'
        ? toolsRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
    const disallowedToolsRaw = frontmatter['disallowedTools'];
    const disallowedTools: string[] | undefined = Array.isArray(
      disallowedToolsRaw,
    )
      ? disallowedToolsRaw.filter(
          (item): item is string => typeof item === 'string',
        )
      : typeof disallowedToolsRaw === 'string'
        ? disallowedToolsRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
    const modelRaw = frontmatter['model'];
    const legacyModelConfig = frontmatter['modelConfig'] as
      | Record<string, unknown>
      | undefined;
    const runConfig = frontmatter['runConfig'] as
      | Record<string, unknown>
      | undefined;
    const colorRaw = frontmatter['color'];
    // CC silently drops colors outside the allowlist (_Y). Preserve the
    // legacy qwen `auto` sentinel for backward compat with existing files.
    //
    // 日本語
    // Claude Code は許可リストの _Y にない色を通知せずに除外します。
    // 既存の qwen ファイルとの互換性のため、従来の特別値 auto は残します。
    const color =
      typeof colorRaw === 'string' && (isColor(colorRaw) || colorRaw === 'auto')
        ? colorRaw
        : undefined;
    if (
      colorRaw !== undefined &&
      color === undefined &&
      typeof colorRaw === 'string'
    ) {
      debugLogger.warn(
        `Agent file ${filePath} has invalid color '${colorRaw}'. Valid options: ${COLOR_VALUES.join(', ')}, auto. Dropping field.`,
      );
    }
    const approvalModeRaw = frontmatter['approvalMode'];
    if (
      approvalModeRaw !== undefined &&
      approvalModeRaw !== null &&
      typeof approvalModeRaw !== 'string'
    ) {
      throw new Error(
        `Invalid "approvalMode" value: expected a string, got ${typeof approvalModeRaw}. Valid values: ${subagentApprovalModesLabel()}`,
      );
    }
    const approvalMode =
      typeof approvalModeRaw === 'string' && approvalModeRaw !== ''
        ? approvalModeRaw
        : undefined;
    if (approvalMode !== undefined && !isSubagentApprovalMode(approvalMode)) {
      throw new Error(
        `Invalid "approvalMode" value "${approvalMode}". Valid values: ${subagentApprovalModesLabel()}`,
      );
    }
    const model =
      modelRaw != null && modelRaw !== ''
        ? String(modelRaw)
        : typeof legacyModelConfig?.['model'] === 'string'
          ? legacyModelConfig['model']
          : undefined;

    const backgroundRaw = frontmatter['background'];
    if (
      backgroundRaw !== undefined &&
      backgroundRaw !== 'true' &&
      backgroundRaw !== 'false' &&
      backgroundRaw !== true &&
      backgroundRaw !== false
    ) {
      debugLogger.warn(
        `Agent file ${filePath} has invalid background value '${backgroundRaw}'. Must be 'true', 'false', or omitted.`,
      );
    }
    const background =
      backgroundRaw === 'true' || backgroundRaw === true
        ? true
        : backgroundRaw === 'false' || backgroundRaw === false
          ? false
          : undefined;

    // --- CC 2.1.168 declarative-agent fields (DL7-parity lenient parse) ---
    //
    // 日本語
    // Claude Code 2.1.168 の宣言型エージェント用フィールドを、DL7 と同様に寛容に解析するテストです。

    // permissionMode: CC enum carried verbatim. Bridges to approvalMode only
    // when approvalMode is unset.
    //
    // 日本語
    // permissionMode は Claude Code の列挙値をそのまま保持します。
    // approvalMode が未設定の場合だけ、その値に変換します。
    const permissionModeRaw = frontmatter['permissionMode'];
    const permissionMode = isPermissionMode(permissionModeRaw)
      ? permissionModeRaw
      : undefined;
    if (
      permissionModeRaw !== undefined &&
      permissionModeRaw !== null &&
      permissionMode === undefined
    ) {
      debugLogger.warn(
        `Agent file ${filePath} has invalid permissionMode '${permissionModeRaw}'. Dropping field.`,
      );
    }
    const bridgedApprovalMode =
      approvalMode === undefined && permissionMode !== undefined
        ? claudePermissionModeToApprovalMode(permissionMode)
        : undefined;
    const effectiveApprovalMode = approvalMode ?? bridgedApprovalMode;

    // maxTurns: positive integer (or numeric string).
    //
    // 日本語
    // maxTurns は正の整数、または正の整数を表す文字列です。
    const maxTurns = parseMaxTurns(frontmatter['maxTurns']);
    if (frontmatter['maxTurns'] !== undefined && maxTurns === undefined) {
      debugLogger.warn(
        `Agent file ${filePath} has invalid maxTurns '${frontmatter['maxTurns']}'. Dropping field.`,
      );
    }

    // mcpServers: record-of-records shape (CC `gS8` shallow validation).
    // Strict per-spec union is deferred to the runtime MCP loader.
    //
    // 日本語
    // mcpServers はレコードを値に持つレコードです。Claude Code の gS8 と同じ外側の構造を検証します。
    // 仕様ごとの厳密な型判定は実行時の MCP ローダーに任せます。
    const mcpServersRaw = frontmatter['mcpServers'];
    const mcpServers = parseAgentMcpServers(mcpServersRaw);
    if (mcpServersRaw !== undefined && mcpServers === undefined) {
      debugLogger.warn(
        `Agent file ${filePath} has invalid mcpServers (expected an object of server-name → spec). Dropping field.`,
      );
    }

    // hooks: record-of-arrays shape (CC `TKO` shallow validation).
    // Strict per-matcher union is deferred to the runtime hook subsystem.
    //
    // 日本語
    // hooks は配列を値に持つレコードです。Claude Code の TKO と同じ外側の構造を検証します。
    // マッチャーごとの厳密な型判定は実行時のフック機構に任せます。
    const hooksRaw = frontmatter['hooks'];
    const hooks = parseAgentHooks(hooksRaw);
    if (hooksRaw !== undefined && hooks === undefined) {
      debugLogger.warn(
        `Agent file ${filePath} has invalid hooks (expected an object of HookEventName → matcher array). Dropping field.`,
      );
    }

    // executor: qwen-code extension (not part of the mirrored CC schema).
    // Strictly validated because it names an external process to run; see
    // `parseAgentExecutor`. Availability of the named command is NOT checked
    // here — that is the injected executor's job at spawn time.
    //
    // A malformed block is a hard error, NOT a lenient drop. Dropping it would
    // leave `config.executor` undefined, so the definition would run
    // in-process: the task completes under Qwen's model, billed to the Qwen
    // provider, with nothing on stdout or stderr — precisely the silent
    // substitution this feature exists to prevent, and the consumption-point
    // re-validation can never catch it because the field is already gone. The
    // warn-only path was invisible in practice too, since `debugLogger.warn`
    // is a no-op unless QWEN_DEBUG_LOG_FILE is set. This deliberately diverges
    // from the lenient posture used for `mcpServers` / `hooks`: losing those
    // degrades a capability, whereas losing this one substitutes a different
    // agent for the one the definition asked for.
    // The shared parser strips nulls, including null arguments. Validate the
    // original YAML node so sanitization cannot change the executable request.
    // (`document`, `hasExecutor`, `executorClaimMatch` and `claimsExecutor` are
    // computed earlier, right after the frontmatter is parsed, so the catch can
    // route an executor-claiming file's failure to a named refusal.)
    // parseDocument repairs a syntactically invalid document instead of
    // throwing, and `document.errors` is the only signal that it did so. For an
    // executor-bearing definition that is unsafe: the repaired node can dispatch
    // a different command/args than the file declares, or drop the key and run
    // in-process. Refuse it and surface the real YAML error (with line/column).
    //
    // Scope this to executor-bearing files only. Every OTHER definition must
    // keep loading through the shared parser's lenient `parseSimple` fallback —
    // a description containing a colon, a tab-indented field, or a key
    // duplicated by a bad merge loads at the merge base, and refusing it here
    // would silently delete an agent from `/agents` (and break
    // `subagent_type:`) with nothing on stdout or stderr. Detect the claim from
    // the raw text too, so a YAML error that corrupts the `executor` key out of
    // the AST still cannot slip through to a silent in-process run. The probe is
    // indentation-TOLERANT (`^[ \t]*`, optional quotes) on purpose: a TAB before
    // a top-level `executor:` is invalid YAML indentation, so parseDocument
    // errors and drops the key, and a column-0-anchored probe would miss it — the
    // definition would then load executor-less and run in-process under a Qwen
    // model with nothing on any channel, the exact silent substitution this
    // feature exists to prevent. The accepted cost is that an `executor:` token
    // nested under another key (e.g. `metadata:`) in an otherwise-malformed file
    // is also treated as a claim and refused; a visible, user-fixable
    // over-refusal beats an invisible substitution or an invented dispatch. The
    // claim is NOT read from the lenient `parseSimple` value: that line-based
    // heuristic hoists an `executor:` line inside a `description: |` block scalar
    // into a top-level key, which would dispatch a command existing only as prose.
    // Refuse only when an error can actually corrupt the executor node, not on
    // every tolerated YAML error in the file. Two distinct dangers: (1) the real
    // YAML parser (parseDocument) lost the executor node (!hasExecutor) although
    // the file claims one; do NOT fall back to the lenient parseSimple value, a
    // line-based heuristic that mangles block scalars and sequences (command: |
    // plus an indented npx becomes command '|', spawning an executable the file
    // never declared), and YAML errors are not line-local, so an earlier
    // compact-mapping error can drop the whole remainder including executor;
    // (2) the AST
    // has the executor but an error sits at or after its line, so parseDocument
    // may have repaired the node into a different command/args than the file
    // declares. An error strictly BEFORE the executor line — a duplicate `name:`
    // from a bad merge, say — cannot have reached the executor subtree that
    // parseDocument kept (hasExecutor still true), which stays byte-faithful, so
    // refusing there would delete a valid external-agent
    // definition over an unrelated quirk (it still loads at the merge base via
    // the lenient `parseSimple` fallback). When the claim cannot be localized to
    // a line, fail closed and treat every error as reaching it.
    //
    // 日本語
    // executor は qwen-code の拡張です。Claude Code 互換のスキーマには含まれません。
    // 実行する外部プロセスを指定するため、厳密に検証します。
    // parseAgentExecutor を参照してください。指定されたコマンドが利用可能かは、
    // 起動時に渡された executor が確認します。
    //
    // 不正なブロックはエラーとして拒否します。
    // 読み飛ばすと config.executor が undefined になり、定義はプロセス内で実行されます。
    // タスクは Qwen のモデルで完了して、Qwen のプロバイダーに課金されます。
    // 標準出力や標準エラーには、実行方式が変わったことが出ません。
    // 利用時に再検証しても、すでにフィールドがなくなっているため、
    // このすり替わりを検出できません。
    // 警告だけの経路も、実際には分かりにくいものでした。
    // debugLogger.warn は QWEN_DEBUG_LOG_FILE が未設定だと何もしないためです。
    // この検証は mcpServers や hooks の寛容な検証と意図的に変えています。
    // それらが失われると一部の機能が使えなくなりますが、
    // executor が失われると定義が求めたものとは別のエージェントが動きます。
    // 共有パーサーは、引数も含めて null を取り除きます。
    // 整形で実行内容が変わらないよう、元の YAML ノードを検証します。
    // document、hasExecutor、executorClaimMatch、claimsExecutor は先に求めています。
    // フロントマターの解析直後に用意し、executor を宣言するファイルの失敗を
    // catch で名前付きの拒否に変換できるようにしています。
    // parseDocument は不正な構文で例外を投げる代わりに、文書を修復する場合があります。
    // その場合は document.errors から判断します。
    // executor がある定義では修復されたノードを信頼せず、
    // 指定されたコマンドや引数、実行方式が変わる可能性がある場合は、
    // 定義を拒否し、YAML エラーを行・列の情報付きで表示します。
    //
    // この拒否は executor を宣言するファイルに限定します。
    // その他の定義は、共有パーサーの寛容な parseSimple フォールバックで引き続き読み込みます。
    // 既存の基点で読み込めた YAML の形式上の問題をすべて拒否すると、
    // /agents の一覧からエージェントが通知なしに消え、
    // subagent_type: で指定できなくなります。
    // YAML エラーで AST から executor が消えても、テキストから宣言を判定します。
    // これにより、実行方式が通知なくプロセス内へ切り替わるのを防ぎます。
    // 代償として、不正な YAML では、ほかのキーに入れ子になった
    // executor: が宣言と判定される場合があります。
    // その場合はエラーを表示して拒否するため、ユーザーが定義を修正できます。
    // 実行方式のすり替わりや未宣言の処理を防ぐことを優先します。
    // 宣言の有無は、寛容な parseSimple の結果からは読み取りません。
    // 説明文の内容が宣言として扱われ、実行されるのを防ぐためです。
    // エラーによって executor ノードの内容が損なわれる場合だけ拒否します。
    // 許容される YAML エラーをすべて拒否するわけではありません。注意が必要なのは2つの場合です。
    // 1. ファイルが executor を宣言していても、実際の YAML パーサーの parseDocument でノードを取得できない場合です。
    // 寛容な parseSimple の結果にフォールバックしません。行単位の解析では、
    // ブロックスカラーや配列を元の意味どおりに扱えず、YAML エラーの影響も発生した行だけには留まりません。
    // 先にあるエラーで後続の executor まで失われることがあります。
    // 2. AST に executor は残っていても、
    // その行以降にエラーがある場合です。
    // parseDocument がノードを修復し、定義に書いたコマンドや引数と異なる値に変わる場合があります。
    // エラーが executor の行より前にだけある場合は事情が異なります。
    // たとえば誤ったマージで name: が重複していても、parseDocument が
    // executor の部分木を元のバイト列どおりに保持し、hasExecutor が true のままなら、
    // 無関係な形式上の問題で有効な外部エージェントを除外する必要はありません。
    // 共通の基点でも寛容な parseSimple のフォールバックで読み込めます。
    // 宣言の行を特定できない場合は安全側に倒し、
    // どのエラーも宣言に影響すると見なします。
    const executorLine =
      executorClaimMatch === null
        ? undefined
        : frontmatterYaml.slice(0, executorClaimMatch.index).split('\n').length;
    if (claimsExecutor && document.errors.length > 0) {
      const astLostExecutor = !hasExecutor;
      const reachingError = document.errors.find(
        (error) =>
          executorLine === undefined ||
          error.linePos === undefined ||
          error.linePos[0].line >= executorLine,
      );
      if (astLostExecutor || reachingError !== undefined) {
        throw new SubagentError(
          `Agent file ${filePath} has an invalid executor block: its frontmatter ` +
            `YAML does not parse (${(reachingError ?? document.errors[0]).message}). ` +
            `Refusing to load the definition rather than dispatch a silently ` +
            `repaired executor.`,
          SubagentErrorCode.INVALID_CONFIG,
          declaredName ?? name,
        );
      }
    }
    // parseDocument tolerates an unresolved YAML alias (e.g. `command: *undef`)
    // without recording a `document.errors` entry, but `toJS()` throws when it
    // resolves the node — so the errors-based guard above cannot catch it. Refuse
    // gracefully rather than let a raw YAML error escape parseSubagentContent.
    //
    // 日本語
    // parseDocument は未解決の YAML エイリアスを許容する場合があります。
    // document.errors に出なくても、toJS() がノードを解決するときに
    // 例外を投げるため、上のエラー一覧の判定では検出できません。
    // 生の YAML 例外を parseSubagentContent の外へ出さず、理由を付けて拒否します。
    let executorRaw: unknown;
    if (hasExecutor) {
      let documentJs: unknown;
      try {
        documentJs = document.toJS();
      } catch (error) {
        throw new SubagentError(
          `Agent file ${filePath} has an invalid executor block: its frontmatter ` +
            `YAML does not resolve (${error instanceof Error ? error.message : String(error)}). ` +
            `Refusing to load the definition rather than dispatch an executor ` +
            `parsed from YAML that will not resolve to a document.`,
          SubagentErrorCode.INVALID_CONFIG,
          declaredName ?? name,
        );
      }
      executorRaw = (documentJs as Record<string, unknown>)['executor'];
    } else {
      // Do NOT fall back to the lenient parseSimple value: when parseDocument
      // (the real YAML parser) has no top-level executor node, any `executor:`
      // token the text probe matched is nested or block-scalar prose, and
      // parseSimple's reconstruction is untrustworthy (it invents `command: '|'`,
      // hoists prose into a key). A claim the AST lost under a YAML error is
      // already refused above; with no error there is genuinely no top-level
      // executor, so load without one rather than dispatch an unconfirmed value.
      //
      // 日本語
      // 寛容な parseSimple の値にはフォールバックしません。
      // 実際の YAML パーサーの parseDocument にトップレベルの executor ノードがなければ、
      // テキスト検索で見つかった executor: は入れ子か、ブロックスカラーの説明文です。
      // parseSimple が再構築する値は実行判断に使えません。
      // YAML エラーで AST から宣言が失われた場合は上で拒否済みです。
      // エラーがなければトップレベルの executor は存在しません。
      // 未確認の値をディスパッチせず、executor なしの定義として読み込みます。
      executorRaw = undefined;
    }
    const executor = parseAgentExecutor(executorRaw);
    if ((hasExecutor || executorRaw !== undefined) && executor === undefined) {
      throw new SubagentError(
        `Agent file ${filePath} has an invalid executor block (expected ` +
          `{ kind: 'acp' | 'codex', command: string, args?: string[] }). Refusing to load ` +
          `the definition: dropping the block would silently run it in-process ` +
          `instead of in the external agent it asked for.`,
        SubagentErrorCode.INVALID_CONFIG,
        declaredName ?? name,
      );
    }

    const config: SubagentConfig = {
      name,
      description,
      tools,
      disallowedTools,
      approvalMode: effectiveApprovalMode,
      systemPrompt: systemPrompt.trim(),
      filePath,
      model,
      runConfig: runConfig as Partial<RunConfig>,
      color,
      level,
      ...(background !== undefined ? { background } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(mcpServers !== undefined ? { mcpServers } : {}),
      ...(hooks !== undefined ? { hooks } : {}),
      ...(executor !== undefined ? { executor } : {}),
      ...(executionBackend !== undefined ? { executionBackend } : {}),
    };

    // Validate the parsed configuration
    //
    // 日本語
    // 解析した設定を検証します。
    const validation = validator.validateConfig(config);
    if (!validation.isValid) {
      throw new Error(`Validation failed: ${validation.errors.join(', ')}`);
    }

    return config;
  } catch (error) {
    const refuse = (refusal: SubagentError): never => {
      // The lenient parser can hoist names from prose. Its fallback name is
      // already carried by subagentName when the AST has no usable name.
      //
      // 日本語
      // 寛容なパーサーは説明文の名前をトップレベルに持ち上げる場合があります。
      // AST から使える名前を取得できない場合、フォールバックの名前はすでに subagentName に入っています。
      if (isNamedExecutionRefusal(refusal)) {
        acceptedRefusalNames.set(refusal, declaredNames);
      }
      throw refusal;
    };
    // Preserve a SubagentError as-is: an execution refusal already carries
    // the declared agent name (subagentName), which loadSubagent needs to refuse
    // a by-name dispatch instead of falling through (R10-2). Re-wrapping would
    // strip the name and code.
    //
    // 日本語
    // SubagentError をそのまま保持します。実行拒否には
    // 宣言されたエージェント名の subagentName が含まれ、loadSubagent はこの値で名前による
    // ディスパッチを拒否して別の定義への切り替えを防ぎます（R10-2）。
    // エラーを包み直すと、名前とコードが失われます。
    if (error instanceof SubagentError) {
      if (
        isNamedExecutionRefusal(error) &&
        !error.subagentName &&
        declaredName
      ) {
        refuse(new SubagentError(error.message, error.code, declaredName));
      }
      refuse(error);
    }
    if (executionBackend !== undefined && declaredName) {
      refuse(
        new SubagentError(
          `Agent file ${filePath} has an invalid executionBackend declaration: the definition failed to load (${error instanceof Error ? error.message : 'Unknown error'}). Refusing to fall through to a local substitute.`,
          SubagentErrorCode.INVALID_CONFIG,
          declaredName,
        ),
      );
    }
    // R11-1: a file that CLAIMS an executor but failed to load for ANY reason —
    // a missing description, an invalid approvalMode, any validation before or
    // after the executor block — must surface as a named executor refusal, so the
    // dispatch refuses rather than falling through to an in-process substitute.
    // (A file whose own name is unparseable stays undefined-keyed and falls
    // through to the generic wrap; it cannot be matched by name anyway.)
    //
    // 日本語
    // R11-1。executor を宣言するファイルの読み込みが失敗した場合、
    // executor の前後どの検証で失敗しても、
    // 名前付きの executor 拒否として記録する必要があります。
    // これでディスパッチを拒否し、プロセス内の別の定義へ切り替わらないようにします。
    // ファイル自身の名前を解析できない場合はキーを undefined のままにし、
    // 通常のエラー変換に進みます。その名前で検索されることはありません。
    if (claimsExecutor && declaredName) {
      refuse(
        new SubagentError(
          `Agent file ${filePath} has an invalid executor block: it declares an ` +
            `executor but failed to load (${error instanceof Error ? error.message : 'Unknown error'}). ` +
            `Refusing to fall through to a lower-precedence in-process substitute.`,
          SubagentErrorCode.INVALID_CONFIG,
          declaredName,
        ),
      );
    }
    throw new SubagentError(
      `Failed to parse subagent file: ${error instanceof Error ? error.message : 'Unknown error'}`,
      SubagentErrorCode.INVALID_CONFIG,
    );
  }
}

/**
 * Log an invalid-subagent-file error via the debug logger. Before this was
 * added, the loader swallowed these errors entirely — users running with
 * debug logging enabled had no way to tell why their subagent wasn't loading.
 * Kept on the debug channel so the TUI stays quiet during normal startup.
 *
 * 日本語
 * デバッグロガーに、無効なサブエージェントファイルのエラーを記録します。
 * 以前のローダーはエラーを記録せず、デバッグログを有効にしていても読み込めない理由が分かりませんでした。
 * 通常起動の TUI に出さないよう、デバッグチャネルに記録します。
 */
function warnInvalidSubagentFile(filePath: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  if (isNamedExecutionRefusal(error)) {
    // eslint-disable-next-line no-console -- execution rejection must be visible without debug logging
    console.warn(`Skipped invalid file ${filePath}: ${message}`);
    return;
  }
  debugLogger.debug(`Skipped invalid file ${filePath}: ${message}`);
}
