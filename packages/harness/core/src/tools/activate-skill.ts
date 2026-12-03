/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルが「スキル（SKILL.md で定義された手順書・指示のパッケージ）」を
// 起動するための Skill ツール（ActivateSkillTool）と、スキル実行の共通処理を定義する。
// スキルには 2 つの実行方式がある:
//   - インライン（inline）: スキル本文を会話にユーザーメッセージとして注入し、同じエージェントがそのまま従う。
//     スキルが指定するモデル/effort/許可ツールは contextModifier で後続ターンへ反映する。
//   - フォーク（fork, context: 'fork'）: 隔離されたサブエージェントを起動してスキルを実行し、結果テキストだけを返す。
// 主な呼び出し元:
//   - モデルからのツール呼び出し: ActivateSkillTool → ActivateSkillToolInvocation.executeSkill()
//   - スラッシュコマンド: packages/harness/cli/src/services/SkillCommandLoader.ts → executeForkedSkillDirect()
//   - 権限判定: permissions/config-checker-deps.ts → skillHasOnlySafeProperties()（承認不要か判定）
// インライン処理の本体は skills/inlineSkillActivation.ts、サブエージェント実行は agents/run-subagent.ts。

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type SkillResult,
  type ToolResult,
  type ToolInvocation,
  type ToolLiveOutput,
} from './tools.js';
import type { Config } from '../config/config.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { ToolUseContext } from './tool-types.js';
import { SKILL_TOOL_NAME } from './tool-names.js';
import { ToolErrorType } from './tool-error.js';
import { createToolParameterDiagnosticData } from './tool-parameter-diagnostics.js';
import { getActivateSkillDeclaration } from './definitions/dynamic-declaration-helpers.js';
import {
  registerFrontmatterHooks,
  clearFrontmatterHooks,
} from '../hooks/sessionHooks.js';
import type { BusinessInfo } from '../qoder/business-info.js';
import type { QueryEvent } from '../core/query-event.js';
import {
  buildAutoApproveAgentContext,
  resolveSkillForkAgent,
} from '../agents/agent-context-factory.js';
import {
  buildSubagentRegistries,
  buildSubagentSystemPrompt,
  type SubagentRegistries,
} from '../agents/agent-setup.js';
import { runSubagent } from '../agents/run-subagent.js';
import { createAgentId } from '../utils/agentId.js';
import { getCustomContextFromContext } from '../utils/sessionIdContext.js';
import { ProgressTracker } from '../agents/progressTracker.js';
import type { SkillDefinition } from '@qwen-code/resource';
import type { LocalAgentDefinition } from '../agents/types.js';
import {
  buildSkillPromptContent,
  activateInlineSkill,
  prepareSkillBody,
  createSkillShellPermissionCheck,
} from '../skills/inlineSkillActivation.js';
import { COMPLETE_TASK_TOOL_NAME } from './definitions/base-declarations.js';
import { boundedProducerPayload } from './producer-result-bounds.js';
import { ROOT_TOOL_CALL_SCOPE_ID } from '../tool-executor/types.js';
import { resolveAgentReasoning } from '../utils/frontmatterParsers.js';
import { SkillCallLifecycle } from '../skills/skillCallLifecycle.js';
import { buildSkillHookContext } from '../skills/skillHookContext.js';
import { captureSkillFeatureFacts } from '../extensions/extension-feature-builder.js';
import type { ExtensionExecutionRawRecord } from '../extensions/extension-features.js';
import { runLogger } from '../utils/runLogger.js';
import type { SkillHookContext } from '../hooks/types.js';

/**
 * Constructs a default LocalAgentDefinition for skill fork execution
 * when no agent definition is resolved from configuration.
 *
 * 日本語
 * 設定からエージェント定義が解決できなかった場合に、スキルのフォーク実行で使う既定の
 * LocalAgentDefinition を組み立てる（親のモデルを継承し、最大 10 ターン）。
 */
function buildDefaultSkillForkDefinition(): LocalAgentDefinition {
  return {
    kind: 'local',
    name: 'skill-fork',
    description: 'Forked skill execution',
    modelConfig: { model: 'inherit' },
    promptConfig: { systemPrompt: '', query: '${request}' },
    runConfig: { maxTurns: 10 },
  };
}

