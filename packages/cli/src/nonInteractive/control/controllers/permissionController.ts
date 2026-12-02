/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission Controller
 *
 * Handles permission-related control requests:
 * - can_use_tool: Check if tool usage is allowed
 * - set_permission_mode: Change permission mode at runtime
 *
 * Abstracts all permission logic from the session manager to keep it clean.
 *
 * 日本語
 * Permission Controller（権限コントローラー）
 *
 * 権限関連の制御リクエストを処理する:
 * - can_use_tool: ツールの使用が許可されているかを確認する
 * - set_permission_mode: 実行時に権限モードを変更する
 *
 * セッションマネージャーをすっきり保つため、権限ロジックをすべてここに切り出している。
 */

// 【補足】このファイルの役割: ツール実行の承認（パーミッション）を SDK（ホストアプリ）と橋渡しする。
// 2 方向の処理がある:
// 1. 受信（SDK → CLI）: can_use_tool / set_permission_mode リクエストに応答する（handleRequestPayload）。
// 2. 送信（CLI → SDK）: CoreToolScheduler でツール呼び出しが awaiting_approval（承認待ち）になったら、
//    getToolCallUpdateCallback() が検知して SDK に can_use_tool を送り、その結果（allow/deny）で
//    confirmationDetails.onConfirm() を呼んでツール実行を再開またはキャンセルする。
//    チームメイト（別プロセスのサブエージェント）やワークフローの承認も同じ仕組みで SDK に問い合わせる。
// 主な呼び出し元: packages/cli/src/nonInteractiveCli.ts（ControlService.permission 経由）。
import type { TeammateApprovalRequestEvent } from '@qwen-code/qwen-code-core/agents/team/team-events.js';
import type { WorkflowApproval } from '@qwen-code/qwen-code-core/agents/workflow-run-registry.js';
import type { WaitingToolCall } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import type {
  ToolExecuteConfirmationDetails,
  ToolMcpConfirmationDetails,
  ToolConfirmationPayload,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import {
  ApprovalMode,
  APPROVAL_MODES,
} from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { InputFormat } from '@qwen-code/qwen-code-core/output/types.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import type {
  CLIControlPermissionRequest,
  CLIControlSetPermissionModeRequest,
  ControlRequestPayload,
  PermissionMode,
  PermissionSuggestion,
} from '../../types.js';
import { BaseController } from './baseController.js';
import { buildPermissionSuggestions } from '../../permission-suggestions.js';

// 【補足】SDK へ can_use_tool を問い合わせる際の既定タイムアウト（60 秒）。
// initialize 時に SDK から指定があれば context.sdkCanUseToolTimeoutMs が優先される（systemController.ts 参照）。
// `60_000` の `_` は数値区切り文字（Java と同じく可読性のためだけのもの）。
const DEFAULT_CAN_USE_TOOL_TIMEOUT_MS = 60_000;

export class PermissionController extends BaseController {
  // 【補足】SDK へ問い合わせ中のツール呼び出し ID（callId）の集合。ツールスケジューラーの更新コールバックは
  // 同じ承認待ち呼び出しに対して何度も呼ばれうるため、二重に問い合わせないための重複防止に使う。
  private pendingOutgoingRequests = new Set<string>();

  /**
   * Handle permission control requests
   * （権限関連の制御リクエストを処理する。subtype で各ハンドラーへ振り分ける）
   */
  protected async handleRequestPayload(
    payload: ControlRequestPayload,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }

