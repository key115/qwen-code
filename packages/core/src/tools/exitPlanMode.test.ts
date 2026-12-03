/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode, type Config } from '../config/config.js';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import { runWithTeammateIdentity } from '../agents/team/identity.js';
import { ExitPlanModeTool, type ExitPlanModeParams } from './exitPlanMode.js';
import { ToolConfirmationOutcome } from './tools.js';
import { StructuredToolError } from './priorReadEnforcement.js';
import { ToolErrorType } from './tool-error.js';

// 【補足】このファイルの役割: exit_plan_mode ツール（exitPlanMode.ts）の単体テスト。
// プランモード（読み取り専用で計画だけを立てるモード）中にモデルが計画を提出し、ユーザーが承認したら
// 実行用の承認モード（DEFAULT / AUTO_EDIT / YOLO など）に切り替えるツール。検証する観点:
//  - 確認ダイアログ（type: 'plan'）の内容と、承認結果（outcome）ごとの切り替え先モード
//  - モード切替は onConfirm ではなく execute のタイミングでのみ行う
//  - 確認作成時点の計画・元モードを凍結（snapshot）し、後からの変更や古い承認（stale）を無視する
//  - 承認モードのリビジョン番号で「承認後にモードが変わった」ことを検出する
//  - キャンセル・中断・不正な outcome では安全側（プランモードのまま）に倒す
//  - サブエージェントやチームメイト（リーダーが承認）での挙動
// Config はモック。setApprovalMode でモードが実際に変わったときだけリビジョンを 1 増やす。

// 【補足】チームメイトとして実行するときの身元情報。planModeRequired: true は、
// このメンバーがプランモード必須（計画をリーダーに承認してもらう必要がある）であることを示す。
const PLANNER = {
  agentId: 'planner@test',
  agentName: 'planner',
  teamName: 'test',
  isTeamLead: false,
  planModeRequired: true,
};

