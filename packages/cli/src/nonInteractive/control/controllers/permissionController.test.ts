/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./permissionController.ts（ツール実行の承認を SDK＝ホストアプリと橋渡しする
// コントローラー）のユニットテスト。2 方向の処理を検証する:
//   1. 受信（SDK → CLI）: can_use_tool / set_permission_mode リクエストへの応答（handleRequest）
//   2. 送信（CLI → SDK）: ツール呼び出しが承認待ち（awaiting_approval）になったとき、getToolCallUpdateCallback() が
//      SDK に can_use_tool を問い合わせ、結果に応じて confirmationDetails.onConfirm を呼ぶ流れ。
//      ワークフロー（handleWorkflowApproval）やチームメイト（別プロセスのサブエージェント）の承認も同じ経路を使う。
// 安全上の重要点は「SDK と対話できない／応答が無い／中断された場合は必ず拒否（fail closed）する」こと。
// sendControlRequest（実際に stdout へ問い合わせを書き、応答を待つメソッド）は vi.spyOn で差し替え、
// SDK の応答（allow / deny / タイムアウト / 中断）を擬似的に作っている。
import { describe, expect, it, vi } from 'vitest';
import {
  ApprovalMode,
  InputFormat,
  ToolConfirmationOutcome,
} from '@qwen-code/qwen-code-core';
import type { WorkflowApproval } from '@qwen-code/qwen-code-core';
import { createMinimalSettings } from '../../../config/settings.js';
import type { StreamJsonOutputAdapter } from '../../io/StreamJsonOutputAdapter.js';
import type { IControlContext } from '../ControlContext.js';
import type { IPendingRequestRegistry } from './baseController.js';
import { PermissionController } from './permissionController.js';

// 【補足】テスト用の制御コンテキストを作る。canUseToolTimeoutMs は SDK が initialize で指定する
// can_use_tool 問い合わせのタイムアウト（未指定なら既定値）。入力形式は STREAM_JSON（SDK と対話可能な状態）。
function createContext(canUseToolTimeoutMs?: number): IControlContext {
  const abortController = new AbortController();

  return {
    config: {
      getDebugMode: vi.fn().mockReturnValue(false),
      getInputFormat: vi.fn().mockReturnValue(InputFormat.STREAM_JSON),
      getWorkflowRunRegistry: vi.fn(),
      setApprovalMode: vi.fn(),
    } as unknown as IControlContext['config'],
    streamJson: {
      send: vi.fn(),
    } as unknown as StreamJsonOutputAdapter,
    sessionId: 'test-session-id',
    abortSignal: abortController.signal,
    debugMode: false,
    settings: createMinimalSettings(),
    permissionMode: 'default',
    sdkCanUseToolTimeoutMs: canUseToolTimeoutMs,
    sdkMcpServers: new Set<string>(),
    mcpClients: new Map(),
    inputClosed: false,
  };
}

// 【補足】保留中リクエスト登録簿のダミー（このテストでは登録内容は検証しない）。
function createRegistry(): IPendingRequestRegistry {
  return {
    registerIncomingRequest: vi.fn(),
    deregisterIncomingRequest: vi.fn(),
    registerOutgoingRequest: vi.fn(),
    deregisterOutgoingRequest: vi.fn(),
  };
}

