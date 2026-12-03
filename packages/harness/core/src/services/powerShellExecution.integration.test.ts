/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, realpath, rm, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ShellExecutionService } from './shellExecutionService.js';
import {
  quotePowerShellSingleQuotedLiteral,
  _setPowerShellRuntimeForTest,
  _resetPowerShellRuntimeForTest,
} from '../utils/shell/powerShell.js';
import { getSecureSanitizationConfig } from './environmentSanitization.js';
import { createLocalBashTaskId } from '../tasks/task-id.js';
import * as windowsPaths from '../utils/windowsPaths.js';
import * as envprep from '../utils/envprep/index.js';
import { getCwd, setCwd, resetForTest } from '../utils/Shell.js';

// 【補足】このファイルの役割: 本物の PowerShell（pwsh）を起動して、ShellExecutionService
// （services/shellExecutionService.ts。Bash / PowerShell 共通のシェル実行基盤）と
// PowerShellTool（tools/powerShell.ts。モデルが呼ぶ PowerShell ツール）を端から端まで検証する統合テスト。
// 環境変数 CLI_TEST_PWSH_EXE に pwsh の実行ファイルパスが設定されているときだけ実行し、
// 無ければ describe.skipIf で全体をスキップする（CI の Windows ジョブ等で設定される想定）。
// 検証の主な観点:
//   - PowerShell 実行が Git Bash の準備状況に依存しないこと
//   - 標準出力/標準エラー/終了コード、日本語・絵文字などのマルチバイト文字が壊れないこと
//   - タイムアウト・キャンセル・作業ディレクトリ（cwd）の隔離・大量出力のファイル退避
//   - バックグラウンド実行時に、タスクレジストリ・SDK イベント・完了通知が同じタスク ID で結び付くこと
//   - 他エージェントのバックグラウンドタスクを勝手に止められないこと（所有権チェック）

