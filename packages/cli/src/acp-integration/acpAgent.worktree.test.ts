/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Phase C ACP worktree context restore — agent-level integration tests.
 *
 * Coverage (this file):
 *   VP1: loadSession with a stale sidecar — pendingWorktreeNotice stays null.
 *   VP2: loadSession with a live sidecar — pendingWorktreeNotice is set to
 *        the contextMessage from restoreWorktreeContext.
 *   VP2b: restoreWorktreeContext throws — session still loads, notice null.
 *
 * VP3 / VP4 (Session.prompt consumption) are in Session.worktree.test.ts.
 */

// 【補足】このファイルの役割: ACP セッション再開時の worktree 文脈復元（Phase C）を、
// エージェント（QwenAgent）レベルで検証する統合テスト。
// 上のライセンスヘッダー内の説明の訳:
//   Phase C ACP worktree 文脈復元 — エージェントレベルの統合テスト。
//   VP1: 古い（stale）サイドカーで loadSession した場合、pendingWorktreeNotice は null のまま。
//   VP2: 生きている（live）サイドカーで loadSession した場合、pendingWorktreeNotice に
//        restoreWorktreeContext が返した contextMessage が設定される。
//   VP2b: restoreWorktreeContext が例外を投げてもセッションは読み込まれ、通知は null のまま。
//   VP3 / VP4（Session.prompt 側での消費）は Session.worktree.test.ts にある。
// 検証対象は packages/cli/src/acp-integration/acpAgent.ts の #restoreWorktreeOnResume()
// （loadSession / unstable_resumeSession から呼ばれる）。サイドカー（sidecar）とは
// `<sessionId>.worktree.json` という、セッション JSONL の横に置かれる worktree 情報ファイル。
// 設定された pendingWorktreeNotice は Session.ts の prompt() で <system-reminder> として
// 次のユーザープロンプトの先頭に注入される。

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  afterAll,
} from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------
// 巻き上げ（hoisted）モック
// 【補足】vi.mock() はファイル先頭に巻き上げられ import より先に実行されるため、
// モックファクトリーが参照する変数は vi.hoisted() で同じく先に作っておく必要がある。

// 【補足】終了時クリーンアップ処理（process 終了時のフック登録）をモック化し、
// テスト中に本物の終了処理が走らないようにする。
const { mockRunExitCleanup, mockRegisterCleanup } = vi.hoisted(() => ({
  mockRunExitCleanup: vi.fn().mockResolvedValue(undefined),
  mockRegisterCleanup: vi.fn(),
}));
vi.mock('../utils/cleanup.js', () => ({
  runExitCleanup: mockRunExitCleanup,
  registerCleanup: mockRegisterCleanup,
}));

// 【補足】ACP 接続の `closed` Promise をテスト側から解決（resolve）できるようにする状態。
// runAcpAgent() は接続が閉じるまで await し続けるので、各テストの最後に resolve() して
// エージェントのメインループを終わらせる。reset() は毎テスト新しい未解決 Promise を作る。
const { mockConnectionState } = vi.hoisted(() => {
  const state = {
    resolve: () => {},
    promise: null as unknown as Promise<void>,
    reset() {
      state.promise = new Promise<void>((r) => {
        state.resolve = r;
      });
    },
  };
  state.reset();
  return { mockConnectionState: state };
});

// 【補足】ACP SDK のモック。AgentSideConnection は beforeEach で差し替え、
// コンストラクタに渡されるエージェント生成関数（factory）を捕捉する。
// RequestError の静的ファクトリーは data をマージした Error を返すだけの簡易版。
vi.mock('@agentclientprotocol/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agentclientprotocol/sdk')>()),
  AgentSideConnection: vi.fn().mockImplementation(() => ({
    get closed() {
      return mockConnectionState.promise;
    },
  })),
  RequestError: class RequestError extends Error {
    static authRequired = vi
      .fn()
      .mockImplementation((data: unknown, msg: string) => {
        const err = new Error(msg);
        Object.assign(err, data);
        return err;
      });
    static invalidParams = vi
      .fn()
      .mockImplementation((data: unknown, msg: string) => {
        const err = new Error(msg);
        Object.assign(err, data);
        return err;
      });
  },
  PROTOCOL_VERSION: '1.0.0',
}));