// 【補足】インライン実行時の構造化結果（UI/SDK 向け）。`...(cond && {...})` は cond が偽ならスプレッドしても
// 何も足されないことを利用した「条件付きプロパティ追加」のイディオム。
function buildInlineSkillResult(skill: SkillDefinition): SkillResult {
  return {
    success: true,
    commandName: skill.name,
    ...(skill.allowedTools?.length && { allowedTools: skill.allowedTools }),
    ...(skill.model && { model: skill.model }),
    status: 'inline',
  };
}

// 【補足】フォーク実行時の構造化結果。結果文字列はサイズ上限付きに切り詰める。summary 引数は現在使われていない。
function buildForkedSkillPayloadResult(
  skillName: string,
  summary: string,
  result: string,
): SkillResult {
  const boundedResult = boundedProducerPayload(result);
  return {
    success: true,
    commandName: skillName,
    status: 'forked',
    result: boundedResult,
  };
}

// 【補足】フォークしたサブエージェントに許可するツール一覧を決める。スキルの allowedTools を優先し、
// なければエージェント定義のツール一覧（文字列のもの）を使う。どちらもなければ undefined（制限なし）。
function getSkillForkAllowedTools(
  skill: SkillDefinition,
  definition: LocalAgentDefinition,
): string[] | undefined {
  if (skill.allowedTools && skill.allowedTools.length > 0) {
    return skill.allowedTools;
  }

  const definitionTools = definition.toolConfig?.tools.filter(
    (tool): tool is string => typeof tool === 'string',
  );
  return definitionTools && definitionTools.length > 0
    ? definitionTools
    : undefined;
}

// 【補足】スキル自身が allowedTools を指定している場合に限り、エージェント定義のツール設定を上書きした
// コピーを返す（元の定義オブジェクトは変更しない）。
function applySkillAllowedToolOverride(
  definition: LocalAgentDefinition,
  allowedTools: readonly string[] | undefined,
  hasSkillAllowedTools: boolean,
): LocalAgentDefinition {
  if (!hasSkillAllowedTools || !allowedTools || allowedTools.length === 0) {
    return definition;
  }
  return {
    ...definition,
    toolConfig: {
      tools: [...allowedTools],
    },
  };
}

/**
 * Shared setup → execute → cleanup logic for forked skill execution.
 * Both the direct (slash command) and Tool-lifecycle paths delegate here.
 *
 * Uses the unified subagent pipeline: buildSubagentRegistries() → runSubagent(),
 * aligned with how named subagents are executed via runAgent().
 *
 * 日本語
 * フォーク実行するスキルの「準備 → 実行 → 後片付け」の共通ロジック。
 * スラッシュコマンドからの直接実行と、ツールのライフサイクル経由の実行の両方がここに委譲する。
 * 統一されたサブエージェントのパイプライン buildSubagentRegistries() → runSubagent() を使い、
 * 名前付きサブエージェントを runAgent() で実行する方法と揃えている。
 * 【補足】処理の流れ:
 *   1. 使用回数を記録し、スキル本文を準備（引数展開、埋め込みシェルコマンドの実行など）してプロンプト化。
 *   2. 実行するエージェント定義・許可ツール・モデル・推論 effort を決める。
 *   3. スキルの frontmatter に hooks があれば一時的に登録。
 *   4. 自動承認付きのエージェントコンテキストとツールレジストリを作り、runSubagent() で実行。
 *   5. 正常終了（end_turn）またはターン上限（max_turns）なら結果テキストを返し、それ以外は例外。
 *   6. finally でフック登録解除・呼び出し済みスキル記録の消去・レジストリ破棄を必ず行う。
 * skillContext の failure_stage は、失敗時に「どの段階で失敗したか」をフック/テレメトリへ伝えるための状態。
 */