describe('ExitPlanModeTool', () => {
  let tool: ExitPlanModeTool;
  let config: Config;
  let approvalMode: ApprovalMode;
  let approvalModeRevision: number;
  let prePlanMode: ApprovalMode;
  let transitionError: Error | undefined;

  beforeEach(() => {
    approvalMode = ApprovalMode.PLAN;
    approvalModeRevision = 7;
    prePlanMode = ApprovalMode.DEFAULT;
    transitionError = undefined;
    config = {
      getApprovalMode: vi.fn(() => approvalMode),
      getApprovalModeRevision: vi.fn(() => approvalModeRevision),
      getPrePlanMode: vi.fn(() => prePlanMode),
      setApprovalMode: vi.fn((mode: ApprovalMode) => {
        if (transitionError) throw transitionError;
        if (approvalMode !== mode) approvalModeRevision++;
        approvalMode = mode;
      }),
      savePlan: vi.fn(),
      getTeamManager: vi.fn(() => undefined),
    } as unknown as Config;
    tool = new ExitPlanModeTool(config);
  });

  const newSignal = () => new AbortController().signal;

  /** Confirms `plan` with `outcome`, then executes it. （`plan` を `outcome` で確認してから実行する） */
  async function approveAndRun(
    plan: string,
    outcome = ToolConfirmationOutcome.ProceedOnce,
  ) {
    const invocation = tool.build({ plan });
    const confirmation = await invocation.getConfirmationDetails(newSignal());
    await confirmation.onConfirm(outcome);
    return invocation.execute(newSignal());
  }

  // Executes 'Teammate plan' as the PLANNER teammate; its leader answers via
  // `requestPlanApproval`.
  // PLANNER チームメイトとして 'Teammate plan' を実行する。チームリーダーは requestPlanApproval で回答する
  // （チームマネージャーをモックし、その戻り値でリーダーの判断を差し込む）。
  const runAsTeammate = (
    requestPlanApproval: () => Promise<unknown>,
    signal = newSignal(),
  ) => {
    vi.mocked(config.getTeamManager).mockReturnValue({
      requestPlanApproval,
    } as never);
    const invocation = tool.build({ plan: 'Teammate plan' });
    return runWithTeammateIdentity(PLANNER, () => invocation.execute(signal));
  };

  // 【補足】リーダーが即座に decision を返すモックを作るヘルパー。
  const leaderDecides = (decision: object) => vi.fn(async () => decision);

  // 【補足】メタデータとスキーマの確認。plan（必須）・originalRequest・researchSummary を持ち、
  // 以前あった resolutionSummary 等のゲート用フィールドは削除済みであること。
  // shouldDefer=true かつ alwaysLoad=true は、遅延読み込み対象だが常に読み込まれる設定。
  it('exposes the plan schema without the removed gate fields', () => {
    expect(tool.name).toBe('exit_plan_mode');
    expect(tool.kind).toBe('think');
    expect(tool.shouldDefer).toBe(true);
    expect(tool.alwaysLoad).toBe(true);
    expect(tool.displayName).toBe('ExitPlanMode');
    const invocation = tool.build({ plan: 'x' });
    expect(invocation.getDescription()).toBe('Plan:');
    expect(invocation.toolLocations()).toEqual([]);
    expect(tool.schema.parametersJsonSchema).toMatchObject({
      properties: {
        plan: { type: 'string' },
        originalRequest: { type: 'string' },
        researchSummary: { type: 'string' },
      },
      required: ['plan'],
      additionalProperties: false,
    });
    expect(
      (tool.schema.parametersJsonSchema as { properties: object }).properties,
    ).not.toHaveProperty('resolutionSummary');
  });

  // 【補足】plan が未指定・空文字・空白のみ・数値なら検証エラー。%j は値を JSON で表示するフォーマット指定。
  it.each([undefined, '', '  \n', 123])(
    'rejects an invalid plan (%j)',
    (plan) => {
      expect(
        tool.validateToolParams({ plan } as unknown as ExitPlanModeParams),
      ).toBe('Parameter "plan" must be a non-empty string.');
    },
  );

  it('always requires explicit interaction in the main session', async () => {
    const invocation = tool.build({ plan: 'Plan' });

    expect(invocation.requiresUserInteraction?.()).toBe(true);
    // getDefaultPermission always returns 'allow'; requiresUserInteraction
    // forces 'ask' via permissionFlow when in plan mode (#7671).
    // getDefaultPermission は常に 'allow' を返す。プランモード中は requiresUserInteraction が true なので、
    // permissionFlow によって強制的に 'ask'（ユーザー確認）になる（#7671）。YOLO 等でも計画承認は省略されない。
    await expect(invocation.getDefaultPermission()).resolves.toBe('allow');
  });

  it('allows outside plan mode but execute returns guidance error (#7671)', async () => {
    approvalMode = ApprovalMode.DEFAULT;
    const invocation = tool.build({ plan: 'Plan' });

    // Permission layer allows — not a security concern, just wrong state
    // 権限層では許可する。セキュリティ上の問題ではなく、単に状態が誤っているだけなので。
    await expect(invocation.getDefaultPermission()).resolves.toBe('allow');

    // No user interaction required outside plan mode — execute() handles it
    // プランモード外ではユーザー操作は不要。execute() 側で処理する。
    expect(invocation.requiresUserInteraction?.()).toBe(false);

    // Execute layer returns a helpful error with EXECUTION_DENIED type
    // 実行層は EXECUTION_DENIED 種別で、モデル向けの分かりやすいエラー（もう一度呼ぶな、等）を返す。
    const result = await invocation.execute(newSignal());
    expect(result.error).toBeDefined();
    expect(result.error?.type).toBe(ToolErrorType.EXECUTION_DENIED);
    expect(result.llmContent).toContain('not in plan mode');
    expect(result.llmContent).toContain('Do not call exit_plan_mode again');
  });

  // 【補足】プランモード外で確認ダイアログを作ろうとすると、StructuredToolError（エラー種別付きの例外）を投げる。
  // expect.unreachable は「ここに到達したら失敗」を表す。
  it('getConfirmationDetails throws structured guidance outside plan mode (#7671)', async () => {
    approvalMode = ApprovalMode.DEFAULT;
    const invocation = tool.build({ plan: 'Plan' });

    try {
      await invocation.getConfirmationDetails(newSignal());
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(StructuredToolError);
      expect((error as StructuredToolError).errorType).toBe(
        ToolErrorType.EXECUTION_DENIED,
      );
      expect((error as Error).message).toContain('not in plan mode');
      expect((error as Error).message).toContain(
        'Do not call exit_plan_mode again',
      );
    }
  });

  // 【補足】承認結果ごとの切り替え先:
  //  - ProceedOnce（今回だけ承認）→ DEFAULT
  //  - ProceedAlways（以降は編集も自動承認）→ AUTO_EDIT
  //  - RestorePrevious（プランモード前のモードに戻す）→ prePlanMode（ここでは YOLO）
  // onConfirm の時点ではモードを変えず、execute で初めて切り替え、計画を保存することを確認する。
  // fromApprovedPlanExit: true は「承認済みの計画終了による切替」であることを Config に伝えるオプション。
  it.each([
    [ToolConfirmationOutcome.ProceedOnce, ApprovalMode.DEFAULT],
    [ToolConfirmationOutcome.ProceedAlways, ApprovalMode.AUTO_EDIT],
    [ToolConfirmationOutcome.RestorePrevious, ApprovalMode.YOLO],
  ])(
    'records %s and changes mode only during execute',
    async (outcome, targetMode) => {
      prePlanMode = ApprovalMode.YOLO;
      const invocation = tool.build({ plan: 'Approved plan' });
      const confirmation = await invocation.getConfirmationDetails(newSignal());

      expect(confirmation).toMatchObject({
        type: 'plan',
        plan: 'Approved plan',
        prePlanMode: ApprovalMode.YOLO,
        hideAlwaysAllow: true,
      });
      await confirmation.onConfirm(outcome);
      expect(approvalMode).toBe(ApprovalMode.PLAN);
      expect(config.setApprovalMode).not.toHaveBeenCalled();

      const result = await invocation.execute(newSignal());

      expect(result.error).toBeUndefined();
      expect(approvalMode).toBe(targetMode);
      expect(config.setApprovalMode).toHaveBeenCalledWith(targetMode, {
        fromApprovedPlanExit: true,
      });
      expect(config.savePlan).toHaveBeenCalledWith('Approved plan');
    },
  );

  // 【補足】確認ダイアログ作成後に params.plan や prePlanMode が変わっても、ユーザーが見て承認した
  // 時点の内容（Original plan / YOLO）で実行される。見たものと違う計画が実行されるのを防ぐため。
  it('freezes the plan and pre-plan mode when confirmation is created', async () => {
    const params = { plan: 'Original plan' };
    prePlanMode = ApprovalMode.YOLO;
    const invocation = tool.build(params);
    const confirmation = await invocation.getConfirmationDetails(newSignal());
    params.plan = 'Mutated plan';
    prePlanMode = ApprovalMode.AUTO;

    await confirmation.onConfirm(ToolConfirmationOutcome.RestorePrevious);
    const result = await invocation.execute(newSignal());

    expect(result.returnDisplay).toMatchObject({ plan: 'Original plan' });
    expect(config.savePlan).toHaveBeenCalledWith('Original plan');
    expect(approvalMode).toBe(ApprovalMode.YOLO);
  });

  // 【補足】「計画実行モード」（getPlanExecutionMode。計画承認後に使う承認モードを別途設定する仕組み。
  // DAC の正式名称は未確認【推測】）が設定されている場合、RestorePrevious の承認時点の値
  // （expectedPlanExecutionMode として UI から渡される DEFAULT）を記録し、その後設定が YOLO に変わっても
  // execute では承認時の DEFAULT を使うことを確認する。
  it('captures the DAC execution policy at approval and freezes it through execute', async () => {
    prePlanMode = ApprovalMode.YOLO;
    let selectedMode = ApprovalMode.AUTO_EDIT;
    config.getPlanExecutionMode = vi.fn(() => selectedMode);
    const invocation = tool.build({ plan: 'DAC plan' });
    const confirmation = await invocation.getConfirmationDetails(newSignal());
    selectedMode = ApprovalMode.DEFAULT;
    await confirmation.onConfirm(ToolConfirmationOutcome.RestorePrevious, {
      expectedPlanExecutionMode: ApprovalMode.DEFAULT,
    });
    selectedMode = ApprovalMode.YOLO;

    const result = await invocation.execute(newSignal());

    expect(result.error).toBeUndefined();
    expect(approvalMode).toBe(ApprovalMode.DEFAULT);
    expect(config.setApprovalMode).toHaveBeenCalledWith(ApprovalMode.DEFAULT, {
      fromApprovedPlanExit: true,
    });
  });

  // 【補足】UI が期待値を送らない（undefined）か、古い値（AUTO_EDIT、実際は YOLO に変わった）を送った場合、
  // 承認は「Execution permission changed」で拒否され、execute しても実行されない。
  // その後、正しい現在値で確認し直せば承認・実行できる（再試行可能であること）。
  it.each([undefined, ApprovalMode.AUTO_EDIT])(
    'rejects a DAC approval with a missing or stale policy (%s)',
    async (expectedPlanExecutionMode) => {
      let selectedMode = ApprovalMode.AUTO_EDIT;
      config.getPlanExecutionMode = vi.fn(() => selectedMode);
      const invocation = tool.build({ plan: 'DAC plan' });
      const confirmation = await invocation.getConfirmationDetails(newSignal());
      selectedMode = ApprovalMode.YOLO;

      await expect(
        confirmation.onConfirm(ToolConfirmationOutcome.RestorePrevious, {
          expectedPlanExecutionMode,
        }),
      ).rejects.toThrow('Execution permission changed');
      const rejected = await invocation.execute(newSignal());
      expect(rejected.llmContent).toContain('Plan execution was not approved');
      expect(approvalMode).toBe(ApprovalMode.PLAN);
      expect(config.setApprovalMode).not.toHaveBeenCalled();
      expect(config.savePlan).not.toHaveBeenCalled();

      const retry = await invocation.getConfirmationDetails(newSignal());
      await retry.onConfirm(ToolConfirmationOutcome.RestorePrevious, {
        expectedPlanExecutionMode: ApprovalMode.YOLO,
      });
      const approved = await invocation.execute(newSignal());
      expect(approved.error).toBeUndefined();
      expect(approvalMode).toBe(ApprovalMode.YOLO);
    },
  );

  // 【補足】確認ダイアログを 2 回作った場合、実際に承認された方（1 回目）のスナップショットで実行する。
  it('executes the snapshot belonging to the confirmation that was approved', async () => {
    const params = { plan: 'First plan' };
    const invocation = tool.build(params);
    const firstConfirmation =
      await invocation.getConfirmationDetails(newSignal());
    params.plan = 'Second plan';
    await invocation.getConfirmationDetails(newSignal());

    await firstConfirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    const result = await invocation.execute(newSignal());

    expect(result.returnDisplay).toMatchObject({ plan: 'First plan' });
    expect(config.savePlan).toHaveBeenCalledWith('First plan');
  });

  it('keeps plan mode on cancellation', async () => {
    const result = await approveAndRun('Plan', ToolConfirmationOutcome.Cancel);

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('not approved');
    expect(approvalMode).toBe(ApprovalMode.PLAN);
    expect(config.setApprovalMode).not.toHaveBeenCalled();
    expect(config.savePlan).not.toHaveBeenCalled();
  });

  // 【補足】計画承認では意味を持たない outcome（プロジェクト/ユーザー単位で常に許可、エディタで修正）は
  // 例外で拒否し、モードを変えない（不明な入力は安全側に倒す fail closed）。
  it.each([
    ToolConfirmationOutcome.ProceedAlwaysProject,
    ToolConfirmationOutcome.ProceedAlwaysUser,
    ToolConfirmationOutcome.ModifyWithEditor,
  ])('fails closed for invalid plan outcome %s', async (outcome) => {
    const invocation = tool.build({ plan: 'Plan' });
    const confirmation = await invocation.getConfirmationDetails(newSignal());

    await expect(confirmation.onConfirm(outcome)).rejects.toThrow(
      'Invalid plan approval outcome',
    );
    expect(approvalMode).toBe(ApprovalMode.PLAN);
    expect(config.setApprovalMode).not.toHaveBeenCalled();
  });

  // 【補足】承認後、execute 前に中断（abort）されたら、モードは変えずに「キャンセルされた」と返す。
  it('keeps plan mode when aborted after approval', async () => {
    const controller = new AbortController();
    const invocation = tool.build({ plan: 'Plan' });
    const confirmation = await invocation.getConfirmationDetails(
      controller.signal,
    );
    await confirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    controller.abort();

    const result = await invocation.execute(controller.signal);

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('cancelled');
    expect(approvalMode).toBe(ApprovalMode.PLAN);
    expect(config.setApprovalMode).not.toHaveBeenCalled();
  });

  // 【補足】承認後に一度プランモードを抜けて再び入った場合、見た目のモードは PLAN のままでもリビジョン番号が
  // 進んでいるので、その承認は古い（stale）として無視する。別のプランモード期間の承認を流用させないため。
  it('rejects approval after leaving and re-entering plan mode', async () => {
    const invocation = tool.build({ plan: 'Plan' });
    const confirmation = await invocation.getConfirmationDetails(newSignal());
    await confirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    approvalMode = ApprovalMode.DEFAULT;
    approvalModeRevision++;
    approvalMode = ApprovalMode.PLAN;
    approvalModeRevision++;

    const result = await invocation.execute(newSignal());

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('stale');
    expect(approvalMode).toBe(ApprovalMode.PLAN);
    expect(config.setApprovalMode).not.toHaveBeenCalled();
  });

  // 【補足】2 つの exit_plan_mode が同時に承認された場合、最初の実行でモードが変わりリビジョンが進むため、
  // 2 つ目は stale 扱いになり、計画の保存も 1 回だけになる。
  it('allows only the first of two concurrent approved exits', async () => {
    const first = tool.build({ plan: 'First' });
    const second = tool.build({ plan: 'Second' });
    const signal = newSignal();
    const [firstConfirmation, secondConfirmation] = await Promise.all([
      first.getConfirmationDetails(signal),
      second.getConfirmationDetails(signal),
    ]);
    await firstConfirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    await secondConfirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);

    const firstResult = await first.execute(signal);
    const secondResult = await second.execute(signal);

    expect(firstResult.error).toBeUndefined();
    expect(secondResult.error).toBeUndefined();
    expect(secondResult.llmContent).toContain('stale');
    expect(config.savePlan).toHaveBeenCalledTimes(1);
  });

  // 【補足】起動時から PLAN（リビジョン 0）の場合も、0 を「未設定」と誤認せず正常に承認できる。
  it('supports a config initialized directly in plan mode at revision zero', async () => {
    approvalModeRevision = 0;
    const result = await approveAndRun('Initial plan');
    expect(result.error).toBeUndefined();
    expect(approvalMode).toBe(ApprovalMode.DEFAULT);
  });

  // 【補足】モード切替が失敗したらエラーを返してプランモードに留まる。ただし計画は先に保存しておく
  // （承認された計画を失わないため）。
  it('returns an error and stays in plan mode when transition fails', async () => {
    transitionError = new Error('mode locked');
    const result = await approveAndRun('Plan');

    expect(result.error?.message).toContain('mode locked');
    expect(approvalMode).toBe(ApprovalMode.PLAN);
    expect(config.savePlan).toHaveBeenCalledWith('Plan');
  });

  // 【補足】計画の保存（savePlan）が失敗しても、モード切替は成功扱いにする（保存は補助的な機能のため）。
  it('treats plan persistence failure as advisory after a successful exit', async () => {
    vi.mocked(config.savePlan).mockImplementation(() => {
      throw new Error('disk full');
    });
    const result = await approveAndRun('Plan');

    expect(result.error).toBeUndefined();
    expect(approvalMode).toBe(ApprovalMode.DEFAULT);
  });

  // 【補足】サブエージェント内では、ユーザー操作不要・権限 allow だが、execute は
  // 「サブエージェント内では使えない」エラーを返し、モードを変えない（承認モードはセッション全体の状態のため）。
  it('retains the subagent lifecycle policy', async () => {
    const invocation = tool.build({ plan: 'Subagent plan' });

    await expect(
      runWithAgentContext('agent-1', async () =>
        invocation.requiresUserInteraction?.(),
      ),
    ).resolves.toBe(false);
    await expect(
      runWithAgentContext('agent-1', () => invocation.getDefaultPermission()),
    ).resolves.toBe('allow');

    const result = await runWithAgentContext('agent-1', () =>
      invocation.execute(newSignal()),
    );

    expect(result.error?.message).toContain('not available inside subagents');
    expect(config.setApprovalMode).not.toHaveBeenCalled();
  });

  // 【補足】チームメイトの計画をリーダーが非同期に承認する間に、承認モードのリビジョンが進んだ場合、
  // 承認が返ってきてもリビジョンを再確認して stale 扱いにする。
  // resolveDecision を外に取り出し、テスト側から好きなタイミングでリーダーの回答を返している。
  it('rechecks the revision after asynchronous teammate leader approval', async () => {
    let resolveDecision: ((value: object) => void) | undefined;
    const requestPlanApproval = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveDecision = resolve;
        }),
    );
    const execution = runAsTeammate(requestPlanApproval);
    approvalModeRevision++;
    resolveDecision?.({
      action: 'approve',
      targetMode: ApprovalMode.DEFAULT,
    });

    const result = await execution;

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('stale');
    expect(config.setApprovalMode).not.toHaveBeenCalled();
  });

  // 【補足】リーダーの承認待ち中に中断された場合は、エラーではなく通常の「キャンセルされた」結果として扱う。
  it('treats cancelled teammate approval as control flow', async () => {
    const controller = new AbortController();
    const result = await runAsTeammate(
      vi.fn(async () => {
        controller.abort();
        return {
          action: 'approve',
          targetMode: ApprovalMode.DEFAULT,
        };
      }),
      controller.signal,
    );

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('cancelled');
    expect(config.setApprovalMode).not.toHaveBeenCalled();
  });

  it('marks a successful leader-approved exit as an approved plan exit', async () => {
    const result = await runAsTeammate(
      leaderDecides({ action: 'approve', targetMode: ApprovalMode.DEFAULT }),
    );

    expect(result.error).toBeUndefined();
    expect(approvalMode).toBe(ApprovalMode.DEFAULT);
    // Must mirror the regular approval call site: without the option, a
    // leader-approved exit would queue the manual plan-exit reminder.
    // 通常の承認経路と同じ呼び方をする必要がある。このオプションが無いと、リーダー承認による終了なのに
    // 「手動でプランモードを抜けた」ときのリマインダーがモデルに送られてしまう。
    expect(config.setApprovalMode).toHaveBeenCalledWith(ApprovalMode.DEFAULT, {
      fromApprovedPlanExit: true,
    });
  });

  // 【補足】リーダー承認後のモード切替が失敗しても、承認された計画は保存する。
  it('saves a leader-approved plan when the teammate transition fails', async () => {
    transitionError = new Error('mode locked');
    const result = await runAsTeammate(
      leaderDecides({ action: 'approve', targetMode: ApprovalMode.DEFAULT }),
    );

    expect(result.error?.message).toContain('mode locked');
    expect(approvalMode).toBe(ApprovalMode.PLAN);
    expect(config.savePlan).toHaveBeenCalledWith('Teammate plan');
  });

  // 【補足】リーダーが却下した場合はプランモードに留まり、リーダーのフィードバックをモデルと UI に返す。
  it('keeps plan mode and returns leader feedback after rejection', async () => {
    const result = await runAsTeammate(
      leaderDecides({
        action: 'reject',
        message: 'Clarify the rollout steps.',
      }),
    );

    expect(result.llmContent).toContain('Leader rejected the plan');
    expect(result.llmContent).toContain('Clarify the rollout steps.');
    expect(result.returnDisplay).toMatchObject({
      type: 'plan_summary',
      message: 'Leader rejected the plan.',
      plan: expect.stringContaining('Clarify the rollout steps.'),
      rejected: true,
    });
    expect(approvalMode).toBe(ApprovalMode.PLAN);
    expect(config.setApprovalMode).not.toHaveBeenCalled();
    expect(config.savePlan).not.toHaveBeenCalled();
  });

  // 【補足】リーダーが承認しても切替先が PLAN（＝実行モードが選ばれていない）なら、エラーにしてプランモードに留まる。
  it('keeps plan mode when teammate approval has no execution mode', async () => {
    const result = await runAsTeammate(
      leaderDecides({ action: 'approve', targetMode: ApprovalMode.PLAN }),
    );

    expect(result.error?.message).toContain('did not select an execution mode');
    expect(approvalMode).toBe(ApprovalMode.PLAN);
    expect(config.setApprovalMode).not.toHaveBeenCalled();
    expect(config.savePlan).not.toHaveBeenCalled();
  });
});
