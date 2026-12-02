/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: exit_plan_mode ツール（計画モードの終了と計画の承認依頼）の定義。
// 計画モード中のモデルが計画本文を渡してこのツールを呼ぶと、ユーザーに承認ダイアログ（type: 'plan'）を表示し、
// 承認内容に応じて承認モードを DEFAULT / AUTO_EDIT / 計画前のモード 等に切り替える。
// 「plan-required teammate」（チーム機能で計画承認が必須のメンバー）の場合は、ユーザーではなく
// リーダーエージェント（TeamManager.requestPlanApproval）に承認を依頼する。
// 対になるツール: packages/core/src/tools/enterPlanMode.ts。承認成功時の llmContent 接頭辞は
// packages/core/src/core/coreToolScheduler.ts と packages/core/src/core/llm-chat.ts が参照する。

import type {
  ToolCallConfirmationDetails,
  ToolPlanConfirmationDetails,
  ToolConfirmationPayload,
  ToolResult,
} from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  ToolConfirmationOutcome,
} from './tools.js';
import type { FunctionDeclaration } from '@google/genai';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  buildSubagentPlanToolBlockedResult,
  isPlanRequiredTeammateContext,
  isPlanLifecycleToolUnavailableInSubagent,
} from '../agents/runtime/subagent-plan-tool-policy.js';
import { getTeammateContext } from '../agents/team/identity.js';
import type { TeamPlanApprovalDecision } from '../agents/team/TeamManager.js';
import { StructuredToolError } from './priorReadEnforcement.js';
import { ToolErrorType } from './tool-error.js';

const debugLogger = createDebugLogger('EXIT_PLAN_MODE');

// 【補足】モデルが渡す引数。plan は必須、originalRequest/researchSummary は plan-required teammate のリーダー向け。
export interface ExitPlanModeParams {
  plan: string;
  originalRequest?: string;
  researchSummary?: string;
  /** @deprecated Plan approval no longer uses an LLM review gate. （計画承認ではもう LLM によるレビューゲートを使わない） */
  resolutionSummary?: string;
}

const exitPlanModeToolDescription = `Use this tool when you are in plan mode and have finished presenting your plan and are ready to code. This will prompt the user to exit plan mode.

## When to Use This Tool
IMPORTANT: Only use this tool when the task requires planning the implementation steps of a task that requires writing code. For research tasks where you're gathering information, searching files, reading files or in general trying to understand the codebase - do NOT use this tool.

## Before Using This Tool
Ensure your plan is complete and unambiguous:
- If you have unresolved questions about requirements or approach, use AskUserQuestion first (in earlier phases)
- The plan parameter MUST contain your actual plan content — empty strings will be rejected
- Once your plan is finalized, use THIS tool to request approval

**Important:** Do NOT use AskUserQuestion to ask "Is this plan okay?" or "Should I proceed?" - that's exactly what THIS tool does. ExitPlanMode inherently requests user approval of your plan.

## Examples
1. Initial task: "Search for and understand the implementation of vim mode in the codebase" - Do not use the exit plan mode tool because you are not planning the implementation steps of a task.
2. Initial task: "Help me implement yank mode for vim" - Use the exit plan mode tool after you have finished planning the implementation steps of the task.
3. Initial task: "Add a new feature to handle user authentication" - If unsure about auth method (OAuth, JWT, etc.), use AskUserQuestion first, then use exit plan mode tool after clarifying the approach.
`;

const exitPlanModeToolSchemaData: FunctionDeclaration = {
  name: 'exit_plan_mode',
  description: exitPlanModeToolDescription,
  parametersJsonSchema: {
    type: 'object',
    properties: {
      plan: {
        type: 'string',
        description:
          'The plan you came up with, that you want to run by the user for approval. Supports markdown. The plan should be pretty concise. Must contain your actual plan content — empty strings will be rejected.',
      },
      originalRequest: {
        type: 'string',
        description:
          'The original user request that prompted this plan. Restate it faithfully for a plan-required teammate leader.',
      },
      researchSummary: {
        type: 'string',
        description:
          'A brief summary of the investigation and key findings gathered during plan mode for a plan-required teammate leader.',
      },
    },
    required: ['plan'],
    additionalProperties: false,
    $schema: 'http://json-schema.org/draft-07/schema#',
  },
};