    switch (payload.subtype) {
      case 'can_use_tool':
        return this.handleCanUseTool(
          payload as CLIControlPermissionRequest,
          signal,
        );

      case 'set_permission_mode':
        return this.handleSetPermissionMode(
          payload as CLIControlSetPermissionModeRequest,
          signal,
        );

      default:
        throw new Error(`Unsupported request subtype in PermissionController`);
    }
  }

  /**
   * Handle can_use_tool request
   *
   * Comprehensive permission evaluation based on:
   * - Permission mode (approval level)
   * - Tool registry validation
   * - Error handling with safe defaults
   *
   * 日本語
   * can_use_tool リクエストを処理する。
   *
   * 以下に基づいて総合的に権限を評価する:
   * - 権限モード（承認レベル）
   * - ツールレジストリでの存在確認
   * - 安全側に倒した既定値によるエラー処理（評価に失敗したら deny）
   *
   * 【補足】こちらは SDK から CLI へ「このツールを使ってよいか」を尋ねられた場合の応答。
   * 戻り値の behavior は 'allow' | 'deny'（文字列リテラルのユニオン型）。
   */
  private async handleCanUseTool(
    payload: CLIControlPermissionRequest,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }

    const toolName = payload.tool_name;
    if (
      !toolName ||
      typeof toolName !== 'string' ||
      toolName.trim().length === 0
    ) {
      return {
        subtype: 'can_use_tool',
        behavior: 'deny',
        message: 'Missing or invalid tool_name in can_use_tool request',
      };
    }

    let behavior: 'allow' | 'deny' = 'allow';
    let message: string | undefined;

    try {
      // Check permission mode first
      // まず権限モードを確認する
      const permissionResult = this.checkPermissionMode();
      if (!permissionResult.allowed) {
        behavior = 'deny';
        message = permissionResult.message;
      }

      // Check tool registry if permission mode allows
      // 権限モードで許可された場合のみ、ツールレジストリを確認する
      if (behavior === 'allow') {
        const registryResult = this.checkToolRegistry(toolName);
        if (!registryResult.allowed) {
          behavior = 'deny';
          message = registryResult.message;
        }
      }
    } catch (error) {
      behavior = 'deny';
      message =
        error instanceof Error
          ? `Failed to evaluate tool permission: ${error.message}`
          : 'Failed to evaluate tool permission';
    }

    const response: Record<string, unknown> = {
      subtype: 'can_use_tool',
      behavior,
    };

    if (message) {
      response['message'] = message;
    }

    return response;
  }

  /**
   * Check permission mode for tool execution
   * （ツール実行に関して権限モードを確認する）
   *
   * 【補足】DEFAULT モード（毎回手動承認）なら不許可、それ以外の有効なモード
   * （APPROVAL_MODES に含まれる plan / auto-edit / auto / yolo）なら許可、未知のモードなら不許可。
   * plan モードでもここでは許可になる点に注意（プランモードの制限は別の層で行われる【推測】）。
   */
  private checkPermissionMode(): { allowed: boolean; message?: string } {
    const mode = this.context.permissionMode;

    if (mode === ApprovalMode.DEFAULT) {
      return {
        allowed: false,
        message:
          'Tool execution requires manual approval. Update permission mode or approve via host.',
      };
    }

    const validModes = APPROVAL_MODES as readonly PermissionMode[];
    if (validModes.includes(mode)) {
      return { allowed: true };
    }

    return {
      allowed: false,
      message: `Invalid permission mode: ${mode}. Valid values are: ${validModes.join(', ')}`,
    };
  }

  /**
   * Check if tool exists in registry
   * （ツールがレジストリに登録されているかを確認する）
   */
  private checkToolRegistry(toolName: string): {
    allowed: boolean;
    message?: string;
  } {
    try {
      // Access tool registry through config
      // Config を通じてツールレジストリにアクセスする
      // 【補足】`as unknown as {...}` は二段キャストで、Config を「getToolRegistry を持つかもしれない型」として扱う。
      // typeof で存在確認しているため、メソッドを持たない Config（テスト用モック等）でも落ちずに許可扱いになる。
      const config = this.context.config;
      const registryProvider = config as unknown as {
        getToolRegistry?: () => {
          getTool?: (name: string) => unknown;
        };
      };

      if (typeof registryProvider.getToolRegistry === 'function') {
        const registry = registryProvider.getToolRegistry();
        if (
          registry &&
          typeof registry.getTool === 'function' &&
          !registry.getTool(toolName)
        ) {
          return {
            allowed: false,
            message: `Tool "${toolName}" is not registered.`,
          };
        }
      }

      return { allowed: true };
    } catch (error) {
      return {
        allowed: false,
        message: `Failed to check tool registry: ${error instanceof Error ? error.message : 'Unknown error'}`,
      };
    }
  }

  /**
   * Handle set_permission_mode request
   *
   * Updates the permission mode in the context
   *
   * 日本語
   * set_permission_mode リクエストを処理する。
   * コンテキストの権限モードを更新する。
   * 【補足】不正なモードは例外となり、dispatch() 経由で SDK にエラー応答が返る。
   */
  private async handleSetPermissionMode(
    payload: CLIControlSetPermissionModeRequest,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }

    const mode = payload.mode;
    const validModes = APPROVAL_MODES as readonly PermissionMode[];

    if (!validModes.includes(mode)) {
      throw new Error(
        `Invalid permission mode: ${mode}. Valid values are: ${validModes.join(', ')}`,
      );
    }

    // Apply the core approval mode first: in an untrusted folder
    // `setApprovalMode` throws `TrustGateError`. Assigning the context mode
    // before that call would leave this controller answering `allow` for every
    // later `can_use_tool` (checkPermissionMode reads context.permissionMode)
    // while core Config stayed in DEFAULT and the host had been told the
    // escalation failed. The error keeps propagating so acpAgent can still map
    // it to a typed `trust_gate` rejection.
    //
    // 日本語
    // まずコア側の承認モードを適用する: 信頼されていないフォルダーでは
    // `setApprovalMode` が `TrustGateError` を投げる。その呼び出しより前にコンテキストのモードを代入してしまうと、
    // コアの Config は DEFAULT のままでホストには昇格失敗と伝えたにもかかわらず、このコントローラーは
    // 以降の `can_use_tool` すべてに `allow` と答えてしまう（checkPermissionMode は context.permissionMode を読むため）。
    // エラーはそのまま伝播させ、acpAgent が型付きの `trust_gate` 拒否に変換できるようにしている。
    this.context.config.setApprovalMode(mode as ApprovalMode);
    this.context.permissionMode = mode;

    this.debugLogger.info(
      `[PermissionController] Permission mode updated to: ${mode}`,
    );

    return { status: 'updated', mode };
  }

  /**
   * Build permission suggestions for tool confirmation UI
   *
   * This method creates UI suggestions based on tool confirmation details,
   * helping the host application present appropriate permission options.
   *
   * 日本語
   * ツール確認 UI 向けの権限候補を組み立てる。
   * ツールの確認詳細をもとに UI 用の候補を作り、ホストアプリケーションが適切な権限の選択肢を
   * 提示できるようにする。（実体は packages/cli/src/nonInteractive/permission-suggestions.ts）
   */
  buildPermissionSuggestions(
    confirmationDetails: unknown,
  ): PermissionSuggestion[] | null {
    return buildPermissionSuggestions(confirmationDetails);
  }

  /**
   * Get callback for monitoring tool calls and handling outgoing permission requests
   * This is passed to executeToolCall to hook into CoreToolScheduler updates
   *
   * 日本語
   * ツール呼び出しを監視し、送信側の権限リクエストを扱うコールバックを取得する。
   * これを executeToolCall に渡し、CoreToolScheduler の更新に割り込ませる。
   *
   * 【補足】コールバック生成時に一度だけターン用の中断シグナルを捕捉する（getTurnRequestAbortSignal）。
   * コールバックは呼び出し一覧を受け取るたびに、status が 'awaiting_approval' かつ onConfirm を持ち、
   * まだ問い合わせていない callId のものについて handleOutgoingPermissionRequest() を起動する。
   * `void promise` は「結果を待たない（fire-and-forget）」ことを明示する書き方。
   */
  getToolCallUpdateCallback(): (toolCalls: unknown[]) => void {
    const turnSignal = this.getTurnRequestAbortSignal();
    return (toolCalls: unknown[]) => {
      for (const call of toolCalls) {
        if (
          call &&
          typeof call === 'object' &&
          (call as { status?: string }).status === 'awaiting_approval'
        ) {
          const awaiting = call as WaitingToolCall;
          if (
            typeof awaiting.confirmationDetails?.onConfirm === 'function' &&
            !this.pendingOutgoingRequests.has(awaiting.request.callId)
          ) {
            this.pendingOutgoingRequests.add(awaiting.request.callId);
            void this.handleOutgoingPermissionRequest(awaiting, turnSignal);
          }
        }
      }
    };
  }

  /**
   * Build the confirmation payload for an approved (`allow`) tool call.
   *
   * `updatedInput` carries the (possibly sanitised) tool args the host
   * wants executed. For `ask_user_question` the host also delivers the
   * user's answers on this channel as `updatedInput.answers`; those
   * answers must reach the tool via `payload.answers` (the tool reads
   * them from there, not from its args). Answers are promoted only for
   * `ask_user_question`, so a same-named `answers` field on any other
   * tool's input can never leak into the confirmation payload.
   *
   * Returns `undefined` when the host sent no usable `updatedInput`, so
   * callers fall back to a plain single-argument confirmation.
   *
   * 日本語
   * 承認（`allow`）されたツール呼び出し用の確認ペイロードを組み立てる。
   *
   * `updatedInput` には、ホストが実行させたい（場合によってはサニタイズ済みの）ツール引数が入る。
   * `ask_user_question` の場合、ホストはユーザーの回答もこの経路で `updatedInput.answers` として届ける。
   * その回答は `payload.answers` 経由でツールに届けなければならない（ツールは引数ではなくそこから読む）。
   * 回答の昇格は `ask_user_question` に限って行うため、他のツールの入力にたまたま同名の
   * `answers` フィールドがあっても、確認ペイロードへ漏れ出すことはない。
   *
   * ホストが使える `updatedInput` を送ってこなかった場合は `undefined` を返し、
   * 呼び出し側は引数 1 つだけの通常の確認にフォールバックする。
   *
   * 【補足】`...(cond ? { answers } : {})` はスプレッド構文で、条件が真のときだけ answers プロパティを追加するイディオム。
   */
  private buildAllowConfirmationPayload(
    toolName: string,
    updatedInput: unknown,
  ): ToolConfirmationPayload | undefined {
    if (
      !updatedInput ||
      typeof updatedInput !== 'object' ||
      Array.isArray(updatedInput)
    ) {
      return undefined;
    }
    const updatedInputObj = updatedInput as Record<string, unknown>;
    const answers =
      toolName === ToolNames.ASK_USER_QUESTION
        ? updatedInputObj['answers']
        : undefined;
    return {
      updatedInput: updatedInputObj,
      ...(answers && typeof answers === 'object' && !Array.isArray(answers)
        ? { answers: answers as Record<string, string> }
        : {}),
    };
  }

  /**
   * Handle a teammate tool approval request routed via the
   * TEAMMATE_APPROVAL_REQUEST team event. Stream-json only —
   * non-stream-json sessions handle teammate approvals directly
   * in `nonInteractiveCli.ts` (mode-aware fallback that warns on
   * stderr and cancels). The caller in nonInteractiveCli only
   * forwards events here when `options.controlService` is set,
   * which is itself stream-json-only. Defensive guard remains
   * in case that contract is ever broken.
   *
   * 日本語
   * TEAMMATE_APPROVAL_REQUEST チームイベント経由で届いた、チームメイトのツール承認リクエストを処理する。
   * stream-json 専用 — stream-json 以外のセッションでは、チームメイトの承認は
   * `nonInteractiveCli.ts` 内で直接処理される（モードに応じたフォールバックで、stderr に警告してキャンセルする）。
   * nonInteractiveCli 側の呼び出し元は `options.controlService` が設定されているときだけここへイベントを
   * 転送し、その controlService 自体が stream-json 専用である。それでも、この前提が崩れた場合に備えて
   * 防御的なチェックを残している。
   *
   * 【補足】結果は戻り値ではなく event.respond(outcome, payload) でチームメイト側に返す。
   * 呼び出し元（packages/cli/src/nonInteractiveCli.ts）は結果を待たずに呼ぶため、このメソッドは決して reject しないよう作られている。
   */
  async handleTeammateApproval(
    event: TeammateApprovalRequestEvent,
  ): Promise<void> {
    try {
      if (this.context.abortSignal.aborted) {
        await event.respond(ToolConfirmationOutcome.Cancel, {
          cancelMessage: `The host approval request for "${event.toolName}" was aborted.`,
        });
        return;
      }

      const inputFormat = this.context.config.getInputFormat?.();
      if (inputFormat !== InputFormat.STREAM_JSON) {
        // Should not happen under the current wiring; cancel
        // safely rather than silently auto-proceeding.
        // 現在の配線ではここに来ないはず。黙って自動承認するのではなく、安全側に倒してキャンセルする。
        await event.respond(ToolConfirmationOutcome.Cancel, {
          cancelMessage: this.getInteractionUnavailableMessage(event.toolName),
        });
        return;
      }

      // Stream-json mode: ask SDK for permission.
      // stream-json モード: SDK に権限を問い合わせる。
      // 【補足】チームメイトのツール呼び出しには CLI 側の callId がないため、名前とタイムスタンプから擬似 ID を作る。
      const callId = `teammate-${event.teammateName}-${event.timestamp}`;
      const response = await this.sendControlRequest(
        {
          subtype: 'can_use_tool',
          tool_name: event.toolName,
          tool_use_id: callId,
          input: event.toolInput,
          permission_suggestions: buildPermissionSuggestions(
            event.confirmationDetails,
          ),
          blocked_path: null,
        } as CLIControlPermissionRequest,
        undefined,
        this.context.abortSignal,
      );

      if (response.subtype !== 'success') {
        await event.respond(ToolConfirmationOutcome.Cancel, {
          cancelMessage: this.getInteractionUnavailableMessage(event.toolName),
        });
        return;
      }

      const payload = (response.response || {}) as Record<string, unknown>;
      const behavior = String(payload['behavior'] || '').toLowerCase();

      if (behavior === 'allow') {
        // Forward `updatedInput` (the SDK's sanitised tool args)
        // to the teammate's scheduler so a host that approves a
        // command-with-stripped-flag, or a write-with-rewritten-
        // path, actually runs the sanitised version. Without
        // this, the teammate runs the original (un-sanitised)
        // args and the host's policy is silently bypassed. The
        // leader's same-process path mutates `request.args`
        // directly; teammates can't reach across process so the
        // payload carries the override instead. For
        // `ask_user_question` this same payload also carries the
        // user's answers, mirroring the leader path.
        //
        // 日本語
        // `updatedInput`（SDK がサニタイズしたツール引数）をチームメイトのスケジューラーへ転送する。
        // これにより、ホストが「危険なフラグを除いたコマンド」や「パスを書き換えた書き込み」を承認した場合に、
        // 実際にサニタイズ後の版が実行される。これが無いと、チームメイトは元の（未サニタイズの）引数で実行してしまい、
        // ホストのポリシーが黙って迂回される。リーダー（同一プロセス）側の経路は `request.args` を直接書き換えるが、
        // チームメイトはプロセスをまたいで触れないため、ペイロードで上書き内容を運ぶ。
        // `ask_user_question` では、このペイロードがユーザーの回答も運ぶ（リーダー側の経路と同じ）。
        const respondPayload = this.buildAllowConfirmationPayload(
          event.toolName,
          payload['updatedInput'],
        );
        await event.respond(
          ToolConfirmationOutcome.ProceedOnce,
          respondPayload,
        );
      } else {
        const cancelMessage =
          typeof payload['message'] === 'string'
            ? payload['message']
            : undefined;
        await event.respond(
          ToolConfirmationOutcome.Cancel,
          cancelMessage ? { cancelMessage } : undefined,
        );
      }
    } catch (error) {
      this.debugLogger.error(
        '[PermissionController] Teammate approval failed:',
        error,
      );
      // Best-effort: respond() can itself reject (the teammate's
      // scheduler re-throws, or the teammate terminated mid-request).
      // Swallow it so handleTeammateApproval never rejects out of its
      // own error path — call sites fire-and-forget this method, and
      // an escaped rejection here is an unhandledRejection that can
      // take down an SDK session.
      //
      // 日本語
      // ベストエフォート: respond() 自体が reject することもある（チームメイトのスケジューラーが再スローした、
      // あるいはリクエスト途中でチームメイトが終了した場合）。それを握りつぶし、handleTeammateApproval が
      // 自分のエラー処理経路から reject を漏らさないようにする — 呼び出し側はこのメソッドを結果を待たずに
      // 呼ぶ（fire-and-forget）ため、ここで漏れた reject は unhandledRejection となり、SDK セッションを落としかねない。
      try {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        await event.respond(ToolConfirmationOutcome.Cancel, {
          cancelMessage: `The host approval request for "${event.toolName}" failed: ${errorMessage}`,
        });
      } catch (cancelError) {
        this.debugLogger.error(
          '[PermissionController] Teammate approval cancel failed:',
          cancelError,
        );
      }
    }
  }

  // 【補足】ワークフロー実行（WorkflowRunRegistry が管理する実行 runId）中の承認待ちを SDK に問い合わせる。
  // 結果は registry.resolvePendingApproval() で ProceedOnce（許可）または Cancel として返す。
  // 手順: (1) approvalSignal が中断済み、または stream-json 以外なら即キャンセル。
  // (2) セッション全体と承認個別の中断シグナルを AbortSignal.any で合成し、can_use_tool を送信。
  // (3) success かつ behavior=allow なら許可（updatedInput をペイロード化）、それ以外は拒否（message があれば理由付き）。
  // (4) 例外（タイムアウト・中断など）はすべてキャンセルとして扱う。
  // 呼び出し元: packages/cli/src/nonInteractiveCli.ts（ControlService.permission.handleWorkflowApproval）。
  async handleWorkflowApproval(
    runId: string,
    approval: WorkflowApproval,
    rawArgs: Record<string, unknown>,
    approvalSignal: AbortSignal,
  ): Promise<void> {
    const registry = this.context.config.getWorkflowRunRegistry();
    if (approvalSignal.aborted) {
      await registry.resolvePendingApproval(
        runId,
        approval.approvalId,
        ToolConfirmationOutcome.Cancel,
      );
      return;
    }
    const inputFormat = this.context.config.getInputFormat?.();
    if (inputFormat !== InputFormat.STREAM_JSON) {
      await registry.resolvePendingApproval(
        runId,
        approval.approvalId,
        ToolConfirmationOutcome.Cancel,
      );
      return;
    }
    const signal = AbortSignal.any([this.context.abortSignal, approvalSignal]);
    try {
      const response = await this.sendControlRequest(
        {
          subtype: 'can_use_tool',
          tool_name: approval.name,
          tool_use_id: approval.approvalId,
          input: rawArgs,
          permission_suggestions: buildPermissionSuggestions(
            approval.confirmationDetails,
          ),
          blocked_path: null,
        } as CLIControlPermissionRequest,
        this.context.sdkCanUseToolTimeoutMs ?? DEFAULT_CAN_USE_TOOL_TIMEOUT_MS,
        signal,
      );
      const payload = (response.response || {}) as Record<string, unknown>;
      const allowed =
        response.subtype === 'success' &&
        String(payload['behavior'] || '').toLowerCase() === 'allow';
      const confirmationPayload = allowed
        ? this.buildAllowConfirmationPayload(
            approval.name,
            payload['updatedInput'],
          )
        : typeof payload['message'] === 'string'
          ? ({ cancelMessage: payload['message'] } as ToolConfirmationPayload)
          : undefined;
      await registry.resolvePendingApproval(
        runId,
        approval.approvalId,
        allowed
          ? ToolConfirmationOutcome.ProceedOnce
          : ToolConfirmationOutcome.Cancel,
        confirmationPayload,
      );
    } catch (error) {
      this.debugLogger.error(
        '[PermissionController] Workflow approval failed:',
        error,
      );
      await registry.resolvePendingApproval(
        runId,
        approval.approvalId,
        ToolConfirmationOutcome.Cancel,
      );
    }
  }

  /**
   * Handle outgoing permission request
   *
   * Behavior depends on input format:
   * - stream-json mode: Send can_use_tool to SDK and await response
   * - Other modes: Check local approval mode and decide immediately
   *
   * 日本語
   * 送信側の権限リクエストを処理する。
   *
   * 入力形式によって動作が変わる:
   * - stream-json モード: SDK に can_use_tool を送り、応答を待つ
   * - それ以外のモード: ローカルの承認モードを確認して即座に決める
   *
   * 【補足】ユーザー操作が必須のツール（requiresUserInteraction。例: exit_plan_mode, ask_user_question）は、
   * stream-json 以外ではダイアログを出せないため常にキャンセルする。
   * どの経路でも最終的に onConfirm() を必ず呼ぶ（呼ばないとツール呼び出しが承認待ちのまま止まってしまう）。
   * finally で pendingOutgoingRequests から callId を外し、重複防止の記録を解除する。
   */
  private async handleOutgoingPermissionRequest(
    toolCall: WaitingToolCall,
    signal: AbortSignal,
  ): Promise<void> {
    const requiresUserInteraction =
      toolCall.invocation?.requiresUserInteraction?.() === true;
    const interactionUnavailableMessage = this.getInteractionUnavailableMessage(
      toolCall.request.name,
    );
    try {
      // Check if already aborted
      // すでに中断されていないか確認する
      if (signal.aborted) {
        await toolCall.confirmationDetails.onConfirm(
          ToolConfirmationOutcome.Cancel,
        );
        return;
      }

      const inputFormat = this.context.config.getInputFormat?.();
      const isStreamJsonMode = inputFormat === InputFormat.STREAM_JSON;
      if (!isStreamJsonMode) {
        if (requiresUserInteraction) {
          await toolCall.confirmationDetails.onConfirm(
            ToolConfirmationOutcome.Cancel,
            {
              cancelMessage: interactionUnavailableMessage,
            },
          );
          return;
        }
        // No SDK available - use local permission check
        // SDK が使えない — ローカルの権限チェックで判断する
        const modeCheck = this.checkPermissionMode();
        const outcome = modeCheck.allowed
          ? ToolConfirmationOutcome.ProceedOnce
          : ToolConfirmationOutcome.Cancel;

        await toolCall.confirmationDetails.onConfirm(outcome);
        return;
      }

      // Stream-json mode: ask SDK for permission
      // stream-json モード: SDK に権限を問い合わせる
      const permissionSuggestions = this.buildPermissionSuggestions(
        toolCall.confirmationDetails,
      );

      const response = await this.sendControlRequest(
        {
          subtype: 'can_use_tool',
          tool_name: toolCall.request.name,
          tool_use_id: toolCall.request.callId,
          input: toolCall.request.args,
          permission_suggestions: permissionSuggestions,
          blocked_path: null,
        } as CLIControlPermissionRequest,
        this.context.sdkCanUseToolTimeoutMs ?? DEFAULT_CAN_USE_TOOL_TIMEOUT_MS,
        signal,
      );

      if (response.subtype !== 'success') {
        await toolCall.confirmationDetails.onConfirm(
          ToolConfirmationOutcome.Cancel,
          requiresUserInteraction
            ? {
                cancelMessage: interactionUnavailableMessage,
              }
            : undefined,
        );
        return;
      }

      const payload = (response.response || {}) as Record<string, unknown>;
      const behavior = String(payload['behavior'] || '').toLowerCase();

      if (behavior === 'allow') {
        // exit_plan_mode approves through the dialog alone: its onConfirm
        // takes no payload, and the approved plan must not be replaced by
        // the host's updatedInput. Any other requiresUserInteraction tool
        // (e.g. ask_user_question) must take the updatedInput path below —
        // that channel carries the user's answers.
        //
        // 日本語
        // exit_plan_mode はダイアログでの承認だけで完結する: その onConfirm はペイロードを取らず、
        // 承認されたプランをホストの updatedInput で置き換えてはならない。それ以外の requiresUserInteraction ツール
        // （例: ask_user_question）は下の updatedInput の経路を通らなければならない — その経路がユーザーの回答を運ぶため。
        if (
          requiresUserInteraction &&
          toolCall.request.name === ToolNames.EXIT_PLAN_MODE &&
          toolCall.invocation?.canAutoApproveOnAllow?.() !== false
        ) {
          await toolCall.confirmationDetails.onConfirm(
            ToolConfirmationOutcome.ProceedOnce,
          );
          return;
        }
        // Handle updated input if provided. The SDK's `can_use_tool`
        // callback returns `updatedInput` — the (possibly sanitised)
        // tool args the host wants executed. For most tools this simply
        // overrides `request.args`. For `ask_user_question` the host also
        // uses this channel to deliver the user's answers: it returns
        // `{ ...originalInput, answers }`, and those answers must reach the
        // tool via the confirmation payload (`payload.answers`) — the tool
        // reads answers from there, not from `request.args`.
        //
        // 日本語
        // 更新された入力があれば処理する。SDK の `can_use_tool` コールバックは `updatedInput` —
        // ホストが実行させたい（場合によってはサニタイズ済みの）ツール引数 — を返す。多くのツールでは、
        // これは単に `request.args` を上書きするだけ。`ask_user_question` ではホストがこの経路でユーザーの回答も
        // 届ける: `{ ...originalInput, answers }` を返し、その回答は確認ペイロード（`payload.answers`）経由で
        // ツールに届けなければならない — ツールは `request.args` ではなくそこから回答を読む。
        const confirmationPayload = this.buildAllowConfirmationPayload(
          toolCall.request.name,
          payload['updatedInput'],
        );

        if (confirmationPayload) {
          // Override the tool's args in-process with the host's
          // sanitised input before confirming.
          // 確認する前に、ホストのサニタイズ済み入力でツールの引数をプロセス内で上書きする。
          toolCall.request.args = confirmationPayload.updatedInput ?? {};
          await toolCall.confirmationDetails.onConfirm(
            ToolConfirmationOutcome.ProceedOnce,
            confirmationPayload,
          );
        } else {
          await toolCall.confirmationDetails.onConfirm(
            ToolConfirmationOutcome.ProceedOnce,
          );
        }
      } else {
        // Extract cancel message from response if available
        // 応答にキャンセル理由のメッセージがあれば取り出す
        const cancelMessage =
          typeof payload['message'] === 'string'
            ? payload['message']
            : undefined;

        await toolCall.confirmationDetails.onConfirm(
          ToolConfirmationOutcome.Cancel,
          cancelMessage ? { cancelMessage } : undefined,
        );
      }
    } catch (error) {
      this.debugLogger.error(
        '[PermissionController] Outgoing permission failed:',
        error,
      );

      // Extract error message
      // エラーメッセージを取り出す
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      // On error, pass error message as cancel message
      // Only pass payload for exec and mcp types that support it
      // エラー時は、エラーメッセージをキャンセル理由として渡す。
      // ペイロードはそれをサポートする exec と mcp タイプにだけ渡す。
      // 【注意: 実装との差異】実際の条件は ['edit', 'exec', 'mcp'] で edit も含む。
      // さらに else 側でも同じ cancelMessage ペイロードを渡しているため、現状は型によって結果が変わらない。
      const confirmationType = toolCall.confirmationDetails.type;
      if (requiresUserInteraction) {
        await toolCall.confirmationDetails.onConfirm(
          ToolConfirmationOutcome.Cancel,
          {
            cancelMessage: interactionUnavailableMessage,
          },
        );
      } else if (['edit', 'exec', 'mcp'].includes(confirmationType)) {
        const execOrMcpDetails = toolCall.confirmationDetails as
          | ToolExecuteConfirmationDetails
          | ToolMcpConfirmationDetails;
        await execOrMcpDetails.onConfirm(ToolConfirmationOutcome.Cancel, {
          cancelMessage: `Error: ${errorMessage}`,
        });
      } else {
        await toolCall.confirmationDetails.onConfirm(
          ToolConfirmationOutcome.Cancel,
          {
            cancelMessage: `Error: ${errorMessage}`,
          },
        );
      }
    } finally {
      this.pendingOutgoingRequests.delete(toolCall.request.callId);
    }
  }

  // 【補足】ホストが承認ダイアログを提示できなかったときのキャンセル理由文を作る。
  // exit_plan_mode だけは、プランモードを抜ける別の方法（モード切替や /plan exit）を案内する専用文言にしている。
  private getInteractionUnavailableMessage(toolName: string): string {
    return toolName === ToolNames.EXIT_PLAN_MODE
      ? 'The host could not present plan-exit approval. Use the host mode selector or /plan exit to leave plan mode.'
      : `The host could not present the required approval for "${toolName}".`;
  }
}
