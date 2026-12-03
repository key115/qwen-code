/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { ConfirmationRequiredError, ShellProcessor } from './shellProcessor.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import type { CommandContext } from '../../ui/commands/types.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import os from 'node:os';
import { quote } from 'shell-quote';
import { createPartFromText } from '@google/genai';
import type { PromptPipelineContent } from './types.js';

// 【補足】このファイルの役割: ./shellProcessor.ts の ShellProcessor の単体テスト。
// ShellProcessor はカスタムコマンド本文の `!{...}` をシェルで実行して出力に置き換え、
// `{{args}}` / `$ARGUMENTS` をユーザー引数で置換するプロンプトプロセッサ。
// 検証の柱は次の 4 つ:
//   1. 権限チェック（checkCommandPermissions）と確認要求（ConfirmationRequiredError）、YOLO・ハード拒否・設定許可の優先順位
//   2. 実行結果のプロンプトへの埋め込み（終了コード・シグナル・中断の追記、起動失敗時の例外）
//   3. 文脈に応じた引数置換（!{} の外は生の値、中はシェルエスケープ済みの値）
//   4. `rm -rf` や `$(reboot)` のような危険な入力によるコマンドインジェクションを防ぐエスケープ
// 実際のシェルは起動せず、core の実行関数・権限チェック関数をすべてモックに差し替えている。

// Helper function to determine the expected escaped string based on the current OS,
// mirroring the logic in the actual `escapeShellArg` implementation.
//
// 日本語
// 現在の OS に応じて「期待されるエスケープ後の文字列」を求めるヘルパー。
// 実装側の `escapeShellArg` と同じロジックをなぞっている。
// 【補足】テストは Linux/macOS/Windows のどこでも走るため、期待値を OS ごとに切り替える必要がある。
// POSIX シェルでは shell-quote の quote()（例: `a b` → `'a b'`）、PowerShell は ' を '' に、cmd.exe は " を "" に二重化する。
function getExpectedEscapedArgForPlatform(arg: string): string {
  if (os.platform() === 'win32') {
    // Detect Git Bash / MSYS2 / MinTTY environments (same logic as getShellConfiguration)
    // 日本語
    // Git Bash / MSYS2 / MinTTY 環境を検出する（getShellConfiguration と同じロジック）。
    // 【補足】Windows 上でも Git Bash なら POSIX 形式のクォートになるため、環境変数 MSYSTEM や TERM で判定している。
    const msystem = process.env['MSYSTEM'];
    const term = process.env['TERM'] || '';
    const isGitBash =
      msystem?.startsWith('MINGW') ||
      msystem?.startsWith('MSYS') ||
      term.includes('msys') ||
      term.includes('cygwin');

    if (isGitBash) {
      return quote([arg]);
    }

    const comSpec = (process.env['ComSpec'] || 'cmd.exe').toLowerCase();
    const isPowerShell =
      comSpec.endsWith('powershell.exe') || comSpec.endsWith('pwsh.exe');

    if (isPowerShell) {
      return `'${arg.replace(/'/g, "''")}'`;
    } else {
      return `"${arg.replace(/"/g, '""')}"`;
    }
  } else {
    return quote([arg]);
  }
}

// Helper to create PromptPipelineContent
// 日本語
// PromptPipelineContent（プロンプトのパーツ配列）を作るヘルパー。
function createPromptPipelineContent(text: string): PromptPipelineContent {
  return [createPartFromText(text)];
}

// 【補足】モックの構成:
//   - mockCheckCommandPermissions: 権限チェック（core の checkCommandPermissions）の代役。テストごとに許可/拒否を切り替える。
//   - mockShellExecute: シェル実行結果を返す代役。{ result: Promise<実行結果> } という本物と同じ形を返す。
//   - runtimeShellMock: 実装が実際に呼ぶ executeRuntimeShell（サンドボックス考慮の実行関数）の代役。
//     beforeEach で「第 1 引数（config）を捨てて残りを mockShellExecute に渡す」よう設定しているため、
//     多くのテストは mockShellExecute の引数（コマンド, cwd, 出力コールバック, AbortSignal, PTY 使用有無, 実行設定）で検証できる。
// vi.hoisted() で作るのは、巻き上げられる vi.mock() のファクトリから参照するため。
const mockCheckCommandPermissions = vi.hoisted(() => vi.fn());
const mockShellExecute = vi.hoisted(() => vi.fn());

const runtimeShellMock = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core/sandbox/runtime-shell.js', () => ({
  executeRuntimeShell: runtimeShellMock,
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const original = await importOriginal<object>();
  return {
    ...original,
    checkCommandPermissions: mockCheckCommandPermissions,
    ShellExecutionService: {
      execute: mockShellExecute,
    },
  };
});

// 【補足】正常終了（終了コード 0・エラーなし・中断なし・シグナルなし）を表す既定の実行結果。各テストで一部だけ上書きして使う。
const SUCCESS_RESULT = {
  output: 'default shell output',
  exitCode: 0,
  error: null,
  aborted: false,
  signal: null,
};