/**
 * `llmContent` prefixes that mark a successful plan-mode exit (user or
 * leader approval). The tool scheduler keys its post-execution history
 * sanitization (#6237) off these, so they must stay in lockstep with the
 * success returns in `ExitPlanModeToolInvocation.execute` /
 * `executePlanRequiredTeammate` below.
 *
 * 日本語
 * 計画モードの終了が成功した（ユーザーまたはリーダーが承認した）ことを示す `llmContent` の接頭辞。
 * ツールスケジューラは実行後の履歴サニタイズ（#6237）をこれらを手がかりに行うため、
 * 下の `ExitPlanModeToolInvocation.execute` / `executePlanRequiredTeammate` の成功時の戻り値と
 * 常に一致させておく必要がある。
 * 【補足】`as const` は配列を読み取り専用のリテラル型タプル（readonly ['User approved.', 'Leader approved.']）にする。
 */
export const PLAN_EXIT_APPROVED_LLM_CONTENT_PREFIXES = [
  'User approved.',
  'Leader approved.',
] as const;

// 【補足】確認ダイアログ表示時点の状態のスナップショット。approvalModeRevision は承認モードが変更されるたびに
// 増える版番号で、承認後に実行するまでの間にモードが変わっていないか（古い承認でないか）の検出に使う。
interface ExitApprovalSnapshot {
  plan: string;
  approvalModeRevision: number;
  prePlanMode: ApprovalMode;
}

// 【補足】ユーザーの承認結果: どのスナップショットに対して、どの承認モード（targetMode）へ移るか。
interface ExitApproval {
  snapshot: ExitApprovalSnapshot;
  targetMode: ApprovalMode;
}

class ExitPlanModeToolInvocation extends BaseToolInvocation<
  ExitPlanModeParams,
  ToolResult