// 【補足】以下 3 つは stdin/stdout を ACP 用の Web Stream / NDJSON ストリームに変換する部分の
// モック。実際の標準入出力に触れずにエージェントを起動するため。
vi.mock('./acp-output.js', () => ({
  createAcpOutput: () => ({
    stream: new WritableStream<Uint8Array>(),
    close: () => Promise.resolve(),
  }),
}));

vi.mock('@qwen-code/acp-bridge/ndJsonStream', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/acp-bridge/ndJsonStream')>();
  return {
    ...actual,
    ndJsonStream: vi.fn().mockReturnValue({}),
  };
});

vi.mock('node:stream', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:stream')>();
  return {
    ...actual,
    Writable: { ...actual.Writable, toWeb: vi.fn().mockReturnValue({}) },
    Readable: { ...actual.Readable, toWeb: vi.fn().mockReturnValue({}) },
  };
});

// Core mock — includes restoreWorktreeContext controllable per-test.
// core のモック — テストごとに挙動を変えられる restoreWorktreeContext を含む。
// 【補足】既定では { contextMessage: null, session: null }（＝復元するものなし）を返す。
// withDaemonSpan はトレーシング用スパンで包む関数だが、ここでは fn をそのまま実行するだけ。
const { mockRestoreWorktreeContext, mockWithDaemonSpan } = vi.hoisted(() => {
  const daemonSpan = { setAttribute: vi.fn() };
  return {
    mockRestoreWorktreeContext: vi
      .fn()
      .mockResolvedValue({ contextMessage: null, session: null }),
    mockWithDaemonSpan: vi.fn(
      async (
        _name: string,
        _attributes: Record<string, unknown>,
        fn: (span: typeof daemonSpan | undefined) => Promise<unknown>,
      ) => await fn(daemonSpan),
    ),
  };
});

