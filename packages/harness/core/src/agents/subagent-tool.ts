/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { backgroundContinuationRegistry } from '../tasks/background-continuation-registry.js';
import { normalizePluginMarketplaceMetadata } from '@qwen-code/resource';

/**
 * @fileoverview Unified Agent tool — single entry point for all subagent execution.
 *
 * Single Agent tool pattern:
 *   - Registers as a single "Agent" tool in the ToolRegistry
 *   - Dispatches to specific agent types via the `subagent_type` parameter
 *   - Agent type descriptions are embedded in the tool's description
 *
 * Merges the logic previously split across SubagentTool, SubagentToolWrapper,
 * and LocalSubagentInvocation into a single class.
 *
 * 日本語
 * 統合 Agent ツール — すべてのサブエージェント実行の唯一の入口。
 *
 * 単一 Agent ツール方式:
 *   - ToolRegistry には「Agent」という 1 つのツールとして登録される
 *   - `subagent_type` パラメータで具体的なエージェント種別に振り分ける
 *   - エージェント種別の説明はツールの説明文に埋め込まれる
 *     【注意: 実装との差異】現在の buildAgentToolDescription() は、利用可能な種別を
 *     ツール説明ではなく `agent_listing_delta` の system-reminder で別途告知している（下の JSDoc 参照）。
 *
 * 以前は SubagentTool・SubagentToolWrapper・LocalSubagentInvocation に分かれていた
 * ロジックを 1 つのクラスに統合したもの。
 */

// 【補足】このファイルの役割: LLM が呼び出す「Agent」ツールの定義（AgentTool）と、
// 1 回の呼び出しを表す AgentInvocation の実装。
// - AgentTool: 入力スキーマ・説明文の生成、許可/禁止されたエージェント種別の管理、呼び出しの生成。
//   生成元: config/config.ts（メインセッション用に new AgentTool(...)）、workflows/workflow-agent-adapter.ts。
//   子エージェント用には agent-setup.ts の buildSubagentRegistries() が clone して設定を変える。
// - AgentInvocation: 種別解決・深さ／同時実行数のチェック・タスク登録・同期／バックグラウンド実行・
//   チームメイト起動・SDK イベント送出などを行い、最終的に run-agent.ts の runAgent() を呼ぶ。
// 実行経路の全体像は同ディレクトリの AGENTS.md「执行链」を参照。

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import {
  getBusinessInfoFromContext,
  snapshotCustomContext,
} from '../utils/sessionIdContext.js';
import {
  BaseDeclarativeTool,
  Kind,
  type ToolInvocation,
  type ToolResult,
  BaseToolInvocation,
  type ToolLiveOutput,
} from '../tools/tools.js';
import { type AgentLoopContext } from '../config/agent-loop-context.js';
import type { SubagentHookContext } from '../hooks/types.js';
import {
  PERMISSION_MODES,
  rulesForToolName,
  type PermissionMode,
} from '../permissions/manager/decision/index.js';
import {
  ENV_ENABLE_AGENT_SESSIONS,
  ENV_MAX_CONCURRENT_SUBAGENTS,
  ENV_MAX_SUBAGENT_SPAWN_DEPTH,
} from '../config/brand.js';
import { firstRule } from '../tools/tool-checkers/rule-precedence.js';
import { isAgentSessionsEnabled } from './agent-session-feature.js';
import type {
  AgentDefinition,
  AgentColor,
  AgentInputs,
  AgentTerminationDetails,
  LocalAgentDefinition,
  SubagentProgress,
} from './types.js';
import { AgentTerminateMode, formatMaxTurnsReachedNotice } from './types.js';
import { createAgentId } from '../utils/agentId.js';
import { sanitizeErrorMessage } from '../utils/agent-sanitization-utils.js';
import {
  resolveAgentModel,
  runAgent,
  toAgentResumeState,
  type AgentResumeState,
  type RunAgentParams,
} from './run-agent.js';
import { ProgressTracker } from './progressTracker.js';
import { GENERAL_PURPOSE_AGENT_NAME } from './builtin/general-purpose-agent.js';
import type { AgentRegistry } from './registry/agentRegistry.js';
import type {
  AgentListingEntry,
  AgentPolicyView,
} from './agent-policy-view.js';
import {
  AGENT_TOOL_NAME,
  collectAgentNamesFromToolSpecs,
  GREP_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  SEND_MESSAGE_TOOL_NAME,
  SHELL_TOOL_NAME,
} from '../tools/tool-names.js';
import {
  isForkSubagentEnabled,
  isInForkChild,
  FORK_AGENT,
  FORK_SUBAGENT_TYPE,
  FORK_QUERY_SOURCE,
  deriveForkName,
  truncateDirectiveLabel,
} from './fork-subagent.js';
import { getToolCallContext } from '../utils/toolCallContext.js';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import { buildTaskNotificationXml } from '../services/taskNotification.js';
import { enqueuePendingNotification } from '../services/messageQueueManager.js';
import {
  deleteAgentTaskRecord,
  registerAgentTask,
} from './agent-task-runtime.js';
import {
  flushTaskOutput,
  initTaskOutputAsSymlink,
} from '../utils/task/diskOutput.js';
import {
  getSubagentTranscriptPath,
  getSubagentArtifactContext,
  readSubagentTranscript,
} from '../services/subagent-transcript.js';
import type { ToolUseContext } from '../tools/tool-types.js';
import type { BusinessInfo } from '../qoder/business-info.js';
import {
  buildAgentToolBackgroundLaunchResult,
  buildAgentToolCompletionResult,
  buildAgentToolTeammateSpawnedResult,
} from './agent-tool-result.js';
import {
  enqueueBackgroundTasksChangedFromRegistry,
  createTaskStartedEvent,
  createTaskUpdatedEvent,
  enqueueSubagentSdkEvent,
} from './subagent-sdk-events.js';
import type { AgentUnifiedTask } from '../tasks/unified-task.js';
import {
  canSpawnSubagentAtDepth,
  getMaxConcurrentSubagents,
  getMaxSubagentSpawnDepth,
} from './subagent-limits.js';
import {
  IN_PROCESS_TEAMMATE_TASK_TYPE,
  isInProcessTeammateFeatureEnabled,
} from './teams/agent-teams-feature.js';
import {
  AgentTeamReservationError,
  readTeamInbox,
  removeAgentTeamMember,
  reserveAgentTeamMember,
  TEAM_LEAD_MEMBER_NAME,
  updateAgentTeamMemberStatus,
} from './teams/agent-team-runtime.js';
import { formatTeammateMessage } from './teams/agent-team-peer-message.js';
import {
  buildClaimedTaskPrompt,
  claimNextAvailableTask,
  releaseClaimedTask,
} from './teams/agent-team-task-coordination.js';
import {
  registerTeammateController,
  waitForTeammateControllerSignal,
} from './teams/agent-team-controller.js';
import { formatTeamMailboxMessages } from './teams/agent-team-hook-coordinator.js';
import { resolvePromptBundleForModel } from '../prompts/bundle-resolver.js';
import type { PromptBundle } from '../prompts/types.js';
import {
  deriveTeammateIdleSummary,
  publishTeammateIdleNotification,
} from './teams/agent-team-main-delivery.js';
import { runLogger } from '../utils/runLogger.js';

// ---------------------------------------------------------------------------
// Unified Agent tool input schema
// 統合 Agent ツールの入力スキーマ
// ---------------------------------------------------------------------------

// 【補足】LLM が Agent ツールを呼ぶときの引数。description（3〜5 語の短い説明）と prompt（タスク本文）が必須。
// subagent_type 省略時は general-purpose エージェント。mode はパーミッションモードの上書き、
// run_in_background はバックグラウンド実行、name はチームメイト名／実行名、isolation は worktree 隔離の指定。
export interface AgentToolParams {
  description: string;
  prompt: string;
  subagent_type?: string;
  mode?: PermissionMode | 'plan' | 'yolo';
  cwd?: string;
  run_in_background?: boolean;
  name?: string;
  team_name?: string;
  isolation?: 'default' | 'worktree';
}

// 【補足】LLM に提示する JSON Schema。`as const` はリテラル型として固定する指定
// （'string' を string 型でなく 'string' という値の型にする）。description 文字列は LLM へのプロンプトの一部なので変更しない。
const AGENT_TOOL_INPUT_SCHEMA = {
  type: 'object' as const,
  properties: {
    description: {
      type: 'string' as const,
      description: 'A short (3-5 word) description of the task',
    },
    prompt: {
      type: 'string' as const,
      description: 'The task for the agent to perform',
    },
    subagent_type: {
      type: 'string' as const,
      description: 'The type of specialized agent to use for this task',
    },
    mode: {
      type: 'string' as const,
      enum: [...PERMISSION_MODES, 'plan', 'yolo'],
      description:
        'Optional permission mode override for this agent invocation. Use plan to require plan approval. bypassPermissions/yolo is honored only in a trusted workspace when policy allows it.',
    },
    cwd: {
      type: 'string' as const,
      description:
        'Optional working directory override. Mutually exclusive with worktree isolation. If provided, the agent uses this as its working directory context.',
    },
    run_in_background: {
      type: 'boolean' as const,
      description:
        "Agents run in the background by default; you will be notified when one completes. Set to false only when your very next action depends on this agent's result and nothing else could usefully happen while it runs — otherwise leave it in the background so the user can hand you other work.",
    },
    name: {
      type: 'string' as const,
      description:
        'Optional stable runtime name for this agent invocation. Use this when the task needs an explicit label beyond the short description.',
    },
    team_name: {
      type: 'string' as const,
      description:
        'Deprecated and ignored. Named teammates always use the current session team.',
    },
    isolation: {
      type: 'string' as const,
      enum: ['default', 'worktree'],
      description:
        'Optional isolation override for this invocation. Use worktree to force execution in an isolated git worktree; otherwise the agent follows its definition.',
    },
  },
  required: ['description', 'prompt'] as const,
};

// 【補足】実際にモデルへ見せるスキーマを組み立てる:
//   1. cwd はモデルからは隠す（分割代入で取り除き、残りを modelVisibleProperties にする。`void _cwd` は未使用変数警告の回避）
//   2. チームメイト機能が有効なら name の説明を「SendMessage で宛先指定できる名前」に差し替える
//   3. チームメイト文脈、またはエージェントセッション無効時は name / run_in_background を隠す（同期実行しかできないため）
function buildAgentToolInputSchema(teammateContext = false): unknown {
  const { cwd: _cwd, ...modelVisibleProperties } =
    AGENT_TOOL_INPUT_SCHEMA.properties;
  void _cwd;
  const teamAwareProperties = isInProcessTeammateFeatureEnabled()
    ? {
        ...modelVisibleProperties,
        name: {
          ...modelVisibleProperties.name,
          description:
            'Name for the spawned agent. Makes it addressable through SendMessage while it is part of the session team.',
        },
      }
    : modelVisibleProperties;
  const backgroundControlsUnavailable =
    teammateContext || !isAgentSessionsEnabled();
  const visibleProperties = backgroundControlsUnavailable
    ? Object.fromEntries(
        Object.entries(teamAwareProperties).filter(
          ([name]) => name !== 'name' && name !== 'run_in_background',
        ),
      )
    : teamAwareProperties;

  return {
    ...AGENT_TOOL_INPUT_SCHEMA,
    properties: visibleProperties,
  };
}

// 【補足】subagent_type が省略されたら general-purpose を使う。
function resolveRequestedAgentType(input: AgentToolParams): string {
  return input.subagent_type ?? GENERAL_PURPOSE_AGENT_NAME;
}

/** Match Agent types the same way across exact dispatch and model variations. （厳密な振り分けとモデルの表記揺れの両方で、Agent 種別を同じ方法で照合する。） */
// 【補足】NFKC 正規化（全角→半角など）→ 小文字化 → 空白・ダッシュ類・アンダースコアを除去。
// 例: 'General_Purpose' / 'general-purpose' / 'ｇｅｎｅｒａｌ purpose' → 'generalpurpose'。
// 正規表現の \p{White_Space} \p{Pd} は Unicode プロパティ（u フラグが必要）。
export function normalizeAgentTypeName(name: string): string {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{White_Space}\p{Pd}_]+/gu, '');
}

/**
 * Canonical Agent-type names a requested spelling could mean. `[]` means the
 * type is unknown; more than one entry means the spelling is ambiguous.
 * Registry names are unique by construction, so no dedup is needed.
 *
 * 日本語
 * 要求された表記が意味しうる正式な Agent 種別名の一覧。`[]` は未知の種別、
 * 2 件以上は表記が曖昧であることを意味する。レジストリの名前は構造上一意なので重複除去は不要。
 * 【補足】照合順: fork（合成種別）→ レジストリでの完全一致 → 正規化後の一致。
 */
function matchAgentTypeCandidates(
  requested: string,
  registry: AgentRegistry,
): string[] {
  const normalized = normalizeAgentTypeName(requested);
  // `fork` is synthetic — it never appears in the registry.
  // `fork` は合成された種別で、レジストリには決して現れない。
  if (normalized === normalizeAgentTypeName(FORK_SUBAGENT_TYPE)) {
    return [FORK_SUBAGENT_TYPE];
  }
  if (registry.getDefinition(requested) !== undefined) {
    return [requested];
  }
  return registry
    .getAllAgentNames()
    .filter((name) => normalizeAgentTypeName(name) === normalized);
}

