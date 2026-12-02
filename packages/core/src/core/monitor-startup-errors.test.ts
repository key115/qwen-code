/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: monitor ツール（tools/monitor.ts の MonitorTool。バックグラウンドで
// コマンドを実行し出力を監視する）の「起動失敗」が、CoreToolScheduler（coreToolScheduler.ts）を
// 通したときに正しくエラーとして扱われるかを検証する統合テスト。失敗の原因は 2 種類:
//   - capacity: 同時実行数の上限（services/monitorRegistry.ts の MAX_CONCURRENT_MONITORS）に到達
//   - sandbox: シェルのサンドボックス方針で作業ディレクトリが許可されたワークスペース外
// どちらの場合も、①ツール結果が error（復旧方法を含むメッセージ）、②テレメトリに error として記録、
// ③PostToolUse ではなく PostToolUseFailure フックが発火、の 3 点がそろうこと、さらに code mode の
// exec ツール内から `tools.monitor()` を呼んだ場合に Promise が reject され try/catch で捕捉できる
// ことを確認する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { ShellExecutionSandboxPolicy } from '../config/config.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';
import { MessageBusType } from '../confirmation-bus/types.js';
import { MAX_CONCURRENT_MONITORS } from '../services/monitorRegistry.js';
import { makeFakeConfig } from '../test-utils/config.js';
import type { ToolCallEvent } from '../telemetry/types.js';
import { QwenLogger } from '../telemetry/qwen-logger/qwen-logger.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import { ExecTool } from '../tools/exec.js';
import { MonitorTool } from '../tools/monitor.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { ToolErrorType } from '../utils/tool-error-type.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
  type ToolCall,
} from './coreToolScheduler.js';

// 【補足】UI テレメトリへのイベント送信をスパイし（実際には何もしない）、記録されたイベントを後で検査する。
const spyTelemetry = () =>
  vi.spyOn(uiTelemetryService, 'addEvent').mockImplementation(() => {});
let telemetrySink: ReturnType<typeof spyTelemetry>;

// 【補足】期待するエラーメッセージ。上限到達時は「既存のモニターを止めて」という復旧ガイダンスを含む。
const limitMessage =
  `Cannot start monitor: maximum concurrent monitors (${MAX_CONCURRENT_MONITORS}) reached. ` +
  'Stop an existing monitor first.';
const monitorArgs = { command: 'tail -f /dev/null' };
const sandboxMessage =
  'Monitor failed to start: Shell sandbox cwd must remain inside the admitted workspace.';

