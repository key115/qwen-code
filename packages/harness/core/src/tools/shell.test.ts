/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: shell.ts の ShellTool（Bash ツール）の総合的な単体テスト。
// ShellTool はモデルが任意のシェルコマンドを実行するためのツールで、エージェントの中核機能の 1 つ。
// 実際のプロセス起動（services/shellExecutionService.ts の ShellExecutionService.execute）はモックに置き換え、
// テスト側から resolveShellExecution() で「コマンドが終わった」結果を任意のタイミングで返す。
// 主な検証範囲:
// - パラメータ検証（build）、並行実行してよいかの判定（isConcurrencySafe）
// - 実行結果のモデル向け整形（llmContent）、タイムアウト／ユーザー中断／バックグラウンド化
// - ファイル読み取り状態キャッシュ（fileReadState）との連携、出力の要約（summarizer）
// - 作業ディレクトリ（CWD）がワークスペース外に逸れたときのリセット
// - ツール説明文・スキーマ（モデル種別や PTY 機能の有効/無効で変わる）
import { createToolFileStateCache } from '../utils/fileStateCache.js';

import { createIsolatedPermissionSession } from '../test-utils/config.js';
import {
  vi,
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される変数を作る仕組み。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られて import より前に実行されるため、
// そこから参照するモック関数は vi.hoisted() で作っておく必要がある（AGENTS.md のテスト注意点）。
const mockPlatform = vi.hoisted(() => vi.fn(() => 'linux'));
const mockHomedir = vi.hoisted(() => vi.fn(() => '/home/user'));

const mockShellExecutionService = vi.hoisted(() => vi.fn());
const mockShellBackground = vi.hoisted(() => vi.fn());
const mockExecuteBashPtyCommand = vi.hoisted(() => vi.fn());

// 【補足】実プロセスを起動しないよう ShellExecutionService をモック化する。
// execute はテストごとに beforeEach で実装を与え、background は「バックグラウンドへ移した」結果を返す。
vi.mock('../services/shellExecutionService.js', () => ({
  ShellExecutionService: {
    execute: mockShellExecutionService,
    background: mockShellBackground,
    getOutputFilePath: vi.fn(() => undefined),
  },
}));

// 【補足】pty=true（擬似端末で対話的コマンドを動かす）経路の実処理もモック化する。
vi.mock('./bash-pty.js', () => ({
  executeBashPtyCommand: mockExecuteBashPtyCommand,
}));

// 【補足】os.platform() / os.homedir() だけ差し替え、他は本物を使う部分モック。
// Windows/Linux で説明文や挙動が変わる箇所を、実行環境に関係なくテストできるようにする。
vi.mock('node:os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof os>();
  return {
    ...actualOs,
    default: {
      ...actualOs,
      platform: mockPlatform,
      homedir: mockHomedir,
    },
    platform: mockPlatform,
    homedir: mockHomedir,
  };
});
// 【補足】ツール出力の LLM 要約（summarizeToolOutput）は自動モック化し、実際の LLM 呼び出しを避ける。
vi.mock('../utils/summarizer.js');

import { initializeShellParsers } from '../utils/shell-utils.js';
import { ShellTool } from './shell.js';
import { StreamingToolExecutor } from './streaming-tool-executor.js';
import { constrainAgentPermissions } from '../permissions/agent-tool-constraints.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { ToolUseContext } from './tool-types.js';
import type { Config } from '../config/config.js';
import { setTestSessionPermission } from '../test-utils/config.js';
import {
  type ShellExecutionResult,
  type ShellOutputEvent,
} from '../services/shellExecutionService.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isSubpath } from '../utils/paths.js';
import * as summarizer from '../utils/summarizer.js';
import { ToolErrorType } from './tool-error.js';
import { SHELL_TOOL_NAME } from './tool-names.js';
import { ENV_ENABLE_BASH_PTY_TOOLS } from './bash-pty-feature-gate.js';
import { buildConfirmationDetails } from './confirmation-details-builder.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  resetForTest,
  setCwd,
  getCwd,
  getOriginalCwd,
  runWithCwdOverride,
} from '../utils/Shell.js';
import { realpathSync } from 'node:fs';
import { SIMPLE_SYSTEM_PROMPT_ENV } from '../prompts/bundle-resolver.js';
import {
  completedToolCallToResult,
  convertToolResultToCompletedToolCall,
  LocalToolCallExecutor,
} from '../tool-executor/index.js';
import { CoreToolCallStatus } from '../tool-executor/types.js';

const originalComSpec = process.env['ComSpec'];
const originalBashPtyToolsEnv = process.env[ENV_ENABLE_BASH_PTY_TOOLS];
// 【補足】Windows 上でだけ実行するテスト用の it（それ以外では it.skip になる）。
const itWindowsOnly = process.platform === 'win32' ? it : it.skip;

