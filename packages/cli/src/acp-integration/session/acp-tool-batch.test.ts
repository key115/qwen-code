/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: runAcpToolBatch()（./acp-tool-batch.ts）の単体テスト。
// runAcpToolBatch は ACP のプロンプトターンで、モデルが要求した 1 回分のツール呼び出し群（バッチ）を
// CoreToolScheduler（core のツール実行スケジューラ）で実行し、その状態変化を ACP の tool_call 更新に、
// 承認待ちを session/request_permission 要求に変換する。呼び出し元は Session.ts（#toolBatchHost() を host に渡す）。
// テスト方針:
//   - core の createSchedulerExecutor をモックし、スケジューラに渡されるコールバック群（SchedulerOptions）を
//     batch.options に捕捉する。テスト側はそのコールバックを直接呼び、スケジューラの状態遷移を再現する。
//   - host（ACP セッション側の依存）は、各送信を log 配列に [名前, 引数] として記録するスタブ。
//     events() で「何がどの順に送られたか」を簡潔な形に変換して検証する。
//   - 一部のテスト（runOnKernel）は本物の startSharedLoopRound（イベントバス版エージェントループ）を通し、
//     キャンセル時の締め切り（CANCEL_SETTLEMENT_CAP_MS）など実際のタイミングを偽タイマーで検証する。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmClient, ToolCallRequestInfo } from '@qwen-code/qwen-code-core';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { CANCEL_SETTLEMENT_CAP_MS } from '@qwen-code/qwen-code-core/event-bus/conversation.js';
import type {
  AgentLoopToolExecutor,
  AgentLoopToolResult,
  ToolBatchResult,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';
import {
  startSharedLoopRound,
  type SharedLoopBatch,
} from '../../ui/hooks/shared-loop-round.js';
import {
  deferredToolUpdateContext,
  runAcpToolBatch,
  type AcpToolBatchHost,
} from './acp-tool-batch.js';

// 【補足】runAcpToolBatch が createSchedulerExecutor に渡すコールバック群のうち、テストで使うものの型。
//   onToolCallsUpdate: スケジューラ内の全呼び出しの最新状態（scheduled/executing/awaiting_approval/success…）
//   outputUpdateHandler: 実行中ツールの途中出力（シェルの進捗ハートビート等）
//   onToolExecutionStarted / onToolExecutionSettled: 実際の実行開始・終了（ライフサイクル計測用）
//   isTrustedTool / readOnlyRefusalMessage: 信頼済みツール判定と読み取り専用セッションでの拒否文言
type SchedulerOptions = {
  onToolCallsUpdate: (calls: unknown[]) => void;
  outputUpdateHandler: (callId: string, chunk: unknown) => void;
  onToolExecutionStarted: (callId: string, startedAt: number) => void;
  onToolExecutionSettled: (
    callId: string,
    status: string,
    durationMs: number,
  ) => void;
  isTrustedTool?: (tool: unknown) => boolean;
  readOnlyRefusalMessage?: string;
};

// 【補足】テストとモックの間で共有する可変状態。vi.mock のファクトリーから参照するため vi.hoisted() で作る。
//   options: 捕捉したスケジューラのコールバック
//   run: 共有ループのバッチ実行（loop.runBatch）の中身。テストごとに差し替える
//   execute: スケジューラ実行器の run（runOnKernel 経由のテストで使う）
const batch = vi.hoisted(() => ({
  options: undefined as unknown as SchedulerOptions,
  run: undefined as unknown as (
    shared: SharedLoopBatch,
  ) => Promise<ToolBatchResult>,
  execute: undefined as AgentLoopToolExecutor['run'] | undefined,
}));

vi.mock(
  '@qwen-code/qwen-code-core/core/agent-loop.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/core/agent-loop.js')
      >();
    return {
      ...actual,
      createSchedulerExecutor: (
        _config: unknown,
        options: SchedulerOptions,
      ) => {
        batch.options = options;
        return { run: batch.execute };
      },
    };
  },
);

