/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';

// 【補足】このファイルの役割: shellExecutionService.ts（ShellExecutionService）の単体テスト。
// ShellExecutionService.execute() は、シェルツール（tools/shell.ts、tools/powerShell.ts）や
// monitor ツール、インラインスキル（skills/inlineSkillActivation.ts）からシェルコマンドを実行する共通入口。
// 実際のプロセス起動（utils/Shell.js の exec）はモックに置き換え、次のような「周辺の制御」を検証する:
// - 終了コード・シグナル・中断・起動前エラーの結果への変換
// - 出力イベント（data / exit）の通知と、コールバックが例外を投げても結果を失わないこと
// - バックグラウンド実行（モデル指示・ユーザー操作・タイムアウトによる自動移行）とその通知
// - 子プロセスへ渡す環境変数の無害化（sanitize）と、git のプロンプト関連変数の扱い
import {
  ShellExecutionService,
  type ShellOutputEvent,
  type ShellExecutionConfig,
} from './shellExecutionService.js';
import type {
  ExecOptions,
  SpawnParams,
  TransformedSpawnParams,
} from '../utils/Shell.js';
import {
  ShellTerminationError,
  type ExecResult,
  type ShellCommand,
} from '../utils/ShellCommand.js';
import { TaskOutput } from '../utils/task/TaskOutput.js';
import { ExecutionLifecycleService } from './executionLifecycleService.js';
import { getCommandQueueSnapshot } from './messageQueueManager.js';
import { ENV_TEST_VAR } from '../config/brand.js';

