/**
 * Unit tests for ProcessTransport
 * Tests subprocess lifecycle management and IPC
 *
 * 日本語
 * ProcessTransport のユニットテスト。
 * サブプロセス（子プロセス）のライフサイクル管理とプロセス間通信（IPC）を検証する。
 */

// 【補足】このファイルの役割: ProcessTransport（packages/sdk-typescript/src/transport/ProcessTransport.ts）のテスト。
// ProcessTransport は SDK が qwen CLI を子プロセスとして起動し、stdin に JSON Lines（1 行 1 JSON）を書き込み、
// stdout から JSON Lines を読み取って通信するトランスポート。src/query/createQuery.ts で生成され Query に渡される。
// 本テストでは実プロセスを起動せず、node:child_process の spawn/fork、CLI パス解決（cliPath）、
// JSON Lines パーサー（jsonLines）をモックし、主に次を検証する:
//   1. オプション → CLI 引数（--system-prompt、--resume など）への変換
//   2. 終了処理: close() で SIGTERM → 5 秒後も残っていれば SIGKILL へエスカレーション
//   3. waitForExit() / exitError: 終了コードやシグナルから「正常終了」か「異常終了」かを判定する規則
//   4. 書き込み・読み取り、環境変数・cwd・stderr の扱い、親プロセス終了時の後始末
//   5. FORK_MODE（child_process.fork + IPC チャネル）での起動方法
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { ProcessTransport } from '../../src/transport/ProcessTransport.js';
import { AbortError } from '../../src/types/errors.js';
import type { TransportOptions } from '../../src/types/types.js';
import { Readable, Writable } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as childProcess from 'node:child_process';
import * as cliPath from '../../src/utils/cliPath.js';
import * as jsonLines from '../../src/utils/jsonLines.js';

// Mock modules
// モジュールをモックする
// 【補足】vi.mock はファイル先頭に巻き上げ（hoist）られ、import より先に適用される。これにより
// ProcessTransport 内部の spawn/fork 呼び出しは本物の子プロセスを作らず、テストが返り値を制御できる。
// vi.mocked() は「モック化された関数」として型付けし直すだけのヘルパー（実行時の処理は無い）。
vi.mock('node:child_process');
vi.mock('../../src/utils/cliPath.js');
vi.mock('../../src/utils/jsonLines.js');

const mockSpawn = vi.mocked(childProcess.spawn);
const mockFork = vi.mocked(childProcess.fork);
const mockPrepareSpawnInfo = vi.mocked(cliPath.prepareSpawnInfo);
const mockParseJsonLinesStream = vi.mocked(jsonLines.parseJsonLinesStream);

// Helper function to create a mock child process with optional overrides
// 偽の子プロセス（ChildProcess）を作るヘルパー関数。overrides で任意のプロパティを上書きできる
// 【補足】EventEmitter に stdin/stdout/stderr・pid・kill などを Object.assign で付け足して、
// ChildProcess に見えるオブジェクトを作る。'close' や 'error' イベントは emit() で手動発火して
// 「プロセスが終了した」状況を再現する。複数の子プロセスを区別したいテストで使う。
function createMockChildProcess(
  overrides: Partial<ChildProcess> = {},
): ChildProcess & EventEmitter {
  const mockStdin = new Writable({
    write: vi.fn((chunk, encoding, callback) => {
      if (typeof callback === 'function') callback();
      return true;
    }),
  });
  const mockWriteFn = vi.fn((chunk, encoding, callback) => {
    if (typeof callback === 'function') callback();
    return true;
  });
  mockStdin.write = mockWriteFn as unknown as typeof mockStdin.write;

  const mockStdout = new Readable({ read: vi.fn() });
  const mockStderr = new Readable({ read: vi.fn() });

  const baseProcess = Object.assign(new EventEmitter(), {
    stdin: mockStdin,
    stdout: mockStdout,
    stderr: mockStderr,
    pid: 12345,
    killed: false,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
    send: vi.fn(),
    disconnect: vi.fn(),
    unref: vi.fn(),
    ref: vi.fn(),
    connected: false,
    stdio: [mockStdin, mockStdout, mockStderr, null, null],
    spawnargs: [],
    spawnfile: 'qwen',
    channel: null,
    ...overrides,
  }) as unknown as ChildProcess & EventEmitter;

  return baseProcess;
}