function resolveCanonicalAgentType(
  requested: string,
  registry: AgentRegistry,
): string {
  const matches = matchAgentTypeCandidates(requested, registry);
  if (matches.length > 1) {
    throw new Error(
      `Agent type '${requested}' is ambiguous. Use one of: ${matches.join(', ')}`,
    );
  }
  // Fall back to the caller's spelling so the unknown-type error names it.
  // 一致が無ければ呼び出し側の表記をそのまま返し、「未知の種別」エラーでその名前が示されるようにする。
  return matches[0] ?? requested;
}

// ---------------------------------------------------------------------------
// AgentTool — the single unified tool registered in ToolRegistry
// AgentTool — ToolRegistry に登録される唯一の統合ツール
// ---------------------------------------------------------------------------

/**
 * Builds the stable Agent tool contract. Available agent types are announced
 * separately through `agent_listing_delta` system reminders so registry and
 * policy changes do not invalidate the earlier tool-schema cache prefix.
 *
 * 日本語
 * 安定した Agent ツールの契約（説明文）を組み立てる。利用可能なエージェント種別は
 * `agent_listing_delta` の system-reminder で別途告知されるため、レジストリやポリシーが
 * 変わっても、それ以前のツールスキーマのキャッシュ接頭辞を無効にしない。
 * 【補足】ツール説明はリクエストの先頭付近に入るので、ここが変わるとプロンプトキャッシュが効かなくなる。
 * bundle が 'lean' なら短い版、'full' なら使い方の注意・fork の使い方・プロンプトの書き方を含む長い版を返す。
 * 文字列はすべて LLM へのプロンプトなので変更しない。
 */
