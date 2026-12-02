/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { ToolNames } from '../../tools/tool-names.js';
import { matchesToolPattern } from '../../permissions/rule-parser.js';
import type { ToolResult } from '../../tools/tools.js';
import type { ToolConfig } from './agent-types.js';
import { ApprovalMode } from '../../config/approval-mode.js';
import type { Config } from '../../config/config.js';
import { getTeammateContext, isTeammate } from '../team/identity.js';
import {
  getCurrentAgentId,
  isTopLevelSession,
  spawnBlockReason,
} from './agent-context.js';

export const SUBAGENT_PLAN_LIFECYCLE_TOOLS: ReadonlySet<string> = new Set([
  ToolNames.ENTER_PLAN_MODE,
  ToolNames.EXIT_PLAN_MODE,
]);

/**
 * Tools that must never be available to non-team subagents (including
 * forked agents spawned via the Agent tool). Moved here (from agent-core)
 * so the tool_call bridge (tools/tool-call.ts) can enforce the same
 * exclusion without a circular import (agent-core imports coreToolScheduler,
 * which imports tool-call).
 * - AgentTool is depth-gated rather than unconditionally excluded:
 *   `isExcluded()` in `prepareTools()` re-admits it while
 *   `canSpawnNestedAgent()` permits another nesting level, and consults
 *   this set only for every other tool. The entry here remains the
 *   fail-closed floor for consumers of the raw set.
 * - Cron tools are session-scoped and should only run from the main session.
 * - TaskStop and SendMessage are parent-side control-plane tools for managing
 *   background subagents; subagents have no agent IDs to manage natively, so
 *   exposing them only widens the surface for cross-agent interference if an
 *   ID leaks via prompt or transcript.
 * - Team management (team_create/team_delete) and task coordination
 *   (task_create/task_update/task_list) are leader/teammate tools. A
 *   non-team Agent subagent has no teammate identity, so isTeammate()
 *   returns false and these tools would treat it as the leader — letting
 *   it delete or rewrite the active team.
 * - Plan lifecycle tools are owned by the caller/main session. A subagent
 *   should return its plan to the caller instead of entering or exiting mode.
 * - Todo state is also parent-owned because subagents share the session's
 *   persisted Todo sidecar.
 *
 * 日本語
 * チーム外のサブエージェントに公開してはいけないツールです。Agent ツールで起動する分岐も含まれます。tool_call の取り次ぎ（tools/tool-call.ts）も循環インポートなしで同じ除外を適用できるよう、agent-core からここに移しました。agent-core は coreToolScheduler を読み込み、そこから tool-call を読み込みます。
 * AgentTool は入れ子の深さによって許可を決めます。prepareTools() は子を起動できる深さの間だけこのツールを許可し、それ以外のツールにはこの集合の判定を使います。集合を直接参照する側では、AgentTool も既定で拒否されます。
 * Cron ツールはセッション単位で、メインセッションからだけ動かします。TaskStop と SendMessage は、親がバックグラウンドサブエージェントを管理するためのツールなので、サブエージェントへ公開せずエージェント間の干渉を防ぎます。
 * チームの管理（team_create、team_delete）とタスクの調整（task_create、task_update、task_list）はリーダーやチームメンバーのツールです。チーム外のエージェントからこれらを使えないようにします。計画モードの開始と終了は呼び出し元のメインセッションが担当し、サブエージェントは計画を親へ返します。永続化する Todo の補助ファイルを共有するので、Todo の状態も親が管理します。
 */
