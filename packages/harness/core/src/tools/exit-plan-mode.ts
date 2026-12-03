/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ExitPlanModeResult,
  type ToolResult,
} from './tools.js';
import type { Config } from '../config/config.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import { readFileWithEncoding } from '../utils/fileUtils.js';
import { EXIT_PLAN_MODE_TOOL_NAME } from './tool-names.js';
import {
  autoNameSessionFromPlan,
  resolveCurrentPlanPath,
} from '../utils/planUtils.js';
import { createToolParameterDiagnosticData } from './tool-parameter-diagnostics.js';
import { getExitPlanModeDeclaration } from './definitions/dynamic-declaration-helpers.js';
import { runLogger } from '../utils/runLogger.js';
import { getCustomContextFromContext } from '../utils/sessionIdContext.js';

// 【補足】このファイルの役割: モデルが呼ぶ ExitPlanMode ツールの実装。
// プランモード（plan mode: コードを変更せず計画だけを立てるモード）でモデルが計画ファイルを書き終えたら、
// このツールを呼んでユーザーに承認を求める。UI の ExitPlanModeDialog が確認ダイアログを出し、
// ユーザーの選択（承認/却下/フィードバック/ゴール実行開始）が params に注入されてから execute() が走る。
// - 承認: プラン状態を終了し、計画本文をモデルに返して実装フェーズへ進ませる
// - 却下: 計画ファイルの場所とフィードバックを返して、モデルに計画の修正を促す
// サブエージェント内で使われる場合は、グローバルな Config ではなくサブエージェント専用の
// AgentLoopContext 上のプランフラグだけを操作する（親セッションに影響させないため）。

export interface ExitPlanModeParams {
  /**
   * Optional list of shell command categories to pre-authorize for the
   * implementation phase. Each entry has { tool: '<SHELL_TOOL_NAME>', prompt: string }.
   * Stored on Config for use by the permission system during implementation.
   *
   * 日本語
   * 実装フェーズ用に事前許可しておくシェルコマンドのカテゴリ一覧（任意）。
   * 各要素は { tool: '<SHELL_TOOL_NAME>', prompt: string } の形。
   * Config に保存され、実装中に権限システムが参照する。
   */
  allowedPrompts?: Array<{ tool: 'Bash'; prompt: string }>;

  // ── Fields injected by the UI confirmation pipeline ──
  // These are merged into params when the user interacts with the
  // ExitPlanModeDialog; the model never sends them.
  //
  // 日本語
  // ── UI の確認パイプラインが注入するフィールド ──
  // ユーザーが ExitPlanModeDialog を操作したときに params へマージされる。モデルがこれらを送ることはない。
  // 【補足】approved: 承認したか / feedback: 却下時のコメント / planWasEdited: ユーザーが計画を編集したか
  approved?: boolean;
  feedback?: string;
  planWasEdited?: boolean;
  /**
   * When true, exit-plan-mode also activates the goal loop; the permission
   * mode is left unchanged. Set by ExitPlanModeDialog's
   * "Yes, start goal execution" option.
   *
   * 日本語
   * true のとき、プランモード終了と同時にゴールループ（goal loop: 目標達成まで自律的に作業を続ける仕組み）も
   * 開始する。権限モードは変更しない。ExitPlanModeDialog の「Yes, start goal execution」で設定される。
   */
  startGoal?: boolean;
}

// 【補足】ツール定義本体。説明文と JSON Schema は definitions/dynamic-declaration-helpers.ts の
// getExitPlanModeDeclaration() から取得する（モデルへ提示する宣言を一元管理するため）。
export class ExitPlanModeTool extends BaseDeclarativeTool<
  ExitPlanModeParams,
  ToolResult
