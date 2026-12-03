/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import type { Config } from '../config/config.js';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import { ShellExecutionService } from '../services/shellExecutionService.js';
import {
  _resetQueueForTest,
  getCommandQueueSnapshot,
} from '../services/messageQueueManager.js';
import { TaskRegistry } from '../tasks/task-registry.js';
import { ENV_REMOTE_WORKER } from '../config/brand.js';
import {
  applyMonitorRemoteTimeoutCap,
  MONITOR_DEFAULT_TIMEOUT_MS,
  MONITOR_REMOTE_MAX_TIMEOUT_MS,
  type MonitorToolParams,
  MonitorTool,
} from './monitor.js';

// 【補足】このファイルの役割: Monitor ツール（tools/monitor.ts の MonitorTool）のテスト。
// Monitor ツールは LLM が「ログを tail する」「サービスの起動を待つ」といった監視コマンドを
// バックグラウンドで起動するためのツールで、config/config.ts でツールレジストリに登録される。
// 動作の流れ:
//   1. ShellExecutionService.execute() でコマンドを起動し、ShellExecutionService.background() で
//      バックグラウンドタスク化する（ツール呼び出し自体はすぐ taskId を返して終わる）。
//   2. 標準出力の各行が「イベント」になり、services/monitorEventPipeline.ts が 200ms 単位でまとめて
//      <task-notification> 形式のプロンプトとしてメッセージキュー（messageQueueManager）に積む。
//      エージェントは次のターンでこの通知を受け取り、イベントに反応できる。
//   3. timeout_ms（既定 5 分）を過ぎると ExecutionLifecycleService.kill() で停止し、タイムアウト通知を出す。
//      persistent: true の場合は期限なしで動き続ける。
// テストでは実プロセスを起動しないよう execute / background / kill を spy で差し替え、
// execute に渡された options.onStdout を取り出して手動で呼ぶことで出力を再現する。
// また vi.useFakeTimers() で時間を偽装し、advanceTimersByTimeAsync で 200ms のバッチ窓や
// タイムアウトを瞬時に進めている。