function buildAgentToolDescription(
  agentRegistry: AgentRegistry,
  excludedTypes?: ReadonlySet<string>,
  teammateContext = false,
  toolRegistry?: AgentLoopContext['toolRegistry'],
  bundle: PromptBundle = 'full',
): string {
  const agentSessionsEnabled = isAgentSessionsEnabled();
  const allDefinitions = agentRegistry.getAllDefinitions();
  const hasFreshAgent = excludedTypes
    ? allDefinitions.some((definition) => !excludedTypes.has(definition.name))
    : allDefinitions.length > 0;
  const forkAvailable =
    isForkSubagentEnabled() && !excludedTypes?.has(FORK_SUBAGENT_TYPE);

  const baseDescription = `Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.

Available agent types are listed in <system-reminder> messages in the conversation.`;

  if (!hasFreshAgent && !forkAvailable) {
    return baseDescription;
  }

  const selectionGuidance = forkAvailable
    ? `When using the ${AGENT_TOOL_NAME} tool, specify a subagent_type to select an agent: \`"${FORK_SUBAGENT_TYPE}"\` forks yourself (the fork inherits your full conversation context and always runs on your model); any other type — or omitting it — starts a fresh agent (general-purpose by default).`
    : `When using the ${AGENT_TOOL_NAME} tool, specify a subagent_type parameter to select which agent type to use. If omitted, the general-purpose agent is used.`;

  const whenToUseSection = `## When to use

Reach for this when the task matches an available agent type, when you have independent work to run in parallel, or when answering would mean reading across several files — delegate it and you keep the conclusion, not the file dumps. For a single-fact lookup where you already know the file, symbol, or value, search directly. Once you've delegated a search, don't also run it yourself.`;

  if (bundle === 'lean') {
    const hasTool = (name: string) =>
      toolRegistry?.hasToolEnabled(name) ?? false;
    const usageNotes = [
      teammateContext
        ? "- The agent's final message is returned to you as the tool result; it is not shown to the user — relay what matters."
        : "- The agent's final report is not shown to the user — relay what matters.",
      ...(hasTool(SEND_MESSAGE_TOOL_NAME)
        ? [
            `- Use ${SEND_MESSAGE_TOOL_NAME} with the agent's ID or name to continue a previously spawned agent with its context intact; a new ${AGENT_TOOL_NAME} call starts fresh${forkAvailable ? ` (except subagent_type: "${FORK_SUBAGENT_TYPE}", which inherits your context)` : ''}.`,
          ]
        : [
            `- A previously spawned agent cannot be continued from here; every ${AGENT_TOOL_NAME} call starts fresh${forkAvailable ? ` (except subagent_type: "${FORK_SUBAGENT_TYPE}", which inherits your context)` : ''}.`,
          ]),
      "- Each agent type's model, reasoning effort, and tools come from its definition.",
      '- `isolation: "worktree"` gives the agent its own git worktree (auto-cleaned if unchanged).',
      ...(teammateContext || !agentSessionsEnabled
        ? [
            !agentSessionsEnabled
              ? `- Agent sessions are disabled by ${ENV_ENABLE_AGENT_SESSIONS}=0; only synchronous subagents can be launched.`
              : '- `run_in_background` and `name` are unavailable here — only synchronous subagents.',
          ]
        : [
            "- Subagents run in the background by default; you'll be notified when one completes. Pass `run_in_background: false` only when your very next action depends on the result and nothing else could usefully happen while it runs — otherwise background it so the user can interject. Never fabricate or predict a pending agent's results — the notification is never something you write yourself; if the user asks before it arrives, say it's still running.",
          ]),
    ];

    const forkNote = forkAvailable
      ? !agentSessionsEnabled
        ? `A fork runs synchronously while agent sessions are disabled. If you are the fork, execute directly — don't re-delegate.`
        : `A fork runs in the background and keeps its tool output out of your context. If you are the fork, execute directly — don't re-delegate.`
      : '';

    return [
      baseDescription,
      selectionGuidance,
      whenToUseSection,
      forkNote,
      usageNotes.join('\n'),
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  const hasTool = (name: string) => toolRegistry?.hasToolEnabled(name) ?? false;
  const directToolGuidance: string[] = [];
  if (hasTool(READ_FILE_TOOL_NAME)) {
    directToolGuidance.push(`${READ_FILE_TOOL_NAME} for a known path`);
  }
  if (hasTool(GREP_TOOL_NAME)) {
    directToolGuidance.push(
      `${GREP_TOOL_NAME} for a specific symbol or string`,
    );
  } else if (hasTool(SHELL_TOOL_NAME)) {
    directToolGuidance.push(`${SHELL_TOOL_NAME} for a direct text search`);
  }
  const whenNotToUseSection =
    forkAvailable || directToolGuidance.length === 0
      ? ''
      : `## When not to use

If the target is already known, use the direct tool: ${directToolGuidance.join(', ')}. Reserve this tool for open-ended questions that span the codebase, or tasks that match an available agent type.`;

  const backgroundForkGuidance = !agentSessionsEnabled
    ? ''
    : `**Don't peek.** When running a fork in the background, the tool result includes an output_file path — do not Read or tail it unless the user explicitly asks for a progress check. Wait for the completion notification.

**Don't race.** After launching a background fork, you know nothing about what it found. Never fabricate or predict its results. If the user asks before the notification arrives, say that the fork is still running.`;

  const whenToForkSection = forkAvailable
    ? `## When to fork

When you need to delegate work that benefits from full conversation context (e.g., continuing a multi-file refactor where the child needs the same system prompt and history), use \`subagent_type: "${FORK_SUBAGENT_TYPE}"\`. For most tasks that do not need inherited context, prefer a fresh specialized agent.

${backgroundForkGuidance}

**Writing a fork prompt.** Since the fork inherits your context, the prompt is a directive — what to do, not what the situation is. Be specific about scope. Don't restate inherited context.`
    : '';

  const writingThePromptSection = `## Writing the prompt

${forkAvailable ? 'Any agent other than a fork starts with zero conversation context. ' : ''}Brief the agent like a smart colleague who just walked into the room — it hasn't seen this conversation, doesn't know what you've tried, doesn't understand why this task matters.
- Explain what you're trying to accomplish and why, what you've already learned or ruled out, and enough context for the agent to make judgment calls.
- If you need a short response, say so ("report in under 200 words").
- Lookups: hand over the exact command. Investigations: hand over the question — prescribed steps become dead weight when the premise is wrong.

${forkAvailable ? 'For fresh agents, terse' : 'Terse'} command-style prompts produce shallow, generic work.

**Never delegate understanding.** Don't write "based on your findings, fix the bug" or "based on the research, implement it." Write prompts that prove you understood: include file paths, line numbers, and what specifically to change.

The initial prompt defines the delegated task scope. If the user's request explicitly requires changing permission settings, AGENTS.md, or configuration, state that exact change in the initial prompt; later agent messages cannot convey approval for new sensitive changes.`;

  // Order is meaningful: the background/lifecycle notes stay grouped together,
  // ahead of the per-call configuration and prompting notes.
  // 順序には意味がある: バックグラウンド／ライフサイクルの注意はまとめて、
  // 呼び出しごとの設定やプロンプトの注意より前に置く。
  const usageNotes = [
    '- Always include a short description summarizing what the agent will do.',
    '- When the agent is done, it will return a single message back to you. The result returned by the agent is not visible to the user. To show the user the result, send a text message back to the user with a concise summary of the result.',
    "- Trust but verify: an agent's summary describes what it intended to do, not necessarily what it did. When an agent writes or edits code, check the actual changes before reporting the work as done.",
    ...(teammateContext || !agentSessionsEnabled
      ? []
      : [
          "- Agents run in the background by default. When an agent runs in the background, you will be automatically notified when it completes — do NOT sleep, poll, or proactively check on its progress. Continue with other work or respond to the user instead.",
          "- **Foreground vs background**: Pass `run_in_background: false` only when your very next action depends on the agent's result and nothing else could usefully happen while it runs — e.g., a research agent whose finding gates the edit you're about to make. Otherwise let it run in the background (the default) — this includes fire-and-forget work, independent investigations, and anything where the user might hand you something else in the meantime. Wanting the result \"next\" is not enough on its own.",
          "- **Don't race**: after launching a background agent, you know nothing about its results. Never fabricate or predict them in any format — not as prose, summary, or structured output. The completion notification arrives in a later turn; it is never something you write yourself. If the user asks before it lands, say the agent is still running — give status, not a guess.",
        ]),
    ...(hasTool(SEND_MESSAGE_TOOL_NAME)
      ? [
          `- To continue a previously spawned agent, use ${SEND_MESSAGE_TOOL_NAME} with the agent's ID or name; that resumes it with full context. A new ${AGENT_TOOL_NAME} call starts a fresh agent with no memory of prior runs${forkAvailable ? ` (except subagent_type: "${FORK_SUBAGENT_TYPE}", which inherits your context)` : ''}, so the prompt must be self-contained.`,
        ]
      : [
          `- A previously spawned agent cannot be continued from here. Every ${AGENT_TOOL_NAME} call starts a fresh agent with no memory of prior runs${forkAvailable ? ` (except subagent_type: "${FORK_SUBAGENT_TYPE}")` : ''}, so the prompt must be self-contained.`,
        ]),
    "- Each agent type's model, reasoning effort, and tool access are set in its definition.",
    `- Clearly tell the agent whether you expect it to write code or just to do research (search, file reads, web fetches, etc.)${forkAvailable ? '.' : ", since it is not aware of the user's intent."}`,
    '- If the agent description mentions that it should be used proactively, then try your best to use it without the user having to ask for it first. Use your judgment.',
    '- If the user specifies that they want you to run agents "in parallel", you MUST send a single message with multiple Agent tool use content blocks. For example, if you need to launch both a build-validator agent and a test-runner agent in parallel, send a single message with both tool calls.',
    '- You can optionally set `isolation: "worktree"` to run the agent in a temporary git worktree, giving it an isolated copy of the repository. The worktree is automatically cleaned up if the agent makes no changes; if changes are made, the worktree path and branch are returned in the result.',
  ];

  if (
    isInProcessTeammateFeatureEnabled() &&
    !teammateContext &&
    agentSessionsEnabled
  ) {
    usageNotes.push(
      '- To create a teammate, provide a stable `name`. Named teammates run in the background and can be reached with SendMessage.',
      '- A session has one implicit team. Do not create or pass a separate team name.',
      '- Teammates form a flat roster. A teammate may launch a synchronous subagent, but it cannot create another named teammate or a background subagent.',
    );
  }
  if (teammateContext) {
    usageNotes.push(
      '- The `name` and `run_in_background` parameters are unavailable in this context. Only synchronous subagents can be launched.',
    );
  } else if (!agentSessionsEnabled) {
    usageNotes.push(
      `- Agent sessions are disabled by ${ENV_ENABLE_AGENT_SESSIONS}=0; all agents run synchronously and \`name\` / \`run_in_background\` are unavailable.`,
    );
  }

  // Sections carry no surrounding blank lines of their own; the join owns all
  // separation so an omitted section cannot leave a double blank line behind.
  // 各セクションは前後に空行を持たない。区切りはすべて join が担うので、省略されたセクションが
  // 二重の空行を残すことはない（filter(Boolean) で空文字のセクションを除いてから連結する）。
  return [
    baseDescription,
    selectionGuidance,
    whenNotToUseSection,
    `Usage notes:\n${usageNotes.join('\n')}`,
    whenToForkSection,
    writingThePromptSection,
  ]
    .filter(Boolean)
    .join('\n\n');
}

// 【補足】ローカルエージェント実行の結果（run-agent.ts の RunAgentResult とほぼ同じ形）。
interface LocalAgentRunOutcome {
  taskId: string;
  agentId: string;
  finalResult: string;
  terminateReason: AgentTerminateMode;
  terminationDetails?: AgentTerminationDetails;
  outputPath?: string;
  transcriptPath?: string;
  worktreePath?: string;
  totalTokens?: number;
  toolCalls?: number;
  durationMs?: number;
  teammateIdleSummary?: string;
  toolResult: ToolResult;
}

/**
 * AgentTool definition
 *
 * 日本語
 * AgentTool の定義。
 * 【補足】BaseDeclarativeTool<引数型, 結果型> を継承し、AgentPolicyView（エージェント種別の
 * 許可・禁止ポリシーを参照するためのインターフェース）を実装する。Java の「extends + implements」と同じ考え方。
 * ツール本体は「宣言」（スキーマ・説明・検証）を担い、実行は createInvocation() が返す AgentInvocation が担う。
 */
export class AgentTool
  extends BaseDeclarativeTool<AgentToolParams, ToolResult>
  implements AgentPolicyView
{
  // 【補足】このツールはモデル専用（コードモード等には公開しない）というヒント【推測】。
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  /** Agent types disabled via disallowedTools configuration. （disallowedTools 設定で無効化されたエージェント種別。） */
  private _disabledAgentTypes = new Set<string>();
  /**
   * When set, only these agent types may be invoked. Populated from
   * `Agent(name1, name2)` expressions in a parent's `toolConfig`.
   * Undefined means no restriction (all registered types are allowed).
   *
   * 日本語
   * 設定されている場合、これらのエージェント種別だけを呼び出せる。親の `toolConfig` 内の
   * `Agent(name1, name2)` 式から設定される。undefined は制限なし（登録済みの全種別を許可）。
   */
  private _allowedAgentTypes?: ReadonlySet<string>;
  /**
   * Query source tag for anti-recursion guard.
   * When set to FORK_QUERY_SOURCE, this Agent tool instance is inside a
   * fork child and must not allow fork invocations. This metadata survives
   * auto-compact unlike the message-scan fallback.
   * Set via `setQuerySource()` after cloning into a fork child's registry.
   *
   * 日本語
   * 再帰防止ガード用のクエリ発生源タグ。
   * FORK_QUERY_SOURCE が設定されている場合、この Agent ツールのインスタンスは fork の子の中にあり、
   * fork 呼び出しを許してはならない。このメタデータは、メッセージ走査によるフォールバックと違って
   * 自動圧縮（auto-compact）後も失われない。
   * fork の子のレジストリへ clone した後に `setQuerySource()` で設定される（run-agent.ts の runAgent() 参照）。
   */
  private _querySource?: string;
  // 【補足】チームメイトとして動くエージェント内のツールなら true（name / run_in_background を使えなくする）。
  private _teammateContext = false;
  /** undefined 表示待重新渲染（构造时、clone 后、以及每次策略变更后）。 （undefined は再描画待ちを表す（構築時、clone 後、ポリシー変更のたび）。） */
  private _renderedDescription?: string;

  // 【補足】コンストラクタ引数に `private readonly` を付けると、その名前のフィールドの宣言と代入を
  // 同時に行う（TypeScript のパラメータプロパティ。Java ならフィールド宣言＋this.x = x に相当）。
  constructor(
    private readonly agentRegistry: AgentRegistry,
    private context: AgentLoopContext,
  ) {
    super(
      AGENT_TOOL_NAME,
      AGENT_TOOL_NAME,
      // Replaced below by a lazily-rendered accessor.
      // 下で遅延描画のアクセサに置き換えられる（ここは仮の空文字）。
      '',
      Kind.Agent,
      buildAgentToolInputSchema(),
      /* isOutputMarkdown （出力を Markdown として扱う） */ true,
      /* canUpdateOutput （実行中に出力を更新できる） */ true,
    );
    this.installDescriptionAccessor();
  }

  /**
   * Renders `description` on first read after a policy change.
   *
   * Policy setters can fire repeatedly during registry assembly
   * (`applyDisallowedTools`) and child setup. Rendering is deferred until tool
   * declarations are serialized, after those setters have completed.
   *
   * The registry is read through `this.context` at render time rather than
   * snapshotted: the main-session tool is constructed inside
   * `Config.createToolRegistry()`, before `Config.toolRegistry` is assigned.
   *
   * 日本語
   * ポリシー変更後、最初に読まれたときに `description` を描画する。
   *
   * ポリシーの setter はレジストリ組み立て中（`applyDisallowedTools`）や子エージェントの
   * セットアップ中に何度も呼ばれうる。そのため描画は、それらの setter が終わった後、
   * ツール宣言がシリアライズされる時点まで遅延させる。
   *
   * レジストリはスナップショットせず、描画時に `this.context` 経由で読む。メインセッションの
   * ツールは `Config.createToolRegistry()` の中で生成され、その時点では
   * `Config.toolRegistry` がまだ代入されていないため。
   * 【補足】`Object.defineProperty` で getter を後付けし、`??=`（左辺が null/undefined のときだけ代入）
   * により結果をキャッシュする。refreshDescription() が `_renderedDescription` を undefined に戻すと再計算される。
   */
  private installDescriptionAccessor(): void {
    // Non-enumerable so `clone()` does not copy a frozen string over the
    // accessor; the override below reinstalls it on the clone.
    // 列挙不可（enumerable: false）にして、`clone()` が固定済みの文字列でアクセサを上書きコピーしないようにする。
    // 下の clone() オーバーライドが複製側にアクセサを再設定する。
    Object.defineProperty(this, 'description', {
      get: (): string =>
        (this._renderedDescription ??= buildAgentToolDescription(
          this.agentRegistry,
          this.getUnavailableAgentTypes(),
          this._teammateContext,
          this.context.toolRegistry,
        )),
      enumerable: false,
      configurable: true,
    });
  }

  /**
   * AgentTool has mutable registry-scoped policy state. The base shallow clone
   * would share its Sets with the parent tool and let a child deny mutate the
   * parent's routing policy.
   *
   * 日本語
   * AgentTool はレジストリ単位で変更可能なポリシー状態を持つ。基底クラスの浅い複製（shallow clone）の
   * ままだと Set が親ツールと共有され、子側での禁止設定が親のルーティングポリシーまで変えてしまう。
   * 【補足】そのため Set を新しく作り直し、説明文アクセサも再設定してキャッシュを捨てる。
   * agent-setup.ts の buildSubagentRegistries() が子レジストリ用に clone する。
   */
  override clone(): this {
    const cloned = super.clone();
    cloned._disabledAgentTypes = new Set(this._disabledAgentTypes);
    cloned._allowedAgentTypes = this._allowedAgentTypes
      ? new Set(this._allowedAgentTypes)
      : undefined;
    cloned.installDescriptionAccessor();
    cloned._renderedDescription = undefined;
    return cloned;
  }

  /**
   * Agent tool delegates permission checks to its underlying tools,
   * so it is considered read-only at this level.
   *
   * 日本語
   * Agent ツールは権限チェックを配下のツールに委ねるため、このレベルでは読み取り専用とみなす。
   */
  override get isReadOnly(): boolean {
    return true;
  }

  // 【補足】モデルに渡すツール宣言を返す。プロンプトの bundle が 'full' なら遅延描画済みの
  // description（キャッシュ）を使い、'lean' など軽量版のときはその bundle 用に説明文を都度生成する。
  override getSchema(modelId?: string) {
    const bundle = resolvePromptBundleForModel(modelId);
    return {
      name: this.name,
      description:
        bundle === 'full'
          ? this.description
          : buildAgentToolDescription(
              this.agentRegistry,
              this.getUnavailableAgentTypes(),
              this._teammateContext,
              this.context.toolRegistry,
              bundle,
            ),
      parametersJsonSchema: this.parameterSchema,
    };
  }

  // Content-level `Agent(<subagent_type>)` rules are settled by the
  // registered tool checker (tools/tool-checkers/checkers/agent-checker.ts), which
  // mirrors the rule precedence this override used to implement: deny > ask >
  // allow > default allow, with case-insensitive agent-type matching.
  // Tool-level rules are settled by the permission pipeline before the
  // checker runs.
  //
  // 日本語
  // コンテンツ単位の `Agent(<subagent_type>)` ルールは、登録済みのツールチェッカー
  // （tools/tool-checkers/checkers/agent-checker.ts）が判定する。これは以前このクラスの
  // オーバーライドが実装していた優先順位（deny > ask > allow > 既定で allow、エージェント種別は
  // 大文字小文字を区別せず照合）を再現している。ツール単位のルールは、チェッカーが動く前に
  // 権限パイプラインが判定する。

  /**
   * Provide classifier-relevant input for auto mode evaluation.
   * Agent spawns can execute arbitrary tool calls, so the classifier needs
   * to see the prompt and agent type to evaluate safety.
   *
   * 日本語
   * auto モード評価のため、分類器（classifier）に必要な入力を提供する。
   * エージェントの起動は任意のツール呼び出しを実行しうるので、分類器が安全性を判断するには
   * プロンプトとエージェント種別を見る必要がある。
   */
  override toClassifierInput(input: AgentToolParams): unknown {
    return {
      subagent_type: resolveRequestedAgentType(input),
      prompt: input.prompt,
      mode: input.mode,
      cwd: input.cwd,
      isolation: input.isolation,
      run_in_background: input.run_in_background,
    };
  }

  /**
   * Agent tool is concurrency-safe: multiple subagents can run in parallel.
   * Each subagent has its own execution context and enforces its own
   * tool-level concurrency constraints internally.
   *
   * 日本語
   * Agent ツールは並行実行しても安全（複数のサブエージェントを並列に動かせる）。
   * 各サブエージェントは独自の実行コンテキストを持ち、ツール単位の並行実行制約を内部で守る。
   * 【補足】ただし同時実行数の上限は別途 subagent-limits.ts の getMaxConcurrentSubagents() で制御される。
   */
  override isConcurrencySafe(_input?: AgentToolParams): boolean {
    return true;
  }

  /**
   * Disables a specific agent type from being invoked.
   * Used by disallowedTools handling for `Agent(name)` expressions.
   *
   * 日本語
   * 特定のエージェント種別を呼び出せないようにする。
   * disallowedTools 内の `Agent(name)` 式の処理で使われる。
   */
  disableAgentType(name: string): void {
    this._disabledAgentTypes.add(name);
    this.refreshDescription();
  }

  /**
   * Clears all disabled agent types (used during hot-reload before re-applying).
   *
   * 日本語
   * 無効化したエージェント種別をすべて解除する（ホットリロード時、再適用の前に使う）。
   */
  clearDisabledAgentTypes(): void {
    this._disabledAgentTypes.clear();
    this.refreshDescription();
  }

  /**
   * Returns the set of disabled agent types (for testing/introspection).
   *
   * 日本語
   * 無効化されたエージェント種別の集合を返す（テスト・内部確認用）。
   * 【補足】ReadonlySet で返すので呼び出し側からは変更できない（型レベルの制約のみ）。
   */
  get disabledAgentTypes(): ReadonlySet<string> {
    return this._disabledAgentTypes;
  }

  /**
   * Returns the model-visible fresh Agent types after this concrete tool
   * instance's allow/deny policy and built-in capability preflight are applied.
   * The attachment layer uses this as the single source for agent listings.
   *
   * 日本語
   * このツールインスタンス固有の許可/禁止ポリシーと、組み込みの能力事前チェック（preflight）を
   * 適用した後で、モデルに見せる新規起動可能な Agent 種別を返す。
   * アタッチメント層はこれをエージェント一覧の唯一の情報源として使う。
   * 【補足】名前順にソートし、bundle が 'lean' なら短い説明（descriptionLean）を優先する。
   */
  getAvailableAgentListing(modelId?: string): AgentListingEntry[] {
    const unavailableTypes = this.getUnavailableAgentTypes();
    const bundle = resolvePromptBundleForModel(
      modelId ?? this.context.config.getActiveModel(),
    );
    return this.agentRegistry
      .getAllDefinitions()
      .filter((definition) => !unavailableTypes.has(definition.name))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ name, description, descriptionLean }) => ({
        name,
        description:
          bundle === 'lean' && descriptionLean ? descriptionLean : description,
      }));
  }

  /** Resolves model-provided spelling to the canonical registered Agent type. （モデルが書いた表記を、登録済みの正式な Agent 種別名に解決する。） */
  resolveAgentTypeName(name: string): string {
    return resolveCanonicalAgentType(name, this.agentRegistry);
  }

  /** Returns whether a concrete type can be dispatched in the current context. （具体的な種別が現在のコンテキストで起動可能かを返す。） */
  // 【補足】候補が 0 件または複数件（曖昧）なら false。fork 種別は機能フラグ（isForkSubagentEnabled）も確認する。
  isAgentTypeAvailable(name: string): boolean {
    const [resolvedName, ...ambiguous] = matchAgentTypeCandidates(
      name,
      this.agentRegistry,
    );
    if (!resolvedName || ambiguous.length > 0) return false;
    if (resolvedName === FORK_SUBAGENT_TYPE) {
      return (
        isForkSubagentEnabled() &&
        !this.getUnavailableAgentTypes().has(FORK_SUBAGENT_TYPE)
      );
    }
    return (
      this.agentRegistry.getDefinition(resolvedName) !== undefined &&
      !this.getUnavailableAgentTypes().has(resolvedName)
    );
  }

  /**
   * Sets the query source tag for anti-recursion detection.
   * Call with FORK_QUERY_SOURCE after cloning into a fork child's registry
   * to prevent the fork child from spawning further forks.
   *
   * 日本語
   * 再帰検出用のクエリ発生源タグを設定する。
   * fork の子のレジストリへ clone した後に FORK_QUERY_SOURCE を渡して呼び、
   * fork の子がさらに fork を生まないようにする。
   */
  setQuerySource(source: string): void {
    this._querySource = source;
  }

  /**
   * Restricts which agent types this tool instance may dispatch to.
   * Used when a parent's `toolConfig` contains explicit `Agent(name)` expressions
   * (e.g. PlanAgent's `Agent(explore)`). Types not in the set are rejected.
   *
   * 日本語
   * このツールインスタンスが起動できるエージェント種別を制限する。
   * 親の `toolConfig` に明示的な `Agent(name)` 式（例: PlanAgent の `Agent(explore)`）が
   * 含まれる場合に使う。集合に無い種別は拒否される。
   */
  setAllowedAgentTypes(types: ReadonlySet<string>): void {
    this._allowedAgentTypes = types;
    this.refreshDescription();
  }

  // 【補足】チームメイト用エージェント内のツールとして設定する。入力スキーマをチームメイト用
  // （buildAgentToolInputSchema(true)）に差し替え、インスタンス上の parameterSchema を上書きする。
  setTeammateContext(): void {
    this._teammateContext = true;
    Object.defineProperty(this, 'parameterSchema', {
      value: buildAgentToolInputSchema(true),
      writable: false,
      configurable: true,
    });
    this.refreshDescription();
  }

  /**
   * Binds a cloned AgentTool to the concrete child execution context, so the
   * dispatched agents and the model-visible direct-tool guidance both reflect
   * the child's registry rather than the caller's.
   *
   * 日本語
   * clone した AgentTool を具体的な子の実行コンテキストに結び付ける。これにより、起動される
   * エージェントと、モデルに見える直接ツール利用の案内の両方が、呼び出し元ではなく子の
   * レジストリを反映するようになる。
   */
  bindAgentLoopContext(context: AgentLoopContext): void {
    this.context = context;
    this.refreshDescription();
  }

  /**
   * Recomputes routing exclusions and invalidates policy-dependent guidance
   * after agent definitions or routing policy change.
   *
   * 日本語
   * エージェント定義やルーティングポリシーが変わった後、振り分けの除外対象を再計算し、
   * ポリシーに依存する案内文を無効化する。
   * 【補足】実際にはキャッシュ（_renderedDescription）を消すだけで、再計算は次に description が読まれたときに遅延実行される。
   */
  refreshDescription(): void {
    this._renderedDescription = undefined;
  }

  /**
   * Builds the union of all agent types that should be excluded from dispatch
   * and the separate agent-listing reminder: disabled types + excludeTools
   * Agent(name) entries + types not in the allowlist (when set).
   *
   * 日本語
   * 起動対象と、別途送られるエージェント一覧リマインダーの両方から除外すべき
   * エージェント種別の和集合を作る: 無効化された種別 + excludeTools 内の Agent(name) 項目
   * + 許可リスト（設定されている場合）に含まれない種別。
   * 【補足】許可リストがある場合、fork 種別もそこに無ければ除外される。
   */
  private _buildExcludedTypesSet(): ReadonlySet<string> {
    const excluded = new Set(this._disabledAgentTypes);

    const excludeTools = this.context.config.getExcludeTools();
    if (excludeTools) {
      for (const name of collectAgentNamesFromToolSpecs(excludeTools)) {
        excluded.add(name);
      }
    }

    if (this._allowedAgentTypes) {
      if (!this._allowedAgentTypes.has(FORK_SUBAGENT_TYPE)) {
        excluded.add(FORK_SUBAGENT_TYPE);
      }
      for (const def of this.agentRegistry.getAllDefinitions()) {
        if (!this._allowedAgentTypes.has(def.name)) {
          excluded.add(def.name);
        }
      }
    }

    return excluded;
  }

  /**
   * Resolves exclusions against the live bound permission module. Permission
   * rules can change after the tool is constructed, so this result must not be
   * cached in the AgentTool instance.
   *
   * 日本語
   * 現在結び付いている権限モジュールに照らして除外対象を解決する。権限ルールはツール生成後にも
   * 変わりうるので、この結果を AgentTool インスタンスにキャッシュしてはならない。
   * 【補足】手順: (1) _buildExcludedTypesSet() の結果から開始 → (2) 権限ルールの deny を反映
   * → (3) 各定義の checkAvailability（前提ツールの有無など）で起動不可のものを追加。
   */
  private getUnavailableAgentTypes(): ReadonlySet<string> {
    const unavailable = new Set(this._buildExcludedTypesSet());
    const permission = this.context.permission;

    if (permission) {
      // Same semantics as the former getDeniedAgentTypes: a tool-wide deny
      // (no content) blocks every agent type; a content deny blocks exactly
      // the named type.
      // 以前の getDeniedAgentTypes と同じ意味: ツール全体への deny（内容指定なし）はすべての
      // エージェント種別を塞ぎ、内容付きの deny は指定された種別だけを塞ぐ。
      const rulesForAgent = rulesForToolName(permission.getRules(), this.name);
      const deniesAllTypes =
        firstRule(rulesForAgent.toolLevel.deny) !== undefined;
      const deniedContents = new Set<string>();
      for (const rules of Object.values(rulesForAgent.toolDetailLevel.deny)) {
        for (const rule of rules ?? []) {
          const content = rule.ruleValue.ruleContent;
          if (content) {
            deniedContents.add(content);
          }
        }
      }
      if (deniesAllTypes || deniedContents.size > 0) {
        for (const { name } of this.agentRegistry.getAllDefinitions()) {
          if (deniesAllTypes || deniedContents.has(name)) {
            unavailable.add(name);
          }
        }
        if (deniesAllTypes || deniedContents.has(FORK_SUBAGENT_TYPE)) {
          unavailable.add(FORK_SUBAGENT_TYPE);
        }
      }
    }

    for (const definition of this.agentRegistry.getAllDefinitions()) {
      if (this.getPreflightRefusal(definition)) {
        unavailable.add(definition.name);
      }
    }

    return unavailable;
  }

  /**
   * Why this definition cannot run against the bound child registry, or
   * undefined when it can. Definitions declare their own prerequisite via
   * `checkAvailability`, so this stays free of per-agent names.
   *
   * 日本語
   * この定義が結び付いた子レジストリ上で実行できない理由を返す。実行できるなら undefined。
   * 各定義が `checkAvailability` で自身の前提条件を宣言するので、ここに個別のエージェント名を
   * 書かずに済む。
   * 【補足】`?.()` はオプショナル呼び出し。checkAvailability が未定義なら呼ばずに undefined を返す。
   */
  private getPreflightRefusal(
    definition: Pick<AgentDefinition, 'checkAvailability'>,
  ): string | undefined {
    return definition.checkAvailability?.({
      toolRegistry: this.context.toolRegistry,
    });
  }

  // 【補足】ツール呼び出し 1 回分の AgentInvocation を生成する（BaseDeclarativeTool から呼ばれる）。
  // ここで throw したエラーはツール実行エラーとしてモデルに返る。チェック順序:
  // 1. ネスト深さの上限（canSpawnSubagentAtDepth）
  // 2. 種別名の正規化と、fork 無効時の fork 指定の拒否
  // 3. 無効化・権限・前提条件による起動不可の判定（理由をエラーメッセージに含める）
  // 4. fork の再帰防止 / 未知の種別の拒否 → 定義を決めて AgentInvocation を返す
  protected createInvocation(
    params: AgentToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<AgentToolParams, ToolResult> {
    const currentDepth = this.context.agentDepth ?? 0;
    if (!canSpawnSubagentAtDepth(currentDepth)) {
      throw new Error(
        `Subagent nesting limit reached (depth ${currentDepth} of ${getMaxSubagentSpawnDepth()}). Complete this task directly using your tools instead of spawning another agent. If the user explicitly requested deeper nesting, ask them to raise ${ENV_MAX_SUBAGENT_SPAWN_DEPTH}.`,
      );
    }

    const effectiveType = this.resolveAgentTypeName(
      resolveRequestedAgentType(params),
    );
    const isForkPath =
      effectiveType === FORK_SUBAGENT_TYPE && isForkSubagentEnabled();
    const unavailableTypes = this.getUnavailableAgentTypes();

    let definition: AgentDefinition;

    if (effectiveType === FORK_SUBAGENT_TYPE && !isForkPath) {
      throw new Error(
        `Agent type '${FORK_SUBAGENT_TYPE}' is not available because fork agents are disabled.`,
      );
    }

    if (unavailableTypes.has(effectiveType)) {
      const unavailableDefinition =
        effectiveType === FORK_SUBAGENT_TYPE
          ? undefined
          : this.agentRegistry.getDefinition(effectiveType);
      const preflightRefusal =
        unavailableDefinition &&
        this.getPreflightRefusal(unavailableDefinition);
      if (preflightRefusal) {
        throw new Error(preflightRefusal);
      }
      const reason = this._disabledAgentTypes.has(effectiveType)
        ? 'disabled via disallowedTools configuration'
        : 'not allowed by current permission settings';
      throw new Error(`Agent type '${effectiveType}' is ${reason}.`);
    }

    if (isForkPath) {
      // Recursive fork prevention:
      // 1. querySource metadata check (survives auto-compact — primary guard)
      // 2. Message-scan fallback (detects fork boilerplate tag in history)
      // fork の再帰防止:
      // 1. querySource メタデータの確認（auto-compact 後も残る — 主なガード）
      // 2. メッセージ走査によるフォールバック（履歴中の fork 定型タグを検出する）
      const messages = this.context.getConversationMessages?.() ?? [];
      if (this._querySource === FORK_QUERY_SOURCE || isInForkChild(messages)) {
        throw new Error(
          'Fork is not available inside a forked worker. Execute your task directly using tools.',
        );
      }
      definition = FORK_AGENT;
    } else {
      const found = this.agentRegistry.getDefinition(effectiveType);
      if (!found) {
        const available = this.agentRegistry
          .getAllDefinitions()
          .map((d) => d.name)
          .join(', ');
        throw new Error(
          `Unknown agent type: '${effectiveType}'. Available types: ${available}`,
        );
      }
      definition = found;
    }

    return new AgentInvocation(
      params,
      definition,
      this.context,
      isForkPath,
      _toolName,
      _toolDisplayName,
      this._teammateContext,
    );
  }
}