> {
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  static readonly Name = EXIT_PLAN_MODE_TOOL_NAME;

  /**
   * Bound when this tool instance lives in a subagent's tool registry. The
   * subagent's plan state is isolated on its own AgentLoopContext rather than
   * the global PlanStateManager, so validation and execution must read/mutate
   * this context instead of the global Config when present.
   *
   * 日本語
   * このツールのインスタンスがサブエージェントのツールレジストリに属する場合に設定される。
   * サブエージェントのプラン状態はグローバルな PlanStateManager ではなく、自身の AgentLoopContext 上に
   * 分離されているため、設定されているときは検証・実行ともグローバル Config ではなくこのコンテキストを
   * 読み書きしなければならない。
   */
  private subagentContext?: AgentLoopContext;

  constructor(private config: Config) {
    const declaration = getExitPlanModeDeclaration();
    super(
      ExitPlanModeTool.Name,
      'Exit Plan Mode',
      declaration.description!,
      Kind.Plan,
      declaration.parametersJsonSchema,
    );
  }

  /**
   * Binds the subagent's AgentLoopContext so this instance operates on the
   * subagent's isolated plan state. Called by buildSubagentRegistries after the
   * scheduler context is created. We hold the context container (not its
   * toolPermissionContext) because runSubagent reassigns that property after
   * registries are built — reading it lazily picks up the current object.
   *
   * 日本語
   * サブエージェントの AgentLoopContext を結び付け、このインスタンスがサブエージェント専用の
   * プラン状態を操作するようにする。スケジューラのコンテキスト生成後に buildSubagentRegistries から呼ばれる。
   * toolPermissionContext そのものではなくコンテキストの入れ物を保持するのは、runSubagent がレジストリ構築後に
   * そのプロパティを差し替えるため。使う時点で遅延的に読めば、常に最新のオブジェクトを参照できる。
   */
  bindSubagentContext(ctx: AgentLoopContext): void {
    this.subagentContext = ctx;
  }

  protected override validateToolParamValues(
    _params: ExitPlanModeParams,
  ): string | null {
    if (this.subagentContext) {
      // Subagent path: gate on the isolated plan flag, not global plan state.
      // サブエージェントの場合: グローバルなプラン状態ではなく、分離されたプランフラグで判定する。
      if (!this.subagentContext.planModeActive) {
        return (
          'You are not in plan mode. This tool is only for exiting plan mode ' +
          'after planning. If you already exited, continue with your task.'
        );
      }
      return null;
    }

    // Reject before the approval dialog opens when the session is not in
    // plan mode. The deferred-tool list keeps ExitPlanMode visible to the
    // model after compact/clear/resume so a stale tool_use can land in
    // default mode — without this guard the dialog tries to read a plan
    // file that was never written for this session.
    //
    // 日本語
    // セッションがプランモードでなければ、承認ダイアログを開く前に拒否する。遅延ツール（deferred tool）一覧は
    // compact/clear/resume 後もモデルに ExitPlanMode を見せ続けるため、古い tool_use が通常モードで
    // 届くことがある。このガードがないと、ダイアログはこのセッションでは書かれていない計画ファイルを
    // 読もうとしてしまう。
    // 【補足】validateToolParamValues はツール呼び出しの構築時（実行前）に呼ばれ、文字列を返すと
    // そのままエラーとしてモデルに返る。null なら検証成功。
    if (!this.config.isPlanMode()) {
      return (
        'You are not in plan mode. This tool is only for exiting plan mode ' +
        'after writing a plan. If your plan was already approved, continue ' +
        'with implementation.'
      );
    }
    return null;
  }

  // 【補足】上の独自検証で拒否したときに記録する診断データ（テレメトリ用）。
  // 「パラメータ不正」ではなく「プランモードでない」という状態起因のエラーであることを分類して残す。
  protected override createCustomParameterValidationDiagnostic() {
    return createToolParameterDiagnosticData('tool_state', {
      validation_source: 'custom',
      constraint_category: 'plan_mode_inactive',
      quality: 'precise',
      validation_phase: 'build',
    });
  }

  protected createInvocation(
    params: ExitPlanModeParams,
    toolName: string,
    toolDisplayName: string,
  ): ExitPlanModeInvocation {
    return new ExitPlanModeInvocation(
      params,
      toolName,
      toolDisplayName,
      this.config,
      this.subagentContext,
    );
  }

  // === Permission Pipeline methods ===
  // === 権限パイプライン用のメソッド ===


  /**
   * The exit dialog is where the plan itself gets accepted, so it must survive
   * bypassPermissions and auto: a mode cannot approve a plan on the user's
   * behalf without discarding the only review step plan mode exists for.
   *
   * 日本語
   * 終了ダイアログは計画そのものを承認する場なので、bypassPermissions や auto モードでも省略してはならない。
   * モードがユーザーに代わって計画を承認すると、プランモードが存在する唯一の理由であるレビュー手順を
   * 捨てることになるからである。
   */
  override requiresUserInteraction(): boolean {
    return true;
  }
}

// 【補足】1 回の ExitPlanMode 呼び出し。確認ダイアログ後に execute() が呼ばれ、
// params.approved などユーザーの選択に応じて結果を組み立てる。
export class ExitPlanModeInvocation extends BaseToolInvocation<
  ExitPlanModeParams,
  ToolResult