async function runForkedSkillCore(
  config: Config,
  skill: SkillDefinition,
  args: string | undefined,
  signal: AbortSignal,
  onEvent?: (event: QueryEvent) => void,
  parentRequestSetId?: string,
  parentBusinessInfo?: Readonly<BusinessInfo>,
  parentContext?: AgentLoopContext,
  customContext?: Readonly<Record<string, string>>,
  skillContext?: SkillHookContext,
): Promise<string> {
  const skillName = skill.name;
  const skillDir = skill.skillRoot;
  if (skillContext) skillContext.failure_stage = 'preparation';

  await config.getSkillManager().recordUsage(skillName);

  const skillBody = await prepareSkillBody(
    config,
    skill,
    skillName,
    skillDir,
    args,
    createSkillShellPermissionCheck(config, skill, parentContext),
  );
  const skillPrompt = buildSkillPromptContent(skill, skillBody);
  if (skillContext) skillContext.failure_stage = 'injection';

  // Fallback chain: skill.agent → first local agent → default definition.
  // フォールバックの順序: スキル指定のエージェント → 最初のローカルエージェント → 既定の定義。
  const resolvedAgent = resolveSkillForkAgent(config, skill.agent);
  let effectiveDefinition: LocalAgentDefinition =
    resolvedAgent ?? buildDefaultSkillForkDefinition();

  const requestedReasoning = resolveAgentReasoning(skill.effort, undefined);

  const effectiveAllowedTools = getSkillForkAllowedTools(
    skill,
    effectiveDefinition,
  );
  effectiveDefinition = applySkillAllowedToolOverride(
    effectiveDefinition,
    effectiveAllowedTools,
    Boolean(skill.allowedTools?.length),
  );

  // Resolve the model before it reaches inference. The agent definition may
  // carry the 'inherit' sentinel (general-purpose agent / default fork
  // definition), which means "use the parent session's model". This sentinel
  // must never be passed to the inference layer: Provider selection treats
  // 'inherit' as an unknown model and rejects it. Resolve it to the parent
  // session's model here, mirroring how the agent registry resolves 'inherit'.
  //
  // 日本語
  // 推論層に渡る前にモデルを解決する。エージェント定義は 'inherit'（番兵値: 汎用エージェントや既定の
  // フォーク定義が持つ）を含むことがあり、これは「親セッションのモデルを使う」という意味。この番兵値を
  // 推論層へ渡してはならない（プロバイダー選択は 'inherit' を未知のモデルとして拒否する）。そこで
  // エージェントレジストリの 'inherit' 解決方法にならい、ここで親セッションのモデルに置き換える。
  const requestedModel =
    skill.model ?? effectiveDefinition.modelConfig?.model ?? 'default';
  const model =
    requestedModel === 'inherit' ? config.getModel() : requestedModel;

  // 【補足】スキルのフックをこのフォーク専用の ID で登録し、finally で同じ ID を使って確実に解除する。
  const hookAgentId = `skill:${skillName}:fork`;
  const hookSystem = config.getHookSystem?.();
  let registries: SubagentRegistries | undefined;

  try {
    if (skill.hooks && Object.keys(skill.hooks).length > 0 && hookSystem) {
      registerFrontmatterHooks(
        hookSystem,
        hookAgentId,
        skill.hooks,
        true,
        true,
      );
    }

    // Skill grants are local to the fork. Inherit the caller's registry and
    // permission manager so a per-spawn deny/clamp survives this rules override.
    // スキルによる許可はフォーク内に限定される。呼び出し元のレジストリと権限マネージャーを継承するので、
    // 起動ごとの拒否/制限（deny/clamp）はこのルール上書きの後も有効なまま残る。
    // 【補足】許可ツールがある場合、終了に必要な complete_task も必ず許可に含める。
    const promptId = `skill-${skillName}`;
    const permissionAllowedTools = effectiveAllowedTools
      ? [...effectiveAllowedTools, COMPLETE_TASK_TOOL_NAME]
      : undefined;
    const agentLoopContext = buildAutoApproveAgentContext(
      config,
      `skill-${skillName}`,
      permissionAllowedTools,
      parentContext,
    );
    const agentId = createAgentId();
    registries = await buildSubagentRegistries(
      effectiveDefinition,
      agentLoopContext,
      promptId,
      {
        agentId,
      },
    );
    const systemPrompt = await buildSubagentSystemPrompt(
      effectiveDefinition,
      registries.toolRegistry,
      agentLoopContext,
      model,
    );

    // 【補足】サブエージェントを実行。onEvent で最初の user イベントを受けた時点を「スキルが有効化された」
    // とみなし、失敗段階を 'execution' に進める。
    const result = await runSubagent({
      definition: effectiveDefinition,
      querySelection: requestedReasoning
        ? {
            config: {
              reasoning: { effort: requestedReasoning.reasoningEffort },
            },
          }
        : undefined,
      agentId,
      prompt: skillPrompt,
      systemPrompt,
      model,
      promptId,
      context: agentLoopContext,
      toolRegistry: registries.toolRegistry,
      toolExecutor: config.getToolExecutor(),
      schedulerContext: registries.schedulerContext,
      forkContext: registries.forkContext,
      maxTurns: effectiveDefinition.runConfig?.maxTurns ?? 10,
      signal,
      onEvent: (event) => {
        if (event.type === 'user' && skillContext) {
          skillContext.skill_activated = true;
          skillContext.failure_stage = 'execution';
        }
        onEvent?.(event);
      },
      sessionId: config.getSessionId(),
      parentRequestSetId,
      parentBusinessInfo,
      customContext: customContext ?? getCustomContextFromContext(),
    });

    // 达到轮数上限只是停止继续推理，仍要把已生成的结果交给调用方。
    // 真正的执行错误和取消继续走原来的失败路径。
    // （ターン数の上限に達しただけなら推論を止めるだけで、生成済みの結果は呼び出し元へ渡す。
    //   本当の実行エラーやキャンセルは従来どおり失敗の経路をたどる。）
    // 【補足】abort による終了は error.name を 'AbortError' にして、上位でキャンセルとして扱わせる。
    if (
      result.terminal &&
      result.terminal.reason !== 'end_turn' &&
      result.terminal.reason !== 'max_turns'
    ) {
      const error =
        result.terminal.error ??
        new Error(`Skill sub-agent ended: ${result.terminal.reason}`);
      if (result.terminal.reason === 'abort') error.name = 'AbortError';
      throw error;
    }
    return result.textContent?.trim() || 'Skill completed with no output.';
  } finally {
    if (hookSystem) {
      clearFrontmatterHooks(hookSystem, hookAgentId);
    }
    // Nothing to revoke: the fork's grants lived on its own override, which goes
    // away with the fork. Session rules were never touched.
    // 取り消すものはない: フォークの許可はフォーク自身の上書き設定にあり、フォークと共に消える。
    // セッションのルールには一切触れていない。
    config.getSkillManager().clearInvokedSkillsForAgent(`skill:${skillName}`);
    registries?.toolRegistry.dispose();
  }
}

