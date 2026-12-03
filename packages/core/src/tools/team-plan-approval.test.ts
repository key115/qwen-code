/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode, type Config } from '../config/config.js';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import { runWithTeammateIdentity } from '../agents/team/identity.js';
import {
  TeamPlanApprovalTool,
  type TeamPlanApprovalParams,
} from './team-plan-approval.js';

// 【補足】このファイルの役割: TeamPlanApprovalTool（team-plan-approval.ts）の単体テスト。
// エージェントチームでは、プランモード必須のチームメイトは作業前に計画をリーダーへ提出する。
// このツールはリーダーがその計画承認リクエスト（request_id）を承認（approve）/却下（reject）するためのもの。
// 承認時は、チームメイトが計画後に切り替わる承認モード（targetMode）をリーダーの現在のモードから決める。
// 検証観点:
//   - 承認時の targetMode の決め方（信頼されていないフォルダや AUTO モードでは DEFAULT に格下げ）
//   - リーダー自身がまだ plan モードなら確定させない
//   - チームメイトやサブエージェントからは使えない（リーダー専用）
//   - 引数バリデーション
// TeamManager.resolvePlanApprovalRequest をモックし、どんな引数で呼ばれたかで判定する。

describe('TeamPlanApprovalTool', () => {
  let approvalMode: ApprovalMode;
  let resolvePlanApprovalRequest: ReturnType<typeof vi.fn>;
  let config: Config;
  let tool: TeamPlanApprovalTool;

  beforeEach(() => {
    approvalMode = ApprovalMode.DEFAULT;
    resolvePlanApprovalRequest = vi.fn();
    config = {
      getApprovalMode: vi.fn(() => approvalMode),
      isTrustedFolder: vi.fn(() => true),
      getTeamManager: vi.fn(() => ({ resolvePlanApprovalRequest })),
    } as unknown as Config;
    tool = new TeamPlanApprovalTool(config);
  });

  it('approves a pending teammate plan using the leader current mode', async () => {
    approvalMode = ApprovalMode.AUTO_EDIT;
    const result = await tool
      .build({
        request_id: 'req-1',
        action: 'approve',
        message: 'Proceed.',
      })
      .execute(new AbortController().signal);

    expect(resolvePlanApprovalRequest).toHaveBeenCalledWith('req-1', {
      action: 'approve',
      targetMode: ApprovalMode.AUTO_EDIT,
      message: 'Proceed.',
    });
    expect(result.llmContent).toContain('approved');
  });

  // 【補足】信頼されていない（untrusted）ワークスペースでは、リーダーが YOLO（全自動承認）でも
  // チームメイトには DEFAULT（都度確認）しか与えない。信頼されていない場所での権限昇格を防ぐため。
  it('downgrades approval target mode to default in untrusted workspaces', async () => {
    approvalMode = ApprovalMode.YOLO;
    vi.mocked(config.isTrustedFolder).mockReturnValue(false);

    await tool
      .build({ request_id: 'req-1', action: 'approve' })
      .execute(new AbortController().signal);

    expect(resolvePlanApprovalRequest).toHaveBeenCalledWith('req-1', {
      action: 'approve',
      targetMode: ApprovalMode.DEFAULT,
      message: undefined,
    });
  });

  // 【補足】AUTO（分類器による自動判定）モードは、信頼済みワークスペースでもチームメイトへは引き継がず DEFAULT にする。
  // 【推測】チームメイト側で分類器の判断を前提にした自動実行を広げないための安全策。
  it('downgrades auto approval target mode even in trusted workspaces', async () => {
    approvalMode = ApprovalMode.AUTO;

    await tool
      .build({ request_id: 'req-1', action: 'approve' })
      .execute(new AbortController().signal);

    expect(resolvePlanApprovalRequest).toHaveBeenCalledWith('req-1', {
      action: 'approve',
      targetMode: ApprovalMode.DEFAULT,
      message: undefined,
    });
  });

  // 【補足】リーダー自身が plan モードのままだと「計画後のモード」が決められないため、
  // リクエストを確定（settle）せずエラーを返す。リクエストは保留のまま残り、後で承認し直せる。
  it('does not settle the request when the leader is still in plan mode', async () => {
    approvalMode = ApprovalMode.PLAN;

    const result = await tool
      .build({ request_id: 'req-1', action: 'approve' })
      .execute(new AbortController().signal);

    expect(resolvePlanApprovalRequest).not.toHaveBeenCalled();
    expect(result.error?.message).toContain('leader is still in plan mode');
  });

  it('rejects a pending teammate plan without a target mode', async () => {
    const result = await tool
      .build({
        request_id: 'req-1',
        action: 'reject',
        message: 'Add rollback details.',
      })
      .execute(new AbortController().signal);

    expect(resolvePlanApprovalRequest).toHaveBeenCalledWith('req-1', {
      action: 'reject',
      message: 'Add rollback details.',
    });
    expect(result.llmContent).toContain('rejected');
  });

  // 【補足】以下 2 つ: 実行時のコンテキスト（runWithTeammateIdentity / runWithAgentContext で設定）を見て、
  // チームメイトやサブエージェントが呼んだ場合は拒否する。チームメイトが自分の計画を自分で承認するのを防ぐ。
  it('is unavailable to teammates at runtime', async () => {
    const result = await runWithTeammateIdentity(
      {
        agentId: 'planner@test',
        agentName: 'planner',
        teamName: 'test',
        isTeamLead: false,
      },
      () =>
        tool
          .build({ request_id: 'req-1', action: 'approve' })
          .execute(new AbortController().signal),
    );

    expect(resolvePlanApprovalRequest).not.toHaveBeenCalled();
    expect(result.error?.message).toContain('Only the team leader');
  });

  it('is unavailable to subagents at runtime', async () => {
    const result = await runWithAgentContext('child-agent', () =>
      tool
        .build({ request_id: 'req-1', action: 'approve' })
        .execute(new AbortController().signal),
    );

    expect(resolvePlanApprovalRequest).not.toHaveBeenCalled();
    expect(result.error?.message).toContain('Only the team leader');
  });

  it('uses the standard message when there is no active team', async () => {
    vi.mocked(config.getTeamManager).mockReturnValue(null);

    const result = await tool
      .build({ request_id: 'req-1', action: 'approve' })
      .execute(new AbortController().signal);

    expect(result.error?.message).toBe('No active team. Create a team first.');
  });

  // 【補足】引数検証: request_id は空不可、action は 'approve' / 'reject' のみ、message は文字列のみ。
  // validateToolParams はエラー時にメッセージ文字列、問題なければ null を返す。
  it('validates request parameters', () => {
    expect(
      tool.validateToolParams({ request_id: '', action: 'approve' }),
    ).toContain('request_id');
    expect(
      tool.validateToolParams({
        request_id: 'req-1',
        action: 'maybe',
      } as unknown as TeamPlanApprovalParams),
    ).toContain('action');
    expect(
      tool.validateToolParams({
        request_id: 'req-1',
        action: 'approve',
        message: 42,
      } as unknown as TeamPlanApprovalParams),
    ).toContain('message');
    expect(
      tool.validateToolParams({ request_id: 'req-1', action: 'approve' }),
    ).toBeNull();
  });
});