describe('PermissionController', () => {
  // 【補足】SDK から can_use_tool を受け取ったとき、現在の権限モードに応じた判定を返すことを確認する。
  // DEFAULT（毎回確認するモード）だけは CLI 側で自動許可できないので 'deny'（ホストで承認してもらう必要がある）、
  // それ以外の有効なモード（PLAN / AUTO_EDIT / AUTO / YOLO）は 'allow'。
  // PLAN が allow なのは、プランモードの制限は別の層で行われるため【推測】。
  it.each([
    [ApprovalMode.PLAN, 'allow'],
    [ApprovalMode.DEFAULT, 'deny'],
    [ApprovalMode.AUTO_EDIT, 'allow'],
    [ApprovalMode.AUTO, 'allow'],
    [ApprovalMode.YOLO, 'allow'],
  ] as const)(
    'checks %s permission mode for can_use_tool',
    async (mode, behavior) => {
      const context = createContext();
      context.permissionMode = mode;
      const controller = new PermissionController(
        context,
        createRegistry(),
        'PermissionController',
      );

      await expect(
        controller.handleRequest(
          {
            subtype: 'can_use_tool',
            tool_name: 'read_file',
            tool_use_id: `tool-${mode}`,
            input: {},
            permission_suggestions: null,
            blocked_path: null,
          },
          `request-${mode}`,
        ),
      ).resolves.toMatchObject({
        subtype: 'can_use_tool',
        behavior,
      });
    },
  );

  // 【補足】信頼されていないフォルダーで yolo などの特権モードへの変更が拒否された（TrustGateError）場合、
  // コンテキストの permissionMode を書き換えずに 'default' のまま保ち、その後の can_use_tool も 'deny' になることを確認する。
  // 拒否されたのにコンテキストだけ昇格して自動許可してしまう、という権限昇格バグを防ぐためのセキュリティテスト。
  it('keeps the control context unescalated when the trust gate refuses a mode change', async () => {
    const context = createContext();
    const trustGateError = new Error(
      'Cannot enable privileged approval modes in an untrusted folder.',
    );
    trustGateError.name = 'TrustGateError';
    vi.mocked(context.config.setApprovalMode).mockImplementation(() => {
      throw trustGateError;
    });
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );

    await expect(
      controller.handleRequest(
        { subtype: 'set_permission_mode', mode: 'yolo' },
        'request-trust-gate',
      ),
    ).rejects.toThrow('Cannot enable privileged approval modes');

    // The refused escalation must not leave the context certifying `allow`:
    // core Config is still in DEFAULT and the host was told it failed.
    //
    // 日本語
    // 拒否された昇格のあとに、コンテキストが `allow` を保証する状態で残ってはならない。
    // core の Config はまだ DEFAULT のままで、ホストには失敗が伝えられている。
    expect(context.permissionMode).toBe('default');

    await expect(
      controller.handleRequest(
        {
          subtype: 'can_use_tool',
          tool_name: 'read_file',
          tool_use_id: 'tool-after-refused-escalation',
          input: {},
          permission_suggestions: null,
          blocked_path: null,
        },
        'request-after-refused-escalation',
      ),
    ).resolves.toMatchObject({
      subtype: 'can_use_tool',
      behavior: 'deny',
    });
  });

  // 【補足】ワークフロー実行中のツール承認を SDK に can_use_tool として問い合わせ、往復する流れの確認:
  //   1. tool_use_id には承認 ID（wfap_1）、input には元の引数、permission_suggestions に allow/deny の候補を付けて送る
  //   2. タイムアウトは SDK 指定値（120,000ms）を使う
  //   3. SDK が allow + updatedInput（ホスト側で書き換えた安全な引数）を返したら、
  //      WorkflowRunRegistry.resolvePendingApproval に ProceedOnce と updatedInput を渡して承認を確定させる
  it('round-trips workflow approval through can_use_tool with updated input', async () => {
    const context = createContext(120_000);
    const resolvePendingApproval = vi.fn().mockResolvedValue(true);
    vi.mocked(context.config.getWorkflowRunRegistry).mockReturnValue({
      resolvePendingApproval,
    } as unknown as ReturnType<
      IControlContext['config']['getWorkflowRunRegistry']
    >);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    const updatedInput = { command: 'echo safe' };
    const sendControlRequest = vi
      .spyOn(controller, 'sendControlRequest')
      .mockResolvedValue({
        subtype: 'success',
        request_id: 'request-workflow',
        response: { behavior: 'allow', updatedInput },
      });
    const approval = {
      approvalId: 'wfap_1',
      name: 'run_shell_command',
      confirmationDetails: {
        type: 'exec',
        title: 'Run command',
        command: 'echo unsafe',
        rootCommand: 'echo',
      },
    } as WorkflowApproval;
    const approvalSignal = new AbortController().signal;

    await controller.handleWorkflowApproval(
      'wf_1',
      approval,
      { command: 'echo unsafe' },
      approvalSignal,
    );

    expect(sendControlRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        subtype: 'can_use_tool',
        tool_name: 'run_shell_command',
        tool_use_id: 'wfap_1',
        input: { command: 'echo unsafe' },
        permission_suggestions: [
          expect.objectContaining({ type: 'allow' }),
          expect.objectContaining({ type: 'deny' }),
        ],
      }),
      120_000,
      expect.any(AbortSignal),
    );
    expect(resolvePendingApproval).toHaveBeenCalledWith(
      'wf_1',
      'wfap_1',
      ToolConfirmationOutcome.ProceedOnce,
      { updatedInput },
    );
  });

  // 【補足】SDK への問い合わせがタイムアウトした場合、承認ではなく Cancel で確定させる（fail closed）。
  it('cancels a workflow approval when the host channel times out', async () => {
    const context = createContext();
    const resolvePendingApproval = vi.fn().mockResolvedValue(true);
    vi.mocked(context.config.getWorkflowRunRegistry).mockReturnValue({
      resolvePendingApproval,
    } as unknown as ReturnType<
      IControlContext['config']['getWorkflowRunRegistry']
    >);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockRejectedValue(
      new Error('Control request timeout'),
    );

    await controller.handleWorkflowApproval(
      'wf_2',
      {
        approvalId: 'wfap_2',
        name: 'write_file',
        confirmationDetails: {
          type: 'info',
          title: 'Write file',
          prompt: 'Allow?',
        },
      } as WorkflowApproval,
      { path: '/tmp/test' },
      new AbortController().signal,
    );

    expect(resolvePendingApproval).toHaveBeenCalledWith(
      'wf_2',
      'wfap_2',
      ToolConfirmationOutcome.Cancel,
    );
  });

  // 【補足】SDK が deny を返した場合は Cancel。deny 応答に updatedInput が付いていても無視される（第 4 引数は undefined）。
  it('cancels a workflow approval when the host denies it', async () => {
    const context = createContext();
    const resolvePendingApproval = vi.fn().mockResolvedValue(true);
    vi.mocked(context.config.getWorkflowRunRegistry).mockReturnValue({
      resolvePendingApproval,
    } as unknown as ReturnType<
      IControlContext['config']['getWorkflowRunRegistry']
    >);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'request-denied',
      response: { behavior: 'deny', updatedInput: { ignored: true } },
    });

    await controller.handleWorkflowApproval(
      'wf_3',
      {
        approvalId: 'wfap_3',
        name: 'read_file',
        confirmationDetails: {
          type: 'info',
          title: 'Read file',
          prompt: 'Allow?',
        },
      } as WorkflowApproval,
      { path: '/tmp/test' },
      new AbortController().signal,
    );

    expect(resolvePendingApproval).toHaveBeenCalledWith(
      'wf_3',
      'wfap_3',
      ToolConfirmationOutcome.Cancel,
      undefined,
    );
  });

  // 【補足】deny 応答に message（拒否理由）があれば cancelMessage として渡し、ワークフローのサブエージェント
  // （モデル）に「なぜ拒否されたか」が伝わるようにする。
  it('forwards the host deny message to the workflow subagent', async () => {
    const context = createContext();
    const resolvePendingApproval = vi.fn().mockResolvedValue(true);
    vi.mocked(context.config.getWorkflowRunRegistry).mockReturnValue({
      resolvePendingApproval,
    } as unknown as ReturnType<
      IControlContext['config']['getWorkflowRunRegistry']
    >);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'request-denied-message',
      response: { behavior: 'deny', message: 'Not allowed by policy' },
    });

    await controller.handleWorkflowApproval(
      'wf_deny_msg',
      {
        approvalId: 'wfap_deny_msg',
        name: 'read_file',
        confirmationDetails: {
          type: 'info',
          title: 'Read file',
          prompt: 'Allow?',
        },
      } as WorkflowApproval,
      { path: '/tmp/test' },
      new AbortController().signal,
    );

    expect(resolvePendingApproval).toHaveBeenCalledWith(
      'wf_deny_msg',
      'wfap_deny_msg',
      ToolConfirmationOutcome.Cancel,
      { cancelMessage: 'Not allowed by policy' },
    );
  });

  // 【補足】ワークフロー側で承認待ちが取り消された（approvalAbort.abort()）場合、SDK への問い合わせも中断され、
  // 承認は Cancel として処理されることを確認する。sendControlRequest のモックは signal の abort で reject する。
  it('cancels a pending host request when the workflow approval is cleared', async () => {
    const context = createContext();
    const resolvePendingApproval = vi.fn().mockResolvedValue(false);
    vi.mocked(context.config.getWorkflowRunRegistry).mockReturnValue({
      resolvePendingApproval,
    } as unknown as ReturnType<
      IControlContext['config']['getWorkflowRunRegistry']
    >);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockImplementation(
      (_payload, _timeout, signal) =>
        new Promise((_, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new Error('Request aborted')),
            { once: true },
          );
        }),
    );
    const approvalAbort = new AbortController();
    const request = controller.handleWorkflowApproval(
      'wf_cleared',
      {
        approvalId: 'wfap_cleared',
        name: 'read_file',
        confirmationDetails: {
          type: 'info',
          title: 'Read file',
          prompt: 'Allow?',
        },
      } as WorkflowApproval,
      { path: '/tmp/test' },
      approvalAbort.signal,
    );

    approvalAbort.abort();
    await request;

    expect(resolvePendingApproval).toHaveBeenCalledWith(
      'wf_cleared',
      'wfap_cleared',
      ToolConfirmationOutcome.Cancel,
    );
  });

  // 【補足】exit_plan_mode（プランの承認を求めるツール）を SDK が allow した場合、ユーザーの明示的な承認として
  // ProceedOnce で進めるが、SDK が updatedInput で別のプランを返してもツールの引数（承認されたプラン）は置き換えない。
  // 承認されたものと違うプランが実行されることを防ぐ。`as never` はテスト用の不完全なオブジェクトを型検査から外すキャスト。
  it('treats stream-json can_use_tool allow as explicit interaction without replacing the plan', async () => {
    const context = createContext();
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'request-plan',
      response: {
        behavior: 'allow',
        updatedInput: { plan: 'Host-replaced plan' },
      },
    });
    const onConfirm = vi.fn();
    const request = {
      callId: 'tool-call-plan',
      name: 'exit_plan_mode',
      args: { plan: 'Approved plan' },
    };

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request,
        invocation: {
          requiresUserInteraction: () => true,
        },
        confirmationDetails: {
          type: 'plan',
          title: 'Approve plan',
          plan: 'Approved plan',
          onConfirm,
        },
      } as never,
    ]);

    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
      );
    });
    expect(request.args).toEqual({ plan: 'Approved plan' });
  });

  // 【補足】入力形式が text（SDK と対話できない）なら、yolo モードであってもユーザー操作が必要なツール
  // （requiresUserInteraction が true の exit_plan_mode）は Cancel にし、理由に 'mode selector' を含めることを確認する。
  // 承認できない環境で勝手に承認扱いにしないための fail closed の検証。
  it('fails closed without an interactive SDK even in yolo mode', async () => {
    const context = createContext();
    vi.mocked(context.config.getInputFormat).mockReturnValue('text');
    context.permissionMode = 'yolo';
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    const onConfirm = vi.fn();

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-plan-no-sdk',
          name: 'exit_plan_mode',
          args: { plan: 'Plan' },
        },
        invocation: {
          requiresUserInteraction: () => true,
        },
        confirmationDetails: {
          type: 'plan',
          title: 'Approve plan',
          plan: 'Plan',
          onConfirm,
        },
      } as never,
    ]);

    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.Cancel,
        expect.objectContaining({
          cancelMessage: expect.stringContaining('mode selector'),
        }),
      );
    });
  });

  // 【補足】対話できない環境で ask_user_question（ユーザーへの質問ツール）が来た場合、
  // ホストが質問を提示できない旨の具体的なメッセージで Cancel することを確認する。
  it('explains when ask_user_question has no interactive SDK', async () => {
    const context = createContext();
    vi.mocked(context.config.getInputFormat).mockReturnValue('text');
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    const onConfirm = vi.fn();

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-question-no-sdk',
          name: 'ask_user_question',
          args: { questions: [] },
        },
        invocation: {
          requiresUserInteraction: () => true,
        },
        confirmationDetails: {
          type: 'ask_user_question',
          title: 'Please answer',
          onConfirm,
        },
      } as never,
    ]);

    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
        cancelMessage:
          'The host could not present the required approval for "ask_user_question".',
      });
    });
  });

  // 【補足】CLI → SDK の承認問い合わせで、SDK が initialize で指定したタイムアウト（120,000ms）と
  // セッションの abortSignal が sendControlRequest に渡され、allow なら ProceedOnce で onConfirm されることを確認する。
  it('uses SDK canUseTool timeout for outgoing permission requests', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    const sendControlRequest = vi
      .spyOn(controller, 'sendControlRequest')
      .mockResolvedValue({
        subtype: 'success',
        request_id: 'request-1',
        response: { behavior: 'allow' },
      });
    const onConfirm = vi.fn();

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-1',
          name: 'ask_user_question',
          args: { questions: [] },
        },
        confirmationDetails: {
          type: 'ask_user_question',
          title: 'Please answer',
          onConfirm,
        },
      },
    ]);

    await vi.waitFor(() => {
      expect(sendControlRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          subtype: 'can_use_tool',
          tool_name: 'ask_user_question',
        }),
        120_000,
        context.abortSignal,
      );
    });
    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
      );
    });
  });

  // 【補足】承認問い合わせは「コールバックを生成した時点のターン」の中断シグナルに結び付く。
  // getToolCallUpdateCallback() を firstTurn 中に生成し、その後アクティブなターンを secondTurn に切り替えてから
  // 承認待ちを通知しても、firstTurn を中断すれば問い合わせが中断され、'Error: Request aborted' で Cancel される。
  // secondTurn には影響しない。古いターンの承認が新しいターンに紛れ込まないための検証。
  // `satisfies IControlContext` はオブジェクトが型に適合するかだけを検査する構文。
  it('binds an outgoing permission request to the turn that created it', async () => {
    const firstTurn = new AbortController();
    const secondTurn = new AbortController();
    let activeTurnSignal = firstTurn.signal;
    const context = {
      ...createContext(120_000),
      getActiveTurnAbortSignal: () => activeTurnSignal,
    } satisfies IControlContext;
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    let requestSignal: AbortSignal | undefined;
    vi.spyOn(controller, 'sendControlRequest').mockImplementation(
      (_payload, _timeout, signal) => {
        requestSignal = signal;
        return new Promise((_, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new Error('Request aborted')),
            { once: true },
          );
        });
      },
    );
    const onConfirm = vi.fn();

    const updateToolCalls = controller.getToolCallUpdateCallback();
    activeTurnSignal = secondTurn.signal;
    updateToolCalls([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-turn-owned',
          name: 'run_shell_command',
          args: { command: 'sleep 10' },
        },
        confirmationDetails: {
          type: 'exec',
          title: 'Run command',
          onConfirm,
        },
      },
    ]);

    await vi.waitFor(() => {
      expect(requestSignal).toBeDefined();
    });
    firstTurn.abort();

    await vi.waitFor(() => {
      expect(requestSignal?.aborted).toBe(true);
      expect(onConfirm).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
        cancelMessage: 'Error: Request aborted',
      });
    });
    expect(secondTurn.signal.aborted).toBe(false);
  });

  // 【補足】ask_user_question（ユーザーへの質問ツール）では、ホストがユーザーの回答を updatedInput.answers に入れて返す。
  // その answers が onConfirm のペイロード（payload.answers）に昇格され、ツールに届くことを確認する。
  // ツールは回答を引数ではなくペイロードから読むため、これが無いと回答が失われる。
  it('routes ask_user_question answers from updatedInput into the confirmation payload', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    const answers = { '0': 'PostgreSQL', '1': 'REST' };
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'request-answers',
      response: {
        behavior: 'allow',
        updatedInput: { questions: [], answers },
      },
    });
    const onConfirm = vi.fn();
    const toolCall = {
      status: 'awaiting_approval',
      request: {
        callId: 'tool-call-answers',
        name: 'ask_user_question',
        args: { questions: [] } as Record<string, unknown>,
      },
      invocation: {
        requiresUserInteraction: () => true,
        canAutoApproveOnAllow: () => false,
      },
      confirmationDetails: {
        type: 'ask_user_question',
        title: 'Please answer',
        onConfirm,
      },
    };

    controller.getToolCallUpdateCallback()([toolCall]);

    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        expect.objectContaining({ answers }),
      );
    });

    // The leader path overrides the tool's in-process args with the
    // host's sanitized updatedInput before confirming.
    //
    // 日本語
    // リーダー（メインエージェント）側の経路では、確認の前に、プロセス内のツール引数を
    // ホストがサニタイズした updatedInput で上書きする。
    expect(toolCall.request.args).toEqual({ questions: [], answers });
  });

  // 【補足】canAutoApproveOnAllow が false（単純な自動承認を辞退する＝ユーザー入力が必要）な任意のツールでも、
  // ホストの updatedInput を onConfirm に渡し、ツールの引数自体も書き換えることを確認する（ask_user_question 専用ではない）。
  it('forwards host input for any interaction that opts out of bare auto-approval', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'request-interactive-form',
      response: {
        behavior: 'allow',
        updatedInput: { choice: 'safe' },
      },
    });
    const onConfirm = vi.fn();
    const toolCall = {
      status: 'awaiting_approval',
      request: {
        callId: 'tool-call-interactive-form',
        name: 'interactive_form',
        args: { choice: 'original' } as Record<string, unknown>,
      },
      invocation: {
        requiresUserInteraction: () => true,
        canAutoApproveOnAllow: () => false,
      },
      confirmationDetails: {
        type: 'info',
        title: 'Choose',
        prompt: 'Choose a value',
        onConfirm,
      },
    };

    controller.getToolCallUpdateCallback()([toolCall as never]);

    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { updatedInput: { choice: 'safe' } },
      );
    });
    expect(toolCall.request.args).toEqual({ choice: 'safe' });
  });

  // 【補足】updatedInput に answers が無ければ、ペイロードは { updatedInput } だけで answers キーを付けない。
  it('omits answers from the payload when updatedInput has none', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'request-no-answers',
      response: {
        behavior: 'allow',
        updatedInput: { command: 'ls -a' },
      },
    });
    const onConfirm = vi.fn();

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-no-answers',
          name: 'run_shell_command',
          args: { command: 'ls' },
        },
        confirmationDetails: {
          type: 'exec',
          title: 'Run command',
          onConfirm,
        },
      },
    ]);

    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { updatedInput: { command: 'ls -a' } },
      );
    });
  });

  // 【補足】ask_user_question 以外のツールの updatedInput にたまたま answers があっても、ペイロードの answers には昇格しない
  // （updatedInput の中にそのまま残るだけ）。無関係なデータが回答として漏れ込むのを防ぐ。
  it('does not promote a same-named answers field for non-ask_user_question tools', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'request-foreign-answers',
      response: {
        behavior: 'allow',
        // A non-ask_user_question tool happens to carry an `answers` field;
        // it must not leak into the confirmation payload.
        // ask_user_question 以外のツールがたまたま `answers` フィールドを持っている。
        // これが確認ペイロードに漏れ出してはならない。
        updatedInput: { command: 'ls', answers: { '0': 'leak' } },
      },
    });
    const onConfirm = vi.fn();

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-foreign-answers',
          name: 'run_shell_command',
          args: { command: 'ls' },
        },
        confirmationDetails: {
          type: 'exec',
          title: 'Run command',
          onConfirm,
        },
      },
    ]);

    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
        { updatedInput: { command: 'ls', answers: { '0': 'leak' } } },
      );
    });
    expect(onConfirm).not.toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      expect.objectContaining({ answers: expect.anything() }),
    );
  });

  // 【補足】ホストから不正な形の updatedInput / answers が来たときの防御的な扱いをパラメーター化して確認する:
  //   - updatedInput が配列や文字列（プレーンオブジェクトでない）→ ペイロード自体を付けずに通常の承認
  //   - answers が配列や null → answers は昇格せず { updatedInput } のみ
  //   - answers が空オブジェクト → 形は正しいので answers: {} として昇格
  // 各行は [テスト名の説明, updatedInput, 期待する answers] の組。
  it.each([
    ['updatedInput is an array', ['ls'], undefined],
    ['updatedInput is a string', 'ls', undefined],
    ['answers is an array', { questions: [], answers: ['x'] }, undefined],
    ['answers is null', { questions: [], answers: null }, undefined],
    ['answers is an empty object', { questions: [], answers: {} }, {}],
  ])(
    'omits answers from the payload when %s',
    async (_desc, updatedInput, expectedAnswers) => {
      const context = createContext(120_000);
      const controller = new PermissionController(
        context,
        createRegistry(),
        'PermissionController',
      );
      vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
        subtype: 'success',
        request_id: 'request-guard',
        response: { behavior: 'allow', updatedInput },
      });
      const onConfirm = vi.fn();

      controller.getToolCallUpdateCallback()([
        {
          status: 'awaiting_approval',
          request: {
            callId: 'tool-call-guard',
            name: 'ask_user_question',
            args: { questions: [] },
          },
          confirmationDetails: {
            type: 'ask_user_question',
            title: 'Please answer',
            onConfirm,
          },
        },
      ]);

      await vi.waitFor(() => {
        expect(onConfirm).toHaveBeenCalled();
      });

      const [outcome, payload] = onConfirm.mock.calls[0];
      expect(outcome).toBe(ToolConfirmationOutcome.ProceedOnce);
      const isPlainObject =
        updatedInput !== null &&
        typeof updatedInput === 'object' &&
        !Array.isArray(updatedInput);
      if (!isPlainObject) {
        // A non-object updatedInput (array or primitive) is rejected
        // wholesale — plain confirm, no payload.
        // オブジェクトでない updatedInput（配列やプリミティブ値）は丸ごと拒否され、
        // ペイロードなしの通常の確認になる。
        expect(payload).toBeUndefined();
      } else if (expectedAnswers === undefined) {
        expect(payload).toEqual({ updatedInput });
        expect(payload).not.toHaveProperty('answers');
      } else {
        expect(payload).toEqual({ updatedInput, answers: expectedAnswers });
      }
    },
  );

  // 【補足】SDK がタイムアウトを指定しなかった場合、既定値 60,000ms（DEFAULT_CAN_USE_TOOL_TIMEOUT_MS）が使われることを確認する。
  it('uses default timeout when SDK canUseTool timeout is undefined', async () => {
    const context = createContext(); // undefined timeout （タイムアウト未指定）
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    const sendControlRequest = vi
      .spyOn(controller, 'sendControlRequest')
      .mockResolvedValue({
        subtype: 'success',
        request_id: 'request-2',
        response: { behavior: 'allow' },
      });
    const onConfirm = vi.fn();

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-2',
          name: 'ask_user_question',
          args: { questions: [] },
        },
        confirmationDetails: {
          type: 'ask_user_question',
          title: 'Please answer',
          onConfirm,
        },
      },
    ]);

    await vi.waitFor(() => {
      expect(sendControlRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          subtype: 'can_use_tool',
          tool_name: 'ask_user_question',
        }),
        60_000, // DEFAULT_CAN_USE_TOOL_TIMEOUT_MS （既定のタイムアウト値）
        context.abortSignal,
      );
    });
    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedOnce,
      );
    });
  });

  // 【補足】SDK への問い合わせ自体が失敗（タイムアウトなど）したら、エラー内容を含む cancelMessage で Cancel する（fail closed）。
  it('calls onConfirm with Cancel when sendControlRequest rejects', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockRejectedValue(
      new Error('Request timeout'),
    );
    const onConfirm = vi.fn();

    controller.getToolCallUpdateCallback()([
      {
        status: 'awaiting_approval',
        request: {
          callId: 'tool-call-3',
          name: 'ask_user_question',
          args: { questions: [] },
        },
        confirmationDetails: {
          type: 'ask_user_question',
          title: 'Please answer',
          onConfirm,
        },
      },
    ]);

    await vi.waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith(
        ToolConfirmationOutcome.Cancel,
        expect.objectContaining({
          cancelMessage: expect.stringContaining('Request timeout'),
        }),
      );
    });
  });

  // 【補足】ここからはチームメイト（別プロセスで動くサブエージェント）の承認要求を handleTeammateApproval で
  // ホストに中継するテスト。結果は respond コールバックでチームメイトへ返す。
  // まず、ask_user_question の回答（answers）がチームメイトにも届くことを確認する。
  it('forwards ask_user_question answers to a teammate approval', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    const answers = { '0': 'PostgreSQL', '1': 'REST' };
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'teammate-request',
      response: {
        behavior: 'allow',
        updatedInput: { questions: [], answers },
      },
    });
    const respond = vi.fn().mockResolvedValue(undefined);

    await controller.handleTeammateApproval({
      teammateName: 'worker',
      toolName: 'ask_user_question',
      toolInput: { questions: [] },
      respond,
      timestamp: 123,
    });

    expect(respond).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      expect.objectContaining({ answers }),
    );
  });

  // 【補足】セッションが既に中断済みなら、ホストに問い合わせず（send が呼ばれない）'was aborted' を含む理由で Cancel する。
  // AbortSignal.abort() は最初から中断済みのシグナルを作る静的メソッド。
  it('explains when a teammate approval is already aborted', async () => {
    const context = {
      ...createContext(),
      abortSignal: AbortSignal.abort(),
    };
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    const send = vi.spyOn(controller, 'sendControlRequest');
    const respond = vi.fn().mockResolvedValue(undefined);

    await controller.handleTeammateApproval({
      teammateName: 'worker',
      toolName: 'ask_user_question',
      toolInput: { questions: [] },
      respond,
      timestamp: 124,
    });

    expect(send).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
      cancelMessage: expect.stringContaining('was aborted'),
    });
  });

  // 【補足】ホストが error 応答を返した（承認を提示できない）場合、分かりやすい定型メッセージで Cancel する。
  it('explains when the teammate host cannot answer the approval request', async () => {
    const controller = new PermissionController(
      createContext(),
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'error',
      request_id: 'teammate-request-error',
      error: 'Host unavailable',
    } as never);
    const respond = vi.fn().mockResolvedValue(undefined);

    await controller.handleTeammateApproval({
      teammateName: 'worker',
      toolName: 'ask_user_question',
      toolInput: { questions: [] },
      respond,
      timestamp: 125,
    });

    expect(respond).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
      cancelMessage:
        'The host could not present the required approval for "ask_user_question".',
    });
  });

  // 【補足】問い合わせ経路の例外（チャネルが閉じた等）は、そのエラー内容を Cancel の理由としてチームメイトに伝える。
  it('surfaces teammate approval pipeline failures as cancellation reasons', async () => {
    const controller = new PermissionController(
      createContext(),
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockRejectedValue(
      new Error('Host channel closed'),
    );
    const respond = vi.fn().mockResolvedValue(undefined);

    await controller.handleTeammateApproval({
      teammateName: 'worker',
      toolName: 'ask_user_question',
      toolInput: { questions: [] },
      respond,
      timestamp: 126,
    });

    expect(respond).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
      cancelMessage: expect.stringContaining('Host channel closed'),
    });
  });

  // 【補足】チームメイト経路でも、ask_user_question 以外のツールでは answers を昇格させないことを確認する。
  it('does not promote a same-named answers field for a non-ask_user_question teammate approval', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'teammate-request-foreign',
      response: {
        behavior: 'allow',
        updatedInput: { command: 'ls', answers: { '0': 'leak' } },
      },
    });
    const respond = vi.fn().mockResolvedValue(undefined);

    await controller.handleTeammateApproval({
      teammateName: 'worker',
      toolName: 'run_shell_command',
      toolInput: { command: 'ls' },
      respond,
      timestamp: 456,
    });

    expect(respond).toHaveBeenCalledWith(ToolConfirmationOutcome.ProceedOnce, {
      updatedInput: { command: 'ls', answers: { '0': 'leak' } },
    });
    expect(respond).not.toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      expect.objectContaining({ answers: expect.anything() }),
    );
  });

  // 【補足】allow 応答に updatedInput が無ければ、ペイロード undefined のまま ProceedOnce で承認する。
  it('confirms a teammate approval with no payload when updatedInput is absent', async () => {
    const context = createContext(120_000);
    const controller = new PermissionController(
      context,
      createRegistry(),
      'PermissionController',
    );
    vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'teammate-request-no-input',
      response: { behavior: 'allow' },
    });
    const respond = vi.fn().mockResolvedValue(undefined);

    await controller.handleTeammateApproval({
      teammateName: 'worker',
      toolName: 'run_shell_command',
      toolInput: { command: 'ls' },
      respond,
      timestamp: 789,
    });

    expect(respond).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
    );
  });

  // 【補足】チームメイトの確認詳細に含まれる警告（warnings。例: プランモード中のシェル実行で「1 回限りの承認が必要」）が、
  // ホストへ送る permission_suggestions の allow 候補の説明文に含まれることを確認する。
  // ホストの UI でユーザーが警告を見たうえで判断できるようにするため。タイムアウト未指定なので第 2 引数は undefined。
  it('includes teammate Plan shell warnings in permission suggestions', async () => {
    const controller = new PermissionController(
      createContext(120_000),
      createRegistry(),
      'PermissionController',
    );
    const send = vi.spyOn(controller, 'sendControlRequest').mockResolvedValue({
      subtype: 'success',
      request_id: 'teammate-warning',
      response: { behavior: 'deny' },
    });

    await controller.handleTeammateApproval({
      teammateName: 'worker',
      toolName: 'run_shell_command',
      toolInput: { command: "python -c 'print(1)'" },
      confirmationDetails: {
        type: 'exec',
        title: 'Confirm shell',
        command: "python -c 'print(1)'",
        rootCommand: 'python',
        hideAlwaysAllow: true,
        warnings: ['Exact one-off approval required'],
      },
      respond: vi.fn().mockResolvedValue(undefined),
      timestamp: 790,
    });

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        permission_suggestions: expect.arrayContaining([
          expect.objectContaining({
            type: 'allow',
            description: expect.stringContaining(
              'Exact one-off approval required',
            ),
          }),
        ]),
      }),
      undefined,
      expect.any(AbortSignal),
    );
  });

  // 【補足】編集確認で hideModify: true（例: sed による編集で内容修正の操作を出せない）の場合、
  // 提案候補は Allow / Deny の 2 つだけで、「修正して承認」の候補を含めないことを確認する。
  it('omits modify suggestions when edit confirmation hides modify actions', () => {
    const controller = new PermissionController(
      createContext(),
      createRegistry(),
      'PermissionController',
    );

    const suggestions = controller.buildPermissionSuggestions({
      type: 'edit',
      title: 'Confirm Sed Edit',
      fileName: 'file.txt',
      hideModify: true,
    });

    expect(suggestions).toEqual([
      {
        type: 'allow',
        label: 'Allow Edit',
        description: 'Edit file: file.txt',
      },
      {
        type: 'deny',
        label: 'Deny',
        description: 'Block this file edit',
      },
    ]);
  });
});