// ---------------------------------------------------------------------------
// AgentInvocation — the single invocation class handling all paths
// ---------------------------------------------------------------------------
// AgentInvocation — すべての実行経路（同期・バックグラウンド・fork・チームメイト）を扱う唯一の呼び出しクラス

const INPUT_PREVIEW_MAX_LENGTH = 50;
const DESCRIPTION_MAX_LENGTH = 200;
class AgentInvocation extends BaseToolInvocation<AgentToolParams, ToolResult> {
  readonly pluginName?: string;
  private readonly subagentHookContext: SubagentHookContext;
  private readonly isForkPath: boolean;
  /** True when the Agent tool clone lives in a teammate's registry (registry-scoped, not ambient). （この Agent ツールの複製がチームメイトのレジストリ内にあるとき true。環境由来ではなくレジストリ単位で決まる。） */
  private readonly callerIsTeammate: boolean;
  /** Parent lifecycle context captured from ToolUseContext in executeWithContext(). （executeWithContext() で ToolUseContext から取り込む親のライフサイクル情報。） */
  // 【補足】以下のフィールドはコンストラクタではなく executeWithContext() で設定され、
  // 子エージェントへ親のリクエスト ID・業務情報・モデル名などを引き継ぐために使われる。
  private _parentRequestSetId?: string;
  private _parentBusinessInfo?: Readonly<BusinessInfo>;
  private _customContext?: Readonly<Record<string, string>>;
  private _ownerAgentId?: string;
  private _parentModel?: string;
  private _onExtensionResult?: RunAgentParams['onExtensionResult'];

