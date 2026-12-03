/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentLoopContext } from '../config/agent-loop-context.js';
import { PowerShellTool } from './powerShell.js';

// 【補足】このファイルの役割: PowerShell ツール（tools/powerShell.ts の PowerShellTool）のテスト。
// Windows 環境などで LLM が PowerShell コマンドを実行するためのツールで、Bash ツールと同じく
// ShellExecutionService 経由でプロセスを起動する。公開するかどうかは powerShellFeatureGate.ts が決める。
// describe ごとの検証内容:
//   1. 長いフォアグラウンド sleep の禁止ポリシー（Monitor ツールの利用へ誘導する）
//   2. ツールの公開スキーマと引数検証（制御文字・timeout）、エディション別の説明文
//   3. 終了コードの解釈（PowerShell の構文解析 AST を使わずに判定できること）
//   4. 実際の pwsh を使う承認ダイアログ用データ（環境変数 CLI_TEST_PWSH_EXE があるときだけ実行）
//   5. タスクのライフサイクル（中断・起動失敗・バックグラウンド実行時の識別情報の受け渡し）
// 'core' は PowerShell 7+（pwsh、クロスプラットフォーム版）、'desktop' は Windows PowerShell 5.1 を表す。
// 多くのテストでは ShellExecutionService.execute を spy で差し替え、実プロセスは起動しない。

// 【補足】LLM が「Start-Sleep 30」のように前景で長く待つと、その間エージェントが固まりトークンも
// 無駄になる。Bash と Monitor の両ツールが有効なら、25 秒以上の sleep を拒否して
// Monitor ツールか run_in_background を使うようエラーメッセージで誘導する。
// ただし以下では拒否しない: 25 秒未満 / Monitor が無い / バックグラウンド実行 /
// ワークフロー内部実行（自動バックグラウンド化が無効）/ ユーザー自身が打ったコマンド（user-shell）。
// execute が「execution reached」で reject するようにしておき、
// 「拒否された＝execute に到達しない」「許可された＝execute に到達して reject」で判定している。
// $command などはケースオブジェクトのプロパティ値をテスト名に埋め込む書式。
describe('PowerShell foreground sleep policy', () => {
  afterEach(() => vi.restoreAllMocks());
  it.each([
    { command: 'Start-Sleep 25', tools: ['Bash', 'Monitor'], blocked: true },
    {
      command: 'sleep -Seconds 30; Write-Output done',
      tools: ['Bash', 'Monitor'],
      blocked: true,
    },
    { command: 'Start-Sleep 24', tools: ['Bash', 'Monitor'], blocked: false },
    { command: 'Start-Sleep 30', tools: ['PowerShell'], blocked: false },
    { command: 'Start-Sleep 30', tools: ['Bash'], blocked: false },
    {
      command: 'Start-Sleep 30',
      tools: ['Bash', 'Monitor'],
      background: true,
      blocked: false,
    },
    {
      command: 'Start-Sleep 30',
      tools: ['Bash', 'Monitor'],
      suppressed: true,
      blocked: false,
    },
    {
      command: 'Start-Sleep 30',
      tools: ['Bash', 'Monitor'],
      user: true,
      blocked: false,
    },
  ])(
    'uses caller capabilities and execution policy: $command / $tools / $blocked',
    async (row) => {
      const { ShellExecutionService } = await import(
        '../services/shellExecutionService.js'
      );
      const execute = vi
        .spyOn(ShellExecutionService, 'execute')
        .mockRejectedValue(new Error('execution reached'));
      // 【補足】root はツール生成時のコンテキスト、caller は実行時に渡す呼び出し元エージェントの
      // コンテキスト。有効ツールの判定は caller 側の toolRegistry で行われることを確かめるため、
      // hasToolEnabled は caller にだけ持たせている（サブエージェントごとにツール構成が違うため）。
      const root = {
        config: { getSessionId: () => 'sleep-test' },
      } as unknown as AgentLoopContext;
      const caller = {
        ...root,
        toolRegistry: {
          hasToolEnabled: (name: string) => row.tools.includes(name),
        },
      } as unknown as AgentLoopContext;
      const result = new PowerShellTool(root, 'core').build({
        command: row.command,
        run_in_background: row.background,
      }).executeWithContext!({
        signal: new AbortController().signal,
        agentLoopContext: caller,
        invocationOrigin: row.user ? 'user-shell' : 'model',
        ...(row.suppressed
          ? {
              internalExecutionOwner: {
                kind: 'workflow-agent',
                suppressMainSessionNotification: true,
                disableShellAutoBackground: true,
              },
            }
          : {}),
      });
      if (row.blocked) {
        await expect(result).resolves.toMatchObject({
          isError: true,
          error: { type: 'invalid_tool_params' },
        });
        expect(execute).not.toHaveBeenCalled();
      } else await expect(result).rejects.toThrow('execution reached');
    },
  );
});