export const EXCLUDED_TOOLS_FOR_SUBAGENTS: ReadonlySet<string> = new Set([
  ToolNames.AGENT,
  ToolNames.CRON_CREATE,
  ToolNames.CRON_LIST,
  ToolNames.CRON_DELETE,
  ToolNames.AUTOFIX_PR,
  ToolNames.LIST_AGENTS,
  ToolNames.TASK_STOP,
  ToolNames.SEND_MESSAGE,
  ToolNames.TEAM_CREATE,
  ToolNames.TEAM_DELETE,
  ToolNames.TEAM_PLAN_APPROVAL,
  ToolNames.REQUEST_SHUTDOWN,
  ToolNames.TASK_CREATE,
  ToolNames.TASK_UPDATE,
  ToolNames.TASK_LIST,
  ToolNames.TODO_WRITE,
  ...SUBAGENT_PLAN_LIFECYCLE_TOOLS,
  // Worktree management belongs to the parent session — a subagent must
  // never enter or exit the user's worktree state independently.
  //
  // 日本語
  // ワークツリーの管理は親セッションが担当します。
  // サブエージェントがユーザーのワークツリー状態に独自に入ったり抜けたりしてはいけません。
  ToolNames.ENTER_WORKTREE,
  ToolNames.EXIT_WORKTREE,
  // V1 session artifacts and sources are owned by the parent daemon session.
  //
  // 日本語
  // V1 のセッション成果物とソースは、親のデーモンセッションが所有します。
  ToolNames.ARTIFACT,
  ToolNames.RECORD_ARTIFACT,
  ToolNames.RECORD_SOURCE,
  // FIX-8 (SEC-I1): WORKFLOW is excluded to prevent unbounded recursive
  // fan-out: a subagent spawned by Workflow that calls Workflow would create
  // O(k^n) subagents.
  //
  // 日本語
  // FIX-8（SEC-I1）の対応です。ワークフローの起動が
  // 再帰的に増え続けないよう、WORKFLOW を除外します。
  // 入れ子が増えるとサブエージェント数は O(k^n) になります。
  ToolNames.WORKFLOW,
  // Recall state and shared memory writes belong to the parent session.
  //
  // 日本語
  // 想起の状態と共有メモリへの書き込みは親セッションが管理します。
  ToolNames.SEARCH_MEMORY,
  ToolNames.MANAGE_MEMORY,
]);

/**
 * Whether an agent running with `toolConfig` is declared the Skill tool.
 *
 * Mirrors the *Direct-mode* declaration filter `AgentCore.prepareTools()`
 * applies to the Skill tool, so it answers from the `ToolConfig` alone and
 * does not re-run it. A filter added there propagates here only by hand.
 *
 * Shared by `AgentCore.willHaveSkillTool()` (whether the agent is shown the
 * `<available_skills>` listing) and `SubagentManager.createAgentHeadless()`
 * (whether the agent's Config holds a `SkillManager`, which decides whether a
 * bundled reference reaches it as a pointer or inline). One predicate, so the
 * listing and the pointer cannot disagree about whether a skill can actually
 * be loaded — the disagreement #12424 reports.
 *
 * Tool mode is an input; registry state deliberately is not. A
 * `permissions.deny` or `excludeTools` entry is a registry property, and
 * `resolveBundledReferenceRoute` answers the route from it. The per-agent
 * policy is the one input that resolver cannot see (#12424).
 *
 * Of the two `ToolMode.CodeModeOnly` arms, this predicate covers the `exec`
 * gateway: `prepareTools()` additionally admits every `code-mode-callable`
 * registry tool when the configured names include `exec`
 * (`inheritsCodeModeBindings`, `agent-core.ts`), and `getToolExposure(SKILL)`
 * is `code-mode-callable` because SKILL is in neither `HIDDEN_TOOLS` nor
 * `DIRECT_ONLY_TOOLS`. So an agent whose finite list names `exec` but not
 * `skill` reaches the Skill tool, and callers must pass the mode — with it
 * omitted this answers `false` for that shape, which would withhold the manager
 * and, through the `config.ts` registration guard, the Skill tool itself.
 *
 * The `exec` arm also holds when a `tools.eager` allowlist demotes `skill`:
 * `prepareTools()` keeps eager-demoted tools in the code-mode allowlist
 * (#12898), where they stay callable and discoverable through `tool_search`,
 * so the pointer this answer leads to can be followed (#12809).
 *
 * Matching is exact, as `prepareTools()`'s is: `SubagentManager` resolves
 * configured names to canonical tool names before they reach a `ToolConfig`.
 *
 * Where this cannot tell, it answers true. A wrong `true` costs a pointer the
 * agent cannot follow at the `SubagentManager` call site, and at
 * `AgentCore.willHaveSkillTool()` additionally an `<available_skills>` block in
 * the cached prompt prefix listing skills the agent cannot load; a wrong `false`
 * takes skills away from an agent that could load them.
 *
 * 日本語
 * toolConfig で実行するエージェントに Skill を宣言するかどうかを判定します。
 * AgentCore.prepareTools() が Direct モードで Skill に適用する宣言の絞り込みと同じ判断を、ToolConfig だけで行います。宣言処理自体は再実行しないので、あちらに条件を足したときはここも更新します。
 * AgentCore.willHaveSkillTool() は <available_skills> の一覧を示すか決めるために使います。SubagentManager.createAgentHeadless() は Config に SkillManager を持たせ、同梱の資料を参照として渡すか本文へ埋め込むかを決めます。判定を共有して、一覧にあるスキルや参照先をエージェントが読み込めるかについて、#12424 のような不一致を防ぎます。
 * ツールモードを入力にし、レジストリは参照しません。permissions.deny と excludeTools はレジストリ側の設定で、resolveBundledReferenceRoute が利用経路を決めるときに参照します。エージェントごとのポリシーだけは、そちらの処理から見えません（#12424）。
 * CodeModeOnly では、構成に応じて exec の取り次ぎから Skill を利用できる場合もあるため、呼び出し元はツールモードを渡します。渡さないと利用できないと判断し、SkillManager が付かず config.ts の登録判定で Skill 自体も登録されません。
 * tools.eager によって skill が遅延公開になった場合も、コードモードでの利用経路は維持します（#12898）。tool_search で検出できるため、ここで許可した参照先をたどれます（#12809）。
 * prepareTools() と同様、名前は完全一致で照合します。SubagentManager が、ToolConfig に渡す前に設定の名前を正式なツール名へ変換します。
 * 判定できない場合は true を返します。誤って true を返すと SubagentManager が利用できない参照を渡し、AgentCore.willHaveSkillTool() では利用できないスキルの一覧をキャッシュ対象の先頭へ追加します。誤って false を返すと、本来使えるスキルを利用できなくなります。
 */