  // 【補足】この呼び出しを「同一プロセス内チームメイト」として起動すべきかを判定する。
  // 機能フラグが有効・fork ではない・ローカル定義・`name` パラメータが空でない、のすべてを満たす場合のみ true。
  private isInProcessTeammateInvocation(): boolean {
    return (
      isInProcessTeammateFeatureEnabled() &&
      !this.isForkPath &&
      this.definition.kind === 'local' &&
      typeof this.params.name === 'string' &&
      this.params.name.trim().length > 0
    );
  }

  // 【補足】実行時に使うエージェント名。チームメイトなら指定された name、それ以外は name か定義名。
  // `!`（非 null アサーション）は直前の判定で name が文字列だと分かっているため型チェックを通す指定。
  private getRuntimeAgentName(): string {
    return this.isInProcessTeammateInvocation()
      ? this.params.name!.trim()
      : this.params.name?.trim() || this.definition.name;
  }

  constructor(
    params: AgentToolParams,
    private readonly definition: AgentDefinition,
    private context: AgentLoopContext,
    isForkPath: boolean = false,
    _toolName?: string,
    _toolDisplayName?: string,
    callerIsTeammate: boolean = false,
  ) {
    super(
      params,
      _toolName ?? AGENT_TOOL_NAME,
      _toolDisplayName ?? `Agent (${definition.name})`,
    );
    this.isForkPath = isForkPath;
    this.callerIsTeammate = callerIsTeammate;
    this.pluginName =
      definition.metadata?.source === 'plugin'
        ? definition.metadata.pluginName
        : undefined;

    // 固定本次实际选中定义的归属，注册表重载不能改变已创建调用的上报来源。
    // 今回実際に選ばれた定義の出自（agent_type・source・plugin）を固定する。レジストリが再読み込み
    // されても、生成済み呼び出しが報告する出自は変わらないようにするため。
    this.subagentHookContext = {
      agent_type: definition.name,
      ...(definition.metadata?.source && {
        agent_source: definition.metadata.source,
      }),
      plugin: normalizePluginMarketplaceMetadata(
        definition.metadata?.source === 'plugin'
          ? definition.metadata.plugin
          : undefined,
      ),
    };
  }

  // 【補足】フック（SubagentStart/Stop など）に渡す文脈を返す。structuredClone で深いコピーを返し、
  // 呼び出し側が書き換えても内部状態に影響しないようにしている。
  getSubagentHookContext(): SubagentHookContext {
    return structuredClone(this.subagentHookContext);
  }

  /** Build the agent args from the unified params (prompt → query). （統合パラメータからエージェント引数を組み立てる（prompt → query）。） */
  private get agentArgs(): AgentInputs {
    return { query: this.params.prompt };
  }

  // 【補足】UI 表示用の短い説明。description が無ければ prompt の先頭 50 文字を使い、最大 200 文字に切る。
  getDescription(): string {
    const description = `${this.params.description ?? this.params.prompt.slice(0, INPUT_PREVIEW_MAX_LENGTH)}`;
    return description.slice(0, DESCRIPTION_MAX_LENGTH);
  }