const executable = process.env['CLI_TEST_PWSH_EXE'];
describe.skipIf(!executable)('PowerShell real shared execution', () => {
  let cwd: string;
  let originalCwd: string;
  // 【補足】テスト中に起動した実行 ID を記録し、afterEach で必ず kill する（プロセスの取り残し防止）。
  // beforeEach では一時ディレクトリを作り、シェルの現在ディレクトリ状態をリセットし、
  // PowerShell ランタイムをテスト用の実行ファイル（edition: 'core' = PowerShell 7 系）に固定する。
  const processes: number[] = [];
  beforeEach(async () => {
    cwd = await mkdtemp(path.join(os.tmpdir(), 'test-ps-exec-'));
    originalCwd = getCwd();
    resetForTest(originalCwd);
    _setPowerShellRuntimeForTest({ executable: executable!, edition: 'core' });
  });
  afterEach(async () => {
    for (const pid of processes.splice(0))
      await ShellExecutionService.kill(pid);
    setCwd(originalCwd);
    vi.restoreAllMocks();
    _resetPowerShellRuntimeForTest();
    await rm(cwd, { recursive: true, force: true });
  });
  // 【補足】ShellExecutionService.execute を共通の既定オプションで呼ぶヘルパー。
  // - Parameters<typeof fn>[4] は「execute の 5 番目の引数の型」を取り出す TypeScript の型演算
  // - sanitizationConfig: 環境変数から秘密情報を取り除く設定
  // - completionBehavior: 'silent' で完了通知をキューに積まない
  // - preventCwdChanges: true でコマンド内の cd がエージェントの作業ディレクトリに波及しないようにする
  // pid が無い（起動前に終了した）場合はエラーが無いことを確認しておく。
  async function start(
    command: string,
    options: Partial<Parameters<typeof ShellExecutionService.execute>[4]> = {},
    signal = new AbortController().signal,
  ) {
    const handle = await ShellExecutionService.execute(
      command,
      cwd,
      () => {},
      signal,
      {
        sanitizationConfig: getSecureSanitizationConfig(),
        shellType: 'powershell',
        taskId: createLocalBashTaskId(),
        sessionId: 'ps-integration',
        completionBehavior: 'silent',
        preserveStdoutAndStderr: true,
        preventCwdChanges: true,
        ...options,
      },
    );
    if (handle.pid === undefined)
      expect((await handle.result).error).toBeNull();
    if (handle.pid !== undefined) processes.push(handle.pid);
    return handle;
  }
  // 【補足】Windows では Bash ツール用に Git Bash の準備（envprep）を裏で行うが、PowerShell 実行は
  // その状態（未着手・準備中で永遠に終わらない・失敗・成功）に関係なく即座に動き、
  // findGitBashPath も呼ばないことを確認する。準備中の Promise を待ってハングするのを防ぐため。
  it.each(['idle', 'running', 'failed', 'succeeded'] as const)(
    'does not wait for or invoke Git Bash during PowerShell execution: %s',
    async (status) => {
      const state: envprep.GitBashPreparationState =
        status === 'running'
          ? { status, promise: new Promise(() => {}) }
          : status === 'failed'
            ? { status, lastError: 'EPERM' }
            : status === 'succeeded'
              ? { status, bashPath: 'C:/Git/bash.exe' }
              : { status };
      vi.spyOn(envprep, 'getGitBashPreparationState').mockReturnValue(state);
      const bash = vi
        .spyOn(windowsPaths, 'findGitBashPath')
        .mockRejectedValue(new Error('Git Bash unavailable'));
      const handle = await start('Write-Output independent');
      const result = await handle.result;
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('independent');
      expect(bash).not.toHaveBeenCalled();
    },
    10000,
  );
  // 【補足】stdout（中国語＋絵文字のマルチバイト文字）・stderr・終了コード 7 がそのまま得られること。
  it('preserves stdout, stderr and exit status through the shared service', async () => {
    const handle = await start(
      'Write-Output "中文😀"; [Console]::Error.WriteLine("diagnostic"); exit 7',
    );
    const result = await handle.result;
    expect(result).toMatchObject({ exitCode: 7, aborted: false });
    expect(result.stdout).toContain('中文😀');
    expect(result.stderr).toContain('diagnostic');
  }, 15000);
  // 【補足】PowerShellTool 経由の実行結果が JSON シリアライズ（JSON.stringify → parse）を経ても
  // 情報を失わないことを確認する（ツール結果はトランスクリプト保存や SDK 送信で JSON 化されるため）。
  // 成功・存在しないコマンド・構文エラー（ParserError）の 3 パターンで、isError・llmContent（モデルに渡す文）・
  // returnDisplay（画面表示）・data（構造化結果）が整合し、失敗時は警告ログが出ることを検証する。
  // context は必要最小限のメソッドだけ持つ偽物を as unknown as で型変換して渡している。
  // '$command' は it.each のオブジェクトのプロパティ値をテスト名に埋め込む書式。
  it.each([
    { command: 'Write-Output "中文😀"', expected: '中文😀', failure: false },
    {
      command: 'qwen_missing_command_for_validation',
      expected: 'qwen_missing_command_for_validation',
      failure: true,
    },
    { command: 'Write-Output (', expected: 'ParserError', failure: true },
  ])(
    'preserves real tool results through JSON serialization: $command',
    async ({ command, expected, failure }) => {
      const { PowerShellTool } = await import('../tools/powerShell.js');
      const { runLogger } = await import('../utils/runLogger.js');
      const log = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
      setCwd(cwd);
      const context = {
        config: { getSessionId: () => 'ps-tool-json' },
      } as unknown as import('../config/agent-loop-context.js').AgentLoopContext;
      const result = await new PowerShellTool(context, 'core').build({
        command,
      }).executeWithContext!({
        signal: new AbortController().signal,
        callId: 'ps-tool-json-call',
        agentLoopContext: context,
        internalExecutionOwner: {
          kind: 'workflow-agent',
          suppressMainSessionNotification: true,
          disableShellAutoBackground: true,
        },
        options: {
          setExecutionIdCallback: (pid: number) => processes.push(pid),
          shellExecutionConfig: {
            preventCwdChanges: true,
            sanitizationConfig: getSecureSanitizationConfig(),
          },
        },
      } as import('../tools/tool-types.js').ToolUseContext);
      const serialized = JSON.parse(JSON.stringify(result));
      expect(serialized.isError === true).toBe(failure);
      expect(serialized.data.isError === true).toBe(failure);
      expect(serialized.toolUseResult).toEqual(serialized.data);
      expect(serialized.llmContent).toContain(expected);
      expect(serialized.returnDisplay).toContain(expected);
      if (failure) {
        expect(serialized.data.stderr).toContain(expected);
        expect(log).toHaveBeenCalledWith(
          '[PowerShellTool] Execution failed',
          expect.objectContaining({
            toolUseId: 'ps-tool-json-call',
            edition: 'core',
            phase: 'execution',
          }),
        );
      } else {
        expect(serialized.data.stdout).toContain(expected);
        expect(serialized.data.exitCode).toBe(0);
      }
    },
    15000,
  );
  // 【補足】ツールの終了理由（タイムアウト／ユーザーキャンセル）が結果に正しく残ること。
  // - timeout: 1 秒でタイムアウト → data.timedOut=true、'Command timed out'
  // - cancelled: 実行 ID が通知された瞬間に AbortController.abort() → '[Command was interrupted]'
  // どちらも自動バックグラウンド化はしない（disableShellAutoBackground）ので backgroundTaskId は無く、
  // プロセスは停止済みであることも確認する。
  it.each(['timeout', 'cancelled'] as const)(
    'preserves the real tool termination reason: %s',
    async (phase) => {
      const { PowerShellTool } = await import('../tools/powerShell.js');
      const { runLogger } = await import('../utils/runLogger.js');
      const log = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
      const controller = new AbortController();
      setCwd(cwd);
      const context = {
        config: { getSessionId: () => 'ps-termination' },
      } as unknown as import('../config/agent-loop-context.js').AgentLoopContext;
      const result = await new PowerShellTool(context, 'core').build({
        command: 'Start-Sleep -Seconds 30',
        timeout: phase === 'timeout' ? 1000 : 10000,
      }).executeWithContext!({
        signal: controller.signal,
        callId: 'ps-termination-call',
        agentLoopContext: context,
        internalExecutionOwner: {
          kind: 'workflow-agent',
          suppressMainSessionNotification: true,
          disableShellAutoBackground: true,
        },
        options: {
          setExecutionIdCallback: (pid: number) => {
            processes.push(pid);
            if (phase === 'cancelled') controller.abort('cancel');
          },
          shellExecutionConfig: {
            preventCwdChanges: true,
            sanitizationConfig: getSecureSanitizationConfig(),
          },
        },
      } as import('../tools/tool-types.js').ToolUseContext);
      expect(result.isError).toBe(true);
      expect(result.data).toMatchObject({ isError: true });
      expect(result.data).not.toHaveProperty('backgroundTaskId');
      if (phase === 'timeout')
        expect(result.data).toHaveProperty('timedOut', true);
      else expect(result.data).not.toHaveProperty('timedOut');
      expect(result.llmContent).toContain(
        phase === 'timeout' ? 'Command timed out' : '[Command was interrupted]',
      );
      expect(log).toHaveBeenCalledWith(
        '[PowerShellTool] Execution failed',
        expect.objectContaining({ phase, toolUseId: 'ps-termination-call' }),
      );
      expect(ShellExecutionService.isActive(processes.at(-1)!)).toBe(false);
    },
    15000,
  );
  // 【補足】コマンド内の Set-Location（cd 相当）の影響範囲の確認。
  // preventCwdChanges=true ならエージェント側の cwd は元のまま、false なら移動先に追従する。
  // 空白・アポストロフィ・中国語を含むディレクトリ名で、引用符のエスケープ処理も同時に検証している。
  it.each([false, true])(
    'applies foreground cwd isolation (prevent changes: %s)',
    async (preventCwdChanges) => {
      const initialCwd = await realpath(cwd);
      const destination = path.join(initialCwd, "中文 space's");
      await mkdir(destination);
      setCwd(initialCwd);
      const handle = await start(
        `Set-Location -LiteralPath ${quotePowerShellSingleQuotedLiteral(destination)}; Write-Output changed`,
        { preventCwdChanges },
      );
      const result = await handle.result;
      expect(result.exitCode).toBe(0);
      expect(getCwd()).toBe(preventCwdChanges ? initialCwd : destination);
    },
    10000,
  );

  // 【補足】中断シグナル（AbortSignal）でフォアグラウンドの実プロセスを止められること。
  it('cancels a real foreground process', async () => {
    const controller = new AbortController();
    const handle = await start(
      'Start-Sleep -Seconds 30',
      {},
      controller.signal,
    );
    expect(handle.pid).toBeDefined();
    controller.abort();
    const result = await handle.result;
    expect(result.aborted).toBe(true);
    expect(ShellExecutionService.isActive(handle.pid!)).toBe(false);
  }, 15000);
  // 【補足】autoBackgroundOnTimeout: タイムアウトしたら殺さずにバックグラウンドへ移す。
  // 移した後もプロセスは生きており、それまでの出力（'before'）が出力ファイルに残っていることを確認する。
  it('moves a timed-out process to background without losing its output', async () => {
    const handle = await start('Write-Output before; Start-Sleep -Seconds 30', {
      absoluteTimeout: 1000,
      autoBackgroundOnTimeout: true,
    });
    const result = await handle.result;
    expect(result).toMatchObject({
      backgrounded: true,
      backgroundReason: 'timeout',
    });
    expect(ShellExecutionService.isActive(handle.pid!)).toBe(true);
    const output = ShellExecutionService.getOutputFilePath(handle.pid!);
    expect(output).toBeDefined();
    await vi.waitFor(
      async () => expect(await readFile(output!, 'utf8')).toContain('before'),
      { timeout: 3000, interval: 50 },
    );
    await ShellExecutionService.kill(handle.pid!);
  }, 15000);
  // 【補足】約 9MB の大量出力はメモリに抱えず出力ファイルへ退避（spill）し、
  // ファイルサイズが正確で末尾まで欠けずに読めることを確認する。
  it('spills large pipe output to a readable file', async () => {
    const handle = await start(
      "[Console]::Write('x' * 9000000); [Console]::Write('END-MARKER')",
    );
    const result = await handle.result;
    expect(result.exitCode).toBe(0);
    expect(result.outputFilePath).toBeDefined();
    try {
      expect((await stat(result.outputFilePath!)).size).toBe(9000010);
      expect(
        (await readFile(result.outputFilePath!, 'utf8')).endsWith('END-MARKER'),
      ).toBe(true);
    } finally {
      await rm(result.outputFilePath!, { force: true });
    }
  }, 20000);
  // 【補足】pwsh の実行ファイルが存在しない場合、ENOENT エラーで終わり、タスクレジストリや SDK イベントに
  // 「幽霊タスク（実体のないタスク）」が残らないことを確認する。バックグラウンド開始指定でも同様。
  // bridgeExecutionLifecycleToRegistry は ExecutionLifecycleService のイベントを TaskRegistry に橋渡しする仕組みで、
  // 戻り値の cleanup で解除する。
  it.each([false, true])(
    'reports a missing runtime without a ghost task (background: %s)',
    async (background) => {
      const { TaskRegistry } = await import('../tasks/task-registry.js');
      const { bridgeExecutionLifecycleToRegistry } = await import(
        '../tasks/execution-bridge.js'
      );
      const { drainSubagentSdkEvents, disposeSessionEventQueue } = await import(
        '../agents/subagent-sdk-events.js'
      );
      const registry = new TaskRegistry();
      const sessionId = 'ps-missing-runtime';
      const cleanup = bridgeExecutionLifecycleToRegistry(registry, {
        sessionId,
      });
      _setPowerShellRuntimeForTest({
        executable: path.join(cwd, 'missing-pwsh'),
        edition: 'core',
      });
      try {
        const handle = await ShellExecutionService.execute(
          'Write-Output unreachable',
          cwd,
          () => {},
          new AbortController().signal,
          {
            shellType: 'powershell',
            sanitizationConfig: getSecureSanitizationConfig(),
            taskId: createLocalBashTaskId(),
            sessionId,
            startInBackground: background ? { reason: 'model' } : undefined,
          },
        );
        const result = await handle.result;
        expect(result.error?.message).toContain('ENOENT');
        expect((result.error as NodeJS.ErrnoException)?.code).toBe('ENOENT');
        expect(result.backgrounded).not.toBe(true);
        expect(registry.all()).toEqual([]);
        expect(drainSubagentSdkEvents(sessionId, () => true)).toEqual([]);
      } finally {
        cleanup();
        disposeSessionEventQueue(sessionId);
      }
    },
    10000,
  );

  // 【補足】バックグラウンド化の経路（model: 最初からバックグラウンド開始／user: 実行中にユーザーが移動）に関係なく、
  // 1 つのタスク ID で以下がすべて結び付くことを確認する:
  //   1. 実行結果（backgrounded / backgroundReason）
  //   2. TaskRegistry のタスク（所有エージェント・toolUseId・running → completed、notified）
  //   3. SDK イベント（task_started / task_updated）
  //   4. メッセージキューの task-notification
  // 最後に完了後のタスクへ再度 background() を呼んでも、状態が壊れずタスクが増えないことも確認する。
  it.each(['model', 'user'] as const)(
    'uses one task identity for real background execution, registry and SDK completion: %s',
    async (reason) => {
      const { TaskRegistry } = await import('../tasks/task-registry.js');
      const { bridgeExecutionLifecycleToRegistry } = await import(
        '../tasks/execution-bridge.js'
      );
      const { drainSubagentSdkEvents, disposeSessionEventQueue } = await import(
        '../agents/subagent-sdk-events.js'
      );
      const { getCommandQueueSnapshot } = await import(
        './messageQueueManager.js'
      );
      const registry = new TaskRegistry();
      const sessionId = `ps-real-completion-${reason}`;
      const taskId = createLocalBashTaskId();
      const cleanup = bridgeExecutionLifecycleToRegistry(registry, {
        sessionId,
      });
      try {
        const handle = await start('Write-Output completed-output', {
          taskId,
          sessionId,
          taskKind: 'bash',
          ownerAgentId: 'agent-owner',
          toolUseId: 'ps-tool-call',
          completionBehavior: 'notify',
          startInBackground: reason === 'model' ? { reason } : undefined,
        });
        if (reason === 'user')
          ShellExecutionService.background(
            handle.pid!,
            sessionId,
            'Write-Output completed-output',
            'user',
            taskId,
          );
        expect(await handle.result).toMatchObject({
          backgrounded: true,
          backgroundReason: reason,
        });
        expect(registry.getByPublicId(taskId)).toMatchObject({
          publicId: taskId,
          ownerAgentId: 'agent-owner',
          toolUseId: 'ps-tool-call',
          sessionId,
          status: 'running',
        });
        expect(drainSubagentSdkEvents(sessionId, () => true)).toContainEqual(
          expect.objectContaining({
            subtype: 'task_started',
            task_id: taskId,
            tool_use_id: 'ps-tool-call',
            task_type: 'local_bash',
          }),
        );
        await vi.waitFor(
          () =>
            expect(registry.getByPublicId(taskId)).toMatchObject({
              status: 'completed',
              exitCode: 0,
              notified: true,
            }),
          { timeout: 5000 },
        );
        expect(registry.getByPublicId(taskId)).toMatchObject({
          output: expect.stringContaining('completed-output'),
        });
        expect(drainSubagentSdkEvents(sessionId, () => true)).toContainEqual(
          expect.objectContaining({
            subtype: 'task_updated',
            task_id: taskId,
            patch: expect.objectContaining({ status: 'completed' }),
          }),
        );
        expect(getCommandQueueSnapshot()).toContainEqual(
          expect.objectContaining({
            commandMode: 'task-notification',
            prompt: expect.stringContaining(taskId),
          }),
        );
        expect(ShellExecutionService.isActive(handle.pid!)).toBe(false);
        ShellExecutionService.background(
          handle.pid!,
          sessionId,
          'Write-Output completed-output',
          'user',
          taskId,
        );
        expect(registry.getByPublicId(taskId)).toMatchObject({
          status: 'completed',
          exitCode: 0,
        });
        expect(registry.all()).toHaveLength(1);
      } finally {
        cleanup();
        disposeSessionEventQueue(sessionId);
        const task = registry.getByPublicId(taskId);
        if (task?.type === 'local_bash' && task.outputPath)
          await rm(task.outputPath, { force: true });
      }
    },
    15000,
  );

  // 【補足】所有権の確認: 別エージェント（other-agent）からの stopTask は 'not_owner' で拒否されプロセスは生きたまま、
  // 所有者（agent-owner）からなら停止でき、タスクは 'killed' になる。
  it('enforces ownership when stopping a real PowerShell background task', async () => {
    const { TaskRegistry } = await import('../tasks/task-registry.js');
    const { bridgeExecutionLifecycleToRegistry } = await import(
      '../tasks/execution-bridge.js'
    );
    const { stopTask } = await import('../tasks/task-control.js');
    const { disposeSessionEventQueue } = await import(
      '../agents/subagent-sdk-events.js'
    );
    const registry = new TaskRegistry();
    const sessionId = 'ps-real-stop';
    const taskId = createLocalBashTaskId();
    const cleanup = bridgeExecutionLifecycleToRegistry(registry, { sessionId });
    try {
      const handle = await start('Start-Sleep -Seconds 30', {
        taskId,
        sessionId,
        ownerAgentId: 'agent-owner',
        taskKind: 'bash',
        startInBackground: { reason: 'model' },
      });
      await handle.result;
      await expect(
        stopTask({ registry, sessionId, taskId, callerAgentId: 'other-agent' }),
      ).rejects.toMatchObject({ code: 'not_owner' });
      expect(ShellExecutionService.isActive(handle.pid!)).toBe(true);
      await stopTask({
        registry,
        sessionId,
        taskId,
        callerAgentId: 'agent-owner',
      });
      expect(registry.getByPublicId(taskId)).toMatchObject({
        status: 'killed',
      });
      expect(ShellExecutionService.isActive(handle.pid!)).toBe(false);
    } finally {
      cleanup();
      disposeSessionEventQueue(sessionId);
      const task = registry.getByPublicId(taskId);
      if (task?.type === 'local_bash' && task.outputPath)
        await rm(task.outputPath, { force: true });
    }
  }, 15000);

  // 【補足】最初からバックグラウンドで開始し、同じ ShellExecutionService.kill で止められること。
  it('starts in background and can be stopped through the same service', async () => {
    const handle = await start('Start-Sleep -Seconds 30', {
      startInBackground: { reason: 'model' },
    });
    const result = await handle.result;
    expect(result).toMatchObject({
      backgrounded: true,
      backgroundReason: 'model',
      pid: handle.pid,
    });
    expect(ShellExecutionService.isActive(handle.pid!)).toBe(true);
    await ShellExecutionService.kill(handle.pid!);
    expect(ShellExecutionService.isActive(handle.pid!)).toBe(false);
  }, 15000);
});