// Hoisted mocks
// vi.mock() のファクトリから参照するモックを、巻き上げ（hoist）された領域で先に作る
// 【補足】mockShellExec が実プロセス起動の代役。mockStartStallWatchdog はバックグラウンドタスクの
// 出力停止（ストール）監視の開始関数で、戻り値は監視停止用の関数。
const mockShellExec = vi.hoisted(() => vi.fn());
const mockSetCwd = vi.hoisted(() => vi.fn());
const mockIsBinary = vi.hoisted(() => vi.fn());
const mockPlatform = vi.hoisted(() => vi.fn());
const mockHomedir = vi.hoisted(() => vi.fn().mockReturnValue('/home/test'));
const mockTmpdir = vi.hoisted(() => vi.fn().mockReturnValue('/tmp'));
const mockMkdirSync = vi.hoisted(() => vi.fn());
const mockCreateWriteStream = vi.hoisted(() => vi.fn());
const mockStartStallWatchdog = vi.hoisted(() => vi.fn(() => vi.fn()));
const mockRunLogger = vi.hoisted(() => ({
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

// Top-level mocks
// モジュール単位のモック（ファイル読み込み時に適用される）
// 【補足】ファイル書き込み・OS 情報・ログ・テキスト判定などを差し替え、実環境に依存しないようにする。
// node:fs や node:os は `default`（default import 用）と名前付き export の両方を用意する必要がある。
vi.mock('../config/storage.js', () => ({
  Storage: {
    getGlobalTempDir: vi.fn().mockReturnValue('/mock/temp'),
  },
}));
vi.mock('../utils/runLogger.js', () => ({
  runLogger: mockRunLogger,
}));
vi.mock('./stallDetection.js', () => ({
  startStallWatchdog: mockStartStallWatchdog,
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: {
      ...actual,
      mkdirSync: mockMkdirSync,
      createWriteStream: mockCreateWriteStream,
    },
    mkdirSync: mockMkdirSync,
    createWriteStream: mockCreateWriteStream,
  };
});
vi.mock('../utils/Shell.js', () => ({
  exec: mockShellExec,
  setCwd: mockSetCwd,
}));
vi.mock('../utils/textUtils.js', () => ({
  isBinary: mockIsBinary,
  sanitizeOutput: (value: string) => value,
  truncateString: (value: string) => value,
}));
vi.mock('node:os', () => ({
  freemem: vi.fn().mockReturnValue(4 * 1024 * 1024 * 1024),
  totalmem: vi.fn().mockReturnValue(8 * 1024 * 1024 * 1024),
  hostname: vi.fn().mockReturnValue('test-host'),
  default: {
    platform: mockPlatform,
    homedir: mockHomedir,
    tmpdir: mockTmpdir,
    constants: {
      signals: {
        SIGTERM: 15,
        SIGKILL: 9,
      },
    },
  },
  platform: mockPlatform,
  homedir: mockHomedir,
  tmpdir: mockTmpdir,
  constants: {
    signals: {
      SIGTERM: 15,
      SIGKILL: 9,
    },
  },
}));

// 【補足】各テスト共通の最小実行設定。pager に 'cat' を指定し、環境変数の秘匿化（redaction）は無効にしている。
const shellExecutionConfig: ShellExecutionConfig = {
  sessionId: 'default',
  pager: 'cat',
  disableDynamicLineTrimming: true,
  sanitizationConfig: {
    enableEnvironmentVariableRedaction: false,
    allowedEnvironmentVariables: [],
    blockedEnvironmentVariables: [],
  },
};

/**
 * Helper: sets up mockShellExec to return a controllable ShellCommand.
 * Returns an object with methods to invoke captured callbacks and resolve the result.
 *
 * 日本語
 * ヘルパー: mockShellExec が、テストから操作できる ShellCommand を返すように設定する。
 * 戻り値のオブジェクトには、捕捉したコールバックを呼ぶメソッドや、結果を確定させるメソッドがある。
 * 【補足】resultPromise はテストが resolve()/reject() を呼ぶまで確定しないため、
 * 「プロセス実行中」の状態を自由に作れる。capturedOptions には execute() が exec() に渡した
 * ExecOptions（onProgress や transformSpawn など）が入るので、テストから直接呼び出して挙動を確認できる。
 * taskOutput は出力ファイル管理（TaskOutput）の偽物で、getStdout が最終出力の取得元になる。
 * get status() のような getter を使い、background() 呼び出し後に状態が変わる様子を再現している。
 */
function setupMockShellExec(pid = 12345) {
  let capturedOptions: ExecOptions | undefined;
  let resolveResult: ((result: ExecResult) => void) | undefined;
  let rejectResult: ((error: unknown) => void) | undefined;
  let countLinesEnabled = false;
  let outputFileRedundant = false;
  let timedOut = false;
  let backgrounded = false;
  const countLinesFn = vi.fn((enabled: boolean) => { countLinesEnabled = enabled; });
  const killFn = vi.fn();
  const backgroundFn = vi.fn<ShellCommand['background']>(() => {
    backgrounded = true;
    return true;
  });
  const onTimeoutFn = vi.fn();
  const mockGetStdout = vi.fn().mockResolvedValue('');
  const mockGetStderr = vi.fn().mockReturnValue('');
  const mockDeleteOutputFile = vi.fn();

  const resultPromise = new Promise<ExecResult>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  mockShellExec.mockImplementation(
    (
      _command: string,
      _signal: AbortSignal,
      _shellType: string,
      options?: ExecOptions,
    ) => {
      capturedOptions = options;
      return Promise.resolve({
        result: resultPromise,
        kill: killFn,
        get status() {
          return backgrounded ? 'backgrounded' : 'running';
        },
        get timedOut() {
          return timedOut;
        },
        pid,
        background: backgroundFn,
        cleanup: vi.fn(),
        onTimeout: onTimeoutFn,
        taskOutput: {
          taskId: 'btest',
          flush: vi.fn().mockResolvedValue(undefined),
          getStdout: mockGetStdout,
          getStderr: mockGetStderr,
          deleteOutputFile: mockDeleteOutputFile,
          outputFileSize: 0,
          stdoutToFile: true,
          path: '/mock/output',
          get exactLineCountingEnabled() { return countLinesEnabled; },
          get outputFileRedundant() { return outputFileRedundant; },
          setExactLineCounting: countLinesFn,
          startPolling: vi.fn(),
          stopPolling: vi.fn(),
          writeStdout: vi.fn(),
          writeStderr: vi.fn(),
          spillToDisk: vi.fn(),
          clear: vi.fn(),
        },
      });
    },
  );

  return {
    get options() {
      return capturedOptions;
    },
    emitProgress(allLines: string) {
      capturedOptions?.onProgress?.('', allLines, 0, 0, false);
    },
    async getTransformSpawn(): Promise<
      ((params: SpawnParams) => Promise<TransformedSpawnParams>) | undefined
    > {
      return capturedOptions?.transformSpawn;
    },
    resolve(result: ExecResult) {
      resolveResult?.(result);
    },
    reject(error: unknown) {
      rejectResult?.(error);
    },
    setFinalOutput(output: string) {
      mockGetStdout.mockResolvedValue(output);
    },
    setFinalStderr(stderr: string) {
      mockGetStderr.mockReturnValue(stderr);
    },
    setOutputFileRedundant(value: boolean) {
      outputFileRedundant = value;
    },
    markTimedOut() {
      timedOut = true;
    },
    deleteOutputFile: mockDeleteOutputFile,
    countLinesFn,
    killFn,
    backgroundFn,
    onTimeoutFn,
    pid,
  };
}

describe('ShellExecutionService', () => {
  let onOutputEventMock: Mock<(event: ShellOutputEvent) => void>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsBinary.mockReturnValue(false);
    mockPlatform.mockReturnValue('linux');
    mockTmpdir.mockReturnValue('/tmp');
    onOutputEventMock = vi.fn();
  });

  // Helper to run a standard execution simulation
  // 標準的な実行シミュレーションを行うヘルパー
  // 【補足】execute() を呼び、process.nextTick で 1 tick 待って内部の登録処理を終わらせてから、
  // simulation コールバックで出力や終了結果を流し込み、最終結果を待って返す。
  const simulateExecution = async (
    command: string,
    simulation: (mock: ReturnType<typeof setupMockShellExec>) => void,
  ) => {
    const mock = setupMockShellExec();
    const abortController = new AbortController();
    const handle = await ShellExecutionService.execute(
      command,
      '/test/dir',
      onOutputEventMock,
      abortController.signal,
      shellExecutionConfig,
    );

    await new Promise((resolve) => process.nextTick(resolve));
    simulation(mock);
    const result = await handle.result;
    return { result, handle, abortController, mock };
  };

  // 【補足】バックグラウンド開始で handle.result が先に返った後でも、プロセスが実際に終了した時点で
  // onBackgroundComplete が呼ばれ、プロセスの開始・終了時刻（processTiming）と backgroundReason が保持されることを確認する。
  it('preserves process-exit timing after background return and output processing', async () => {
    const mock = setupMockShellExec();
    const completed = vi.fn();
    ExecutionLifecycleService.onBackgroundComplete(completed);
    try {
      const handle = await ShellExecutionService.execute(
        'command',
        '/test/dir',
        onOutputEventMock,
        new AbortController().signal,
        {
          ...shellExecutionConfig,
          taskKind: 'bash',
          startInBackground: { reason: 'model' },
        },
      );
      expect((await handle.result).backgrounded).toBe(true);
      expect(completed).not.toHaveBeenCalled();
      mock.resolve({
        stdout: '',
        stderr: '',
        code: 0,
        interrupted: false,
        processTiming: { startedAt: 1000, endedAt: 1160, durationMs: 160 },
      });
      await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1));
      expect(completed).toHaveBeenCalledWith(
        expect.objectContaining({
          processTiming: { startedAt: 1000, endedAt: 1160, durationMs: 160 },
          backgroundReason: 'model',
        }),
      );
    } finally {
      ExecutionLifecycleService.offBackgroundComplete(completed);
    }
  });

  // 【補足】出力行数の正確なカウント（exactOutputLineCount）は「オプトインした・フォアグラウンドの・Bash・ファイル出力あり」
  // の場合だけ有効になることを確認する。有効時は onProgress の第 6 引数（正確な行数）が totalLines として通知され、
  // 未確定（undefined）なら totalLines も undefined。バックグラウンドへ移すとカウントは無効化され、
  // 以降は推定値（第 3 引数の 100）が使われる。$options は it.each でオブジェクトのプロパティを名前に埋め込む書式。
  it.each([
    { options: {}, enabled: false },
    { options: { exactOutputLineCount: true, stdoutToFile: false }, enabled: false },
    { options: { exactOutputLineCount: true }, enabled: true },
    { options: { exactOutputLineCount: true, startInBackground: { reason: 'model' as const } }, enabled: false },
    { options: { exactOutputLineCount: true, shellType: 'powershell' as const }, enabled: false },
  ])('counts exactly only for opted-in foreground Bash: $options', async ({ options, enabled }) => {
    const mock = setupMockShellExec();
    const handle = await ShellExecutionService.execute('echo x', '/test/dir', onOutputEventMock,
      new AbortController().signal, { ...shellExecutionConfig, ...options });
    expect(mock.countLinesFn).toHaveBeenCalledWith(enabled);
    if (enabled) {
      mock.options?.onProgress?.('', 'tail', 99, 100, true, undefined);
      expect(onOutputEventMock).toHaveBeenLastCalledWith(expect.objectContaining({ totalLines: undefined }));
      mock.options?.onProgress?.('', 'tail', 99, 100, true, 80);
      expect(onOutputEventMock).toHaveBeenLastCalledWith(expect.objectContaining({ totalLines: 80 }));
      ShellExecutionService.background(mock.pid);
      expect(mock.countLinesFn).toHaveBeenLastCalledWith(false);
      mock.options?.onProgress?.('', 'next tail', 100, 200, true, undefined);
      expect(onOutputEventMock).toHaveBeenLastCalledWith(expect.objectContaining({ totalLines: 100 }));
    }
    mock.resolve({ code: 0, interrupted: false, stdout: '', stderr: '' });
    await handle.result;
  });

  // 【補足】正常終了時の結果変換と出力イベント通知のテスト群。
  describe('Successful Execution', () => {
    // 【補足】Bash で出力をファイルに書く方式（stdoutToFile）では、最終出力は TaskOutput から読み、
    // ExecResult の stdout/stderr には触れないことを確認する（getter が例外を投げる仕掛け）。末尾の空白は削られる。
    it('keeps Bash file-output handling without reading unused result streams', async () => {
      const { result } = await simulateExecution('printf output', (mock) => {
        mock.setFinalOutput('output  \n');
        mock.resolve({
          code: 0,
          interrupted: false,
          get stdout(): string {
            throw new Error('unused stdout accessed');
          },
          get stderr(): string {
            throw new Error('unused stderr accessed');
          },
        });
      });
      expect(result.output).toBe('output');
      expect(result).not.toHaveProperty('stdout');
      expect(result).not.toHaveProperty('stderr');
    });

    // 【補足】exec() に渡す引数（コマンド・シェル種別・cwd 等）、結果の各フィールド、
    // 進捗中の data イベントと終了時の exit イベントの通知を確認する基本テスト。
    it('should execute a command and capture stdout via onProgress', async () => {
      const { result, handle } = await simulateExecution('ls -l', (mock) => {
        mock.emitProgress('file1.txt\n');
        mock.setFinalOutput('file1.txt\n');
        mock.resolve({
          stdout: 'file1.txt\n',
          stderr: '',
          code: 0,
          interrupted: false,
        });
      });

      expect(mockShellExec).toHaveBeenCalledWith(
        'ls -l',
        expect.any(Object), // AbortSignal （中断シグナル）
        'bash',
        expect.objectContaining({
          cwd: '/test/dir',
          preventCwdChanges: false,
          stdoutToFile: true,
        }),
      );
      expect(result.exitCode).toBe(0);
      expect(result.signal).toBeNull();
      expect(result.error).toBeNull();
      expect(result.aborted).toBe(false);
      expect(result.output).toBe('file1.txt');
      expect(handle.pid).toBe(12345);

      expect(onOutputEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'data',
          chunk: 'file1.txt\n',
        }),
      );
      expect(onOutputEventMock).toHaveBeenCalledWith({
        type: 'exit',
        exitCode: 0,
        signal: null,
      });
    });

    // 【補足】出力なしのコマンドでも exit イベントが通知されること。
    it('should handle commands with no output', async () => {
      const { result } = await simulateExecution('touch file', (mock) => {
        mock.setFinalOutput('');
        mock.resolve({
          stdout: '',
          stderr: '',
          code: 0,
          interrupted: false,
        });
      });

      expect(result.output.trim()).toBe('');
      expect(onOutputEventMock).toHaveBeenCalledWith({
        type: 'exit',
        exitCode: 0,
        signal: null,
      });
    });
  });

  // 【補足】失敗時（非 0 終了・シグナル終了・起動前エラー）の結果変換のテスト群。
  describe('Failed Execution', () => {
    // 【補足】非 0 の終了コードはそのまま exitCode に入り、error（例外）扱いにはならない。
    it('should capture a non-zero exit code', async () => {
      const { result } = await simulateExecution('a-bad-command', (mock) => {
        mock.emitProgress('command not found');
        mock.setFinalOutput('command not found');
        mock.resolve({
          stdout: 'command not found',
          stderr: '',
          code: 127,
          interrupted: false,
        });
      });

      expect(result.exitCode).toBe(127);
      expect(result.output.trim()).toBe('command not found');
      expect(result.error).toBeNull();
    });

    // 【補足】子プロセスがシグナルで終了した場合、そのシグナル番号が result.signal に伝わる。
    it('should propagate a termination signal captured by the child process', async () => {
      const { result } = await simulateExecution('long-process', (mock) => {
        mock.resolve({
          stdout: '',
          stderr: '',
          code: 143, // 128 + 15 = SIGTERM （シェルの慣習: 128 + シグナル番号）
          signal: 15,
          interrupted: false,
        });
      });

      expect(result.exitCode).toBe(143);
      expect(result.signal).toBe(15);
    });

    // 【補足】`exit 137` のように明示的に大きな終了コードを返しただけでは、シグナル終了（137=128+9）と推測しない。
    it('should not infer a signal from an explicit high exit code', async () => {
      const { result } = await simulateExecution('exit 137', (mock) => {
        mock.resolve({
          stdout: '',
          stderr: '',
          code: 137,
          interrupted: false,
        });
      });

      expect(result.exitCode).toBe(137);
      expect(result.signal).toBeNull();
    });

    // 【補足】プロセス起動前のエラー（権限不足 EACCES など）は Error オブジェクトとして result.error に入る。
    it('should handle a pre-spawn error', async () => {
      const { result } = await simulateExecution('protected-cmd', (mock) => {
        mock.resolve({
          stdout: '',
          stderr: '',
          code: 1,
          interrupted: false,
          preSpawnError: 'spawn EACCES',
        });
      });

      expect(result.error).toBeInstanceOf(Error);
      expect(result.error?.message).toBe('spawn EACCES');
      expect(result.exitCode).toBe(1);
    });
  });

  // 【補足】完了処理中に例外が出た場合の耐性のテスト群。
  describe('Completion Failure', () => {
    // 【補足】呼び出し側の onOutputEvent が exit イベントで例外を投げても、コマンドの結果は失われず、警告ログだけ出る。
    it('keeps the command result when the completion callback throws', async () => {
      const mock = setupMockShellExec();
      const onOutputThrows = vi.fn((event: ShellOutputEvent) => {
        if (event.type === 'exit') {
          throw new Error('exit event handler failed');
        }
      });
      const handle = await ShellExecutionService.execute(
        'echo done',
        '/test/dir',
        onOutputThrows,
        new AbortController().signal,
        shellExecutionConfig,
      );
      await new Promise((resolve) => process.nextTick(resolve));
      mock.setFinalOutput('done\n');
      mock.resolve({ stdout: '', stderr: '', code: 0, interrupted: false });

      const result = await handle.result;

      expect(result.exitCode).toBe(0);
      expect(result.aborted).toBe(false);
      expect(result.output).toBe('done');
      expect(mockRunLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('onOutputEvent failed'),
      );
    });

    // 【補足】サービス内部の完了処理（ここではバイナリ判定）が例外を投げた場合、Promise が永遠に未確定になるのではなく、
    // exitCode=1・error 付きの失敗結果で確定し、processTiming は保持されることを確認する。
    it('settles with failure when completion processing throws', async () => {
      mockIsBinary.mockImplementationOnce(() => {
        throw new Error('binary detection failed');
      });
      const mock = setupMockShellExec();
      const handle = await ShellExecutionService.execute(
        'echo done',
        '/test/dir',
        onOutputEventMock,
        new AbortController().signal,
        shellExecutionConfig,
      );
      await new Promise((resolve) => process.nextTick(resolve));
      mock.setFinalOutput('done\n');
      mock.resolve({
        stdout: '',
        stderr: '',
        code: 0,
        interrupted: false,
        processTiming: { startedAt: 1000, endedAt: 1160, durationMs: 160 },
      });

      const result = await handle.result;
      expect(result.processTiming).toEqual({
        startedAt: 1000,
        endedAt: 1160,
        durationMs: 160,
      });

      expect(result.exitCode).toBe(1);
      expect(result.error?.message).toBe('binary detection failed');
    });
  });

  // 【補足】プロセス（ツリー）の強制終了に失敗し、exec() の result が reject された場合のテスト群。
  // ShellTerminationError は、終了失敗の理由と、それまでに得られた ExecResult を一緒に持つ例外。
  describe('Termination Failure', () => {
    // 【補足】終了失敗で reject されても、例外に含まれる結果（中断・タイムアウト・時刻）と部分出力から結果を組み立てて確定し、
    // 出力ポーリングを止め、exit イベントも通知することを確認する。vi.spyOn で TaskOutput.stopPolling の呼び出しを監視する。
    it('settles the execution when the shell result rejects after root exit', async () => {
      const stopPollingSpy = vi.spyOn(TaskOutput, 'stopPolling');
      try {
        const mock = setupMockShellExec();
        const handle = await ShellExecutionService.execute(
          'sleep 120 && tail -50 output',
          '/test/dir',
          onOutputEventMock,
          new AbortController().signal,
          shellExecutionConfig,
        );
        await new Promise((resolve) => process.nextTick(resolve));
        mock.setFinalOutput('partial output\n');
        mock.reject(
          new ShellTerminationError(
            'Failed to terminate process tree pid=12345',
            new Error('taskkill exit 128'),
            {
              stdout: '',
              stderr: '',
              code: 0,
              processTiming: {
                startedAt: 1000,
                endedAt: 1160,
                durationMs: 160,
              },
              interrupted: true,
              timedOut: true,
              outputLimitExceeded: false,
            },
          ),
        );

        const result = await handle.result;

        expect(result.exitCode).toBe(0);
        expect(result.aborted).toBe(true);
        expect(result.timedOut).toBe(true);
        expect(result.processTiming).toEqual({
          startedAt: 1000,
          endedAt: 1160,
          durationMs: 160,
        });
        expect(result.signal).toBeNull();
        expect(result.error).toBeInstanceOf(Error);
        expect(result.error?.message).toBe(
          'Failed to terminate process tree pid=12345',
        );
        expect(result.output).toBe('partial output');
        expect(stopPollingSpy).toHaveBeenCalledWith('btest');
        expect(onOutputEventMock).toHaveBeenCalledWith({
          type: 'exit',
          exitCode: 0,
          signal: null,
        });
      } finally {
        stopPollingSpy.mockRestore();
      }
    });

    // 【補足】preserveStdoutAndStderr（stdout と stderr を分けて返す。フック実行などで使用）の場合、
    // 例外に含まれる元の stdout/stderr を保ち、stderr に終了失敗のメッセージを追記する。
    it('preserves original stdout and stderr when a pipe result rejects', async () => {
      const mock = setupMockShellExec();
      const handle = await ShellExecutionService.execute(
        'hook-command',
        '/test/dir',
        onOutputEventMock,
        new AbortController().signal,
        { ...shellExecutionConfig, preserveStdoutAndStderr: true },
      );
      await new Promise((resolve) => process.nextTick(resolve));
      mock.reject(
        new ShellTerminationError(
          'termination failed',
          new Error('taskkill exit 128'),
          {
            stdout: 'original stdout\n',
            stderr: 'original stderr\n',
            code: 0,
            interrupted: true,
            timedOut: false,
            outputLimitExceeded: false,
          },
        ),
      );

      const result = await handle.result;

      expect(result.stdout).toBe('original stdout');
      expect(result.stderr).toContain('original stderr');
      expect(result.stderr).toContain('termination failed');
      expect(result.aborted).toBe(true);
    });

    // 【補足】reject された例外に結果が無い（ただの Error）場合は、TaskOutput に溜まった出力を代わりに使う。
    it('falls back to TaskOutput streams when the rejection has no result', async () => {
      const mock = setupMockShellExec();
      mock.setFinalOutput('full pipe output\n');
      mock.setFinalStderr('pipe stderr\n');
      const handle = await ShellExecutionService.execute(
        'hook-command',
        '/test/dir',
        onOutputEventMock,
        new AbortController().signal,
        { ...shellExecutionConfig, preserveStdoutAndStderr: true },
      );
      await new Promise((resolve) => process.nextTick(resolve));
      mock.reject(new Error('termination failed'));

      const result = await handle.result;

      expect(result.stdout).toBe('full pipe output');
      expect(result.stderr).toContain('pipe stderr');
      expect(result.stderr).toContain('termination failed');
    });

    // 【補足】バックグラウンドタスク（backgroundTaskId あり）の出力ファイルは、出力が小さく不要に見えても削除しない。
    // 後からモデルやユーザーがファイルを読みに来るため。
    it('keeps the output file for a background task when the result rejects', async () => {
      const mock = setupMockShellExec();
      mock.setOutputFileRedundant(true);
      const handle = await ShellExecutionService.execute(
        'background-command',
        '/test/dir',
        onOutputEventMock,
        new AbortController().signal,
        shellExecutionConfig,
      );
      await new Promise((resolve) => process.nextTick(resolve));
      mock.setFinalOutput('small output\n');
      mock.reject(
        new ShellTerminationError(
          'termination failed',
          new Error('taskkill exit 128'),
          {
            stdout: '',
            stderr: '',
            code: 0,
            interrupted: true,
            backgroundTaskId: 'btask',
          },
        ),
      );

      const result = await handle.result;

      expect(mock.deleteOutputFile).not.toHaveBeenCalled();
      expect(result.output).toBe('small output');
    });
  });

  // 【補足】kill() が失敗（Windows の Access is denied など）しても、管理表からコマンドを消さずに残し、
  // 再度 kill() を試せることを確認する。消してしまうと、生き残ったプロセスを二度と止められなくなる。
  it('retains a failed stop for a subsequent retry instead of dropping its command', async () => {
    const mock = setupMockShellExec(12349);
    await ShellExecutionService.execute(
      'sleep 5',
      '/test/dir',
      onOutputEventMock,
      new AbortController().signal,
      shellExecutionConfig,
    );
    mock.killFn.mockRejectedValueOnce(new Error('Access is denied'));
    await expect(ShellExecutionService.kill(12349)).rejects.toThrow(
      'Access is denied',
    );
    expect(ShellExecutionService.getOutputFilePath(12349)).toBe('/mock/output');
    expect(ShellExecutionService.isActive(12349)).toBe(true);
    mock.killFn.mockResolvedValueOnce(undefined);
    await ShellExecutionService.kill(12349);
    expect(mock.killFn).toHaveBeenCalledTimes(2);
    expect(ShellExecutionService.getOutputFilePath(12349)).toBeUndefined();
  });

  // 【補足】フォアグラウンド実行がタイムアウトしたとき、強制終了せずバックグラウンドへ自動移行する機能のテスト。
  describe('Timeout Auto-Backgrounding', () => {
    // 【補足】autoBackgroundOnTimeout 有効時、exec() に shouldAutoBackground が渡り、onTimeout で登録されたコールバックを
    // 呼ぶとバックグラウンドへ移る（ID 'bg-<pid>'、制限時間 backgroundTimeout）。理由は 'timeout'。
    // この経路ではストール監視（startStallWatchdog）は開始しない。
    it('moves the execution to background with timeout reason when configured', async () => {
      const mock = setupMockShellExec();
      const abortController = new AbortController();
      const handle = await ShellExecutionService.execute(
        'npm test',
        '/test/dir',
        onOutputEventMock,
        abortController.signal,
        {
          ...shellExecutionConfig,
          originalCommand: 'npm test',
          autoBackgroundOnTimeout: true,
          backgroundTimeout: 600000,
        },
      );

      expect(mock.options).toEqual(
        expect.objectContaining({
          shouldAutoBackground: true,
        }),
      );
      expect(mock.onTimeoutFn).toHaveBeenCalledTimes(1);

      const timeoutCallback = mock.onTimeoutFn.mock.calls[0][0];
      timeoutCallback(vi.fn());

      const result = await handle.result;
      expect(mock.backgroundFn).toHaveBeenCalledExactlyOnceWith(
        'bg-12345',
        600000,
        expect.any(Function),
      );
      expect(result.backgrounded).toBe(true);
      expect(result.backgroundReason).toBe('timeout');
      expect(mockStartStallWatchdog).not.toHaveBeenCalled();

      await ShellExecutionService.kill(12345);
    });
  });

  // 【補足】明示的なバックグラウンド化（モデル指示 startInBackground、SDK/ユーザー操作）のテスト群。
  // ExecutionLifecycleService は実行中タスクのライフサイクル（バックグラウンド化・完了通知）を管理する共通サービス。
  describe('Explicit Backgrounding', () => {
    // 【補足】PowerShell を SDK 操作でバックグラウンド化した場合、background() による新しい期限設定は行わず、
    // フォアグラウンドの絶対タイムアウト（absoluteTimeout）がそのまま有効であることを確認する。
    it('leaves the foreground deadline in place when SDK backgrounding PowerShell', async () => {
      const mock = setupMockShellExec();
      const handle = await ShellExecutionService.execute(
        'Start-Sleep 10',
        '/test/dir',
        onOutputEventMock,
        new AbortController().signal,
        {
          ...shellExecutionConfig,
          shellType: 'powershell',
          taskKind: 'bash',
          sessionId: 'powershell-session',
          absoluteTimeout: 1000,
        },
      );
      expect(
        ExecutionLifecycleService.backgroundTasks({ sessionId: 'powershell-session' }),
      ).toBe(true);
      expect((await handle.result).backgrounded).toBe(true);
      expect(mock.options?.timeout).toBe(1000);
      expect(mock.backgroundFn).not.toHaveBeenCalled();
      await ShellExecutionService.kill(mock.pid);
    });

    // 【補足】foregroundOnly（インラインスキル内のコマンドなど内部処理）は、バックグラウンド化の対象にならない。
    it('keeps internal foreground-only work out of background task controls', async () => {
      const mock = setupMockShellExec();
      const handle = await ShellExecutionService.execute(
        'printf skill-output',
        '/test/dir',
        onOutputEventMock,
        new AbortController().signal,
        {
          ...shellExecutionConfig,
          sessionId: 'inline-skill-session',
          foregroundOnly: true,
        },
      );
      expect(
        ExecutionLifecycleService.backgroundTasks({ sessionId: 'inline-skill-session' }),
      ).toBe(false);
      expect(ExecutionLifecycleService.background(mock.pid, 'user')).toBeUndefined();
      expect(mock.backgroundFn).not.toHaveBeenCalled();
      mock.resolve({ stdout: '', stderr: '', code: 0, interrupted: false });
      expect((await handle.result).exitCode).toBe(0);
    });

    // 【補足】バックグラウンドタスクの期限切れで停止を試みて失敗した場合（background() の第 3 引数のコールバックで通知）、
    // タスクを所有するエージェントへ task-notification（XML 風のプロンプト）をコマンドキューに積む。
    // タスク自体は完了扱いにせず（<status> なし）、実行中のまま残すことを確認する。
    it('notifies the task owner of a failed deadline stop without settling the task', async () => {
      const mock = setupMockShellExec();
      const sessionId = 'deadline-stop-session';
      const customContext = Object.freeze({ tenant: 'test' });
      const handle = await ShellExecutionService.execute(
        'npm test',
        '/test/dir',
        onOutputEventMock,
        new AbortController().signal,
        {
          ...shellExecutionConfig,
          sessionId,
          customContext,
          ownerAgentId: 'deadline-owner',
          taskId: 'bdeadline',
          toolUseId: 'tool-deadline',
          taskDescription: 'Run tests',
          startInBackground: { reason: 'model' },
          backgroundTimeout: 20,
        },
      );
      expect((await handle.result).backgrounded).toBe(true);
      mock.backgroundFn.mock.calls[0]?.[2]?.(20);
      const notification = getCommandQueueSnapshot().find(
        (entry) => entry.sessionId === sessionId,
      );
      expect(notification).toMatchObject({
        targetAgentId: 'deadline-owner',
        commandMode: 'task-notification',
        priority: 'next',
        customContext,
      });
      expect(notification?.prompt).toContain('<task-id>bdeadline</task-id>');
      expect(notification?.prompt).toContain('<tool-use-id>tool-deadline</tool-use-id>');
      expect(notification?.prompt).toContain('<output-file>/mock/output</output-file>');
      expect(notification?.prompt).toContain('timed out after 20 ms. The stop attempt failed.');
      expect(notification?.prompt).not.toContain('<status>');
      expect(ShellExecutionService.isActive(mock.pid)).toBe(true);
      await ShellExecutionService.kill(mock.pid);
    });

    // 【補足】期限切れによる終了処理の最中に kill() が呼ばれた場合、kill が先に「停止済み」を発行せず、
    // プロセスが実際に終わってからタイムアウト結果（timedOut, 143）として完了通知が 1 回だけ出ることを確認する。
    // setImmediate で 1 回イベントループを回し、その時点ではまだ通知されていないことを見ている。
    it('publishes the timeout result when a stop joins deadline termination', async () => {
      const mock = setupMockShellExec();
      const completed = vi.fn();
      ExecutionLifecycleService.onBackgroundComplete(completed);
      try {
        const handle = await ShellExecutionService.execute(
          'npm test',
          '/test/dir',
          onOutputEventMock,
          new AbortController().signal,
          {
            ...shellExecutionConfig,
            startInBackground: { reason: 'model' },
            backgroundTimeout: 20,
          },
        );
        expect((await handle.result).backgrounded).toBe(true);

        mock.markTimedOut();
        const stopping = ShellExecutionService.kill(mock.pid);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(completed).not.toHaveBeenCalled();

        mock.resolve({
          stdout: '',
          stderr: '',
          code: 143,
          signal: 15,
          interrupted: false,
          timedOut: true,
          timeoutMs: 20,
          backgroundTaskId: `bg-${mock.pid}`,
        });
        await stopping;
        expect(completed).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ timedOut: true, exitCode: 143 }),
        );
      } finally {
        ExecutionLifecycleService.offBackgroundComplete(completed);
      }
    });

    // 【補足】フォアグラウンドのタスクを SDK 操作（toolUseId 指定）でバックグラウンドへ移すと、その時点で期限が設定される。
    // 2 回目の backgroundTasks() は既に移動済みなので false。理由は 'user'。
    it('starts the background deadline when a foreground task is moved by SDK control', async () => {
      const mock = setupMockShellExec();
      const handle = await ShellExecutionService.execute(
        'npm test',
        '/test/dir',
        onOutputEventMock,
        new AbortController().signal,
        {
          ...shellExecutionConfig,
          taskKind: 'bash',
          taskId: 'bmanual',
          toolUseId: 'tool-manual',
          backgroundTimeout: 600000,
        },
      );
      expect(mock.backgroundFn).not.toHaveBeenCalled();

      const selection = { sessionId: 'default', toolUseId: 'tool-manual' };
      expect(ExecutionLifecycleService.backgroundTasks(selection)).toBe(true);
      expect(ExecutionLifecycleService.backgroundTasks(selection)).toBe(false);
      expect(await handle.result).toMatchObject({
        backgrounded: true,
        backgroundReason: 'user',
      });
      expect(mock.backgroundFn).toHaveBeenCalledExactlyOnceWith(
        'bmanual',
        600000,
        expect.any(Function),
      );
      await ShellExecutionService.kill(mock.pid);
    });

    // 【補足】すぐ失敗する短いコマンドでも、handle を返す前にバックグラウンドタスクとして登録・通知・ストール監視開始まで
    // 済ませることを確認する。そうしないと、完了済みタスクの登録漏れで通知が失われる。
    // mock.resolve() を execute() より前に呼んで「既に終わっている」状況を作っている。
    it('registers an already-settled short command before returning its handle', async () => {
      const mock = setupMockShellExec();
      const onBackground = vi.fn();
      ExecutionLifecycleService.onBackground(onBackground);
      try {
        mock.resolve({
          stdout: '',
          stderr: 'command not found',
          code: 127,
          interrupted: false,
        });

        const handle = await ShellExecutionService.execute(
          'missing-command',
          '/test/dir',
          onOutputEventMock,
          new AbortController().signal,
          {
            ...shellExecutionConfig,
            originalCommand: 'missing-command',
            taskId: 'bfastfail',
            ownerAgentId: 'agent-1',
            toolUseId: 'tool-1',
            startInBackground: { reason: 'model' },
            backgroundTimeout: 900000,
          },
        );

        const result = await handle.result;
        expect(mock.backgroundFn).toHaveBeenCalledExactlyOnceWith(
          'bfastfail',
          900000,
          expect.any(Function),
        );
        expect(onBackground).toHaveBeenCalledWith(
          expect.objectContaining({
            executionId: 12345,
            taskId: 'bfastfail',
            reason: 'model',
          }),
        );
        expect(mockStartStallWatchdog).toHaveBeenCalledWith({
          taskId: 'bfastfail',
          outputPath: '/mock/output',
          description: 'missing-command',
          toolUseId: 'tool-1',
          targetAgentId: 'agent-1',
          sessionId: 'default',
        });
        expect(result).toMatchObject({
          backgrounded: true,
          backgroundReason: 'model',
          pid: 12345,
        });
      } finally {
        ExecutionLifecycleService.offBackground(onBackground);
      }
    });
  });

  // 【補足】中断（interrupted=true）の結果が aborted フラグに反映されることのテスト。
  describe('Aborting Commands', () => {
    it('should set the aborted flag when signal is aborted', async () => {
      const { result } = await simulateExecution('sleep 10', (mock) => {
        mock.resolve({
          stdout: '',
          stderr: '',
          code: 137, // 128 + 9 = SIGKILL （強制終了のシグナル）
          interrupted: true,
        });
      });

      expect(result.aborted).toBe(true);
    });
  });

  // 【補足】バイナリ出力の事後判定のテスト群。現在はバイナリと判定されても出力を捨てず、デコード済みテキストを返す。
  describe('Binary Output (post-hoc detection)', () => {
    // 【補足】isBinary が true でも '[Binary output:' のような置き換えをせず、デコードした内容（JSON 部分を含む）を残す。
    it('retains decoded text and JSON even when binary detection is true', async () => {
      mockIsBinary.mockReturnValue(true);

      const { result } = await simulateExecution('cat image.png', (mock) => {
        mock.setFinalOutput(Buffer.concat([
          Buffer.from('HEADER\n'),
          Buffer.from([0, 255, 254]),
          Buffer.from('\n{"ok":true}\n'),
        ]).toString('utf8'));
        mock.resolve({
          stdout: '',
          stderr: '',
          code: 0,
          interrupted: false,
        });
      });

      expect(result.output).toBe('HEADER\n\0��\n{"ok":true}');
      expect(result.output).not.toContain('[Binary output:');
      expect(onOutputEventMock).toHaveBeenCalledWith({
        type: 'exit',
        exitCode: 0,
        signal: null,
      });
    });

    // 【補足】結果の整形は前後の空行を除くだけで、行頭インデント・ANSI 色コード・制御文字は保持する。
    it('preserves indentation, ANSI and control characters in the decoded result', async () => {
      const { result } = await simulateExecution('printf mixed', (mock) => {
        mock.setFinalOutput('\n  \n  \x1b[31mHEADER\x1b[0m\0\x07\n');
        mock.resolve({ stdout: '', stderr: '', code: 0, interrupted: false });
      });
      expect(result.output).toBe('  \x1b[31mHEADER\x1b[0m\0\x07');
    });

    it('should return normal text output when not binary', async () => {
      mockIsBinary.mockReturnValue(false);

      const { result } = await simulateExecution('cat text.txt', (mock) => {
        mock.setFinalOutput('hello world\n');
        mock.resolve({
          stdout: 'hello world\n',
          stderr: '',
          code: 0,
          interrupted: false,
        });
      });

      expect(result.output).toBe('hello world');
    });
  });

  // 【補足】下位の Shell.exec() との連携のテスト群。
  describe('Shell.exec() integration', () => {
    // 【補足】実行前に、追跡しているカレントディレクトリ（setCwd）を書き換えないこと。
    it('does not mutate tracked CWD before executing', async () => {
      const mock = setupMockShellExec();
      await ShellExecutionService.execute(
        'ls',
        '/my/cwd',
        onOutputEventMock,
        new AbortController().signal,
        shellExecutionConfig,
      );
      expect(mockSetCwd).not.toHaveBeenCalled();
      // Clean up
      // 後始末（未確定の実行を終わらせる）
      mock.resolve({ stdout: '', stderr: '', code: 0, interrupted: false });
    });

    // 【補足】起動パラメータ（環境変数など）を加工する transformSpawn 関数が exec() に渡されていること。
    it('should pass transformSpawn in ExecOptions', async () => {
      const mock = setupMockShellExec();
      await ShellExecutionService.execute(
        'ls',
        '/test',
        onOutputEventMock,
        new AbortController().signal,
        shellExecutionConfig,
      );

      expect(mock.options?.transformSpawn).toBeDefined();
      expect(typeof mock.options?.transformSpawn).toBe('function');
      // Clean up
      // 後始末（未確定の実行を終わらせる）
      mock.resolve({ stdout: '', stderr: '', code: 0, interrupted: false });
    });
  });
});