// The agent imports the peer-messaging transport statically; its own core
// imports would reach past this suite's exhaustive core mock. Messaging is
// on by default, so the session settings below turn it off.
//
// 日本語
// エージェントはピア間メッセージング（peer-messaging）のトランスポートを静的に import しており、
// その中の core の import はこのスイートの網羅的な core モックをすり抜けてしまう。
// メッセージングは既定で有効なので、下のセッション設定で無効にしている。
// 【補足】`@qwen-code/qwen-code-core` のモックは importOriginal で本物を展開せず、必要な export を
// 列挙した「網羅的」な置き換えになっている。足りない export を参照するとテストが壊れるため、
// acpAgent.ts が新たに core の値を import したらここへの追加が必要になる。
vi.mock('../peerMessaging/peer-messaging.js', () => ({
  PeerMessaging: { start: vi.fn() },
}));
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  QWEN_DIR: '.qwen',
  registerSession: vi.fn(),
  createDebugLogger: () => ({
    debug: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  }),
  extractDaemonTraceContext: vi.fn(),
  withDaemonSpan: mockWithDaemonSpan,
  registerAcpEventLoopLagGauge: vi.fn(),
  startEventLoopLagMonitor: vi.fn(() => ({
    snapshot: vi.fn(() => ({
      meanMs: 0,
      p50Ms: 0,
      p99Ms: 0,
      maxMs: 0,
    })),
    dispose: vi.fn(),
  })),
  APPROVAL_MODE_INFO: {},
  APPROVAL_MODES: [],
  applyReasoningEffort: (
    config: {
      setReasoningEffort(effort: string | undefined): void;
      getReasoningEffort(): string | undefined;
    },
    effort: string | undefined,
  ) => {
    config.setReasoningEffort(effort);
    return config.getReasoningEffort() === effort;
  },
  REASONING_EFFORT_TIERS: ['low', 'medium', 'high', 'xhigh', 'max'],
  clampReasoningEffort: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).clampReasoningEffort,
  getGptReasoningCapabilities: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).getGptReasoningCapabilities,
  isReasoningEffortPlaceholder: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).isReasoningEffortPlaceholder,
  isOpenRouterHostname: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).isOpenRouterHostname,
  // The real parser: `model-configuration` gates every reasoning control on it,
  // and a stand-in would decide capability validity differently from the wire.
  // 本物のパーサーを使う: `model-configuration` はすべての推論（reasoning）コントロールを
  // これで判定しており、代用品だと実際の通信と異なる基準で能力の有効性を判断してしまうため。
  parseModelReasoningCapabilities: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).parseModelReasoningCapabilities,
  DEFAULT_STOP_HOOK_BLOCK_CAP: 8,
  DEFAULT_MAX_SUBAGENT_DEPTH: 5,
  DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH: 1024 * 1024,
  SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH_LIMIT: 100 * 1024 * 1024,
  DEFAULT_TOOL_RESULTS_TOTAL_CHARS_THRESHOLD: 500_000,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES: 1000,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD: 25_000,
  GOAL_CHECKPOINT_TIMEOUT_SECONDS_CAP: 900,
  GOAL_MAX_TURNS_CAP: 10_000,
  GOAL_MAX_ACTIVE_MINUTES_CAP: 10_080,
  DEFAULT_WEB_SEARCH_TIMEOUT_MS: 120_000,
  MAX_WEB_SEARCH_TIMEOUT_MS: 600_000,
  DEFAULT_WEB_SEARCH_MAX_PER_SESSION: 200,
  MAX_WEB_SEARCH_MAX_PER_SESSION: 10_000,
  PRIVATE_ACP_CAPABILITY_ENV: 'QWEN_CODE_PRIVATE_ACP_CAPABILITY',
  ApprovalMode: {
    DEFAULT: 'default',
    AUTO_EDIT: 'auto-edit',
    YOLO: 'yolo',
    PLAN: 'plan',
  },
  OutputFormat: {
    TEXT: 'text',
    JSON: 'json',
    STREAM_JSON: 'stream-json',
  },
  Kind: {
    Read: 'read',
    Edit: 'edit',
    Delete: 'delete',
    Move: 'move',
    Search: 'search',
    Execute: 'execute',
    Think: 'think',
    Fetch: 'fetch',
    Other: 'other',
  },
  AuthType: {},
  DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES: ['.agentignore', '.aiignore'],
  clearCachedCredentialFile: vi.fn(),
  QwenOAuth2Event: {},
  qwenOAuth2Events: { on: vi.fn(), off: vi.fn() },
  MCP_BUDGET_WARN_FRACTION: 0.75,
  MCPServerConfig: vi.fn().mockImplementation((...args: unknown[]) => ({
    _args: args,
  })),
  SessionService: vi.fn(),
  SessionIdCaseConflictError: class SessionIdCaseConflictError extends Error {
    override readonly name = 'SessionIdCaseConflictError';
  },
  Storage: {
    getRuntimeBaseDir: vi.fn(() => '/tmp/qwen-runtime-test'),
  },
  SESSION_TITLE_MAX_LENGTH: 200,
  DEFAULT_TOOL_OUTPUT_BATCH_BUDGET: 200_000,
  tokenLimit: vi.fn(),
  getMCPDiscoveryState: vi.fn(() => 'not_started'),
  getMCPServerStatus: vi.fn(() => 'disconnected'),
  MCPDiscoveryState: {
    NOT_STARTED: 'not_started',
    IN_PROGRESS: 'in_progress',
    COMPLETED: 'completed',
  },
  MCPServerStatus: {
    DISCONNECTED: 'disconnected',
    CONNECTING: 'connecting',
    CONNECTED: 'connected',
  },
  McpTransportPool: vi.fn().mockImplementation(() => ({
    acquire: vi.fn(),
    release: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    off: vi.fn(),
  })),
  POOLED_TRANSPORTS_DEFAULT: new Set<string>(),
  SessionStartSource: { Startup: 'startup', Resume: 'resume' },
  SessionEndReason: { PromptInputExit: 'prompt_input_exit', Other: 'other' },
  WorkspaceMcpBudget: vi.fn().mockImplementation(() => ({
    register: vi.fn(),
    unregister: vi.fn(),
    snapshot: vi.fn(() => ({})),
  })),
  restoreWorktreeContext: mockRestoreWorktreeContext,
  listWorkflowSnapshots: vi.fn().mockResolvedValue([]),
  claimInterruptedWorkflowRuns: vi.fn().mockResolvedValue([]),
  HookEventName: {
    PreToolUse: 'PreToolUse',
    PostToolUse: 'PostToolUse',
    PostToolUseFailure: 'PostToolUseFailure',
    PostToolBatch: 'PostToolBatch',
    Notification: 'Notification',
    UserPromptSubmit: 'UserPromptSubmit',
    UserPromptExpansion: 'UserPromptExpansion',
    SessionStart: 'SessionStart',
    Stop: 'Stop',
    SubagentStart: 'SubagentStart',
    SubagentStop: 'SubagentStop',
    PreCompact: 'PreCompact',
    PostCompact: 'PostCompact',
    SessionEnd: 'SessionEnd',
    PermissionRequest: 'PermissionRequest',
    PermissionDenied: 'PermissionDenied',
    StopFailure: 'StopFailure',
    TodoCreated: 'TodoCreated',
    TodoCompleted: 'TodoCompleted',
  },
  // Real pass-through: newSessionConfig binds the session's debug-log context
  // via sessionIdContext.run, so the mock must expose the actual store.
  // 本物をそのまま通す: newSessionConfig は sessionIdContext.run でセッションのデバッグログ文脈を
  // 束縛するので、モックでも実際のストア（AsyncLocalStorage）を公開する必要がある。
  sessionIdContext: (
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>()
  ).sessionIdContext,
}));