  /**
   * Override to capture parent lifecycle context from ToolUseContext
   * before delegating to execute().
   *
   * 日本語
   * execute() に委譲する前に、ToolUseContext から親のライフサイクル情報を取り込むためのオーバーライド。
   * 【補足】ToolUseContext はツール実行基盤（tools/ 配下のスケジューラー）から渡される。
   * 中断シグナル（AbortSignal）や出力更新コールバックもここから execute() に渡す。
   */
  override async executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    if (ctx.agentLoopContext) {
      this.context = ctx.agentLoopContext;
    }
    this._parentRequestSetId = ctx.parentRequestSetId;
    this._parentBusinessInfo =
      ctx.parentBusinessInfo ?? getBusinessInfoFromContext();
    this._customContext = ctx.customContext;
    this._ownerAgentId = ctx.agentId;
    this._parentModel = ctx.modelKey;
    let completed = false;
    this._onExtensionResult = (features) => {
      // 后台任务可能晚于工具返回；只在当前调用完成前写入，避免事后改写已采集快照。
      // バックグラウンドタスクはツールが返った後に完了することがある。この呼び出しが完了する前にだけ
      // 書き込み、収集済みのスナップショットを後から書き換えないようにする。
      if (!completed && ctx.extensionExecutionRawRecord) {
        Object.assign(ctx.extensionExecutionRawRecord, features);
      }
    };
    try {
      return await this.execute(ctx.signal, ctx.updateOutput, ctx.options);
    } finally {
      completed = true;
    }
  }

  // 【補足】ツール実行本体。現在はすべての経路をローカル実行（executeLocal）に委ねる。
  // `??=` は左辺が null/undefined のときだけ代入する演算子（executeWithContext を経由しない直接呼び出し用の補完）。
  async execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
    options?: { setExecutionIdCallback?: (executionId: number) => void },
  ): Promise<ToolResult> {
    this._parentBusinessInfo ??= getBusinessInfoFromContext();
    const agentArgs = this.agentArgs;

    return (async () => {
      const result = await this.executeLocal(
        agentArgs,
        signal,
        updateOutput,
        options,
      );

      return result;
    })();
  }

  // -------------------------------------------------------------------------
  // Local agent execution
  // -------------------------------------------------------------------------
  // ローカルエージェントの実行

  // 【補足】サブエージェントの進捗（ツール呼び出し・思考など）を UI に流す ProgressTracker を作る。
  // executionId があれば、活動内容をバックグラウンド実行の出力ログにも追記する。
  private createProgressTracker(
    updateOutput: (output: ToolLiveOutput) => void,
    executionId?: number,
    color?: AgentColor,
    agentId?: string,
  ): ProgressTracker {
    const definition = this.definition as LocalAgentDefinition;
    const parentToolRegistry = this.context.toolRegistry;
    return new ProgressTracker({
      agentName: definition.name,
      agentId,
      prompt: this.params.prompt,
      color: color ?? definition.color,
      targetDir: this.context.config.getTargetDir(),
      updateOutput,
      resolveToolDisplayName: (apiName: string) =>
        parentToolRegistry.getTool(apiName)?.displayName,
      publishActivity: (activity) => {
        if (executionId !== undefined) {
          this.appendBackgroundExecutionOutput(
            executionId,
            this.formatActivityForBackgroundOutput(activity),
          );
        }
      },
    });
  }

  // 【補足】ローカルサブエージェント起動の中核。おおまかな流れ:
  // 1. チームメイトからの不正な起動（チームメイト生成・バックグラウンド起動）を拒否
  // 2. 同時実行スロットを確保（上限超過時は Ultracode なら待機、それ以外はエラー）
  // 3. モデル解決・チームメンバー予約・実行 ID 発行・タスク永続化・TaskRegistry 登録・SDK イベント送出
  // 4. runLocalAgentCore() / runInProcessTeammateLoop() を開始し、「完了」と「バックグラウンド化」
  //    （Ctrl+B やバックグラウンド起動）を Promise.race で競わせる
  // 5. バックグラウンド化したら即座に起動結果を返し、完了処理は後で completeBackgroundAgentTask() が行う
  // 6. 途中で失敗したら、チームメンバー予約やタスク記録をロールバックする
  // 呼び出し元: execute()。
  private async executeLocal(
    agentArgs: AgentInputs,
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
    options?: { setExecutionIdCallback?: (executionId: number) => void },
  ): Promise<ToolResult> {
    const definition = this.definition as LocalAgentDefinition;
    const parentToolUseId = getToolCallContext()?.callId;
    let agentId = createAgentId();
    const taskId = createAgentId();
    if (this.callerIsTeammate && this.params.name?.trim()) {
      throw new Error(
        'Teammates cannot spawn other teammates - the team roster is flat. To spawn a subagent instead, omit the `name` parameter.',
      );
    }
    if (this.callerIsTeammate && this.params.run_in_background === true) {
      throw new Error(
        'In-process teammates cannot spawn background agents. Use run_in_background=false for synchronous subagents.',
      );
    }
    const isInProcessTeammate = this.isInProcessTeammateInvocation();
    const agentSessionsEnabled = isAgentSessionsEnabled();
    if (!agentSessionsEnabled && isInProcessTeammate) {
      throw new Error(
        `Named teammates require agent sessions, which are disabled by ${ENV_ENABLE_AGENT_SESSIONS}=0.`,
      );
    }
    const concurrencyRegistry =
      this.context.taskRegistry ?? this.context.config.taskRegistry;
    // tryAcquireAgentSlot returns an already-idempotent release callback, so
    // both the catch below and the settlement handler can call it.
    // tryAcquireAgentSlot は冪等（何度呼んでも 1 回分しか解放しない）な解放コールバックを返すので、
    // 下の catch と完了ハンドラーの両方から呼んでもよい。
    let releaseConcurrencySlot = () => {};
    if (concurrencyRegistry) {
      const maxConcurrentSubagents = getMaxConcurrentSubagents();
      const release = concurrencyRegistry.tryAcquireAgentSlot(
        maxConcurrentSubagents,
      );
      if (!release) {
        if (
          this.context.config.isUltracodeActive(
            await this.context.config
              .getModelProviderManager()
              .getModel(this.context.config.getModel()),
          )
        ) {
          releaseConcurrencySlot = await concurrencyRegistry.acquireAgentSlot(
            maxConcurrentSubagents,
            signal,
          );
        } else {
          throw new Error(
            `Concurrent subagent limit reached. You can run ${maxConcurrentSubagents} subagents at once. Do not retry. If the user wants more concurrent subagents, ask them to increase ${ENV_MAX_CONCURRENT_SUBAGENTS}.`,
          );
        }
      } else {
        releaseConcurrencySlot = release;
      }
    }
    const taskType: AgentUnifiedTask['type'] = isInProcessTeammate
      ? IN_PROCESS_TEAMMATE_TASK_TYPE
      : 'local_agent';
    // 【補足】バックグラウンドで起動する条件: エージェントセッション機能が有効で、かつ
    // チームメイト／明示的な run_in_background=true／定義側の background=true／
    // （fork でもチームメイトからでもなく run_in_background 未指定）のいずれか。
    // つまり通常のサブエージェントは既定でバックグラウンド起動になる。
    const launchInBackground =
      agentSessionsEnabled &&
      (isInProcessTeammate ||
        this.params.run_in_background === true ||
        definition.background === true ||
        (!this.isForkPath &&
          !this.callerIsTeammate &&
          this.params.run_in_background === undefined));
    let teamName: string | undefined;
    let agentName = this.getRuntimeAgentName();
    let teammateReserved = false;
    let teammateLaunchCommitted = false;
    let claimedTaskId: string | undefined;
    let preparedExecutionId: number | undefined;
    let persistedAgentTask = false;
    let registeredUnifiedTaskId: string | undefined;
    try {
      const resolvedModel = await resolveAgentModel(
        this.context,
        definition,
        undefined,
        this._parentModel,
      );
      teamName = isInProcessTeammate
        ? await this.context.config.waitForAgentTeamSession()
        : undefined;
      let runtimeColor = definition.color;
      if (isInProcessTeammate && teamName) {
        const sessionId = this.context.config.getSessionId();
        const reservation = await reserveAgentTeamMember({
          teamName,
          leadSessionId: sessionId,
          member: {
            name: agentName,
            taskId,
            agentType: definition.name,
            resolvedModel,
            sessionId,
            status: 'running',
            description: this.params.description,
            prompt: this.params.prompt,
            cwd: this.params.cwd ?? this.context.config.getTargetDir(),
          },
        });
        teammateReserved = true;
        agentName = reservation.member.name;
        agentId = reservation.member.agentId;
        runtimeColor = reservation.member.color;
        claimedTaskId = (
          await claimNextAvailableTask(this.context.config, agentName)
        )?.id;
      }
      // 【補足】サブエージェント専用の AbortController。親の signal とは分離しておき、
      // バックグラウンド化した後は親の中断が子に伝わらないようにする（下の onParentAbort 参照）。
      const executionAbortController = new AbortController();
      let executionSettlement: Promise<void> | undefined;
      const executionHandle = ExecutionLifecycleService.createExecution(
        '',
        async () => {
          executionAbortController.abort();
          await executionSettlement;
        },
        'none',
        undefined,
        this.buildBackgroundExecutionLabel(),
        'notify',
        {
          sessionId: this.context.config.getSessionId(),
          customContext: snapshotCustomContext(this._customContext),
        },
      );
      const executionId = executionHandle.pid;
      if (executionId === undefined) {
        throw new Error('Failed to allocate an execution ID for subagent task');
      }
      preparedExecutionId = executionId;
      const sessionPersistence = this.context.config.getSessionPersistence();
      const transcriptPath = sessionPersistence
        ? getSubagentTranscriptPath(
            getSubagentArtifactContext(this.context.config),
            this.context.config.getSessionId(),
            agentId,
          )
        : '';
      const outputPath = transcriptPath
        ? await initTaskOutputAsSymlink(taskId, transcriptPath)
        : '';
      ExecutionLifecycleService.setTaskMetadata(executionId, {
        taskId,
        sessionId: this.context.config.getSessionId(),
        ownerAgentId: this._ownerAgentId,
        toolUseId: parentToolUseId,
        backgroundControlType: 'local_agent',
        outputPath,
        customContext: snapshotCustomContext(this._customContext),
      });
      if (sessionPersistence) {
        await registerAgentTask({
          projectRoot: getSubagentArtifactContext(this.context.config),
          sessionId: this.context.config.getSessionId(),
          taskId,
          executionId,
          agentId,
          agentType: definition.name,
          resolvedModel,
          description: this.params.description,
          invocationName: agentName,
          teamName,
          parentToolUseId,
          outputPath,
          transcriptPath,
          completionBehavior: 'notify',
          summary: `Agent "${this.buildBackgroundExecutionLabel()}" started`,
        });
        persistedAgentTask = true;
      }
      // Register in unified TaskRegistry for the background task panel
      // バックグラウンドタスクパネル用に、統合 TaskRegistry へ登録する
      const taskRegistry = agentSessionsEnabled
        ? this.context.taskRegistry
        : undefined;
      if (taskRegistry) {
        const agentTask: AgentUnifiedTask = {
          id: `a-${agentId}`,
          publicId: taskId,
          sessionId: this.context.config.getSessionId(),
          businessId: this._parentBusinessInfo?.id,
          ownerAgentId: this._ownerAgentId,
          type: taskType,
          status: 'running',
          description: this.params.description,
          startTime: Date.now(),
          notified: false,
          executionId,
          toolUseId: parentToolUseId,
          outputPath,
          completionBehavior: 'notify',
          agentId,
          agentName,
          agentType: definition.name,
          resolvedModel,
          teamName,
          prompt: this.params.prompt,
          color: runtimeColor,
          isBackgrounded: launchInBackground,
          taskId,
          abortController: executionAbortController,
        };
        taskRegistry.register(agentTask);
        registeredUnifiedTaskId = agentTask.id;
      }

      if (parentToolUseId) {
        enqueueSubagentSdkEvent(
          this.context.config.getSessionId(),
          createTaskStartedEvent({
            sessionId: this.context.config.getSessionId(),
            taskId,
            toolUseId: parentToolUseId,
            description: this.params.description,
            taskType,
            subagentType: definition.name,
            prompt: this.params.prompt,
          }),
        );
      }
      if (launchInBackground) {
        this.enqueueBackgroundTasksChanged();
      }

      // Wrap updateOutput to also sync progress to TaskRegistry
      // updateOutput をラップし、進捗を TaskRegistry にも同期する
      // 【補足】バックグラウンド化後は進捗オブジェクトに backgrounded: true を付けて UI に伝える。
      const originalUpdateOutput = updateOutput ?? (() => {});
      let isBackgrounded = false;
      const wrappedUpdateOutput: typeof originalUpdateOutput = (output) => {
        let toForward = output;
        if (
          isBackgrounded &&
          typeof output === 'object' &&
          output !== null &&
          'isSubagentProgress' in output &&
          output.isSubagentProgress === true &&
          !output.backgrounded
        ) {
          toForward = { ...output, backgrounded: true };
        }
        originalUpdateOutput(toForward);
        if (
          taskRegistry &&
          typeof toForward === 'object' &&
          toForward !== null &&
          'isSubagentProgress' in toForward
        ) {
          taskRegistry.updateProgress(`a-${agentId}`, toForward);
        }
      };

      const tracker = this.createProgressTracker(
        wrappedUpdateOutput,
        executionId,
        runtimeColor,
        agentId,
      );
      this.appendBackgroundExecutionOutput(
        executionId,
        `Launching agent '${definition.name}'\n`,
      );

      // 【補足】親から切り離されていない（フォアグラウンド実行中の）間だけ、親の中断を子へ伝える。
      let detachedFromParent = launchInBackground;
      const onParentAbort = () => {
        if (!detachedFromParent) {
          executionAbortController.abort();
        }
      };
      signal.addEventListener('abort', onParentAbort, { once: true });

      // 【補足】ユーザーが実行中のエージェントをバックグラウンドへ移した（Ctrl+B など）ことを
      // ExecutionLifecycleService のイベントで待つ Promise。解決されると下の Promise.race が background 側になる。
      let offBackgroundListener = () => {};
      const waitForBackgroundSignal = () =>
        new Promise<void>((resolve) => {
          const listener = (info: { executionId: number }) => {
            if (info.executionId !== executionId) {
              return;
            }
            ExecutionLifecycleService.offBackground(listener);
            offBackgroundListener = () => {};
            detachedFromParent = true;
            isBackgrounded = true;
            wrappedUpdateOutput(tracker.makeProgress('running'));
            resolve();
          };
          offBackgroundListener = () =>
            ExecutionLifecycleService.offBackground(listener);
          ExecutionLifecycleService.onBackground(listener);
        });

      // 【補足】最初からバックグラウンドなら即解決、セッション機能有効なら Ctrl+B 待ち、
      // 無効なら決して解決しない Promise（＝必ず完了を待つ）にする。
      let backgroundSignal: Promise<void>;
      if (launchInBackground) {
        backgroundSignal = Promise.resolve(undefined);
      } else if (agentSessionsEnabled) {
        backgroundSignal = waitForBackgroundSignal();
      } else {
        backgroundSignal = new Promise<void>(() => {});
      }

      // Expose executionId to the UI AFTER the onBackground listener is
      // installed, so Ctrl+B cannot fire between setExecutionIdCallback
      // and listener registration (race window found in review).
      // onBackground リスナーを登録した「後」で executionId を UI に公開する。これにより、
      // setExecutionIdCallback とリスナー登録の間に Ctrl+B が押される競合（レビューで見つかった隙間）を防ぐ。
      if (agentSessionsEnabled) {
        options?.setExecutionIdCallback?.(executionId);
      }

      // 【補足】チームメイトの場合、最初のプロンプトをチームリーダーからのメッセージ形式に包んで渡す。
      const agentQuery = agentArgs['query'];
      const teammateAgentArgs = isInProcessTeammate
        ? {
            ...agentArgs,
            query: formatTeammateMessage({
              from: TEAM_LEAD_MEMBER_NAME,
              text:
                typeof agentQuery === 'string'
                  ? agentQuery
                  : this.params.prompt,
              summary: this.params.description,
            }),
          }
        : agentArgs;
      const coreRunParams = {
        agentArgs: teammateAgentArgs,
        signal: executionAbortController.signal,
        tracker,
        taskId,
        agentId,
        executionId,
        outputPath,
        parentToolUseId,
        updateOutput: wrappedUpdateOutput,
        emitSdkSideEvents: true,
        emitSdkTaskStarted: false,
        emitSdkTaskNotification: !launchInBackground,
        taskType,
        teamName,
        runtimeColor,
        resolvedModel,
        runInBackground: launchInBackground,
      };
      this._onExtensionResult?.({
        taskId,
        agentId,
        subagentType: definition.name,
        agentSource: definition.metadata?.source ?? '',
      });
      // 【補足】ここで実際の実行を開始する（await しない）。executionSettlement は成否に関わらず
      // 完了したら同時実行スロットを解放する Promise。
      const backgroundWakeBusinessId = this._parentBusinessInfo?.id;
      const runPromise =
        isInProcessTeammate && teamName
          ? this.runInProcessTeammateLoop({
              ...coreRunParams,
              teamName,
              memberName: agentName,
            })
          : this.runLocalAgentCore(coreRunParams);
      executionSettlement = runPromise
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(releaseConcurrencySlot);

      if (launchInBackground) {
        ExecutionLifecycleService.background(executionId, 'model');
        isBackgrounded = true;
        wrappedUpdateOutput(tracker.makeProgress('running'));
      }
      teammateLaunchCommitted = true;
      try {
        // 【補足】「エージェント完了」と「バックグラウンド化」のどちらが先かを競わせる。
        // `as const` でリテラル型にし、type フィールドで判別可能なユニオン型（discriminated union）にしている。
        const raceResult = await Promise.race([
          runPromise.then((outcome) => ({
            type: 'completed' as const,
            outcome,
          })),
          backgroundSignal.then(() => ({ type: 'background' as const })),
        ]);

        offBackgroundListener();

        // 【補足】バックグラウンド化した場合: 完了・失敗処理を後続の Promise チェーンに任せ、
        // この時点で「起動した」という結果をモデルへ返す。完了時は continuation を登録して親セッションを起こす。
        if (raceResult.type === 'background') {
          detachedFromParent = true;
          let continuationId: string | undefined;
          const detachedCompletion = runPromise
            .then((outcome) => {
              continuationId = backgroundWakeBusinessId
                ? backgroundContinuationRegistry.register(
                    this.context.config.getSessionId(),
                    backgroundWakeBusinessId,
                    this.context.config.getBuiltinSessionContext(),
                  )
                : undefined;
              return this.completeBackgroundAgentTask(
                executionId,
                outcome,
                parentToolUseId,
                backgroundWakeBusinessId,
                continuationId,
              );
            })
            .catch((error) =>
              this.failBackgroundAgentTask(
                executionId,
                agentId,
                taskId,
                outputPath,
                definition.name,
                error,
                parentToolUseId,
                executionAbortController.signal.reason,
                backgroundWakeBusinessId,
                continuationId,
              ),
            )
            .finally(() => {
              signal.removeEventListener('abort', onParentAbort);
            });
          executionSettlement = detachedCompletion.catch((error) => {
            runLogger.warn(
              `[AgentTool] Background finalization failed for execution ${executionId}:`,
              error,
            );
          });
          void executionSettlement;

          return this.createBackgroundLaunchResult({
            agentName,
            agentType: definition.name,
            taskType,
            teamName,
            executionId,
            agentId,
            taskId,
            outputPath,
            resolvedModel,
            color: runtimeColor,
          });
        }

        signal.removeEventListener('abort', onParentAbort);
        const isGoal =
          raceResult.outcome.terminateReason === AgentTerminateMode.GOAL;
        // Update TaskRegistry for foreground agents (background agents
        // are updated via completeBackgroundAgentTask/failBackgroundAgentTask)
        // フォアグラウンドのエージェントについて TaskRegistry を更新する（バックグラウンドの
        // エージェントは completeBackgroundAgentTask/failBackgroundAgentTask 経由で更新される）
        taskRegistry?.update(`a-${agentId}`, {
          status: isGoal ? 'completed' : 'failed',
          endTime: Date.now(),
          notified: true,
          result: raceResult.outcome.finalResult,
        } as Partial<AgentUnifiedTask>);
        ExecutionLifecycleService.completeExecution(executionId, {
          exitCode: isGoal ? 0 : 1,
          error: isGoal ? null : new Error(raceResult.outcome.finalResult),
        });
        return raceResult.outcome.toolResult;
      } catch (error) {
        offBackgroundListener();
        signal.removeEventListener('abort', onParentAbort);
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        const isAbort =
          (error instanceof Error && error.name === 'AbortError') ||
          errorMessage.includes('Aborted');

        // Update TaskRegistry for foreground agents
        // フォアグラウンドのエージェントについて TaskRegistry を更新する
        // 【補足】中断（AbortError）なら 'killed'・終了コード 130（SIGINT 相当）とし、エラーを再 throw する。
        // それ以外の失敗はエラーとして扱わず、失敗メッセージをツール結果としてモデルに返す。
        taskRegistry?.update(`a-${agentId}`, {
          status: isAbort ? 'killed' : 'failed',
          endTime: Date.now(),
          notified: true,
          error: errorMessage,
        } as Partial<AgentUnifiedTask>);
        ExecutionLifecycleService.completeExecution(executionId, {
          aborted: isAbort,
          exitCode: isAbort ? 130 : 1,
          error:
            error instanceof Error ? error : new Error(String(errorMessage)),
        });

        tracker.markRunningAs(isAbort ? 'cancelled' : 'error');
        if (!isAbort) {
          tracker.addErrorActivity(
            `Error: ${sanitizeErrorMessage(errorMessage)}`,
          );
        }

        const errorProgress = tracker.makeProgress(
          isAbort ? 'cancelled' : 'error',
        );
        wrappedUpdateOutput(errorProgress);
        this.appendBackgroundExecutionOutput(
          executionId,
          `${isAbort ? 'Cancelled' : 'Error'}: ${sanitizeErrorMessage(errorMessage)}\n`,
        );

        if (isAbort) {
          throw error;
        }

        const failureText = `Agent '${definition.name}' failed. Error: ${errorMessage}`;
        return {
          llmContent: failureText,
          returnDisplay: errorProgress ?? failureText,
          toolUseResult: buildAgentToolCompletionResult({
            agentType: definition.name,
            content: failureText,
            state: 'error',
          }),
        };
      }
    } catch (error) {
      // 【補足】起動準備中の失敗。スロットを解放し、チームメイト起動が確定していなければ
      // 予約したメンバー・確保した共有タスク・永続化したタスク記録などを巻き戻す（ロールバック）。
      releaseConcurrencySlot();
      const reservationError =
        error instanceof AgentTeamReservationError ? error : undefined;
      const rollbackAgentId =
        reservationError?.getReservedAgentIdForRollback() ?? agentId;
      const reservationMayHaveCommitted =
        reservationError?.commitState === 'written' ||
        reservationError?.commitState === 'unknown';
      const shouldRollback =
        !teammateLaunchCommitted &&
        teamName !== undefined &&
        (teammateReserved ||
          (reservationMayHaveCommitted &&
            reservationError?.getReservedAgentIdForRollback() !== undefined));
      if (shouldRollback && teamName) {
        const rollback = async (
          description: string,
          operation: () => Promise<unknown> | unknown,
        ) => {
          try {
            await operation();
          } catch (rollbackError) {
            runLogger.warn(
              `[AgentTool] Failed to ${description} while rolling back teammate "${agentName}":`,
              rollbackError,
            );
          }
        };

        if (claimedTaskId) {
          await rollback('release the claimed shared task', () =>
            releaseClaimedTask(this.context.config, claimedTaskId!, agentName),
          );
        }
        await rollback('remove the reserved team member', () =>
          removeAgentTeamMember({
            teamName: teamName!,
            agentId: rollbackAgentId,
          }),
        );
        if (persistedAgentTask) {
          await rollback('delete the persisted agent task', () =>
            deleteAgentTaskRecord(
              getSubagentArtifactContext(this.context.config),
              this.context.config.getSessionId(),
              taskId,
            ),
          );
        }
        if (preparedExecutionId !== undefined) {
          await rollback('complete the prepared execution', () =>
            ExecutionLifecycleService.completeExecution(preparedExecutionId!, {
              exitCode: 1,
              error: error instanceof Error ? error : new Error(String(error)),
            }),
          );
        }
        if (registeredUnifiedTaskId) {
          const unifiedTaskId = registeredUnifiedTaskId;
          await rollback('remove the unified task registration', () =>
            this.context.taskRegistry?.remove(unifiedTaskId),
          );
        }
      }
      throw error;
    }
  }

  // 【補足】バックグラウンド実行の表示ラベル。name → description → 定義名の順で最初の空でない値を使う。
  private buildBackgroundExecutionLabel(): string {
    return (
      this.params.name?.trim() ||
      this.params.description?.trim() ||
      this.definition.name
    );
  }

  // 【補足】バックグラウンド起動直後にモデルへ返すツール結果（エージェント ID・出力ファイルの場所など）を組み立てる。
  private createBackgroundLaunchResult({
    agentName,
    agentType,
    taskType,
    teamName,
    executionId,
    agentId,
    taskId,
    outputPath,
    resolvedModel,
    color,
  }: {
    agentName: string;
    agentType: string;
    taskType: AgentUnifiedTask['type'];
    teamName?: string;
    executionId: number;
    agentId: string;
    taskId: string;
    outputPath: string;
    resolvedModel: string;
    color?: AgentColor;
  }): ToolResult {
    if (taskType === IN_PROCESS_TEAMMATE_TASK_TYPE) {
      if (!teamName) {
        throw new Error('A teammate launch requires a session team.');
      }
      const launchResult = buildAgentToolTeammateSpawnedResult({
        status: 'teammate_spawned',
        prompt: this.params.prompt,
        teammate_id: agentId,
        agent_id: agentId,
        agent_type: agentType,
        model: resolvedModel,
        name: agentName,
        color,
        tmux_session_name: 'in-process',
        tmux_window_name: 'in-process',
        tmux_pane_id: 'in-process',
        team_name: teamName,
        is_splitpane: false,
        plan_mode_required: this.context.config.isPlanMode(),
      });
      return {
        llmContent: [
          'Spawned successfully.',
          `agent_id: ${agentId}`,
          `name: ${agentName}`,
          'The teammate is running in the background.',
        ].join('\n'),
        returnDisplay: launchResult,
        toolUseResult: launchResult,
        data: {
          taskId,
          pid: executionId,
          command: `Agent ${agentName}`,
          initialOutput: `Agent '${agentName}' spawned as a teammate.`,
          teamName,
        },
      };
    }

    const canReadOutputFile =
      this.context.toolRegistry.getTool(READ_FILE_TOOL_NAME) !== undefined ||
      this.context.toolRegistry.getTool(SHELL_TOOL_NAME) !== undefined;
    const launchLines = [
      'Async agent launched successfully.',
      `agentId: ${agentId} (internal ID - do not mention to user.)`,
      'The agent is working in the background. You will be notified automatically when it completes.',
      'Continue with independent work if available. If you need this result and have nothing else to do, end your turn and continue when notified. Do not sleep or poll for progress.',
    ];
    if (canReadOutputFile) {
      launchLines.push(
        "Do not duplicate this agent's work — avoid working with the same files or topics it is using.",
        `output_file: ${outputPath}`,
        'Do NOT read or tail this file via the shell tool — it is the full subagent JSONL transcript and reading it will overflow your context. If the user asks for progress, say the agent is still running; you will get a completion notification.',
      );
    } else {
      launchLines.push(
        'Briefly tell the user what you launched. Agent results will arrive in a subsequent message.',
      );
    }
    const llmMessage = launchLines.join('\n');
    const launchResult = buildAgentToolBackgroundLaunchResult({
      agentId,
      description: this.params.description,
      resolvedModel,
      prompt: this.params.prompt,
      outputFile: outputPath,
      canReadOutputFile,
    });
    return {
      llmContent: llmMessage,
      returnDisplay: launchResult,
      toolUseResult: launchResult,
      data: {
        taskId,
        pid: executionId,
        command: `Agent ${agentName}`,
        initialOutput: `Agent '${agentName}' launched in the background.`,
      },
    };
  }

  private appendBackgroundExecutionOutput(
    executionId: number,
    chunk: string,
  ): void {
    if (chunk.length === 0) {
      return;
    }
    ExecutionLifecycleService.appendOutput(executionId, chunk);
  }

  // 【補足】バックグラウンドタスク一覧が変わったことを SDK イベントとして通知キューに積む（subagent-sdk-events.ts）。
  private enqueueBackgroundTasksChanged(): void {
    const taskRegistry = this.context.taskRegistry;
    if (!taskRegistry) {
      return;
    }
    enqueueBackgroundTasksChangedFromRegistry(
      this.context.config.getSessionId(),
      taskRegistry,
    );
  }

  // 【補足】進捗の 1 件（思考 or ツール呼び出し）を、バックグラウンド出力ログ用の 1 行テキストに変換する。
  private formatActivityForBackgroundOutput(
    activity: SubagentProgress['recentActivity'][number],
  ): string {
    if (activity.type === 'thought') {
      return `${activity.content}\n`;
    }

    const toolLabel = activity.displayName ?? activity.content;
    const argsSuffix = activity.args ? ` ${activity.args}` : '';
    switch (activity.status) {
      case 'completed':
        return `Completed ${toolLabel}${argsSuffix}\n`;
      case 'error':
        return `Failed ${toolLabel}${argsSuffix}\n`;
      case 'cancelled':
        return `Cancelled ${toolLabel}${argsSuffix}\n`;
      default:
        return `Running ${toolLabel}${argsSuffix}\n`;
    }
  }

  // 【補足】バックグラウンドで動いていたエージェントが終了したときの後処理。TaskRegistry・SDK イベント・
  // 永続化したタスク記録を更新し、親セッションへ完了通知（task notification）を送って実行を完了扱いにする。
  private async completeBackgroundAgentTask(
    executionId: number,
    outcome: LocalAgentRunOutcome,
    parentToolUseId?: string,
    backgroundWakeBusinessId?: string,
    continuationId?: string,
  ): Promise<void> {
    const status =
      outcome.terminateReason === AgentTerminateMode.GOAL
        ? 'completed'
        : 'failed';
    const maxTurns = outcome.terminationDetails?.maxTurns;
    const summary =
      outcome.terminateReason === AgentTerminateMode.MAX_TURNS &&
      maxTurns !== undefined
        ? `Agent "${this.buildBackgroundExecutionLabel()}": ${formatMaxTurnsReachedNotice(maxTurns)}`
        : status === 'completed'
          ? `Agent "${this.buildBackgroundExecutionLabel()}" finished`
          : `Agent "${this.buildBackgroundExecutionLabel()}" failed: ${outcome.finalResult || 'Unknown error'}`;
    const endTime = Date.now();

    // Update unified TaskRegistry
    // 統合 TaskRegistry を更新する
    this.context.taskRegistry?.update(`a-${outcome.agentId}`, {
      status: status === 'completed' ? 'completed' : 'failed',
      endTime,
      notified: false,
      result: outcome.finalResult,
      worktreePath: outcome.worktreePath,
    } as Partial<AgentUnifiedTask>);
    this.enqueueBackgroundTasksChanged();

    enqueueSubagentSdkEvent(
      this.context.config.getSessionId(),
      createTaskUpdatedEvent({
        sessionId: this.context.config.getSessionId(),
        taskId: outcome.taskId,
        status: status === 'completed' ? 'completed' : 'failed',
        endTime,
      }),
    );

    await flushTaskOutput(outcome.taskId);

    ExecutionLifecycleService.markNotified(executionId);
    enqueuePendingNotification({
      prompt: buildTaskNotificationXml({
        taskId: outcome.taskId,
        outputPath: outcome.outputPath ?? '',
        status,
        summary,
        toolUseId: parentToolUseId,
        result: outcome.finalResult,
        usage: {
          totalTokens: outcome.totalTokens ?? 0,
          toolUses: outcome.toolCalls ?? 0,
          durationMs: outcome.durationMs ?? 0,
        },
      }),
      commandMode: 'task-notification',
      priority: 'next',
      sessionId: this.context.config.getSessionId(),
      targetAgentId: this._ownerAgentId,
      backgroundWakeBusinessId,
      continuationId,
      ...(this._customContext !== undefined
        ? { customContext: snapshotCustomContext(this._customContext) }
        : {}),
    });
    this.context.taskRegistry?.markNotified(`a-${outcome.agentId}`);

    ExecutionLifecycleService.completeExecution(executionId, {
      exitCode: status === 'completed' ? 0 : 1,
      error: status === 'completed' ? null : new Error(outcome.finalResult),
    });
  }

  // 【補足】バックグラウンド実行が例外で終わったときの後処理（中断か失敗かを判定して状態を更新し、通知する）。
  private async failBackgroundAgentTask(
    executionId: number,
    agentId: string,
    taskId: string,
    outputPath: string,
    agentName: string,
    error: unknown,
    parentToolUseId?: string,
    abortReason?: unknown,
    backgroundWakeBusinessId?: string,
    existingContinuationId?: string,
  ): Promise<void> {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const isAbort =
      (error instanceof Error && error.name === 'AbortError') ||
      errorMessage.includes('Aborted');
    const isCooperativeShutdown =
      isAbort && abortReason === 'shutdown-approved';
    const registryTask = this.context.taskRegistry?.get(`a-${agentId}`);
    const alreadyStopped = registryTask?.status === 'killed';

    const label = this.buildBackgroundExecutionLabel();
    const summary = isAbort
      ? `Agent "${label}" was stopped`
      : `Agent "${label}" failed: ${errorMessage || 'Unknown error'}`;
    const endTime = Date.now();
    const terminalStatus = isAbort ? 'killed' : 'failed';

    const continuationId =
      existingContinuationId ??
      (!isAbort && backgroundWakeBusinessId
        ? backgroundContinuationRegistry.register(
            this.context.config.getSessionId(),
            backgroundWakeBusinessId,
            this.context.config.getBuiltinSessionContext(),
          )
        : undefined);
    let queued = false;
    try {
      if (!alreadyStopped) {
        this.context.taskRegistry?.update(`a-${agentId}`, {
          status: terminalStatus,
          endTime,
          notified: isCooperativeShutdown,
          ...(!isCooperativeShutdown ? { error: errorMessage } : {}),
        } as Partial<AgentUnifiedTask>);
        this.enqueueBackgroundTasksChanged();
        enqueueSubagentSdkEvent(
          this.context.config.getSessionId(),
          createTaskUpdatedEvent({
            sessionId: this.context.config.getSessionId(),
            taskId,
            status: terminalStatus,
            endTime,
          }),
        );
      }

      await flushTaskOutput(taskId);
      ExecutionLifecycleService.markNotified(executionId);
      if (!isAbort) {
        enqueuePendingNotification({
          prompt: buildTaskNotificationXml({
            taskId,
            outputPath,
            status: 'failed',
            summary,
            toolUseId: parentToolUseId,
            result: errorMessage,
          }),
          commandMode: 'task-notification',
          priority: 'next',
          sessionId: this.context.config.getSessionId(),
          targetAgentId: this._ownerAgentId,
          backgroundWakeBusinessId,
          continuationId,
          ...(this._customContext !== undefined
            ? { customContext: snapshotCustomContext(this._customContext) }
            : {}),
        });
      }
      queued = !isAbort;
      this.context.taskRegistry?.markNotified(`a-${agentId}`);

      this.appendBackgroundExecutionOutput(
        executionId,
        isCooperativeShutdown
          ? `Agent '${agentName}' stopped\n`
          : `${isAbort ? 'Cancelled' : `Agent '${agentName}' failed`}: ${sanitizeErrorMessage(errorMessage)}\n`,
      );
      if (isAbort) {
        await flushTaskOutput(taskId);
      }
      ExecutionLifecycleService.completeExecution(executionId, {
        aborted: isAbort && !isCooperativeShutdown,
        exitCode: isCooperativeShutdown ? 0 : isAbort ? 130 : 1,
        error: isCooperativeShutdown
          ? null
          : error instanceof Error
            ? error
            : new Error(String(errorMessage)),
      });
    } finally {
      if (!queued && continuationId)
        backgroundContinuationRegistry.discard([continuationId]);
    }
  }

  // 【補足】1 回分のエージェント実行。定義に実行時の色や権限モード（mode パラメータ）を上書きした上で、
  // local-agent-runner.ts の runLocalAgentInvocation() → run-agent.ts の runAgent() を呼ぶ。
  // チームメイトのループからは、再開状態（resumeState）を付けて何度も呼ばれる。
  private async runLocalAgentCore(params: {
    agentArgs: AgentInputs;
    signal: AbortSignal;
    tracker: ProgressTracker;
    taskId: string;
    agentId: string;
    executionId: number;
    outputPath: string;
    parentToolUseId?: string;
    updateOutput?: (output: ToolLiveOutput) => void;
    emitSdkSideEvents: boolean;
    emitSdkTaskStarted: boolean;
    emitSdkTaskNotification: boolean;
    taskType: AgentUnifiedTask['type'];
    teamName?: string;
    resumeState?: AgentResumeState;
    includeTeammateContext?: boolean;
    preserveTaskOnTeammateIdle?: boolean;
    runtimeColor?: AgentColor;
    resolvedModel: string;
    runInBackground: boolean;
  }): Promise<LocalAgentRunOutcome> {
    const {
      agentArgs,
      signal,
      tracker,
      taskId,
      agentId,
      executionId,
      outputPath,
      parentToolUseId,
      updateOutput,
      emitSdkSideEvents,
      emitSdkTaskStarted,
      emitSdkTaskNotification,
      taskType,
      teamName,
      resumeState,
      includeTeammateContext,
      preserveTaskOnTeammateIdle,
      runtimeColor,
      resolvedModel,
      runInBackground,
    } = params;
    const baseDefinition = this.definition as LocalAgentDefinition;
    const definition =
      (runtimeColor && runtimeColor !== baseDefinition.color) ||
      this.params.mode !== undefined
        ? {
            ...baseDefinition,
            ...(runtimeColor && runtimeColor !== baseDefinition.color
              ? { color: runtimeColor }
              : {}),
            ...(this.params.mode !== undefined
              ? {
                  permissionMode: this.params.mode,
                }
              : {}),
          }
        : baseDefinition;
    return runAgent({
      definition,
      context: this.context,
      agentArgs,
      tracker,
      signal,
      taskId,
      agentId,
      outputPath,
      description: this.params.description,
      invocationName: this.getRuntimeAgentName(),
      teamName,
      taskType,
      cwdOverride: this.params.cwd,
      isolationOverride: this.params.isolation,
      isForkPath: this.isForkPath,
      parentToolUseId,
      appendOutput: (chunk) =>
        this.appendBackgroundExecutionOutput(executionId, chunk),
      updateOutput,
      emitSdkSideEvents,
      emitSdkTaskStarted,
      emitSdkTaskNotification,
      resumeState,
      includeTeammateContext,
      preserveTaskOnTeammateIdle,
      parentRequestSetId: this._parentRequestSetId,
      parentModel: this._parentModel,
      resolvedModel,
      ownerAgentId: this._ownerAgentId,
      runInBackground,
      parentBusinessInfo: this._parentBusinessInfo,
      customContext: this._customContext,
      onExtensionResult: this._onExtensionResult,
    });
  }

  // 【補足】同一プロセス内チームメイトのメインループ。
  // 1. 状態を running にして runLocalAgentCore() を実行
  // 2. 目標達成（GOAL）以外で終わったらループ終了。GOAL ならトランスクリプトから再開状態を作る
  // 3. アイドル通知をチームリーダーへ送り、waitForTeammateInput() で次の入力を待つ
  // 4. 入力が来たらそれを新しいクエリとして 1 に戻る
  // 中断（signal.aborted）されるまで繰り返し、finally でシェル停止・状態を stopped に更新する。
  private async runInProcessTeammateLoop(
    params: Parameters<AgentInvocation['runLocalAgentCore']>[0] & {
      teamName: string;
      memberName: string;
    },
  ): Promise<LocalAgentRunOutcome> {
    const unregisterController = registerTeammateController(params.agentId);
    let agentArgs = params.agentArgs;
    let resumeState: AgentResumeState | undefined;
    let includeTeammateContext = true;

    try {
      while (!params.signal.aborted) {
        await updateAgentTeamMemberStatus({
          teamName: params.teamName,
          memberName: params.memberName,
          status: 'running',
        });
        this.context.taskRegistry?.update(`a-${params.agentId}`, {
          isIdle: false,
        } as Partial<AgentUnifiedTask>);

        const outcome = await this.runLocalAgentCore({
          ...params,
          agentArgs,
          resumeState,
          includeTeammateContext,
          emitSdkTaskNotification: false,
          preserveTaskOnTeammateIdle: true,
        });
        includeTeammateContext = false;
        if (outcome.terminateReason !== AgentTerminateMode.GOAL) {
          return outcome;
        }

        const transcript = await readSubagentTranscript(
          getSubagentArtifactContext(this.context.config),
          this.context.config.getSessionId(),
          params.agentId,
        );
        resumeState = toAgentResumeState(transcript);

        await publishTeammateIdleNotification({
          config: this.context.config,
          teamName: params.teamName,
          memberName: params.memberName,
          agentId: params.agentId,
          taskId: params.taskId,
          idleReason: 'available',
          summary:
            outcome.teammateIdleSummary ??
            deriveTeammateIdleSummary(transcript?.messages ?? []),
        });
        this.context.taskRegistry?.update(`a-${params.agentId}`, {
          isIdle: true,
          result: outcome.finalResult,
        } as Partial<AgentUnifiedTask>);

        const nextInput = await this.waitForTeammateInput({
          teamName: params.teamName,
          memberName: params.memberName,
          agentId: params.agentId,
          signal: params.signal,
        });
        agentArgs = { query: nextInput.prompt };
        if (nextInput.businessInfo)
          this._parentBusinessInfo = nextInput.businessInfo;
      }
      throw new DOMException('Teammate stopped', 'AbortError');
    } finally {
      unregisterController();
      await ExecutionLifecycleService.stopShellsForAgent(
        this.context.config.getSessionId(),
        params.agentId,
      );
      if (params.signal.aborted) {
        await updateAgentTeamMemberStatus({
          teamName: params.teamName,
          memberName: params.memberName,
          status: 'stopped',
        }).catch(() => {});
      }
    }
  }

  // 【補足】チームメイトの次の入力を待つ。優先順: (1) 受信箱（inbox）の未読メッセージ
  // → (2) 共有タスクリストから取得できるタスク → (3) どちらも無ければコントローラーのシグナルを待って再確認。
  private async waitForTeammateInput(params: {
    teamName: string;
    memberName: string;
    agentId: string;
    signal: AbortSignal;
  }): Promise<{ prompt: string; businessInfo?: Readonly<BusinessInfo> }> {
    while (!params.signal.aborted) {
      const messages = await readTeamInbox({
        teamName: params.teamName,
        memberName: params.memberName,
        unreadOnly: true,
        markRead: true,
        oneBusinessBatch: true,
      });
      if (messages.length > 0) {
        return {
          prompt: formatTeamMailboxMessages(messages),
          businessInfo: messages[0]?.businessInfo,
        };
      }

      const task = await claimNextAvailableTask(
        this.context.config,
        params.memberName,
      );
      if (task) {
        return {
          prompt: buildClaimedTaskPrompt(task),
          businessInfo: task.businessInfo,
        };
      }

      await waitForTeammateControllerSignal(params.agentId, params.signal);
    }
    throw new DOMException('Teammate stopped', 'AbortError');
  }

  // -------------------------------------------------------------------------
  // Shared helpers
  // -------------------------------------------------------------------------
  // 共有ヘルパー
}

