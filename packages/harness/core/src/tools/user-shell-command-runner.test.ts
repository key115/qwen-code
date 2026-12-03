/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: user-shell-command-runner.ts のテスト。
// ユーザーが CLI 上で「!」付きで直接打ったシェルコマンド（シェルモード）を実行する経路で、
// LLM のツール呼び出しと同じ登録済み Bash ツール / PowerShell ツールを再利用して実行する。
// 呼び出し元は packages/harness/cli/src/ui/hooks/useExecutionLifecycle.ts（runUserShellCommand /
// backgroundUserShellCommand）。ここでは以下を検証する:
//   - 実行結果（completed / cancelled）、表示用出力、モデル用出力の変換
//   - ユーザー自身の操作なので権限確認（checkPermissions）を通さないこと
//   - 実行 ID（PID 相当）や進捗の通知、巨大出力の扱い、出力上限超過、ツール未登録時の失敗
//   - バックグラウンド化が ShellExecutionService.background に委譲されること

// 【補足】vi.mock はファイル先頭へ巻き上げ（hoist）られて import より前に実行されるため、
// その中で使うモック関数は vi.hoisted() で同じく先に作っておく必要がある。
// ShellExecutionService（実際にプロセスを起動するサービス）を丸ごと差し替え、本物のシェルを起動しない。
const mockBackground = vi.hoisted(() => vi.fn());
vi.mock('../services/shellExecutionService.js', () => ({
  ShellExecutionService: {
    background: mockBackground,
    execute: vi.fn(),
    getOutputFilePath: vi.fn(),
  },
}));

import type { Config } from '../config/config.js';
import type { ToolUseContext } from './tool-types.js';
import type { ToolInvocation, ToolResult } from './tools.js';
import { ShellTool, type ShellToolParams } from './shell.js';
import { PowerShellTool, type PowerShellToolParams } from './powerShell.js';
import { POWERSHELL_TOOL_NAME, SHELL_TOOL_NAME } from './tool-names.js';
import {
  backgroundUserShellCommand,
  runUserShellCommand,
} from './user-shell-command-runner.js';

// 【補足】最小限の Config モックを作るヘルパー。ツールレジストリは、渡された tool が
// PowerShellTool なら 'PowerShell'、ShellTool なら 'Bash' という名前で引かれたときだけ返す。
// tool に undefined を渡すと「ツール未登録」の状態を再現できる。
function createConfig(tool: unknown): Config {
  return {
    getToolRegistry: () => ({
      getKnownTool: (name: string) =>
        (name === 'PowerShell' && tool instanceof PowerShellTool) ||
        (name === 'Bash' && tool instanceof ShellTool)
          ? tool
          : undefined,
    }),
    getSessionId: () => 'session-123',
    getShellExecutionConfig: () => ({ shellType: 'bash' }),
  } as unknown as Config;
}