// 【補足】ランタイム出力ディレクトリ文脈は素通し（fn をそのまま実行）にする。
vi.mock('./runtimeOutputDirContext.js', () => ({
  runWithAcpRuntimeOutputDir: vi.fn(
    async <T>(
      _settings: unknown,
      _cwd: string,
      fn: () => T | Promise<T>,
    ): Promise<T> => fn(),
  ),
}));

// 【補足】pickAuthMethodsForAuthRequired は本物と同じロジック（選択中の認証タイプに一致する
// メソッドだけ返し、無ければ全件）をモック内で再現している。
vi.mock('./authMethods.js', () => {
  const buildAuthMethods = vi.fn();
  return {
    buildAuthMethods,
    pickAuthMethodsForAuthRequired: vi.fn((selectedType?: string) => {
      const authMethods = buildAuthMethods();
      if (!selectedType) return authMethods;
      const matched = authMethods.filter(
        (method: { id: string }) => method.id === selectedType,
      );
      return matched.length ? matched : authMethods;
    }),
  };
});
vi.mock('./service/filesystem.js', () => ({
  AcpFileSystemService: vi.fn(),
}));
vi.mock('../config/settings.js', () => ({
  getOperatorTrustSettings: vi.fn(() => ({})),
  SettingScope: {},
  loadSettings: vi.fn(),
  reloadEnvironment: vi.fn(() => ({ updatedKeys: [], removedKeys: [] })),
}));
// Passthrough: the real cache would serve the first mockReturnValue to every
// later same-cwd call, breaking tests that re-point loadSettings per call.
// 素通し: 本物のキャッシュだと最初の mockReturnValue を同じ cwd の後続呼び出しすべてに返してしまい、
// 呼び出しごとに loadSettings の戻り値を差し替えるテストが壊れるため。
vi.mock('../config/settings-cache.js', async () => {
  const settings = await import('../config/settings.js');
  return {
    loadSettingsCached: (cwd: string) => settings.loadSettings(cwd),
  };
});
vi.mock('../config/config.js', () => ({
  loadCliConfig: vi.fn(),
  buildDisabledSkillNamesProvider: vi.fn(() => () => new Set<string>()),
  buildEnabledSkillNamesProvider: vi.fn(() => () => new Set<string>()),
  // newSessionConfig's catch narrows on this class; without the export an
  // unrelated error in the try block surfaces as a confusing mock error.
  // newSessionConfig の catch はこのクラスで instanceof による絞り込みをしている。export が無いと、
  // try ブロック内の無関係なエラーが紛らわしいモックエラーとして表に出てしまう。
  SessionIdConflictError: class SessionIdConflictError extends Error {},
}));
vi.mock('./session/Session.js', () => ({
  Session: vi.fn(),
  registerCreateSubSessionTool: vi.fn().mockResolvedValue(undefined),
}));
// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------
// インポート
// 【補足】モック定義の後に import しているが、vi.mock は巻き上げられるので順序に意味はなく、
// 読みやすさのための配置。ここで import されるものはすべてモック済みの版になる。

