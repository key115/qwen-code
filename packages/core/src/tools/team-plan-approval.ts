/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import { isSubagentLikeExecutionContext } from '../agents/runtime/subagent-plan-tool-policy.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
} from './tools.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';

// 【補足】このファイルの役割: 「計画承認が必要（plan-required）」なチームメイトが提出した計画を、
// リーダーが承認 / 却下するツール。packages/core/src/config/config.ts でチーム機能有効時に遅延登録され、
// 実処理は packages/core/src/agents/team/TeamManager.ts の resolvePlanApprovalRequest() が行う。
// 計画承認待ちのチームメイトは書き込み系ツール等が制限されており（subagent-plan-tool-policy.ts）、
// ここで承認されると指定の承認モード（targetMode）で作業を開始できる。

// 【補足】request_id = 承認要求の ID、action = 'approve'（承認）| 'reject'（却下）、message = チームメイトへの任意のフィードバック。
export interface TeamPlanApprovalParams {
  request_id: string;
  action: 'approve' | 'reject';
  message?: string;
}

class TeamPlanApprovalInvocation extends BaseToolInvocation<
  TeamPlanApprovalParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: TeamPlanApprovalParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return `${this.params.action} teammate plan ${this.params.request_id}`;
  }

  // 【補足】既定の権限を 'allow'（確認なし）にしている。リーダー自身がチームメイトの計画を承認 / 却下する
  // 操作で、このツール自体はファイル変更などを直接行わないためと思われる【推測】。
  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'allow';
  }

  // 【補足】実行手順:
  //  1. サブエージェント（チームメイト）的な実行コンテキストからの呼び出しは拒否（リーダー専用）
  //  2. TeamManager が無ければ「チーム未作成」エラー
  //  3. approve: リーダーがまだプランモードなら承認を拒否（要求は保留のまま）、そうでなければ
  //     チームメイトの承認モードを決めて resolvePlanApprovalRequest() に渡す
  //  4. reject: 却下を通知する
  // 要求 ID が不明などで resolvePlanApprovalRequest() が例外を投げた場合はエラー結果に変換する。
  async execute(_signal: AbortSignal): Promise<ToolResult> {
    if (isSubagentLikeExecutionContext()) {
      const msg = 'Only the team leader can approve teammate plans.';
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    const manager = this.config.getTeamManager();
    if (!manager) {
      const msg = 'No active team. Create a team first.';
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    try {
      if (this.params.action === 'approve') {
        const targetMode = this.getApprovalTargetMode();
        if (targetMode === ApprovalMode.PLAN) {
          const msg =
            'Cannot approve teammate plan while the leader is still in plan mode. Exit the leader plan mode first; the request remains pending.';
          return {
            llmContent: msg,
            returnDisplay: msg,
            error: { message: msg },
          };
        }
        manager.resolvePlanApprovalRequest(this.params.request_id, {
          action: 'approve',
          targetMode,
          message: this.params.message,
        });
        const msg = `Teammate plan request "${this.params.request_id}" approved.`;
        return { llmContent: msg, returnDisplay: msg };
      }

      manager.resolvePlanApprovalRequest(this.params.request_id, {
        action: 'reject',
        message: this.params.message,
      });
      const msg = `Teammate plan request "${this.params.request_id}" rejected.`;
      return { llmContent: msg, returnDisplay: msg };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        llmContent: `Failed to resolve teammate plan approval: ${message}`,
        returnDisplay: `Plan approval failed: ${message}`,
        error: { message },
      };
    }
  }

  // 【補足】承認後にチームメイトが使う承認モードを、リーダーの現在のモードから決める。
  //  - リーダーが AUTO（分類器による自動判定）ならチームメイトは DEFAULT（都度確認）にする
  //  - 信頼されていないフォルダでは AUTO_EDIT / YOLO（確認省略系）を引き継がず DEFAULT に下げる
  //  - それ以外はリーダーと同じモード
  // 権限をリーダー以上に広げないための安全側の判断と思われる【推測】。
  private getApprovalTargetMode(): ApprovalMode {
    const current = this.config.getApprovalMode();
    if (current === ApprovalMode.AUTO) {
      return ApprovalMode.DEFAULT;
    }
    if (
      !this.config.isTrustedFolder() &&
      (current === ApprovalMode.AUTO_EDIT || current === ApprovalMode.YOLO)
    ) {
      return ApprovalMode.DEFAULT;
    }
    return current;
  }
}

export class TeamPlanApprovalTool extends BaseDeclarativeTool<
  TeamPlanApprovalParams,
  ToolResult
> {
  static readonly Name = ToolNames.TEAM_PLAN_APPROVAL;

  constructor(private readonly config: Config) {
    super(
      TeamPlanApprovalTool.Name,
      ToolDisplayNames.TEAM_PLAN_APPROVAL,
      'Approve or reject a plan submitted by a plan-required teammate. Only the team leader can use this tool.',
      Kind.Think,
      {
        type: 'object',
        properties: {
          request_id: {
            type: 'string',
            description: 'The request id from the team plan approval request.',
          },
          action: {
            type: 'string',
            enum: ['approve', 'reject'],
            description: 'Approve or reject the teammate plan.',
          },
          message: {
            type: 'string',
            description:
              'Optional feedback for the teammate, especially when rejecting.',
          },
        },
        required: ['request_id', 'action'],
        additionalProperties: false,
      },
    );
  }

  // 【補足】JSON Schema 検証に加え、request_id が空白だけでないかなどを手動でチェックする。
  // エラー文字列を返すとツールは実行されず、そのメッセージがモデルに返る。null なら検証成功。
  override validateToolParams(params: TeamPlanApprovalParams): string | null {
    if (
      !params.request_id ||
      typeof params.request_id !== 'string' ||
      params.request_id.trim() === ''
    ) {
      return 'Parameter "request_id" must be a non-empty string.';
    }
    if (params.action !== 'approve' && params.action !== 'reject') {
      return 'Parameter "action" must be "approve" or "reject".';
    }
    if (params.message !== undefined && typeof params.message !== 'string') {
      return 'Parameter "message" must be a string when set.';
    }
    return null;
  }

  protected createInvocation(
    params: TeamPlanApprovalParams,
  ): ToolInvocation<TeamPlanApprovalParams, ToolResult> {
    return new TeamPlanApprovalInvocation(this.config, params);
  }
}