> {
  constructor(
    params: ExitPlanModeParams,
    toolName: string,
    toolDisplayName: string,
    private config: Config,
    private subagentContext?: AgentLoopContext,
  ) {
    super(params, toolName, toolDisplayName);
  }

  getDescription(): string {
    return `Requesting plan approval for: ${resolveCurrentPlanPath(this.config)}`;
  }

  async execute(_signal: AbortSignal): Promise<ToolResult> {
    if (this.subagentContext) {
      return this.executeForSubagent();
    }

    const resolvedPlanPath = resolveCurrentPlanPath(this.config);

    // When a user policy grants `allow` for ExitPlanMode, the scheduler
    // skips the confirmation phase entirely and the confirmation callback is never
    // called, leaving the approval fields unset in params.
    //
    // 日本語
    // ユーザーのポリシーで ExitPlanMode が `allow` になっている場合、スケジューラは確認フェーズ自体を飛ばし、
    // 確認コールバックも呼ばれないため、params の承認フィールドは未設定のままになる。
    // 【補足】だから `?? true`（undefined/null なら右辺を使う Null 合体演算子）で「承認」とみなす。
    const approved = this.params.approved ?? true;
    const feedback = this.params.feedback;
    const planWasEdited = this.params.planWasEdited;

    if (approved) {
      // Plan is orthogonal to permission mode. Exiting plan never changes the
      // current permission mode.
      // Exit plan state.
      // planStateManager.exit() schedules the exit attachment and resets state.
      //
      // 日本語
      // プランは権限モードとは独立した概念。プランを終了しても現在の権限モードは変えない。
      // プラン状態を終了する。planStateManager.exit() は終了通知用の添付（attachment）を予約し、状態をリセットする。
      // 【補足】続けて UI 等へ状態変化を通知し、承認済み計画ファイルのパスを Config に記録する。
      this.config.planStateManager.exit();
      this.config.notifyPlanStateChanged();
      this.config.setApprovedPlanPath(resolvedPlanPath);

      // If the user chose "start goal execution" in the dialog, activate the
      // goal loop. The permission mode is untouched — the dialog approves
      // without one, so execution runs under whatever mode the user has.
      //
      // 日本語
      // ダイアログで「ゴール実行を開始」が選ばれた場合はゴールループを起動する。権限モードは触らない
      // （ダイアログは権限モードを選ばずに承認するので、実行はユーザーが現在使っているモードのまま進む）。
      let goalActivationError: string | null = null;
      if (this.params.startGoal) {
        try {
          const goalMgr = this.config.getGoalManager();
          goalMgr.setGoal({
            objective: `Execute the approved plan from ${resolvedPlanPath}`,
            customContext: getCustomContextFromContext(),
          });
        } catch (e) {
          // Plan has already exited and mode has switched — surface the goal
          // activation failure to the user instead of swallowing it silently.
          // プランはすでに終了しモードも切り替わっているので、ゴール起動の失敗を黙って握りつぶさずユーザーに伝える。
          goalActivationError =
            e instanceof Error ? e.message : String(e);
          runLogger.error(
            '[ExitPlanMode] Failed to activate goal loop',
            e,
          );
        }
      }

      // Store allowedPrompts for use by the permission system during
      // implementation (best-effort: only if Config supports it).
      // 実装中に権限システムが使えるよう allowedPrompts を保存する（ベストエフォート: Config が対応している場合のみ）。
      if (this.params.allowedPrompts?.length) {
        this.config.setAllowedPrompts(this.params.allowedPrompts);
      }

      let planContent = '';
      try {
        planContent = (await readFileWithEncoding(resolvedPlanPath)).trim();
      } catch {
        // File read failed — fall through to the empty-plan branch.
        // ファイル読み込みに失敗した場合は、そのまま下の「計画が空」の分岐へ進む。
      }

      // Fire-and-forget: auto-name the session from the plan content.
      // Non-blocking — failures are silently discarded.
      // 投げっぱなし（fire-and-forget）: 計画内容からセッション名を自動で付ける。
      // 処理を待たず、失敗は黙って捨てる。
      // 【補足】`void` は「この Promise を意図的に await しない」ことを示す（未処理 Promise の lint 警告を避ける）。
      // 先頭 1000 文字だけ渡すのは、名前付け用の LLM 呼び出しのトークンを抑えるため【推測】。
      if (planContent) {
        void autoNameSessionFromPlan(
          planContent.slice(0, 1000),
          this.config,
        ).catch(() => {});
      }

      if (!planContent) {
        const toolUseResult: ExitPlanModeResult = {
          plan: null,
          isAgent: false,
          status: 'approved',
          filePath: resolvedPlanPath,
          planWasEdited,
        };
        return {
          llmContent:
            'User has approved exiting plan mode. You can now proceed.',
          returnDisplay: `Plan approved: ${resolvedPlanPath}`,
          toolUseResult,
        };
      }

      // 【補足】承認された計画本文をそのまま llmContent に埋め込んでモデルへ返す。
      // compact 等で文脈が失われても、実装開始時点の計画がモデルの手元に確実に残るようにするため。
      const approvedPlanHeader = planWasEdited
        ? '## Approved Plan (edited by user):'
        : '## Approved Plan:';

      const goalErrorSuffix = goalActivationError
        ? `\n\n⚠ Goal loop activation failed: ${goalActivationError}. ` +
          `You can manually run /goal <objective> to retry.`
        : '';

      return {
        llmContent:
          `User has approved your plan. You can now start coding.\n` +
          `Start with updating your todo list if applicable.\n\n` +
          `Your plan has been saved to: ${resolvedPlanPath}\n` +
          `You can refer back to it if needed during implementation.\n\n` +
          `${approvedPlanHeader}\n${planContent}${goalErrorSuffix}`,
        returnDisplay:
          `Plan approved: ${resolvedPlanPath}` +
          (goalActivationError
            ? `\n⚠ Goal loop activation failed: ${goalActivationError}`
            : ''),
        toolUseResult: {
          plan: planContent,
          isAgent: false,
          status: 'approved',
          filePath: resolvedPlanPath,
          planWasEdited,
        } satisfies ExitPlanModeResult,
      };
    } else {
      let planContent: string | null = null;
      try {
        planContent =
          (await readFileWithEncoding(resolvedPlanPath)).trim() || null;
      } catch {
        // Preserve the existing null fallback when the plan file is unavailable.
        // 計画ファイルが読めない場合は、既存どおり null のままにする。
      }

      const trimmedFeedback = feedback?.trim();
      if (trimmedFeedback) {
        const toolUseResult: ExitPlanModeResult = {
          plan: planContent,
          isAgent: false,
          status: 'rejected',
          filePath: resolvedPlanPath,
          feedback: trimmedFeedback,
        };
        return {
          llmContent:
            `Plan rejected. User feedback: ${trimmedFeedback}\n\n` +
            `The plan is stored at: ${resolvedPlanPath}\n` +
            `Revise the plan based on the feedback.`,
          returnDisplay: `Feedback: ${trimmedFeedback}`,
          toolUseResult,
        };
      } else {
        const toolUseResult: ExitPlanModeResult = {
          plan: planContent,
          isAgent: false,
          status: 'rejected',
          filePath: resolvedPlanPath,
        };
        return {
          llmContent:
            `Plan rejected. No feedback provided.\n\n` +
            `The plan is stored at: ${resolvedPlanPath}\n` +
            `Ask the user for specific feedback on how to improve the plan.`,
          returnDisplay: 'Rejected (no feedback)',
          toolUseResult,
        };
      }
    }
  }

  /**
   * Isolated plan-mode exit for a subagent. Mutates only the subagent's own
   * AgentLoopContext — never the global Config / PlanStateManager — so the
   * parent session's plan and permission state is left untouched.
   *
   * 日本語
   * サブエージェント用の、分離されたプランモード終了処理。サブエージェント自身の AgentLoopContext だけを
   * 変更し、グローバルな Config / PlanStateManager には触れないので、親セッションのプラン状態と
   * 権限状態はそのまま保たれる。
   * 【補足】`this.subagentContext!` の `!` は非 null アサーション（コンパイラに「null ではない」と伝える）。
   * 呼び出し元 execute() で存在確認済みなので安全。
   */
  private executeForSubagent(): ToolResult {
    const ctx = this.subagentContext!;
    const approved = this.params.approved ?? true;

    if (!approved) {
      const feedback = this.params.feedback?.trim();
      return {
        llmContent: feedback
          ? `Plan rejected. User feedback: ${feedback}\n\n` +
            `Revise your plan based on the feedback before exiting again.`
          : `Plan rejected. No feedback provided.\n\n` +
            `Ask the user for specific feedback on how to improve the plan.`,
        returnDisplay: feedback
          ? `Feedback: ${feedback}`
          : 'Rejected (no feedback)',
        toolUseResult: {
          plan: null,
          isAgent: true,
          status: 'rejected',
          filePath: '',
          ...(feedback ? { feedback } : {}),
        } satisfies ExitPlanModeResult,
      };
    }

    // Clear the isolated plan flag. Permission mode stays unchanged.
    // 分離されたプランフラグを下ろす。権限モードは変えない。
    ctx.planModeActive = false;

    return {
      llmContent:
        `You have exited plan mode. You can now proceed with implementation ` +
        `using your full tool set.`,
      returnDisplay: 'Exited plan mode',
      toolUseResult: {
        plan: null,
        isAgent: true,
        status: 'approved',
        filePath: '',
      } satisfies ExitPlanModeResult,
    };
  }
}