import { runAcpAgent } from './acpAgent.js';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../config/settings.js';
import type { CliArgs } from '../config/config.js';
import { SessionService } from '@qwen-code/qwen-code-core';
import { AgentSideConnection } from '@agentclientprotocol/sdk';
import { loadSettings } from '../config/settings.js';
import { loadCliConfig } from '../config/config.js';
import { Session } from './session/Session.js';

// ---------------------------------------------------------------------------
// Test suite — VP1, VP2, VP2b
// ---------------------------------------------------------------------------
// テストスイート — VP1, VP2, VP2b

describe('QwenAgent loadSession — Phase C worktree context restore', () => {
  type AgentSideConnectionLike = { closed: Promise<void> };
  type AgentLike = {
    initialize: (args: Record<string, unknown>) => Promise<unknown>;
    loadSession: (args: Record<string, unknown>) => Promise<unknown>;
  };

  let capturedAgentFactory:
    | ((conn: AgentSideConnectionLike) => AgentLike)
    | undefined;
  let mockConfig: Config;
  let lastSessionMock:
    | { pendingWorktreeNotice: string | null; getId: ReturnType<typeof vi.fn> }
    | undefined;
  // Use `any` for these spies because vitest's MockInstance<T> doesn't
  // accept the heterogeneous Node.js prototype signatures (process.exit:
  // never, stdin.destroy: ReadStream, stdout.destroy: WriteStream) under
  // a single covariant type. We only call .mockRestore() on them.
  //
  // 日本語
  // これらのスパイには `any` を使う。vitest の MockInstance<T> は Node.js のプロトタイプの
  // 異なるシグネチャ（process.exit: never、stdin.destroy: ReadStream、stdout.destroy: WriteStream）を
  // 単一の共変な型では受け付けないため。使うのは .mockRestore() だけ。
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let processExitSpy: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let stdinDestroySpy: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let stdoutDestroySpy: any;

  const mockArgv = {} as CliArgs;

  const SESSION_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const SIDECAR_PATH = `/fake/chats/${SESSION_ID}.worktree.json`;

  // 【補足】loadSession 内で loadCliConfig() が返す「セッション用 Config」のモックを作る。
  // getWorktreeSessionPath() が SIDECAR_PATH を返すので、restoreWorktreeContext には
  // このパスが渡されることを各テストで確認する。getWorktreeRoot は定義していないため、
  // acpAgent.ts 側は 3 引数版の restoreWorktreeContext 呼び出しを通る。
  function makeInnerConfig() {
    const mockSessionService = {
      sessionExists: vi.fn().mockResolvedValue(true),
      findSessionIdIgnoringCase: vi.fn().mockResolvedValue(SESSION_ID),
      getWorktreeSessionPath: vi.fn().mockReturnValue(SIDECAR_PATH),
    };
    vi.mocked(SessionService).mockImplementation(
      () =>
        mockSessionService as unknown as InstanceType<typeof SessionService>,
    );

    return {
      setArtifactSnapshotsEnabled: vi.fn(),
      initialize: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getModelsConfig: vi.fn().mockReturnValue({
        getCurrentAuthType: vi.fn().mockReturnValue('api-key'),
      }),
      refreshAuth: vi.fn().mockResolvedValue(undefined),
      getModel: vi.fn().mockReturnValue('m'),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getApprovalMode: vi.fn().mockReturnValue('default'),
      getSessionId: vi.fn().mockReturnValue(SESSION_ID),
      getTargetDir: vi.fn().mockReturnValue('/fake/project'),
      getAuthType: vi.fn().mockReturnValue('api-key'),
      getAllConfiguredModels: vi.fn().mockReturnValue([]),
      setImageModel: vi.fn().mockResolvedValue(undefined),
      getLlmClient: vi.fn().mockReturnValue({
        isInitialized: vi.fn().mockReturnValue(true),
        initialize: vi.fn().mockResolvedValue(undefined),
        waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      }),
      getFileSystemService: vi.fn().mockReturnValue(undefined),
      setFileSystemService: vi.fn(),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getDisableAllHooks: vi.fn().mockReturnValue(true),
      hasHooksForEvent: vi.fn().mockReturnValue(false),
      getResumedSessionData: vi.fn().mockReturnValue(undefined),
      loadPausedBackgroundAgents: vi.fn().mockResolvedValue(undefined),
      consumePendingRecoveredAgentsNotice: vi.fn().mockReturnValue(null),
      getSessionService: vi.fn().mockReturnValue(mockSessionService),
      getWorkspaceContext: vi.fn().mockReturnValue({
        getDirectories: vi.fn().mockReturnValue([]),
        addDirectory: vi.fn(),
      }),
      getDebugMode: vi.fn().mockReturnValue(false),
      getMcpServers: vi.fn().mockReturnValue({}),
      setMcpBudgetEventCallback: vi.fn(),
    };
  }

  function makeSessionSettings() {
    return {
      // Messaging is on by default, and on it registers every loaded
      // session through a config this suite does not stage. The suite is
      // about worktree restore, so it turns the switch off.
      // メッセージングは既定で有効で、有効だと読み込んだ全セッションを、このスイートが
      // 用意していない config 経由で登録しようとする。このスイートは worktree 復元が主題なので無効にする。
      merged: { mcpServers: {}, agents: { crossSessionMessaging: false } },
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
  }

  // 【補足】各テスト前の準備: モック履歴をクリアし、接続 Promise を作り直し、
  // AgentSideConnection のコンストラクタに渡されるエージェント生成関数を捕捉する。
  // process.exit / stdin・stdout の destroy はテストランナー自体を止めないよう無害化する。
  beforeEach(() => {
    vi.clearAllMocks();
    mockConnectionState.reset();
    capturedAgentFactory = undefined;
    lastSessionMock = undefined;

    vi.mocked(AgentSideConnection).mockImplementation((factory: unknown) => {
      capturedAgentFactory = factory as typeof capturedAgentFactory;
      return {
        get closed() {
          return mockConnectionState.promise;
        },
      } as unknown as InstanceType<typeof AgentSideConnection>;
    });

    mockConfig = {
      initialize: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getDisableAllHooks: vi.fn().mockReturnValue(false),
      hasHooksForEvent: vi.fn().mockReturnValue(false),
      getModel: vi.fn().mockReturnValue('test-model'),
      getModelsConfig: vi.fn().mockReturnValue({
        getCurrentAuthType: vi.fn().mockReturnValue('api-key'),
      }),
      refreshAuth: vi.fn().mockResolvedValue(undefined),
      getWorkspaceContext: vi.fn().mockReturnValue({
        getDirectories: vi.fn().mockReturnValue([]),
        addDirectory: vi.fn(),
      }),
      getDebugMode: vi.fn().mockReturnValue(false),
      getMcpServers: vi.fn().mockReturnValue({}),
      setMcpBudgetEventCallback: vi.fn(),
    } as unknown as Config;

    processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);
    stdinDestroySpy = vi
      .spyOn(process.stdin, 'destroy')
      .mockImplementation(() => process.stdin);
    stdoutDestroySpy = vi
      .spyOn(process.stdout, 'destroy')
      .mockImplementation(() => process.stdout);
  });

  afterEach(() => {
    processExitSpy.mockRestore();
    stdinDestroySpy.mockRestore();
    stdoutDestroySpy.mockRestore();
    vi.clearAllMocks();
  });

  afterAll(() => {
    mockConnectionState.resolve();
  });

  // 【補足】エージェントを起動して loadSession を呼べる状態にするヘルパー。
  // 1. loadSettings / loadCliConfig が innerConfig を返すように設定する。
  // 2. Session コンストラクタをモックし、生成されたインスタンスを lastSessionMock に保存する
  //    （pendingWorktreeNotice の値をテストから検査するため）。
  // 3. runAcpAgent() を起動し（接続が閉じるまで終わらないので await しない）、
  //    AgentSideConnection に渡された factory が捕捉されるまで vi.waitFor で待つ。
  // 4. factory を呼んでエージェント実体を得て返す。
  async function bootAgentWithLoadSession(
    innerConfig: ReturnType<typeof makeInnerConfig>,
  ) {
    vi.mocked(loadSettings).mockReturnValue(makeSessionSettings());
    vi.mocked(loadCliConfig).mockResolvedValue(
      innerConfig as unknown as Config,
    );

    vi.mocked(Session).mockImplementation(() => {
      const mock = {
        getId: vi.fn().mockReturnValue(SESSION_ID),
        shouldHintAskUserQuestionRestore: vi.fn().mockReturnValue(false),
        getConfig: vi.fn().mockReturnValue(innerConfig),
        sendAvailableCommandsUpdate: vi.fn().mockResolvedValue(undefined),
        replayHistory: vi.fn().mockResolvedValue(undefined),
        installMods: vi.fn(),
        startCronScheduler: vi.fn(),
        dispose: vi.fn(),
        pendingWorktreeNotice: null as string | null,
      };
      lastSessionMock = mock;
      return mock as unknown as InstanceType<typeof Session>;
    });

    const agentPromise = runAcpAgent(
      mockConfig,
      makeSessionSettings(),
      mockArgv,
    );
    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    return { agent, agentPromise };
  }

  it('VP1: stale sidecar — pendingWorktreeNotice stays null', async () => {
    // mockRestoreWorktreeContext defaults to { contextMessage: null, session: null }
    // mockRestoreWorktreeContext の既定値は { contextMessage: null, session: null }
    // 【補足】VP1: worktree が既に消えている等で復元対象がない場合、restoreWorktreeContext は
    // サイドカーパス・警告コールバック・セッション ID で呼ばれるが、通知は設定されないことを確認する。
    const innerConfig = makeInnerConfig();
    const { agent, agentPromise } = await bootAgentWithLoadSession(innerConfig);

    await agent.loadSession({
      sessionId: SESSION_ID,
      cwd: '/fake/project',
      mcpServers: [],
    });

    expect(mockRestoreWorktreeContext).toHaveBeenCalledWith(
      SIDECAR_PATH,
      expect.any(Function),
      SESSION_ID,
    );
    expect(lastSessionMock?.pendingWorktreeNotice).toBeNull();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('VP2: live sidecar — pendingWorktreeNotice is set to contextMessage', async () => {
    // 【補足】VP2: worktree が生きている場合、restoreWorktreeContext が返した contextMessage が
    // そのまま Session.pendingWorktreeNotice に入ることを確認する（次のプロンプトでモデルに伝わる）。
    const contextMessage =
      '[Resumed] Active worktree: "my-feature" at /repo/.qwen/worktrees/my-feature ' +
      '(branch: worktree-my-feature). Continue using this path for all file operations.';
    mockRestoreWorktreeContext.mockResolvedValueOnce({
      contextMessage,
      session: {
        slug: 'my-feature',
        worktreePath: '/repo/.qwen/worktrees/my-feature',
        worktreeBranch: 'worktree-my-feature',
        originalCwd: '/repo',
        originalBranch: 'main',
        originalHeadCommit: 'abc1234',
      },
    });

    const innerConfig = makeInnerConfig();
    const { agent, agentPromise } = await bootAgentWithLoadSession(innerConfig);

    await agent.loadSession({
      sessionId: SESSION_ID,
      cwd: '/fake/project',
      mcpServers: [],
    });

    expect(mockRestoreWorktreeContext).toHaveBeenCalledWith(
      SIDECAR_PATH,
      expect.any(Function),
      SESSION_ID,
    );
    expect(lastSessionMock?.pendingWorktreeNotice).toBe(contextMessage);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('VP2b: restoreWorktreeContext throws — loadSession succeeds and notice stays null', async () => {
    // 【補足】VP2b: 復元はベストエフォートなので、I/O エラー等で例外が出ても loadSession 自体は
    // 成功し（acpAgent.ts の try/catch で握りつぶして debug ログのみ）、通知は null のままであることを確認する。
    mockRestoreWorktreeContext.mockRejectedValueOnce(
      new Error('disk I/O error'),
    );

    const innerConfig = makeInnerConfig();
    const { agent, agentPromise } = await bootAgentWithLoadSession(innerConfig);

    await expect(
      agent.loadSession({
        sessionId: SESSION_ID,
        cwd: '/fake/project',
        mcpServers: [],
      }),
    ).resolves.not.toThrow();

    expect(lastSessionMock?.pendingWorktreeNotice).toBeNull();

    mockConnectionState.resolve();
    await agentPromise;
  });
});