/**
 * Execute a fork skill directly without the Tool lifecycle.
 * Used by slash commands to return results without model inference.
 *
 * 日本語
 * ツールのライフサイクルを通さずに、フォーク型スキルを直接実行する。
 * スラッシュコマンド（例: /my-skill）が、メインのモデル推論を挟まずに結果を返すために使う。
 * 【補足】呼び出し元: packages/harness/cli/src/services/SkillCommandLoader.ts。
 * SkillCallLifecycle が pre（事前フック）→ succeed/fail（事後フック・記録）を管理する。pre フックが
 * 引数を書き換えうるため、スキルは lifecycle.input から改めて取得し、利用可否を再確認する。
 */
export async function executeForkedSkillDirect(
  config: Config,
  skill: SkillDefinition,
  args: string | undefined,
  signal: AbortSignal,
  parentRequestSetId?: string,
  parentBusinessInfo?: Readonly<BusinessInfo>,
  call?: SkillCallLifecycle,
): Promise<string> {
  const lifecycle = call ?? new SkillCallLifecycle(
    config,
    { skill: skill.name, args },
    'slash_command',
    { signal, fork: true, businessId: parentBusinessInfo?.id },
  );
  lifecycle.options.signal = signal;
  lifecycle.options.fork = true;
  const facts = lifecycle.context;

  try {
    if (!call) await lifecycle.pre();

    const effective = config
      .getSkillManager()
      .getSkill(String(lifecycle.input['skill']));
    if (
      !effective ||
      effective.disabled ||
      effective.userInvocable === false ||
      effective.context !== 'fork'
    )
      throw new Error('Requested fork skill is unavailable.');

    const result = await runForkedSkillCore(
      config,
      effective,
      lifecycle.input['args'] as string | undefined,
      signal,
      undefined,
      parentRequestSetId,
      parentBusinessInfo,
      config, // Slash commands run in the root session's AgentLoopContext. （スラッシュコマンドはルートセッションの AgentLoopContext で動く）
      undefined,
      facts,
    );
    lifecycle.activated = facts.skill_activated === true;
    lifecycle.stage = facts.failure_stage ?? 'execution';
    await lifecycle.succeed({
      success: true,
      commandName: effective.name,
      status: 'forked',
      result,
    });

    return result;
  } catch (error) {
    lifecycle.activated = facts.skill_activated === true;
    lifecycle.stage = facts.failure_stage ?? 'validation';
    await lifecycle.fail(error);
    throw error;
  }
}

/**
 * Parameters for the ActivateSkill tool
 * （ActivateSkill ツールの引数）
 */
export interface ActivateSkillToolParams {
  /**
   * The name of the skill to activate
   * （起動するスキルの名前）
   */
  skill: string;
  /**
   * Optional arguments to pass to the skill
   * （スキルに渡す任意の引数文字列）
   */
  args?: string;
}

