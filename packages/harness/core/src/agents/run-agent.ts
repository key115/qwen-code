/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { appendSystemPromptText } from '../prompts/system-prompt.js';
import { cloneFileStateCache } from '../utils/fileStateCache.js';
import { createHash } from 'node:crypto';
import { SkillCallLifecycle } from '../skills/skillCallLifecycle.js';
import type {
  AnyDeclarativeTool,
  ToolLiveOutput,
  ToolResult,
} from '../tools/tools.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { AgentToolConstraints } from '../tools/agent-tool-constraints.js';
import {
  createUserAbortError,
  isFileAccessDeniedError,
  warnFileAccessDegraded,
} from '../utils/errors.js';
import { checkExhaustive } from '../utils/checks.js';
import type {
  AgentInputs,
  AgentTerminationDetails,
  LocalAgentDefinition,
  SubagentActivityItem,
} from './types.js';
import {
  AgentTerminateMode,
  DEFAULT_LOCAL_SUBAGENT_MAX_TURNS,
  DEFAULT_QUERY_STRING,
  formatMaxTurnsReachedNotice,
} from './types.js';
import { ENV_SUBAGENT_MODEL } from '../config/brand.js';
import {
  readAgentSelectionDefaults,
  resolveConfiguredAgentModel,
} from './agentModelConfig.js';
import { MODEL_ALIAS_AUTO } from '../config/models.js';
import {
  buildSubagentRegistries,
  buildSubagentSystemPrompt,
} from './agent-setup.js';
import {
  createAgentWorktree,
  removeAgentWorktree,
  cleanupStaleAgentWorktrees,
  hasWorktreeChanges,
  hasWorktreeCreateHook,
  hasWorktreeRemoveHook,
  executeWorktreeCreateHook,
  executeWorktreeRemoveHook,
  findProjectRootForWorktree,
  MAX_WORKTREE_SLUG_LENGTH,
  type WorktreeInfo,
} from '../services/worktreeService.js';
import { readGitHead, resolveGitRepositoryLayout } from '../utils/gitUtils.js';
import { inspectWorktreeOwnership } from '../services/worktree-owner-state.js';
import { withWorktreeReservation } from '../services/worktree/creationReservation.js';
import {
  createSubagentTranscriptRecorder,
  getSubagentTranscriptDir,
  getSubagentTranscriptPath,
  getSubagentArtifactContext,
  writeSubagentMetadata,
  type LoadedSubagentTranscript,
  type SubagentMetadata,
} from '../services/subagent-transcript.js';
import {
  completeAgentTaskRecord,
  updateAgentTaskRecord,
} from './agent-task-runtime.js';
import {
  buildSkillPromptContent,
  prepareSkillBody,
  createSkillShellPermissionCheck,
  buildSkillMetadataTags,
} from '../skills/inlineSkillActivation.js';
import type { QueryEvent, Terminal } from '../core/query-event.js';
import type { Message } from '../protocol/transcript/message.js';
import type { ModelStreamUserContent } from '../provider/modelStreamRequest.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import type { SidechainTranscriptRecorder } from '../services/transcript/writer-handle.js';
import { AGENT_TOOL_NAME } from '../tools/tool-names.js';
import type { InternalExecutionOwner } from '../tools/tool-types.js';
import {
  FORK_QUERY_SOURCE,
  buildForkDirectivePrompt,
  buildWorktreeNotice,
  wrapWithParentToolSchemas,
} from './fork-subagent.js';
import {
  buildForkContextMessages,
  completeForkContextMessages,
} from '../utils/forkContextUtils.js';
import { buildModelProjectionOptions } from '../utils/modelProjectionOptions.js';
import { runWithAgentContext } from '../utils/agentContext.js';
import { getCwd, runWithCwdOverride } from '../utils/Shell.js';
import {
  clearFrontmatterHooks,
  registerFrontmatterHooks,
} from '../hooks/sessionHooks.js';
import { runSubagent, type RunSubagentParams } from './run-subagent.js';
import { runForkedAgent } from '../core/forkedAgent.js';
import { createAttachmentContext } from '../attachments/get-attachments.js';
import { isContextAttachmentMessage } from '../attachments/context-messages.js';
import { HookEventName, truncateHookOutput } from '../hooks/types.js';
import type { BusinessInfo } from '../qoder/business-info.js';
import type { ProgressTracker } from './progressTracker.js';
import { CoreToolCallStatus } from '../tool-executor/types.js';
import {
  getToolUseDisplayMetadata,
  type ToolUseDisplayMetadataOptions,
} from '../tools/tool-use-display.js';
import { flushTaskOutput } from '../utils/task/diskOutput.js';
import { runLogger } from '../utils/runLogger.js';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import {
  customContextContext,
  snapshotCustomContext,
} from '../utils/sessionIdContext.js';
import type { ExtensionExecutionRawRecord } from '../extensions/extension-features.js';
import { collectErrorCodes, getErrorType } from '../utils/errors.js';
import { getForkCompletionBilling } from '../model-request/credit-usage.js';
import { renderUserMemory } from '../prompts/snippets.js';
import {
  createTaskNotificationEvent,
  createTaskProgressEvent,
  createTaskStartedEvent,
  countUsageTotalTokens,
  enqueueSubagentSdkEvent,
} from './subagent-sdk-events.js';
import { buildAgentToolCompletionResult } from './agent-tool-result.js';
import { SubagentHookCoordinator } from '../hooks/coordinators.js';
import type { AgentUnifiedTask } from '../tasks/unified-task.js';
import { createAgentTeamTools } from './teams/agent-team-tools.js';
import { IN_PROCESS_TEAMMATE_TASK_TYPE } from './teams/agent-teams-feature.js';
import {
  updateAgentTeamMemberStatus,
  getAgentTeamConfigPath,
} from './teams/agent-team-runtime.js';
import { createAgentTeamHookCoordinator } from './teams/agent-team-hook-coordinator.js';
import { deriveTeammateIdleSummary } from './teams/agent-team-main-delivery.js';

// 【補足】このファイルの役割: ローカルサブエージェント 1 回分の「ライフサイクル全体」を管理する runAgent()。
// 主な呼び出し元: agents/subagent-tool.ts（Agent ツールの実行）と agents/local-agent-runner.ts の
// runLocalAgentInvocation()。runAgent() は次を担う:
//   1. モデル決定（resolveAgentModel）・worktree 隔離（git worktree を作って作業ディレクトリを分ける）
//   2. ツールレジストリ／システムプロンプト構築（agent-setup.ts）、フロントマターのフック登録
//   3. 通常パスなら run-subagent.ts の runSubagent()、fork パスなら core/forkedAgent.ts の runForkedAgent() を実行
//   4. 進捗（ProgressTracker）・SDK イベント（task_started/progress/notification）の送出
//   5. サイドチェーン・トランスクリプトとメタデータの保存、タイムアウト、SubagentStop フック
//   6. 終了理由（AgentTerminateMode）の決定、結果のツール結果（ToolResult）への変換、worktree の後始末
// ファイル前半はその補助関数（テキスト抽出、worktree 名生成、モデル解決、進捗計算など）。

/**
 * Extract text from the last assistant message that contains text blocks.
 *
 * Note: `splitAssistantMessage()` in agent-loop.ts splits a single API
 * response into N AssistantMessages (one per content block). So the last
 * message in the array is typically a single `tool_use` block. This function
 * walks backward to find the most recent assistant message that has text
 * content — this is the subagent's final answer, not intermediate reasoning.
 *
 * 日本語
 * テキストブロックを含む最後のアシスタントメッセージからテキストを取り出す。
 *
 * 注意: agent-loop.ts の `splitAssistantMessage()` は、1 回の API 応答を
 * コンテンツブロックごとに N 個の AssistantMessage に分割する。そのため配列の最後の
 * メッセージは通常 `tool_use` ブロック 1 つだけになる。この関数は末尾から遡って、
 * テキストを持つ最新のアシスタントメッセージを探す。それが途中の推論ではなく
 * サブエージェントの最終回答である。
 */
function extractLastAssistantText(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.type !== 'assistant') continue;
    const textBlocks = m.message.content.filter(
      (block) => block.type === 'text',
    );
    if (textBlocks.length > 0) {
      return textBlocks.map((b) => b.text ?? '').join('');
    }
  }
  return '';
}

// 【補足】まだ結果が返っていないツール呼び出し ID の集合を更新する。
// assistant の tool_use で追加し、user の tool_result で削除する。runAgent() 内の onEvent で、
// タスクレジストリへメッセージを追記する際に「まだ結果待ちのツール呼び出し」として一緒に渡される。
function updateInProgressToolUseIds(
  event: QueryEvent,
  unresolvedIds: Set<string>,
): void {
  if (event.type === 'assistant') {
    event.message.content.forEach((block) => {
      if (block.type === 'tool_use') unresolvedIds.add(block.id);
    });
  } else if (
    event.type === 'user' &&
    typeof event.message.content !== 'string'
  ) {
    for (const block of event.message.content) {
      if (block.type === 'tool_result') unresolvedIds.delete(block.tool_use_id);
    }
  }
}

// 【補足】アシスタントメッセージ中の tool_use ブロックの総数（＝ツール呼び出し回数）を数える。
function countToolUseBlocks(messages: Message[]): number {
  let total = 0;
  for (const message of messages) {
    if (message.type !== 'assistant') continue;
    const content = message.message?.content;
    if (!Array.isArray(content)) continue;
    total += content.filter((block) => block.type === 'tool_use').length;
  }
  return total;
}