/** The loop call of the batch's round, which runs what it is handed. （このバッチを要求したラウンドのループ呼び出し。渡されたものを実行するだけ） */
// 【補足】本物では SharedLoopRound.runBatch がエージェントループ上でバッチを動かす。ここでは batch.run に委譲する。
const loop = { runBatch: (shared: SharedLoopBatch) => batch.run(shared) };

// 【補足】以下はテスト用の固定データ:
//   read / write: モデルからのツール呼び出し要求（読み取り・書き込み）
//   invocation: ツール呼び出しインスタンスの最小スタブ（タイトルに使う説明文を返す）
//   editDetails: 編集の確認詳細。onConfirm はユーザーの承認結果をスケジューラへ返すコールバック
//   response / executed: ツール実行結果（functionResponse パーツ付き）とエージェントループの結果形式
const read: ToolCallRequestInfo = {
  callId: 'call_read',
  name: 'read_file',
  args: { file_path: 'a.txt' },
  isClientInitiated: false,
  prompt_id: 'prompt',
};
const write: ToolCallRequestInfo = {
  callId: 'call_write',
  name: 'write_file',
  args: { file_path: 'a.txt', content: 'x' },
  isClientInitiated: false,
  prompt_id: 'prompt',
};
const invocation = {
  getDescription: () => 'Writing to a.txt',
  toolLocations: () => [],
};
const editDetails = (onConfirm = vi.fn().mockResolvedValue(undefined)) => ({
  type: 'edit' as const,
  title: 'Edit',
  fileName: 'a.txt',
  filePath: 'a.txt',
  fileDiff: '',
  originalContent: '',
  newContent: 'x',
  onConfirm,
});
const response = (
  request: ToolCallRequestInfo,
  fields: Record<string, unknown> = {},
) => ({
  callId: request.callId,
  responseParts: [
    {
      functionResponse: {
        id: request.callId,
        name: request.name,
        response: { output: 'ok' },
      },
    },
  ],
  resultDisplay: 'ok',
  error: undefined,
  errorType: undefined,
  executionStatus: 'success',
  ...fields,
});
const executed = (
  request: ToolCallRequestInfo,
  status = 'success',
): AgentLoopToolResult =>
  ({
    request,
    executionRequest: request,
    response: response(request),
    status,
    origin: 'executed',
  }) as AgentLoopToolResult;