describe('ShellTool', () => {
  beforeAll(async () => {
    await initializeShellParsers();
  });

  let shellTool: ShellTool;
  let mockConfig: Config;
  let mockShellOutputCallback: (event: ShellOutputEvent) => void;
  let resolveExecutionPromise: (result: ShellExecutionResult) => void;
  let tempRootDir: string;

  // 【補足】モックの ShellExecutionService.execute が返した result Promise を完了させるヘルパー。
  // 既定値（出力 'Success'、終了コード 0、pid 12345 など）に引数で一部を上書きした結果を返す。
  const resolveShellExecution = (
    result: Partial<ShellExecutionResult> = {},
  ) => {
    const fullResult: ShellExecutionResult = {
      rawOutput: Buffer.from(result.output || ''),
      output: 'Success',
      exitCode: 0,
      signal: null,
      error: null,
      aborted: false,
      pid: 12345,
      executionMethod: 'child_process',
      ...result,
    };
    resolveExecutionPromise(fullResult);
  };

  beforeEach(() => {
    vi.clearAllMocks();

    tempRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-test-'));
    fs.mkdirSync(path.join(tempRootDir, 'subdir'));
    // Set Shell module CWD to match tempRootDir so getCwd() === getTargetDir()
    // Shell モジュールの CWD を tempRootDir に合わせ、getCwd() === getTargetDir() となるようにする
    resetForTest(tempRootDir);

    // 【補足】ShellTool が参照する Config のメソッドだけを持つスタブ。
    // isPathAllowed / validatePathAccess は本物に近いロジック（ワークスペース内か、プロジェクト一時ディレクトリ内なら許可）。
    // `get config() { return this; }` は AgentLoopContext としても Config としても使えるようにするための自己参照。
    mockConfig = {
      fileReadState: createToolFileStateCache(),
      toolRegistry: { getTool: () => ({ name: 'Read' }) },
      get config() {
        return this;
      },
      getPermissionMode: vi.fn().mockReturnValue('strict'),
      getCoreTools: vi.fn().mockReturnValue([]),
      getExcludeTools: vi.fn().mockReturnValue(new Set([])),
      getDebugMode: vi.fn().mockReturnValue(false),
      isInteractive: vi.fn().mockReturnValue(true),
      getAcpMode: vi.fn().mockReturnValue(false),
      isParallelReadOnlyShellEnabled: vi.fn().mockReturnValue(true),
      isParallelToolStreamingEnabled: vi.fn().mockReturnValue(true),
      getTargetDir: vi.fn().mockReturnValue(tempRootDir),
      getSummarizeToolOutputConfig: vi.fn().mockReturnValue(undefined),
      getWorkspaceContext: vi
        .fn()
        .mockReturnValue(new WorkspaceContext(tempRootDir)),
      storage: {
        getProjectTempDir: vi.fn().mockReturnValue('/tmp/project'),
      },
      isPathAllowed(this: Config, absolutePath: string): boolean {
        const workspaceContext = this.getWorkspaceContext();
        if (workspaceContext.isPathWithinWorkspace(absolutePath)) {
          return true;
        }

        const projectTempDir = this.storage.getProjectTempDir();
        return isSubpath(path.resolve(projectTempDir), absolutePath);
      },
      validatePathAccess(this: Config, absolutePath: string): string | null {
        if (this.isPathAllowed(absolutePath)) {
          return null;
        }

        const workspaceDirs = this.getWorkspaceContext().getDirectories();
        const projectTempDir = this.storage.getProjectTempDir();
        return `Path not in workspace: Attempted path "${absolutePath}" resolves outside the allowed workspace directories: ${workspaceDirs.join(', ')} or the project temp directory: ${projectTempDir}`;
      },
      getShellToolInactivityTimeout: vi.fn().mockReturnValue(1000),
      sanitizationConfig: {},
    } as unknown as Config;

    shellTool = new ShellTool(mockConfig);

    mockPlatform.mockReturnValue('linux');
    mockHomedir.mockReturnValue('/home/user');
    process.env['ComSpec'] =
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

    // Capture the output callback to simulate streaming events from the service.
    // The execution result promise is created eagerly (below) so that tests can
    // call resolveExecutionPromise() regardless of whether the service mock has
    // been invoked yet — the tool now awaits parser init before calling execute.
    //
    // 日本語
    // サービスからのストリーミングイベントを再現するため、出力コールバックを捕まえておく。
    // 実行結果の Promise は（下で）先に作っておくので、サービスのモックが呼ばれる前でも後でも
    // テストから resolveExecutionPromise() を呼べる。ツールは execute を呼ぶ前にパーサー初期化を
    // await するようになったため、呼び出しタイミングが遅れることへの対策。
    const executionResultPromise = new Promise<ShellExecutionResult>(
      (resolve) => {
        resolveExecutionPromise = resolve;
      },
    );
    mockShellExecutionService.mockImplementation((_cmd, _cwd, callback) => {
      mockShellOutputCallback = callback;
      return {
        pid: 12345,
        result: executionResultPromise,
      };
    });

    mockShellBackground.mockImplementation(() => {
      resolveExecutionPromise({
        output: '',
        rawOutput: Buffer.from(''),
        exitCode: null,
        signal: null,
        error: null,
        aborted: false,
        pid: 12345,
        executionMethod: 'child_process',
        backgrounded: true,
        backgroundReason: 'model',
      });
    });
    mockExecuteBashPtyCommand.mockResolvedValue({
      llmContent: 'Bash PTY started',
      returnDisplay: 'Bash PTY started',
      toolUseResult: {
        kind: 'bash_pty',
        pty: true,
        pid: 12345,
        stdout: 'Bash PTY started',
      },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (fs.existsSync(tempRootDir)) {
      fs.rmSync(tempRootDir, { recursive: true, force: true });
    }
    if (originalComSpec === undefined) {
      delete process.env['ComSpec'];
    } else {
      process.env['ComSpec'] = originalComSpec;
    }
    if (originalBashPtyToolsEnv === undefined) {
      delete process.env[ENV_ENABLE_BASH_PTY_TOOLS];
    } else {
      process.env[ENV_ENABLE_BASH_PTY_TOOLS] = originalBashPtyToolsEnv;
    }
  });

  // 【補足】risk パラメータ（モデルが付ける「危険な操作か」のフラグ）は省略可能な boolean。
  // 文字列 'true' や数値 1 などを暗黙に boolean へ変換（coercion）せず拒否することを確認する。
  describe('risk validation', () => {
    it.each([undefined, false, true])('accepts optional boolean risk: %s', risk => {
      expect(shellTool.validateToolParams({ command: 'echo safe', risk })).toBeNull();
    });
    it.each(['true', 'false', 0, 1, null])('rejects coercion of risk: %s', risk => {
      expect(shellTool.validateToolParams({
        command: 'echo safe', risk: risk as unknown as boolean,
      })).toBe('risk must be a boolean');
    });
  });

  // 【補足】Shell 実行とファイル読み取り状態キャッシュ（fileReadState）の連携テスト。
  // cat の成功結果を「モデルが読んだ」と登録すること、要約・失敗・ユーザー起点の実行では扱いを変えること、
  // コマンドが既読ファイルを書き換えたら「古くなった（stale）」と通知することなどを検証する。
  describe('file read state integration', () => {
    beforeEach(() => {
      mockConfig.fileReadState.clear();
      setTestSessionPermission(
        mockConfig,
        createIsolatedPermissionSession({
          permissionMode: 'default',
          additionalDirectories: [],
          cwd: tempRootDir,
          rules: { allow: {}, deny: {}, ask: {} },
          toolCheckerMap: new Map(),
        }) as unknown as typeof mockConfig.permission,
      );
    });

    afterEach(() => mockConfig.fileReadState.clear());

    // 【補足】CodeMode（モデルが書いたスクリプトからツールを呼ぶモード、resultConsumption='programmatic'）では
    // 出力が要約されずにスクリプトへ渡るので、要約設定があっても contentNotInModelContext=false で登録し、要約も呼ばないこと。
    it('keeps delivered CodeMode file reads visible when model summarization is configured', async () => {
      const file = path.join(tempRootDir, 'sample.txt');
      fs.writeFileSync(file, 'hello\n');
      vi.mocked(mockConfig.getSummarizeToolOutputConfig).mockReturnValue({
        Bash: { tokenBudget: 100 },
      });
      resolveShellExecution({ output: 'hello\n' });
      await shellTool.build({ command: 'cat sample.txt' }).executeWithContext!({
        signal: new AbortController().signal,
        resultConsumption: 'programmatic',
      });
      expect(mockConfig.fileReadState.get(file)?.contentNotInModelContext).toBe(
        false,
      );
      expect(summarizer.summarizeToolOutput).not.toHaveBeenCalled();
    });

    // 【補足】cat / cat -n の成功結果は、ファイル全文（offset/limit なし）として既読登録されること。
    // cat -n は行番号付き出力だが、キャッシュにはディスク上の元内容が入る。
    it.each(['cat sample.txt', 'cat -n sample.txt'])(
      'registers the visible result of %s',
      async (command) => {
        const file = path.join(tempRootDir, 'sample.txt');
        fs.writeFileSync(file, 'hello\n');
        resolveShellExecution({
          output:
            command === 'cat -n sample.txt' ? '     1\thello\n' : 'hello\n',
        });
        await shellTool
          .build({ command })
          .execute(new AbortController().signal);
        expect(mockConfig.fileReadState.get(file)).toMatchObject({
          content: 'hello\n',
          offset: undefined,
          limit: undefined,
        });
      },
    );

    // 【補足】出力要約が有効な場合、モデルが見たのは要約だけなので contentNotInModelContext=true で登録すること。
    it.each(['cat sample.txt', 'cat -n sample.txt'])(
      'marks summarized %s content as outside the model context',
      async (command) => {
        const file = path.join(tempRootDir, 'sample.txt');
        fs.writeFileSync(file, 'hello\n');
        (mockConfig.getSummarizeToolOutputConfig as Mock).mockReturnValue({
          [SHELL_TOOL_NAME]: { tokenBudget: 1000 },
        });
        vi.mocked(summarizer.summarizeToolOutput).mockResolvedValue('summary');
        resolveShellExecution({
          output:
            command === 'cat -n sample.txt' ? '     1\thello\n' : 'hello\n',
        });
        await shellTool
          .build({ command })
          .execute(new AbortController().signal);
        expect(mockConfig.fileReadState.get(file)).toMatchObject({
          content: 'hello\n',
          contentNotInModelContext: true,
        });
      },
    );

    // 【補足】Read ツールが明示的に拒否（deny）されている場合、cat の結果を既読登録しても、
    // それを理由に Read の拒否が覆らない（fileReadPermission は denied のまま）ことを確認する。
    it.each(['cat sample.txt', 'cat -n sample.txt'])(
      'records %s without overriding an explicit Read deny',
      async (command) => {
        const file = path.join(tempRootDir, 'sample.txt');
        fs.writeFileSync(file, 'hello\n');
        mockConfig.permission!.setRules({
          allow: {},
          deny: { session: ['Read'] },
          ask: {},
        });
        resolveShellExecution({
          output:
            command === 'cat -n sample.txt' ? '     1\thello\n' : 'hello\n',
        });
        const signal = new AbortController().signal;
        await shellTool.build({ command }).execute(signal);
        expect(mockConfig.fileReadState.get(file)).toMatchObject({
          content: 'hello\n',
        });
        const { fileReadPermission } = await import(
          '../permissions/file-read.js'
        );
        expect(
          (
            await fileReadPermission(
              {
                config: mockConfig,
                signal,
                fileReadState: mockConfig.fileReadState,
              },
              file,
            )
          ).denied,
        ).toBe(true);
      },
    );

    // 【補足】終了コード 1（失敗）のコマンド出力は既読として登録しないこと。
    it('does not register output from a failed command', async () => {
      const file = path.join(tempRootDir, 'sample.txt');
      fs.writeFileSync(file, 'hello\n');
      resolveShellExecution({ output: 'hello\n', exitCode: 1 });
      await shellTool
        .build({ command: 'cat sample.txt' })
        .execute(new AbortController().signal);
      expect(mockConfig.fileReadState.has(file)).toBe(false);
    });

    // 【補足】ユーザー自身がシェルモード（! コマンド）で実行した出力は、モデルが読んだものではないので登録しないこと。
    it('does not mark user-shell output as model-visible', async () => {
      const file = path.join(tempRootDir, 'sample.txt');
      fs.writeFileSync(file, 'hello\n');
      resolveShellExecution({ output: 'hello\n' });
      await shellTool.build({ command: 'cat sample.txt' }).executeWithContext!({
        signal: new AbortController().signal,
        invocationOrigin: 'user-shell',
      });
      expect(mockConfig.fileReadState.has(file)).toBe(false);
    });

    // 【補足】コマンド実行中に既読ファイルが書き換わった場合（mtime を 2 秒進めて再現）、出力が要約されても
    // 「編集前に読み直して」という古いファイルの通知が llmContent に残り、toolUseResult にもヒントが入ること。
    // キャッシュ内容は古い 'hello' のまま（勝手に新内容で上書きしない）であることも確認する。
    it('preserves a stale-file notice after shell output summarization', async () => {
      const file = path.join(tempRootDir, 'sample.txt');
      fs.writeFileSync(file, 'hello\n');
      const timestamp = Math.floor(fs.statSync(file).mtimeMs);
      mockConfig.fileReadState.set(file, {
        content: 'hello\n',
        timestamp,
        offset: undefined,
        limit: undefined,
      });
      const execute = mockShellExecutionService.getMockImplementation()!;
      mockShellExecutionService.mockImplementationOnce((...args: unknown[]) => {
        fs.writeFileSync(file, 'changed\n');
        fs.utimesSync(file, new Date(), new Date(timestamp + 2000));
        const running = execute(...args);
        resolveShellExecution({ output: 'done' });
        return running;
      });
      (mockConfig.getSummarizeToolOutputConfig as Mock).mockReturnValue({
        [SHELL_TOOL_NAME]: { tokenBudget: 1000 },
      });
      vi.mocked(summarizer.summarizeToolOutput).mockResolvedValue('summary');
      const result = await shellTool
        .build({ command: 'python3 rewrite.py --write' })
        .execute(new AbortController().signal);
      expect(result.llmContent).toContain('summary');
      expect(result.llmContent).toContain(
        'Read the relevant content before editing',
      );
      expect(result.toolUseResult).toHaveProperty(
        'staleReadFileStateHint',
        expect.stringContaining(file),
      );
      expect(mockConfig.fileReadState.get(file)?.content).toBe('hello\n');
    });

    // 【補足】既読ファイルの変更検出のため、フォアグラウンド実行では実行前にキャッシュのスナップショット（entries()）を取るが、
    // バックグラウンド実行では取らない（完了時点が不定で比較できないため）ことを確認する。
    it.each([false, true])(
      'only snapshots foreground writes (run_in_background=%s)',
      async (runInBackground) => {
        const entries = vi.spyOn(mockConfig.fileReadState, 'entries');
        resolveShellExecution();
        await shellTool
          .build({
            command: 'touch sample.txt',
            run_in_background: runInBackground,
          })
          .execute(new AbortController().signal);
        expect(entries).toHaveBeenCalledTimes(runInBackground ? 0 : 1);
      },
    );

    // 【補足】Read しか許可されていないサブエージェント用に権限を絞った ShellTool（constrainAgentPermissions）では、
    // tool-use コンテキストなしで実行しても制限が保たれ、変更ファイルのヒントを出さないこと。
    it('keeps the bound agent restrictions when no tool-use context is supplied', async () => {
      const file = path.join(tempRootDir, 'restricted.txt');
      fs.writeFileSync(file, 'before');
      const timestamp = Math.floor(fs.statSync(file).mtimeMs);
      mockConfig.fileReadState.set(file, {
        content: 'before',
        timestamp,
        offset: undefined,
        limit: undefined,
      });
      const execute = mockShellExecutionService.getMockImplementation()!;
      mockShellExecutionService.mockImplementationOnce((...args: unknown[]) => {
        fs.writeFileSync(file, 'after');
        fs.utimesSync(file, new Date(), new Date(timestamp + 2000));
        const running = execute(...args);
        resolveShellExecution();
        return running;
      });
      const restricted = new ShellTool({
        config: mockConfig,
        fileReadState: mockConfig.fileReadState,
        toolRegistry: mockConfig.toolRegistry,
        permission: constrainAgentPermissions(mockConfig.permission!, ['Read']),
      } as unknown as AgentLoopContext);
      const result = await restricted
        .build({ command: 'touch restricted.txt' })
        .execute(new AbortController().signal);
      expect(result.toolUseResult).not.toHaveProperty('staleReadFileStateHint');
      expect(mockConfig.fileReadState.get(file)?.content).toBe('before');
    });

    // 【補足】変更ファイルのヒントは対話的な TUI でモデルが実行した場合だけ出す。
    // 非対話（headless）、ACP モード（IDE 連携）、ユーザーのシェルモードではヒントを出さず、キャッシュも更新しないこと。
    it.each([
      { interactive: false, acp: false, origin: 'model' as const },
      { interactive: true, acp: true, origin: 'model' as const },
      { interactive: true, acp: false, origin: 'user-shell' as const },
    ])(
      'keeps changed-file hints out of non-TUI calls: %j',
      async ({ interactive, acp, origin }) => {
        vi.mocked(mockConfig.isInteractive).mockReturnValue(interactive);
        vi.mocked(mockConfig.getAcpMode).mockReturnValue(acp);
        const file = path.join(tempRootDir, 'sample.txt');
        fs.writeFileSync(file, 'before');
        const timestamp = Math.floor(fs.statSync(file).mtimeMs);
        mockConfig.fileReadState.set(file, {
          content: 'before',
          timestamp,
          offset: undefined,
          limit: undefined,
        });
        const execute = mockShellExecutionService.getMockImplementation()!;
        mockShellExecutionService.mockImplementationOnce(
          (...args: unknown[]) => {
            fs.writeFileSync(file, 'after');
            fs.utimesSync(file, new Date(), new Date(timestamp + 2000));
            const running = execute(...args);
            resolveShellExecution();
            return running;
          },
        );
        const result = await shellTool.build({ command: 'touch sample.txt' })
          .executeWithContext!({
          signal: new AbortController().signal,
          invocationOrigin: origin,
        });
        expect(result.toolUseResult).not.toHaveProperty(
          'staleReadFileStateHint',
        );
        expect(result.llmContent).not.toContain('previously read file(s)');
        expect(mockConfig.fileReadState.get(file)?.content).toBe('before');
      },
    );
  });

  // 【補足】build() はパラメータ検証を行い、実行可能な invocation を返す（不正なら例外）。
  describe('build', () => {
    it('should return an invocation for a valid command', () => {
      const invocation = shellTool.build({ command: 'goodCommand --safe' });
      expect(invocation).toBeDefined();
    });

    // 【補足】pty=true の場合、timeout や run_in_background は使えない（PTY 側で別管理）ので拒否すること。
    it.each([{ run_in_background: true }, { timeout: 0 }, { timeout: 1000 }])(
      'rejects non-PTY deadline options when pty is enabled: %j',
      (options) => {
        vi.stubEnv(ENV_ENABLE_BASH_PTY_TOOLS, '1');
        const tool = new ShellTool(mockConfig);
        expect(() =>
          tool.build({ command: 'qwen', pty: true, ...options }),
        ).toThrow('Use timeout and run_in_background with non-PTY Bash commands.');
      },
    );

    it('should throw an error for an empty command', () => {
      expect(() => shellTool.build({ command: ' ' })).toThrow(
        'Command cannot be empty.',
      );
    });

    // 【補足】旧パラメータ dir_path は廃止済み。黙って無視せず明示的にエラーにすることを確認する。
    it('rejects old dir_path calls before selecting an execution directory', () => {
      const input = { command: 'pwd', dir_path: 'subdir' };
      expect(() => shellTool.build(input)).toThrow(
        'Bash no longer accepts dir_path.',
      );
    });
  });

  // 【補足】isConcurrencySafe() は「このコマンドを他のツールと並行実行してよいか」を判定する。
  // 読み取り専用コマンド（pwd, ls, git diff など）だけが並行実行可で、書き込み・cd・PTY は不可。
  // 判定結果は StreamingToolExecutor のスケジューリング（並行／排他）に使われる。
  describe('isConcurrencySafe', () => {
    // 【補足】本物の StreamingToolExecutor と ShellTool を組み合わせ、[pwd, ls, 書き込み, pwd] を投入する:
    // 1. read-1 と read-2 が同時に開始する（並行）
    // 2. read-2 が先に終わっても、preserveSubmissionOrder=true なので結果はまだ出さない（投入順を保持）
    // 3. read-1 が終わると read-1, read-2 の順に結果が出て、書き込みコマンドが単独で開始する（フェンス）
    // 4. 書き込み完了後に read-3 が開始し、最終的に投入順どおりに結果が並ぶ
    // 対話／非対話／ACP のどの実行面でも同じ挙動になることを確認する。
    it.each([
      { interactive: true, acp: false },
      { interactive: false, acp: false },
      { interactive: true, acp: true },
    ])(
      'overlaps reads, preserves result order, and fences writes: %j',
      async ({ interactive, acp }) => {
        vi.mocked(mockConfig.isInteractive).mockReturnValue(interactive);
        vi.mocked(mockConfig.getAcpMode).mockReturnValue(acp);
        vi.mocked(mockConfig.isParallelToolStreamingEnabled).mockReturnValue(
          false,
        );
        const started: string[] = [];
        const finished: string[] = [];
        const yielded: string[] = [];
        const release = new Map<string, () => void>();
        const pending = new Map(
          ['read-1', 'read-2', 'write', 'read-3'].map((id) => [
            id,
            new Promise<void>((resolve) => release.set(id, resolve)),
          ]),
        );
        const executor = new StreamingToolExecutor({
          parentSignal: new AbortController().signal,
          preserveSubmissionOrder: true,
          resolveTool: () => shellTool,
          executeTool: async (_invocation, request) => {
            started.push(request.callId);
            await pending.get(request.callId);
            finished.push(request.callId);
            return { llmContent: 'done', returnDisplay: 'done' };
          },
        });
        for (const [id, command] of [
          ['read-1', 'pwd'],
          ['read-2', 'ls'],
          ['write', 'echo changed > result.txt'],
          ['read-3', 'pwd'],
        ]) {
          executor.addTool({
            callId: id,
            name: SHELL_TOOL_NAME,
            args: { command },
            prompt_id: 'test',
          });
        }
        executor.seal();
        const consuming = (async () => {
          for await (const result of executor.getRemainingResults()) {
            expect(result.error).toBeUndefined();
            yielded.push(result.request.callId);
          }
        })();
        try {
          await vi.waitFor(() => expect(started).toEqual(['read-1', 'read-2']));
          release.get('read-2')!();
          await vi.waitFor(() => expect(finished).toEqual(['read-2']));
          expect(yielded).toEqual([]);
          expect(started).toEqual(['read-1', 'read-2']);
          release.get('read-1')!();
          await vi.waitFor(() =>
            expect(started).toEqual(['read-1', 'read-2', 'write']),
          );
          expect(yielded).toEqual(['read-1', 'read-2']);
          release.get('write')!();
          await vi.waitFor(() =>
            expect(started).toEqual(['read-1', 'read-2', 'write', 'read-3']),
          );
          release.get('read-3')!();
          await consuming;
          expect(yielded).toEqual(['read-1', 'read-2', 'write', 'read-3']);
        } finally {
          for (const resolve of release.values()) resolve();
          await consuming;
        }
      },
    );

    // 【補足】読み取り専用シェルの並行実行は設定（isParallelReadOnlyShellEnabled）によるオプトイン。
    // 設定が無効なら pwd でも並行不可、有効なら並行可。書き込みを含む複合コマンドは常に不可。
    it.each([
      { interactive: false, acp: false, streaming: false, enabled: true },
      { interactive: false, acp: false, streaming: true, enabled: true },
      { interactive: true, acp: true, streaming: false, enabled: true },
      { interactive: true, acp: true, streaming: true, enabled: true },
      { interactive: true, acp: false, streaming: false, enabled: true },
      { interactive: true, acp: false, streaming: true, enabled: false },
      { interactive: false, acp: false, streaming: true, enabled: false },
    ])(
      'keeps execution-surface opt-in: %j',
      ({ interactive, acp, streaming, enabled }) => {
        vi.mocked(mockConfig.isInteractive).mockReturnValue(interactive);
        vi.mocked(mockConfig.getAcpMode).mockReturnValue(acp);
        vi.mocked(mockConfig.isParallelReadOnlyShellEnabled).mockReturnValue(
          enabled,
        );
        vi.mocked(mockConfig.isParallelToolStreamingEnabled).mockReturnValue(
          streaming,
        );
        expect(shellTool.isConcurrencySafe({ command: 'pwd' })).toBe(enabled);
        expect(
          shellTool.isConcurrencySafe({ command: 'pwd && touch changed.txt' }),
        ).toBe(false);
      },
    );

    // 【補足】git コマンドの安全性判定は「実行ディレクトリ」の Git 状態で行うこと。
    // subdir に不審な HEAD ファイル（Git ディレクトリに見えるもの）を置くと、そこでの git diff は安全とみなさない。
    // 悪意あるリポジトリ設定（フック等）が読み取りコマンドで実行される危険を避けるため【推測】。
    it('uses the execution directory for Git context checks', () => {
      expect(shellTool.isConcurrencySafe({ command: 'git diff' })).toBe(true);
      fs.writeFileSync(
        path.join(tempRootDir, 'subdir', 'HEAD'),
        'ref: refs/heads/main\n',
      );
      runWithCwdOverride(path.join(tempRootDir, 'subdir'), () => {
        expect(shellTool.isConcurrencySafe({ command: 'git diff' })).toBe(false);
      });
      expect(shellTool.isConcurrencySafe({ command: 'git diff' })).toBe(true);
    });

    // 【補足】pwd / sleep は安全、cd（CWD を変える）とリダイレクト書き込みは不安全、pty=true も不安全。
    // run_in_background=true でも読み取り専用なら安全扱いになる。
    it('classifies only non-PTY read-only commands as safe', () => {
      expect(shellTool.isConcurrencySafe({ command: 'pwd' })).toBe(true);
      expect(shellTool.isConcurrencySafe({ command: 'sleep 0.1' })).toBe(true);
      expect(shellTool.isConcurrencySafe({ command: 'cd /tmp' })).toBe(false);
      expect(
        shellTool.isConcurrencySafe({ command: 'echo ok > output.txt' }),
      ).toBe(false);
      expect(
        shellTool.isConcurrencySafe({
          command: 'pwd',
          run_in_background: true,
        }),
      ).toBe(true);
      expect(shellTool.isConcurrencySafe({ command: 'pwd', pty: true })).toBe(
        false,
      );
    });

    // 【補足】並列結果ストリーミングが無効でも、分類そのものは同じ結果になることを確認する。
    it('classifies commands when parallel result streaming is disabled', () => {
      vi.mocked(mockConfig.isParallelToolStreamingEnabled).mockReturnValue(
        false,
      );
      expect(shellTool.isConcurrencySafe({ command: 'pwd' })).toBe(true);
      expect(shellTool.isConcurrencySafe({ command: 'ls' })).toBe(true);
      expect(shellTool.isConcurrencySafe({ command: 'git diff' })).toBe(true);
      expect(shellTool.isConcurrencySafe({ command: 'cd /tmp' })).toBe(false);
      expect(
        shellTool.isConcurrencySafe({ command: 'echo ok > output.txt' }),
      ).toBe(false);
      expect(shellTool.isConcurrencySafe({ command: 'pwd', pty: true })).toBe(
        false,
      );
    });
  });

  // 【補足】git の読み取りコマンドは、そのままの文字列でサービスへ渡され、Git 専用の制限オプション
  // （hardenReadOnlyGit）を付けないことを確認する。互換性を壊さないため。
  describe('Git execution compatibility', () => {
    it.each(['git diff', 'git show HEAD', 'git status --short'])(
      'passes %s through without Git-specific hardening',
      async (command) => {
        const execution = shellTool
          .build({ command })
          .execute(new AbortController().signal);
        await vi.waitFor(() =>
          expect(mockShellExecutionService).toHaveBeenCalled(),
        );
        expect(mockShellExecutionService.mock.calls[0][0]).toBe(command);
        expect(mockShellExecutionService.mock.calls[0][4]).not.toHaveProperty(
          'hardenReadOnlyGit',
        );
        resolveShellExecution();
        await execution;
      },
    );
  });

  // 【補足】execute() の各種経路（CodeMode、タイムアウト、中断、PTY、CWD、バックグラウンド化、エラー、要約、
  // 出力の切り詰め、進捗のストリーミング）を検証するグループ。
  describe('execute', () => {
    const mockAbortSignal = new AbortController().signal;

    // 【補足】CodeMode からの pty=true / run_in_background=true はプロセスを起動する前に拒否すること。
    // スクリプトは結果を同期的に受け取る前提なので、終わらない（持続する）実行は扱えない。
    it.each([{ pty: true }, { run_in_background: true }])(
      'rejects CodeMode persistent execution before spawning: %j',
      async (params) => {
        const result = await shellTool.build({ command: 'npm test', ...params })
          .executeWithContext!({
          signal: mockAbortSignal,
          resultConsumption: 'programmatic',
        });
        expect(result.error?.message).toContain('foreground commands only');
        expect(mockShellExecutionService).not.toHaveBeenCalled();
        expect(mockExecuteBashPtyCommand).not.toHaveBeenCalled();
      },
    );

    // 【補足】CodeMode では:
    // 1. タイムアウト時の自動バックグラウンド化をしない（スクリプトが結果を待っているため）
    // 2. 情報が失われる要約（lossy summary）をしない
    // 3. 失敗（終了コード 1）も isError として返しつつ、programmatic.project() で構造化された値
    //    （output / exitCode / truncated）としてスクリプトに渡せる
    // ことを確認する。mock.calls[0][3] は execute の第 4 引数（AbortSignal）、[4] は第 5 引数（実行設定）。
    it('keeps CodeMode commands in the foreground and skips lossy summaries', async () => {
      vi.mocked(mockConfig.getSummarizeToolOutputConfig).mockReturnValue({
        Bash: { tokenBudget: 100 },
      });
      const controller = new AbortController();
      const promise = shellTool.build({ command: 'npm test' })
        .executeWithContext!({
        signal: controller.signal,
        resultConsumption: 'programmatic',
      });
      resolveShellExecution({ exitCode: 1, output: 'test failed' });
      const result = await promise;
      expect(mockShellExecutionService.mock.calls[0][3]).toBe(
        controller.signal,
      );
      expect(mockShellExecutionService.mock.calls[0][4]).toMatchObject({
        autoBackgroundOnTimeout: false,
      });
      expect(
        mockShellExecutionService.mock.calls[0][4].startInBackground,
      ).toBeUndefined();
      expect(summarizer.summarizeToolOutput).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(shellTool.programmatic.acceptsErrorResult?.(result)).toBe(true);
      expect(shellTool.programmatic.project(result)).toMatchObject({
        output: 'test failed',
        exitCode: 1,
        truncated: false,
      });
    });

    // 【補足】timeout（ここでは 100ms）でコマンドが打ち切られた場合、プロセスの終了状態に関係なく:
    // - isError=true（モデルに失敗として見せる）だが error（ツール自体の異常）は付けない
    // - 'Command timed out after 100ms and was terminated.' と途中までの出力をモデルに返す
    // - CodeMode の programmatic.project() は例外にする（スクリプトに不完全な結果を渡さない）
    // - 完了済みツール呼び出しへの変換後も is_error=true が保たれる
    // ことを確認する。
    it.each([
      { aborted: false, signal: 15, exitCode: 143 },
      { aborted: true, signal: 15, exitCode: 143 },
      { aborted: false, signal: null, exitCode: 0 },
    ])(
      'reports a timeout as a model-visible failure: %j',
      async (processStatus) => {
        const args = { command: 'sleep 30', timeout: 100 };
        const invocation = shellTool.build(args);
        const promise = invocation.executeWithContext!({
          signal: mockAbortSignal,
          resultConsumption: 'programmatic',
        });
        resolveShellExecution({
          ...processStatus,
          timedOut: true,
          output: 'partial output',
        });
        const result = await promise;
        expect(result.isError).toBe(true);
        expect(result.error).toBeUndefined();
        expect(result.toolUseResult).toMatchObject({
          kind: 'cancelled',
          timedOut: true,
          timeoutMs: 100,
          isError: true,
        });
        expect(result.llmContent).toContain(
          'Command timed out after 100ms and was terminated.',
        );
        expect(result.llmContent).toContain('partial output');
        expect(result.returnDisplay).toContain('Command timed out after 100ms');
        expect(() => shellTool.programmatic.project(result)).toThrow(
          'timed out',
        );
        expect(shellTool.programmatic.acceptsErrorResult?.(result)).toBe(false);
        const completed = convertToolResultToCompletedToolCall(
          {
            request: {
              callId: 'timeout',
              name: SHELL_TOOL_NAME,
              args,
              prompt_id: 'test',
            },
            tool: shellTool,
            invocation,
            result,
            error: undefined,
            cancelled: false,
            durationMs: 100,
          },
          'root',
          undefined,
        );
        expect(completedToolCallToResult(completed)).toMatchObject({
          is_error: true,
          content: result.llmContent,
          toolUseResult: result.toolUseResult,
        });
      },
    );

    // 【補足】ユーザーによる中断（AbortSignal）はタイムアウトとは区別され、'cancelled by user' と表示され、
    // isError も付かないことを確認する。モデルが「コマンドが遅すぎた」と誤解しないようにするため。
    it('keeps user cancellation distinct from limit termination', async () => {
      const controller = new AbortController();
      const promise = shellTool
        .build({ command: 'sleep 10' })
        .execute(controller.signal);
      controller.abort();
      resolveShellExecution({ aborted: true, output: 'partial output' });
      const result = await promise;
      expect(result.isError).toBeUndefined();
      expect(result.toolUseResult).toMatchObject({
        kind: 'cancelled',
        timedOut: false,
      });
      expect(result.llmContent).toContain('cancelled by user');
      expect(result.llmContent).not.toContain('timed out');
    });

    // 【補足】git commit のような追跡対象コマンドでも、ツール内部で何かの完了を待たずに即座に起動すること。
    it('starts the command without an in-tool tracking barrier', async () => {
      const invocation = shellTool.build({ command: 'git commit -m test' });
      const execution = invocation.executeWithContext!({
        signal: mockAbortSignal,
        sessionId: 'tracking-session',
        config: mockConfig,
      });

      await vi.waitFor(() =>
        expect(mockShellExecutionService).toHaveBeenCalled(),
      );
      resolveShellExecution();
      await execution;
    });

    // 【補足】PTY 機能が有効（環境変数 ENV_ENABLE_BASH_PTY_TOOLS=1）で pty=true なら、通常の ShellExecutionService ではなく
    // bash-pty.ts の executeBashPtyCommand() に端末サイズ（cols/rows）や待機時間（wait_ms/idle_ms）、CWD を渡して実行すること。
    it('routes pty=true executions to the Bash PTY path', async () => {
      process.env[ENV_ENABLE_BASH_PTY_TOOLS] = '1';
      const invocation = shellTool.build({
        command: 'qwen',
        pty: true,
        cols: 120,
        rows: 30,
        wait_ms: 5000,
        idle_ms: 500,
      });

      const result = await invocation.execute(mockAbortSignal);

      expect(mockExecuteBashPtyCommand).toHaveBeenCalledWith(
        expect.objectContaining({ config: mockConfig }),
        {
          command: 'qwen',
          cols: 120,
          rows: 30,
          wait_ms: 5000,
          idle_ms: 500,
          cwd: tempRootDir,
        },
        mockAbortSignal,
        expect.objectContaining({
          shellExecutionConfig: expect.any(Object),
        }),
        undefined,
      );
      expect(mockShellExecutionService).not.toHaveBeenCalled();
      expect(result.toolUseResult).toMatchObject({
        kind: 'bash_pty',
        pty: true,
      });
    });

    // 【補足】ワークフロー内のエージェントから実行された場合、その所有者情報（internalExecutionOwner）が PTY 経路にも引き継がれること。
    it('passes workflow ownership into the Bash PTY path', async () => {
      process.env[ENV_ENABLE_BASH_PTY_TOOLS] = '1';
      const invocation = shellTool.build({
        command: 'qwen',
        pty: true,
      });

      await invocation.executeWithContext!({
        signal: mockAbortSignal,
        internalExecutionOwner: {
          kind: 'workflow-agent',
          suppressMainSessionNotification: true,
          disableShellAutoBackground: true,
        },
      });

      expect(mockExecuteBashPtyCommand).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ command: 'qwen' }),
        mockAbortSignal,
        expect.objectContaining({
          shellExecutionConfig: expect.any(Object),
        }),
        expect.objectContaining({
          kind: 'workflow-agent',
          suppressMainSessionNotification: true,
        }),
      );
    });

    // 【補足】PTY 機能が無効なら pty=true は実行失敗になり、有効化方法（環境変数名=1）をモデルに伝えること。
    it('rejects pty=true executions when Bash PTY tools are disabled', async () => {
      delete process.env[ENV_ENABLE_BASH_PTY_TOOLS];
      const invocation = shellTool.build({
        command: 'qwen',
        pty: true,
      });

      const result = await invocation.execute(mockAbortSignal);

      expect(mockExecuteBashPtyCommand).not.toHaveBeenCalled();
      expect(result.llmContent).toContain(`${ENV_ENABLE_BASH_PTY_TOOLS}=1`);
      expect(result.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
    });

    // 【補足】コマンド文字列は加工（ラップ）せずそのままサービスに渡し、ページャーは cat に固定すること
    // （less 等が起動して対話待ちで止まるのを防ぐ）。末尾 & のコマンドでも Background PIDs の表示は出さない。
    it('should pass command directly without wrapping', async () => {
      const invocation = shellTool.build({ command: 'my-command &' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution({ pid: 54321 });

      const result = await promise;

      expect(mockShellExecutionService).toHaveBeenCalledWith(
        'my-command &',
        tempRootDir,
        expect.any(Function),
        expect.any(AbortSignal),
        expect.objectContaining({
          pager: 'cat',
          sanitizationConfig: {},
        }),
      );
      expect(result.llmContent).not.toContain('Background PIDs');
    });

    // 【補足】setCwd() で設定したセッションの作業ディレクトリでコマンドが実行されること。
    it('uses the owning session working directory', async () => {
      const subdir = realpathSync(path.join(tempRootDir, 'subdir'));
      setCwd(subdir);
      const invocation = shellTool.build({ command: 'ls' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution();
      await promise;

      expect(mockShellExecutionService).toHaveBeenCalledWith(
        'ls',
        subdir,
        expect.any(Function),
        expect.any(AbortSignal),
        expect.objectContaining({
          pager: 'cat',
          sanitizationConfig: {},
        }),
      );
    });

    // 【補足】CWD 変更が禁止された（preventCwdChanges）隔離エージェントの作業ディレクトリが消えていた場合、
    // 別の場所で勝手に実行せず失敗（fail closed）にすること。意図しないディレクトリでのコマンド実行を防ぐ。
    it('fails closed when an isolated agent loses its working directory', async () => {
      const missing = path.join(tempRootDir, 'missing-agent-cwd');
      setCwd(missing);
      const invocation = shellTool.build({ command: 'pwd' });

      const result = await invocation.executeWithContext!({
        signal: mockAbortSignal,
        options: {
          shellExecutionConfig: {
            preventCwdChanges: true,
            pager: 'cat',
            sanitizationConfig: {},
          },
        },
      } as ToolUseContext);

      expect(mockShellExecutionService).not.toHaveBeenCalled();
      expect(result.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
      expect(result.llmContent).toContain(missing);
    });

    // 【補足】runWithCwdOverride() でセッション固有のルートが設定されている場合、消えた CWD はそのルートにだけ復旧し、
    // 復旧したことをモデルに伝えること。スコープを抜けると元の CWD に戻ることも確認する。
    it('recovers only to the owning session root and reports the new directory', async () => {
      const sessionRoot = path.join(tempRootDir, 'subdir');
      await runWithCwdOverride(sessionRoot, async () => {
        const missing = path.join(sessionRoot, 'deleted');
        setCwd(missing);
        const execution = shellTool
          .build({ command: 'pwd' })
          .execute(mockAbortSignal);
        await vi.waitFor(() =>
          expect(mockShellExecutionService).toHaveBeenCalled(),
        );
        expect(mockShellExecutionService.mock.calls[0][1]).toBe(sessionRoot);
        resolveShellExecution();
        const result = await execution;
        expect(result.llmContent).toContain(
          `Shell cwd was recovered from ${missing} to ${sessionRoot}`,
        );
        expect(result.returnDisplay).toContain(sessionRoot);
        expect(getCwd()).toBe(realpathSync(sessionRoot));
      });
      expect(getCwd()).toBe(tempRootDir);
    });

    // 【補足】セッションのルート自体が消えている場合、プロジェクトルートやホームディレクトリへは逃がさず失敗にすること。
    it('does not recover to project root or Home when the session root is gone', async () => {
      const missing = path.join(tempRootDir, 'deleted-session');
      await runWithCwdOverride(missing, async () => {
        const result = await shellTool
          .build({ command: 'pwd' })
          .execute(mockAbortSignal);
        expect(result.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
        expect(mockShellExecutionService).not.toHaveBeenCalled();
        expect(getCwd()).toBe(missing);
      });
    });

    // 【補足】メインセッションの CWD が消えた場合はプロジェクトルート（getTargetDir）に復旧して実行すること。
    it('recovers a missing main-session CWD to the project root', async () => {
      setCwd(path.join(tempRootDir, 'missing-main-cwd'));
      const invocation = shellTool.build({ command: 'pwd' });
      const execution = invocation.execute(mockAbortSignal);

      await vi.waitFor(() =>
        expect(mockShellExecutionService).toHaveBeenCalled(),
      );
      expect(mockShellExecutionService.mock.calls[0][1]).toBe(tempRootDir);
      expect(getCwd()).toBe(realpathSync(tempRootDir));

      resolveShellExecution();
      await execution;
    });

    // 【補足】通常のフォアグラウンドコマンドでは、指定 timeout（1000ms）に達したら殺さずバックグラウンドへ移す
    // 自動バックグラウンド化（autoBackgroundOnTimeout）が有効で、バックグラウンド側の上限は既定 600000ms（10 分）。
    it('should enable timeout auto-background for eligible foreground commands', async () => {
      const invocation = shellTool.build({ command: 'npm test', timeout: 1000 });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution();
      await promise;

      expect(mockShellExecutionService.mock.calls[0][4]).toEqual(
        expect.objectContaining({
          autoBackgroundOnTimeout: true,
          absoluteTimeout: 1000,
          backgroundTimeout: 600000,
        }),
      );
    });

    // 【補足】短い sleep（25 秒未満）、変数で時間が分からない sleep、末尾 & 付き、明示 timeout 付きの sleep は
    // フォアグラウンドのまま実行し、自動バックグラウンド化もしないこと。$command 等はテスト名に値を埋め込む vitest の記法。
    it.each([
      { command: 'sleep 24.9' },
      { command: 'sleep "$WAIT_TIME"' },
      { command: 'sleep 25 &' },
      { command: 'sleep 30', timeout: 1000 },
    ])('keeps a foreground sleep with $command and timeout $timeout', async (params) => {
      const promise = shellTool.build(params).execute(mockAbortSignal);
      resolveShellExecution();
      await promise;

      expect(mockShellExecutionService.mock.calls[0][4]).toMatchObject({
        absoluteTimeout: params.timeout ?? 120000,
        startInBackground: undefined,
        autoBackgroundOnTimeout: false,
      });
    });

    // 【補足】先頭が長い sleep（25 秒以上、'0.5m' のような単位付きも含む）のコマンドは、モデルが待機目的で使っていると
    // みなして最初からバックグラウンド（reason='auto'）で開始し、完了時に通知すると伝えること。
    it.each([
      { command: 'sleep 25', timeout: undefined, backgroundTimeout: 600000 },
      { command: 'sleep "0.5m" && pwd', timeout: 40000, backgroundTimeout: 40000 },
    ])('starts a leading long sleep in the background: $command', async ({
      command, timeout, backgroundTimeout,
    }) => {
      const result = await shellTool.build({ command, timeout }).execute(mockAbortSignal);

      expect(mockShellExecutionService.mock.calls[0][4]).toMatchObject({
        startInBackground: { reason: 'auto' },
        preventCwdChanges: true,
        absoluteTimeout: 0,
        backgroundTimeout,
        autoBackgroundOnTimeout: false,
      });
      expect(result.toolUseResult).toMatchObject({
        kind: 'backgrounded',
        backgroundReason: 'auto',
      });
      expect(result.llmContent).toContain('You will be notified when it completes.');
    });

    // 【補足】ただし呼び出し元が結果を同期的に必要とする場合（ユーザーのシェルモード、CodeMode、foregroundOnly 指定）は
    // 長い sleep でもフォアグラウンドのまま実行すること。
    it.each([
      { invocationOrigin: 'user-shell' as const },
      { resultConsumption: 'programmatic' as const },
      {
        options: {
          shellExecutionConfig: {
            foregroundOnly: true,
            sanitizationConfig: {
              enableEnvironmentVariableRedaction: false,
              allowedEnvironmentVariables: [],
              blockedEnvironmentVariables: [],
            },
          },
        },
      },
    ])('keeps a long sleep foreground for synchronous callers: %j', async (context) => {
      const promise = shellTool.build({ command: 'sleep 25' }).executeWithContext!({
        signal: mockAbortSignal,
        ...context,
      });
      resolveShellExecution();
      const result = await promise;

      expect(mockShellExecutionService.mock.calls[0][4]).toMatchObject({
        absoluteTimeout: 120000,
        startInBackground: undefined,
        autoBackgroundOnTimeout: false,
      });
      expect(result.toolUseResult).toMatchObject({ kind: 'completed' });
    });

    // 【補足】run_in_background の上限時間の決まり方: 未指定/0 → 600000ms（10 分）、指定値はそのまま、
    // ただし 7200000ms（2 時間）を超える値は 2 時間に切り詰める。
    it.each([
      [undefined, 600000],
      [0, 600000],
      [900000, 900000],
      [8000000, 7200000],
    ])(
      'starts with a background limit of %s -> %i ms',
      async (timeout, backgroundTimeout) => {
        const invocation = shellTool.build({
          command: 'npm test',
          run_in_background: true,
          timeout,
        });
        await invocation.execute(mockAbortSignal);

        expect(mockShellExecutionService.mock.calls[0][4]).toMatchObject({
          autoBackgroundOnTimeout: false,
          absoluteTimeout: 0,
          backgroundTimeout,
          preventCwdChanges: true,
          startInBackground: { reason: 'model' },
        });
      },
    );

    // 【補足】ワークフロー所有のコマンドは run_in_background=true でもバックグラウンド化せず、
    // 完了時の通知もしない（completionBehavior='silent'）。ワークフロー側が結果を直接待つため。
    it('should keep workflow-owned commands foreground and silent', async () => {
      vi.useFakeTimers();
      const invocation = shellTool.build({
        command: 'npm test',
        run_in_background: true,
      });
      const promise = invocation.executeWithContext!({
        signal: mockAbortSignal,
        internalExecutionOwner: {
          kind: 'workflow-agent',
          suppressMainSessionNotification: true,
          disableShellAutoBackground: true,
        },
      });

      await vi.advanceTimersByTimeAsync(250);
      expect(mockShellBackground).not.toHaveBeenCalled();
      expect(mockShellExecutionService.mock.calls[0][4]).toEqual(
        expect.objectContaining({
          autoBackgroundOnTimeout: false,
          completionBehavior: 'silent',
        }),
      );

      resolveShellExecution();
      await promise;
    });

    // 【補足】run_in_background=true では即座にバックグラウンドタスクとして登録を要求し、
    // 'b' + 8 文字のタスク ID と開始メッセージを返すこと（モデルは後で TaskOutput 等でこの ID を使う）。
    it('should request immediate background registration for run_in_background', async () => {
      const invocation = shellTool.build({
        command: 'sleep 10',
        run_in_background: true,
      });
      const result = await invocation.execute(mockAbortSignal);

      expect(mockShellExecutionService.mock.calls[0][4]).toEqual(
        expect.objectContaining({
          startInBackground: { reason: 'model' },
        }),
      );
      expect(result.toolUseResult).toEqual(
        expect.objectContaining({
          kind: 'backgrounded',
          taskId: expect.stringMatching(/^b[a-z0-9]{8}$/),
          command: 'sleep 10',
          stdout: expect.stringMatching(
            /^Background process started with ID b[a-z0-9]{8}\.$/,
          ),
          initialOutput: '',
          pid: 12345,
          backgroundReason: 'model',
        }),
      );
    });

    // 【補足】ターンの customContext（呼び出し元が付与する任意の文脈情報）がバックグラウンド実行設定に引き継がれること。
    it('passes the turn customContext into the background execution config', async () => {
      const customContext = Object.freeze({ tenant: 'alpha' });
      const invocation = shellTool.build({
        command: 'sleep 10',
        run_in_background: true,
      });
      await invocation.executeWithContext!({
        signal: mockAbortSignal,
        sessionId: 'context-session',
        config: mockConfig,
        customContext,
      });

      expect(mockShellExecutionService.mock.calls[0][4]).toEqual(
        expect.objectContaining({ customContext }),
      );
    });

    // 【補足】ユーザーが手動で（Ctrl+B 等で）バックグラウンドへ移した場合、その旨と /tasks で確認できることをモデルに伝え、
    // PID やタイムアウトには言及しないこと。
    it('should tell the model when a command was manually backgrounded by the user', async () => {
      const invocation = shellTool.build({ command: 'sleep 10' });
      const promise = invocation.execute(mockAbortSignal);

      resolveShellExecution({
        output: 'running...',
        backgrounded: true,
        backgroundReason: 'user',
      });

      const result = await promise;

      expect(result.llmContent).toContain(
        'Command was manually moved to background by the user (ID:',
      );
      expect(result.llmContent).not.toContain('PID: 12345');
      expect(result.llmContent).toContain('Use /tasks to view.');
      expect(result.llmContent).not.toContain('timeout');
      expect(result.toolUseResult).toMatchObject({
        pid: 12345,
        command: 'sleep 10',
        initialOutput: 'running...',
        backgroundReason: 'user',
      });
    });

    // 【補足】出力ファイルが 5GB の上限を超えてプロセスが殺された場合、ユーザー中断ではなく失敗（isError）として報告すること。
    it.each([false, true])(
      'reports output-cap termination as failure (aborted=%s)',
      async (aborted) => {
        const invocation = shellTool.build({ command: 'noisy-command' });
        const promise = invocation.execute(mockAbortSignal);

        resolveShellExecution({
          output: 'partial output',
          exitCode: 143,
          signal: 15,
          aborted,
          outputLimitExceeded: true,
        });

        const result = await promise;

        expect(result.llmContent).toContain(
          'Command killed: output file exceeded 5GB.',
        );
        expect(result.llmContent).not.toContain('cancelled by user');
        expect(result.isError).toBe(true);
        expect(result.toolUseResult).toMatchObject({
          kind: 'cancelled',
          outputLimitExceeded: true,
          timedOut: false,
          isError: true,
        });
      },
    );

    // 【補足】バックグラウンド化の結果に pid が無い場合、起動時のハンドルが持つ pid を代わりに使うこと。
    it('uses the execution handle PID when a background result omits it', async () => {
      const invocation = shellTool.build({ command: 'sleep 10' });
      const promise = invocation.execute(mockAbortSignal);

      resolveShellExecution({
        output: 'running...',
        backgrounded: true,
        backgroundReason: 'user',
        pid: undefined,
      });

      const result = await promise;

      expect(result.toolUseResult).toMatchObject({
        kind: 'backgrounded',
        pid: 12345,
        command: 'sleep 10',
        initialOutput: 'running...',
        backgroundReason: 'user',
      });
    });

    // 【補足】出力をストリーミング中のコマンドがタイムアウトでバックグラウンドへ移った場合、
    // それまでの出力と進捗情報（totalLines / totalBytes）が結果に含まれ、エラー扱いにはならないこと。
    // mockShellOutputCallback はサービスに渡された出力コールバックで、data イベントを直接送って再現している。
    it('should include progress metadata when a streamed command is moved to background', async () => {
      const invocation = shellTool.build({
        command: 'while true; do echo test; sleep 1; done',
      });
      const promise = invocation.execute(mockAbortSignal);

      await vi.waitFor(() =>
        expect(mockShellExecutionService).toHaveBeenCalled(),
      );
      mockShellOutputCallback({
        type: 'data',
        chunk: 'test\n'.repeat(100),
        totalLines: 101,
        totalBytes: 505,
      });
      resolveShellExecution({
        output: 'test\n'.repeat(100),
        backgrounded: true,
        backgroundReason: 'timeout',
      });

      const result = await promise;

      expect(result.toolUseResult).toMatchObject({
        pid: 12345,
        command: 'while true; do echo test; sleep 1; done',
        initialOutput: 'test\n'.repeat(100),
        backgroundReason: 'timeout',
        totalLines: 101,
        totalBytes: 505,
      });
      expect(result.isError).toBeUndefined();
      expect(result.error).toBeUndefined();
    });

    // 【補足】run_in_background=true のコマンドがすぐ失敗（終了コード 127）しても、結果はバックグラウンド開始として返すこと。
    // 失敗内容は後でバックグラウンドタスクの完了通知として伝わるため、ここで同期的な失敗に切り替えない。
    it('keeps explicit background semantics when the command fails immediately', async () => {
      const invocation = shellTool.build({
        command: 'python -c "print(1)"',
        run_in_background: true,
      });
      const promise = invocation.execute(mockAbortSignal);

      resolveShellExecution({
        pid: 12345,
        exitCode: 127,
        output: 'python: command not found',
      });

      const result = await promise;

      expect(mockShellExecutionService.mock.calls[0][4]).toEqual(
        expect.objectContaining({
          startInBackground: { reason: 'model' },
        }),
      );
      expect(result.toolUseResult).toMatchObject({
        kind: 'backgrounded',
        taskId: expect.stringMatching(/^b[a-z0-9]{8}$/),
        pid: 12345,
        backgroundReason: 'model',
      });
    });

    // 【補足】Windows でもコマンド（dir）を加工せずそのままサービスへ渡すこと。Windows 上でのみ実行される。
    itWindowsOnly(
      'should not wrap command on windows',
      async () => {
        mockPlatform.mockReturnValue('win32');
        const invocation = shellTool.build({ command: 'dir' });
        const promise = invocation.execute(mockAbortSignal);
        resolveShellExecution({
          rawOutput: Buffer.from(''),
          output: '',
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
        });
        await promise;
        expect(mockShellExecutionService).toHaveBeenCalledWith(
          'dir',
          tempRootDir,
          expect.any(Function),
          expect.any(AbortSignal),
          expect.objectContaining({
            pager: 'cat',
            sanitizationConfig: {},
          }),
        );
      },
      20000,
    );

    // 【補足】実行エラーのメッセージは 'Error:' 接頭辞や pgrep（内部で使う PID 取得の仕組み）の痕跡を含めずに表示すること。
    it('should format error messages correctly', async () => {
      const error = new Error('wrapped command failed');
      const invocation = shellTool.build({ command: 'user-command' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution({
        error,
        exitCode: 1,
        output: 'err',
        rawOutput: Buffer.from('err'),
        signal: null,
        aborted: false,
        pid: 12345,
        executionMethod: 'child_process',
      });

      const result = await promise;
      expect(result.llmContent).toContain('wrapped command failed');
      expect(result.llmContent).not.toContain('Error:');
      expect(result.llmContent).not.toContain('pgrep');
    });

    // 【補足】プロセス起動などの実行エラーは error.type=SHELL_EXECUTE_ERROR の結果になること。
    it('should return a SHELL_EXECUTE_ERROR for a command failure', async () => {
      const error = new Error('command failed');
      const invocation = shellTool.build({ command: 'user-command' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution({
        error,
        exitCode: 1,
      });

      const result = await promise;

      expect(result.error).toBeDefined();
      expect(result.error?.type).toBe(ToolErrorType.SHELL_EXECUTE_ERROR);
      expect(result.error?.message).toBe('command failed');
    });

    it('should throw an error for invalid parameters', () => {
      expect(() => shellTool.build({ command: '' })).toThrow(
        'Command cannot be empty.',
      );
    });

    // 【補足】要約設定がある場合、モデル向け（llmContent）は LLM で要約した内容にし、
    // UI 表示（returnDisplay）は元の出力のままにすること。
    it('should summarize output when configured', async () => {
      (mockConfig.getSummarizeToolOutputConfig as Mock).mockReturnValue({
        [SHELL_TOOL_NAME]: { tokenBudget: 1000 },
      });
      vi.mocked(summarizer.summarizeToolOutput).mockResolvedValue(
        'summarized output',
      );

      const invocation = shellTool.build({ command: 'ls' });
      const promise = invocation.execute(mockAbortSignal);
      resolveExecutionPromise({
        output: 'long output',
        rawOutput: Buffer.from('long output'),
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 12345,
        executionMethod: 'child_process',
      });

      const result = await promise;

      expect(summarizer.summarizeToolOutput).toHaveBeenCalledWith(
        mockConfig,
        expect.any(String),
        mockAbortSignal,
      );
      expect(result.llmContent).toBe('summarized output');
      expect(result.returnDisplay).toBe('long output');
    });

    // 【補足】要約は情報が欠けるので、要約後も先頭に 'Exit code 127' を付け直し、失敗が見えるようにすること。
    it('should restore a failed exit status after summarization', async () => {
      (mockConfig.getSummarizeToolOutputConfig as Mock).mockReturnValue({
        [SHELL_TOOL_NAME]: { tokenBudget: 1000 },
      });
      vi.mocked(summarizer.summarizeToolOutput).mockResolvedValue(
        'summarized failure output',
      );

      const invocation = shellTool.build({ command: './missing-script.sh' });
      const promise = invocation.execute(mockAbortSignal);
      resolveExecutionPromise({
        output: 'missing-script.sh: No such file or directory',
        rawOutput: Buffer.from('missing-script.sh: No such file or directory'),
        exitCode: 127,
        signal: null,
        error: null,
        aborted: false,
        pid: 12345,
        executionMethod: 'child_process',
      });

      const result = await promise;

      expect(result.llmContent).toBe(
        'Exit code 127\nsummarized failure output',
      );
      expect(result.isError).toBe(true);
    });

    // 【補足】タイムアウトや出力上限による強制終了の理由は、要約後も先頭に残すこと。
    it.each([
      {
        timedOut: true,
        reason: 'Command timed out after 1s and was terminated.',
      },
      {
        outputLimitExceeded: true,
        reason: 'Command killed: output file exceeded 5GB.',
      },
    ])(
      'preserves the termination reason after summarization: $reason',
      async ({ reason, ...termination }) => {
        vi.mocked(mockConfig.getSummarizeToolOutputConfig).mockReturnValue({
          Bash: { tokenBudget: 100 },
        });
        vi.mocked(summarizer.summarizeToolOutput).mockResolvedValue(
          'partial output summary',
        );
        const promise = shellTool
          .build({ command: 'sleep 30', timeout: 1000 })
          .execute(mockAbortSignal);
        resolveShellExecution({
          ...termination,
          output: 'partial output',
          exitCode: 143,
        });
        const result = await promise;
        expect(result.llmContent).toBe(`${reason}\npartial output summary`);
        expect(result.isError).toBe(true);
      },
    );

    // 【補足】ユーザーのシェルモード実行は、要約設定があっても要約せずそのまま返すこと（ユーザーは正確な出力を期待する）。
    it('should not summarize user-initiated shell mode output', async () => {
      (mockConfig.getSummarizeToolOutputConfig as Mock).mockReturnValue({
        [SHELL_TOOL_NAME]: { tokenBudget: 1000 },
      });
      const invocation = shellTool.build({ command: 'ls' });
      const promise = invocation.executeWithContext!({
        signal: mockAbortSignal,
        invocationOrigin: 'user-shell',
      });
      resolveExecutionPromise({
        output: 'deterministic output',
        rawOutput: Buffer.from('deterministic output'),
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 12345,
        executionMethod: 'child_process',
      });

      const result = await promise;

      expect(summarizer.summarizeToolOutput).not.toHaveBeenCalled();
      expect(result.llmContent).toContain('deterministic output');
    });

    // 【補足】巨大出力がファイルに退避（spill）された場合の結果パイプライン全体を、本物の LocalToolCallExecutor で通して確認する:
    // 1. 出力全体が tool-outputs ディレクトリへ保存され、元のバイト列と完全一致する
    // 2. 表示とモデル向け内容に「Full output saved to: <パス>」と先頭/末尾プレビューが含まれる
    // 3. Bash 側で縮小済みなので汎用の切り詰め処理は動かない
    // 4. NUL 文字などがエスケープ（\x00）されず、JSON 往復しても内容が変わらない
    // 5. 終了コードが 0 以外なら is_error、タイムアウトならその旨が含まれる
    // 終了コード・空行だらけの中間部・タイムアウトの組み合わせを it.each で網羅する。
    it.each([
      [0, false, false],
      [1, false, false],
      [0, true, false],
      [143, false, true],
    ] as const)(
      'preserves a readable spill path through the result pipeline (exit %s, blank middle %s, timeout %s)',
      async (exitCode, blankMiddle, timedOut) => {
        const sourcePath = path.join(tempRootDir, 'large-task.output');
        const rawContent = Buffer.concat([
          Buffer.from('HEADER\n'),
          Buffer.from([0, 255, 254]),
          Buffer.from(
            (blankMiddle ? '\n'.repeat(40_000) : '汉'.repeat(15_000) + '😀') +
              '\n{"ok":true}',
          ),
        ]);
        const content = rawContent.toString('utf8');
        fs.writeFileSync(sourcePath, rawContent);
        (
          mockConfig.storage.getProjectTempDir as unknown as Mock
        ).mockReturnValue(tempRootDir);
        const invocation = shellTool.build({ command: 'large-output' });
        Object.assign(mockConfig, {
          getShellExecutionConfig: () => ({}),
          getFileHistoryManager: () => undefined,
          getHookSystem: () => undefined,
          getActiveModel: () => 'test-model',
        });
        const request = {
          callId: 'large-output-call',
          name: SHELL_TOOL_NAME,
          args: { command: 'large-output' },
          prompt_id: 'prompt-123',
        };
        const promise = new LocalToolCallExecutor(mockConfig).execute({
          call: {
            status: CoreToolCallStatus.Scheduled,
            request,
            tool: shellTool,
            invocation,
          },
          signal: mockAbortSignal,
          sessionId: 'session-123',
          onUpdateToolCall: vi.fn(),
        });
        resolveExecutionPromise({
          output: rawContent.subarray(0, 30_000).toString('utf8').trimEnd(),
          rawOutput: Buffer.alloc(0),
          outputFilePath: sourcePath,
          outputFileSize: rawContent.length,
          timedOut,
          exitCode,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
        });

        const { result, outputFile } = await promise;

        expect(result.data).toMatchObject({
          kind: timedOut ? 'cancelled' : 'completed',
          persistedOutput: {
            originalSizeBytes: rawContent.length,
            truncated: false,
          },
        });
        const persistedPath = (
          result.data?.['persistedOutput'] as { path: string }
        ).path;
        expect(fs.readFileSync(persistedPath, 'utf8')).toBe(content);
        expect(result.returnDisplay).toContain('Full output saved to:');
        expect(result.returnDisplay).toContain(
          'Preview (head and tail, up to 2000 characters):',
        );
        // Bash already reduced its output; the generic truncator does not run.
        // Bash ツール側で既に出力を縮小済みなので、汎用の出力切り詰め処理（truncator）は動かない（outputFile は undefined）。
        expect(outputFile).toBeUndefined();
        const completed = convertToolResultToCompletedToolCall(
          {
            request,
            tool: shellTool,
            invocation,
            result,
            error: undefined,
            cancelled: false,
            durationMs: 1,
          },
          'root',
          undefined,
        );
        const modelResult = completedToolCallToResult(completed);
        expect(modelResult.content).toBe(result.llmContent);
        expect(modelResult.content).toContain('Full output saved to:');
        expect(modelResult.content).toContain(persistedPath);
        expect(modelResult.content).toContain(
          'Preview (head and tail, up to 2000 characters):',
        );
        expect(modelResult.content).toContain('HEADER\n\0��');
        expect(modelResult.content).toContain('{"ok":true}');
        expect(modelResult.content).toContain('\0');
        expect(modelResult.content).not.toContain('\\x00');
        expect(JSON.parse(JSON.stringify(modelResult)).content).toBe(
          modelResult.content,
        );
        expect(fs.readFileSync(persistedPath)).toEqual(rawContent);
        expect(modelResult.content).not.toContain('binary output');
        expect(modelResult.is_error).toBe(exitCode !== 0);
        if (timedOut) {
          expect(modelResult.content).toContain('Command timed out after');
        }
        expect(modelResult.content).not.toContain('汉'.repeat(2000));
      },
    );

    // 【補足】無操作タイムアウト（inactivity timeout）が 0 以下なら、タイマーを開始しないこと。
    it('should NOT start a timeout if timeoutMs is <= 0', async () => {
      // Mock the timeout config to be 0
      // タイムアウト設定を 0 にモックする
      (mockConfig.getShellToolInactivityTimeout as Mock).mockReturnValue(0);

      vi.useFakeTimers();

      const invocation = shellTool.build({ command: 'sleep 10' });
      const promise = invocation.execute(mockAbortSignal);

      // Verify no timeout logic is triggered even after a long time
      // 長時間経ってもタイムアウト処理が起動しないことを確認する
      resolveShellExecution({
        output: 'finished',
        exitCode: 0,
      });

      await promise;
      // If we got here without aborting/timing out logic interfering, we're good.
      // We can also verify that setTimeout was NOT called for the inactivity timeout.
      // However, since we don't have direct access to the internal `resetTimeout`,
      // we can infer success by the fact it didn't abort.
      // ここまで中断やタイムアウト処理に邪魔されずに来られれば OK。
      // 無操作タイムアウト用の setTimeout が呼ばれていないことも確認したいが、内部の resetTimeout には
      // 直接アクセスできないため、中断されなかったという事実から成功と判断する。
    });

    // 【補足】実行中の出力を UI へ逐次送る updateOutput コールバックのテスト。
    // Date と setTimeout だけを偽タイマーにして、進捗表示の閾値（2000ms）を時間操作で越えさせる。
    describe('Streaming to `updateOutput`', () => {
      let updateOutputMock: Mock;
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        updateOutputMock = vi.fn();
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      // 【補足】2000ms の閾値を越えた後は、data イベントごとに最新の出力スナップショットが updateOutput に渡ること。
      it('should update output with progress snapshot data events', async () => {
        const invocation = shellTool.build({ command: 'cat file' });
        const promise = invocation.execute(mockAbortSignal, updateOutputMock);

        // Progress updates are gated behind SHELL_PROGRESS_THRESHOLD_MS (2000ms)
        // 進捗の更新は SHELL_PROGRESS_THRESHOLD_MS（2000ms）経過後にだけ送られる
        await vi.advanceTimersByTimeAsync(2000);

        mockShellOutputCallback({ type: 'data', chunk: 'line1\n' });
        expect(updateOutputMock).toHaveBeenCalledExactlyOnceWith('line1\n');

        mockShellOutputCallback({ type: 'data', chunk: 'line1\nline2\n' });
        expect(updateOutputMock).toHaveBeenCalledTimes(2);
        expect(updateOutputMock).toHaveBeenLastCalledWith('line1\nline2\n');

        resolveExecutionPromise({
          rawOutput: Buffer.from(''),
          output: 'line1\nline2\n',
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
        });
        await promise;
      });

      // 【補足】data イベントに行数・バイト数が付いている場合、updateOutput には isShellLiveOutput=true の
      // オブジェクト（出力 + totalLines + totalBytes）が渡ること。行数が無いイベントでは totalLines=undefined になる。
      it('should include shell progress metadata in live output updates', async () => {
        const invocation = shellTool.build({ command: 'cat file' });
        const promise = invocation.execute(mockAbortSignal, updateOutputMock);

        // Progress updates are gated behind SHELL_PROGRESS_THRESHOLD_MS (2000ms)
        // 進捗の更新は SHELL_PROGRESS_THRESHOLD_MS（2000ms）経過後にだけ送られる
        await vi.advanceTimersByTimeAsync(2000);

        mockShellOutputCallback({
          type: 'data',
          chunk: 'test\n'.repeat(100),
          totalLines: 100,
          totalBytes: 500,
        });
        expect(updateOutputMock).toHaveBeenCalledExactlyOnceWith({
          isShellLiveOutput: true,
          output: 'test\n'.repeat(100),
          totalLines: 100,
          totalBytes: 500,
        });

        mockShellOutputCallback({
          type: 'data',
          chunk: 'test\n'.repeat(100),
          totalLines: 101,
          totalBytes: 505,
        });
        expect(updateOutputMock).toHaveBeenCalledTimes(2);
        expect(updateOutputMock).toHaveBeenLastCalledWith({
          isShellLiveOutput: true,
          output: 'test\n'.repeat(100),
          totalLines: 101,
          totalBytes: 505,
        });

        mockShellOutputCallback({
          type: 'data',
          chunk: 'tail',
          totalBytes: 10_000_000,
        });
        expect(updateOutputMock).toHaveBeenLastCalledWith({
          isShellLiveOutput: true,
          output: 'tail',
          totalLines: undefined,
          totalBytes: 10_000_000,
        });

        resolveExecutionPromise({
          rawOutput: Buffer.from(''),
          output: 'test\n'.repeat(101),
          exitCode: 0,
          signal: null,
          error: null,
          aborted: false,
          pid: 12345,
          executionMethod: 'child_process',
        });
        await promise;
      });

      // 【補足】バックグラウンド実行のコマンドは、出力を UI に逐次表示しないこと（タスク一覧側で確認する）。
      it('should NOT call updateOutput if the command is backgrounded', async () => {
        const invocation = shellTool.build({
          command: 'sleep 10',
          run_in_background: true,
        });
        const promise = invocation.execute(mockAbortSignal, updateOutputMock);

        mockShellOutputCallback({ type: 'data', chunk: 'some output' });
        expect(updateOutputMock).not.toHaveBeenCalled();

        await promise;
        expect(mockShellExecutionService.mock.calls[0][4]).toEqual(
          expect.objectContaining({
            startInBackground: { reason: 'model' },
          }),
        );
      });
    });
  });

  // 【補足】コマンド（例: cd ..）でシェルの作業ディレクトリがワークスペース外へ逸れた（drift）場合に、
  // 元のディレクトリへ戻して注意書きを付ける機能のテスト。ワークスペース外で後続コマンドが動くのを防ぐ安全策。
  // このグループ内の resolveShellExecution は外側と同じ内容のローカル定義。
  describe('CWD reset on drift', () => {
    const mockAbortSignal = new AbortController().signal;

    const resolveShellExecution = (
      result: Partial<ShellExecutionResult> = {},
    ) => {
      const fullResult: ShellExecutionResult = {
        rawOutput: Buffer.from(result.output || ''),
        output: 'Success',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 12345,
        executionMethod: 'child_process',
        ...result,
      };
      resolveExecutionPromise(fullResult);
    };

    let outsideDir: string;

    beforeEach(() => {
      outsideDir = realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'shell-drift-')),
      );
    });

    afterEach(() => {
      if (fs.existsSync(outsideDir)) {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    });

    // 【補足】ワークスペース外に逸れていたら、実行後に元の CWD へ戻し、stderr と表示に 'Shell cwd was reset' を付けること。
    it('resets CWD and appends notice when command leaves workspace', async () => {
      // Simulate the shell having drifted outside the workspace before
      // the next command runs.
      // 次のコマンドが走る前に、シェルがワークスペース外へ逸れていた状況を再現する。
      setCwd(outsideDir);
      expect(getCwd()).toBe(outsideDir);

      const invocation = shellTool.build({ command: 'true' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution();
      const result = await promise;

      // CWD must be back inside the workspace.
      // setCwd realpaths its input, so getCwd() may have a /private prefix
      // on macOS while getOriginalCwd() does not. Compare resolved paths.
      // CWD はワークスペース内に戻っていなければならない。
      // setCwd は入力を realpath（実パス）に解決するため、macOS では getCwd() に /private 接頭辞が付く一方、
      // getOriginalCwd() には付かないことがある。そのため解決済みのパス同士で比較する。
      expect(getCwd()).toBe(realpathSync(getOriginalCwd()));

      const data = result.data as { stderr: string };
      expect(data.stderr).toContain(
        `Shell cwd was reset to ${getOriginalCwd()}`,
      );
      expect(result.returnDisplay as string).toContain(
        `Shell cwd was reset to ${getOriginalCwd()}`,
      );
    });

    // 【補足】サブエージェント経路（preventCwdChanges=true）では CWD をリセットせず、注意書きも付けないこと。
    // `import('...').ShellExecutionConfig` は型だけをインラインで参照する TypeScript の書き方（実行時の import ではない）。
    it('does NOT reset or annotate when preventCwdChanges is set (subagent path)', async () => {
      setCwd(outsideDir);

      const invocation = shellTool.build({ command: 'true' });
      const promise = invocation.execute(mockAbortSignal, undefined, {
        shellExecutionConfig: {
          preventCwdChanges: true,
        } as unknown as import('../services/shellExecutionService.js').ShellExecutionConfig,
      });
      resolveShellExecution();
      const result = await promise;

      // CWD must NOT be reset
      // CWD はリセットされてはならない
      expect(getCwd()).toBe(outsideDir);

      const data = result.data as { stderr: string };
      expect(data.stderr ?? '').not.toContain('Shell cwd was reset');
      expect((result.returnDisplay as string) ?? '').not.toContain(
        'Shell cwd was reset',
      );
    });

    // 【補足】CWD が逸れていなければ何もしない（注意書きも付けない）こと。
    it('no-ops when CWD has not drifted', async () => {
      const invocation = shellTool.build({ command: 'true' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution();
      const result = await promise;

      const data = result.data as { stderr: string };
      expect(data.stderr ?? '').not.toContain('Shell cwd was reset');
      expect((result.returnDisplay as string) ?? '').not.toContain(
        'Shell cwd was reset',
      );
    });
  });

  // 【補足】モデルに見せるツール説明文のテスト。toMatchSnapshot() は __snapshots__ に保存した前回の出力と比較し、
  // 説明文の意図しない変化を検出する。Windows では Git Bash（POSIX sh）で動く旨を明記する。
  describe('getDescription', () => {
    it('should include the Git Bash description on windows', () => {
      mockPlatform.mockReturnValue('win32');
      const shellTool = new ShellTool(mockConfig);
      expect(shellTool.description).toContain(
        'This tool runs Git Bash (POSIX sh), not cmd.exe or PowerShell.',
      );
      expect(shellTool.description).toMatchSnapshot();
    });

    it('should omit the Git Bash description when not on windows', () => {
      mockPlatform.mockReturnValue('linux');
      const shellTool = new ShellTool(mockConfig);
      expect(shellTool.description).not.toContain(
        'This tool runs Git Bash (POSIX sh), not cmd.exe or PowerShell.',
      );
      expect(shellTool.description).toMatchSnapshot();
    });

    // 【補足】現行の説明文に含まれるべき文言（find は . から検索、git の前に cd を付けない）と、
    // 旧版の文言（Efficiency Guidelines 等）が含まれないことを確認する。
    it('should use the full Bash-first description', () => {
      mockPlatform.mockReturnValue('linux');
      const shellTool = new ShellTool(mockConfig);

      expect(shellTool.description).not.toContain('Efficiency Guidelines:');
      expect(shellTool.description).not.toContain(
        'When issuing multiple commands:',
      );
      expect(shellTool.description).not.toContain(
        'Avoid using this tool to run `find`, `grep`',
      );
      expect(shellTool.description).toContain(
        'When running `find`, search from `.`',
      );
      expect(shellTool.description).toContain(
        'never prepend `cd <current-directory>` to a `git` command',
      );
    });
  });

  // 【補足】UI の確認ダイアログ等に出すタイトル（コマンドのみ）と説明（CWD・description・background の有無）の形式を確認する。
  describe('getDisplayTitle and getExplanation', () => {
    it('should return only the command for getDisplayTitle', () => {
      const invocation = shellTool.build({
        command: 'echo hello',
        description: 'prints hello',
        run_in_background: true,
      });
      expect(invocation.getDisplayTitle?.()).toBe('echo hello');
    });

    it('should return the context for getExplanation', () => {
      const invocation = shellTool.build({
        command: 'echo hello',
        description: 'prints hello',
        run_in_background: true,
      });
      expect(invocation.getExplanation?.()).toBe(
        `[current working directory ${tempRootDir}] (prints hello) [background]`,
      );
    });

    it('should construct explanation without optional parameters', () => {
      const invocation = shellTool.build({
        command: 'echo hello',
      });
      expect(invocation.getExplanation?.()).toBe(
        `[current working directory ${tempRootDir}]`,
      );
    });
  });

  // 【補足】invocation の説明は、モデルが付けた description が空白でなければそれを、空/空白ならコマンド自体を返す。
  describe('invocation getDescription', () => {
    it('should return the description if it is present and not empty whitespace', () => {
      const invocation = shellTool.build({
        command: 'echo hello',
        description: 'prints hello',
      });
      expect(invocation.getDescription()).toBe('prints hello');
    });

    it('should return the raw command if description is an empty string', () => {
      const invocation = shellTool.build({
        command: 'echo hello',
        description: '',
      });
      expect(invocation.getDescription()).toBe('echo hello');
    });

    it('should return the raw command if description is just whitespace', () => {
      const invocation = shellTool.build({
        command: 'echo hello',
        description: '   ',
      });
      expect(invocation.getDescription()).toBe('echo hello');
    });
  });

  // 【補足】モデルに返す llmContent の書式テスト。トークン節約のため成功時は出力だけを返し、
  // Command: / Directory: / Exit Code: などの余計な見出しは付けない。失敗時は 'Exit code N' や 'Signal: N' を先頭に付ける。
  describe('llmContent output format', () => {
    const mockAbortSignal = new AbortController().signal;

    const resolveShellExecution = (
      result: Partial<ShellExecutionResult> = {},
    ) => {
      const fullResult: ShellExecutionResult = {
        rawOutput: Buffer.from(result.output || ''),
        output: 'Success',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 12345,
        executionMethod: 'child_process',
        ...result,
      };
      resolveExecutionPromise(fullResult);
    };

    it('should not include Command in output', async () => {
      const invocation = shellTool.build({ command: 'echo hello' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution({ output: 'hello', exitCode: 0 });

      const result = await promise;
      expect(result.llmContent).not.toContain('Command:');
    });

    it('should not include Directory in output', async () => {
      const invocation = shellTool.build({ command: 'ls' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution({ output: 'file.txt', exitCode: 0 });

      const result = await promise;
      expect(result.llmContent).not.toContain('Directory:');
    });

    it('should not include Exit Code when command succeeds (exit code 0)', async () => {
      const invocation = shellTool.build({ command: 'echo hello' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution({ output: 'hello', exitCode: 0 });

      const result = await promise;
      expect(result.llmContent).not.toContain('Exit Code:');
    });

    // 【補足】終了コード 1 で出力が空なら llmContent は 'Exit code 1' だけになり、isError=true（意味的なエラー）が付くこと。
    it('should prefix the exit code and mark a failed command as a semantic error', async () => {
      const invocation = shellTool.build({ command: 'false' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution({ output: '', exitCode: 1 });

      const result = await promise;
      expect(result.llmContent).toBe('Exit code 1');
      expect(result.isError).toBe(true);
      expect(result.data).toMatchObject({
        stdout: '',
        exitCode: 1,
        isError: true,
      });
    });

    // 【補足】rg（ripgrep）の終了コード 1 は「マッチなし」を意味する正常な結果なので、エラー扱いせず
    // 'No matches found' と解釈（returnCodeInterpretation）して返すこと。コマンドごとの終了コードの意味を考慮している。
    it('treats an expected non-zero status as a successful result', async () => {
      const invocation = shellTool.build({ command: 'rg missing-pattern' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution({ output: '', exitCode: 1 });

      const result = await promise;
      expect(result.isError).toBeUndefined();
      expect(result.llmContent).toContain('No matches found');
      expect(result.llmContent).not.toContain('Exit code 1');
      expect(result.data).toMatchObject({
        stdout: '',
        exitCode: 1,
        returnCodeInterpretation: 'No matches found',
      });
      expect(result.data).not.toHaveProperty('isError');
    });

    it('should not include Error when there is no process error', async () => {
      const invocation = shellTool.build({ command: 'echo hello' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution({ output: 'hello', exitCode: 0, error: null });

      const result = await promise;
      expect(result.llmContent).not.toContain('Error:');
    });

    // 【補足】プロセス起動エラー（spawn ENOENT＝コマンドが見つからない）の内容は含めるが、'Error:' 見出しは付けないこと。
    it('should include Error when there is a process error', async () => {
      const invocation = shellTool.build({ command: 'bad-command' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution({
        output: '',
        exitCode: 1,
        error: new Error('spawn ENOENT'),
      });

      const result = await promise;
      expect(result.llmContent).toContain('spawn ENOENT');
      expect(result.llmContent).not.toContain('Error:');
    });

    it('should not include Signal when there is no signal', async () => {
      const invocation = shellTool.build({ command: 'echo hello' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution({ output: 'hello', exitCode: 0, signal: null });

      const result = await promise;
      expect(result.llmContent).not.toContain('Signal:');
    });

    // 【補足】シグナルで殺された場合は 'Signal: 9' を返し、エラー扱いにすること。
    it('should include Signal when process was killed by signal', async () => {
      const invocation = shellTool.build({ command: 'sleep 10' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution({
        output: '',
        exitCode: null,
        signal: 9, // SIGKILL （強制終了シグナル）
      });

      const result = await promise;
      expect(result.llmContent).toBe('Signal: 9');
      expect(result.isError).toBe(true);
    });

    it('should not include Process Group PGID when pid is not set', async () => {
      const invocation = shellTool.build({ command: 'echo hello' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution({ output: 'hello', exitCode: 0, pid: undefined });

      const result = await promise;
      expect(result.llmContent).not.toContain('Process Group PGID:');
    });

    it('should have minimal output for successful command', async () => {
      const invocation = shellTool.build({ command: 'echo hello' });
      const promise = invocation.execute(mockAbortSignal);
      resolveShellExecution({ output: 'hello', exitCode: 0, pid: undefined });

      const result = await promise;
      expect(result.llmContent).toBe('hello');
    });
  });

  // 【補足】実行前の権限確認ダイアログ用の詳細（confirmation-details-builder.ts）のテスト。
  // rootCommand には複合コマンドを分解した各サブコマンドの先頭コマンド名が並ぶ（リダイレクト・パイプも正しく扱う）。
  // ユーザーが「どのコマンドを許可するか」を判断する材料になる。
  describe('buildConfirmationDetails', () => {
    it('should annotate sub-commands with redirection correctly', async () => {
      const shellTool = new ShellTool(mockConfig);
      const command = 'mkdir -p baz && echo "hello" > baz/test.md && ls';

      const details = await buildConfirmationDetails(
        shellTool,
        { command },
        undefined,
      );

      expect(details).not.toBe(false);
      if (details && details.type === 'exec') {
        expect(details.rootCommand).toBe('mkdir, echo, ls');
      }
    });

    it('should annotate all redirected sub-commands', async () => {
      const shellTool = new ShellTool(mockConfig);
      const command = 'cat < input.txt && grep "foo" > output.txt';

      const details = await buildConfirmationDetails(
        shellTool,
        { command },
        undefined,
      );

      expect(details).not.toBe(false);
      if (details && details.type === 'exec') {
        expect(details.rootCommand).toBe('cat, grep');
      }
    });

    it('should annotate sub-commands with pipes correctly', async () => {
      const shellTool = new ShellTool(mockConfig);
      const command = 'ls | grep "baz"';

      const details = await buildConfirmationDetails(
        shellTool,
        { command },
        undefined,
      );

      expect(details).not.toBe(false);
      if (details && details.type === 'exec') {
        expect(details.rootCommand).toBe('ls, grep');
      }
    });
  });

  // 【補足】LLM に渡すツールスキーマ（名前・説明・パラメータ定義）のテスト。
  // モデル ID や環境変数（簡易システムプロンプト、PTY 機能）によって説明文やパラメータが変わる。
  describe('getSchema', () => {
    it('should return the base schema when no modelId is provided', () => {
      const schema = shellTool.getSchema();
      expect(schema.name).toBe(SHELL_TOOL_NAME);
      expect(schema.description).toMatchSnapshot();
    });

    it('should return the schema when modelId is provided', () => {
      const modelId = 'gemini-2.0-flash';
      const schema = shellTool.getSchema(modelId);
      expect(schema.name).toBe(SHELL_TOOL_NAME);
      expect(schema.description).toMatchSnapshot();
    });

    // 【補足】簡易システムプロンプト（SIMPLE_SYSTEM_PROMPT_ENV）が有効な軽量モデル向けには、要点だけの短い説明文を使うこと。
    // 必要な指示（タイムアウト値、Monitor の使い方、Git の注意など）は残し、詳細な節は含めない。
    // PTY 機能を有効にすると PTY 用の注意書きが加わることも確認する。
    it('should return the compact Bash description for Lean models', () => {
      vi.stubEnv(SIMPLE_SYSTEM_PROMPT_ENV, '1');
      vi.stubEnv(ENV_ENABLE_BASH_PTY_TOOLS, '0');

      const schema = shellTool.getSchema('lean-model');
      const description = schema.description ?? '';

      expect(schema.parametersJsonSchema).not.toHaveProperty(
        'properties.dir_path',
      );
      expect(description).toContain('A successful foreground command');
      expect(description).toContain('default 600000, max 7200000');
      expect(description).toContain('Command output is displayed to you');
      expect(description).toContain('Use Monitor with an `until` loop');
      expect(description).toContain('# Git');
      expect(description).toContain('when it is installed');
      expect(description).toContain('people you intend to notify');
      expect(description).toContain(
        'attribution lines supplied in a system reminder',
      );
      expect(description).not.toContain('BashInput');
      expect(description).not.toContain('# Instructions');
      expect(description).not.toContain('# Committing changes with git');

      vi.stubEnv(ENV_ENABLE_BASH_PTY_TOOLS, '1');
      expect(shellTool.getSchema('lean-model').description).toContain(
        'Use `timeout` and `run_in_background` with non-PTY commands.',
      );
    });

    // 【補足】PTY 機能が無効なら pty / cols / rows パラメータと BashInput 等の関連ツールへの言及を隠すこと。
    // 使えない機能をモデルに見せると、存在しない呼び出しを試みてしまうため。
    it('should hide PTY parameters and guidance when Bash PTY tools are disabled', () => {
      delete process.env[ENV_ENABLE_BASH_PTY_TOOLS];
      const schema = shellTool.getSchema();
      const properties =
        (
          schema.parametersJsonSchema as {
            properties?: Record<string, unknown>;
          }
        )?.properties ?? {};

      expect(properties).not.toHaveProperty('pty');
      expect(properties).not.toHaveProperty('cols');
      expect(properties).not.toHaveProperty('rows');
      expect(schema.description).not.toContain('BashInput');
      expect(schema.description).not.toContain('BashOutput');
      expect(schema.description).not.toContain('BashResize');
    });

    // 【補足】PTY 機能が有効なら、それらのパラメータと案内を公開すること。
    it('should expose PTY parameters and guidance when Bash PTY tools are enabled', () => {
      process.env[ENV_ENABLE_BASH_PTY_TOOLS] = '1';
      const schema = shellTool.getSchema();
      const properties =
        (
          schema.parametersJsonSchema as {
            properties?: Record<string, unknown>;
          }
        )?.properties ?? {};

      expect(properties).toHaveProperty('pty');
      expect(properties).toHaveProperty('cols');
      expect(properties).toHaveProperty('rows');
      expect(schema.description).toContain('BashInput');
      expect(schema.description).toContain('BashOutput');
      expect(schema.description).toContain('BashResize');
    });
  });
});