// 【補足】ツール実行器の完了ステータスを、UI のアクティビティ表示用ステータスに変換する。
// 戻り値型 Exclude<X, 'running'> は X から 'running' を除いたユニオン型。
// default 節の `never` 代入は網羅性チェック: 列挙値が増えて case 漏れがあればコンパイルエラーになる。
function mapCompletedToolCallStatus(
  status:
    | CoreToolCallStatus.Success
    | CoreToolCallStatus.Error
    | CoreToolCallStatus.Cancelled,
): Exclude<SubagentActivityItem['status'], 'running'> {
  switch (status) {
    case CoreToolCallStatus.Success:
      return 'completed';
    case CoreToolCallStatus.Error:
      return 'error';
    case CoreToolCallStatus.Cancelled:
      return 'cancelled';
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

// 【補足】完了したツール呼び出しの表示名と説明文を求める。ツール実体が持つ値を優先し、
// 無ければツール名と引数から算出したメタデータを使う。
function getCompletedToolDisplay(
  toolCall: {
    status:
      | CoreToolCallStatus.Success
      | CoreToolCallStatus.Error
      | CoreToolCallStatus.Cancelled;
    request: { name: string; args?: unknown };
    tool?: { displayName?: string };
    invocation?: { getDescription?: () => string };
  },
  options?: ToolUseDisplayMetadataOptions,
) {
  const args =
    typeof toolCall.request.args === 'object' && toolCall.request.args !== null
      ? (toolCall.request.args as Record<string, unknown>)
      : {};
  const metadata = getToolUseDisplayMetadata(
    toolCall.request.name,
    args,
    options,
  );
  const description =
    toolCall.invocation?.getDescription?.() ?? metadata.description;

  return {
    displayName: toolCall.tool?.displayName ?? metadata.displayName,
    description,
  };
}

// 【補足】runAgent() の引数。主に subagent-tool.ts の AgentInvocation と local-agent-runner.ts が組み立てる。
// 重要なもの: definition（エージェント定義）、context（親の AgentLoopContext）、agentArgs（プロンプト等の入力）、
// tracker（進捗表示）、signal（中断）、taskId/agentId（タスク登録・トランスクリプトのキー）、
// isForkPath（fork 実行か）、cwdOverride/isolationOverride（作業ディレクトリ／worktree 隔離の上書き）。
export interface RunAgentParams {
  /** Internal completion observer, scoped to the directly launching call. （直接起動した呼び出しに限定された、内部用の完了オブザーバー。） */
  onExtensionResult?: (
    record: Readonly<Partial<ExtensionExecutionRawRecord>>,
  ) => void;
  definition: LocalAgentDefinition;
  context: AgentLoopContext;
  agentArgs: AgentInputs;
  tracker: ProgressTracker;
  signal: AbortSignal;
  taskId: string;
  taskType?: AgentUnifiedTask['type'];
  agentId: string;
  outputPath: string;
  description: string;
  invocationName?: string;
  teamName?: string;
  cwdOverride?: string;
  isolationOverride?: string;
  modelOverride?: string;
  querySelection?: RunSubagentParams['querySelection'];
  /** Effective model of the parent request that initiated this invocation. （この呼び出しを開始した親リクエストの実効モデル。） */
  parentModel?: string;
  /** 已解析的模型，用于保证任务登记与实际执行一致。 （解決済みのモデル。タスク登録時と実際の実行時でモデルを一致させるために使う。） */
  resolvedModel?: string;
  isForkPath: boolean;
  parentToolUseId?: string;
  appendOutput?: (chunk: string) => void;
  updateOutput?: (output: ToolLiveOutput) => void;
  onQueryEvent?: (event: QueryEvent) => void;
  emitSdkSideEvents?: boolean;
  /**
   * Whether runAgent should publish task_started itself. AgentInvocation
   * publishes it before an asynchronous launch returns so consumers observe
   * registration before the launch result; direct runAgent callers keep the
   * existing behavior by default.
   *
   * 日本語
   * runAgent 自身が task_started を送出するかどうか。AgentInvocation は非同期起動の結果を
   * 返す前にそれを送出するので、利用側は起動結果より先に登録を観測できる。
   * runAgent を直接呼ぶ側は、既定で従来どおりの挙動になる。
   */
  emitSdkTaskStarted?: boolean;
  emitSdkTaskNotification?: boolean;
  /** Prior runtime history and durable sidechain leaf for a continued agent. （継続実行するエージェントの、過去のランタイム履歴と永続化済みサイドチェーンの末端。） */
  resumeState?: AgentResumeState;
  /** Inject the one-time team_context attachment for a teammate's first turn. （チームメイトの最初のターンに一度だけ team_context 添付を注入する。） */
  includeTeammateContext?: boolean;
  /** Keep the persisted task active when a teammate finishes one model turn. （チームメイトがモデルの 1 ターンを終えても、永続化したタスクをアクティブのまま保つ。） */
  preserveTaskOnTeammateIdle?: boolean;
  additionalTools?: AnyDeclarativeTool[];
  toolConstraints?: AgentToolConstraints;
  /**
   * Whether the subagent's isolated Scheduler should subscribe to global MCP
   * progress. High fan-out workflow agents do not surface per-MCP progress and
   * pass false to avoid transient listener bursts on coreEvents.
   *
   * 日本語
   * サブエージェントの隔離された Scheduler が、グローバルな MCP 進捗を購読するかどうか。
   * 大量に並列起動（high fan-out）されるワークフローエージェントは MCP ごとの進捗を表示しないため、
   * coreEvents に一時的にリスナーが大量登録されるのを避ける目的で false を渡す。
   */
  subscribeMcpProgress?: boolean;
  /**
   * Parent agent's requestSetId, passed from ToolUseContext.
   * Used for subagent request grouping without AsyncLocalStorage.
   *
   * 日本語
   * 親エージェントの requestSetId。ToolUseContext から渡される。
   * AsyncLocalStorage を使わずにサブエージェントのリクエストをグループ化するために使う。
   */
  parentRequestSetId?: string;
  /** Opaque SDK context inherited from the parent query. （親クエリから引き継ぐ、中身を解釈しない SDK コンテキスト。） */
  customContext?: Readonly<Record<string, string>>;
  /** Read-only owner correlation captured by the invocation boundary. （呼び出し境界で取得した、読み取り専用の所有者（オーナー）対応付け情報。） */
  ownerAgentId?: string;
  /** Whether the invocation was launched asynchronously. （呼び出しが非同期（バックグラウンド）で起動されたかどうか。） */
  runInBackground?: boolean;
  /**
   * Parent agent's BusinessInfo (read-only), passed from ToolUseContext.
   * Used for subagent lifecycle inheritance without AsyncLocalStorage.
   *
   * 日本語
   * 親エージェントの BusinessInfo（読み取り専用）。ToolUseContext から渡される。
   * AsyncLocalStorage を使わずにサブエージェントのライフサイクル情報を引き継ぐために使う。
   */
  parentBusinessInfo?: Readonly<BusinessInfo>;
  /** Internal owner metadata for nested tool executions. （入れ子のツール実行のための内部オーナー情報。） */
  internalExecutionOwner?: InternalExecutionOwner;
}

// 【補足】中断・終了したサブエージェントを続きから再開（resume）するための状態。
export interface AgentResumeState {
  /** Runtime messages that must be supplied before the next agent prompt. （次のエージェントへのプロンプトより前に渡す必要があるランタイムメッセージ。） */
  messages: Message[];
  /** Durable sidechain leaf that the next transcript record must extend. （次のトランスクリプト記録が続きとして伸ばすべき、永続化済みサイドチェーンの末端。） */
  transcriptLeafUuid?: string;
}

/** Derives resume state from a restored subagent transcript, if there is one. （復元したサブエージェントのトランスクリプトがあれば、そこから再開状態を作る。） */
export function toAgentResumeState(
  transcript: LoadedSubagentTranscript | null | undefined,
): AgentResumeState | undefined {
  return transcript
    ? {
        messages: transcript.messages,
        transcriptLeafUuid: transcript.leafUuid,
      }
    : undefined;
}

// 【補足】runAgent() の戻り値。finalResult は最終回答テキスト、terminateReason は終了理由、
// toolResult は親エージェントの LLM に返すツール結果そのもの。
export interface RunAgentResult {
  taskId: string;
  agentId: string;
  finalResult: string;
  terminateReason: AgentTerminateMode;
  terminationDetails?: AgentTerminationDetails;
  apiError?: string;
  outputPath?: string;
  transcriptPath?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  totalTokens?: number;
  toolCalls?: number;
  durationMs?: number;
  teammateIdleSummary?: string;
  toolResult: ToolResult;
}

// 【補足】クエリループの終了理由（Terminal.reason）を AgentTerminateMode に写像する。
// - abort / repeated_tool_call_denied: タイムアウト用シグナルだけが中断されていれば TIMEOUT、それ以外は ABORTED
// - error → ERROR、max_turns → MAX_TURNS、正常終了（end_turn）や未定義 → undefined（＝特別な終了理由なし）
// default の checkExhaustive() は未知の値に対する網羅性チェック。
function mapTerminalReasonToAgentTerminateMode(
  terminalReason: Terminal['reason'] | undefined,
  signal: AbortSignal,
  timeoutSignal?: AbortSignal,
): AgentTerminateMode | undefined {
  switch (terminalReason) {
    case 'abort':
    case 'repeated_tool_call_denied':
      return timeoutSignal?.aborted && !signal.aborted
        ? AgentTerminateMode.TIMEOUT
        : AgentTerminateMode.ABORTED;
    case 'error':
      return AgentTerminateMode.ERROR;
    case 'max_turns':
      return AgentTerminateMode.MAX_TURNS;
    case 'end_turn':
    case undefined:
      return undefined;
    default:
      return checkExhaustive(terminalReason);
  }
}

// 【補足】表示用の短い要約。呼び出し名 → 説明 → 定義名の順で、空でない最初のものを使う。
// `||` は空文字も偽とみなすため、空文字のときに次の候補へ進む（`??` との違いに注意）。
function getInvocationSummary(
  invocationName: string | undefined,
  description: string,
  definition: LocalAgentDefinition,
): string {
  return invocationName?.trim() || description.trim() || definition.name;
}

// 【補足】隔離方式を決める。呼び出し時の上書き 'worktree' / 'default' があれば優先し、
// 無ければエージェント定義の isolation を使う。
function resolveIsolation(
  definition: LocalAgentDefinition,
  isolationOverride?: string,
): string | undefined {
  if (isolationOverride === 'worktree') {
    return 'worktree';
  }
  if (isolationOverride === 'default') {
    return undefined;
  }
  return definition.isolation;
}

// 【補足】エージェント用 git worktree の名前（slug）を作る。形式は `agent-<種別>-<8桁の16進>`。
// 全体が MAX_WORKTREE_SLUG_LENGTH に収まるよう種別部分を切り詰める。
// 例: ('Explore', 'a1b2c3d4e5f6...') → 'agent-Explore-<agentId末尾の16進8桁>'
export function buildAgentWorktreeSlug(
  agentType: string,
  agentId: string,
): string {
  const suffix = agentWorktreeSuffix(agentId);
  const prefix = 'agent-';
  const maxNameLength =
    MAX_WORKTREE_SLUG_LENGTH - prefix.length - 1 - suffix.length;
  const safeAgentType = sanitizeWorktreeSlugPart(agentType);
  const trimmedAgentType =
    safeAgentType.length > maxNameLength
      ? safeAgentType.slice(0, maxNameLength).replace(/[._-]+$/g, '')
      : safeAgentType;
  const name = trimmedAgentType || 'agent';
  return `${prefix}${name}-${suffix}`;
}

// 【補足】ファイル名・ブランチ名として安全な文字（英数字 . _ -）以外を '-' に置換し、連続する '-' を畳み、
// 先頭・末尾の記号を除く。'.' や '..'（パス・トラバーサルの危険）や空になった場合は 'agent' を使う。
function sanitizeWorktreeSlugPart(value: string): string {
  const slug = value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');
  return slug && slug !== '.' && slug !== '..' ? slug : 'agent';
}

// 【補足】agentId 末尾に 8 桁以上の 16 進があればその末尾 8 桁、無ければ agentId の SHA-256 先頭 8 桁を使う。
function agentWorktreeSuffix(agentId: string): string {
  const hexSuffix = agentId.match(/[0-9a-f]{8,}$/i)?.[0];
  if (hexSuffix) return hexSuffix.slice(-8).toLowerCase();
  return createHash('sha256').update(agentId).digest('hex').slice(0, 8);
}

// 【補足】サブエージェントが使うモデルを決める。優先順位:
//   1. definition.pinToParentModel（fork など）→ 親のモデル
//   2. 環境変数 ENV_SUBAGENT_MODEL（'inherit' 以外）
//   3. 呼び出し時の modelOverride（'inherit' なら親のモデル）
//   4. エージェント定義の modelConfig.model（未指定または 'inherit' なら親のモデル）
// 「親のモデル」は parentModel → 直近リクエストのスナップショット → アクティブモデル → 設定モデル →
// 有効な既定モデル → 'auto' の順で、最初に見つかったものを使う。
// 表示名などは resolveConfiguredAgentModel() で正式なキーに変換し、見つからなければ指定値をそのまま使う。
// 呼び出し元: agents/subagent-tool.ts、agents/local-agent-runner.ts、および本ファイルの runAgent()。
export async function resolveAgentModel(
  context: AgentLoopContext,
  definition: LocalAgentDefinition,
  modelOverride?: string,
  parentModel?: string,
): Promise<string> {
  const manager = context.config.getModelProviderManager();
  const resolveParentModel = async (): Promise<string> => {
    const candidates = [
      parentModel,
      context.getCacheSafeQuerySnapshot?.()?.model,
      context.config.getActiveModel(),
      context.config.getModel(),
    ];
    for (const candidate of candidates) {
      const normalized = candidate?.trim();
      if (normalized && normalized !== 'inherit') return normalized;
    }
    return (
      (await manager.listModels()).find(
        (model) => model.isDefault === true && model.enabled !== false,
      )?.key ?? MODEL_ALIAS_AUTO
    );
  };

  // A fork is the same agent with inherited context, so it also inherits the
  // parent model. Ignore invocation, definition, and subagent-env overrides.
  // fork は文脈を引き継いだ同じエージェントなので、親のモデルも引き継ぐ。
  // 呼び出し時・定義・サブエージェント用環境変数による上書きはすべて無視する。
  if (definition.pinToParentModel) {
    return resolveParentModel();
  }

  const envSubagentModel = process.env[ENV_SUBAGENT_MODEL]?.trim();
  if (envSubagentModel && envSubagentModel !== 'inherit') {
    return (
      (await resolveConfiguredAgentModel(manager, envSubagentModel))?.key ??
      envSubagentModel
    );
  }
  const normalizedOverride = modelOverride?.trim();
  if (normalizedOverride) {
    return normalizedOverride === 'inherit'
      ? resolveParentModel()
      : ((await resolveConfiguredAgentModel(manager, normalizedOverride))
          ?.key ?? normalizedOverride);
  }

  const definitionModel = definition.modelConfig.model?.trim();
  if (!definitionModel || definitionModel === 'inherit') {
    return resolveParentModel();
  }

  // Resolve display names before execution. Unknown keys still reach provider
  // validation; an explicit model must never silently inherit the parent model.
  // 実行前に表示名を解決する。未知のキーはそのままプロバイダー側の検証に回す。
  // 明示されたモデルが、黙って親のモデルに置き換わることがあってはならない。
  return (
    (await resolveConfiguredAgentModel(manager, definitionModel))?.key ??
    definitionModel
  );
}

// 【補足】SDK の task_progress イベントに載せる進捗の集計状態。
interface TaskProgressState {
  lastToolName?: string;
  lastToolDescription?: string;
  totalTokens: number;
  toolUses: number;
  startedAt: number;
}

// 【補足】ツール名と入力引数から、そのツール呼び出しの説明文（例: 読んでいるファイル名など）を作る。
// 入力が不正で build() が例外を投げても進捗表示を壊さないよう、catch して undefined を返す。
function getToolActivityDescription(
  toolRegistry: AgentLoopContext['toolRegistry'],
  toolName: string | undefined,
  toolInput: unknown,
): string | undefined {
  if (!toolName || !toolInput || typeof toolInput !== 'object') {
    return undefined;
  }

  try {
    return toolRegistry
      .getTool(toolName)
      ?.build(toolInput as Record<string, unknown>)
      .getDescription();
  } catch {
    return undefined;
  }
}

// 【補足】assistant イベントに tool_use が含まれていれば進捗状態を更新し true を返す（SDK へ
// task_progress を送るべきかの判定に使う）。ツール使用回数・トークン数・最後のツール名と説明を更新する。
// `(block): block is ...` はユーザー定義型ガード。filter 後の配列要素の型を tool_use ブロックに絞り込む。
function updateTaskProgressState(
  progress: TaskProgressState,
  event: QueryEvent,
  toolRegistry: AgentLoopContext['toolRegistry'],
): boolean {
  if (event.type !== 'assistant') {
    return false;
  }

  const toolUseBlocks = event.message.content.filter(
    (block): block is Extract<typeof block, { type: 'tool_use' }> =>
      block.type === 'tool_use',
  );
  if (toolUseBlocks.length === 0) {
    return false;
  }

  progress.toolUses += toolUseBlocks.length;
  progress.totalTokens += countUsageTotalTokens(event.message.usage);

  const lastToolUse = toolUseBlocks.at(-1);
  progress.lastToolName = lastToolUse?.name;
  progress.lastToolDescription = getToolActivityDescription(
    toolRegistry,
    lastToolUse?.name,
    lastToolUse?.input,
  );

  return true;
}

// 【補足】サブエージェントへ渡す入力。タスク本文（prompt）と、その前に置く補助的な文脈メッセージを分けて持つ。
interface SubagentRequest {
  /** Unmodified task supplied by the launching agent. （起動元エージェントから渡された、加工していないタスク本文。） */
  prompt: ModelStreamUserContent;
  /** Synthetic context kept separate from the launching agent's task. （起動元のタスクとは分けて保持する、合成された文脈。） */
  contextMessages: Message[];
}

// 【補足】エージェントチーム機能でチームメイトとして動く場合に、システムプロンプト末尾へ追加する指示文。
// 「テキストで応答しても他のメンバーには見えないので、SendMessage ツールで連絡せよ」という内容。
// （プロンプト文字列なので本文は変更しない。）
const TEAMMATE_SYSTEM_PROMPT_ADDENDUM = `
# Agent Teammate Communication

IMPORTANT: You are running as an agent in a team. To communicate with anyone on your team, use the SendMessage tool with \`to: "<name>"\` to send messages to specific teammates.

Just writing a response in text is not visible to others on your team - you MUST use the SendMessage tool.

The user interacts primarily with the team lead. Your work is coordinated through the task system and teammate messaging.
`;

// 【補足】チームメイトの最初のターンに注入する <system-reminder>。自分の名前、チーム設定ファイルのパス、
// タスク一覧ディレクトリ、リーダー名（team-lead）と、メッセージの送り方を伝える。
function buildTeammateContextReminder(params: {
  teammateName: string;
  teamName: string;
  context: AgentLoopContext;
}): string {
  return `<system-reminder>
# Team Coordination

You are a teammate in this session's agent team.

**Your Identity:**
- Name: ${params.teammateName}

**Team Resources:**
- Team config: ${getAgentTeamConfigPath(params.teamName)}
- Task list: ${params.context.config.getTaskStore().taskListDir}

**Team Leader:** The team lead's name is "team-lead". Send updates and completion notifications to them.

Read the team config to discover your teammates' names. Check the task list periodically. Create new tasks when work should be divided. Mark tasks resolved when complete.

**IMPORTANT:** Always refer to active teammates by their NAME (e.g., "team-lead", "analyzer", "researcher"). Use an \`agentId\` (format \`a...-...\`, from the spawn result) only to resume a background agent that has already completed. When messaging, use the name directly:

\`\`\`json
{
  "to": "team-lead",
  "message": "Your message here",
  "summary": "Brief 5-10 word preview"
}
\`\`\`
</system-reminder>`;
}

// 【補足】サブエージェントの最初の入力を組み立てる。contextMessages に順に積むもの:
//   1. （omitAgentsMd でなければ）システム指示メモリ（AGENTS.md 等）とセッションメモリ
//   2. worktree 隔離時は <worktree_context>、作業ディレクトリ上書き時は <working_directory>
//   3. 定義で指定された事前ロードスキル（skills）の本文
// prompt には呼び出し元が渡した query（無ければ既定文字列）をそのまま入れる。
// スキル準備は Promise.all で並列実行するが、注入は元の順序を保つ。途中で中断（signal）されたら
// throwIfAborted() で例外を投げて止め、catch で全スキル呼び出しを失敗として記録してから再送出する。
async function buildSubagentRequest(params: {
  definition: LocalAgentDefinition;
  context: AgentLoopContext;
  skillContext: AgentLoopContext;
  agentArgs: AgentInputs;
  worktreeInfo?: WorktreeInfo;
  cwdOverride?: string;
  businessId?: string;
  signal: AbortSignal;
}): Promise<SubagentRequest> {
  const {
    definition,
    context,
    skillContext,
    agentArgs,
    worktreeInfo,
    cwdOverride,
    signal,
  } = params;
  const inputQuery: unknown = agentArgs['query'];
  const callerQuery =
    typeof inputQuery === 'string' ? inputQuery : DEFAULT_QUERY_STRING;
  const contextMessages: Message[] = [];
  // Every synthetic message is meta so it never counts as the delegated task.
  // 合成メッセージはすべて meta 扱いにし、委譲されたタスク本文として数えられないようにする。
  const pushMeta = (text: string) =>
    contextMessages.push(createUserMessage(text, { isMeta: true }));

  // Built-in read-only agents omit project/session instructions to keep their
  // narrow search and planning contexts small.
  // 組み込みの読み取り専用エージェントは、検索や計画用の狭いコンテキストを小さく保つため、
  // プロジェクト／セッションの指示を省く。
  if (!definition.omitAgentsMd) {
    const systemMemory = context.config.getSystemInstructionMemory();
    if (systemMemory) {
      pushMeta(
        `<system-reminder>\n${renderUserMemory(systemMemory)}\n</system-reminder>`,
      );
    }

    const sessionMemory = context.config.getSessionMemory();
    if (sessionMemory) {
      pushMeta(sessionMemory);
    }
  }

  if (worktreeInfo) {
    pushMeta(
      `<worktree_context>
You are running in an isolated git worktree at: ${worktreeInfo.path}
All file operations should use this directory as the working directory.
The worktree was created from commit ${worktreeInfo.baseSha}.
Changes made here will not affect the main working tree until explicitly merged.
</worktree_context>`,
    );
  } else if (cwdOverride) {
    pushMeta(`<working_directory>${cwdOverride}</working_directory>`);
  }

  if (definition.skills && definition.skills.length > 0) {
    const skillManager = context.config.getSkillManager();
    const skillEntries = definition.skills
      .map((skillName) => {
        const skill = skillManager.getSkill(skillName);
        return skill && !skill.disabled ? { skillName, skill } : null;
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

    const skillBodyOptions = {
      toolNames: skillContext.toolRegistry.getAllToolNames(),
    };
    const calls = skillEntries.map(
      ({ skillName }) =>
        new SkillCallLifecycle(
          context.config,
          { skill: skillName, args: '' },
          'agent_preload',
          { businessId: params.businessId, signal },
        ),
    );
    try {
      // 每个预加载 Skill 独立留痕，但仍按原顺序把正文注入子代理。
      // 事前ロードする各スキルは個別に記録（痕跡）を残すが、本文は元の順序どおりにサブエージェントへ注入する。
      const skillBodies = await Promise.all(
        skillEntries.map(async (_entry, index) => {
          const call = calls[index];
          signal.throwIfAborted();
          await call.pre();
          // Hook 在取消后也可能正常返回；此时不能再准备正文或继续启动子代理。
          // フックはキャンセル後でも正常に戻ることがある。その場合は本文の準備やサブエージェントの起動を続けてはならない。
          signal.throwIfAborted();

          const skill = skillManager.getSkill(String(call.input['skill']));
          if (!skill || skill.disabled)
            throw new Error('Preloaded skill is unavailable.');

          const skillName = skill.name;
          call.stage = 'preparation';
          const skillDir = skill.skillRoot;
          const body = await prepareSkillBody(
            context.config,
            skill,
            skillName,
            skillDir,
            (call.input['args'] as string | undefined) ?? '',
            createSkillShellPermissionCheck(
              context.config,
              skill,
              skillContext,
            ),
            skillBodyOptions,
          );
          return buildSkillPromptContent(skill, body);
        }),
      );

      for (let index = 0; index < skillEntries.length; index++) {
        signal.throwIfAborted();
        const name =
          calls[index].context.skill_name ??
          String(calls[index].input['skill']);
        pushMeta(`${buildSkillMetadataTags(name)}\n\n${skillBodies[index]}`);
        calls[index].markInjected();
        await calls[index].succeed({
          success: true,
          commandName: name,
          status: 'inline',
        });
        signal.throwIfAborted();
      }
    } catch (error) {
      await Promise.all(calls.map((call) => call.fail(error)));
      throw error;
    }
  }

  return { prompt: callerQuery, contextMessages };
}

// 【補足】サブエージェント実行のエントリポイント。処理の全体像:
//   1. 準備: 終了理由などの状態変数を初期化し、ヘルパー（結果通知・起動段階ログ・SDK 通知）を定義
//   2. worktree 隔離が要求されていれば git worktree（またはフック）で隔離ディレクトリを作る
//   3. git ブランチの観測、トランスクリプト書き込み器とメタデータの準備
//   4. ツールレジストリ・システムプロンプト・初期入力を構築し、task_started を送出
//   5. タイムアウト付きで runSubagent() / runForkedAgent() を実行し、イベントを進捗や SDK に中継
//   6. 終了理由を決定し、結果テキストとツール結果を作る（finally で後始末: worktree 削除・フック解除など）
// fork パスでは maxTurns を 200 に固定し、通常パスは定義の runConfig.maxTurns か既定値を使う。
export async function runAgent(
  params: RunAgentParams,
): Promise<RunAgentResult> {
  const {
    definition: originalDefinition,
    context,
    agentArgs,
    tracker,
    signal,
    taskId,
    taskType = 'local_agent',
    agentId,
    outputPath,
    description,
    invocationName,
    teamName,
    cwdOverride,
    isolationOverride,
    modelOverride,
    querySelection,
    parentModel,
    resolvedModel,
    isForkPath,
    parentToolUseId,
    appendOutput,
    updateOutput,
    onQueryEvent,
    emitSdkSideEvents = true,
    emitSdkTaskStarted = emitSdkSideEvents,
    emitSdkTaskNotification = emitSdkSideEvents,
    resumeState,
    includeTeammateContext = false,
    preserveTaskOnTeammateIdle = false,
    additionalTools,
    toolConstraints,
    subscribeMcpProgress,
    parentRequestSetId,
    customContext,
    runInBackground = false,
    parentBusinessInfo,
    internalExecutionOwner,
  } = params;
  const parentSnapshot = context.getCacheSafeQuerySnapshot?.();
  let definition = originalDefinition;
  const maxTurns = isForkPath
    ? 200
    : (definition.runConfig?.maxTurns ?? DEFAULT_LOCAL_SUBAGENT_MAX_TURNS);
  const startTime = Date.now();
  const rootSessionId = context.config.getSessionId();
  const sessionPersistence = context.config.getSessionPersistence();
  const artifactContext = getSubagentArtifactContext(context.config);
  const effectiveIsolation = resolveIsolation(definition, isolationOverride);
  const invocationSummary = getInvocationSummary(
    invocationName,
    description,
    definition,
  );
  const queryText = agentArgs['query'];
  let terminateReason: AgentTerminateMode = AgentTerminateMode.ERROR;
  let finalResult: string | null = null;
  let totalTokens = 0;
  let toolCalls = 0;
  let terminal: Terminal | undefined;
  let queryLoopStarted = false;
  let worktreeStartedAt: number | undefined;
  let worktreeDurationMs: number | undefined;
  let failureStage = 'runtime_setup';
  let recordedFailureStage: string | undefined;
  let subagentCredits: number | undefined;
  let apiError: string | undefined;
  let teammateIdleSummary: string | undefined;
  let worktreeInfo: WorktreeInfo | undefined;
  let worktreeCreateResult:
    | Awaited<ReturnType<typeof createAgentWorktree>>
    | undefined;
  let transcriptWriter: SidechainTranscriptRecorder | undefined;
  let transcriptPath: string | undefined;
  const branchController = new AbortController();
  let branchObservation: SubagentMetadata['gitBranchObservation'];
  let initialMetadata: SubagentMetadata | undefined;
  let branchObservationFrozen = false;
  const freezeBranchObservation = () => {
    branchObservationFrozen = true;
    branchController.abort();
  };
  const registryTaskId = `a-${agentId}`;
  const markTranscriptUnavailable = () => {
    transcriptPath = undefined;
    // `outputPath` is a symlink to the transcript. Once persistence degrades,
    // make the in-memory registry the lossless source for an expanded viewer.
    // `outputPath` はトランスクリプトへのシンボリックリンク。永続化が劣化（失敗）したら、
    // 展開表示ビューアにとってメモリ上のレジストリを欠落のない情報源にする。
    context.taskRegistry?.update(registryTaskId, { outputPath: undefined });
  };
  let registries:
    | Awaited<ReturnType<typeof buildSubagentRegistries>>
    | undefined;
  let teammateHookCoordinator:
    | ReturnType<typeof createAgentTeamHookCoordinator>
    | undefined;
  const taskProgress: TaskProgressState = {
    totalTokens: 0,
    toolUses: 0,
    startedAt: Date.now(),
  };
  let emittedTaskNotification = false;

  // 【補足】拡張機能向けの完了記録を onExtensionResult に渡す。失敗した段階（stage）からエラーコードを決め、
  // 終了理由から status（abort/timeout/error/success）を決める。Object.freeze で読み取り専用にして渡す。
  const captureExtensionResult = (error?: unknown): void => {
    const executionError = error ?? terminal?.error;
    const stage = executionError instanceof Error && executionError.message.toLowerCase().includes('mcp')
      ? 'mcp_setup'
      : recordedFailureStage ?? failureStage;
    const stageCodes: Record<string, string> = {
      mcp_setup: 'SUBAGENT_MCP_SETUP_FAILED',
      worktree_setup: 'SUBAGENT_WORKTREE_SETUP_FAILED',
      query_loop: 'SUBAGENT_QUERY_FAILED',
      cleanup: 'SUBAGENT_CLEANUP_FAILED',
      delivery: 'SUBAGENT_DELIVERY_FAILED',
    };
    const status = terminateReason === AgentTerminateMode.ABORTED
      ? 'abort'
      : terminateReason === AgentTerminateMode.TIMEOUT
        ? 'timeout'
        : executionError !== undefined || terminateReason !== AgentTerminateMode.GOAL
          ? 'error'
          : 'success';
    try {
      params.onExtensionResult?.(Object.freeze({
        taskId,
        agentId,
        subagentCredits: subagentCredits ?? '',
        subagentType: definition.name,
        agentSource: definition.metadata?.source ?? '',
        errorCode: executionError === undefined ? '' : collectErrorCodes(executionError)[0] ?? stageCodes[stage] ?? 'SUBAGENT_RUNTIME_SETUP_FAILED',
        subagentLoopIterationCount: terminal?.numTurns ?? '',
        subagentDurationMs: Date.now() - startTime,
        subagentStatus: status,
        subagentErrorType: executionError ? getErrorType(executionError) : '',
      }));
    } catch {
      // Completion observers must never change runner results or cleanup.
      // 完了オブザーバーが実行結果や後始末に影響を与えてはならない（例外は握りつぶす）。
    }
  };
  // Paired stage logs locate an unresolved startup await even when no
  // transcript exists yet. Never include prompt or hook output here.
  // 開始・終了の対になった段階ログにより、トランスクリプトがまだ無い段階でも、終わらない起動時の
  // await がどこかを特定できる。ここにプロンプトやフック出力を含めてはならない（機密情報の漏洩防止）。
  // 【補足】`async <T>(...)` はジェネリックなアロー関数。operation の戻り値型をそのまま返す。
  const runStartupStage = async <T>(
    stage: string,
    operation: () => Promise<T>,
  ): Promise<T> => {
    const startedAt = performance.now();
    const identity = `agentId=${agentId} taskId=${taskId} sessionId=${rootSessionId} stage=${stage}`;
    runLogger.log(`[SubagentRun] startup.start ${identity}`);
    try {
      const result = await operation();
      runLogger.log(
        `[SubagentRun] startup.finish ${identity} durationMs=${Math.round(performance.now() - startedAt)}`,
      );
      return result;
    } catch (error) {
      runLogger.warn(
        `[SubagentRun] startup.failed ${identity} durationMs=${Math.round(performance.now() - startedAt)}`,
      );
      throw error;
    }
  };

  // 【補足】SDK へ task_notification（終了通知）を 1 回だけ送る。SDK イベント無効、親 tool_use_id なし、
  // 送信済みのいずれかなら何もしない。
  const emitTaskNotification = (
    status: 'completed' | 'failed' | 'stopped',
  ): void => {
    if (
      !emitSdkSideEvents ||
      !emitSdkTaskNotification ||
      !parentToolUseId ||
      emittedTaskNotification
    ) {
      return;
    }
    // stopTask 已向宿主交付取消终态，执行退出时不再次通知。
    // stopTask が既にホストへ取り消しの終了状態を伝えているので、実行終了時に再度通知はしない。
    if (
      status === 'stopped' &&
      context.taskRegistry?.get(registryTaskId)?.notified
    ) {
      return;
    }
    enqueueSubagentSdkEvent(
      rootSessionId,
      createTaskNotificationEvent({
        sessionId: rootSessionId,
        taskId,
        toolUseId: parentToolUseId,
        status,
        outputFile: '',
        summary:
          terminateReason === AgentTerminateMode.MAX_TURNS
            ? `${description}: ${formatMaxTurnsReachedNotice(maxTurns)}`
            : description,
        usage: {
          total_tokens: totalTokens,
          tool_uses: toolCalls,
          duration_ms: Date.now() - startTime,
        },
      }),
    );
    emittedTaskNotification = true;
  };

  try {
    updateOutput?.(tracker.makeProgress('running'));

    runLogger.log(
      `[SubagentRun] start agentId=${agentId} taskId=${taskId} agentType=${definition.name} invocationName=${invocationName ?? ''} description=${description} sessionId=${context.config.getSessionId()} parentToolUseId=${parentToolUseId ?? ''} fork=${String(isForkPath)} isolation=${effectiveIsolation ?? 'default'} outputPath=${outputPath}`,
    );

    // task_started is emitted AFTER buildSubagentRegistries below so we can
    // include the subagent's effective tool list (post tool whitelist / MCP
    // discovery / disallowedTools blacklist) in SDKTaskStartedMessage.tools.
    // SDK clients use that field for deterministic verification of
    // AgentDefinition.tools / disallowedTools enforcement.
    // task_started は下の buildSubagentRegistries の「後」に送出する。そうすることで
    // サブエージェントの実効ツール一覧（ツールのホワイトリスト／MCP 検出／disallowedTools
    // ブラックリスト適用後）を SDKTaskStartedMessage.tools に含められる。
    // SDK クライアントはこのフィールドで AgentDefinition.tools / disallowedTools が
    // 確実に適用されたことを検証する。

    if (effectiveIsolation === 'worktree') {
      runLogger.log(
        `[SubagentRun] startup.start agentId=${agentId} taskId=${taskId} sessionId=${rootSessionId} stage=worktree`,
      );
      failureStage = 'worktree_setup';
      worktreeStartedAt = Date.now();
      const configuredProjectRoot = context.config.getProjectRoot();
      const hookSystem = context.config.getHookSystem();

      // Hooks own their VCS/path semantics. Built-in Git worktrees must be
      // rooted at the canonical main checkout; otherwise spawning a child
      // while the parent is already inside a worktree creates a nested
      // `.qwen/worktrees` hierarchy under the linked checkout.
      // フックは VCS やパスの意味付けを自分で持つ。組み込みの Git worktree は正規のメイン
      // チェックアウトを根にしなければならない。さもないと、親が既に worktree 内にいるときに子を起動すると、
      // リンクされたチェックアウトの下に入れ子の `.qwen/worktrees` 階層ができてしまう。
      const usesCreateHook = hookSystem
        ? hasWorktreeCreateHook({
            getRegistry: () => hookSystem.getRegistry(),
          })
        : false;
      const projectRoot = await resolveAgentWorktreeProjectRoot(
        configuredProjectRoot,
        usesCreateHook,
      );

      // Best-effort stale worktree cleanup before creating a new one
      // 新しい worktree を作る前に、古い（24 時間以上前の）worktree をベストエフォートで掃除する。
      try {
        await cleanupStaleAgentWorktrees(
          new Date(Date.now() - 24 * 60 * 60 * 1000),
          projectRoot,
        );
      } catch {
        // Stale cleanup is best-effort; don't block agent execution.
        // 古い worktree の掃除はベストエフォート。エージェントの実行を妨げない。
      }

      const agentSlug = buildAgentWorktreeSlug(definition.name, agentId);

      // Try hook-based creation first, fall back to git worktree
      // まずフック（WorktreeCreate）での作成を試み、無ければ git worktree にフォールバックする。
      const hookAdapter = hookSystem
        ? {
            hasWorktreeCreateHook: () => usesCreateHook,
            executeWorktreeCreateHook: (name: string) =>
              executeWorktreeCreateHook(hookSystem, name),
          }
        : undefined;

      if (hookAdapter?.hasWorktreeCreateHook()) {
        try {
          const hookResult =
            await hookAdapter.executeWorktreeCreateHook(agentSlug);
          // Hook 管理创建过程，但返回目录仍不能绕过会话 owner 和切换事务。
          // 作成処理はフックが管理するが、返されたディレクトリでもセッションのオーナー確認と
          // 切り替えトランザクション（予約）を迂回してはならない。
          // 【補足】既に別セッションが所有している（または確認できない）worktree は使わずにエラーにする。
          await withWorktreeReservation(
            hookResult.worktreePath,
            async (reservation) => {
              const ownership = await inspectWorktreeOwnership(
                hookResult.worktreePath,
                rootSessionId,
                true,
                projectRoot,
              );
              if (ownership !== 'not-owned') {
                throw new Error(
                  `Cannot use agent worktree at ${hookResult.worktreePath}: ownership is present or cannot be verified.`,
                );
              }
              reservation.assertHeld();
            },
          );
          worktreeCreateResult = {
            worktreePath: hookResult.worktreePath,
            worktreeBranch: undefined,
            headCommit: '',
            gitRoot: projectRoot,
          };
          runLogger.debug(
            `Created hook-based agent worktree at: ${hookResult.worktreePath}`,
          );
        } catch (e: unknown) {
          throw new Error(
            `WorktreeCreate hook failed for agent "${agentSlug}": ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      } else {
        worktreeCreateResult = await createAgentWorktree(
          agentSlug,
          projectRoot,
          {
            ...context.config.getWorktreeCreationSettings(),
            // Keep the child directory rooted at the canonical repository, but
            // resolve `head` from the parent's active checkout. These are
            // separate concerns: a parent already inside a worktree may have a
            // different HEAD that the child is expected to inherit.
            // 子のディレクトリは正規のリポジトリを根にしつつ、`head` は親の現在のチェックアウトから
            // 解決する。この 2 つは別の関心事: 既に worktree 内にいる親は異なる HEAD を持つことがあり、
            // 子はそれを引き継ぐことが期待される。
            fromCwd: getCwd(),
          },
        );
      }

      worktreeInfo = {
        name: agentSlug,
        path: worktreeCreateResult.worktreePath,
        baseSha: worktreeCreateResult.headCommit,
      };
      context.config.getWorkspaceContext().addDirectory(worktreeInfo.path);

      // Worktree-isolated agents automatically use 'acceptEdits' permission mode.
      // Since the agent operates in an isolated copy of the repo, file edits and
      // shell commands are safe — the main working tree is never touched.
      // This avoids per-tool permission prompts that defeat the purpose of parallel execution.
      // worktree で隔離されたエージェントは自動的に 'acceptEdits' パーミッションモードを使う。
      // リポジトリの隔離コピーで動くため、ファイル編集やシェルコマンドは安全（メインの作業ツリーには触れない）。
      // これにより、並列実行の意味を失わせるツールごとの確認プロンプトを避ける。
      if (
        !definition.permissionMode ||
        definition.permissionMode === 'default'
      ) {
        definition = { ...definition, permissionMode: 'acceptEdits' };
      }
      worktreeDurationMs = Date.now() - worktreeStartedAt;
      runLogger.log(
        `[SubagentRun] startup.finish agentId=${agentId} taskId=${taskId} sessionId=${rootSessionId} stage=worktree durationMs=${worktreeDurationMs}`,
      );
      failureStage = 'runtime_setup';
    }

    // 【補足】実効作業ディレクトリ: 明示上書き → worktree のパス → 現在の cwd の順。
    // worktree が独自ブランチを作っていない場合は、現在の git ブランチを最大 2 秒でバックグラウンド観測し、
    // メタデータ（gitBranchObservation）に記録する。`void` は Promise を意図的に待たないことを示す。
    // AbortSignal.any([...]) はいずれかが中断されたら中断される合成シグナル。
    const effectiveWorkingDirectory =
      cwdOverride ?? worktreeInfo?.path ?? getCwd();
    const transcriptGitBranch = worktreeCreateResult?.worktreeBranch;
    if (!transcriptGitBranch && !signal.aborted) {
      const signalForBranch = AbortSignal.any([
        signal,
        branchController.signal,
      ]);
      const deadline = Date.now() + 2_000;
      void resolveGitRepositoryLayout(effectiveWorkingDirectory, {
        signal: signalForBranch,
        timeoutMs: 2_000,
      })
        .then((layout) =>
          layout && !signalForBranch.aborted
            ? readGitHead(layout, {
                signal: signalForBranch,
                timeoutMs: Math.max(0, deadline - Date.now()),
              })
            : null,
        )
        .then((head) => {
          if (branchObservationFrozen || signal.aborted) return;
          const branch = head?.branch;
          if (branch) {
            branchObservation = {
              branch,
              cwd: effectiveWorkingDirectory,
              observedAt: new Date().toISOString(),
            };
          }
        })
        .catch(() => {
          // Optional metadata must never fail startup or produce an unhandled rejection.
          // 任意のメタデータ取得で起動を失敗させたり、未処理の Promise 拒否（unhandled rejection）を起こしてはならない。
        });
    }
    const worktreeBranch = worktreeInfo ? transcriptGitBranch : undefined;
    const promptId = context.promptId;
    // 【補足】セッション永続化が有効なら、サイドチェーン・トランスクリプト書き込み器を作り、
    // メタデータ（エージェント種別・説明・worktree 情報など）を書き出し、タスク記録を更新する。
    // ファイルアクセス拒否（権限不足など）の場合だけは警告して劣化モード（トランスクリプトなし）で続行し、
    // それ以外のエラーは再送出して起動失敗にする。
    if (sessionPersistence) {
      try {
        transcriptWriter = await runStartupStage('transcript_writer', () =>
          createSubagentTranscriptRecorder(
            context.config,
            agentId,
            taskId,
            markTranscriptUnavailable,
            {
              cwd: effectiveWorkingDirectory,
              gitBranch: transcriptGitBranch,
            },
          ),
        );
        transcriptPath = getSubagentTranscriptPath(
          artifactContext,
          context.config.getSessionId(),
          agentId,
        );

        runLogger.log(
          `[SubagentRun] transcript agentId=${agentId} taskId=${taskId} sessionId=${context.config.getSessionId()} transcriptPath=${transcriptPath}`,
        );

        const metadata: SubagentMetadata = {
          agentType: definition.name,
          ...(parentToolUseId ? { toolUseId: parentToolUseId } : {}),
          description,
          invocationName,
          teamName,
          isolation: effectiveIsolation,
          worktreePath: worktreeInfo?.path,
          worktreeBranch,
          color: definition.color,
        };
        await runStartupStage('transcript_metadata', () =>
          writeSubagentMetadata(context.config, agentId, metadata),
        );
        initialMetadata = metadata;
      } catch (error) {
        if (!isFileAccessDeniedError(error)) {
          throw error;
        }
        warnFileAccessDegraded(
          'SubagentRun',
          'setup',
          getSubagentTranscriptDir(
            artifactContext,
            context.config.getSessionId(),
          ),
          error,
          `agentId=${agentId}`,
          `taskId=${taskId}`,
        );
        await transcriptWriter?.close();
        transcriptWriter = undefined;
        markTranscriptUnavailable();
      }

      await runStartupStage('task_record', () =>
        updateAgentTaskRecord(
          artifactContext,
          context.config.getSessionId(),
          taskId,
          {
            transcriptPath,
            worktreePath: worktreeInfo?.path,
          },
        ),
      );
    }

    // 【補足】エージェントチームのチームメイトとして動く場合は、チーム用ツール（SendMessage 等）を追加する。
    const isTeammate =
      taskType === IN_PROCESS_TEAMMATE_TASK_TYPE && Boolean(teamName);
    const teammateName = invocationName?.trim() || definition.name;
    const effectiveAdditionalTools = isTeammate
      ? [
          ...(additionalTools ?? []),
          ...createAgentTeamTools({
            config: context.config,
            teamName,
            senderName: teammateName,
          }),
        ]
      : additionalTools;

    // 【補足】サブエージェント専用のツールレジストリと AgentLoopContext（schedulerContext）を構築する
    // （agent-setup.ts）。onCompletedToolCall で、ツール完了ごとに進捗表示（tracker）を更新する。
    registries = await runStartupStage('registries', () =>
      buildSubagentRegistries(definition, context, promptId, {
        agentId,
        parentToolUseId,
        additionalTools: effectiveAdditionalTools,
        toolConstraints,
        isBackground: runInBackground,
        isTeammate,
        subscribeMcpProgress,
        internalExecutionOwner,
        onCompletedToolCall: (toolCall) => {
          const display = getCompletedToolDisplay(toolCall, {
            targetDir: context.config.getTargetDir(),
          });
          tracker.updateToolDisplay({
            toolUseId: toolCall.request.callId,
            status: mapCompletedToolCallStatus(toolCall.status),
            displayName: display.displayName,
            description: display.description,
          });
        },
      }),
    );

    if (emitSdkTaskStarted && parentToolUseId) {
      // Snapshot the effective tool list AFTER tools/disallowedTools/MCP
      // discovery have been applied. SDK consumers rely on this for
      // deterministic verification of AgentDefinition.tools / disallowedTools.
      // tools/disallowedTools/MCP 検出が適用された「後」の実効ツール一覧をスナップショットする。
      // SDK 利用側はこれを使って AgentDefinition.tools / disallowedTools を確実に検証する。
      const effectiveTools = registries.toolRegistry.getAllToolNames();
      enqueueSubagentSdkEvent(
        rootSessionId,
        createTaskStartedEvent({
          sessionId: rootSessionId,
          taskId,
          toolUseId: parentToolUseId,
          description,
          taskType,
          subagentType: definition.name,
          prompt: typeof queryText === 'string' ? queryText : undefined,
          tools: effectiveTools,
        }),
      );
    }

    // 【補足】子のレジストリ内の Agent ツールに対して、fork 由来であること（クエリ発生源）や
    // チームメイト文脈であることを設定する。型アサーションでオプショナルなメソッドとして扱い、
    // `?.()` で「メソッドがあれば呼ぶ」ようにしている。
    if (isForkPath) {
      const childAgentTool = registries.toolRegistry.getTool(
        AGENT_TOOL_NAME,
      ) as { setQuerySource?: (source: string) => void } | undefined;
      childAgentTool?.setQuerySource?.(FORK_QUERY_SOURCE);
    }

    if (isTeammate) {
      const childAgentTool = registries.toolRegistry.getTool(
        AGENT_TOOL_NAME,
      ) as { setTeammateContext?: () => void } | undefined;
      childAgentTool?.setTeammateContext?.();
    }

    const model =
      resolvedModel ??
      (await resolveAgentModel(
        context,
        definition,
        modelOverride,
        parentModel,
      ));
    // 【補足】親と同じモデルを使う場合のみ、親のモデル解決結果（modelResolution）を再利用する。
    const parentSelection =
      parentSnapshot?.model === model
        ? parentSnapshot.modelResolution
        : undefined;
    const agentExecutionContext = {
      agentId,
      agentType: definition.name,
      agentName: invocationName?.trim() || definition.name,
      teamName,
    };
    const startupRegistries = registries;
    const baseSystemPrompt = await runStartupStage('system_prompt', () =>
      buildSubagentSystemPrompt(
        definition,
        startupRegistries.toolRegistry,
        context,
        model,
      ),
    );
    const systemPrompt = isTeammate
      ? appendSystemPromptText(
          baseSystemPrompt,
          TEAMMATE_SYSTEM_PROMPT_ADDENDUM,
          '\n',
        )
      : baseSystemPrompt;

    // 【補足】fork パスは親の会話を引き継ぐため独自の初期入力を作らない（下で fork 用プロンプトを作る）。
    // チームメイトの初回は、プロンプトの後ろにチーム文脈のリマインダーをテキストブロックとして追加する。
    const subagentRequest = isForkPath
      ? undefined
      : await runStartupStage('request', () =>
          buildSubagentRequest({
            definition,
            context,
            skillContext: startupRegistries.schedulerContext,
            agentArgs,
            worktreeInfo,
            cwdOverride,
            businessId: parentBusinessInfo?.id,
            signal,
          }),
        );
    if (isTeammate && includeTeammateContext && subagentRequest) {
      subagentRequest.prompt = [
        ...(typeof subagentRequest.prompt === 'string'
          ? [{ type: 'text' as const, text: subagentRequest.prompt }]
          : subagentRequest.prompt),
        {
          type: 'text',
          text: buildTeammateContextReminder({
            teammateName,
            teamName: teamName!,
            context,
          }),
        },
      ];
    }

    // 【補足】SubagentStart フックを発火する。フックが返した additionalContext は下で添付として
    // サブエージェントの次のモデルリクエストに渡される。
    const hookSystem = context.config.getHookSystem();
    const hookCustomContext = snapshotCustomContext(customContext);
    const startHookOutput = hookSystem
      ? await runStartupStage('start_hook', () => {
          const fireStartHook = () =>
            hookSystem.fireSubagentStartEvent(
              agentId,
              definition.name,
              undefined,
              model,
            );
          return hookCustomContext
            ? customContextContext.run(hookCustomContext, fireStartHook)
            : fireStartHook();
        })
      : undefined;

    // Every tool-enabled local agent needs an independent attachment channel.
    // This includes fork-backed Agent invocations and /subtask: they execute
    // through a child schema registry and therefore can produce hook
    // feedback that must reach their own next model request.
    // ツールを使えるローカルエージェントはすべて独立した添付チャネルを必要とする。
    // fork ベースの Agent 呼び出しや /subtask も含む: これらは子のスキーマレジストリを通じて実行されるため、
    // 自分自身の次のモデルリクエストに届けるべきフックのフィードバックを生じうる。
    const attachmentCtx = createAttachmentContext(
      effectiveWorkingDirectory,
      agentId,
      { isMainAgent: false, config: context.config },
    );

    const startHookContext = startHookOutput?.getAdditionalContext();
    if (startHookContext && attachmentCtx) {
      attachmentCtx.pendingHookOutputs.push({
        hookEventName: HookEventName.SubagentStart,
        output: truncateHookOutput(startHookContext),
        sourceType: 'additionalContext',
      });
    }
    // SubagentStart "cannot block" per docs — only consume additionalContext above.
    // ドキュメント上 SubagentStart は「ブロックできない」— 上の additionalContext を使うだけ。

    // Create a hook coordinator that fires SubagentStop (instead of Stop)
    // inside the query loop, enabling blocking semantics identical to the
    // main agent's Stop hook.
    // クエリループ内で（Stop の代わりに）SubagentStop を発火するフックコーディネーターを作る。
    // これにより、メインエージェントの Stop フックと同じブロッキングの意味論が使える
    // （フックが終了を阻止して処理を続けさせられる）。
    const baseSubagentHookCoordinator = hookSystem
      ? new SubagentHookCoordinator(
          hookSystem,
          agentId,
          definition.name,
          () => transcriptPath,
          model,
        )
      : undefined;
    const subagentHookCoordinator = isTeammate
      ? (teammateHookCoordinator = createAgentTeamHookCoordinator(
          baseSubagentHookCoordinator,
          {
            teamName: teamName!,
            memberName: teammateName,
            businessInfo: parentBusinessInfo,
            hookSystem,
          },
        ))
      : baseSubagentHookCoordinator;

    if (definition.hooks && hookSystem) {
      registerFrontmatterHooks(hookSystem, agentId, definition.hooks, true);
    }


    const inProgressToolUseIds = new Set<string>();

    // 【補足】クエリループからの各イベントを処理するコールバック:
    //   1. 呼び出し元のコールバックと進捗トラッカーへ渡す
    //   2. 永続メッセージ（assistant/user/system）はタスクレジストリに追記（実行中ツール ID と共に）
    //   3. SDK 側イベントが有効なら、子のメッセージ・ストリームを SDK キューへ転送し（チームメイトは除く）、
    //      ツール使用があれば task_progress を送る
    const onEvent = (event: QueryEvent) => {
      onQueryEvent?.(event);
      tracker.handleQueryEvent(event);

      if (
        event.type === 'assistant' ||
        event.type === 'user' ||
        event.type === 'system'
      ) {
        updateInProgressToolUseIds(event, inProgressToolUseIds);
        context.taskRegistry?.appendMessage(registryTaskId, event, [
          ...inProgressToolUseIds,
        ]);
      }

      if (emitSdkSideEvents && parentToolUseId) {
        if (
          !isTeammate &&
          (event.type === 'assistant' ||
            event.type === 'user' ||
            event.type === 'stream_event')
        ) {
          enqueueSubagentSdkEvent(rootSessionId, event);
        }

        if (
          updateTaskProgressState(taskProgress, event, context.toolRegistry)
        ) {
          enqueueSubagentSdkEvent(
            rootSessionId,
            createTaskProgressEvent({
              sessionId: rootSessionId,
              taskId,
              toolUseId: parentToolUseId,
              description: taskProgress.lastToolDescription ?? description,
              lastToolName: taskProgress.lastToolName,
              subagentType: definition.name,
              usage: {
                total_tokens: taskProgress.totalTokens,
                tool_uses: taskProgress.toolUses,
                duration_ms: Date.now() - taskProgress.startedAt,
              },
            }),
          );
        }
      }
    };
    // 【補足】定義に最大実行時間があれば AbortSignal.timeout() でタイムアウト用シグナルを作り、
    // 呼び出し元の中断シグナルと合成する。終了理由の判定でタイムアウトか通常の中断かを区別するため、
    // timeoutSignal は別に保持しておく（mapTerminalReasonToAgentTerminateMode 参照）。
    const maxTimeMinutes = definition.runConfig?.maxTimeMinutes;

    const timeoutSignal =
      maxTimeMinutes != null
        ? AbortSignal.timeout(maxTimeMinutes * 60 * 1000)
        : undefined;
    const combinedSignal = timeoutSignal
      ? AbortSignal.any([signal, timeoutSignal])
      : signal;

    try {
      queryLoopStarted = finalResult === null;
      if (queryLoopStarted) {
        runLogger.log(
          `[SubagentRun] startup.ready agentId=${agentId} taskId=${taskId} sessionId=${rootSessionId} durationMs=${Date.now() - startTime}`,
        );
        failureStage = 'query_loop';
      }
      // 【補足】ここで実際にエージェントを実行する。3 通りに分岐する:
      //   (a) finalResult が既に確定している → 実行せずその値を使う
      //   (b) fork パス → 親の会話・システムプロンプト・ツールスキーマを再利用して runForkedAgent()
      //   (c) 通常パス → 独立したコンテキストで runSubagent()
      // いずれも runWithCwdOverride（作業ディレクトリの上書き）と runWithAgentContext（エージェント情報の
      // 非同期コンテキスト）の中で実行される。
      const result =
        finalResult !== null
          ? {
              textContent: finalResult,
              messages: [] as Message[],
              totalUsage: undefined,
            }
          : isForkPath
            ? await runWithCwdOverride(effectiveWorkingDirectory, () =>
                runWithAgentContext(agentExecutionContext, async () => {
                  const parentMessages =
                    context.getConversationMessages?.() ?? [];
                  const parentSystemPrompt =
                    parentSnapshot?.systemPrompt ??
                    context.getSystemPrompt?.() ??
                    systemPrompt;
                  const parentToolSchemas = parentSnapshot
                    ? parentSnapshot.toolSchemas
                    : context.getParentToolSchemas?.();
                  // 复用 parent 的模型解析结果（含 generation / contextWindow）
                  // 的前提就是本 agent 钉在 parent 模型上——这正是
                  // pinToParentModel 的定义，无需再拿 model 字符串去和
                  // getModel()/getActiveModel() 比一遍。
                  // 親のモデル解決結果（generation / contextWindow を含む）を再利用する前提は、
                  // このエージェントが親のモデルに固定されていること。これはまさに pinToParentModel の
                  // 定義なので、model 文字列を getModel()/getActiveModel() と改めて比較する必要はない。
                  const useParentResolvedModel =
                    parentSnapshot != null &&
                    definition.pinToParentModel === true;
                  const forkModel = useParentResolvedModel
                    ? parentSnapshot.model
                    : model;
                  // A cache-safe snapshot can only be replayed verbatim to the
                  // model it was projected for. Rebuild cross-model forks from
                  // runtime history so provider-specific reasoning is removed.
                  // キャッシュ安全なスナップショットは、それを投影した対象のモデルにしかそのまま再送できない。
                  // モデルをまたぐ fork はランタイム履歴から作り直し、プロバイダー固有の推論情報を取り除く。
                  const replaysParentSnapshot =
                    parentSnapshot?.model === forkModel;
                  const forkContextMsgs = replaysParentSnapshot
                    ? completeForkContextMessages(
                        parentSnapshot.forkContextMessages,
                      )
                    : buildForkContextMessages(
                        parentMessages,
                        context.config
                          .getMemoryContextManager?.()
                          ?.getUserContext(),
                        buildModelProjectionOptions(context.config, forkModel),
                      );
                  const forkSchemaRegistry = wrapWithParentToolSchemas(
                    parentToolSchemas,
                    context.config,
                    registries!.toolRegistry,
                  );

                  const inputQuery: unknown = agentArgs['query'];
                  const callerQuery =
                    typeof inputQuery === 'string'
                      ? inputQuery
                      : DEFAULT_QUERY_STRING;
                  let forkPrompt = buildForkDirectivePrompt(callerQuery);
                  if (worktreeInfo) {
                    const parentCwd = context.config.getProjectRoot();
                    const worktreeNotice = buildWorktreeNotice(
                      parentCwd,
                      worktreeInfo.path,
                    );
                    forkPrompt = `${forkPrompt}\n\n${worktreeNotice}`;
                  }

                  // A cache-safe prefix excludes tools completed after that request.
                  // Older/custom snapshots without a baseline must not inherit live state.
                  // キャッシュ安全な接頭辞には、そのリクエスト以降に完了したツールは含まれない。
                  // 基準（baseline）を持たない古い／独自のスナップショットは、生きた状態を継承してはならない。
                  // 【補足】ファイル読み込み状態はクローンして渡し、子の変更が親に波及しないようにする。
                  const inheritedReadState = parentSnapshot
                    ? parentSnapshot.fileReadState
                    : context.fileReadState;
                  if (inheritedReadState)
                    attachmentCtx.fileReadState =
                      cloneFileStateCache(inheritedReadState);
                  return runForkedAgent({
                    config: context.config,
                    parentSelection: useParentResolvedModel
                      ? parentSnapshot.modelResolution
                      : parentSelection,
                    prompt: forkPrompt,
                    sessionId: context.config.getSessionId(),
                    model:
                      !parentSnapshot &&
                      readAgentSelectionDefaults(
                        context.config,
                        { agentId, agentType: definition.name },
                        'fork',
                      )
                        ? undefined
                        : forkModel,
                    promptId,
                    systemPrompt: parentSystemPrompt,
                    forkContextMessages: forkContextMsgs,
                    contextAttachmentMessages: replaysParentSnapshot
                      ? parentSnapshot.contextAttachmentMessages
                      : parentMessages.filter(isContextAttachmentMessage),
                    forkLabel: 'agent-fork',
                    agentType: definition.name,
                    maxTurns,
                    signal: combinedSignal,
                    onEvent,
                    toolRegistry: forkSchemaRegistry,
                    toolExecutor: context.config.getToolExecutor(),
                    agentContext: registries!.schedulerContext,
                    attachmentCtx,
                    transcriptWriter,
                    transcriptAgentId: agentId,
                    parentToolUseId,
                    parentRequestSetId,
                    parentBusinessInfo,
                    customContext,
                    onCompleted: (completion) => {
                      subagentCredits = getForkCompletionBilling(completion).credits;
                    },
                    // 【補足】親モデルに固定されている場合は、生成設定・コンテキストウィンドウ・最大出力トークン・
                    // 思考予算・推論強度まで親と同一にし、プロンプトキャッシュを共有しやすくする。
                    ...(useParentResolvedModel
                      ? {
                          generation: parentSnapshot.generation,
                          contextWindow: parentSnapshot.contextWindow,
                          maxOutputTokens: parentSnapshot.maxOutputTokens,
                          thinkingBudget: parentSnapshot.thinkingBudget,
                          reasoningEffort: parentSnapshot.reasoningEffort,
                        }
                      : {}),
                    workdirs: context.config
                      .getWorkspaceContext()
                      .getDirectories(),
                  });
                }),
              )
            : await runWithCwdOverride(effectiveWorkingDirectory, () =>
                runWithAgentContext(agentExecutionContext, () =>
                  runSubagent({
                    definition,
                    querySelection,
                    agentId,
                    prompt: subagentRequest!.prompt,
                    // 【補足】再開時は、過去の会話履歴の後ろに今回の文脈メッセージを続ける。
                    // `!`（non-null assertion）は、通常パスでは subagentRequest が必ず存在することを前提にしている。
                    contextMessages: resumeState
                      ? [
                          ...resumeState.messages,
                          ...subagentRequest!.contextMessages,
                        ]
                      : subagentRequest!.contextMessages,
                    model,
                    parentSelection,
                    promptId,
                    systemPrompt,
                    context,
                    toolRegistry: registries!.toolRegistry,
                    toolExecutor: context.config.getToolExecutor(),
                    schedulerContext: registries!.schedulerContext,
                    forkContext: registries!.forkContext,
                    maxTurns,
                    signal: combinedSignal,
                    onEvent,
                    sessionId: context.config.getSessionId(),
                    parentToolUseId,
                    transcriptWriter,
                    resumeLeafUuid: resumeState?.transcriptLeafUuid,
                    parentRequestSetId,
                    parentBusinessInfo,
                    customContext,
                    attachmentCtx,
                    hookCoordinator: subagentHookCoordinator,
                  }),
                ),
              );

      context.taskRegistry?.flushMessages(registryTaskId);

      // 【補足】ここから結果の解釈。中断されていれば中断エラーを投げて下の catch で ABORTED にする。
      // そうでなければ:
      //   - クエリループの終了理由から AgentTerminateMode を求める（タイムアウト/中断/エラー/最大ターン）
      //   - finalResult: タイムアウト・中断なら定型文、それ以外は最後のアシスタントテキスト（無ければ定型文）
      //   - 特別な終了理由が無ければ、使用量とメッセージがあれば GOAL（目標達成）、無ければ ERROR
      //   - 最後のアシスタントメッセージが API エラーなら apiError に記録する

      if (combinedSignal.aborted) {
        throw createUserAbortError();
      }

      if ('credits' in result && typeof result.credits === 'number') {
        subagentCredits = result.credits;
      }
      terminal =
        'terminal' in result
          ? (result as { terminal?: Terminal }).terminal
          : undefined;
      if (isTeammate) {
        teammateIdleSummary = deriveTeammateIdleSummary(result.messages);
      }
      const terminalTerminateReason = mapTerminalReasonToAgentTerminateMode(
        terminal?.reason,
        signal,
        timeoutSignal,
      );
      finalResult =
        terminalTerminateReason === AgentTerminateMode.TIMEOUT
          ? 'Agent timed out.'
          : terminalTerminateReason === AgentTerminateMode.ABORTED
            ? 'Operation cancelled by user'
            : extractLastAssistantText(result.messages) ||
              'Agent execution completed.';
      terminateReason =
        terminalTerminateReason ??
        (result.totalUsage && result.messages.length > 0
          ? AgentTerminateMode.GOAL
          : AgentTerminateMode.ERROR);
      const usage = result.totalUsage;
      totalTokens = countUsageTotalTokens(usage);
      toolCalls = countToolUseBlocks(result.messages);
      if (
        finalResult === 'Agent execution completed.' &&
        result.messages.length === 0
      ) {
        terminateReason = AgentTerminateMode.ERROR;
      }
      if (
        terminal?.reason === 'error' &&
        result.messages.findLast((message) => message.type === 'assistant')
          ?.isApiErrorMessage === true
      ) {
        apiError = terminal.error?.message ?? finalResult;
      }

      runLogger.log(
        `[SubagentRun] finish agentId=${agentId} taskId=${taskId} sessionId=${context.config.getSessionId()} terminateReason=${terminateReason} transcriptPath=${transcriptPath ?? ''} worktreePath=${worktreeInfo?.path ?? ''}`,
      );
    } catch (error) {
      // 【補足】`??=` は左辺が null/undefined のときだけ代入する（最初に失敗した段階を保持）。
      // AbortError のうち、タイムアウト側だけが中断されていれば TIMEOUT、それ以外の中断は ABORTED。
      // 中断以外のエラーは再送出して外側の catch（失敗記録・通知）へ回す。
      recordedFailureStage ??= failureStage;
      runLogger.error(
        `[SubagentRun] error agentId=${agentId} taskId=${taskId} sessionId=${context.config.getSessionId()} parentToolUseId=${parentToolUseId ?? ''}`,
        error,
      );
      if (
        error instanceof Error &&
        error.name === 'AbortError' &&
        timeoutSignal?.aborted &&
        !signal.aborted
      ) {
        terminateReason = AgentTerminateMode.TIMEOUT;
        finalResult = 'Agent timed out.';
      } else if (error instanceof Error && error.name === 'AbortError') {
        terminateReason = AgentTerminateMode.ABORTED;
      } else {
        throw error;
      }
    } finally {
      freezeBranchObservation();
      if (initialMetadata && branchObservation) {
        try {
          await writeSubagentMetadata(context.config, agentId, {
            ...initialMetadata,
            gitBranchObservation: branchObservation,
          });
        } catch {
          runLogger.warn(
            `[SubagentRun] could not persist branch observation agentId=${agentId}`,
          );
        }
      }
      failureStage = 'cleanup';
      // AbortSignal.timeout() is self-cleaning; no manual clearTimeout needed.
      // AbortSignal.timeout() は自動で後始末されるので、手動の clearTimeout は不要。
      teammateHookCoordinator?.dispose();

      // SubagentStop hook is now fired inside the query loop by
      // SubagentHookCoordinator (via hookCoordinator.fireAfter), which
      // enables proper blocking semantics (loop re-entry on block).
      // Only frontmatter cleanup is needed here.
      // SubagentStop フックは今では SubagentHookCoordinator によりクエリループ内で
      // （hookCoordinator.fireAfter 経由で）発火され、正しいブロッキングの意味論
      // （ブロック時はループに再突入）を実現している。ここではフロントマターのフック解除だけが必要。
      if (hookSystem) {
        clearFrontmatterHooks(hookSystem, agentId);
      }
      if (isForkPath) {
        context.config
          .getSkillManager?.()
          ?.clearInvokedSkillsForAgent?.(agentId);
      }

      registries?.toolRegistry.dispose();

      // 【補足】このエージェントが起動したシェル（バックグラウンドプロセス等）を止める。
      // ただしチームメイトが 1 ターンを正常に終えて待機（idle）に入るだけなら止めず、
      // 「シェルが残っていないか」だけを確認する。シェルが解放され、worktree に変更が無ければ worktree を削除する。
      const teammateIdle =
        taskType === IN_PROCESS_TEAMMATE_TASK_TYPE &&
        preserveTaskOnTeammateIdle &&
        terminateReason === AgentTerminateMode.GOAL;
      const shellsReleased = teammateIdle
        ? !worktreeInfo ||
          ExecutionLifecycleService.shellIdsForAgent(rootSessionId, agentId)
            .length === 0
        : await ExecutionLifecycleService.stopShellsForAgent(
            rootSessionId,
            agentId,
          );
      if (shellsReleased && worktreeInfo && worktreeCreateResult) {
        try {
          const hasChanges = await hasWorktreeChanges(
            worktreeInfo.path,
            worktreeInfo.baseSha,
          );
          if (!hasChanges) {
            const hookSystem = context.config.getHookSystem();
            // Try hook-based removal first, fall back to git
            // まずフック（WorktreeRemove）での削除を試み、無ければ git にフォールバックする。
            // 【補足】フック削除前にも予約を取り、所有者確認と「変更が無いこと」の再確認を行う（作成時と同じ安全策）。
            const hookRemoveAdapter = hookSystem
              ? {
                  hasWorktreeRemoveHook: () =>
                    hasWorktreeRemoveHook({
                      getRegistry: () => hookSystem.getRegistry(),
                    }),
                  executeWorktreeRemoveHook: (wtPath: string) =>
                    executeWorktreeRemoveHook(hookSystem, wtPath),
                }
              : undefined;

            if (hookRemoveAdapter?.hasWorktreeRemoveHook()) {
              const { path: worktreePath, baseSha } = worktreeInfo;
              const gitRoot = worktreeCreateResult.gitRoot;
              const removed = await withWorktreeReservation(
                worktreeInfo.path,
                async (reservation) => {
                  const ownership = await inspectWorktreeOwnership(
                    worktreePath,
                    rootSessionId,
                    true,
                    gitRoot,
                  );
                  if (ownership !== 'not-owned') return false;
                  if (await hasWorktreeChanges(worktreePath, baseSha)) {
                    return false;
                  }
                  reservation.assertHeld();
                  return hookRemoveAdapter.executeWorktreeRemoveHook(
                    worktreePath,
                  );
                },
              );
              if (removed) {
                worktreeInfo = undefined;
              } else {
                // owner 不可验证或 Hook 未删除时，保留路径供调用方继续处理。
                // 所有者を確認できない、またはフックが削除しなかった場合は、呼び出し元が後で処理できるようパスを残す。
                runLogger.warn(
                  `Agent worktree cleanup was refused or its remove hook did not complete; preserving ${worktreeInfo.path}.`,
                );
              }
            } else {
              const removed = await removeAgentWorktree(
                worktreeCreateResult.worktreePath,
                worktreeCreateResult.worktreeBranch,
                worktreeCreateResult.gitRoot,
                { baseSha: worktreeInfo.baseSha },
              );
              if (removed) {
                worktreeInfo = undefined;
              } else {
                // Match the hook path: if removal failed, keep the resource in
                // the Agent result/task record so a caller can recover it.
                // フック経路と揃える: 削除に失敗したら、呼び出し元が回収できるよう、
                // そのリソースを Agent の結果／タスク記録に残しておく。
                runLogger.warn(
                  `Failed to remove agent worktree ${worktreeInfo.path}; preserving it.`,
                );
              }
            }
          }
        } catch {
          // Keep best-effort cleanup semantics.
          // 後始末はベストエフォートの意味論を保つ（失敗しても結果は返す）。
        }
      }

      await transcriptWriter?.close();
    }

    // 【補足】ここから結果の受け渡し（delivery）段階。中断ならキャンセル表示・停止通知の後に中断エラーを投げる。
    failureStage = 'delivery';
    if (terminateReason === AgentTerminateMode.ABORTED) {
      updateOutput?.(tracker.makeProgress('cancelled'));
      emitTaskNotification('stopped');
      throw createUserAbortError();
    }

    const terminationDetails: AgentTerminationDetails | undefined =
      terminateReason === AgentTerminateMode.MAX_TURNS
        ? { maxTurns }
        : undefined;
    const terminationNotice = terminationDetails?.maxTurns
      ? formatMaxTurnsReachedNotice(terminationDetails.maxTurns)
      : undefined;
    // A turn-limited partial result is still a normal tool delivery. Hard
    // failures preserve their content but enter the tool failure lifecycle.
    // ターン数上限で途中までの結果は、通常のツール結果として渡す。深刻な失敗は内容を保ったまま、
    // ツール失敗のライフサイクル（isError: true）に入る。
    const isFailure =
      terminateReason === AgentTerminateMode.ERROR ||
      terminateReason === AgentTerminateMode.TIMEOUT ||
      terminateReason === AgentTerminateMode.ERROR_NO_COMPLETE_TASK_CALL;
    const progress = tracker.makeProgress(isFailure ? 'error' : 'completed', {
      result: finalResult ?? undefined,
      terminateReason,
      terminationDetails,
    });
    if (progress) {
      updateOutput?.(progress);
    }

    // 【補足】親モデルに返すテキストを組み立てる。最大ターン到達なら通知文＋部分結果、
    // 失敗なら「タスクを完了しなかった（理由）」＋エラーメッセージ＋結果本文を空行区切りで連結する。
    const resultContent = finalResult ?? 'No result.';
    let modelResultContent = resultContent;
    if (terminationNotice) {
      modelResultContent = `${terminationNotice}\n\nPartial result:\n${resultContent}`;
    } else if (isFailure) {
      const failureMessage = terminal?.error?.message;
      const parts = [`Agent did not complete its task (${terminateReason}).`];
      if (failureMessage && !resultContent.includes(failureMessage)) {
        parts.push(`Error: ${failureMessage}`);
      }
      if (resultContent) {
        parts.push(resultContent);
      }
      modelResultContent = parts.join('\n\n');
    }

    // 【補足】永続化が有効ならタスク記録を完了（または失敗）として確定する。チームメイトが正常に 1 ターンを
    // 終えた場合は、次の指示を待つためタスクを running のまま更新するだけにする。
    appendOutput?.(`Result: ${finalResult ?? 'No result.'}\n`);
    if (sessionPersistence) {
      const recordUpdate = {
        status:
          terminateReason === AgentTerminateMode.GOAL
            ? ('completed' as const)
            : ('failed' as const),
        summary: terminationNotice
          ? `Agent "${invocationSummary}" ${terminationNotice}`
          : `Agent "${invocationSummary}" finished`,
        result: finalResult ?? 'No result.',
        transcriptPath,
        outputPath,
        worktreePath: worktreeInfo?.path,
      };
      if (
        preserveTaskOnTeammateIdle &&
        terminateReason === AgentTerminateMode.GOAL
      ) {
        await updateAgentTaskRecord(
          artifactContext,
          context.config.getSessionId(),
          taskId,
          { ...recordUpdate, status: 'running' },
        );
      } else {
        await completeAgentTaskRecord(
          artifactContext,
          context.config.getSessionId(),
          taskId,
          recordUpdate,
        );
      }
    }
    if (isTeammate && teamName) {
      await updateAgentTeamMemberStatus({
        teamName,
        memberName: teammateName,
        status: 'idle',
      });
    }
    await flushTaskOutput(taskId);

    emitTaskNotification(
      terminateReason === AgentTerminateMode.GOAL ? 'completed' : 'failed',
    );

    captureExtensionResult();
    // 【補足】toolResult は親エージェントの LLM と UI に返すツール結果:
    //   llmContent: モデルに見せるテキスト、returnDisplay: UI 表示用、
    //   toolUseResult: 構造化された完了結果（SDK など向け）、data: タスク ID やパス等の付随情報。
    return {
      taskId,
      agentId,
      finalResult: finalResult ?? 'No result.',
      terminateReason,
      terminationDetails,
      ...(apiError ? { apiError } : {}),
      outputPath,
      transcriptPath,
      worktreePath: worktreeInfo?.path,
      worktreeBranch,
      totalTokens,
      toolCalls,
      durationMs: Date.now() - startTime,
      ...(teammateIdleSummary ? { teammateIdleSummary } : {}),
      toolResult: {
        llmContent: [{ text: modelResultContent }],
        ...(isFailure ? { isError: true } : {}),
        returnDisplay: progress ?? resultContent,
        toolUseResult: buildAgentToolCompletionResult({
          agentId,
          agentType: definition.name,
          content: modelResultContent,
          state:
            terminateReason === AgentTerminateMode.GOAL ? 'completed' : 'error',
          ...(apiError ? { apiError } : {}),
          terminateReason,
          terminationDetails,
          outputPath,
          transcriptPath,
          worktreePath: worktreeInfo?.path,
          worktreeBranch,
        }),
        data: {
          taskId,
          agentId,
          outputPath,
          transcriptPath,
          worktreePath: worktreeInfo?.path,
          worktreeBranch,
        },
      },
    };
  } catch (error) {
    // Startup or final delivery can fail outside the query loop’s cleanup.
    // 起動処理や最終的な受け渡しは、クエリループの後始末の外側で失敗しうる。
    // 【補足】そのためここでもシェル停止・タスク記録の失敗確定・チームメイト状態更新・SDK 通知を行い、
    // 最後にエラーを再送出して呼び出し元（subagent-tool.ts など）に伝える。
    await ExecutionLifecycleService.stopShellsForAgent(rootSessionId, agentId);
    freezeBranchObservation();
    if (failureStage === 'worktree_setup') {
      runLogger.warn(
        `[SubagentRun] startup.failed agentId=${agentId} taskId=${taskId} sessionId=${rootSessionId} stage=worktree durationMs=${Date.now() - (worktreeStartedAt ?? startTime)}`,
      );
    }
    appendOutput?.(
      `Error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    if (sessionPersistence) {
      await completeAgentTaskRecord(
        artifactContext,
        context.config.getSessionId(),
        taskId,
        {
          status:
            error instanceof Error && error.name === 'AbortError'
              ? 'cancelled'
              : 'failed',
          summary:
            error instanceof Error && error.name === 'AbortError'
              ? `Agent "${invocationSummary}" cancelled`
              : `Agent "${invocationSummary}" failed`,
          result: error instanceof Error ? error.message : String(error),
          transcriptPath,
          outputPath,
          worktreePath: worktreeInfo?.path,
        },
      );
    }
    if (taskType === IN_PROCESS_TEAMMATE_TASK_TYPE && teamName) {
      await updateAgentTeamMemberStatus({
        teamName,
        memberName: invocationName?.trim() || definition.name,
        status: 'stopped',
      });
    }
    await flushTaskOutput(taskId);
    emitTaskNotification(
      error instanceof Error && error.name === 'AbortError'
        ? 'stopped'
        : 'failed',
    );
    captureExtensionResult(error);
    throw error;
  }
}

// 【補足】worktree を作る基準となるプロジェクトルートを決める。WorktreeCreate フックを使う場合は
// フックに任せて設定値をそのまま使う。組み込み git worktree の場合は、親が worktree 内にいても
// 正規のメインチェックアウトを探して使う（入れ子の worktree を防ぐ）。探索失敗時は設定値にフォールバック。
export async function resolveAgentWorktreeProjectRoot(
  configuredProjectRoot: string,
  usesCreateHook: boolean,
): Promise<string> {
  if (usesCreateHook) {
    return configuredProjectRoot;
  }
  try {
    return (
      (await findProjectRootForWorktree(configuredProjectRoot)) ??
      configuredProjectRoot
    );
  } catch {
    return configuredProjectRoot;
  }
}