// 【補足】ツールの「契約」（LLM から見えるスキーマや引数検証の仕様）のテスト。
describe('PowerShellTool contract', () => {
  // 【補足】公開パラメータが Bash ツールと揃った 4 つだけで、未知のプロパティは受け付けない
  // （additionalProperties: false）ことを確認する。
  it('exposes only the aligned public parameters', () => {
    const tool = new PowerShellTool({} as AgentLoopContext, 'core');
    const schema = tool.getSchema().parametersJsonSchema as {
      additionalProperties: boolean;
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties)).toEqual([
      'command',
      'timeout',
      'description',
      'run_in_background',
    ]);
    expect(schema.required).toEqual(['command']);
  });

  // 【補足】NUL（U+0000）や単独の CR（U+000D）などの制御文字があると、承認ダイアログでは
  // 見えない部分が実行されてしまう恐れがあるため build 時に拒否する。一方、通常の改行や
  // Windows の改行 CRLF、ヒア文字列（@' ... '@ で囲む複数行文字列）は正当なので許可する。
  it('rejects control characters hidden by permission dialogs', () => {
    const tool = new PowerShellTool({} as AgentLoopContext, 'desktop');
    expect(() => tool.build({ command: 'Get-Item\u0000hidden' })).toThrow(
      'U+0000',
    );
    expect(() => tool.build({ command: 'Write-Output "a\nb"' })).not.toThrow();
  });

  it('accepts CRLF commands and here-strings but rejects lone carriage returns', () => {
    const tool = new PowerShellTool({} as AgentLoopContext, 'core');
    expect(() =>
      tool.build({ command: 'Write-Output one\r\nWrite-Output two' }),
    ).not.toThrow();
    expect(() =>
      tool.build({ command: "Write-Output @'\r\n中文\r\n'@" }),
    ).not.toThrow();
    expect(() =>
      tool.build({ command: 'Write-Output hidden\roverwrite' }),
    ).toThrow('U+000D');
  });

  it.each([NaN, Infinity, -Infinity, -1])(
    'rejects invalid timeout %s before execution',
    (timeout) => {
      const tool = new PowerShellTool({} as AgentLoopContext, 'core');
      expect(() =>
        tool.build({ command: 'Write-Output hello', timeout }),
      ).toThrow();
    },
  );

  // 【補足】ツール説明文（LLM へのプロンプトの一部）がエディションに応じて変わることの確認。
  // 7+ では && 演算子が使えるが、5.1 では使えず、ファイルの文字コードも BOM 付き UTF-8 が必要など
  // 構文・挙動が異なるため、モデルに正しい書き方を教える必要がある。
  it('uses edition-specific syntax guidance', () => {
    const core = new PowerShellTool({} as AgentLoopContext, 'core');
    const desktop = new PowerShellTool({} as AgentLoopContext, 'desktop');
    expect(core.description).toContain('PowerShell 7+');
    expect(core.description).toContain('&&');
    expect(desktop.description).toContain('Windows PowerShell 5.1');
    expect(desktop.description).toContain('UTF-8 with a BOM');
  });
});