> {
  // 【補足】getConfirmationDetails() の onConfirm で設定され、execute() で消費される承認状態。
  // 確認フロー（ダイアログ）と実行フローの間で結果を受け渡すためのフィールド。
  private approval?: ExitApproval;

  constructor(
    private readonly config: Config,
    params: ExitPlanModeParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return 'Plan:';
  }

  // 【補足】true を返すと権限フロー（permissionFlow）が強制的に 'ask' 扱いになり、承認ダイアログが必ず表示される。
  // YOLO モードでも計画承認をスキップさせないための仕組み【推測】。
  override requiresUserInteraction(): boolean {
    // Outside plan mode, no user interaction is needed — execute() will
    // return a guidance error directly (#7671).
    // 計画モード外ではユーザー操作は不要 — execute() が直接案内用のエラーを返す（#7671）。
    if (this.config.getApprovalMode() !== ApprovalMode.PLAN) {
      return false;
    }
    return (
      !isPlanRequiredTeammateContext() &&
      !isPlanLifecycleToolUnavailableInSubagent(ToolNames.EXIT_PLAN_MODE)
    );
  }

  override async getDefaultPermission(): Promise<PermissionDecision> {
    // Always allow at the permission layer. Plan-mode gating lives in
    // requiresUserInteraction() (forces 'ask' via permissionFlow) and
    // execute() (returns guidance error outside plan mode). A single
    // source of truth avoids duplicated conditionals (#7671).
    // 権限レイヤーでは常に許可する。計画モードによる制御は requiresUserInteraction()（permissionFlow 経由で
    // 'ask' を強制）と execute()（計画モード外では案内エラーを返す）にある。判定箇所を 1 つにすることで、
    // 条件分岐の重複を避ける（#7671）。
    return 'allow';
  }

  // 【補足】承認ダイアログの内容を作る。plan-required teammate やサブエージェントの場合は基底クラスの既定
  // （汎用の type: 'info' 確認）に任せる。
  // 計画モード外ならエラーを投げて呼び出しを拒否する。
  // onConfirm はユーザーが選んだ選択肢（ToolConfirmationOutcome）を受け取り、移行先のモードを決める:
  //  - RestorePrevious: 計画前のモード（または設定された計画実行モード）に戻す
  //  - ProceedAlways: AUTO_EDIT（編集を自動承認）
  //  - ProceedOnce: DEFAULT（都度確認）
  //  - Cancel: 承認なし（計画モードに留まる）
  override async getConfirmationDetails(
    abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    if (isPlanRequiredTeammateContext()) {
      return super.getConfirmationDetails(abortSignal);
    }
    if (isPlanLifecycleToolUnavailableInSubagent(ToolNames.EXIT_PLAN_MODE)) {
      return super.getConfirmationDetails(abortSignal);
    }
    if (this.config.getApprovalMode() !== ApprovalMode.PLAN) {
      throw new StructuredToolError(
        this.outsidePlanGuidanceMessage(),
        ToolErrorType.EXECUTION_DENIED,
      );
    }

    const snapshot: ExitApprovalSnapshot = {
      plan: this.params.plan,
      approvalModeRevision: this.config.getApprovalModeRevision(),
      prePlanMode: this.config.getPrePlanMode(),
    };
    this.approval = undefined;

    const details: ToolPlanConfirmationDetails = {
      type: 'plan',
      title: 'Would you like to proceed?',
      hideAlwaysAllow: true,
      plan: snapshot.plan,
      prePlanMode: snapshot.prePlanMode,
      onConfirm: async (
        outcome: ToolConfirmationOutcome,
        payload?: ToolConfirmationPayload,
      ) => {
        switch (outcome) {
          case ToolConfirmationOutcome.RestorePrevious: {
            this.approval = undefined;
            // 【補足】UI 表示時と確認時で「計画実行モード」の設定が変わっていたら、意図しない権限で実行しないよう拒否する。
            const executionMode = this.config.getPlanExecutionMode?.();
            if (
              executionMode !== undefined &&
              payload?.expectedPlanExecutionMode !== executionMode
            ) {
              throw new StructuredToolError(
                'Execution permission changed or was not confirmed. Request plan approval again with the current permission.',
                ToolErrorType.EXECUTION_DENIED,
              );
            }
            this.approval = {
              snapshot,
              targetMode: executionMode ?? snapshot.prePlanMode,
            };
            break;
          }
          case ToolConfirmationOutcome.ProceedAlways:
            this.approval = {
              snapshot,
              targetMode: ApprovalMode.AUTO_EDIT,
            };
            break;
          case ToolConfirmationOutcome.ProceedOnce:
            this.approval = {
              snapshot,
              targetMode: ApprovalMode.DEFAULT,
            };
            break;
          case ToolConfirmationOutcome.Cancel:
            this.approval = undefined;
            break;
          default:
            this.approval = undefined;
            throw new Error(
              `Invalid plan approval outcome: ${String(outcome)}`,
            );
        }
      },
    };

    return details;
  }

  // 【補足】実行の流れ:
  //  1. サブエージェント内（teammate 以外）ならブロック
  //  2. 計画モード外かつ承認なし → 案内エラー
  //  3. plan-required teammate ならリーダー承認フローへ
  //  4. 承認なし/中断/古い承認（モードやリビジョンが変化）なら何もしない
  //  5. 計画をディスクに保存（ベストエフォート）し、承認モードを targetMode に切り替える
  //  6. 'User approved.' で始まる結果を返す（この接頭辞はスケジューラが参照する）
  async execute(signal: AbortSignal): Promise<ToolResult> {
    if (isPlanLifecycleToolUnavailableInSubagent(ToolNames.EXIT_PLAN_MODE)) {
      return buildSubagentPlanToolBlockedResult(
        ToolNames.EXIT_PLAN_MODE,
        'ExitPlanModeTool',
        debugLogger,
      );
    }

    // Not in plan mode and no approval snapshot — the user may have
    // manually switched modes. Return a guidance error instead of a
    // permission deny (#7671). If there IS an approval snapshot, let the
    // stale-revision check below handle it (concurrent exit scenario).
    //
    // 日本語
    // 計画モードでなく承認スナップショットも無い — ユーザーが手動でモードを切り替えた可能性がある。
    // 権限拒否ではなく案内エラーを返す（#7671）。承認スナップショットがある場合は、下の
    // 古いリビジョンのチェックに処理を任せる（同時に終了しようとしたケース）。
    if (this.config.getApprovalMode() !== ApprovalMode.PLAN && !this.approval) {
      return this.errorResult(
        this.outsidePlanGuidanceMessage(),
        ToolErrorType.EXECUTION_DENIED,
      );
    }

    const { plan, originalRequest, researchSummary } = this.params;
    if (isPlanRequiredTeammateContext()) {
      return this.executePlanRequiredTeammate(
        plan,
        originalRequest,
        researchSummary,
        signal,
      );
    }

    const approval = this.approval;
    if (!approval) {
      return this.noActionResult(
        'Plan execution was not approved. Remaining in plan mode.',
      );
    }
    const { snapshot, targetMode } = approval;
    if (signal.aborted) {
      return this.noActionResult(
        'Plan exit was cancelled. Remaining in plan mode.',
      );
    }
    if (
      this.config.getApprovalMode() !== ApprovalMode.PLAN ||
      this.config.getApprovalModeRevision() !== snapshot.approvalModeRevision
    ) {
      return this.noActionResult(
        'Plan approval is stale because the approval mode changed. No action was taken.',
      );
    }

    // 【補足】fromApprovedPlanExit: true を渡すことで、承認済みの計画終了によるモード変更であることを Config 側に伝える。
    this.savePlanBestEffort(snapshot.plan);
    try {
      this.config.setApprovalMode(targetMode, {
        fromApprovedPlanExit: true,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      debugLogger.error(
        `[ExitPlanModeTool] Failed to set approval mode to "${targetMode}": ${message}`,
      );
      return this.errorResult(
        `Failed to exit plan mode: ${message}. Remaining in plan mode.`,
      );
    }

    return {
      llmContent:
        'User approved. You can now start coding. Start with updating your todo list if applicable.',
      returnDisplay: {
        type: 'plan_summary',
        message: 'User approved.',
        plan: snapshot.plan,
      },
    };
  }

  // 【補足】plan-required teammate 用の承認フロー。ユーザーではなくチームのリーダーに計画を送り、
  // 承認/却下の決定（TeamPlanApprovalDecision）を await で待つ。却下時はフィードバック付きで再提出を促し、
  // 承認時はリーダーが選んだ実行モードへ切り替える。待機中のモード変更や中断も検出する。
  private async executePlanRequiredTeammate(
    plan: string,
    originalRequest: string | undefined,
    researchSummary: string | undefined,
    signal: AbortSignal,
  ): Promise<ToolResult> {
    if (this.config.getApprovalMode() !== ApprovalMode.PLAN) {
      return this.errorResult('Not in plan mode — no action taken.');
    }

    const approvalModeRevision = this.config.getApprovalModeRevision();
    const teammate = getTeammateContext();
    const manager = this.config.getTeamManager();
    if (!teammate || !manager) {
      return this.errorResult(
        'Plan-required teammate approval is unavailable in this context.',
      );
    }

    let decision: TeamPlanApprovalDecision;
    try {
      decision = await manager.requestPlanApproval({
        teammateName: teammate.agentName,
        plan,
        originalRequest,
        researchSummary,
        signal,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return this.errorResult(
        `Failed to request leader plan approval: ${message}`,
      );
    }

    if (signal.aborted) {
      return this.noActionResult(
        'Leader plan approval was cancelled. Remaining in plan mode.',
      );
    }
    if (
      this.config.getApprovalMode() !== ApprovalMode.PLAN ||
      this.config.getApprovalModeRevision() !== approvalModeRevision
    ) {
      return this.noActionResult(
        'Leader plan approval is stale because the approval mode changed. No action was taken.',
      );
    }

    if (decision.action === 'reject') {
      const feedback = decision.message
        ? `\n\nLeader feedback:\n${decision.message}`
        : '';
      const llmContent =
        'Leader rejected the plan. Revise the plan based on the feedback and call exit_plan_mode again.' +
        feedback;
      return {
        llmContent,
        returnDisplay: {
          type: 'plan_summary',
          message: 'Leader rejected the plan.',
          plan: `${plan.trimEnd()}\n\n---\n\n${llmContent}`,
          rejected: true,
        },
      };
    }

    if (decision.targetMode === ApprovalMode.PLAN) {
      return this.errorResult(
        'Leader approval did not select an execution mode. Remaining in plan mode.',
      );
    }

    this.savePlanBestEffort(plan);
    try {
      this.config.setApprovalMode(decision.targetMode, {
        fromApprovedPlanExit: true,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return this.errorResult(
        `Leader approved the plan, but failed to exit plan mode: ${message}.`,
      );
    }

    const feedback = decision.message
      ? ` Leader note: ${decision.message}`
      : '';
    return {
      llmContent: `Leader approved.${feedback} You can now start coding. Start with updating your todo list if applicable.`,
      returnDisplay: {
        type: 'plan_summary',
        message: 'Leader approved.',
        plan,
      },
    };
  }

  // 【補足】計画モード外で呼ばれたときにモデルへ返す案内文（再度呼ばないよう指示する）。
  private outsidePlanGuidanceMessage(): string {
    const currentMode = this.config.getApprovalMode();
    return (
      `You are not in plan mode (current mode: ${currentMode}). ` +
      `The user may have manually switched modes via Shift+Tab or /approval-mode. ` +
      `Do not call exit_plan_mode again. Continue working in the current mode.`
    );
  }

  // 【補足】承認された計画をディスク（既定 ~/.qwen/plans）に保存する。失敗しても計画終了は続行する（ベストエフォート）。
  private savePlanBestEffort(plan: string): void {
    try {
      this.config.savePlan(plan);
    } catch (error) {
      debugLogger.warn(
        `[ExitPlanModeTool] Failed to save plan to disk: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // 【補足】error 付きの ToolResult（失敗扱い）と、error なしの ToolResult（何もしなかったことの通知）を作るヘルパー。
  private errorResult(message: string, type?: ToolErrorType): ToolResult {
    return {
      llmContent: message,
      returnDisplay: message,
      error: { message, type },
    };
  }

  private noActionResult(message: string): ToolResult {
    return {
      llmContent: message,
      returnDisplay: message,
    };
  }
}

// 【補足】exit_plan_mode ツールの宣言クラス。コンストラクタ引数の true, false, true, true は順に
// isOutputMarkdown, canUpdateOutput, shouldDefer, alwaysLoad（packages/core/src/tools/tools.ts の BaseDeclarativeTool 参照）。
export class ExitPlanModeTool extends BaseDeclarativeTool<
  ExitPlanModeParams,
  ToolResult
> {
  static readonly Name: string = ToolNames.EXIT_PLAN_MODE;

  constructor(private readonly config: Config) {
    super(
      ExitPlanModeTool.Name,
      ToolDisplayNames.EXIT_PLAN_MODE,
      exitPlanModeToolDescription,
      Kind.Think,
      exitPlanModeToolSchemaData.parametersJsonSchema as Record<
        string,
        unknown
      >,
      true,
      false,
      true,
      // Plan mode tells the model to call exit_plan_mode directly, so its schema
      // must always be declared instead of deferred (issue #5210).
      // 計画モードではモデルに exit_plan_mode を直接呼ぶよう伝えるので、そのスキーマは遅延させず
      // 常に宣言しておく必要がある（issue #5210）。
      true,
    );
  }

  // 【補足】plan が空文字や非文字列なら拒否する（空の計画で承認を求めるのを防ぐ）。
  override validateToolParams(params: ExitPlanModeParams): string | null {
    if (
      !params.plan ||
      typeof params.plan !== 'string' ||
      params.plan.trim() === ''
    ) {
      return 'Parameter "plan" must be a non-empty string.';
    }
    return null;
  }

  protected createInvocation(params: ExitPlanModeParams) {
    return new ExitPlanModeToolInvocation(this.config, params);
  }
}