describe('runUserShellCommand', () => {
  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。配列の各要素で同じテストを実行し、
  // タイトル中の $display が要素の display に置き換わる。
  // PowerShell ツールの結果データから正しく結末を判定することを確認:
  //   1. 終了コード 1 でも returnCodeInterpretation（例: grep の「一致なし」）があれば 'completed' 扱い
  //   2. timedOut: true なら 'cancelled' 扱いで、timedOut フラグも保持
  // Object.create(PowerShellTool.prototype) はコンストラクタを通さずインスタンスを作る手法で、
  // instanceof 判定は通しつつ build だけ差し替えたスタブにするため。
  it.each([
    {
      data: {
        stdout: '',
        stderr: '',
        interrupted: false,
        exitCode: 1,
        returnCodeInterpretation: 'No matches found',
      },
      kind: 'completed',
      display: 'No matches found',
    },
    {
      data: {
        stdout: '',
        stderr: 'Command timed out',
        interrupted: false,
        timedOut: true,
        isError: true,
      },
      kind: 'cancelled',
      display: 'Command timed out',
    },
  ])(
    'preserves PowerShell outcome semantics: $display',
    async ({ data, kind, display }) => {
      const tool = Object.create(PowerShellTool.prototype) as PowerShellTool;
      Object.assign(tool, {
        build: () => ({ executeWithContext: async () => ({ data }) }),
      });
      const result = await runUserShellCommand({
        config: createConfig(tool),
        command: 'command',
        callId: 'review',
        signal: new AbortController().signal,
      });
      expect(result.kind).toBe(kind);
      expect(result.displayOutput).toContain(display);
      expect(result.modelOutput.stderr).toBe(data.stderr);
      if (result.kind === 'cancelled') expect(result.timedOut).toBe(true);
    },
  );
  // 【補足】開始前に既に中断（abort）済みのシグナルを渡すと、実行せずに 'cancelled'（タイムアウトではない）を返すこと。
  // `{} as never` は Config を使わない前提でのダミー引数。
  it('preserves cancellation before PowerShell starts', async () => {
    const tool = new PowerShellTool({} as never, 'core');
    const controller = new AbortController();
    controller.abort();
    const result = await runUserShellCommand({
      config: createConfig(tool),
      command: 'Write-Output hello',
      callId: 'review',
      signal: controller.signal,
    });
    expect(result).toMatchObject({ kind: 'cancelled', timedOut: false });
  });
  // 【補足】各テスト前にモックの呼び出し履歴をクリアし、テスト間の干渉を防ぐ。
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】Bash ツールを直接呼び出す基本ケース。以下をまとめて確認する:
  //   1. build() に { command } が渡り、executeWithContext が 1 回だけ呼ばれる
  //   2. checkPermissions は呼ばれない（ユーザーが自分で打ったコマンドなので承認ダイアログ不要）
  //   3. コンテキストに invocationOrigin: 'user-shell' が付き、shellExecutionConfig に pager: 'cat'
  //      （less 等の対話ページャで止まらないように）と originalCommand が入る
  //   4. ツールが通知した実行 ID・進捗（isShellLiveOutput 形式）が onExecutionId / onProgress に中継される
  //   5. ツールの llmContent / returnDisplay は無視し、data（構造化結果）から結果を組み立てる
  it('directly invokes the registered Bash Tool with user-shell context', async () => {
    let receivedContext: ToolUseContext | undefined;
    const executeWithContext = vi.fn(async (ctx: ToolUseContext) => {
      receivedContext = ctx;
      ctx.options?.setExecutionIdCallback?.(4242);
      ctx.updateOutput?.({
        isShellLiveOutput: true,
        output: 'running',
        totalLines: 12,
        totalBytes: 345,
      });
      return {
        llmContent: 'ignored by shell mode',
        returnDisplay: 'ignored by shell mode',
        data: {
          kind: 'completed',
          stdout: 'done',
          stderr: '',
          exitCode: 0,
          signal: null,
          totalLines: 12,
          totalBytes: 345,
        },
      } satisfies ToolResult;
    });
    const invocation = {
      executeWithContext,
    } as unknown as ToolInvocation<ShellToolParams, ToolResult>;
    const tool = Object.create(ShellTool.prototype) as ShellTool;
    const checkPermissions = vi.fn();
    Object.assign(tool, {
      build: vi.fn(() => invocation),
      checkPermissions,
    });
    const onExecutionId = vi.fn();
    const onProgress = vi.fn();
    const controller = new AbortController();

    const outcome = await runUserShellCommand({
      config: createConfig(tool),
      command: 'echo done',
      signal: controller.signal,
      callId: 'shell-call',
      onExecutionId,
      onProgress,
    });

    expect(tool.build).toHaveBeenCalledWith({ command: 'echo done' });
    expect(executeWithContext).toHaveBeenCalledOnce();
    expect(checkPermissions).not.toHaveBeenCalled();
    expect(receivedContext).toMatchObject({
      signal: controller.signal,
      callId: 'shell-call',
      sessionId: 'session-123',
      invocationOrigin: 'user-shell',
    });
    expect(receivedContext?.options?.shellExecutionConfig).toMatchObject({
      shellType: 'bash',
      sessionId: 'session-123',
      pager: 'cat',
      originalCommand: 'echo done',
    });
    expect(onExecutionId).toHaveBeenCalledWith(4242);
    expect(onProgress).toHaveBeenCalledWith({
      output: 'running',
      totalLines: 12,
      totalBytes: 345,
    });
    expect(outcome).toMatchObject({
      kind: 'completed',
      displayOutput: 'done',
      modelOutput: { stdout: 'done', stderr: '' },
      exitCode: 0,
      signal: null,
      progress: { totalLines: 12, totalBytes: 345 },
    });
  });

  // 【補足】レジストリに Bash が無く PowerShell がある環境（Windows 等）では PowerShell ツールを使い、
  // shellExecutionConfig.shellType が 'powershell' に設定されること。
  it('uses the registered PowerShell Tool when Bash is unavailable in this registry', async () => {
    let requestedToolName: string | undefined;
    let receivedContext: ToolUseContext | undefined;
    const executeWithContext = vi.fn(async (ctx: ToolUseContext) => {
      receivedContext = ctx;
      ctx.options?.setExecutionIdCallback?.(5150);
      return {
        llmContent: 'stdout:\ndone\nstderr:\n(empty)\nExit code: 0',
        returnDisplay: 'done',
        data: {
          stdout: 'done',
          stderr: '',
          interrupted: false,
          exitCode: 0,
          isImage: false,
          totalLines: 1,
          totalBytes: 4,
        },
      } satisfies ToolResult;
    });
    const invocation = {
      executeWithContext,
    } as unknown as ToolInvocation<PowerShellToolParams, ToolResult>;
    const tool = Object.create(PowerShellTool.prototype) as PowerShellTool;
    const checkPermissions = vi.fn();
    Object.assign(tool, {
      build: vi.fn(() => invocation),
      checkPermissions,
    });
    const config = {
      getToolRegistry: () => ({
        getKnownTool: (name: string) => {
          requestedToolName = name;
          return name === POWERSHELL_TOOL_NAME ? tool : undefined;
        },
      }),
      getSessionId: () => 'session-123',
      getShellExecutionConfig: () => ({}),
    } as unknown as Config;
    const onExecutionId = vi.fn();

    const outcome = await runUserShellCommand({
      config,
      command: 'Write-Output done',
      signal: new AbortController().signal,
      callId: 'powershell-call',
      onExecutionId,
    });

    expect(requestedToolName).toBe(POWERSHELL_TOOL_NAME);
    expect(tool.build).toHaveBeenCalledWith({
      command: 'Write-Output done',
    });
    expect(checkPermissions).not.toHaveBeenCalled();
    expect(receivedContext).toMatchObject({
      callId: 'powershell-call',
      invocationOrigin: 'user-shell',
      options: {
        shellExecutionConfig: { shellType: 'powershell' },
      },
    });
    expect(onExecutionId).toHaveBeenCalledWith(5150);
    expect(outcome).toMatchObject({
      kind: 'completed',
      displayOutput: 'done',
      modelOutput: { stdout: 'done', stderr: '' },
      exitCode: 0,
      signal: null,
      progress: { totalLines: 1, totalBytes: 4 },
    });
  });

  // 【補足】Bash が登録されていれば Bash ツール名でレジストリを引くこと。
  it('requests the Bash Tool when Bash is available in this registry', async () => {
    let requestedToolName: string | undefined;
    const tool = Object.create(ShellTool.prototype) as ShellTool;
    Object.assign(tool, {
      build: vi.fn(() => ({
        executeWithContext: vi.fn(async () => ({
          llmContent: 'done',
          returnDisplay: 'done',
          data: {
            kind: 'completed',
            stdout: 'done',
            stderr: '',
            exitCode: 0,
            signal: null,
          },
        })),
      })),
    });
    const config = {
      getToolRegistry: () => ({
        getKnownTool: (name: string) => {
          requestedToolName = name;
          return name === SHELL_TOOL_NAME ? tool : undefined;
        },
      }),
      getSessionId: () => 'session-123',
      getShellExecutionConfig: () => ({}),
    } as unknown as Config;

    await runUserShellCommand({
      config,
      command: 'echo done',
      signal: new AbortController().signal,
      callId: 'bash-call',
    });

    expect(requestedToolName).toBe(SHELL_TOOL_NAME);
  });

  // 【補足】実行 ID はコマンド完了を待たずに即座に通知されること。UI がその ID を使って
  // 実行中のコマンドをバックグラウンドへ移したり停止したりするため、完了後では遅い。
  // 手順: 1. 完了しない Promise（completion）を返すツールを用意 → 2. onExecutionId が呼ばれるのを
  // vi.waitFor で待つ → 3. その後に resolveResult で完了させ、結果が 'completed' になることを確認。
  // `let resolveResult!:` の `!` は「後で必ず代入される」と型チェッカーに伝える明確代入アサーション。
  it('reports the execution id before the command promise completes', async () => {
    let resolveResult!: (result: ToolResult) => void;
    const completion = new Promise<ToolResult>((resolve) => {
      resolveResult = resolve;
    });
    const executeWithContext = vi.fn(async (ctx: ToolUseContext) => {
      ctx.options?.setExecutionIdCallback?.(9876);
      return completion;
    });
    const tool = Object.create(ShellTool.prototype) as ShellTool;
    Object.assign(tool, {
      build: vi.fn(() => ({ executeWithContext })),
    });
    const onExecutionId = vi.fn();

    const runPromise = runUserShellCommand({
      config: createConfig(tool),
      command: 'sleep 30',
      signal: new AbortController().signal,
      callId: 'shell-call',
      onExecutionId,
    });

    await vi.waitFor(() => expect(onExecutionId).toHaveBeenCalledWith(9876));
    resolveResult({
      llmContent: 'done',
      returnDisplay: 'done',
      data: {
        kind: 'completed',
        stdout: 'done',
        stderr: '',
        exitCode: 0,
        signal: null,
      },
    });
    await expect(runPromise).resolves.toMatchObject({ kind: 'completed' });
  });

  // 【補足】出力が大きくファイルに退避された場合（persistedOutput あり）、共通フォーマッターで
  // 「Full output saved to: <パス>」＋プレビューの形にし、生の巨大出力は表示にもモデルにも渡さないこと。
  // 表示用とモデル用で同じ文字列になることも確認（コンテキストウィンドウの浪費防止）。
  it('uses the shared persisted-output formatter for display and model context', async () => {
    const rawInlineOutput = 'x'.repeat(30_000);
    const executeWithContext = vi.fn(async () => ({
      llmContent: 'ignored',
      returnDisplay: 'ignored',
      data: {
        kind: 'completed',
        stdout: rawInlineOutput,
        stderr: '',
        exitCode: 0,
        signal: null,
        persistedOutput: {
          path: '/tmp/tool-outputs/session/output.txt',
          originalSizeBytes: 40_000,
          savedSizeBytes: 40_000,
          truncated: false,
          preview: 'preview line',
        },
      },
    }));
    const tool = Object.create(ShellTool.prototype) as ShellTool;
    Object.assign(tool, {
      build: vi.fn(() => ({ executeWithContext })),
    });

    const outcome = await runUserShellCommand({
      config: createConfig(tool),
      command: 'large-output',
      signal: new AbortController().signal,
      callId: 'shell-call',
    });

    expect(outcome.displayOutput).toContain('Full output saved to:');
    expect(outcome.displayOutput).toContain(
      '/tmp/tool-outputs/session/output.txt',
    );
    expect(outcome.displayOutput).toContain('preview line');
    expect(outcome.displayOutput).not.toContain(rawInlineOutput);
    expect(outcome.modelOutput.stdout).toBe(outcome.displayOutput);
  });

  // 【補足】出力ファイルが上限（5GB）を超えて強制終了された場合、単なる「キャンセル」ではなく
  // 上限超過が理由だと分かるメッセージを表示とモデル用 stderr の両方に含めること。
  it('reports output-cap termination instead of a generic cancellation', async () => {
    const executeWithContext = vi.fn(async () => ({
      llmContent: 'ignored',
      returnDisplay: 'ignored',
      data: {
        kind: 'cancelled',
        stdout: 'partial output',
        stderr: '',
        timedOut: false,
        outputLimitExceeded: true,
      },
    }));
    const tool = Object.create(ShellTool.prototype) as ShellTool;
    Object.assign(tool, {
      build: vi.fn(() => ({ executeWithContext })),
    });

    const outcome = await runUserShellCommand({
      config: createConfig(tool),
      command: 'noisy-command',
      signal: new AbortController().signal,
      callId: 'shell-call',
    });

    expect(outcome).toMatchObject({
      kind: 'cancelled',
      displayOutput: expect.stringContaining('output file exceeded 5GB'),
      modelOutput: {
        stderr: expect.stringContaining('output file exceeded 5GB'),
      },
    });
  });

  // 【補足】ツールが未登録なら別の手段で実行したりせず、例外で失敗させる（fail closed: 安全側に倒す）。
  it('fails closed when the registered tool is unavailable', async () => {
    await expect(
      runUserShellCommand({
        config: createConfig(undefined),
        command: 'echo nope',
        signal: new AbortController().signal,
        callId: 'shell-call',
      }),
    ).rejects.toThrow('Registered Bash tool is unavailable.');
  });

  // 【補足】バックグラウンド化は ShellExecutionService.background に (実行 ID, セッション ID, コマンド, 'user') で委譲されること。
  // 'user' は起動元がユーザーであることを示す区分。
  it('backgrounds through the shared shell execution service', () => {
    backgroundUserShellCommand(42, 'session-id', 'sleep 30');
    expect(mockBackground).toHaveBeenCalledWith(
      42,
      'session-id',
      'sleep 30',
      'user',
    );
  });
});