export function toolConfigAllowsSkill(
  toolConfig: ToolConfig | undefined,
  codeModeOnly = false,
): boolean {
  if (EXCLUDED_TOOLS_FOR_SUBAGENTS.has(ToolNames.SKILL)) {
    return false;
  }
  // No per-agent config inherits the whole registry.
  //
  // 日本語
  // エージェント専用の設定がなければ、レジストリ全体を継承します。
  if (!toolConfig) {
    return true;
  }
  if (matchesAgentToolBlocklist(toolConfig.disallowedTools, ToolNames.SKILL)) {
    return false;
  }
  const names = toolConfig.tools.filter(
    (tool): tool is string => typeof tool === 'string',
  );
  // Only a wildcard inherits the registry, exactly as `prepareTools()` does.
  // Neither an explicit empty list (the documented deny-all contract) nor a
  // list holding only inline declarations inherits: both take the explicit
  // branch there, which declares no registry tool.
  //
  // 日本語
  // prepareTools() と同様、ワイルドカードだけがレジストリを継承します。
  // 明示された空のリストは仕様上すべて拒否します。インライン宣言だけのリストも
  // レジストリを継承しません。どちらも明示指定の経路を通り、
  // レジストリにあるツールは宣言しません。
  const inheritsRegistry = names.includes('*');
  // Under CodeModeOnly, naming `exec` inherits every code-mode-callable
  // binding (`prepareTools()`), and `skill` is one of them.
  //
  // 日本語
  // CodeModeOnly の prepareTools() は、exec を指定した場合にコードモードで呼べるツールを継承します。
  // skill もこの条件に当てはまります。
  const reachesThroughExec = codeModeOnly && names.includes(ToolNames.EXEC);
  return (
    inheritsRegistry || names.includes(ToolNames.SKILL) || reachesThroughExec
  );
}

/**
 * Tools excluded from teammates. Teammates need send_message and the
 * task_* coordination tools to do their job, but they must not be able
 * to create or destroy the team itself — only the leader can do that.
 * Plan lifecycle tools remain caller-owned for teammates too.
 *
 * 日本語
 * チームメンバーから除外するツールです。send_message と task_* の調整用ツールは作業に必要ですが、チームの作成と削除はリーダーだけが行います。計画モードの開始と終了も、チームメンバーの呼び出し元が担当します。
 */