// 【補足】interpretPowerShellExitStatus() の終了コード解釈テスト（Bash 版は shell-exit-status.test.ts）。
// 一部のホスト環境ではポリシーで PowerShell の構文解析（AST）が禁止されるため、解釈は AST なしの
// 文字列処理だけで行う必要がある。parsePowerShellCommand を「呼ばれたら失敗」にモックし、
// 一度も呼ばれないことも確認している。
// 表の各列: [コマンド, 終了コード, 出力, 期待する解釈（undefined ならエラー扱い）]。ポイント:
// - 最後に実行されるコマンドで判定する（; やパイプの後ろ、# 以降のコメントは除外）
// - where / fc / diff は .exe 付きのときだけ外部コマンドとみなす。PowerShell では拡張子なしの
//   where・fc・diff はそれぞれ Where-Object・Format-Custom・Compare-Object のエイリアスになるため
// - where.exe / fc.exe は出力が空の exit 1 は本当の失敗とみなす
// - robocopy は 0〜7 が成功系、msiexec の 3010 は「成功・再起動が必要」
// - シグナルで終了（15）なら常にエラー、exit 0 なら何も付けない
describe('PowerShell return-code classification without AST', () => {
  afterEach(() => vi.restoreAllMocks());
  it.each([
    ['rg absent file', 1, '', 'No matches found'],
    ['git diff', 1, '', 'Files differ'],
    ['git -C . diff --no-index --exit-code a b', 1, '', 'Files differ'],
    [
      "& 'C:\\Program Files\\Git\\git.exe' -c color.ui=false diff",
      1,
      '',
      'Files differ',
    ],
    ['where.exe missing', 1, 'missing', 'No matching files found'],
    ['fc.exe /b a b', 1, 'different', 'Files differ'],
    ['diff.exe a b', 1, 'different', 'Files differ'],
    ['where.exe missing', 1, '', undefined],
    ['fc.exe /b a missing', 2, 'missing', undefined],
    ['fc a b', 1, 'different', undefined],
    ['diff a b', 1, 'different', undefined],
    ['where x', 1, 'missing', undefined],
    ['Write-Output "x; y|z"; git diff # final comment', 1, '', 'Files differ'],
    ['unknown.exe; git diff', 1, '', 'Files differ'],
    ['rg x file; unknown.exe', 1, '', undefined],
    ['rg x file | unknown.exe', 1, '', undefined],
    ['& $program', 1, '', undefined],
    ['findstr absent file', 1, '', 'No matches found'],
    ['robocopy from to', 7, '', 'Copy completed without a copy failure.'],
    ['robocopy from to', 8, '', undefined],
    [
      'msiexec /i app.msi',
      3010,
      '',
      'The operation succeeded and a restart is required.',
    ],
    ['unknown.exe', 3010, '', undefined],
  ])(
    'interprets %s (%s) without invoking PowerShell analysis',
    async (command, code, output, interpretation) => {
      const parser = await import('./shell-permissions/powerShellParser.js');
      const parse = vi
        .spyOn(parser, 'parsePowerShellCommand')
        .mockRejectedValue(new Error('AST prohibited by host policy'));
      const { interpretPowerShellExitStatus } = await import('./powerShell.js');
      const result = await interpretPowerShellExitStatus(
        command,
        code,
        null,
        '',
        output,
      );
      expect(result).toEqual(
        interpretation
          ? { returnCodeInterpretation: interpretation }
          : { isError: true },
      );
      expect(await interpretPowerShellExitStatus(command, code, 15)).toEqual({
        isError: true,
      });
      expect(await interpretPowerShellExitStatus(command, 0, null)).toEqual({});
      expect(parse).not.toHaveBeenCalled();
    },
  );
});

// 【補足】実際の pwsh 実行ファイルで構文解析するテスト。CI などで環境変数 CLI_TEST_PWSH_EXE に
// pwsh のパスが設定されているときだけ実行される（describe.skipIf）。
// 承認ダイアログに出す内容（確認詳細）で、CRLF を含むヒア文字列と後続の Remove-Item が
// 省略されずに全文表示され、ルートコマンド（write-output と remove-item）が両方抽出されることを確認する。
// 危険な後続コマンドがダイアログで隠れると、ユーザーが気付かずに承認してしまうため。
describe.skipIf(!process.env['CLI_TEST_PWSH_EXE'])(
  'PowerShell approval payload',
  () => {
    it('retains the full CRLF here-string and trailing command for approval', async () => {
      const { buildConfirmationDetails } = await import(
        './confirmation-details-builder.js'
      );
      const { _setPowerShellRuntimeForTest, _resetPowerShellRuntimeForTest } =
        await import('../utils/shell/powerShell.js');
      const { _setPowerShellParserRunnerForTest } = await import(
        './shell-permissions/powerShellParser.js'
      );
      _setPowerShellRuntimeForTest({
        executable: process.env['CLI_TEST_PWSH_EXE']!,
        edition: 'core',
      });
      const command =
        "Write-Output @'\r\n中文; literal | content\r\n'@\r\nRemove-Item -LiteralPath example.txt";
      try {
        const tool = new PowerShellTool({} as AgentLoopContext, 'core');
        const details = await buildConfirmationDetails(
          tool,
          { command },
          'Review',
        );
        expect(details).toMatchObject({
          type: 'exec',
          title: command,
          command,
          commands: [command],
          isCompound: true,
        });
        if (details.type === 'exec')
          expect(
            details.rootCommands?.map((name) => name.toLowerCase()),
          ).toEqual(['write-output', 'remove-item']);
      } finally {
        _setPowerShellParserRunnerForTest();
        _resetPowerShellRuntimeForTest();
      }
    });
  },
);