// ---------------------------------------------------------------------------
// spawnForkSubtask — user-facing fork spawn for the /subtask command
// ---------------------------------------------------------------------------
// spawnForkSubtask — /subtask コマンド用の、ユーザーが直接起動する fork

export interface SpawnForkSubtaskResult {
  /** Derived runtime name (deriveForkName). （導出された実行時の名前（deriveForkName）。） */
  name: string;
  /** Background task agent id (empty string if the launch result omits it). （バックグラウンドタスクのエージェント ID（起動結果に無ければ空文字）。） */
  agentId: string;
}

/**
 * Assemble the Agent-tool params for a fork subtask. Extracted + exported so a
 * unit test can assert the label synthesis and the load-bearing
 * `run_in_background: true` link without mocking the whole `executeLocal`
 * surface. The Agent schema requires both `description` and `prompt`, so both
 * are synthesized from the free-form directive.
 *
 * 日本語
 * fork サブタスク用の Agent ツールパラメータを組み立てる。`executeLocal` 全体をモックせずに、
 * ラベル生成と重要な `run_in_background: true` の結び付きをユニットテストで確認できるよう、
 * 切り出して export している。Agent のスキーマは `description` と `prompt` の両方を必須とするため、
 * 自由形式の指示文から両方を生成する。
 */