describe('ProcessTransport', () => {
  let mockChildProcess: ChildProcess & EventEmitter;
  let mockStdin: Writable;
  let mockStdout: Readable;
  let mockStderr: Readable;

  beforeEach(() => {
    vi.clearAllMocks();

    // Clean up environment variables for FORK_MODE tests
    // FORK_MODE テストのために環境変数を掃除する
    // 【補足】FORK_MODE や process.versions.electron は ProcessTransport の起動方式の分岐条件。
    // 前のテストの設定が残ると spawn/fork の選択が変わるため、毎回消してから始める。
    delete process.env.FORK_MODE;
    delete (process.versions as { electron?: string }).electron;

    const mockWriteFn = vi.fn((chunk, encoding, callback) => {
      if (typeof callback === 'function') callback();
      return true;
    });

    mockStdin = new Writable({
      write: mockWriteFn,
    });
    // Override write with a spy so we can track calls
    // 呼び出しを追跡できるよう write をスパイ（モック関数）で上書きする
    mockStdin.write = mockWriteFn as unknown as typeof mockStdin.write;

    mockStdout = new Readable({ read: vi.fn() });
    mockStderr = new Readable({ read: vi.fn() });

    mockChildProcess = Object.assign(new EventEmitter(), {
      stdin: mockStdin,
      stdout: mockStdout,
      stderr: mockStderr,
      pid: 12345,
      killed: false,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
      send: vi.fn(),
      disconnect: vi.fn(),
      unref: vi.fn(),
      ref: vi.fn(),
      connected: false,
      stdio: [mockStdin, mockStdout, mockStderr, null, null],
      spawnargs: [],
      spawnfile: 'qwen',
      channel: null,
    }) as unknown as ChildProcess & EventEmitter;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】生成と初期化のテスト。TransportOptions の各項目が CLI 引数に正しく変換されること
  // （常に --input-format/--output-format stream-json で JSON Lines 通信モードにする等）、
  // 未指定のオプションでは余計なフラグを出さないこと、AbortController の扱いを検証する。
  // mockPrepareSpawnInfo は「CLI をどう起動するか（native 実行ファイル / node / bun）」の解決結果を偽装している。
  describe('Construction and Initialization', () => {
    // 【補足】Transport を 12 個作っても process の 'exit' リスナーが 1 個しか増えないこと。
    // インスタンスごとに登録すると Node.js の MaxListenersExceededWarning（既定上限 10）が出てしまうため、
    // 全インスタンス共通のハンドラーを 1 つだけ登録する設計になっている。
    it('should not add one process exit listener per transport instance', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });

      const transports: ProcessTransport[] = [];
      const initialExitListeners = process.listeners('exit').length;

      for (let i = 0; i < 12; i++) {
        mockSpawn.mockReturnValue(createMockChildProcess());
        transports.push(
          new ProcessTransport({
            pathToQwenExecutable: 'qwen',
          }),
        );
      }

      const finalExitListeners = process.listeners('exit').length;
      expect(finalExitListeners - initialExitListeners).toBeLessThanOrEqual(1);

      await Promise.all(transports.map((transport) => transport.close()));
    });

    it('should create transport with required options', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      expect(transport).toBeDefined();
      expect(transport.isReady).toBe(true);
      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining([
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
        ]),
        expect.objectContaining({
          stdio: ['pipe', 'pipe', 'ignore'],
        }),
      );
    });

    it('should build CLI arguments correctly with all options', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        model: 'qwen-max',
        permissionMode: 'auto-edit',
        maxSessionTurns: 10,
        coreTools: ['read_file', 'write_file'],
        excludeTools: ['web_fetch'],
        authType: 'api-key',
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining([
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--model',
          'qwen-max',
          '--approval-mode',
          'auto-edit',
          '--max-session-turns',
          '10',
          '--core-tools',
          'read_file,write_file',
          '--exclude-tools',
          'web_fetch',
          '--auth-type',
          'api-key',
        ]),
        expect.any(Object),
      );
    });

    it('should pass systemPrompt through --system-prompt', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        systemPrompt: 'You are a test system prompt.',
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining([
          '--system-prompt',
          'You are a test system prompt.',
        ]),
        expect.any(Object),
      );
    });

    it('should pass appendSystemPrompt through --append-system-prompt', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        appendSystemPrompt: 'Be extra concise.',
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining(['--append-system-prompt', 'Be extra concise.']),
        expect.any(Object),
      );
    });

    it('should pass both systemPrompt and appendSystemPrompt when provided', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        systemPrompt: 'Override prompt',
        appendSystemPrompt: 'Append prompt',
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining([
          '--system-prompt',
          'Override prompt',
          '--append-system-prompt',
          'Append prompt',
        ]),
        expect.any(Object),
      );
    });

    it('should include --resume argument when provided', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        resume: '123e4567-e89b-12d3-a456-426614174000',
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining([
          '--resume',
          '123e4567-e89b-12d3-a456-426614174000',
        ]),
        expect.any(Object),
      );
    });

    it('should include --session-id argument when sessionId is provided without resume', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        sessionId: '123e4567-e89b-12d3-a456-426614174000',
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining([
          '--session-id',
          '123e4567-e89b-12d3-a456-426614174000',
        ]),
        expect.any(Object),
      );
    });

    it('should pass forkSession through --fork-session', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        forkSession: true,
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining(['--fork-session']),
        expect.any(Object),
      );
    });

    it('should pass maxToolCalls through --max-tool-calls', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        maxToolCalls: 25,
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining(['--max-tool-calls', '25']),
        expect.any(Object),
      );
    });

    it('should pass maxSubagentDepth through --max-subagent-depth', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        maxSubagentDepth: 5,
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining(['--max-subagent-depth', '5']),
        expect.any(Object),
      );
    });

    it('should pass includeDirectories through --include-directories', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        includeDirectories: ['/tmp/a', '/tmp/b'],
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining(['--include-directories', '/tmp/a,/tmp/b']),
        expect.any(Object),
      );
    });

    it('should pass extraArgs directly', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        extraArgs: ['--verbose', '--some-flag'],
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining(['--verbose', '--some-flag']),
        expect.any(Object),
      );
    });

    it('should pass extensions through --extensions', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        extensions: ['ext1', 'ext2'],
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining(['--extensions', 'ext1,ext2']),
        expect.any(Object),
      );
    });

    it('should pass fallbackModel through --fallback-model', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        fallbackModel: ['model-a', 'model-b'],
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining(['--fallback-model', 'model-a,model-b']),
        expect.any(Object),
      );
    });

    it('should pass proxy through --proxy', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        proxy: 'http://localhost:8080',
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining(['--proxy', 'http://localhost:8080']),
        expect.any(Object),
      );
    });

    it('should pass boolean flags through (sandbox, safeMode, insecure, worktree)', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        sandbox: true,
        safeMode: true,
        insecure: true,
        worktree: true,
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining([
          '--sandbox=true',
          '--safe-mode',
          '--insecure',
          '--worktree',
        ]),
        expect.any(Object),
      );
    });

    // 【補足】extraArgs の自由テキスト（プロンプト）が --sandbox=true の値として誤解釈されないよう、
    // --sandbox は値付きの 1 トークン（--sandbox=true）で渡し、その後ろに extraArgs を並べること。
    it('keeps text extraArgs separate from automatic sandbox selection', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      new ProcessTransport({
        pathToQwenExecutable: 'qwen',
        sandbox: true,
        extraArgs: ['explain the parser'],
      });

      const args = mockSpawn.mock.calls[0][1] as string[];
      expect(args.slice(-2)).toEqual(['--sandbox=true', 'explain the parser']);
    });

    it('should pass disabledSlashCommands through --disabled-slash-commands', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        disabledSlashCommands: ['cmd1', 'cmd2'],
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining(['--disabled-slash-commands', 'cmd1,cmd2']),
        expect.any(Object),
      );
    });

    it('should pass allowedMcpServerNames through --allowed-mcp-server-names', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        allowedMcpServerNames: ['server1', 'server2'],
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.arrayContaining([
          '--allowed-mcp-server-names',
          'server1,server2',
        ]),
        expect.any(Object),
      );
    });

    it('should not emit optional flags when options are unset', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      new ProcessTransport(options);

      const spawnCall = mockSpawn.mock.calls[0];
      const args = spawnCall?.[1] as string[];

      const absentFlags = [
        '--sandbox',
        '--sandbox=true',
        '--safe-mode',
        '--insecure',
        '--worktree',
        '--fork-session',
        '--max-tool-calls',
        '--max-subagent-depth',
        '--include-directories',
        '--extensions',
        '--allowed-mcp-server-names',
        '--fallback-model',
        '--proxy',
        '--disabled-slash-commands',
        '--resume',
        '--session-id',
        '--continue',
      ];

      for (const flag of absentFlags) {
        expect(args).not.toContain(flag);
      }
    });

    it('should throw if aborted before initialization', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });

      const abortController = new AbortController();
      abortController.abort();

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        abortController,
      };

      expect(() => new ProcessTransport(options)).toThrow(AbortError);
      expect(() => new ProcessTransport(options)).toThrow(
        'Transport start aborted',
      );
    });

    it('should use provided AbortController', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const abortController = new AbortController();
      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        abortController,
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.any(Array),
        expect.objectContaining({
          signal: abortController.signal,
        }),
      );
    });

    it('should create default AbortController if not provided', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.any(Array),
        expect.objectContaining({
          signal: expect.any(AbortSignal),
        }),
      );
    });
  });

  // 【補足】子プロセスのライフサイクル:
  // - 生成時に即座に spawn し、isReady=true。プロセスの 'error' で isReady=false。
  // - close() は SIGTERM（終了要求）を送り、5 秒（偽タイマーで進める）経っても終了しなければ SIGKILL（強制終了）。
  //   abort による終了でも同様。SIGTERM 後に killed が true になっても（Node は送信成功で killed=true にする）
  //   エスカレーションは行う。すぐ終了した場合はタイマーを解除して SIGKILL を送らない。
  // - waitForExit() は終了を待ち、非 0 終了コードやシグナル終了は Error、abort なら AbortError で reject する。
  describe('Lifecycle Management', () => {
    it('should spawn subprocess during construction', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledTimes(1);
    });

    it('should set isReady to true after successful initialization', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      expect(transport.isReady).toBe(true);
    });

    it('should set isReady to false on process error', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      mockChildProcess.emit('error', new Error('Spawn failed'));

      expect(transport.isReady).toBe(false);
      expect(transport.exitError).toBeDefined();
    });

    it('should close subprocess gracefully with SIGTERM', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      await transport.close();

      expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGTERM');
    });

    it('should force kill with SIGKILL after timeout', async () => {
      vi.useFakeTimers();

      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      await transport.close();

      vi.advanceTimersByTime(5000);

      expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('should escalate abort-triggered SIGTERM to SIGKILL after timeout', () => {
      vi.useFakeTimers();

      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });

      mockChildProcess.kill = vi.fn((signal?: NodeJS.Signals | number) => {
        if (signal === 'SIGTERM') {
          mockChildProcess.killed = true;
        }
        return true;
      }) as unknown as typeof mockChildProcess.kill;
      mockSpawn.mockReturnValue(mockChildProcess);

      const abortController = new AbortController();
      new ProcessTransport({
        pathToQwenExecutable: 'qwen',
        abortController,
      });

      abortController.abort();

      expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGTERM');

      vi.advanceTimersByTime(5000);

      expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('should escalate close-triggered SIGTERM even after killed becomes true', async () => {
      vi.useFakeTimers();

      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });

      mockChildProcess.kill = vi.fn((signal?: NodeJS.Signals | number) => {
        if (signal === 'SIGTERM') {
          mockChildProcess.killed = true;
        }
        return true;
      }) as unknown as typeof mockChildProcess.kill;
      mockSpawn.mockReturnValue(mockChildProcess);

      const transport = new ProcessTransport({
        pathToQwenExecutable: 'qwen',
      });

      await transport.close();

      expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGTERM');

      vi.advanceTimersByTime(5000);

      expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('should clear the escalation timer when the child exits promptly', () => {
      vi.useFakeTimers();

      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const abortController = new AbortController();
      new ProcessTransport({
        pathToQwenExecutable: 'qwen',
        abortController,
      });

      abortController.abort();
      mockChildProcess.exitCode = 0;
      mockChildProcess.emit('close', 0, null);

      vi.advanceTimersByTime(5000);

      expect(mockChildProcess.kill).toHaveBeenCalledTimes(1);
      expect(mockChildProcess.kill).not.toHaveBeenCalledWith('SIGKILL');
    });

    it('should be idempotent when calling close() multiple times', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      await transport.close();
      await transport.close();
      await transport.close();

      expect(mockChildProcess.kill).toHaveBeenCalledTimes(3);
    });

    it('should wait for process exit in waitForExit()', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      const waitPromise = transport.waitForExit();

      mockChildProcess.emit('close', 0, null);

      await expect(waitPromise).resolves.toBeUndefined();
    });

    it('should reject waitForExit() on non-zero exit code', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      const waitPromise = transport.waitForExit();

      mockChildProcess.emit('close', 1, null);

      await expect(waitPromise).rejects.toThrow(
        'CLI process exited with code 1',
      );
    });

    it('waits for termination after a signal has been sent', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);
      const transport = new ProcessTransport({ pathToQwenExecutable: 'qwen' });
      Object.defineProperty(mockChildProcess, 'killed', { value: true });

      const onSettled = vi.fn();
      const waiting = transport.waitForExit().then(onSettled, onSettled);
      await Promise.resolve();
      const settledBeforeClose = onSettled.mock.calls.length;
      mockChildProcess.emit('close', null, 'SIGTERM');
      await waiting;

      expect(settledBeforeClose).toBe(0);
      expect(onSettled).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'CLI process terminated by signal SIGTERM',
        }),
      );
    });

    it('rejects immediately when a signalled process has already closed', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);
      const transport = new ProcessTransport({ pathToQwenExecutable: 'qwen' });
      mockChildProcess.signalCode = 'SIGTERM';
      mockChildProcess.emit('close', null, 'SIGTERM');

      const onSettled = vi.fn();
      const waiting = transport.waitForExit().then(onSettled, onSettled);
      await Promise.resolve();
      const settledAfterClose = onSettled.mock.calls.length;
      // Release a broken waiter so the regression leaves no pending listener.
      // 不具合で待ち続けている waiter を解放し、回帰時にも未解決のリスナーが残らないようにする。
      // 【補足】既に close 済みのプロセスに対する waitForExit() は、'close' イベントを待たずに即座に reject すべき。
      // 不具合があると永遠に待つので、ここで 'close' を再発火してテストが固まらないようにしている。
      if (settledAfterClose === 0) {
        mockChildProcess.emit('close', null, 'SIGTERM');
      }
      await waiting;

      expect(settledAfterClose).toBe(1);
      expect(onSettled).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'CLI process terminated by signal SIGTERM',
        }),
      );
    });

    it('preserves an exit failure before the close event is delivered', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);
      const transport = new ProcessTransport({ pathToQwenExecutable: 'qwen' });
      mockChildProcess.exitCode = 1;

      await expect(transport.waitForExit()).rejects.toThrow(
        'CLI process exited with code 1',
      );
      const error = transport.exitError;
      expect(error?.message).toBe('CLI process exited with code 1');
      await expect(transport.waitForExit()).rejects.toBe(error);
      mockChildProcess.emit('close', 1, null);
    });

    it('should reject waitForExit() on signal termination', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      const waitPromise = transport.waitForExit();

      mockChildProcess.emit('close', null, 'SIGTERM');

      await expect(waitPromise).rejects.toThrow(
        'CLI process terminated by signal SIGTERM',
      );
    });

    it('should reject waitForExit() with AbortError when aborted', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const abortController = new AbortController();
      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        abortController,
      };

      const transport = new ProcessTransport(options);

      const waitPromise = transport.waitForExit();

      abortController.abort();
      mockChildProcess.emit('close', 0, null);

      await expect(waitPromise).rejects.toThrow(AbortError);
    });
  });

  // 【補足】「自分（SDK）が要求した終了」を正常終了として扱い、それ以外は異常として報告する判定規則のテスト。
  // - 自分が SIGTERM を送った後の終了コード 130（128+SIGINT）/143（128+SIGTERM）（Linux）、1（Windows）は、
  //   CLI がシグナルを受けて自ら終了した結果なので正常扱い（exitError は null）。
  // - 自分が送っていないシグナル（SIGABRT/SIGSEGV/SIGKILL 等）や、close 前から見えていた終了コード、
  //   無関係な終了コード 1（Linux/macOS）、kill() が失敗した（false を返した）場合は異常として報告する。
  // - 他の誰かが既にシグナルを送っていた（killed=true）場合、それを自分の要求とはみなさない。
  // - 自分の SIGKILL エスカレーションが成功した結果は正常扱い。
  // timing（waiting / exit-before-close / after-close）は「waitForExit() を呼ぶタイミング」と
  // 「exitCode が見えるタイミング」と「'close' イベント配送」の順序の違いで、どの順でも同じ結論になることを確認する。
  // process.platform は Object.defineProperty で一時的に書き換え、finally で必ず元に戻す。
  describe('Shutdown outcomes', () => {
    beforeEach(() => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);
    });

    it.each(
      [
        { platform: 'linux', code: 130 },
        { platform: 'linux', code: 143 },
        { platform: 'win32', code: 1 },
      ].flatMap((outcome) =>
        ['waiting', 'exit-before-close', 'after-close'].map((timing) => ({
          ...outcome,
          timing,
        })),
      ),
    )(
      'accepts requested shutdown code $code on $platform with a $timing waiter',
      async ({ platform, code, timing }) => {
        const originalPlatform = Object.getOwnPropertyDescriptor(
          process,
          'platform',
        )!;
        Object.defineProperty(process, 'platform', { value: platform });
        try {
          const transport = new ProcessTransport({
            pathToQwenExecutable: 'qwen',
          });
          await transport.close();
          expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGTERM');

          const waiting =
            timing === 'waiting' ? transport.waitForExit() : undefined;
          mockChildProcess.exitCode = code;
          if (timing !== 'exit-before-close') {
            mockChildProcess.emit('close', code, null);
          }

          await expect(
            waiting ?? transport.waitForExit(),
          ).resolves.toBeUndefined();
          expect(transport.exitError).toBeNull();
          if (timing === 'exit-before-close') {
            mockChildProcess.emit('close', code, null);
            expect(transport.exitError).toBeNull();
          }
        } finally {
          Object.defineProperty(process, 'platform', originalPlatform);
        }
      },
    );

    it.each([
      { signal: 'SIGABRT' as const, timing: 'waiting' },
      { signal: 'SIGSEGV' as const, timing: 'exit-before-close' },
      { signal: 'SIGKILL' as const, timing: 'after-close' },
    ])(
      'reports unrequested $signal after close with a $timing waiter',
      async ({ signal, timing }) => {
        const transport = new ProcessTransport({
          pathToQwenExecutable: 'qwen',
        });
        await transport.close();
        const waiting =
          timing === 'waiting' ? transport.waitForExit() : undefined;
        mockChildProcess.signalCode = signal;
        if (timing !== 'exit-before-close') {
          mockChildProcess.emit('close', null, signal);
        }

        await expect(waiting ?? transport.waitForExit()).rejects.toThrow(
          `CLI process terminated by signal ${signal}`,
        );
        expect(transport.exitError?.message).toBe(
          `CLI process terminated by signal ${signal}`,
        );
        if (timing === 'exit-before-close') {
          mockChildProcess.emit('close', null, signal);
        }
      },
    );

    it.each([
      { platform: 'linux', code: 130 },
      { platform: 'linux', code: 143 },
      { platform: 'win32', code: 1 },
    ])(
      'retains code $code already visible before close on $platform',
      async ({ platform, code }) => {
        const originalPlatform = Object.getOwnPropertyDescriptor(
          process,
          'platform',
        )!;
        Object.defineProperty(process, 'platform', { value: platform });
        try {
          const transport = new ProcessTransport({
            pathToQwenExecutable: 'qwen',
          });
          mockChildProcess.exitCode = code;
          await transport.close();
          expect(mockChildProcess.kill).not.toHaveBeenCalled();
          mockChildProcess.emit('close', code, null);
          await expect(transport.waitForExit()).rejects.toThrow(
            `CLI process exited with code ${code}`,
          );
        } finally {
          Object.defineProperty(process, 'platform', originalPlatform);
        }
      },
    );

    it.each(['linux', 'darwin'])(
      'keeps an unrelated exit code 1 after close on %s',
      async (platform) => {
        const originalPlatform = Object.getOwnPropertyDescriptor(
          process,
          'platform',
        )!;
        Object.defineProperty(process, 'platform', { value: platform });
        try {
          const transport = new ProcessTransport({
            pathToQwenExecutable: 'qwen',
          });
          await transport.close();
          mockChildProcess.exitCode = 1;
          mockChildProcess.emit('close', 1, null);
          await expect(transport.waitForExit()).rejects.toThrow(
            'CLI process exited with code 1',
          );
        } finally {
          Object.defineProperty(process, 'platform', originalPlatform);
        }
      },
    );

    it.each([
      { code: 130, signal: null, message: 'CLI process exited with code 130' },
      {
        code: null,
        signal: 'SIGTERM' as const,
        message: 'CLI process terminated by signal SIGTERM',
      },
    ])(
      'does not exempt a failed signal request: $message',
      async ({ code, signal, message }) => {
        vi.mocked(mockChildProcess.kill).mockReturnValue(false);
        const transport = new ProcessTransport({
          pathToQwenExecutable: 'qwen',
        });
        await transport.close();
        mockChildProcess.exitCode = code;
        mockChildProcess.signalCode = signal;
        mockChildProcess.emit('close', code, signal);
        await expect(transport.waitForExit()).rejects.toThrow(message);
      },
    );

    it('does not claim a signal already sent by another caller', async () => {
      const transport = new ProcessTransport({ pathToQwenExecutable: 'qwen' });
      mockChildProcess.killed = true;
      await transport.close();
      expect(mockChildProcess.kill).not.toHaveBeenCalled();
      mockChildProcess.signalCode = 'SIGTERM';
      mockChildProcess.emit('close', null, 'SIGTERM');
      await expect(transport.waitForExit()).rejects.toThrow(
        'CLI process terminated by signal SIGTERM',
      );
    });

    it('accepts its own successful SIGKILL escalation', async () => {
      vi.useFakeTimers();
      const transport = new ProcessTransport({ pathToQwenExecutable: 'qwen' });
      await transport.close();
      await vi.advanceTimersByTimeAsync(5000);
      expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGKILL');
      mockChildProcess.signalCode = 'SIGKILL';
      mockChildProcess.emit('close', null, 'SIGKILL');
      await expect(transport.waitForExit()).resolves.toBeUndefined();
      expect(transport.exitError).toBeNull();
    });

    it('accepts Windows termination when only the escalation succeeds', async () => {
      const originalPlatform = Object.getOwnPropertyDescriptor(
        process,
        'platform',
      )!;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      vi.useFakeTimers();
      try {
        vi.mocked(mockChildProcess.kill)
          .mockReturnValueOnce(false)
          .mockReturnValue(true);
        const transport = new ProcessTransport({
          pathToQwenExecutable: 'qwen',
        });
        await transport.close();
        await vi.advanceTimersByTimeAsync(5000);
        expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGKILL');
        mockChildProcess.exitCode = 1;
        mockChildProcess.emit('close', 1, null);
        await expect(transport.waitForExit()).resolves.toBeUndefined();
        expect(transport.exitError).toBeNull();
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform);
      }
    });

    it.each(['waiting', 'exit-before-close', 'after-close'])(
      'completes an intentional signal shutdown with a %s waiter',
      async (timing) => {
        const transport = new ProcessTransport({
          pathToQwenExecutable: 'qwen',
        });
        await transport.close();
        expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGTERM');

        const waiting =
          timing === 'waiting' ? transport.waitForExit() : undefined;
        mockChildProcess.signalCode = 'SIGTERM';
        if (timing !== 'exit-before-close') {
          mockChildProcess.emit('close', null, 'SIGTERM');
        }

        await expect(
          waiting ?? transport.waitForExit(),
        ).resolves.toBeUndefined();
        expect(transport.exitError).toBeNull();
        if (timing === 'exit-before-close') {
          mockChildProcess.emit('close', null, 'SIGTERM');
          expect(transport.exitError).toBeNull();
        }
      },
    );

    it.each([false, true])(
      'preserves cancellation before close delivery (transport closed: %s)',
      async (closed) => {
        const abortController = new AbortController();
        const transport = new ProcessTransport({
          pathToQwenExecutable: 'qwen',
          abortController,
        });
        abortController.abort();
        if (closed) await transport.close();
        mockChildProcess.signalCode = 'SIGTERM';

        await expect(transport.waitForExit()).rejects.toThrow(AbortError);
        expect(transport.exitError).toBeInstanceOf(AbortError);
        mockChildProcess.emit('close', null, 'SIGTERM');
      },
    );

    it('reports a signal result before the close event is delivered', async () => {
      const transport = new ProcessTransport({ pathToQwenExecutable: 'qwen' });
      mockChildProcess.signalCode = 'SIGTERM';
      expect(transport.exitError).toBeNull();

      await expect(transport.waitForExit()).rejects.toThrow(
        'CLI process terminated by signal SIGTERM',
      );
      mockChildProcess.emit('close', null, 'SIGTERM');
    });

    it.each([
      { code: 1, signal: null, message: 'CLI process exited with code 1' },
      {
        code: null,
        signal: 'SIGTERM' as const,
        message: 'CLI process terminated by signal SIGTERM',
      },
    ])(
      'retains an already visible failure when closing: $message',
      async ({ code, signal, message }) => {
        const transport = new ProcessTransport({
          pathToQwenExecutable: 'qwen',
        });
        mockChildProcess.exitCode = code;
        mockChildProcess.signalCode = signal;
        await transport.close();

        await expect(transport.waitForExit()).rejects.toThrow(message);
        mockChildProcess.emit('close', code, signal);
      },
    );

    it('still reports a nonzero exit after requesting shutdown', async () => {
      const transport = new ProcessTransport({ pathToQwenExecutable: 'qwen' });
      await transport.close();
      mockChildProcess.exitCode = 2;
      mockChildProcess.emit('close', 2, null);

      await expect(transport.waitForExit()).rejects.toThrow(
        'CLI process exited with code 2',
      );
    });

    it('retains an already visible external signal for a pending waiter', async () => {
      const transport = new ProcessTransport({ pathToQwenExecutable: 'qwen' });
      const waiting = transport.waitForExit();
      mockChildProcess.signalCode = 'SIGTERM';
      await transport.close();
      mockChildProcess.emit('close', null, 'SIGTERM');

      await expect(waiting).rejects.toThrow(
        'CLI process terminated by signal SIGTERM',
      );
    });
  });

  // 【補足】readMessages() は stdout を JSON Lines パーサー（ここではモック）に通し、メッセージを 1 件ずつ yield する。
  // プロセスが 'close' するとイテレーションが終わる。stdout が無い場合はエラー。
  describe('Message Reading', () => {
    it('should read JSON Lines from stdout', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const mockMessages = [
        { type: 'message', content: 'test1' },
        { type: 'message', content: 'test2' },
      ];

      mockParseJsonLinesStream.mockImplementation(async function* () {
        for (const msg of mockMessages) {
          yield msg;
        }
      });

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      const messages: unknown[] = [];
      const readPromise = (async () => {
        for await (const message of transport.readMessages()) {
          messages.push(message);
        }
      })();

      // Give time for the async generator to start and yield messages
      // 非同期ジェネレーターが開始してメッセージを yield するまで少し待つ
      await new Promise((resolve) => setTimeout(resolve, 10));

      mockChildProcess.emit('close', 0, null);

      await readPromise;

      expect(messages).toEqual(mockMessages);
    }, 5000); // Set a reasonable timeout （妥当なタイムアウトを設定）

    it('should throw if reading from transport without stdout', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });

      const processWithoutStdout = createMockChildProcess({ stdout: null });
      mockSpawn.mockReturnValue(processWithoutStdout);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      const generator = transport.readMessages();

      await expect(generator.next()).rejects.toThrow(
        'Cannot read messages: process not started',
      );
    });
  });

  // 【補足】write() は stdin に文字列を書き込む。準備未完了・close 済み・abort 済み・stdin 終了済み・
  // プロセス終了済み・プロセス異常終了の各状態では例外を投げ、壊れた状態で黙って書き込みを捨てないこと。
  describe('Message Writing', () => {
    it('should write message to stdin', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      const message = '{"type":"test","data":"hello"}\n';
      transport.write(message);

      expect(mockStdin.write).toHaveBeenCalledWith(message);
    });

    it('should throw if writing before transport is ready', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      mockChildProcess.emit('error', new Error('Process error'));

      expect(() => transport.write('test')).toThrow(
        'Transport not ready for writing',
      );
    });

    it('should throw if writing to closed transport', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      await transport.close();

      // After close(), isReady is false, so we get "Transport not ready" error first
      // close() 後は isReady が false なので、先に "Transport not ready" エラーになる
      expect(() => transport.write('test')).toThrow(
        'Transport not ready for writing',
      );
    });

    it('should throw if writing when aborted', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const abortController = new AbortController();
      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        abortController,
      };

      const transport = new ProcessTransport(options);

      abortController.abort();

      expect(() => transport.write('test')).toThrow(AbortError);
      expect(() => transport.write('test')).toThrow(
        'Cannot write: operation aborted',
      );
    });

    it('should throw when writing to ended stream', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      mockStdin.end();

      expect(() => transport.write('test')).toThrow('Input stream closed');
    });

    it('should throw if writing to terminated process', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });

      const terminatedProcess = createMockChildProcess({ exitCode: 1 });
      mockSpawn.mockReturnValue(terminatedProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      expect(() => transport.write('test')).toThrow(
        'Cannot write to terminated process',
      );
    });

    it('should throw if process has exit error', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      mockChildProcess.emit('close', 1, null);

      // After process closes with error, isReady is false, so we get "Transport not ready" error first
      // プロセスがエラーで終了した後は isReady が false なので、先に "Transport not ready" エラーになる
      expect(() => transport.write('test')).toThrow(
        'Transport not ready for writing',
      );
    });
  });

  // 【補足】exitError（プロセス異常の記録）の設定条件: 'error' イベント、非 0 終了コード、シグナル終了、
  // abort（AbortError）。終了コード 0 の正常終了では設定しない。Query はこの値を保留中リクエストの失敗理由に使う。
  describe('Error Handling', () => {
    it('should set exitError on process error', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      const error = new Error('Process error');
      mockChildProcess.emit('error', error);

      expect(transport.exitError).toBeDefined();
      expect(transport.exitError?.message).toContain('CLI process error');
    });

    it('should set exitError on process close with non-zero code', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      mockChildProcess.emit('close', 1, null);

      expect(transport.exitError).toBeDefined();
      expect(transport.exitError?.message).toBe(
        'CLI process exited with code 1',
      );
    });

    it('should set exitError on process close with signal', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      mockChildProcess.emit('close', null, 'SIGKILL');

      expect(transport.exitError).toBeDefined();
      expect(transport.exitError?.message).toBe(
        'CLI process terminated by signal SIGKILL',
      );
    });

    it('should set AbortError when process aborted', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const abortController = new AbortController();
      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        abortController,
      };

      const transport = new ProcessTransport(options);

      abortController.abort();
      mockChildProcess.emit('error', new Error('Aborted'));

      expect(transport.exitError).toBeInstanceOf(AbortError);
      expect(transport.exitError?.message).toBe('CLI process aborted by user');
    });

    it('should not set exitError on clean exit', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      mockChildProcess.emit('close', 0, null);

      expect(transport.exitError).toBeNull();
    });
  });

  // 【補足】後始末のテスト。親プロセス（SDK を使うアプリ）が終了するとき子プロセスを残さないよう、
  // 共通の 'exit' ハンドラー（globalProcessExitHandler）が生存中の全子プロセスへ SIGTERM と SIGKILL を送る。
  // close() では 'exit' リスナーと abort リスナーを外し、stdin を end() する（リスナーリーク防止）。
  describe('Resource Cleanup', () => {
    it('should register cleanup on parent process exit', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const initialExitListeners = process.listeners('exit').length;

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      const finalExitListeners = process.listeners('exit').length;
      expect(finalExitListeners).toBeGreaterThanOrEqual(initialExitListeners);
      expect(finalExitListeners).toBeLessThanOrEqual(initialExitListeners + 1);

      void transport.close();
    });

    it('should remove event listeners on close', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const initialExitListeners = process.listeners('exit').length;

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      await transport.close();

      expect(process.listeners('exit').length).toBe(initialExitListeners);
    });

    it('should terminate all active child processes from the global exit handler', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });

      const childA = createMockChildProcess();
      const childB = createMockChildProcess();
      mockSpawn.mockReturnValueOnce(childA).mockReturnValueOnce(childB);

      const transportA = new ProcessTransport({
        pathToQwenExecutable: 'qwen',
      });
      const transportB = new ProcessTransport({
        pathToQwenExecutable: 'qwen',
      });

      // 【補足】private な static メソッドを型キャストで無理やり呼び出し、親プロセス終了時の動作を再現している。
      (
        ProcessTransport as unknown as {
          globalProcessExitHandler: () => void;
        }
      ).globalProcessExitHandler();

      expect(childA.kill).toHaveBeenCalledWith('SIGTERM');
      expect(childA.kill).toHaveBeenCalledWith('SIGKILL');
      expect(childB.kill).toHaveBeenCalledWith('SIGTERM');
      expect(childB.kill).toHaveBeenCalledWith('SIGKILL');

      await transportA.close();
      await transportB.close();
    });

    it('should register abort listener', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const abortController = new AbortController();
      const addEventListenerSpy = vi.spyOn(
        abortController.signal,
        'addEventListener',
      );

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        abortController,
      };

      new ProcessTransport(options);

      expect(addEventListenerSpy).toHaveBeenCalledWith(
        'abort',
        expect.any(Function),
      );

      addEventListenerSpy.mockRestore();
    });

    it('should remove abort listener on close', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const abortController = new AbortController();
      const removeEventListenerSpy = vi.spyOn(
        abortController.signal,
        'removeEventListener',
      );

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        abortController,
      };

      const transport = new ProcessTransport(options);

      await transport.close();

      expect(removeEventListenerSpy).toHaveBeenCalledWith(
        'abort',
        expect.any(Function),
      );

      removeEventListenerSpy.mockRestore();
    });

    it('should end stdin on close', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      const endSpy = vi.spyOn(mockStdin, 'end');

      await transport.close();

      expect(endSpy).toHaveBeenCalled();
    });
  });

  // 【補足】子プロセスの作業ディレクトリ（cwd）: 指定があればそれ、無ければ process.cwd()。
  describe('Working Directory', () => {
    it('should spawn process in specified cwd', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        cwd: '/custom/path',
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.any(Array),
        expect.objectContaining({
          cwd: '/custom/path',
        }),
      );
    });

    it('should default to process.cwd() if not specified', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.any(Array),
        expect.objectContaining({
          cwd: process.cwd(),
        }),
      );
    });
  });

  // 【補足】子プロセスの環境変数: 既定では親の環境変数を引き継ぎ、指定された env はその上にマージ（上書き）する。
  describe('Environment Variables', () => {
    it('should pass environment variables to subprocess', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        env: {
          CUSTOM_VAR: 'custom_value',
        },
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.any(Array),
        expect.objectContaining({
          env: expect.objectContaining({
            CUSTOM_VAR: 'custom_value',
          }),
        }),
      );
    });

    it('should inherit parent env by default', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.any(Array),
        expect.objectContaining({
          env: expect.objectContaining(process.env),
        }),
      );
    });

    it('should merge custom env with parent env', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        env: {
          CUSTOM_VAR: 'custom_value',
        },
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.any(Array),
        expect.objectContaining({
          env: expect.objectContaining({
            ...process.env,
            CUSTOM_VAR: 'custom_value',
          }),
        }),
      );
    });
  });

  // 【補足】stderr の扱い: debug=true または stderr コールバック指定時のみ 'pipe'（読み取る）、
  // それ以外は 'ignore'（捨てる）。読まない stderr を pipe にするとバッファが詰まり子プロセスが止まる恐れがあるため。【推測】
  describe('Debug and Stderr Handling', () => {
    it('should pipe stderr when debug is true', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        debug: true,
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.any(Array),
        expect.objectContaining({
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
      );
    });

    it('should pipe stderr when stderr callback is provided', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const stderrCallback = vi.fn();
      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        stderr: stderrCallback,
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.any(Array),
        expect.objectContaining({
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
      );
    });

    it('should ignore stderr when debug is false and no callback', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        debug: false,
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.any(Array),
        expect.objectContaining({
          stdio: ['pipe', 'pipe', 'ignore'],
        }),
      );
    });

    it('should call stderr callback when data is received', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const stderrCallback = vi.fn();
      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        stderr: stderrCallback,
        debug: true, // Enable debug to ensure stderr data is logged （stderr のデータが確実にログされるよう debug を有効化）
      };

      new ProcessTransport(options);

      // Clear previous calls from logger.info during initialization
      // 初期化中の logger.info による呼び出し記録を消しておく
      stderrCallback.mockClear();

      mockStderr.emit('data', Buffer.from('error message'));

      // The stderr data is passed through logger.debug, which formats it
      // So we check that the callback was called with a message containing 'error message'
      // 日本語
      // stderr のデータは logger.debug を通り、そこで整形される。
      // そのため、コールバックが 'error message' を含むメッセージで呼ばれたことを確認する。
      expect(stderrCallback).toHaveBeenCalled();
      expect(stderrCallback.mock.calls[0][0]).toContain('error message');
    });
  });

  // 【補足】getInputStream()/getOutputStream() で子プロセスの stdin/stdout を直接取得でき、endInput() で stdin を閉じられること。
  describe('Stream Access', () => {
    it('should provide access to stdin via getInputStream()', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      expect(transport.getInputStream()).toBe(mockStdin);
    });

    it('should provide access to stdout via getOutputStream()', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      expect(transport.getOutputStream()).toBe(mockStdout);
    });

    it('should allow ending input via endInput()', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      const endSpy = vi.spyOn(mockStdin, 'end');

      transport.endInput();

      expect(endSpy).toHaveBeenCalled();
    });
  });

  // 【補足】境界ケース: 即座に終了したプロセス、終了済みでの waitForExit()、kill 済みでの close()、stdin/stdout が null の場合。
  describe('Edge Cases', () => {
    it('should handle process that exits immediately', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });

      const immediateExitProcess = createMockChildProcess({ exitCode: 0 });
      mockSpawn.mockReturnValue(immediateExitProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      expect(transport.isReady).toBe(true);
    });

    it('should handle waitForExit() when process already exited', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });

      const exitedProcess = createMockChildProcess({ exitCode: 0 });
      mockSpawn.mockReturnValue(exitedProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      await expect(transport.waitForExit()).resolves.toBeUndefined();
    });

    it('should handle close() when process is already killed', async () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });

      const killedProcess = createMockChildProcess({ killed: true });
      mockSpawn.mockReturnValue(killedProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      await expect(transport.close()).resolves.toBeUndefined();
    });

    it('should handle endInput() when stdin is null', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });

      const processWithoutStdin = createMockChildProcess({ stdin: null });
      mockSpawn.mockReturnValue(processWithoutStdin);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      expect(() => transport.endInput()).not.toThrow();
    });

    it('should return undefined for getInputStream() when stdin is null', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });

      const processWithoutStdin = createMockChildProcess({ stdin: null });
      mockSpawn.mockReturnValue(processWithoutStdin);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      expect(transport.getInputStream()).toBeUndefined();
    });

    it('should return undefined for getOutputStream() when stdout is null', () => {
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });

      const processWithoutStdout = createMockChildProcess({ stdout: null });
      mockSpawn.mockReturnValue(processWithoutStdout);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      const transport = new ProcessTransport(options);

      expect(transport.getOutputStream()).toBeUndefined();
    });
  });

  // 【補足】FORK_MODE=1 のときの起動方式。child_process.fork は Node.js（や Bun）の JS ファイルを子プロセスとして
  // 起動し、stdio の 4 番目に 'ipc'（親子間メッセージチャネル）を追加する。
  // - type が node/bun（JS で配布された CLI）→ fork（execPath で実行ランタイムを指定）
  // - type が native（単体実行ファイル）→ fork できないので通常の spawn にフォールバック
  // - Electron 環境では process.execPath が Electron 本体になるため、引数から cli.js を取り出して modulePath にする
  describe('Fork Mode', () => {
    it('should use fork when FORK_MODE=1', () => {
      process.env.FORK_MODE = '1';
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'node',
        args: ['/path/to/cli.js'],
        type: 'node',
        originalInput: 'node /path/to/cli.js',
      });
      mockFork.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      new ProcessTransport(options);

      expect(mockFork).toHaveBeenCalledTimes(1);
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('should use spawn when FORK_MODE is not set', () => {
      // process.env.FORK_MODE is not set
      // process.env.FORK_MODE は設定されていない
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      new ProcessTransport(options);

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(mockFork).not.toHaveBeenCalled();
    });

    it('should pass correct modulePath to fork', () => {
      process.env.FORK_MODE = '1';
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'node',
        args: ['/path/to/cli.js'],
        type: 'node',
        originalInput: 'node /path/to/cli.js',
      });
      mockFork.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      new ProcessTransport(options);

      // In non-Electron environment, JS file is used as modulePath
      // and execPath is set to the runtime (node)
      // 非 Electron 環境では JS ファイルを modulePath とし、execPath には実行ランタイム（node）を設定する
      expect(mockFork).toHaveBeenCalledWith(
        '/path/to/cli.js', // modulePath is the JS file （modulePath は JS ファイル）
        expect.arrayContaining([]),
        expect.objectContaining({
          execPath: 'node',
        }),
      );
    });

    it('should configure stdio with ipc channel for fork', () => {
      process.env.FORK_MODE = '1';
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'node',
        args: ['/path/to/cli.js'],
        type: 'node',
        originalInput: 'node /path/to/cli.js',
      });
      mockFork.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      new ProcessTransport(options);

      expect(mockFork).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({
          stdio: ['pipe', 'pipe', 'ignore', 'ipc'], // 4th element is ipc （4 番目の要素が ipc チャネル）
        }),
      );
    });

    it('should configure stdio with pipe for stderr when debug mode is on', () => {
      process.env.FORK_MODE = '1';
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'node',
        args: ['/path/to/cli.js'],
        type: 'node',
        originalInput: 'node /path/to/cli.js',
      });
      mockFork.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        debug: true,
      };

      new ProcessTransport(options);

      expect(mockFork).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({
          stdio: ['pipe', 'pipe', 'pipe', 'ipc'], // stderr is also pipe （stderr も pipe）
        }),
      );
    });

    it('should handle Electron environment with JS file execution', () => {
      process.env.FORK_MODE = '1';
      (process.versions as { electron?: string }).electron = '28.0.0';

      mockPrepareSpawnInfo.mockReturnValue({
        command: '/path/to/Electron.app/Contents/MacOS/Electron',
        args: ['/path/to/cli.js', '--some-arg'],
        type: 'node',
        originalInput: 'electron /path/to/cli.js',
      });
      mockFork.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      new ProcessTransport(options);

      // In Electron environment, should extract cli.js as modulePath
      // Electron 環境では cli.js を取り出して modulePath にするはず
      expect(mockFork).toHaveBeenCalledWith(
        '/path/to/cli.js',
        expect.arrayContaining(['--some-arg']),
        expect.any(Object),
      );
    });

    it('should handle normal JS execution in non-Electron environment', () => {
      process.env.FORK_MODE = '1';
      // process.versions.electron is not set
      // process.versions.electron は設定されていない

      mockPrepareSpawnInfo.mockReturnValue({
        command: 'node',
        args: ['/path/to/cli.js', '--some-arg'],
        type: 'node',
        originalInput: 'node /path/to/cli.js',
      });
      mockFork.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      new ProcessTransport(options);

      // In normal Node.js, JS file is used as modulePath
      // and execPath is set to the runtime (node)
      // 通常の Node.js では JS ファイルを modulePath とし、execPath には実行ランタイム（node）を設定する
      expect(mockFork).toHaveBeenCalledWith(
        '/path/to/cli.js',
        expect.arrayContaining(['--some-arg']),
        expect.objectContaining({
          execPath: 'node',
        }),
      );
    });

    it('should pass env to fork', () => {
      process.env.FORK_MODE = '1';
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'node',
        args: ['/path/to/cli.js'],
        type: 'node',
        originalInput: 'node /path/to/cli.js',
      });
      mockFork.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        env: { CUSTOM_VAR: 'value' },
      };

      new ProcessTransport(options);

      expect(mockFork).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({
          env: expect.objectContaining({
            CUSTOM_VAR: 'value',
            FORK_MODE: '1',
          }),
        }),
      );
    });

    it('should pass cwd to fork', () => {
      process.env.FORK_MODE = '1';
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'node',
        args: ['/path/to/cli.js'],
        type: 'node',
        originalInput: 'node /path/to/cli.js',
      });
      mockFork.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        cwd: '/custom/workdir',
      };

      new ProcessTransport(options);

      expect(mockFork).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({
          cwd: '/custom/workdir',
        }),
      );
    });

    it('should pass abort signal to fork', () => {
      process.env.FORK_MODE = '1';
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'node',
        args: ['/path/to/cli.js'],
        type: 'node',
        originalInput: 'node /path/to/cli.js',
      });
      mockFork.mockReturnValue(mockChildProcess);

      const abortController = new AbortController();
      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
        abortController,
      };

      new ProcessTransport(options);

      expect(mockFork).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({
          signal: abortController.signal,
        }),
      );
    });

    it('should fallback to spawn for native type when FORK_MODE=1', () => {
      process.env.FORK_MODE = '1';
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'qwen',
        args: [],
        type: 'native',
        originalInput: 'qwen',
      });
      mockSpawn.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      new ProcessTransport(options);

      // Native type should fallback to spawn, not fork
      // native タイプは fork ではなく spawn にフォールバックするはず
      expect(mockFork).not.toHaveBeenCalled();
      expect(mockSpawn).toHaveBeenCalledWith(
        'qwen',
        expect.any(Array),
        expect.objectContaining({
          stdio: ['pipe', 'pipe', 'ignore'],
        }),
      );
    });

    it('should use fork for bun type with correct execPath when FORK_MODE=1', () => {
      process.env.FORK_MODE = '1';
      mockPrepareSpawnInfo.mockReturnValue({
        command: 'bun',
        args: ['/path/to/cli.js'],
        type: 'bun',
        originalInput: 'bun /path/to/cli.js',
      });
      mockFork.mockReturnValue(mockChildProcess);

      const options: TransportOptions = {
        pathToQwenExecutable: 'qwen',
      };

      new ProcessTransport(options);

      // Bun type should use fork with execPath set to bun
      // bun タイプは execPath を bun にして fork を使うはず
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(mockFork).toHaveBeenCalledWith(
        '/path/to/cli.js',
        expect.any(Array),
        expect.objectContaining({
          execPath: 'bun',
        }),
      );
    });
  });
});