export const EXCLUDED_TOOLS_FOR_TEAMMATES: ReadonlySet<string> = new Set([
  ToolNames.AGENT,
  ToolNames.CRON_CREATE,
  ToolNames.CRON_LIST,
  ToolNames.CRON_DELETE,
  ToolNames.AUTOFIX_PR,
  ToolNames.LIST_AGENTS,
  ToolNames.TASK_STOP,
  ToolNames.TEAM_CREATE,
  ToolNames.TEAM_DELETE,
  ToolNames.TEAM_PLAN_APPROVAL,
  ToolNames.REQUEST_SHUTDOWN,
  ToolNames.TODO_WRITE,
  ...SUBAGENT_PLAN_LIFECYCLE_TOOLS,
  // Worktree management belongs to the parent session.
  //
  // 日本語
  // ワークツリーの管理は親セッションが担当します。
  ToolNames.ENTER_WORKTREE,
  ToolNames.EXIT_WORKTREE,
  ToolNames.RECORD_SOURCE,
  // Same recursion guard as EXCLUDED_TOOLS_FOR_SUBAGENTS: the teammate
  // identity propagates through AsyncLocalStorage into anything it
  // spawns, so prepareTools() would keep choosing THIS exclusion set
  // for nested agents — without WORKFLOW here, a teammate-launched
  // workflow re-arms the O(k^n) fan-out the subagent set prevents.
  //
  // 日本語
  // EXCLUDED_TOOLS_FOR_SUBAGENTS と同じ再帰の防止処理です。
  // チームメンバーの識別情報は AsyncLocalStorage を通じて
  // 起動した各エージェントへ引き継がれます。そのため prepareTools() は入れ子でも
  // この除外リストを選びます。WORKFLOW をここでも除外し、
  // チームメンバーから始まる O(k^n) の並行起動を防ぎます。
  ToolNames.WORKFLOW,
  // Teammates also share the leader's memory state.
  //
  // 日本語
  // チームメンバーもリーダーのメモリの状態を共有します。
  ToolNames.SEARCH_MEMORY,
  ToolNames.MANAGE_MEMORY,
]);

/**
 * The tool-exclusion set for the current execution context: subagents get
 * EXCLUDED_TOOLS_FOR_SUBAGENTS, teammates get EXCLUDED_TOOLS_FOR_TEAMMATES
 * (with EXIT_PLAN_MODE re-admitted for plan-required teammates). Shared by
 * prepareTools (declaration-level) and the tool_call bridge
 * (resolveDeferredToolCall, invocation-level) so both enforce the same set.
 *
 * 日本語
 * 現在の実行コンテキストで除外するツールです。サブエージェントには EXCLUDED_TOOLS_FOR_SUBAGENTS、チームメンバーには EXCLUDED_TOOLS_FOR_TEAMMATES を適用します。計画提出が必須のメンバーには EXIT_PLAN_MODE を許可します。prepareTools の宣言時と、tool_call の resolveDeferredToolCall による呼び出し時の両方で同じ集合を使います。
 */
export function getExcludedToolsForCurrentContext(): ReadonlySet<string> {
  if (!isTeammate()) {
    return EXCLUDED_TOOLS_FOR_SUBAGENTS;
  }
  if (!isPlanRequiredTeammateContext()) {
    return EXCLUDED_TOOLS_FOR_TEAMMATES;
  }

  const excluded = new Set(EXCLUDED_TOOLS_FOR_TEAMMATES);
  excluded.delete(ToolNames.EXIT_PLAN_MODE);
  return excluded;
}

export const READ_ONLY_INSPECTION_TOOLS: readonly string[] = [
  ToolNames.READ_FILE,
  ToolNames.GREP,
  ToolNames.GLOB,
  ToolNames.LS,
  ToolNames.LSP,
  ToolNames.TOOL_SEARCH,
  ToolNames.READ_MCP_RESOURCE,
];

const PLAN_REQUIRED_TEAMMATE_PRE_APPROVAL_TOOLS: ReadonlySet<string> = new Set([
  ToolNames.EXIT_PLAN_MODE,
  ToolNames.TASK_LIST,
  ...READ_ONLY_INSPECTION_TOOLS,
]);