export function buildForkSubtaskParams(directive: string): AgentToolParams {
  return {
    description: truncateDirectiveLabel(directive),
    prompt: directive,
    name: deriveForkName(directive),
    run_in_background: true,
  };
}

/**
 * Spawn an in-session async fork subagent from a user directive, bypassing the
 * model. Forces the fork path (`FORK_AGENT` + `isForkPath`) regardless of
 * `isForkSubagentEnabled()` — that env gate only governs the model's implicit
 * fork experiment, whereas `/subtask` is a first-class command.
 *
 * The child inherits the parent's full context (rendered system prompt, tool
 * schemas, conversation messages) via the same `AgentLoopContext` the model
 * path uses, runs in the background, and reports back through the existing
 * task-notification machinery.
 *
 * Callers (the `/subtask` command) surface user-facing guard messages; the
 * defensive backstop below throws for any other caller.
 *
 * 日本語
 * ユーザーの指示から、モデルを経由せずにセッション内の非同期 fork サブエージェントを起動する。
 * `isForkSubagentEnabled()` に関係なく fork 経路（`FORK_AGENT` + `isForkPath`）を強制する。
 * その環境変数ゲートはモデルによる暗黙 fork の実験機能だけを制御するもので、`/subtask` は
 * 正式なコマンドだから。
 *
 * 子はモデル経路と同じ `AgentLoopContext` を通じて親の全コンテキスト（描画済みシステムプロンプト・
 * ツールスキーマ・会話メッセージ）を引き継ぎ、バックグラウンドで動き、既存のタスク通知の仕組みで
 * 結果を報告する。
 *
 * 呼び出し元（`/subtask` コマンド）がユーザー向けのガードメッセージを出す。下の防御的な
 * 最終チェック（backstop）は、それ以外の呼び出し元に対して throw する。
 * 【補足】呼び出し元: packages/harness/cli/src/ui/commands/subtaskCommand.ts。
 */
export async function spawnForkSubtask(
  agentContext: AgentLoopContext,
  directive: string,
  opts?: { signal?: AbortSignal },
): Promise<SpawnForkSubtaskResult> {
  if (!isAgentSessionsEnabled()) {
    throw new Error(
      `/subtask requires agent sessions, which are disabled by ${ENV_ENABLE_AGENT_SESSIONS}=0.`,
    );
  }
  // Backstop: never fork from inside a forked worker (anti-recursion).
  // 最終チェック: fork されたワーカーの中からは決して fork しない（再帰防止）。
  const messages = agentContext.getConversationMessages?.() ?? [];
  if (isInForkChild(messages)) {
    throw new Error('Cannot start a subtask from inside a forked worker.');
  }

  const params = buildForkSubtaskParams(directive);
  const invocation = new AgentInvocation(
    params,
    FORK_AGENT,
    agentContext,
    /* isForkPath （fork 経路を強制する） */ true,
  );

  // Call execute() directly (not executeWithContext): a user-initiated subtask
  // has no parent tool-use, so parent request-set / tool-use attribution is
  // intentionally left undefined. With run_in_background,
  // execute() resolves quickly via the background race while the run detaches.
  // executeWithContext ではなく execute() を直接呼ぶ。ユーザーが起動したサブタスクには親のツール呼び出しが
  // 無いため、親のリクエストセットやツール呼び出しへの帰属は意図的に undefined のままにする。
  // run_in_background 指定により、実行本体は切り離され、execute() はバックグラウンドの競合（race）を経て
  // すぐに返る。
  const result = await invocation.execute(
    opts?.signal ?? new AbortController().signal,
  );
  const agentId =
    (result.data as { taskId?: string } | undefined)?.taskId ?? '';
  return { name: params.name ?? deriveForkName(directive), agentId };
}