// 【補足】Bash ツールと共通のタスク管理（中断・起動失敗・バックグラウンド化）の振る舞いのテスト。
// モジュールは await import() で動的に読み込み、spy を確実に同じモジュールインスタンスへ掛けている。
describe('PowerShell shared task lifecycle', () => {
  afterEach(() => vi.restoreAllMocks());
  // 【補足】ユーザーの中断（AbortController.abort）でプロセスを kill しようとして失敗した場合
  // （例: taskkill のアクセス拒否）でも、未処理の Promise 拒否（unhandled rejection）で
  // プロセス全体を落とさず、警告ログだけを残すことを確認する。
  // setExecutionIdCallback（プロセス ID 確定時に呼ばれる）の直後に queueMicrotask で abort して
  // 「実行開始直後の中断」を再現している。
  it('handles a failed interrupt kill without an unhandled rejection', async () => {
    const { ShellExecutionService } = await import(
      '../services/shellExecutionService.js'
    );
    const { runLogger } = await import('../utils/runLogger.js');
    const log = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    const kill = vi
      .spyOn(ShellExecutionService, 'kill')
      .mockRejectedValue(new Error('taskkill access denied'));
    vi.spyOn(ShellExecutionService, 'isActive').mockReturnValue(true);
    vi.spyOn(ShellExecutionService, 'execute').mockResolvedValue({
      pid: 12345,
      result: Promise.resolve({
        output: '',
        exitCode: null,
        signal: null,
        error: null,
        aborted: true,
        pid: 12345,
        executionMethod: 'child_process',
      }),
    });
    const controller = new AbortController();
    const context = {
      config: { getSessionId: () => 'session' },
    } as unknown as AgentLoopContext;
    await new PowerShellTool(context, 'core').build({
      command: 'Write-Output hello',
    }).executeWithContext!({
      signal: controller.signal,
      agentLoopContext: context,
      internalExecutionOwner: {
        kind: 'workflow-agent',
        suppressMainSessionNotification: true,
        disableShellAutoBackground: true,
      },
      options: {
        shellExecutionConfig: {
          preventCwdChanges: true,
          sanitizationConfig: {
            allowedEnvironmentVariables: [],
            blockedEnvironmentVariables: [],
            enableEnvironmentVariableRedaction: false,
          },
        },
        setExecutionIdCallback: () =>
          queueMicrotask(() => controller.abort('interrupt')),
      },
    });
    expect(kill).toHaveBeenCalledExactlyOnceWith(12345);
    expect(log).toHaveBeenCalledWith(
      '[PowerShellTool] Interrupt kill failed',
      { executionId: 12345, error: 'Error: taskkill access denied' },
    );
  });

  // 【補足】pwsh が見つからない（ENOENT）・実行権限がない（EACCES）などの起動失敗では stderr が空になる。
  // それでもエラー内容をモデル（llmContent）とユーザー（returnDisplay）の両方に伝えること、
  // ログには起動フェーズなどの診断情報を残しつつ、コマンド引数（機密を含み得る）は書かないことを確認する。
  it.each(['ENOENT', 'EACCES'])(
    'shows startup failure %s even when stderr is empty',
    async (code) => {
      const { ShellExecutionService } = await import(
        '../services/shellExecutionService.js'
      );
      const { runLogger } = await import('../utils/runLogger.js');
      const log = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
      vi.spyOn(ShellExecutionService, 'execute').mockResolvedValue({
        pid: undefined,
        result: Promise.resolve({
          output: '',
          stdout: '',
          stderr: '',
          exitCode: null,
          signal: null,
          error: Object.assign(new Error(`spawn pwsh ${code}`), { code }),
          aborted: false,
          pid: undefined,
          executionMethod: 'child_process',
        }),
      });
      const context = {
        config: { getSessionId: () => 'session' },
      } as unknown as AgentLoopContext;
      const result = await new PowerShellTool(context, 'core').build({
        command: 'Write-Output secret-argument',
      }).executeWithContext!({
        signal: new AbortController().signal,
        callId: 'call-startup',
        agentLoopContext: context,
        options: { shellExecutionConfig: { preventCwdChanges: true } },
      } as import('./tool-types.js').ToolUseContext);
      expect(result.isError).toBe(true);
      expect(result.llmContent).toContain(
        `PowerShell could not start: spawn pwsh ${code}`,
      );
      expect(result.returnDisplay).toContain(code);
      expect(result.data).toMatchObject({
        isError: true,
        stderr: expect.stringContaining(code),
      });
      expect(log).toHaveBeenCalledWith(
        '[PowerShellTool] Execution failed',
        expect.objectContaining({
          taskId: expect.stringMatching(/^b[a-z0-9]{8}$/),
          toolUseId: 'call-startup',
          edition: 'core',
          phase: 'startup',
          errorCode: code,
        }),
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain('secret-argument');
    },
  );
  // 【補足】run_in_background: true の実行で、起動前に execute へ渡す options に
  // タスク ID・所有エージェント・ツール呼び出し ID などが揃っていることを確認する。
  // バックグラウンド化は起動時に startInBackground で指示し、後から background() を呼ぶ方式ではない。
  // ワークフロー内部実行（suppress=true、自動バックグラウンド化が無効）の場合は前景実行になる。
  // 後でタスク通知を正しいエージェントへ届けるため、識別情報はプロセス起動前に確定している必要がある。
  it.each([false, true])(
    'passes ownership and stable task identity before spawning (background suppressed: %s)',
    async (suppress) => {
      const { ShellExecutionService } = await import(
        '../services/shellExecutionService.js'
      );
      const execute = vi
        .spyOn(ShellExecutionService, 'execute')
        .mockResolvedValue({
          pid: 12345,
          result: Promise.resolve({
            output: '',
            stdout: '',
            stderr: '',
            exitCode: 0,
            signal: null,
            error: null,
            aborted: false,
            pid: 12345,
            executionMethod: 'child_process',
            backgrounded: !suppress,
            backgroundReason: 'model',
          }),
        });
      vi.spyOn(ShellExecutionService, 'getOutputFilePath').mockReturnValue(
        '/tmp/task.output',
      );
      const background = vi.spyOn(ShellExecutionService, 'background');
      const context = {
        config: { getSessionId: () => 'session' },
      } as unknown as AgentLoopContext;
      const invocation = new PowerShellTool(context, 'core').build({
        command: 'Write-Output hello',
        description: 'Print hello',
        run_in_background: true,
      });
      const result = await invocation.executeWithContext!({
        signal: new AbortController().signal,
        agentId: 'worker',
        callId: 'call-1',
        sessionId: 'session',
        agentLoopContext: context,
        options: { shellExecutionConfig: { preventCwdChanges: true } },
        ...(suppress
          ? { internalExecutionOwner: { disableShellAutoBackground: true } }
          : {}),
      } as import('./tool-types.js').ToolUseContext);
      const options = execute.mock.calls[0][4]!;
      expect(options).toMatchObject({
        shellType: 'powershell',
        taskKind: 'bash',
        taskId: expect.stringMatching(/^b[a-z0-9]{8}$/),
        taskDescription: 'Print hello',
        ownerAgentId: 'worker',
        toolUseId: 'call-1',
        sessionId: 'session',
        preventCwdChanges: true,
      });
      expect(options.startInBackground).toEqual(
        suppress ? undefined : { reason: 'model' },
      );
      expect(options.autoBackgroundOnTimeout).toBe(false);
      expect(background).not.toHaveBeenCalled();
      if (!suppress) {
        expect(result.data).toMatchObject({
          backgroundTaskId: options.taskId,
          pid: 12345,
        });
        expect(result.llmContent).toContain(options.taskId!);
      }
    },
  );
});