const PRE_APPROVAL_TASK_CLAIM_KEYS: ReadonlySet<string> = new Set([
  'taskId',
  'status',
  'owner',
  'addBlocks',
  'addBlockedBy',
]);

export function isSubagentLikeExecutionContext(): boolean {
  return getCurrentAgentId() !== null || isTeammate();
}

/**
 * Whether `toolName` matches a per-agent `disallowedTools` blocklist, with
 * the exact match semantics AgentCore.prepareTools() applies at declaration
 * level: delegates to {@link matchesToolPattern} — exact match for non-MCP
 * names, MCP patterns via `matchesMcpPattern` with the caller-resolved alias
 * channel. Shared so a fork's inherited execution
 * allowlist (tools/agent/agent.ts) cannot drift from the parent's own
 * declaration/invocation enforcement.
 *
 * `toolAliases` is the tool's own advertised `permissionAliases`; deny lists
 * are fail-open on a lost match, so callers resolve them from the registry.
 *
 * 日本語
 * toolName がエージェントごとの disallowedTools の拒否に該当するか確認します。AgentCore.prepareTools() の宣言時と同じ一致条件を matchesToolPattern に委譲します。MCP 以外の名前は完全一致で、MCP のパターンは呼び出し元が解決した別名を使って matchesMcpPattern で照合します。分岐が継承する許可リスト（tools/agent/agent.ts）でも共有し、親の宣言と呼び出し時の判定からずれないようにします。
 * toolAliases はツール自身が公開する permissionAliases です。別名を取得できないと拒否ルールの一致を見落とすため、呼び出し元がレジストリから解決します。
 */
export function matchesAgentToolBlocklist(
  blocklist: readonly string[] | undefined,
  toolName: string,
  toolAliases?: readonly string[],
  mcpIdentity?: { serverName: string; serverToolName: string },
): boolean {
  if (!blocklist?.length) {
    return false;
  }
  return blocklist.some((pattern) =>
    matchesToolPattern(pattern, toolName, toolAliases, mcpIdentity),
  );
}

/**
 * The effective exclusion test, shared by `prepareTools()` (declaration
 * level) and the tool_call bridge (`resolveDeferredToolCall`, invocation
 * level) so the two layers cannot drift.
 *
 * Deliberately NOT gated on isSubagentLikeExecutionContext(): prepareTools()
 * only ever serves agents and must fail closed on a missing agent frame
 * (isTopLevelSession() below), while the bridge wraps this predicate in its
 * own context gate so the top-level leader session stays unaffected.
 *
 * AgentTool is depth-gated rather than unconditionally excluded — mirroring
 * `prepareTools()`: while `spawnBlockReason()` permits another nesting level
 * inside a genuine agent frame, AgentTool is re-admitted even though it is a
 * member of the raw exclusion sets. The raw-set entry remains the fail-closed
 * floor: when `maxSubagentDepth` is unknown (undefined) AgentTool stays
 * excluded, as do teammate and fork contexts (spawnBlockReason reports
 * 'teammate'/'fork' for them).
 *
 * 日本語
 * 実際にツールを除外するかを判定します。prepareTools() による宣言時と、tool_call の resolveDeferredToolCall による呼び出し時で共有し、判定のずれを防ぎます。
 * prepareTools() が扱うのはエージェントのための宣言で、エージェントのコンテキストがなければ安全側に倒してツールを除きます。下の isTopLevelSession() を参照してください。取り次ぎ側は別途コンテキストを確認し、最上位のリーダーセッションに影響させません。
 * AgentTool は深さの上限で許可を決めます。実際のエージェントのコンテキストで spawnBlockReason() がさらに一段の起動を認める場合に、除外集合に含まれていても利用できます。maxSubagentDepth が undefined で上限が分からない場合や、チームメンバーや分岐のコンテキストでは、集合の内容に従い除外します。spawnBlockReason は後者の理由を 'teammate' または 'fork' として返します。
 */
export function isToolExcludedForCurrentContext(
  toolName: string,
  maxSubagentDepth?: number,
): boolean {
  if (toolName === ToolNames.AGENT) {
    if (maxSubagentDepth === undefined) {
      return true;
    }
    const nestingAllowed =
      !isTopLevelSession() && spawnBlockReason(maxSubagentDepth) === null;
    return !nestingAllowed;
  }
  return getExcludedToolsForCurrentContext().has(toolName);
}