// 【補足】外から resolve できる Promise を作るヘルパー（Java の CompletableFuture を手動 complete するのに近い）。
// テストで「ツールがまだ終わっていない」状態を作り、任意のタイミングで完了させるのに使う。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('runAcpToolBatch', () => {
  let log: Array<[string, unknown]>;
  let host: AcpToolBatchHost;
  let requestPermission: ReturnType<typeof vi.fn>;
  const isEventBusAgentLoopEnabled = vi.fn();
  const getToolOutputBatchBudget = vi.fn();
  const recordToolResult = vi.fn();
  const recordCompletedToolCall = vi.fn();

  // 【補足】毎テストの準備。record(name) は呼ばれた引数を log に記録して result を返す関数を作る。
  // requestPermission は既定で「今回だけ許可（proceed_once）」。config はイベントバス版ループ無効・
  // 出力予算（budget）無制限が既定。
  beforeEach(() => {
    batch.execute = undefined;
    recordToolResult.mockClear();
    recordCompletedToolCall.mockClear();
    isEventBusAgentLoopEnabled.mockReturnValue(false);
    getToolOutputBatchBudget.mockReturnValue(Number.POSITIVE_INFINITY);
    log = [];
    const record =
      (name: string, result?: unknown) =>
      async (...args: unknown[]) => {
        log.push([name, args.length === 1 ? args[0] : args]);
        return result;
      };
    requestPermission = vi.fn().mockResolvedValue({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    const config = {
      getSessionId: () => 'session',
      getChatRecordingService: () => ({ recordToolResult }),
      getApprovalMode: () => 'default',
      setApprovalMode: vi.fn(),
      getLlmClient: () => ({ recordCompletedToolCall }),
      isEventBusAgentLoopEnabled,
      getToolOutputBatchBudget,
    };
    host = {
      ctx: { sessionId: 'session', config, sendUpdate: vi.fn() },
      client: {},
      toolCallEmitter: {
        emitStart: record('start', true),
        emitResult: record('result'),
        emitError: record('error'),
        emitLifecycle: record('lifecycle'),
        mapToolKind: () => 'edit',
      },
      messageEmitter: { emitAgentMessage: record('message') },
      sendUpdate: record('update'),
      requestPermission: async (...args: unknown[]) => {
        log.push(['permission', args[0]]);
        return requestPermission(...args);
      },
      sendModeUpdate: record('mode'),
      onPlanModeEntered: vi.fn(),
      todoPlanApproval: () => undefined,
      isTodoPlanApprovalStale: () => false,
      onTodoWriteSettled: vi.fn(),
      continueRelatedAgent: () => undefined,
      sendTerminalSequence: vi.fn(),
      refuseToolCall: () => undefined,
    } as unknown as AcpToolBatchHost;
  });

  // 【補足】log を [送信種別, 要点] の列に変換する。lifecycle は phase、start は status、
  // result は success だけを取り出し、それ以外は undefined にして順序の比較をしやすくする。
  const events = () =>
    log.map(([name, value]) => [
      name,
      name === 'lifecycle'
        ? (value as { phase: string }).phase
        : name === 'start'
          ? (value as { status: string }).status
          : name === 'result'
            ? (value as { success: boolean }).success
            : undefined,
    ]);

  // 【補足】イベントバス版エージェントループ（kernel）上でバッチを実行するヘルパー。
  //   1. isEventBusAgentLoopEnabled を true にする
  //   2. requests をツール呼び出し要求として yield するだけの偽 LlmClient を作る
  //   3. startSharedLoopRound でラウンドを開始し、モデル部分（round.model）の完了を待つ
  //   4. そのラウンドを loop として runAcpToolBatch を呼ぶ
  // 実際のツール実行は batch.execute（モックしたスケジューラ実行器）が担う。
  async function runOnKernel(
    requests: ToolCallRequestInfo[],
    signal: AbortSignal,
  ) {
    isEventBusAgentLoopEnabled.mockReturnValue(true);
    const client = {
      async *sendMessageStream() {
        for (const request of requests) {
          yield { type: LlmEventType.ToolCallRequest, value: request };
        }
      },
      recordCompletedToolCall,
    } as unknown as LlmClient;
    const round = startSharedLoopRound(
      client,
      {
        parts: [{ text: 'test' }],
        promptId: 'prompt',
        options: { type: SendMessageType.UserQuery },
      },
      {
        config: host.ctx.config,
        signal,
        deferRecording: false,
        useEventBus: true,
        onModelEvent: () => {},
      },
    );
    await round.model;
    return runAcpToolBatch(host, {
      requests,
      loop: round,
      signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });
  }

  // 【補足】承認済みツールが実行中のままターンが中断された場合、runAcpToolBatch はツールの終了を
  // 待ち続けず、キャンセル確定の締め切り（CANCEL_SETTLEMENT_CAP_MS）ちょうどで stop: 'cancelled' を返す。
  // vi.useFakeTimers() で時間を手動で進め、締め切りの 1ms 前には未完了、締め切りで完了することを確認する。
  it('returns at the kernel cancellation deadline while an approved tool is still running', async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const started = deferred<void>();
    const tool = deferred<[]>();
    batch.execute = async () => {
      batch.options.onToolCallsUpdate([
        {
          status: 'awaiting_approval',
          request: write,
          invocation,
          tool: { kind: 'edit' },
          confirmationDetails: editDetails(
            vi.fn(async () => {
              started.resolve();
              await tool.promise;
            }),
          ),
        },
      ]);
      return tool.promise;
    };
    const settled = vi.fn();
    const result = runOnKernel([write], abort.signal).then(settled);
    try {
      await started.promise;
      abort.abort();
      await vi.advanceTimersByTimeAsync(CANCEL_SETTLEMENT_CAP_MS - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({ stop: 'cancelled', parts: [] }),
      );
    } finally {
      tool.resolve([]);
      await result;
      vi.useRealTimers();
    }
  });

  // 【補足】承認の onConfirm がまだ戻らないうちに中断され、スケジューラが先に cancelled の応答を
  // 確定させた場合、その応答（responseParts）をそのまま結果に使い、error 送信と記録（recordToolResult）を
  // 1 回だけ行うことを検証する。
  it('keeps the scheduler response when cancellation settles before confirmation returns', async () => {
    const abort = new AbortController();
    const confirming = deferred<void>();
    const confirmation = deferred<void>();
    const cancelled = {
      ...executed(write),
      status: 'cancelled' as const,
      response: {
        ...response(write),
        executionStatus: 'not_started' as const,
      },
    };
    batch.execute = async (_requests, signal) => {
      const onConfirm = vi.fn(async () => {
        confirming.resolve();
        await confirmation.promise;
      });
      batch.options.onToolCallsUpdate([
        {
          status: 'awaiting_approval',
          request: write,
          invocation,
          tool: { kind: 'edit' },
          confirmationDetails: editDetails(onConfirm),
        },
      ]);
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      batch.options.onToolCallsUpdate([cancelled]);
      return [cancelled];
    };
    const settled = vi.fn();
    const running = runOnKernel([write], abort.signal).then(settled);
    try {
      await confirming.promise;
      abort.abort();
      await vi.waitFor(() =>
        expect(settled).toHaveBeenCalledWith(
          expect.objectContaining({
            stop: 'cancelled',
            parts: cancelled.response.responseParts,
          }),
        ),
      );
      expect(events()).toContainEqual(['error', undefined]);
      expect(recordToolResult).toHaveBeenCalledTimes(1);
      // This cancellation settles with a recorded response, so it takes the
      // fallback path that reads the kernel switch for the 'acp' surface; a
      // wrong-but-valid label there must red this, not pass silently.
      // このキャンセルは記録済みの応答で確定するので、'acp' サーフェス用のカーネル切り替え
      // （isEventBusAgentLoopEnabled）を読むフォールバック経路を通る。そこに「間違っているが有効な」
      // ラベルが渡されたら、黙って通過せずこのテストを失敗（red）させなければならない。
      const kernelCalls = isEventBusAgentLoopEnabled.mock.calls;
      expect(kernelCalls.length).toBeGreaterThan(0);
      expect(kernelCalls.every(([surface]) => surface === 'acp')).toBe(true);
    } finally {
      confirmation.resolve();
      await running;
    }
  });

  // 【補足】同じバッチで read は完了済み、write は止まったまま中断された場合の検証（出力予算あり/なしの 2 通り）。
  //   - 締め切りで返る結果には完了済みの read の出力が含まれる。予算 512 なら切り詰められ
  //     'Tool output truncated.' が付き、無制限ならそのまま
  //   - 記録（recordToolResult / recordCompletedToolCall）はちょうど 1 回
  //   - クライアントへの完了通知（result）は締め切り時点ではまだ送られず（emitStart が詰まっている）、
  //     後で詰まりが解けたときに 1 回だけ、deferredToolUpdateContext（AsyncLocalStorage）内で配送される
  // 【補足】AsyncLocalStorage は非同期処理の流れに沿って値を引き継ぐ仕組み（Java の ThreadLocal に近い）。
  // ここではバッチ終了後の「遅延配送」であることを emitResult 側で判別するために使われる。
  it.each([Number.POSITIVE_INFINITY, 512])(
    'keeps and delivers the completed sibling once after the cancellation deadline (budget %s)',
    async (budget) => {
      vi.useFakeTimers();
      getToolOutputBatchBudget.mockReturnValue(budget);
      const abort = new AbortController();
      const started = deferred<void>();
      const stalled = deferred<[]>();
      const pendingUpdate = deferred<void>();
      const emitStart = host.toolCallEmitter.emitStart;
      host.toolCallEmitter.emitStart = async (params) => {
        const emitted = await emitStart(params);
        await pendingUpdate.promise;
        return emitted;
      };
      const emitResult = host.toolCallEmitter.emitResult;
      const deferredDelivery = vi.fn();
      host.toolCallEmitter.emitResult = (params) => {
        deferredDelivery(deferredToolUpdateContext.getStore());
        return emitResult(params);
      };
      const fullOutput = 'abcdefghij'.repeat(120);
      const readResult = executed(read);
      const completed = {
        ...readResult,
        status: 'success' as const,
        response: {
          ...readResult.response,
          responseParts: [
            {
              functionResponse: {
                id: read.callId,
                name: read.name,
                response: { output: fullOutput },
              },
            },
          ],
        },
      };
      batch.execute = async (_requests, _signal, hooks) => {
        hooks.beforeLaunch(read, []);
        batch.options.onToolCallsUpdate([
          { status: 'executing', request: read },
        ]);
        batch.options.onToolExecutionStarted(read.callId, 1);
        batch.options.onToolCallsUpdate([completed]);
        hooks.beforeLaunch(write, [completed]);
        started.resolve();
        await stalled.promise;
        return [completed];
      };
      const running = runOnKernel([read, write], abort.signal);
      const settled = vi.fn<(result: Awaited<typeof running>) => void>();
      void running.then(settled);
      try {
        await started.promise;
        abort.abort();
        await vi.advanceTimersByTimeAsync(CANCEL_SETTLEMENT_CAP_MS);
        expect(events()).toContainEqual(['start', 'in_progress']);
        expect(events()).not.toContainEqual(['result', true]);
        const result = settled.mock.calls[0]?.[0];
        expect(result?.stop).toBe('cancelled');
        if (!result) throw new Error('Batch did not return at the deadline');
        const output = result.parts[0]?.functionResponse?.response?.['output'];
        if (typeof output !== 'string') throw new Error('Missing tool output');
        if (Number.isFinite(budget)) {
          expect(output.length).toBeLessThanOrEqual(budget);
          expect(output).toContain('Tool output truncated.');
        } else {
          expect(output).toBe(fullOutput);
        }
        expect(result.results).toEqual([
          {
            ...completed,
            response: { ...completed.response, responseParts: result.parts },
          },
        ]);
        expect(recordToolResult).toHaveBeenCalledExactlyOnceWith(
          result.parts,
          expect.objectContaining({ callId: read.callId, status: 'success' }),
          undefined,
        );
        expect(recordCompletedToolCall).toHaveBeenCalledExactlyOnceWith(
          read.name,
          read.args,
        );
        pendingUpdate.resolve();
        stalled.resolve([]);
        await vi.advanceTimersByTimeAsync(0);
        expect(events().filter(([name]) => name === 'result')).toEqual([
          ['result', true],
        ]);
        expect(deferredDelivery).toHaveBeenCalledExactlyOnceWith(true);
        expect(recordToolResult).toHaveBeenCalledTimes(1);
        expect(recordCompletedToolCall).toHaveBeenCalledTimes(1);
      } finally {
        pendingUpdate.resolve();
        stalled.resolve([]);
        await running;
        vi.useRealTimers();
      }
    },
  );

  // 【補足】基本の流れ: scheduled → executing → 実行開始 → 実行終了 → success の状態遷移が、
  // ACP 側では「start(in_progress) → lifecycle started → lifecycle ended → result(成功)」の順の送信になる。
  it('reports a call as it starts and as it settles', async () => {
    batch.run = async (shared) => {
      const { onToolCallsUpdate, onToolExecutionStarted } = batch.options;
      onToolCallsUpdate([{ status: 'scheduled', request: read, invocation }]);
      onToolCallsUpdate([{ status: 'executing', request: read, invocation }]);
      onToolExecutionStarted(read.callId, 1);
      batch.options.onToolExecutionSettled(read.callId, 'success', 2);
      onToolCallsUpdate([
        { status: 'success', request: read, response: response(read) },
      ]);
      shared.onToolResult(executed(read));
      return { parts: response(read).responseParts };
    };

    const result = await runAcpToolBatch(host, {
      requests: [read],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(events()).toEqual([
      ['start', 'in_progress'],
      ['lifecycle', 'started'],
      ['lifecycle', 'ended'],
      ['result', true],
    ]);
    expect(result.results).toHaveLength(1);
    expect(result.stopAfterPermissionCancel).toBe(false);
  });

  // 【補足】onShellMovable（シェルをバックグラウンドへ移せる状態の通知）と onCallSettled（呼び出し確定の通知）が
  // トップレベルの呼び出しにだけ発火し、ネストした呼び出し（parentCallId を持つ 'call_exec:code:1'）では
  // 発火しないことを検証する。promoteAbortController が付く/外れるたびに onShellMovable が呼ばれる。
  it('reports promotion and settlement only for top-level calls', async () => {
    const shell: ToolCallRequestInfo = {
      ...read,
      callId: 'call_shell',
      name: 'run_shell_command',
      args: { command: 'npm test' },
    };
    const promote = new AbortController();
    const nestedShell = {
      ...shell,
      callId: 'call_exec:code:1',
      parentCallId: 'call_exec',
    };
    const onShellMovable = vi.fn();
    const onCallSettled = vi.fn();
    batch.run = async (shared) => {
      const { onToolCallsUpdate } = batch.options;
      onToolCallsUpdate([
        { status: 'executing', request: read, invocation },
        { status: 'executing', request: shell, invocation },
      ]);
      expect(onShellMovable.mock.calls).toEqual([[shell.callId, undefined]]);
      onToolCallsUpdate([
        { status: 'executing', request: read, invocation },
        {
          status: 'executing',
          request: shell,
          invocation,
          promoteAbortController: promote,
        },
        {
          status: 'executing',
          request: nestedShell,
          invocation,
          promoteAbortController: new AbortController(),
        },
      ]);
      expect(onShellMovable.mock.calls).toEqual([
        [shell.callId, undefined],
        [shell.callId, promote],
      ]);
      expect(onCallSettled).not.toHaveBeenCalled();
      onToolCallsUpdate([
        { status: 'executing', request: shell, invocation },
        {
          status: 'success',
          request: nestedShell,
          response: response(nestedShell),
        },
      ]);
      expect(onShellMovable).toHaveBeenLastCalledWith(shell.callId, undefined);
      expect(onCallSettled).not.toHaveBeenCalled();
      onToolCallsUpdate([
        { status: 'success', request: read, response: response(read) },
        { status: 'success', request: shell, response: response(shell) },
      ]);
      shared.onToolResult(executed(read));
      shared.onToolResult(executed(shell));
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [read, shell],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
      onShellMovable,
      onCallSettled,
    });

    expect(onCallSettled.mock.calls).toEqual([
      [read.callId, 'success'],
      [shell.callId, 'success'],
    ]);
  });

  // 【補足】onCallSettled には各呼び出しの最終状態（error / cancelled など）がそのまま渡る。
  it('reports the status each call settles with', async () => {
    const shell: ToolCallRequestInfo = {
      ...read,
      callId: 'call_shell',
      name: 'run_shell_command',
      args: { command: 'npm test' },
    };
    const onCallSettled = vi.fn();
    batch.run = async () => {
      batch.options.onToolCallsUpdate([
        {
          status: 'error',
          request: read,
          response: response(read, { error: new Error('Rejected.') }),
        },
        {
          status: 'cancelled',
          request: shell,
          response: response(shell, { responseParts: [] }),
        },
      ]);
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [read, shell],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
      onCallSettled,
    });

    expect(onCallSettled.mock.calls).toEqual([
      [read.callId, 'error'],
      [shell.callId, 'cancelled'],
    ]);
  });

  // 【補足】awaiting_approval になった呼び出しについて、ACP クライアントへ権限要求（タイトル・入力・_meta.toolName 付き）を
  // 送り、クライアントの選択（proceed_once）を onConfirm でスケジューラへ返すことを検証する。
  it('asks the client for an approval and answers the scheduler', async () => {
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    batch.run = async () => {
      batch.options.onToolCallsUpdate([
        {
          status: 'awaiting_approval',
          request: write,
          tool: { kind: 'edit' },
          invocation,
          confirmationDetails: editDetails(onConfirm),
        },
      ]);
      await vi.waitFor(() => expect(onConfirm).toHaveBeenCalled());
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [write],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(log[0]).toEqual([
      'permission',
      expect.objectContaining({
        sessionId: 'session',
        toolCall: expect.objectContaining({
          toolCallId: 'call_write',
          status: 'pending',
          title: 'Writing to a.txt',
          rawInput: write.args,
          _meta: expect.objectContaining({ toolName: 'write_file' }),
        }),
      }),
    ]);
    expect(onConfirm).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      {
        answers: undefined,
      },
    );
  });

  // 【補足】ユーザーが承認をキャンセルしたら、Cancel とキャンセル文言を onConfirm に返し、
  // バッチ内の残りのツール用シグナル（shared.toolSignal）を中断し、ターン自体もバッチ後に止める
  // （stopAfterPermissionCancel = true）。カードにはキャンセル文言付きの error が送られる。
  it('stops the rest of the batch when the user cancels an approval', async () => {
    requestPermission.mockResolvedValue({ outcome: { outcome: 'cancelled' } });
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    let toolSignal: AbortSignal | undefined;
    batch.run = async (shared) => {
      toolSignal = shared.toolSignal;
      batch.options.onToolCallsUpdate([
        {
          status: 'awaiting_approval',
          request: write,
          tool: { kind: 'edit' },
          invocation,
          confirmationDetails: editDetails(onConfirm),
        },
      ]);
      await vi.waitFor(() => expect(onConfirm).toHaveBeenCalled());
      batch.options.onToolCallsUpdate([
        {
          status: 'cancelled',
          request: write,
          response: response(write, {
            executionStatus: 'not_started',
            responseParts: [],
          }),
        },
      ]);
      return { parts: [] };
    };

    const result = await runAcpToolBatch(host, {
      requests: [write],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(onConfirm).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
      cancelMessage: 'Tool "write_file" was canceled by the user.',
    });
    expect(toolSignal?.aborted).toBe(true);
    expect(result.stopAfterPermissionCancel).toBe(true);
    expect(log.at(-1)).toEqual([
      'error',
      [
        'call_write',
        'write_file',
        new Error('Tool "write_file" was canceled by the user.'),
      ],
    ]);
  });

  // 【補足】exit_plan_mode（計画モード終了）の承認が運んだ計画が、実行開始前に古く（stale）なった場合、
  // beforeToolLaunch が false を返してその呼び出しを起動せず、バッチ後にターンを止めることを検証する。
  // 承認時点と実行時点で計画が食い違うまま進むのを防ぐため。
  it('stops the batch at a call whose plan approval went stale before its launch', async () => {
    const exitPlan: ToolCallRequestInfo = {
      callId: 'call_exit',
      name: 'exit_plan_mode',
      args: {},
      isClientInitiated: false,
      prompt_id: 'prompt',
    };
    let stale = false;
    host.todoPlanApproval = () => ({
      revision: { planId: 'plan', sourceCallId: 'call_todo' },
      generation: 1,
    });
    host.isTodoPlanApprovalStale = () => stale;
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    let launched: boolean | undefined;
    batch.run = async (shared) => {
      batch.options.onToolCallsUpdate([
        {
          status: 'awaiting_approval',
          request: exitPlan,
          tool: { kind: 'think' },
          invocation,
          confirmationDetails: editDetails(onConfirm),
        },
      ]);
      await vi.waitFor(() => expect(onConfirm).toHaveBeenCalled());
      stale = true;
      launched = shared.beforeToolLaunch?.(exitPlan, []);
      return { parts: [] };
    };

    const result = await runAcpToolBatch(host, {
      requests: [exitPlan],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(launched).toBe(false);
    expect(result.stopAfterPermissionCancel).toBe(true);
  });

  // 【補足】edit を「常に許可（proceed_always）」すると承認モードが変わる。その mode 更新が、ツールの
  // start 通知より前にクライアントへ送られることを検証する（log[0] は permission なので slice(1, 3) を見る）。
  it('tells the client the mode changed before an edit allowed always starts', async () => {
    requestPermission.mockResolvedValue({
      outcome: { outcome: 'selected', optionId: 'proceed_always' },
    });
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    batch.run = async () => {
      batch.options.onToolCallsUpdate([
        {
          status: 'awaiting_approval',
          request: write,
          tool: { kind: 'edit' },
          invocation,
          confirmationDetails: editDetails(onConfirm),
        },
      ]);
      await vi.waitFor(() => expect(onConfirm).toHaveBeenCalled());
      batch.options.onToolCallsUpdate([
        { status: 'executing', request: write, invocation },
      ]);
      batch.options.onToolExecutionStarted(write.callId, 1);
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [write],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(events().slice(1, 3)).toEqual([
      ['mode', undefined],
      ['start', 'in_progress'],
    ]);
  });

  // 【補足】実行前に拒否された（executionStatus: 'not_started'）呼び出しは start を送らず、
  // lifecycle ended と error（拒否理由付き）だけを送る。
  it('reports a call refused before it ran as an error, without a start', async () => {
    batch.run = async () => {
      batch.options.onToolCallsUpdate([
        {
          status: 'error',
          request: write,
          response: response(write, {
            executionStatus: 'not_started',
            error: new Error('Denied.'),
          }),
        },
      ]);
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [write],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(events()).toEqual([
      ['lifecycle', 'ended'],
      ['error', undefined],
    ]);
    expect(log.at(-1)?.[1]).toEqual([
      'call_write',
      'write_file',
      new Error('Denied.'),
    ]);
  });

  // 【補足】再生（origin: 'replayed'＝プロバイダーが同じツール呼び出しを再送してきたため、実行せずに応答したもの）の失敗結果は、
  // 失敗の result として 1 回送られ、onCallSettled にも 'error' で通知される。
  it('reports a replayed call as failed', async () => {
    const onCallSettled = vi.fn();
    batch.run = async (shared) => {
      shared.onToolResult({
        ...executed(read),
        status: 'error',
        origin: 'replayed',
      });
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [read],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
      onCallSettled,
    });

    expect(events()).toEqual([['result', false]]);
    expect(onCallSettled).toHaveBeenCalledExactlyOnceWith(read.callId, 'error');
  });

  // 【補足】実行中のシェルの進捗ハートビート（shell_progress）を、_meta.shellProgress 付きの
  // tool_call_update（in_progress）としてクライアントへ転送する。
  it('forwards shell heartbeats of a running call', async () => {
    const heartbeat = { type: 'shell_progress', elapsedMs: 5 };
    batch.run = async () => {
      batch.options.onToolCallsUpdate([
        { status: 'executing', request: read, invocation },
      ]);
      batch.options.outputUpdateHandler(read.callId, heartbeat);
      return { parts: [] };
    };

    await runAcpToolBatch(host, {
      requests: [read],
      loop,
      signal: new AbortController().signal,
      duplicates: { handled: new Map(), responded: new Set() },
    });

    expect(log).toContainEqual([
      'update',
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_read',
        status: 'in_progress',
        _meta: { toolName: 'read_file', shellProgress: heartbeat },
      },
    ]);
  });

  // 【補足】host の isTrustedLiveTool（インスタンスの同一性で判定する信頼済みライブツール）と
  // readOnlyRefusalMessage（読み取り専用セッションでの拒否文言）が、スケジューラのオプションに
  // そのまま引き渡されることを検証する。同名でも別インスタンスなら信頼されない。
  it('forwards live-tool trust and read-only refusal to the scheduler', async () => {
    const trustedTool = { name: 'capture_screen_context' };
    batch.run = async () => ({ parts: [] });

    await runAcpToolBatch(
      {
        ...host,
        isTrustedLiveTool: (tool) => tool === trustedTool,
        readOnlyRefusalMessage: 'read-only host refusal for __name__',
      },
      {
        requests: [read],
        loop,
        signal: new AbortController().signal,
        duplicates: { handled: new Map(), responded: new Set() },
      },
    );

    expect(batch.options.isTrustedTool?.(trustedTool)).toBe(true);
    expect(batch.options.isTrustedTool?.({ name: 'other' })).toBe(false);
    expect(batch.options.readOnlyRefusalMessage).toBe(
      'read-only host refusal for __name__',
    );
  });
});