describe('MonitorTool', () => {
  let config: Config;
  let executeSpy: MockInstance<typeof ShellExecutionService.execute>;
  let backgroundSpy: MockInstance<typeof ShellExecutionService.background>;
  let killSpy: MockInstance<typeof ExecutionLifecycleService.kill>;
  let executionOptions: Record<string, unknown>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.unstubAllEnvs();
    _resetQueueForTest();
    ExecutionLifecycleService.resetForTest();
    config = {
      getShellExecutionConfig: vi.fn(() => ({})),
      getSessionId: vi.fn(() => 'session-1'),
      getTargetDir: vi.fn(() => '/tmp'),
      sanitizationConfig: {},
      taskRegistry: new TaskRegistry(),
    } as unknown as Config;

    // 【補足】既定の execute モック: 渡された options（onStdout などのコールバックを含む）を保存し、
    // 決して完了しない Promise（new Promise(() => {})）を result として返す。
    // つまり「プロセスが動き続けている」状態を再現する。
    executeSpy = vi
      .spyOn(ShellExecutionService, 'execute')
      .mockImplementation(async (_command, _cwd, _output, _signal, options) => {
        executionOptions = options as unknown as Record<string, unknown>;
        return {
          pid: 4242,
          result: new Promise(() => {}),
        };
      });
    backgroundSpy = vi
      .spyOn(ShellExecutionService, 'background')
      .mockImplementation(() => {});
    killSpy = vi
      .spyOn(ExecutionLifecycleService, 'kill')
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    _resetQueueForTest();
  });

  // 【補足】正常系の全体確認:
  // - ツール結果（toolUseResult）が { taskId, timeoutMs, persistent } の形であること
  //   （taskId は "b" + 英数字 8 文字。【推測】b は background の意味）
  // - execute に taskKind: 'monitor'、呼び出し元エージェント ID、ツール呼び出し ID、
  //   customContext（呼び出し元から引き継ぐ任意の文脈情報）などが渡ること
  // - 出力 "ready" が 200ms 後に task-notification としてキューに積まれ、
  //   宛先エージェント（targetAgentId）や優先度 next が正しく設定されること
  it('starts a notification-backed monitor with the reference result shape', async () => {
    const tool = new MonitorTool(config);
    // @ts-expect-error createInvocation is protected by the declarative tool API.
    const invocation = tool.createInvocation({
      command: 'printf "ready\\n"',
      description: 'service readiness',
    });

    const customContext = Object.freeze({ tenant: 'alpha' });
    const result = await invocation.executeWithContext!({
      signal: new AbortController().signal,
      config,
      sessionId: 'session-1',
      callId: 'tool-1',
      agentId: 'agent-1',
      customContext,
    });

    expect(result.toolUseResult).toEqual({
      taskId: expect.stringMatching(/^b[a-z0-9]{8}$/),
      timeoutMs: MONITOR_DEFAULT_TIMEOUT_MS,
      persistent: false,
    });
    expect(executeSpy).toHaveBeenCalledWith(
      'printf "ready\\n"',
      expect.any(String),
      expect.any(Function),
      expect.any(AbortSignal),
      expect.objectContaining({
        taskKind: 'monitor',
        taskDescription: 'service readiness',
        ownerAgentId: 'agent-1',
        toolUseId: 'tool-1',
        customContext,
        persistOutputToFile: true,
        stdoutToFile: false,
      }),
    );
    expect(backgroundSpy).toHaveBeenCalledWith(
      4242,
      'session-1',
      'printf "ready\\n"',
      'model',
      expect.stringMatching(/^b[a-z0-9]{8}$/),
      true,
    );
    const onStdout = executionOptions['onStdout'] as (chunk: string) => void;
    onStdout('ready\n');
    await vi.advanceTimersByTimeAsync(200);
    const startResult = result.toolUseResult as {
      taskId: string;
      timeoutMs: number;
      persistent: boolean;
    };
    const queued = getCommandQueueSnapshot()[0];
    expect(queued?.prompt).toContain(
      `<task-id>${startResult.taskId}</task-id>`,
    );
    expect(getCommandQueueSnapshot()).toEqual([
      expect.objectContaining({
        commandMode: 'task-notification',
        priority: 'next',
        sessionId: 'session-1',
        targetAgentId: 'agent-1',
        customContext,
        prompt: expect.stringMatching(
          /<summary>Monitor event: "service readiness"<\/summary>\n<event>ready<\/event>/,
        ),
      }),
    ]);
  });

  // 【補足】バックグラウンド化すると execute の result Promise は「backgrounded: true」で即座に
  // 解決される。これは「プロセス終了」ではないので、その後に届いた出力も引き続き
  // イベントとして通知されなければならない（終了と誤解してパイプラインを閉じると監視が無言で止まる）。
  it('keeps delivering events after the lifecycle handle resolves as backgrounded', async () => {
    const backgroundedResult = {
      rawOutput: Buffer.from(''),
      output: '',
      exitCode: null,
      signal: null,
      error: null,
      aborted: false,
      pid: 4242,
      executionMethod: 'child_process' as const,
      backgrounded: true,
      backgroundReason: 'model' as const,
    };
    executeSpy.mockImplementationOnce(
      async (_command, _cwd, _output, _signal, options) => {
        executionOptions = options as unknown as Record<string, unknown>;
        return {
          pid: 4242,
          result: Promise.resolve(backgroundedResult),
        };
      },
    );
    const tool = new MonitorTool(config);
    // @ts-expect-error createInvocation is protected by the declarative tool API.
    const invocation = tool.createInvocation({
      command: 'tail -F /tmp/app.log',
      description: 'log watch',
      persistent: true,
    });

    await invocation.execute(new AbortController().signal);
    // Let the backgrounded lifecycle result settle before events arrive.
    // （イベントが届く前に、バックグラウンド化された result の後続処理を完了させる）
    // 【補足】await Promise.resolve() を挟むとマイクロタスクキューが 1 段進み、
    // result.then(...) に登録された処理が実行される。2 回なのは then の連鎖が 2 段あるため【推測】。
    await Promise.resolve();
    await Promise.resolve();

    const onStdout = executionOptions['onStdout'] as (chunk: string) => void;
    onStdout('late event\n');
    await vi.advanceTimersByTimeAsync(200);

    expect(getCommandQueueSnapshot()).toEqual([
      expect.objectContaining({
        commandMode: 'task-notification',
        prompt: expect.stringContaining('<event>late event</event>'),
      }),
    ]);
  });

  // 【補足】同様に、バックグラウンド化による result の解決で期限タイマーを解除してはいけない。
  // 解除してしまうと timeout_ms を指定した監視が永遠に動き続けてしまう。
  it('keeps the finite-monitor deadline armed after backgrounding resolves the handle', async () => {
    executeSpy.mockImplementationOnce(async () => ({
      pid: 4242,
      result: Promise.resolve({
        rawOutput: Buffer.from(''),
        output: '',
        exitCode: null,
        signal: null,
        error: null,
        aborted: false,
        pid: 4242,
        executionMethod: 'child_process' as const,
        backgrounded: true,
      }),
    }));
    const tool = new MonitorTool(config);
    // @ts-expect-error createInvocation is protected by the declarative tool API.
    const invocation = tool.createInvocation({
      command: 'watch-command',
      description: 'watch test',
      timeout_ms: 1_000,
    });
    await invocation.execute(new AbortController().signal);
    await Promise.resolve();
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(1_000);

    expect(killSpy).toHaveBeenCalledWith(4242);
    expect(getCommandQueueSnapshot().at(-1)?.prompt).toContain(
      '<event>[Monitor timed out — re-arm if needed.]</event>',
    );
  });

  // 【補足】バックグラウンド化後のプロセス終了は ShellExecutionService.onExit(pid, callback) で
  // 検知する。終了時には改行のない最後の行も 1 イベントとして送り出し（flush）、
  // それ以降に届いた出力は捨てることを確認する。
  it('closes the pipeline when the backgrounded process actually exits', async () => {
    const onExitSpy = vi.spyOn(ShellExecutionService, 'onExit');
    executeSpy.mockImplementationOnce(
      async (_command, _cwd, _output, _signal, options) => {
        executionOptions = options as unknown as Record<string, unknown>;
        return {
          pid: 4242,
          result: Promise.resolve({
            rawOutput: Buffer.from(''),
            output: '',
            exitCode: null,
            signal: null,
            error: null,
            aborted: false,
            pid: 4242,
            executionMethod: 'child_process' as const,
            backgrounded: true,
          }),
        };
      },
    );
    const tool = new MonitorTool(config);
    // @ts-expect-error createInvocation is protected by the declarative tool API.
    const invocation = tool.createInvocation({
      command: 'tail -F /tmp/app.log',
      description: 'log watch',
      persistent: true,
    });
    await invocation.execute(new AbortController().signal);
    await Promise.resolve();
    await Promise.resolve();

    expect(onExitSpy).toHaveBeenCalledWith(4242, expect.any(Function));
    const exitCallback = onExitSpy.mock.calls[0][1];
    const onStdout = executionOptions['onStdout'] as (chunk: string) => void;

    // Simulate the real process exiting: the final incomplete line flushes
    // and later chunks are dropped.
    //
    // 日本語
    // 実プロセスの終了を再現する: 改行で終わっていない最後の行は送り出され（flush）、
    // それ以降に届いた出力の断片（chunk）は破棄される。
    onStdout('final line');
    exitCallback(0);
    expect(
      getCommandQueueSnapshot().at(-1)?.prompt,
    ).toContain('<event>final line</event>');

    _resetQueueForTest();
    onStdout('after exit\n');
    await vi.advanceTimersByTimeAsync(200);
    expect(getCommandQueueSnapshot()).toEqual([]);
  });

  // 【補足】期限付き監視の基本動作: 期限到達でプロセスを kill し、エージェントに
  // 「タイムアウトした。必要なら再設定（re-arm）せよ」というイベントを通知する。
  it('emits the timeout event and stops a finite monitor', async () => {
    const tool = new MonitorTool(config);
    // @ts-expect-error createInvocation is protected by the declarative tool API.
    const invocation = tool.createInvocation({
      command: 'watch-command',
      description: 'watch test',
      timeout_ms: 1_000,
    });
    await invocation.execute(new AbortController().signal);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(killSpy).toHaveBeenCalledWith(4242);
    expect(getCommandQueueSnapshot().at(-1)?.prompt).toContain(
      '<event>[Monitor timed out — re-arm if needed.]</event>',
    );
  });

  // 【補足】コマンドが期限処理の登録より先に終了してしまう競合（race）のケース。
  // 期限タイマーが残っていると、終了済みの pid を後から kill したり、
  // 無意味なタイムアウト通知を出したりするため、タイマー数が 0 であることを確認する。
  it('clears the deadline when execution completed before cleanup was attached', async () => {
    executeSpy.mockResolvedValueOnce({
      pid: 4242,
      result: Promise.resolve({
        rawOutput: Buffer.from('done\n'),
        output: 'done\n',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 4242,
        executionMethod: 'child_process',
      }),
    });
    const tool = new MonitorTool(config);
    // @ts-expect-error createInvocation is protected by the declarative tool API.
    const invocation = tool.createInvocation({
      command: 'printf "done\\n"',
      description: 'short monitor',
      timeout_ms: 1_000,
    });

    await invocation.execute(new AbortController().signal);
    await Promise.resolve();

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(killSpy).not.toHaveBeenCalled();
    expect(getCommandQueueSnapshot()).toEqual([]);
  });

  // 【補足】起動処理中に出力が来てから例外になった場合、バッファ済みのイベントを破棄し、
  // 200ms 後の送出タイマーも残さないことを確認する（失敗したツール呼び出しから通知が漏れないように）。
  it('disposes buffered events when shell execution throws during startup', async () => {
    executeSpy.mockImplementationOnce(
      async (_command, _cwd, _output, _signal, options) => {
        options.onStdout?.('stale event\n');
        throw new Error('shell startup failed');
      },
    );
    const tool = new MonitorTool(config);
    // @ts-expect-error createInvocation is protected by the declarative tool API.
    const invocation = tool.createInvocation({
      command: 'watch-command',
      description: 'failed monitor',
    });

    await expect(
      invocation.execute(new AbortController().signal),
    ).rejects.toThrow('shell startup failed');

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(getCommandQueueSnapshot()).toEqual([]);
  });

  it('runs persistent monitors without a deadline', async () => {
    const tool = new MonitorTool(config);
    // @ts-expect-error createInvocation is protected by the declarative tool API.
    const invocation = tool.createInvocation({
      command: 'watch-command',
      description: 'watch test',
      timeout_ms: 1_000,
      persistent: true,
    });
    const result = await invocation.execute(new AbortController().signal);

    expect(result.toolUseResult).toEqual(
      expect.objectContaining({ timeoutMs: 0, persistent: true }),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(killSpy).not.toHaveBeenCalled();
  });

  // 【補足】リモートワーカー（クラウド上で動くヘッドレス実行。環境変数 ENV_REMOTE_WORKER で判定）では
  // 監視が無期限に残るとリソースを占有し続けるため、persistent を強制的に false にし、
  // 期限を MONITOR_REMOTE_MAX_TIMEOUT_MS（30 分）に制限する。
  it('forces the remote-worker deadline and disables persistence', () => {
    vi.stubEnv(ENV_REMOTE_WORKER, '1');

    expect(
      applyMonitorRemoteTimeoutCap({
        timeout_ms: 3_600_000,
        persistent: true,
      }),
    ).toEqual({
      timeout_ms: MONITOR_REMOTE_MAX_TIMEOUT_MS,
      persistent: false,
    });
  });

  // 【補足】引数検証（validateToolParamValues は protected なので型を偽ってアクセスする）:
  // - persistent: true なら timeout_ms は無視されるので上限超過でもエラーにしない
  // - 期限付きなら timeout_ms は 1 時間（3,600,000ms）以下
  // - コマンドに制御文字（\r など）があると承認ダイアログ上で一部が隠れ、ユーザーが
  //   実際とは違うコマンドを承認してしまう恐れがあるため拒否する（セキュリティ上の検証）
  it('applies the reference timeout and control-character validation', () => {
    const tool = new MonitorTool(config);
    const validate = (
      tool as unknown as {
        validateToolParamValues(params: MonitorToolParams): string | null;
      }
    ).validateToolParamValues.bind(tool);

    expect(
      validate({
        command: 'watch-command',
        description: '',
        timeout_ms: 3_600_001,
        persistent: true,
      }),
    ).toBeNull();
    expect(
      validate({
        command: 'watch-command',
        description: 'watch test',
        timeout_ms: 3_600_001,
      }),
    ).toBe('timeout_ms must be ≤ 3600000');
    expect(
      validate({
        command: 'printf "bad\rcommand"',
        description: 'watch test',
      }),
    ).toBe(
      'command contains control characters that would be hidden in the approval dialog',
    );
  });
});