// 【補足】テストハーネス生成ヘルパー。YOLO（自動承認）の偽 Config に MonitorTool を登録し、
// failure に応じて失敗条件を作る:
//   - 'capacity': レジストリに実行中モニターを上限数まで登録して枠を埋める
//   - 'sandbox': getShellExecutionSandbox をモックして、ワークスペース外を指すサンドボックス方針を返す
// codeModeOnly なら exec ツールも登録する。MessageBus はフック実行要求をすべて成功で返すスタブ。
// 戻り値の run() はツールを 1 件スケジュールし、完了（onAllToolCallsComplete）まで待って結果を返す。
function setup(
  codeModeOnly = false,
  failure: 'capacity' | 'sandbox' = 'capacity',
) {
  const config = makeFakeConfig({
    codeModeOnly,
    approvalMode: ApprovalMode.YOLO,
    chatRecording: false,
    targetDir: '/tmp',
    cwd: '/tmp',
  });
  if (failure === 'sandbox') {
    // Reject at the real runtime policy boundary before any process starts.
    // プロセスが起動する前に、本物の実行時ポリシーの境界で拒否させる。
    const policy: ShellExecutionSandboxPolicy = {
      workspace: '/tmp/qwen-monitor-unadmitted-workspace',
      installation: '/tmp',
      state: '/tmp',
      filesystem: 'workspace-write',
      network: 'closed',
    };
    vi.spyOn(config, 'getShellExecutionSandbox').mockReturnValue(policy);
  }
  const monitors = config.getMonitorRegistry();
  for (let i = 0; failure === 'capacity' && i < MAX_CONCURRENT_MONITORS; i++) {
    monitors.register({
      monitorId: `occupied-${i}`,
      command: 'controlled running monitor',
      description: 'occupied slot',
      status: 'running',
      startTime: Date.now(),
      abortController: new AbortController(),
      eventCount: 0,
      lastEventTime: 0,
      maxEvents: 100,
      idleTimeoutMs: 600_000,
      droppedLines: 0,
      outputFile: `/tmp/occupied-${i}.log`,
    });
  }
  const messageBus = {
    request: vi.fn(async (request: { eventName: string }) => ({
      type: MessageBusType.HOOK_EXECUTION_RESPONSE,
      correlationId: `${request.eventName}-monitor-test`,
      success: true,
      output: {},
    })),
  };
  config.setMessageBus(messageBus as unknown as MessageBus);
  const registry = new ToolRegistry(config);
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  registry.registerTool(new MonitorTool(config));
  if (codeModeOnly) registry.registerTool(new ExecTool(config));
  const completed = vi.fn();
  const updates: ToolCall[] = [];
  const scheduler = new CoreToolScheduler({
    config,
    onAllToolCallsComplete: async (calls) => completed(calls),
    onToolCallsUpdate: (calls) => updates.push(...calls),
    getPreferredEditor: () => undefined,
    onEditorClose: vi.fn(),
  });
  const run = async (name: string, args: Record<string, unknown>) => {
    await scheduler.schedule(
      {
        callId: `${name}-limit`,
        name,
        args,
        isClientInitiated: false,
        prompt_id: 'monitor-limit',
      },
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
    return completed.mock.calls[0][0][0] as CompletedToolCall;
  };
  return { monitors, messageBus, run, updates };
}

// 【補足】monitor ツール呼び出しの失敗を共通に検証するヘルパー。
// expect.soft は失敗しても即座にテストを止めず、全項目の失敗をまとめて報告する（原因の切り分け用）。
// 検証項目: ステータス / エラー種別 / モデルに返す functionResponse / 表示用 resultDisplay /
// テレメトリのイベント / PostToolUseFailure フックが呼ばれ PostToolUse は呼ばれないこと。
// `ReturnType<typeof setup>['messageBus']` は setup の戻り値の型から messageBus プロパティの型を取り出す書き方。
function expectMonitorFailure(
  call: CompletedToolCall,
  messageBus: ReturnType<typeof setup>['messageBus'],
  message = limitMessage,
) {
  expect.soft(call.status).toBe('error');
  expect.soft(call.response.executionStatus).toBe('error');
  expect.soft(call.response.errorType).toBe(ToolErrorType.EXECUTION_FAILED);
  expect.soft(call.response.error?.message).toBe(message);
  expect
    .soft(call.response.responseParts[0]?.functionResponse?.response)
    .toEqual({ error: message });
  expect.soft(call.response.resultDisplay).toBe(message);
  const telemetry = telemetrySink.mock.calls
    .map(([event]) => event as ToolCallEvent)
    .filter((event) => event.function_name === 'monitor');
  expect.soft(telemetry).toEqual([
    expect.objectContaining({
      status: 'error',
      execution_status: 'error',
      success: false,
      error: message,
      error_type: ToolErrorType.EXECUTION_FAILED,
    }),
  ]);
  expect.soft(messageBus.request).toHaveBeenCalledWith(
    expect.objectContaining({
      eventName: 'PostToolUseFailure',
      input: expect.objectContaining({
        tool_name: 'monitor',
        error: message,
        is_interrupt: false,
      }),
    }),
    MessageBusType.HOOK_EXECUTION_RESPONSE,
  );
  expect.soft(messageBus.request).not.toHaveBeenCalledWith(
    expect.objectContaining({
      eventName: 'PostToolUse',
      input: expect.objectContaining({ tool_name: 'monitor' }),
    }),
    MessageBusType.HOOK_EXECUTION_RESPONSE,
  );
}

describe('Monitor startup failure through the scheduler', () => {
  let monitors: ReturnType<typeof setup>['monitors'];

  // 【補足】QwenLogger.getInstance を undefined にして、外部へのテレメトリ送信を無効化する。
  // afterEach ではモニターレジストリを reset し、テスト間で登録状態を残さない。
  beforeEach(() => {
    telemetrySink = spyTelemetry();
    vi.spyOn(QwenLogger, 'getInstance').mockReturnValue(undefined);
  });

  afterEach(() => {
    monitors?.reset();
    vi.restoreAllMocks();
  });

  // 【補足】上限到達時、エラーになり、かつ既存の実行中モニターは影響を受けない（数が変わらない）ことの確認。
  it('reports a full registry as a failure with recovery guidance, telemetry, and hooks', async () => {
    const harness = setup();
    monitors = harness.monitors;
    const call = await harness.run('monitor', monitorArgs);

    expectMonitorFailure(call, harness.messageBus);
    expect(monitors.getRunning()).toHaveLength(MAX_CONCURRENT_MONITORS);
  });

  // 【補足】サンドボックスで拒否された場合、詳細な理由がメッセージに保たれ、レジストリには
  // 'failed' 状態のモニターが 1 件だけ残り、プロセスは起動していない（pid が無い）ことの確認。
  it('preserves full sandbox startup context through the real runtime policy and scheduler', async () => {
    const harness = setup(false, 'sandbox');
    monitors = harness.monitors;
    const call = await harness.run('monitor', { command: 'true' });

    expectMonitorFailure(call, harness.messageBus, sandboxMessage);
    expect(monitors.getAll()).toHaveLength(1);
    expect(monitors.getAll()[0].status).toBe('failed');
    expect(monitors.getAll()[0].pid).toBeUndefined();
  });

  // 【補足】code mode の exec ツール内のスクリプトから tools.monitor() を呼んだ場合、起動失敗が
  // 成功値として resolve されるのではなく reject され、スクリプトの try/catch で完全なメッセージを
  // 捕捉できることを確認する。exec 自体は成功し、ネストした monitor 呼び出しも通常と同じく
  // 失敗として記録される。最後の引数 15_000 はこのテストのタイムアウト（ms）。
  it.each([
    ['capacity', limitMessage],
    ['sandbox', sandboxMessage],
  ] as const)(
    'rejects tools.monitor so code-mode try/catch receives the full %s failure',
    async (failure, message) => {
      const harness = setup(true, failure);
      monitors = harness.monitors;
      const exec = await harness.run('exec', {
        source: `
        try {
          const result = await tools.monitor(${JSON.stringify(monitorArgs)});
          text("RESOLVED: " + JSON.stringify(result));
        } catch (error) {
          text("CAUGHT: " + error.message);
        }
      `,
      });

      expect(exec.status).toBe('success');
      const output = JSON.stringify(exec.response.responseParts);
      expect.soft(output).toContain(`CAUGHT: ${message}`);
      expect.soft(output).not.toContain('RESOLVED:');
      const nested = harness.updates.find(
        (call): call is CompletedToolCall =>
          call.request.name === 'monitor' &&
          (call.status === 'success' || call.status === 'error'),
      );
      expect(nested).toBeDefined();
      expectMonitorFailure(nested!, harness.messageBus, message);
      expect(monitors.getRunning()).toHaveLength(
        failure === 'capacity' ? MAX_CONCURRENT_MONITORS : 0,
      );
    },
    15_000,
  );
});