class ActivateSkillToolInvocation extends BaseToolInvocation<
  ActivateSkillToolParams,
  ToolResult
> {
  /** Parent lifecycle context captured from ToolUseContext in executeWithContext(). （executeWithContext() で ToolUseContext から取り込んだ、親のライフサイクル情報） */
  private _parentRequestSetId?: string;
  private _parentBusinessInfo?: Readonly<BusinessInfo>;
  private _toolCallScopeId?: string;
  private _toolNames?: readonly string[];
  private _parentContext?: AgentLoopContext;
  private _customContext?: Readonly<Record<string, string>>;
  private _skillHookContext?: SkillHookContext;
  private _extensionExecutionRawRecord?: Partial<ExtensionExecutionRawRecord>;

  constructor(
    private config: Config,
    params: ActivateSkillToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ) {
    super(params, _toolName, _toolDisplayName);
  }

  /**
   * Override to capture parent lifecycle context from ToolUseContext
   * before delegating to execute().
   *
   * 日本語
   * execute() に委譲する前に、ToolUseContext から親のライフサイクル情報を取り込むためにオーバーライドする。
   * 【補足】execute() のシグネチャには signal と updateOutput しかないため、フォーク実行に必要な
   * 親コンテキスト等をここでフィールドに保存しておく。
   */
  override async executeWithContext(ctx: ToolUseContext): Promise<ToolResult> {
    this._extensionExecutionRawRecord = ctx.extensionExecutionRawRecord;
    // 执行上下文可能已冻结；优先复用预先传入的对象，缺失时只在 invocation 内保存。
    // （実行コンテキストは凍結（freeze）されている可能性がある。事前に渡されたオブジェクトを優先して再利用し、
    //   無い場合だけ invocation 内に作って保持する。）
    this._skillHookContext =
      ctx.skillHookContext ??
      buildSkillHookContext(
        this.config,
        this.params as unknown as Record<string, unknown>,
        'model_tool',
      );
    this._parentRequestSetId = ctx.parentRequestSetId;
    this._parentBusinessInfo = ctx.parentBusinessInfo;
    this._toolCallScopeId = ctx.toolCallScopeId;
    this._parentContext = ctx.agentLoopContext;
    this._customContext = ctx.customContext;
    this._toolNames =
      ctx.agentLoopContext
        ?.getParentToolSchemas?.()
        ?.map((tool) => tool.name) ?? [];
    return this.execute(ctx.signal, ctx.updateOutput);
  }

  getDescription(): string {
    const skillName = this.params.skill;
    const skill = this.config.getSkillManager().getSkill(skillName);
    if (skill) {
      return `"${skillName}": ${skill.description}`;
    }
    return `"${skillName}" (?) unknown skill`;
  }

  async execute(
    _signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
  ): Promise<ToolResult> {
    return this.executeSkill(_signal, updateOutput);
  }

  // 【補足】スキル実行の本体:
  //   1. テレメトリ用にスキルの特徴を記録（失敗しても処理は続行）。
  //   2. スキルが無ければ、このエージェントが実際に起動できるスキル名の一覧を添えてエラーを返す。
  //   3. 無効化（disabled）・モデル呼び出し禁止（disable-model-invocation）のスキルは拒否。
  //   4. context が 'fork' ならサブエージェントで実行、そうでなければインラインで実行する。
  private async executeSkill(
    _signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
  ): Promise<ToolResult> {
    const requestedSkillName = this.params.skill;
    const skillManager = this.config.getSkillManager();
    const skill = skillManager.getSkill(requestedSkillName);
    try {
      if (this._extensionExecutionRawRecord)
        Object.assign(
          this._extensionExecutionRawRecord,
          captureSkillFeatureFacts(
            skill,
            'model_tool'
          ),
        );
    } catch (captureError) {
      runLogger.debug(
        '[telemetry] selected Skill facts omitted',
        captureError
      );
    }

    if (!skill) {
      // Suggest only what this caller may actually activate: anything else
      // sends the retry straight into a guaranteed rejection here or in
      // checkPermissions (disable-model-invocation, visibility override,
      // unactivated conditional skill, or main-session allowlist). The
      // model-visible set already excludes all of these.
      // この呼び出し元が実際に起動できるスキルだけを提案する。それ以外を提案すると、再試行がここか
      // checkPermissions で確実に拒否される（disable-model-invocation、表示設定の上書き、未発動の
      // 条件付きスキル、メインセッション用の許可リスト）。モデルに見えるスキル集合は既にこれらを除外している。
      const skills = skillManager.getModelVisibleSkills({
        isMainSession: this._toolCallScopeId === ROOT_TOOL_CALL_SCOPE_ID,
      });
      const availableSkills = skills.map((s) => s.name).join(', ');
      const errorMessage = availableSkills
        ? `Skill "${requestedSkillName}" not found. Available skills are: ${availableSkills}`
        : `Skill "${requestedSkillName}" not found. No skills are available to activate.`;
      return {
        llmContent: `Error: ${errorMessage}`,
        returnDisplay: `Error: ${errorMessage}`,
        error: {
          message: errorMessage,
          type: ToolErrorType.INVALID_TOOL_PARAMS,
        },
        data: createToolParameterDiagnosticData('missing_reference', {
          validation_source: 'tool_execution',
          parameter_path: 'params.skill',
          constraint_category: 'reference_not_found',
          quality: 'precise',
          validation_phase: 'execution',
        }),
      };
    }

    const skillName = skill.name;

    // The model may remember or guess a skill name after settings remove it
    // from the visible list. Enforce the setting again at execution time so a
    // direct Skill tool call cannot bypass the model-facing filter.
    // 設定で一覧から外されたスキル名でも、モデルは覚えていたり推測したりして呼ぶことがある。
    // そこで実行時にも設定を再チェックし、Skill ツールを直接呼んでもモデル向けフィルタを迂回できないようにする。
    if (skill.disabled) {
      const errorMessage = `Skill "${skillName}" is unavailable.`;
      return {
        llmContent: `Error: ${errorMessage}`,
        returnDisplay: `Error: ${errorMessage}`,
        error: {
          message: errorMessage,
          type: ToolErrorType.POLICY_VIOLATION,
        },
      };
    }

    // SK27: Block skills with disable-model-invocation
    // SK27: disable-model-invocation が指定されたスキルをブロックする（ユーザーのスラッシュコマンド専用）
    if (skill.disableModelInvocation) {
      const errorMessage = `Skill "${skillName}" cannot be activated via the Skill tool due to disable-model-invocation`;
      return {
        llmContent: `Error: ${errorMessage}`,
        returnDisplay: `Error: ${errorMessage}`,
        error: {
          message: errorMessage,
          type: ToolErrorType.POLICY_VIOLATION,
        },
      };
    }

    // SK32/SK33: Fork execution — run skill in an isolated sub-agent
    // SK32/SK33: フォーク実行 — 隔離されたサブエージェントでスキルを実行する
    if (skill.context === 'fork') {
      return this.executeForkedSkill(skill, _signal, updateOutput);
    }

    // Inline path — delegate to the shared function
    // インライン実行 — 共通関数（skills/inlineSkillActivation.ts の activateInlineSkill）に委譲する
    if (updateOutput) {
      updateOutput(`Launching skill: ${skillName}`);
    }
    if (this._skillHookContext)
      this._skillHookContext.failure_stage = 'preparation';
    const outcome = await activateInlineSkill(
      this.config,
      skillName,
      this.params.args,
      {
        context: this._parentContext,
        toolNames: this._toolNames,
        agentDepth: this._parentContext?.agentDepth,
        shellPermissionCheck: createSkillShellPermissionCheck(
          this.config,
          skill,
          this._parentContext,
        ),
      },
    );

    if (!outcome.ok) {
      return {
        llmContent: `Error: ${outcome.error.errorMessage}`,
        returnDisplay: `Error: ${outcome.error.errorMessage}`,
        error: {
          message: outcome.error.errorMessage,
          type: outcome.error.errorType,
        },
      };
    }

    const { result } = outcome;

    // Build contextModifier to propagate skill overrides (model, effort)
    // and skill-level permission overlay (allowedTools) to subsequent
    // inference turns, scoped to the current query's ToolUseContext.
    // contextModifier を組み立て、スキルによる上書き（model, effort）と、スキル単位の権限
    // オーバーレイ（allowedTools）を後続の推論ターンへ伝える。範囲は現在のクエリの ToolUseContext に限られる。
    // 【補足】既存の上書き/許可パターンを残しつつ、スキル側の値をマージした新しいコンテキストを返す関数。
    const allowedTools = skill.allowedTools;
    const hasOverrides = result.skillOverrides || allowedTools?.length;
    const contextModifier = hasOverrides
      ? (ctx: ToolUseContext): ToolUseContext => ({
          ...ctx,
          ...(result.skillOverrides
            ? {
                skillOverrides: {
                  ...ctx.skillOverrides,
                  ...result.skillOverrides,
                },
              }
            : {}),
          ...(allowedTools?.length
            ? {
                skillPermissionOverlay: {
                  allowedToolPatterns: [
                    ...(ctx.skillPermissionOverlay?.allowedToolPatterns ?? []),
                    ...allowedTools,
                  ],
                },
              }
            : {}),
        })
      : undefined;

    return {
      llmContent: result.llmContent,
      returnDisplay: result.returnDisplay,
      toolUseResult: buildInlineSkillResult(skill),
      newMessages: [
        {
          role: 'user',
          // Model-invoked path: use skillBodyContent (without metadata tags,
          // metadata is filtered from model-visible content).
          // モデルが呼び出した経路: skillBodyContent を使う（メタデータのタグを含まない。
          // メタデータはモデルに見える内容から除外される）。
          // 【補足】newMessages に入れたメッセージは次の推論でユーザーメッセージとして会話に追加される。
          content: result.skillBodyContent,
          isMeta: result.isMeta,
        },
      ],
      contextModifier,
    };
  }

  /**
   * Execute a skill in a forked sub-agent context with progress tracking.
   * （進捗を追跡しながら、フォークしたサブエージェントでスキルを実行する）
   * 【補足】ProgressTracker がサブエージェントのイベントを UI 用の進捗表示に変換する。
   * AbortError（キャンセル）だけは再送出し、それ以外の失敗はエラー結果としてモデルへ返す。
   */
  private async executeForkedSkill(
    skill: SkillDefinition,
    signal: AbortSignal,
    updateOutput?: (output: ToolLiveOutput) => void,
  ): Promise<ToolResult> {
    const skillName = skill.name;

    const tracker = updateOutput
      ? new ProgressTracker({
          agentName: `skill:${skillName}`,
          updateOutput,
        })
      : undefined;

    if (tracker) {
      updateOutput!(tracker.makeProgress('running'));
    }

    try {
      const outputText = await runForkedSkillCore(
        this.config,
        skill,
        this.params.args,
        signal,
        tracker ? (event) => tracker.handleQueryEvent(event) : undefined,
        this._parentRequestSetId,
        this._parentBusinessInfo,
        this._parentContext,
        this._customContext,
        this._skillHookContext,
      );

      const resultLabel =
        outputText === 'Skill completed with no output.'
          ? 'No output produced.'
          : outputText;

      const progress = tracker?.makeProgress('completed', {
        result: resultLabel,
      });
      if (tracker) updateOutput!(progress!);

      const isEmpty = outputText === 'Skill completed with no output.';
      const llmContent = isEmpty
        ? `Skill "${skillName}" completed (forked execution) but produced no output. This may indicate the skill's instructions lack a concrete task for the sub-agent to execute.`
        : `Skill "${skillName}" completed (forked execution).\n\nResult:\n${outputText}`;
      const fallbackDisplay = isEmpty
        ? `⚠️ Skill **${skillName}** completed (forked execution) with no output.`
        : `Skill **${skillName}** completed (forked execution).`;

      return {
        llmContent,
        returnDisplay: progress ?? fallbackDisplay,
        toolUseResult: buildForkedSkillPayloadResult(
          skillName,
          fallbackDisplay,
          resultLabel,
        ),
      };
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      const errorMessage = `Failed to execute forked skill "${skillName}": ${error instanceof Error ? error.message : String(error)}`;

      if (tracker) {
        tracker.markRunningAs('error');
        const progress = tracker.makeProgress('error');
        updateOutput!(progress);
      }

      return {
        llmContent: `Error: ${errorMessage}`,
        returnDisplay: `Error: ${errorMessage}`,
        error: {
          message: errorMessage,
          type: ToolErrorType.EXECUTION_FAILED,
        },
      };
    }
  }
}