describe('ShellProcessor', () => {
  let context: CommandContext;
  let mockConfig: Partial<Config>;

  // 【補足】各テストの前に、モックを初期化し「全コマンド許可・実行成功」の既定状態を作る。
  // Config は必要なメソッドだけを持つ Partial<Config>（全プロパティを省略可能にした型）で用意している。
  beforeEach(() => {
    vi.clearAllMocks();
    runtimeShellMock.mockImplementation((_runtime, ...args) =>
      mockShellExecute(...args),
    );

    mockConfig = {
      getTargetDir: vi.fn().mockReturnValue('/test/dir'),
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getShouldUseNodePtyShell: vi.fn().mockReturnValue(false),
      getShellExecutionConfig: vi.fn().mockReturnValue({}),
      getPermissionsAllow: vi.fn().mockReturnValue([]),
      // Default: no permission manager (tests that need one set it explicitly)
      // 日本語
      // 既定: PermissionManager なし（必要なテストでは個別に設定する）。
      getPermissionManager: vi.fn().mockReturnValue(null),
    };

    context = createMockCommandContext({
      invocation: {
        raw: '/cmd default args',
        name: 'cmd',
        args: 'default args',
      },
      services: {
        config: mockConfig as Config,
      },
      session: {
        sessionShellAllowlist: new Set(),
      },
    });

    mockShellExecute.mockReturnValue({
      result: Promise.resolve(SUCCESS_RESULT),
    });

    mockCheckCommandPermissions.mockReturnValue({
      allAllowed: true,
      disallowedCommands: [],
    });
  });

  // 【補足】YOLO モード（全自動承認）でも、実行は必ずサンドボックス対応の executeRuntimeShell 経由で行われ、
  // 第 1 引数に config（サンドボックス設定 read-only / network closed を持つ）が渡されることを確認する。
  // 自動承認だからといってサンドボックスを迂回しないことの保証。
  it('keeps YOLO prompt injections bound to the runtime sandbox', async () => {
    mockConfig.getShellExecutionSandbox = vi
      .fn()
      .mockReturnValue({ filesystem: 'read-only', network: 'closed' });
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
    mockCheckCommandPermissions.mockResolvedValue({
      allAllowed: false,
      disallowedCommands: ['touch forbidden'],
    });
    await new ShellProcessor('test-command').process(
      createPromptPipelineContent('!{touch forbidden}'),
      context,
    );
    expect(runtimeShellMock).toHaveBeenCalledWith(
      context.services.config,
      'touch forbidden',
      expect.any(String),
      expect.any(Function),
      expect.any(AbortSignal),
      false,
      expect.any(Object),
    );
  });

  // 【補足】Config が無いと権限チェックができないため、安全側に倒して例外で中止することを確認。
  it('should throw an error if config is missing', async () => {
    const processor = new ShellProcessor('test-command');
    const prompt: PromptPipelineContent = createPromptPipelineContent('!{ls}');
    const contextWithoutConfig = createMockCommandContext({
      services: {
        config: null,
      },
    });

    await expect(
      processor.process(prompt, contextWithoutConfig),
    ).rejects.toThrow(/Security configuration not loaded/);
  });

  // 【補足】`!{` が無いプロンプトはシェルを一切起動しない。
  it('should not change the prompt if no shell injections are present', async () => {
    const processor = new ShellProcessor('test-command');
    const prompt: PromptPipelineContent = createPromptPipelineContent(
      'This is a simple prompt with no injections.',
    );
    const result = await processor.process(prompt, context);
    expect(result).toEqual(prompt);
    expect(mockShellExecute).not.toHaveBeenCalled();
  });

  // 【補足】許可されたコマンドは、権限チェック → 実行 → 出力でプレースホルダーを置換、の順で処理されることを確認。
  it('should process a single valid shell injection if allowed', async () => {
    const processor = new ShellProcessor('test-command');
    const prompt: PromptPipelineContent = createPromptPipelineContent(
      'The current status is: !{git status}',
    );
    mockCheckCommandPermissions.mockReturnValue({
      allAllowed: true,
      disallowedCommands: [],
    });
    mockShellExecute.mockReturnValue({
      result: Promise.resolve({ ...SUCCESS_RESULT, output: 'On branch main' }),
    });

    const result = await processor.process(prompt, context);

    expect(mockCheckCommandPermissions).toHaveBeenCalledWith(
      'git status',
      expect.any(Object),
      context.session.sessionShellAllowlist,
    );
    expect(mockShellExecute).toHaveBeenCalledWith(
      'git status',
      expect.any(String),
      expect.any(Function),
      expect.any(Object),
      false,
      expect.any(Object),
    );
    expect(result).toEqual([{ text: 'The current status is: On branch main' }]);
  });

  // 【補足】複数の !{} が順に実行され、それぞれの出力が元の位置に埋め込まれることを確認。
  // mockReturnValueOnce は「1 回目の呼び出しだけこの値」を返す（呼び出し順に結果を変えられる）。
  it('should process multiple valid shell injections if all are allowed', async () => {
    const processor = new ShellProcessor('test-command');
    const prompt: PromptPipelineContent = createPromptPipelineContent(
      '!{git status} in !{pwd}',
    );
    mockCheckCommandPermissions.mockReturnValue({
      allAllowed: true,
      disallowedCommands: [],
    });

    mockShellExecute
      .mockReturnValueOnce({
        result: Promise.resolve({
          ...SUCCESS_RESULT,
          output: 'On branch main',
        }),
      })
      .mockReturnValueOnce({
        result: Promise.resolve({ ...SUCCESS_RESULT, output: '/usr/home' }),
      });

    const result = await processor.process(prompt, context);

    expect(mockCheckCommandPermissions).toHaveBeenCalledTimes(2);
    expect(mockShellExecute).toHaveBeenCalledTimes(2);
    expect(result).toEqual([{ text: 'On branch main in /usr/home' }]);
  });

  // 【補足】通常モード（DEFAULT）で許可されていないコマンドは実行せず、ConfirmationRequiredError を投げる。
  // この例外を UI 側が受けて、ユーザーに実行可否の確認ダイアログを出す。
  it('should throw ConfirmationRequiredError if a command is not allowed in default mode', async () => {
    const processor = new ShellProcessor('test-command');
    const prompt: PromptPipelineContent = createPromptPipelineContent(
      'Do something dangerous: !{rm -rf /}',
    );
    mockCheckCommandPermissions.mockReturnValue({
      allAllowed: false,
      disallowedCommands: ['rm -rf /'],
    });

    await expect(processor.process(prompt, context)).rejects.toThrow(
      ConfirmationRequiredError,
    );
  });

  // 【補足】設定（allowedTools 等）で明示的に許可されたコマンドは、確認なしで実行されることを確認。
  it('should NOT throw ConfirmationRequiredError when a command matches allowedTools', async () => {
    const processor = new ShellProcessor('test-command');
    const prompt: PromptPipelineContent = createPromptPipelineContent(
      'Do something dangerous: !{rm -rf /}',
    );
    mockCheckCommandPermissions.mockReturnValue({
      allAllowed: false,
      disallowedCommands: ['rm -rf /'],
    });
    // Simulate allowedTools being pre-merged into permissionsAllow by Config,
    //
    // 日本語
    // Config によって allowedTools が permissionsAllow にあらかじめ統合されている状況を再現し、
    // PermissionManager がこのコマンドに対して 'allow' を返すようにする。
    // so PermissionManager returns 'allow' for this command.
    (mockConfig.getPermissionManager as Mock).mockReturnValue({
      isCommandAllowed: (_cmd: string) => 'allow',
    });
    mockShellExecute.mockReturnValue({
      result: Promise.resolve({ ...SUCCESS_RESULT, output: 'deleted' }),
    });

    const result = await processor.process(prompt, context);

    expect(mockShellExecute).toHaveBeenCalledWith(
      'rm -rf /',
      expect.any(String),
      expect.any(Function),
      expect.any(Object),
      false,
      expect.any(Object),
    );
    expect(result).toEqual([{ text: 'Do something dangerous: deleted' }]);
  });

  // 【補足】YOLO モードではハード拒否以外の未許可コマンドを自動承認して実行することを確認。
  it('should NOT throw ConfirmationRequiredError if a command is not allowed but approval mode is YOLO', async () => {
    const processor = new ShellProcessor('test-command');
    const prompt: PromptPipelineContent = createPromptPipelineContent(
      'Do something dangerous: !{rm -rf /}',
    );
    mockCheckCommandPermissions.mockReturnValue({
      allAllowed: false,
      disallowedCommands: ['rm -rf /'],
    });
    // Override the approval mode for this test
    // 日本語
    // このテストでは承認モードを上書きする。
    (mockConfig.getApprovalMode as Mock).mockReturnValue(ApprovalMode.YOLO);
    mockShellExecute.mockReturnValue({
      result: Promise.resolve({ ...SUCCESS_RESULT, output: 'deleted' }),
    });

    const result = await processor.process(prompt, context);

    // It should proceed with execution
    // 日本語
    // 実行に進むはず。
    expect(mockShellExecute).toHaveBeenCalledWith(
      'rm -rf /',
      expect.any(String),
      expect.any(Function),
      expect.any(Object),
      false,
      expect.any(Object),
    );
    expect(result).toEqual([{ text: 'Do something dangerous: deleted' }]);
  });

  // 【補足】ハード拒否（設定の拒否ルール等）は YOLO モードでも覆らず、例外で中止されコマンドも実行されないことを確認。
  // YOLO の自動承認より安全ルールが優先される、という重要なセキュリティ保証。
  it('should still throw an error for a hard-denied command even in YOLO mode', async () => {
    const processor = new ShellProcessor('test-command');
    const prompt: PromptPipelineContent = createPromptPipelineContent(
      'Do something forbidden: !{reboot}',
    );
    mockCheckCommandPermissions.mockReturnValue({
      allAllowed: false,
      disallowedCommands: ['reboot'],
      isHardDenial: true, // This is the key difference （ここが他のテストとの決定的な違い）
      blockReason: 'System commands are blocked',
    });
    // Set approval mode to YOLO
    // 日本語
    // 承認モードを YOLO に設定する。
    (mockConfig.getApprovalMode as Mock).mockReturnValue(ApprovalMode.YOLO);

    await expect(processor.process(prompt, context)).rejects.toThrow(
      /Blocked command: "reboot". Reason: System commands are blocked/,
    );

    // Ensure it never tried to execute
    // 日本語
    // 一度も実行しようとしていないことを確認する。
    expect(mockShellExecute).not.toHaveBeenCalled();
  });

  // 【補足】ConfirmationRequiredError の commandsToConfirm に、確認が必要なコマンドが正しく入っていることを確認。
  // try/catch で例外オブジェクトを捕まえ、中身まで検証している。
  it('should throw ConfirmationRequiredError with the correct command', async () => {
    const processor = new ShellProcessor('test-command');
    const prompt: PromptPipelineContent = createPromptPipelineContent(
      'Do something dangerous: !{rm -rf /}',
    );
    mockCheckCommandPermissions.mockReturnValue({
      allAllowed: false,
      disallowedCommands: ['rm -rf /'],
    });

    try {
      await processor.process(prompt, context);
      // Fail if it doesn't throw
      // 日本語
      // 例外が投げられなかったらテストを失敗させる。
      // 【補足】`expect(true).toBe(false)` は必ず失敗する、到達してはいけない行の印。
      expect(true).toBe(false);
    } catch (e) {
      expect(e).toBeInstanceOf(ConfirmationRequiredError);
      if (e instanceof ConfirmationRequiredError) {
        expect(e.commandsToConfirm).toEqual(['rm -rf /']);
      }
    }

    expect(mockShellExecute).not.toHaveBeenCalled();
  });

  // 【補足】未許可コマンドが複数あれば、まとめて 1 回の確認要求にすべて列挙されることを確認。
  it('should throw ConfirmationRequiredError with multiple commands if multiple are disallowed', async () => {
    const processor = new ShellProcessor('test-command');
    const prompt: PromptPipelineContent = createPromptPipelineContent(
      '!{cmd1} and !{cmd2}',
    );
    mockCheckCommandPermissions.mockImplementation((cmd) => {
      if (cmd === 'cmd1') {
        return { allAllowed: false, disallowedCommands: ['cmd1'] };
      }
      if (cmd === 'cmd2') {
        return { allAllowed: false, disallowedCommands: ['cmd2'] };
      }
      return { allAllowed: true, disallowedCommands: [] };
    });

    try {
      await processor.process(prompt, context);
      // Fail if it doesn't throw
      // 日本語
      // 例外が投げられなかったらテストを失敗させる。
      expect(true).toBe(false);
    } catch (e) {
      expect(e).toBeInstanceOf(ConfirmationRequiredError);
      if (e instanceof ConfirmationRequiredError) {
        expect(e.commandsToConfirm).toEqual(['cmd1', 'cmd2']);
      }
    }
  });

  // 【補足】1 つでも確認待ちのコマンドがあれば、許可済みのコマンドも含めて何も実行しないことを確認。
  // 全件チェックしてから実行する設計なので、途中まで実行された中途半端な状態が生まれない。
  it('should not execute any commands if at least one requires confirmation', async () => {
    const processor = new ShellProcessor('test-command');
    const prompt: PromptPipelineContent = createPromptPipelineContent(
      'First: !{echo "hello"}, Second: !{rm -rf /}',
    );

    mockCheckCommandPermissions.mockImplementation((cmd) => {
      if (cmd.includes('rm')) {
        return { allAllowed: false, disallowedCommands: [cmd] };
      }
      return { allAllowed: true, disallowedCommands: [] };
    });

    await expect(processor.process(prompt, context)).rejects.toThrow(
      ConfirmationRequiredError,
    );

    // Ensure no commands were executed because the pipeline was halted.
    // 日本語
    // パイプラインが停止したので、コマンドは 1 つも実行されていないことを確認する。
    expect(mockShellExecute).not.toHaveBeenCalled();
  });

  // 【補足】許可済みと未許可が混在するとき、確認対象は未許可のもの（rm -rf /）だけであることを確認。
  it('should only request confirmation for disallowed commands in a mixed prompt', async () => {
    const processor = new ShellProcessor('test-command');
    const prompt: PromptPipelineContent = createPromptPipelineContent(
      'Allowed: !{ls -l}, Disallowed: !{rm -rf /}',
    );

    mockCheckCommandPermissions.mockImplementation((cmd) => ({
      allAllowed: !cmd.includes('rm'),
      disallowedCommands: cmd.includes('rm') ? [cmd] : [],
    }));

    try {
      await processor.process(prompt, context);
      expect.fail('Should have thrown ConfirmationRequiredError');
    } catch (e) {
      expect(e).toBeInstanceOf(ConfirmationRequiredError);
      if (e instanceof ConfirmationRequiredError) {
        expect(e.commandsToConfirm).toEqual(['rm -rf /']);
      }
    }
  });

  // 【補足】セッション中に「常に許可」されたコマンド（sessionShellAllowlist）が権限チェックに渡され、
  // 許可されれば確認なしで実行されることを確認。
  it('should execute all commands if they are on the session allowlist', async () => {
    const processor = new ShellProcessor('test-command');
    const prompt: PromptPipelineContent = createPromptPipelineContent(
      'Run !{cmd1} and !{cmd2}',
    );

    // Add commands to the session allowlist
    // 日本語
    // コマンドをセッションの許可リストに追加する。
    context.session.sessionShellAllowlist = new Set(['cmd1', 'cmd2']);

    // checkCommandPermissions should now pass for these
    // 日本語
    // これらのコマンドについては checkCommandPermissions が通るようになったはず。
    mockCheckCommandPermissions.mockReturnValue({
      allAllowed: true,
      disallowedCommands: [],
    });

    mockShellExecute
      .mockReturnValueOnce({
        result: Promise.resolve({ ...SUCCESS_RESULT, output: 'output1' }),
      })
      .mockReturnValueOnce({
        result: Promise.resolve({ ...SUCCESS_RESULT, output: 'output2' }),
      });

    const result = await processor.process(prompt, context);

    expect(mockCheckCommandPermissions).toHaveBeenCalledWith(
      'cmd1',
      expect.any(Object),
      context.session.sessionShellAllowlist,
    );
    expect(mockCheckCommandPermissions).toHaveBeenCalledWith(
      'cmd2',
      expect.any(Object),
      context.session.sessionShellAllowlist,
    );
    expect(mockShellExecute).toHaveBeenCalledTimes(2);
    expect(result).toEqual([{ text: 'Run output1 and output2' }]);
  });

  // 【補足】`!{ ls {{args}} -l }` の前後の空白が除去され、{{args}} はエスケープ済みの値に置き換わった
  // 最終コマンドが権限チェックと実行の両方に渡されることを確認。
  // `context.invocation!.args` の `!` は「null/undefined ではない」とコンパイラに伝える非 null アサーション。
  it('should trim whitespace from the command inside the injection before interpolation', async () => {
    const processor = new ShellProcessor('test-command');
    const prompt: PromptPipelineContent = createPromptPipelineContent(
      'Files: !{  ls {{args}} -l  }',
    );

    const rawArgs = context.invocation!.args;

    const expectedEscapedArgs = getExpectedEscapedArgForPlatform(rawArgs);

    const expectedCommand = `ls ${expectedEscapedArgs} -l`;

    mockCheckCommandPermissions.mockReturnValue({
      allAllowed: true,
      disallowedCommands: [],
    });
    mockShellExecute.mockReturnValue({
      result: Promise.resolve({ ...SUCCESS_RESULT, output: 'total 0' }),
    });

    await processor.process(prompt, context);

    expect(mockCheckCommandPermissions).toHaveBeenCalledWith(
      expectedCommand,
      expect.any(Object),
      context.session.sessionShellAllowlist,
    );
    expect(mockShellExecute).toHaveBeenCalledWith(
      expectedCommand,
      expect.any(String),
      expect.any(Function),
      expect.any(Object),
      false,
      expect.any(Object),
    );
  });

  // 【補足】`!{}` のように中身が空なら、権限チェックも実行もせず空文字に置き換える。
  it('should handle an empty command inside the injection gracefully (skips execution)', async () => {
    const processor = new ShellProcessor('test-command');
    const prompt: PromptPipelineContent =
      createPromptPipelineContent('This is weird: !{}');

    const result = await processor.process(prompt, context);

    expect(mockCheckCommandPermissions).not.toHaveBeenCalled();
    expect(mockShellExecute).not.toHaveBeenCalled();

    // It replaces !{} with an empty string.
    // 日本語
    // !{} は空文字列に置き換えられる。
    expect(result).toEqual([{ text: 'This is weird: ' }]);
  });

  // 【補足】コマンドが失敗・中断・シグナル終了したとき、その状況を LLM が読める形でプロンプトに追記することを検証するグループ。
  // 失敗を隠すと、LLM がエラー出力を正常な結果と誤解する恐れがあるため。
  describe('Error Reporting', () => {
    it('should append exit code and command name on failure', async () => {
      const processor = new ShellProcessor('test-command');
      const prompt: PromptPipelineContent =
        createPromptPipelineContent('!{cmd}');
      mockShellExecute.mockReturnValue({
        result: Promise.resolve({
          ...SUCCESS_RESULT,
          output: 'some error output',
          stderr: '',
          exitCode: 1,
        }),
      });

      const result = await processor.process(prompt, context);

      expect(result).toEqual([
        {
          text: "some error output\n[Shell command 'cmd' exited with code 1]",
        },
      ]);
    });

    it('should append signal info and command name if terminated by signal', async () => {
      const processor = new ShellProcessor('test-command');
      const prompt: PromptPipelineContent =
        createPromptPipelineContent('!{cmd}');
      mockShellExecute.mockReturnValue({
        result: Promise.resolve({
          ...SUCCESS_RESULT,
          output: 'output',
          stderr: '',
          exitCode: null,
          signal: 'SIGTERM',
        }),
      });

      const result = await processor.process(prompt, context);

      expect(result).toEqual([
        {
          text: "output\n[Shell command 'cmd' terminated by signal SIGTERM]",
        },
      ]);
    });

    // 【補足】PTY 実行ではシグナル値 0 が返ることがあるが、これは「シグナルで終了した」わけではないので追記しない。
    it('should not report PTY signal 0 as a termination', async () => {
      const processor = new ShellProcessor('test-command');
      const prompt: PromptPipelineContent =
        createPromptPipelineContent('!{cmd}');
      mockShellExecute.mockReturnValue({
        result: Promise.resolve({
          ...SUCCESS_RESULT,
          output: 'output',
          stderr: '',
          exitCode: 0,
          signal: 0,
        }),
      });

      const result = await processor.process(prompt, context);

      expect(result).toEqual([{ text: 'output' }]);
    });

    // 【補足】シェル自体が起動できない（spawn EACCES など）場合は、プロンプトに埋め込まず例外で中止することを確認。
    it('should throw a detailed error if the shell fails to spawn', async () => {
      const processor = new ShellProcessor('test-command');
      const prompt: PromptPipelineContent =
        createPromptPipelineContent('!{bad-command}');
      const spawnError = new Error('spawn EACCES');
      mockShellExecute.mockReturnValue({
        result: Promise.resolve({
          ...SUCCESS_RESULT,
          stdout: '',
          stderr: '',
          exitCode: null,
          error: spawnError,
          aborted: false,
        }),
      });

      await expect(processor.process(prompt, context)).rejects.toThrow(
        "Failed to start shell command in 'test-command': spawn EACCES. Command: bad-command",
      );
    });

    // 【補足】中断（aborted）時は error があっても例外にせず、途中までの出力＋中断した旨を追記して続行する。
    it('should report abort status with command name if aborted', async () => {
      const processor = new ShellProcessor('test-command');
      const prompt: PromptPipelineContent = createPromptPipelineContent(
        '!{long-running-command}',
      );
      const spawnError = new Error('Aborted');
      mockShellExecute.mockReturnValue({
        result: Promise.resolve({
          ...SUCCESS_RESULT,
          output: 'partial output',
          stderr: '',
          exitCode: null,
          error: spawnError,
          aborted: true, // Key difference （ここが決定的な違い）
        }),
      });

      const result = await processor.process(prompt, context);
      expect(result).toEqual([
        {
          text: "partial output\n[Shell command 'long-running-command' aborted]",
        },
      ]);
    });
  });

  // 【補足】{{args}} / $ARGUMENTS の文脈に応じた置換を検証するグループ。
  //   - !{} の外: 生の入力そのまま（LLM へのテキストなのでエスケープ不要）
  //   - !{} の中の {{args}}: シェルエスケープ済み（コマンドインジェクション対策）
  //   - !{} の中の $ARGUMENTS: 安全な値なら引用符なしの生の値、危険ならエスケープ済みにフォールバック
  describe('Context-Aware Argument Interpolation ({{args}})', () => {
    const rawArgs = 'user input';

    beforeEach(() => {
      // Update context for these tests to use specific arguments
      // 日本語
      // このグループのテストでは、特定の引数を使うようにコンテキストを更新する。
      context.invocation!.args = rawArgs;
    });

    // 【補足】JavaScript の String.replace では置換文字列中の `$$` `$&` `` $` `` `$'` が特殊パターンとして解釈される。
    // 引数にこれらが含まれても文字どおり残ること（実装が置換関数を使っていること）を確認する。
    // it.each は配列の各値で同じテストを繰り返す（JUnit の @ParameterizedTest に相当）。%s にその値が入る。
    it.each(['$$', '$&', '$`', "$'"])(
      'preserves literal %s in plain prompt arguments',
      async (token) => {
        const args = `before ${token} after`;
        context.invocation!.args = args;
        const result = await new ShellProcessor('test-command').process(
          createPromptPipelineContent('First {{args}}, then {{args}}.'),
          context,
        );
        expect(result).toEqual([{ text: `First ${args}, then ${args}.` }]);
        expect(mockShellExecute).not.toHaveBeenCalled();
      },
    );

    // 【補足】!{} の前後どちらのテキストでも、特殊パターンや `$ARGUMENTS` という文字列を含む引数が再解釈されないことを確認。
    it('preserves literal arguments on both sides of a shell injection', async () => {
      const args = "costs $$5, $&, $`, $' and $ARGUMENTS";
      context.invocation!.args = args;
      const result = await new ShellProcessor('test-command').process(
        createPromptPipelineContent(
          'Before {{args}} !{echo TEMPLATE} after {{args}}',
        ),
        context,
      );
      expect(result).toEqual([
        { text: `Before ${args} default shell output after ${args}` },
      ]);
      expect(mockShellExecute.mock.calls[0]?.[0]).toBe('echo TEMPLATE');
    });

    // 【補足】引数自体に `{{args}}` や `$ARGUMENTS` が含まれていても再展開（二重置換）されず、
    // 権限チェックされたコマンドと実行されたコマンドが完全に一致することを確認する。
    // 両者がずれると「チェック済みの安全なコマンド」と違うものが実行されてしまうため重要。
    it.each(['{{args}}', '$ARGUMENTS'])(
      'preserves replacement tokens in the checked and executed %s shell argument',
      async (placeholder) => {
        const args = "costs $$5, $&, $`, $' and $ARGUMENTS {{args}}";
        context.invocation!.args = args;
        await new ShellProcessor('test-command').process(
          createPromptPipelineContent(`!{printf %s ${placeholder}}`),
          context,
        );
        const expectedCommand = `printf %s ${getExpectedEscapedArgForPlatform(args)}`;
        expect(mockCheckCommandPermissions.mock.calls[0]?.[0]).toBe(
          expectedCommand,
        );
        expect(mockShellExecute.mock.calls[0]?.[0]).toBe(expectedCommand);
      },
    );

    // 【補足】安全な引数では、{{args}} はエスケープ済み、$ARGUMENTS は生の値に置換され、
    // どちらの場合も権限チェック対象と実行対象が同じ文字列であることを確認する。
    it.each([
      { placeholder: '{{args}}', raw: false },
      { placeholder: '$ARGUMENTS', raw: true },
    ])(
      'substitutes safe $placeholder arguments consistently for permissions and execution',
      async ({ placeholder, raw }) => {
        const args = 'foo bar';
        context.invocation!.args = args;
        await new ShellProcessor('test-command').process(
          createPromptPipelineContent(`!{printf %s ${placeholder}}`),
          context,
        );
        const expectedCommand = raw
          ? `printf %s ${args}`
          : `printf %s ${getExpectedEscapedArgForPlatform(args)}`;
        expect(mockCheckCommandPermissions.mock.calls[0]?.[0]).toBe(
          expectedCommand,
        );
        expect(mockShellExecute.mock.calls[0]?.[0]).toBe(expectedCommand);
      },
    );

    // 【補足】!{ が無ければシェル処理に入らず、単純な文字列置換だけで終える最適化経路を確認。
    it('should perform raw replacement if no shell injections are present (optimization path)', async () => {
      const processor = new ShellProcessor('test-command');
      const prompt: PromptPipelineContent = createPromptPipelineContent(
        'The user said: {{args}}',
      );

      const result = await processor.process(prompt, context);

      expect(result).toEqual([{ text: `The user said: ${rawArgs}` }]);
      expect(mockShellExecute).not.toHaveBeenCalled();
    });

    it('should perform raw replacement outside !{} blocks', async () => {
      const processor = new ShellProcessor('test-command');
      const prompt: PromptPipelineContent = createPromptPipelineContent(
        'Outside: {{args}}. Inside: !{echo "hello"}',
      );
      mockShellExecute.mockReturnValue({
        result: Promise.resolve({ ...SUCCESS_RESULT, output: 'hello' }),
      });

      const result = await processor.process(prompt, context);

      expect(result).toEqual([{ text: `Outside: ${rawArgs}. Inside: hello` }]);
    });

    // 【補足】!{} の中の {{args}} はシェルエスケープされる（例: `user input` → `'user input'`）。
    it('should perform escaped replacement inside !{} blocks', async () => {
      const processor = new ShellProcessor('test-command');
      const prompt: PromptPipelineContent = createPromptPipelineContent(
        'Command: !{grep {{args}} file.txt}',
      );
      mockShellExecute.mockReturnValue({
        result: Promise.resolve({ ...SUCCESS_RESULT, output: 'match found' }),
      });

      const result = await processor.process(prompt, context);

      const expectedEscapedArgs = getExpectedEscapedArgForPlatform(rawArgs);
      const expectedCommand = `grep ${expectedEscapedArgs} file.txt`;

      expect(mockShellExecute).toHaveBeenCalledWith(
        expectedCommand,
        expect.any(String),
        expect.any(Function),
        expect.any(Object),
        false,
        expect.any(Object),
      );

      expect(result).toEqual([{ text: 'Command: match found' }]);
    });

    it('should handle both raw (outside) and escaped (inside) injection simultaneously', async () => {
      const processor = new ShellProcessor('test-command');
      const prompt: PromptPipelineContent = createPromptPipelineContent(
        'User "({{args}})" requested search: !{search {{args}}}',
      );
      mockShellExecute.mockReturnValue({
        result: Promise.resolve({ ...SUCCESS_RESULT, output: 'results' }),
      });

      const result = await processor.process(prompt, context);

      const expectedEscapedArgs = getExpectedEscapedArgForPlatform(rawArgs);
      const expectedCommand = `search ${expectedEscapedArgs}`;
      expect(mockShellExecute).toHaveBeenCalledWith(
        expectedCommand,
        expect.any(String),
        expect.any(Function),
        expect.any(Object),
        false,
        expect.any(Object),
      );

      expect(result).toEqual([
        { text: `User "(${rawArgs})" requested search: results` },
      ]);
    });

    // 【補足】権限チェックは、テンプレートではなく引数を埋め込んだ最終コマンドに対して行われることを確認。
    // テンプレート `rm {{args}}` だけ見ても、実際に何が削除されるかは判断できないため。
    it('should perform security checks on the final, resolved (escaped) command', async () => {
      const processor = new ShellProcessor('test-command');
      const prompt: PromptPipelineContent =
        createPromptPipelineContent('!{rm {{args}}}');

      const expectedEscapedArgs = getExpectedEscapedArgForPlatform(rawArgs);
      const expectedResolvedCommand = `rm ${expectedEscapedArgs}`;
      mockCheckCommandPermissions.mockReturnValue({
        allAllowed: false,
        disallowedCommands: [expectedResolvedCommand],
        isHardDenial: false,
      });

      await expect(processor.process(prompt, context)).rejects.toThrow(
        ConfirmationRequiredError,
      );

      expect(mockCheckCommandPermissions).toHaveBeenCalledWith(
        expectedResolvedCommand,
        expect.any(Object),
        context.session.sessionShellAllowlist,
      );
    });

    // 【補足】ハード拒否時のエラーメッセージには、引数を埋め込んだ実際のコマンドが表示されることを確認。
    it('should report the resolved command if a hard denial occurs', async () => {
      const processor = new ShellProcessor('test-command');
      const prompt: PromptPipelineContent =
        createPromptPipelineContent('!{rm {{args}}}');
      const expectedEscapedArgs = getExpectedEscapedArgForPlatform(rawArgs);
      const expectedResolvedCommand = `rm ${expectedEscapedArgs}`;
      mockCheckCommandPermissions.mockReturnValue({
        allAllowed: false,
        disallowedCommands: [expectedResolvedCommand],
        isHardDenial: true,
        blockReason: 'It is forbidden.',
      });

      await expect(processor.process(prompt, context)).rejects.toThrow(
        `Blocked command: "${expectedResolvedCommand}". Reason: It is forbidden.`,
      );
    });
  });
  // 【補足】現実的な危険入力でもエスケープが正しく効くことを検証するグループ。
  describe('Real-World Escaping Scenarios', () => {
    it('should correctly handle multiline arguments', async () => {
      const processor = new ShellProcessor('test-command');
      const multilineArgs = 'first line\nsecond line';
      context.invocation!.args = multilineArgs;
      const prompt: PromptPipelineContent = createPromptPipelineContent(
        'Commit message: !{git commit -m {{args}}}',
      );

      const expectedEscapedArgs =
        getExpectedEscapedArgForPlatform(multilineArgs);
      const expectedCommand = `git commit -m ${expectedEscapedArgs}`;

      await processor.process(prompt, context);

      expect(mockShellExecute).toHaveBeenCalledWith(
        expectedCommand,
        expect.any(String),
        expect.any(Function),
        expect.any(Object),
        false,
        expect.any(Object),
      );
    });

    // 【補足】空白・引用符・コマンド置換（`` `reboot` `` / `$(reboot)`）・変数展開・コマンド連結（; や &&）など、
    // シェルが特別に解釈する入力が、すべて単なる文字列として echo に渡るようエスケープされることを確認する。
    // ここが崩れると、ユーザー引数経由で任意コマンドが実行される（コマンドインジェクション）脆弱性になる。
    it.each([
      { name: 'spaces', input: 'file with spaces.txt' },
      { name: 'double quotes', input: 'a "quoted" string' },
      { name: 'single quotes', input: "it's a string" },
      { name: 'command substitution (backticks)', input: '`reboot`' },
      { name: 'command substitution (dollar)', input: '$(reboot)' },
      { name: 'variable expansion', input: '$HOME' },
      { name: 'command chaining (semicolon)', input: 'a; reboot' },
      { name: 'command chaining (ampersand)', input: 'a && reboot' },
    ])('should safely escape args containing $name', async ({ input }) => {
      const processor = new ShellProcessor('test-command');
      context.invocation!.args = input;
      const prompt: PromptPipelineContent =
        createPromptPipelineContent('!{echo {{args}}}');

      const expectedEscapedArgs = getExpectedEscapedArgForPlatform(input);
      const expectedCommand = `echo ${expectedEscapedArgs}`;

      await processor.process(prompt, context);

      expect(mockShellExecute).toHaveBeenCalledWith(
        expectedCommand,
        expect.any(String),
        expect.any(Function),
        expect.any(Object),
        false,
        expect.any(Object),
      );
    });
  });
});