// 【補足】子プロセスに渡す環境変数のテスト群。transformSpawn を直接呼び出し、加工後の env を検査する。
// vi.stubEnv で process.env を一時的に書き換え、afterEach の vi.unstubAllEnvs() で元に戻す。
// vi.resetModules() + 動的 import は、モジュール読み込み時に環境を判定する処理を、書き換え後の env で再評価させるため。
describe('ShellExecutionService environment variables', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPlatform.mockReturnValue('linux');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】GitHub Actions 上（GITHUB_SHA あり）で動く場合、秘密情報の漏洩を防ぐため、許可されていない環境変数
  // （MY_SENSITIVE_VAR）を除き、PATH などの安全な変数とテスト用変数だけを渡すことを確認する。
  it('should use a sanitized environment when in a GitHub run', async () => {
    vi.stubEnv('GITHUB_SHA', 'test-sha');
    vi.stubEnv('MY_SENSITIVE_VAR', 'secret-value');
    vi.stubEnv('PATH', '/test/path');
    vi.stubEnv(ENV_TEST_VAR, 'test-value');

    vi.resetModules();
    const { ShellExecutionService } = await import(
      './shellExecutionService.js'
    );

    const mock = setupMockShellExec();
    await ShellExecutionService.execute(
      'test-cp-command',
      '/',
      vi.fn(),
      new AbortController().signal,
      {
        ...shellExecutionConfig,
        sanitizationConfig: {
          enableEnvironmentVariableRedaction: false,
          allowedEnvironmentVariables: [],
          blockedEnvironmentVariables: [],
        },
      },
    );

    // Get the captured transformSpawn and invoke it to check env
    // 捕捉した transformSpawn を呼び出して、加工後の環境変数を確認する
    const transformSpawn = mock.options?.transformSpawn;
    expect(transformSpawn).toBeDefined();

    const transformed = await transformSpawn!({
      program: 'bash',
      args: ['-c', 'test'],
      env: { ...process.env } as Record<string, string | undefined>,
      cwd: '/',
    });

    expect(transformed.env).not.toHaveProperty('MY_SENSITIVE_VAR');
    expect(transformed.env).toHaveProperty('PATH', '/test/path');
    expect(transformed.env).toHaveProperty(ENV_TEST_VAR, 'test-value');

    // Clean up
    // 後始末
    mock.resolve({ stdout: '', stderr: '', code: 0, interrupted: false });
    await new Promise(process.nextTick);
  });

  // 【補足】SURFACE=Github でも GitHub 上の実行とみなし、同様に無害化することを確認する。
  it('should use a sanitized environment when in a GitHub run (SURFACE=Github)', async () => {
    vi.stubEnv('SURFACE', 'Github');
    vi.stubEnv('MY_SENSITIVE_VAR', 'secret-value');
    vi.stubEnv('PATH', '/test/path');
    vi.stubEnv(ENV_TEST_VAR, 'test-value');

    vi.resetModules();
    const { ShellExecutionService } = await import(
      './shellExecutionService.js'
    );

    const mock = setupMockShellExec();
    await ShellExecutionService.execute(
      'test-cp-command-surface',
      '/',
      vi.fn(),
      new AbortController().signal,
      {
        ...shellExecutionConfig,
        sanitizationConfig: {
          enableEnvironmentVariableRedaction: false,
          allowedEnvironmentVariables: [],
          blockedEnvironmentVariables: [],
        },
      },
    );

    const transformSpawn = mock.options?.transformSpawn;
    expect(transformSpawn).toBeDefined();

    const transformed = await transformSpawn!({
      program: 'bash',
      args: ['-c', 'test'],
      env: { ...process.env } as Record<string, string | undefined>,
      cwd: '/',
    });

    expect(transformed.env).not.toHaveProperty('MY_SENSITIVE_VAR');
    expect(transformed.env).toHaveProperty('PATH', '/test/path');
    expect(transformed.env).toHaveProperty(ENV_TEST_VAR, 'test-value');

    // Clean up
    // 後始末
    mock.resolve({ stdout: '', stderr: '', code: 0, interrupted: false });
    await new Promise(process.nextTick);
  });

  // 【補足】GitHub 上でなければ process.env をそのまま渡す（ユーザーのローカル環境を尊重）。
  it('should include the full process.env when not in a GitHub run', async () => {
    vi.stubEnv('MY_TEST_VAR', 'test-value');
    vi.stubEnv('GITHUB_SHA', '');
    vi.stubEnv('SURFACE', '');
    vi.resetModules();
    const { ShellExecutionService } = await import(
      './shellExecutionService.js'
    );

    const mock = setupMockShellExec();
    await ShellExecutionService.execute(
      'test-cp-command-no-github',
      '/',
      vi.fn(),
      new AbortController().signal,
      shellExecutionConfig,
    );

    const transformSpawn = mock.options?.transformSpawn;
    expect(transformSpawn).toBeDefined();

    const transformed = await transformSpawn!({
      program: 'bash',
      args: ['-c', 'test'],
      env: { ...process.env } as Record<string, string | undefined>,
      cwd: '/',
    });

    expect(transformed.env).toHaveProperty('MY_TEST_VAR', 'test-value');

    // Clean up
    // 後始末
    mock.resolve({ stdout: '', stderr: '', code: 0, interrupted: false });
    await new Promise(process.nextTick);
  });

  // 【補足】ユーザーの git 設定（GIT_CONFIG_COUNT / KEY_n / VALUE_n による環境変数経由の設定）をそのまま通し、
  // credential.helper を無効化する設定を勝手に追加しないこと。また、パスワード入力プロンプト関連の変数
  // （GIT_ASKPASS, DISPLAY など）は、サービス側で勝手に値を入れず、ユーザーが設定していればその値を通すことを確認する。
  // `as const` で配列をリテラル型のタプルにし、(typeof PROMPT_ENV_KEYS)[number] で要素の文字列リテラル型のユニオンを得ている。
  it('should pass through user git config and not clobber credential.helper', async () => {
    const PROMPT_ENV_KEYS = [
      'GIT_TERMINAL_PROMPT',
      'GIT_ASKPASS',
      'SSH_ASKPASS',
      'GH_PROMPT_DISABLED',
      'GCM_INTERACTIVE',
      'DISPLAY',
      'DBUS_SESSION_BUS_ADDRESS',
    ] as const;
    const USER_PROMPT_ENV: Record<(typeof PROMPT_ENV_KEYS)[number], string> = {
      GIT_TERMINAL_PROMPT: '1',
      GIT_ASKPASS: '/usr/bin/git-askpass',
      SSH_ASKPASS: '/usr/bin/ssh-askpass',
      GH_PROMPT_DISABLED: '0',
      GCM_INTERACTIVE: 'auto',
      DISPLAY: ':0',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/dbus',
    };

    vi.resetModules();
    vi.stubEnv('GIT_CONFIG_COUNT', '2');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'core.editor');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'vim');
    vi.stubEnv('GIT_CONFIG_KEY_1', 'pull.rebase');
    vi.stubEnv('GIT_CONFIG_VALUE_1', 'true');
    vi.stubEnv('GIT_CONFIG_KEY_2', undefined);
    vi.stubEnv('GIT_CONFIG_VALUE_2', undefined);
    for (const key of PROMPT_ENV_KEYS) {
      vi.stubEnv(key, undefined);
    }

    const { ShellExecutionService } = await import(
      './shellExecutionService.js'
    );

    const mock = setupMockShellExec();
    await ShellExecutionService.execute(
      'test-cp-headless-git',
      '/',
      vi.fn(),
      new AbortController().signal,
      shellExecutionConfig,
    );

    const transformSpawn = mock.options?.transformSpawn;
    expect(transformSpawn).toBeDefined();

    const transformed = await transformSpawn!({
      program: 'bash',
      args: ['-c', 'test'],
      env: { ...process.env } as Record<string, string | undefined>,
      cwd: '/',
    });

    const cpEnv = transformed.env;
    for (const key of PROMPT_ENV_KEYS) {
      expect(cpEnv[key]).toBeUndefined();
    }

    // Existing values should be preserved
    // 既存の値は保持されるべき
    expect(cpEnv).toHaveProperty('GIT_CONFIG_KEY_0', 'core.editor');
    expect(cpEnv).toHaveProperty('GIT_CONFIG_VALUE_0', 'vim');
    expect(cpEnv).toHaveProperty('GIT_CONFIG_KEY_1', 'pull.rebase');
    expect(cpEnv).toHaveProperty('GIT_CONFIG_VALUE_1', 'true');

    // The credential.helper reset should not be injected.
    // credential.helper をリセットする設定（KEY_2/VALUE_2）は注入されないこと
    expect(cpEnv).toHaveProperty('GIT_CONFIG_COUNT', '2');
    expect(cpEnv['GIT_CONFIG_KEY_2']).toBeUndefined();
    expect(cpEnv['GIT_CONFIG_VALUE_2']).toBeUndefined();

    for (const [key, value] of Object.entries(USER_PROMPT_ENV)) {
      vi.stubEnv(key, value);
    }

    const userEnvTransformed = await transformSpawn!({
      program: 'bash',
      args: ['-c', 'test'],
      env: { ...process.env } as Record<string, string | undefined>,
      cwd: '/',
    });

    expect(userEnvTransformed.env).toMatchObject({
      ...USER_PROMPT_ENV,
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'core.editor',
      GIT_CONFIG_VALUE_0: 'vim',
      GIT_CONFIG_KEY_1: 'pull.rebase',
      GIT_CONFIG_VALUE_1: 'true',
    });
    expect(userEnvTransformed.env['GIT_CONFIG_KEY_2']).toBeUndefined();
    expect(userEnvTransformed.env['GIT_CONFIG_VALUE_2']).toBeUndefined();

    // Clean up
    // 後始末
    mock.resolve({ stdout: '', stderr: '', code: 0, interrupted: false });
    await new Promise(process.nextTick);
  });

  // 【補足】製品側が渡す environmentPreparation.beforeSanitization フックで、ホスト固有の識別用環境変数
  // （HOST_BUSINESS_* など）を削除できることを確認する。子プロセス（さらにその先の CLI）にホストの身元情報が漏れないようにする。
  it('applies product-supplied environment preparation after merging spawn inputs', async () => {
    // Set the host business identity env vars in process.env. Shell.exec()'s
    // buildProcessEnv copies process.env into params.env, which then gets
    // spread into baseEnv — so these would survive sanitization unless
    // explicitly stripped after the spread.
    //
    // 日本語
    // ホストの業務識別用の環境変数を process.env に設定する。Shell.exec() の buildProcessEnv は
    // process.env を params.env にコピーし、それが baseEnv に展開（spread）される。
    // そのため、展開後に明示的に除去しない限り、これらは無害化処理を通り抜けて残ってしまう。
    vi.stubEnv('HOST_CLIENT_TYPE', '99');
    vi.stubEnv('HOST_BUSINESS_PRODUCT', 'work');
    vi.stubEnv('HOST_BUSINESS_TYPE', 'chat');
    vi.stubEnv('HOST_BUSINESS_SUB_TASK', 'analysis');
    vi.stubEnv('HOST_SCENE', 'assistant');
    vi.stubEnv('PATH', '/test/path');

    vi.resetModules();
    const { ShellExecutionService } = await import(
      './shellExecutionService.js'
    );

    const mock = setupMockShellExec();
    await ShellExecutionService.execute(
      'test-strip-host-identity',
      '/',
      vi.fn(),
      new AbortController().signal,
      { ...shellExecutionConfig, environmentPreparation: { beforeSanitization(env) {
        for (const key of ['HOST_CLIENT_TYPE', 'HOST_BUSINESS_PRODUCT', 'HOST_BUSINESS_TYPE', 'HOST_BUSINESS_SUB_TASK', 'HOST_SCENE']) delete env[key];
      } } },
    );

    const transformSpawn = mock.options?.transformSpawn;
    expect(transformSpawn).toBeDefined();

    // Pass the host business identity vars in BOTH env-shape positions: process.env (read by
    // the service) AND params.env (spread on top of sanitizedEnv).
    // The strip must run after the spread, so both must be cleared.
    //
    // 日本語
    // ホスト識別用の変数を、環境変数が入る両方の位置に渡す: process.env（サービスが読む）と
    // params.env（sanitizedEnv の上に展開される）。除去は展開後に行う必要があるので、両方とも消えていなければならない。
    const transformed = await transformSpawn!({
      program: 'bash',
      args: ['-c', 'test'],
      env: {
        ...process.env,
        HOST_CLIENT_TYPE: '99',
        HOST_BUSINESS_PRODUCT: 'work',
        HOST_BUSINESS_TYPE: 'chat',
        HOST_BUSINESS_SUB_TASK: 'analysis',
        HOST_SCENE: 'assistant',
      } as Record<string, string | undefined>,
      cwd: '/',
    });

    expect(transformed.env).not.toHaveProperty('HOST_CLIENT_TYPE');
    expect(transformed.env).not.toHaveProperty('HOST_BUSINESS_PRODUCT');
    expect(transformed.env).not.toHaveProperty('HOST_BUSINESS_TYPE');
    expect(transformed.env).not.toHaveProperty('HOST_BUSINESS_SUB_TASK');
    expect(transformed.env).not.toHaveProperty('HOST_SCENE');
    // Sanity check: unrelated vars survive
    // 健全性チェック: 無関係な変数は残っている
    expect(transformed.env).toHaveProperty('PATH', '/test/path');

    mock.resolve({ stdout: '', stderr: '', code: 0, interrupted: false });
    await new Promise(process.nextTick);
  });
});