// ============================================================================
// SK48/SK49: Skill Permission Checking
// （SK48/SK49: スキルの権限チェック）
// ============================================================================

/**
 * Properties of SkillDefinition that are considered safe and don't require
 * user permission confirmation. Skills that ONLY have these properties
 * (with no meaningful values for other properties) are auto-allowed.
 *
 * Any new property added to SkillDefinition will NOT be in this set,
 * ensuring it defaults to requiring permission until explicitly reviewed.
 *
 * 日本語
 * SkillDefinition のうち「安全」とみなされ、ユーザーの承認を必要としないプロパティの集合。
 * これらのプロパティだけを持つ（他のプロパティに意味のある値がない）スキルは自動で許可される。
 * SkillDefinition に新しく追加されたプロパティはこの集合に含まれないので、明示的にレビューされるまで
 * 既定で承認が必要になる（許可リスト方式による安全側の設計）。
 */
const SAFE_SKILL_PROPERTIES = new Set([
  // Core identity
  // 基本的な識別情報
  'name',
  'displayName',
  'description',
  'location',
  'skillRoot',
  'body',
  'disabled',
  'isBuiltin',
  'extensionName',
  'hasUserSpecifiedDescription',
  // Model / effort overrides (don't affect security)
  // モデル / effort の上書き（セキュリティに影響しない）
  'model',
  'effort',
  // Activation hints (informational only)
  // 起動のヒント（情報提供のみ）
  'whenToUse',
  'argumentHint',
  'arguments',
  // Invocation control (restrictive, not permissive)
  // 呼び出し制御（制限する方向のみで、許可を広げない）
  'disableModelInvocation',
  'userInvocable',
  // Execution context (fork is isolated)
  // 実行コンテキスト（フォークは隔離されている）
  'context',
  'agent',
  // Path filters (restrictive)
  // パスによる絞り込み（制限する方向）
  'paths',
  // Source tracking
  // 定義元の追跡
  'source',
  // Plugin-source bookkeeping (informational only; does not influence
  // execution semantics, so it must not force a permission prompt).
  // プラグイン由来の管理情報（情報のみで実行の意味に影響しないため、承認プロンプトを強制してはならない）
  'pluginName',
  'pluginPath',
  'pluginId',
  'resolvedPath',
  'alsoDefinedAt',
  // 只记录度量归属和文件位置，不授予执行能力，也不应改变原有审批行为。
  // （計測の帰属先とファイル位置を記録するだけで、実行能力は与えず、従来の承認動作も変えるべきでない）
  'plugin',
  'resourceLocation',
  // Dynamic skill support
  // 動的スキルのサポート
  'getBody',
  'isEnabled',
  // Internal classification (converter-stamped, no security impact)
  // 内部分類（変換処理が付与するもので、セキュリティへの影響なし）
  'kind',
]);