/**
 * The model-facing denial message for a tool refused by the exclusion set.
 * Shared by the tool_call bridge and tool_search's discovery-side filter so
 * both halves of the bridge report the same wording.
 *
 * 日本語
 * 除外ルールでツールを拒否した場合に、モデルに返すメッセージです。tool_call での呼び出しと tool_search での検出が共有し、取り次ぎの両側で同じ文言を返します。
 */
export function getExcludedToolUnavailableMessage(toolName: string): string {
  return `Tool "${toolName}" is not available to this agent.`;
}

export function isPlanRequiredTeammateContext(): boolean {
  return getTeammateContext()?.planModeRequired === true;
}

export function isPlanRequiredTeammateAwaitingApproval(
  config: Config,
): boolean {
  return (
    isPlanRequiredTeammateContext() &&
    config.getApprovalMode() === ApprovalMode.PLAN
  );
}

export function isPlanLifecycleToolUnavailableInSubagent(
  toolName: string,
): boolean {
  if (!isSubagentLikeExecutionContext()) return false;
  if (toolName === ToolNames.ENTER_PLAN_MODE) return true;
  if (toolName === ToolNames.EXIT_PLAN_MODE) {
    return !isPlanRequiredTeammateContext();
  }
  return false;
}

export function shouldUsePlanOnlyReminderInSubagentContext(): boolean {
  return isSubagentLikeExecutionContext() && !isPlanRequiredTeammateContext();
}

export function isLeaderOnlyToolUnavailableInSubagent(
  toolName: string,
): boolean {
  return (
    isSubagentLikeExecutionContext() &&
    toolName === ToolNames.TEAM_PLAN_APPROVAL
  );
}

export function getLeaderOnlyToolUnavailableMessage(toolName: string): string {
  return `${toolName} is only available to the team leader. Subagents and teammates cannot approve teammate plans.`;
}

export function getPlanRequiredTeammatePreApprovalMessage(
  toolName: string,
): string {
  return `${toolName} is not available while this plan-required teammate is waiting for leader approval. Finish investigation, call exit_plan_mode with the proposed plan, and wait for the leader to approve it before taking execution actions.`;
}

export function isPlanRequiredTeammatePreApprovalAllowedTool(
  toolName: string,
  params: unknown,
): boolean {
  if (PLAN_REQUIRED_TEAMMATE_PRE_APPROVAL_TOOLS.has(toolName)) {
    return true;
  }
  if (toolName !== ToolNames.TASK_UPDATE) {
    return false;
  }
  return isPreApprovalClaimOnlyTaskUpdate(params);
}

function isPreApprovalClaimOnlyTaskUpdate(params: unknown): boolean {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    return false;
  }

  const taskParams = params as Record<string, unknown>;
  for (const key of Object.keys(taskParams)) {
    if (!PRE_APPROVAL_TASK_CLAIM_KEYS.has(key)) {
      return false;
    }
  }

  const agentName = getTeammateContext()?.agentName;
  return (
    typeof taskParams['taskId'] === 'string' &&
    taskParams['status'] === 'in_progress' &&
    (taskParams['owner'] === undefined || taskParams['owner'] === agentName) &&
    isAbsentOrEmptyArray(taskParams['addBlocks']) &&
    isAbsentOrEmptyArray(taskParams['addBlockedBy'])
  );
}

function isAbsentOrEmptyArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.length === 0);
}

export function getSubagentPlanToolUnavailableMessage(
  toolName: string,
): string {
  return `${toolName} is not available inside subagents or team agents. Plan mode is owned by the caller/main session; return your plan, findings, or constraints to the caller in your normal response instead of entering or exiting plan mode.`;
}

export function buildSubagentPlanToolBlockedResult(
  toolName: string,
  logTag: string,
  logger: { warn(message: string): void },
): ToolResult {
  const message = getSubagentPlanToolUnavailableMessage(toolName);
  logger.warn(
    `[${logTag}] Blocked plan lifecycle tool call from subagent: ${toolName}`,
  );
  return {
    llmContent: message,
    returnDisplay: message,
    error: { message },
  };
}