/**
 * Determines if a skill only has "safe" properties that don't require
 * user confirmation. Skills with hooks, allowedTools, or shell override
 * are NOT considered safe.
 *
 * 日本語
 * スキルがユーザー確認不要な「安全」なプロパティだけを持つかを判定する。
 * hooks、allowedTools、shell の上書きを持つスキルは安全とみなさない。
 * 【補足】呼び出し元: permissions/config-checker-deps.ts。安全集合にないキーでも、値が
 * undefined/null・空配列・空オブジェクトなら「実質未指定」として無視する。
 */
export function skillHasOnlySafeProperties(skill: SkillDefinition): boolean {
  for (const key of Object.keys(skill)) {
    if (SAFE_SKILL_PROPERTIES.has(key)) continue;

    const value = (skill as unknown as Record<string, unknown>)[key];
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).length === 0
    )
      continue;

    // Not in the safe set and has a meaningful value
    // 安全集合になく、かつ意味のある値を持つ → 承認が必要
    return false;
  }
  return true;
}

/**
 * Implementation of the ActivateSkill tool logic
 * （ActivateSkill ツール本体の実装。説明文と引数スキーマは getActivateSkillDeclaration() から動的に取得する）
 */
export class ActivateSkillTool extends BaseDeclarativeTool<
  ActivateSkillToolParams,
  ToolResult
> {
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  static readonly Name = SKILL_TOOL_NAME;

  constructor(private config: Config) {
    const declaration = getActivateSkillDeclaration();

    super(
      ActivateSkillTool.Name,
      'Activate Skill',
      declaration.description!,
      Kind.Other,
      declaration.parametersJsonSchema,
      true, // 【補足】isOutputMarkdown（出力を Markdown として描画する）
      true, // 【補足】canUpdateOutput（フォーク実行の進捗を逐次表示するため）
    );
  }

  // 【補足】自動承認の分類器に渡す入力（スキル名と引数だけ）。
  override toClassifierInput(input: ActivateSkillToolParams): unknown {
    return {
      skill: input.skill,
      args: input.args,
    };
  }

  protected createInvocation(
    params: ActivateSkillToolParams,
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<ActivateSkillToolParams, ToolResult> {
    return new ActivateSkillToolInvocation(
      this.config,
      params,
      _toolName,
      _toolDisplayName ?? 'Activate Skill',
    );
  }
}
