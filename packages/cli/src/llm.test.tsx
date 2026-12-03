/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI 本体エントリーポイント packages/cli/src/llm.tsx の main() と、
// 同ファイルがエクスポートする補助関数（validateDnsResolutionOrder、setupUncaughtExceptionHandler、
// registerLspHotReload、createNonInteractivePromptId、persistRunUsageOnExit 等）、および
// ./ui/startInteractiveUI.js の startInteractiveUI() を検証する大規模なユニットテスト。
// main() は「設定読み込み → 必要なら子プロセス/サンドボックスで再起動（relaunch）→ Config 構築 →
// 対話 UI / ACP / 非対話（-p）へ分岐」という流れなので、テストは依存モジュールをほぼすべて
// vi.mock() で差し替え、「どの順番で何が呼ばれたか」「子プロセスへ何の環境変数が渡ったか」を観察する。
// 特に重要な検証テーマ:
//   1. relaunch は Config 読み込みより前に行うこと（外側プロセスで MCP 等を起動しないため）
//   2. 非公開の環境変数（ACP ケーパビリティ、Conversations マーカー、外部ツールガード）が
//      正規の経路でだけ子へ引き継がれ、設定ファイルや .env からの偽装は消去されること
//   3. 対話モードの描画器（Ink / OpenTUI）の選択、シグナル（SIGINT/SIGTERM/SIGHUP）時の終了コード
//   4. 終了時処理（使用量の保存、resume 案内の表示、メモリー監視の停止など）
// Java の JUnit + Mockito に相当するのが vitest の describe/it と vi.fn()/vi.mock()/vi.spyOn()。
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  afterAll,
  type MockInstance,
} from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createNonInteractivePromptId,
  main,
  persistRunUsageOnExit,
  registerLspHotReload,
  setupUncaughtExceptionHandler,
  setupUnhandledRejectionHandler,
  validateDnsResolutionOrder,
} from './llm.js';
import type { ChatRecord, Config, UiEvent } from '@qwen-code/qwen-code-core';
import {
  ApprovalMode,
  EVENT_API_RESPONSE,
  InputFormat,
  OutputFormat,
  persistSessionUsage,
  Storage,
  uiTelemetryService,
} from '@qwen-code/qwen-code-core';
import { startInteractiveUI } from './ui/startInteractiveUI.js';
import { clearCiEnv } from './test-utils/ci-env.js';
import type { CliArgs } from './config/config.js';
import { type LoadedSettings } from './config/settings.js';
import { appEvents, AppEvent } from './utils/events.js';
import { MODEL_CATALOG_REFRESH_ENV } from '@qwen-code/qwen-code-core/models/model-catalog-refresh.js';
import { EXTERNAL_TOOL_GUARD_REQUIRED_VALUE } from '@qwen-code/acp-bridge/externalToolGuard';

// 【補足】vi.hoisted() で作ったモックは、ファイル先頭へ巻き上げ（hoist）られる vi.mock() の
// ファクトリー関数からも参照できる。通常の const だと vi.mock() 実行時点ではまだ初期化されておらず
// 参照エラーになるため、モック関数はこの形で用意する（Mockito の @Mock フィールドに近い役割）。
// ここでは、終了前にファイル監視（file watcher）を片付ける関数だけを差し替え、残りは本物を使う。
const mockPrepareFileWatchersForProcessExit = vi.hoisted(() => vi.fn());
vi.mock(
  '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js')
    >()),
    prepareFileWatchersForProcessExit: mockPrepareFileWatchersForProcessExit,
  }),
);

// 【補足】以下は各テストで呼び出し有無・引数を検査するための共有モック群。名前が対応する本物の
// 関数（標準出力/標準エラーへの書き込み、拡張機能一覧表示、起動時プリフェッチ、ACP エージェント起動、
// 非対話モードのログ掃除（housekeeping）、ICU 検査、更新付き再起動、使用量保存など）を置き換える。
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
const mockWriteStdoutLine = vi.hoisted(() => vi.fn());
const mockConsumeLastRenderError = vi.hoisted(() => vi.fn());
const mockHandleListExtensions = vi.hoisted(() => vi.fn());
const mockStartEarlyStartupPrefetches = vi.hoisted(() => vi.fn());
const mockStartPostRenderPrefetches = vi.hoisted(() => vi.fn());
const mockRunAcpAgent = vi.hoisted(() => vi.fn());
const mockConstructExtensionFileWatcher = vi.hoisted(() => vi.fn());
const mockStartNonInteractiveOpenAILogHousekeeping = vi.hoisted(() => vi.fn());
const mockStopNonInteractiveOpenAILogHousekeeping = vi.hoisted(() =>
  vi.fn(async () => {}),
);
const mockAssertFullIcuAvailable = vi.hoisted(() => vi.fn());
const mockUpdateBeforeRelaunch = vi.hoisted(() => vi.fn());
const mockGetInstallationInfo = vi.hoisted(() => vi.fn());
const mockPersistSessionUsage = vi.hoisted(() => vi.fn());
// 【補足】セッション登録（registerSession）は常に成功（true）を返すスタブ。実際のレジストリー
// （~/.qwen 配下のファイル）に書き込まないようにする。
const mockRegisterSession = vi.hoisted(
  () =>
    (..._args: unknown[]) =>
      Promise.resolve(true),
);
// 【補足】LspConfigWatcher のモックが生成されるたびにインスタンスをここへ記録する。テスト側から
// instances[0].listener を取り出して「LSP 設定ファイルが変わった」イベントを手動で発火できる。
const lspConfigWatcherMock = vi.hoisted(() => ({
  instances: [] as Array<{
    listener?: (event: unknown) => void | Promise<void>;
    startWatching: ReturnType<typeof vi.fn>;
    stopWatching: ReturnType<typeof vi.fn>;
  }>,
}));
// 【補足】TUI 描画器の選択関数のモック。既定では 'ink'（React ベースの従来の描画器）を返し、
// OpenTUI（ネイティブ FFI を使う新しい描画器）系のテストだけが戻り値を差し替える。
const mockSelectTuiRenderer = vi.hoisted(() =>
  vi.fn(() => ({
    renderer: 'ink' as 'ink' | 'opentui',
    reason: 'no renderer requested',
    strict: false,
  })),
);
const mockStartOpenTuiUI = vi.hoisted(() => vi.fn());
const mockSetTuiRendererOfRecord = vi.hoisted(() => vi.fn());

// 【補足】セッションレジストリー関連のメソッドだけを持つ Config の部分スタブ。各テストの
// モック Config にスプレッド（`...sessionRegistryConfigStub`）で混ぜて使う。
const sessionRegistryConfigStub = {
  getTargetDir: () => '/tmp/project',
  trackSessionRegistration: (registration: Promise<boolean>) => {
    void registration.catch(() => undefined);
  },
  unregisterSessionRegistry: async () => {},
};

// main() writes best-effort state under ~/.qwen; some runners — including
// the review-address verification gate's clean child — inherit a HOME the
// test process cannot write to. Ordinary CI already overrides HOME, so
// point it at a scratch directory for this whole file.
//
// 日本語
// main() は ~/.qwen 配下にベストエフォートで状態を書き込む。ランナーによっては（レビュー対応の
// 検証ゲートが起動するクリーンな子プロセスなど）、テストプロセスが書き込めない HOME を継承している。
// 通常の CI はすでに HOME を上書きしているので、このファイル全体では HOME を一時ディレクトリへ向ける。
// 【補足】afterAll で元の HOME に戻し、一時ディレクトリを削除する。
const savedHome = process.env['HOME'];
const llmTestHome = mkdtempSync(join(tmpdir(), 'qwen-llm-test-home-'));
process.env['HOME'] = llmTestHome;

afterAll(() => {
  if (savedHome === undefined) {
    delete process.env['HOME'];
  } else {
    process.env['HOME'] = savedHome;
  }
  rmSync(llmTestHome, { recursive: true, force: true });
});

// 【補足】llm.tsx のソースコードを文字列として読み、ACP エージェント・非対話認証・初期化処理を
// 静的 import せず、`await import(...)` の動的 import で遅延読み込みしているかを検査する。
// 静的 import にすると、使わないモード（例: 通常の対話起動）でも重いモジュールが読み込まれ、
// CLI の起動が遅くなるため、それを防ぐ「境界」テスト。describe 名の gemini は旧ファイル名の名残。
describe('gemini import boundary', () => {
  it('does not statically import ACP or noninteractive auth branches', () => {
    const source = readFileSync('src/llm.tsx', 'utf8');

    expect(source).not.toContain(
      "import { runAcpAgent } from './acp-integration/acpAgent.js'",
    );
    expect(source).not.toContain(
      "import { validateNonInteractiveAuth } from './validateNonInterActiveAuth.js'",
    );
    expect(source).not.toContain(
      "import { initializeApp } from './core/initializer.js'",
    );
    expect(source).toMatch(
      /await import\(\s*['"]\.\/acp-integration\/acpAgent\.js['"]\s*\)/,
    );
    expect(source).toMatch(
      /await import\(\s*['"]\.\/validateNonInterActiveAuth\.js['"]\s*\)/,
    );
    expect(source).toMatch(
      /await import\(\s*['"]\.\/core\/initializer\.js['"]\s*\)/,
    );
  });
});

// Custom error to identify mock process.exit calls
// モックした process.exit の呼び出しを識別するための独自エラー
// 【補足】本物の process.exit はテストプロセスごと終了してしまうので、spyOn で差し替えて
// この例外を投げさせる。テスト側は catch して MockProcessExitError なら「正常に exit した」とみなす。
class MockProcessExitError extends Error {
  constructor(readonly code?: string | number | null | undefined) {
    super('PROCESS_EXIT_MOCKED');
    this.name = 'MockProcessExitError';
  }
}

// Mock dependencies
// 依存モジュールのモック
// 【補足】loadSettings 等は各テストで mockReturnValue により戻り値を個別に設定する。
vi.mock('./config/settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./config/settings.js')>();
  return {
    ...actual,
    loadSettings: vi.fn(),
    createMinimalSettings: vi.fn(),
  };
});

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    registerSession: (...args: unknown[]) => mockRegisterSession(...args),
    // The exit-persist test must not write to the developer's own ~/.qwen. （訳: exit 時の使用量保存テストが開発者自身の ~/.qwen に書き込まないようにする）
    persistSessionUsage: mockPersistSessionUsage,
  };
});

vi.mock(
  '@qwen-code/qwen-code-core/services/usageHistoryService.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/services/usageHistoryService.js')
    >()),
    persistSessionUsage: mockPersistSessionUsage,
  }),
);

vi.mock('./config/config.js', () => ({
  loadCliConfig: vi.fn().mockResolvedValue({
    getSandbox: vi.fn(() => false),
    getQuestion: vi.fn(() => ''),
    isInteractive: () => false,
    isProjectHooksPendingApproval: () => false,
    isLspEnabled: () => false,
    getLspClient: () => undefined,
    getWarnings: vi.fn(() => []),
    isSafeMode: vi.fn(() => false),
    getModelsConfig: vi.fn(() => ({ getCurrentAuthType: () => null })),
  } as unknown as Config),
  parseArguments: vi.fn().mockResolvedValue({}),
  isDebugMode: vi.fn(() => false),
  buildDisabledSkillNamesProvider: vi.fn(() => () => new Set<string>()),
  buildEnabledSkillNamesProvider: vi.fn(() => () => new Set<string>()),
  // Mirrors SESSION_ID_REGEX in ./config/config.ts; keep them in sync. （訳: ./config/config.ts の SESSION_ID_REGEX と同じ。両者を同期させること）
  isValidSessionId: vi.fn((value: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(-agent-[a-zA-Z0-9_.-]+)?$/i.test(
      value,
    ),
  ),
}));

vi.mock('read-package-up', () => ({
  readPackageUp: vi.fn().mockResolvedValue({
    packageJson: { name: 'test-pkg', version: 'test-version' },
    path: '/fake/path/package.json',
  }),
}));

vi.mock('update-notifier', () => ({
  default: vi.fn(() => ({
    notify: vi.fn(),
  })),
}));

vi.mock('./utils/events.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./utils/events.js')>();
  return {
    ...actual,
    appEvents: {
      emit: vi.fn(),
    },
  };
});

vi.mock('./serve/sandbox.js', () => ({
  sandbox_command: vi.fn(() => ''), // Default to no sandbox command （訳: 既定ではサンドボックスコマンドなし）
  start_sandbox: vi.fn(() => Promise.resolve()), // Mock as an async function that resolves （訳: 解決済みの Promise を返す非同期関数としてモック）
}));

vi.mock('./utils/stdioHelpers.js', () => ({
  writeStderrLine: mockWriteStderrLine,
  writeStderrLineSafe: vi.fn(),
  writeStdoutLine: mockWriteStdoutLine,
  clearScreen: vi.fn(),
}));

// 【補足】relaunchOnExitCode は渡された関数をそのまま実行するだけにし、子プロセスでの再実行を
// 行わせない。relaunchAppInChildProcess は各テストで「呼ばれたか・何を渡されたか」を検査する。
vi.mock('./utils/relaunch.js', () => ({
  exitWhenSupervisorExits: vi.fn(),
  relaunchAppInChildProcess: vi.fn(),
  relaunchOnExitCode: vi.fn((fn: () => Promise<number>) => fn()),
}));

vi.mock('./utils/processUtils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils/processUtils.js')>()),
  superviseInProcess: vi.fn(),
}));

vi.mock('./config/environment.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config/environment.js')>()),
  hasLoadedEnvironmentValues: vi.fn(() => false),
}));

vi.mock('./config/sandboxConfig.js', () => ({
  loadSandboxConfig: vi.fn(),
}));

vi.mock('./core/initializer.js', () => ({
  initializeApp: vi.fn(async () => ({
    authError: null,
    themeError: null,
    shouldOpenAuthDialog: false,
    memoryFileCount: 0,
  })),
}));

vi.mock('./startup/startup-prefetch.js', () => ({
  startEarlyStartupPrefetches: (...args: unknown[]) =>
    mockStartEarlyStartupPrefetches(...args),
  startPostRenderPrefetches: (...args: unknown[]) =>
    mockStartPostRenderPrefetches(...args),
}));

vi.mock('./ui/update-relaunch.js', () => ({
  updateBeforeRelaunch: (...args: unknown[]) =>
    mockUpdateBeforeRelaunch(...args),
}));

vi.mock('./utils/installationInfo.js', () => ({
  getInstallationInfo: (...args: unknown[]) => mockGetInstallationInfo(...args),
}));

vi.mock('./acp-integration/acpAgent.js', () => ({
  runAcpAgent: (...args: unknown[]) => mockRunAcpAgent(...args),
}));

vi.mock('./services/housekeeping/scheduler.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('./services/housekeeping/scheduler.js')
    >();
  return {
    ...actual,
    startNonInteractiveOpenAILogHousekeeping: (...args: unknown[]) =>
      mockStartNonInteractiveOpenAILogHousekeeping(...args),
    stopNonInteractiveOpenAILogHousekeeping: () =>
      mockStopNonInteractiveOpenAILogHousekeeping(),
  };
});

vi.mock('./startup/icu-check.js', () => ({
  assertFullIcuAvailable: mockAssertFullIcuAvailable,
}));

vi.mock('./commands/extensions/list.js', () => ({
  handleList: mockHandleListExtensions,
}));

vi.mock('./ui/AppContainer.js', () => ({
  AppContainer: () => null,
}));

// Stub the settings watcher: main() constructs one and calls startWatching()
// in non-bare mode. The real implementation reads settings.user/.workspace
// paths and arms chokidar file watchers, neither of which these main()-flow
// tests supply or want as a side effect.
//
// 日本語
// 設定ファイル監視（settings watcher）をスタブにする: main() は bare モード以外で監視オブジェクトを
// 生成し startWatching() を呼ぶ。本物は settings.user/.workspace のパスを読み、chokidar の
// ファイル監視を開始するが、main() の流れを検証するこれらのテストはそれらを用意しておらず、
// 副作用としても望まない。
vi.mock('./config/settingsWatcher.js', () => ({
  SettingsWatcher: class {
    startWatching() {}
    stopWatching() {}
    addChangeListener() {
      return () => {};
    }
  },
}));

vi.mock('./config/lsp-config-watcher.js', () => ({
  LspConfigWatcher: class {
    listener?: (event: unknown) => void | Promise<void>;
    startWatching = vi.fn(
      (listener: (event: unknown) => void | Promise<void>) => {
        this.listener = listener;
      },
    );
    stopWatching = vi.fn();

    constructor() {
      lspConfigWatcherMock.instances.push(this);
    }
  },
}));

vi.mock('./config/extension-file-watcher.js', () => ({
  ExtensionFileWatcher: class {
    constructor() {
      mockConstructExtensionFileWatcher();
    }
    startWatching() {}
    restartWatching() {}
    stopWatching() {}
  },
}));

// The OpenTUI entry touches the native FFI at module scope — it must never
// load inside this suite, so the mock is total (no importOriginal).
// 日本語: OpenTUI のエントリーはモジュール読み込み時点でネイティブ FFI に触れるので、このテスト内では
// 決して読み込んではならない。そのため importOriginal を使わず、モジュール全体を完全にモックする。
vi.mock('./ui/opentui/start-opentui-ui.js', () => ({
  startOpenTuiUI: mockStartOpenTuiUI,
}));

// Only the gate function is replaced; the real module supplies the env-var
// name constants the dispatch error messages are asserted against. The
// default keeps every pre-existing main() test on the ink path.
//
// 日本語
// 差し替えるのは判定（ゲート）関数だけで、環境変数名の定数は本物のモジュールのものを使う
// （描画器選択のエラーメッセージがそれらの定数で検証されるため）。既定値により、既存の main() テストは
// すべて ink の経路を通る。
vi.mock('./ui/opentui/renderer-selection.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./ui/opentui/renderer-selection.js')>();
  return {
    ...actual,
    selectTuiRenderer: mockSelectTuiRenderer,
  };
});

// The dispatch records the renderer that actually mounted; spy on the writer
// so deleting either record call (OpenTUI success / ink fallback) is caught.
// 日本語: 選択処理は実際にマウントされた描画器を記録する。その書き込み関数をスパイすることで、
// 記録呼び出し（OpenTUI 成功時 / ink へのフォールバック時）のどちらかが削除されたら検出できる。
vi.mock('./ui/tui-renderer-of-record.js', () => ({
  setTuiRendererOfRecord: mockSetTuiRendererOfRecord,
  getTuiRendererOfRecord: vi.fn(() => undefined),
}));

// 【補足】モック Config に「LSP 無効」のメソッドを既定値として足すヘルパー。後ろのスプレッド
// `...config` が優先されるので、テスト側で明示した値は上書きされない。
function withLspDisabledConfig<T extends object>(
  config: T,
): T & {
  isLspEnabled: () => boolean;
  getLspClient: () => undefined;
} {
  return {
    isLspEnabled: () => false,
    getLspClient: () => undefined,
    ...config,
  };
}

// 【補足】main() 全体の流れを検証するメインの describe。relaunch・サンドボックス・非公開環境変数の
// 引き継ぎ・bare モード・LSP ホットリロード・非対話モードの警告やプロンプト ID などを扱う。
describe('llm.tsx main function', () => {
  let originalEnvGeminiSandbox: string | undefined;
  let originalEnvSandbox: string | undefined;
  let originalEnvQwenSandboxImage: string | undefined;
  let originalEnvQwenCodeSimple: string | undefined;
  let initialUnhandledRejectionListeners: NodeJS.UnhandledRejectionListener[] =
    [];

  beforeEach(() => {
    // 【補足】テストごとにモックの呼び出し履歴と、サンドボックス関連の環境変数をリセットする。
    // 実行環境（CI 等）でこれらの変数が設定されていると main() の分岐が変わってしまうため。
    mockStartNonInteractiveOpenAILogHousekeeping.mockClear();
    mockStopNonInteractiveOpenAILogHousekeeping.mockClear();
    lspConfigWatcherMock.instances.length = 0;
    mockUpdateBeforeRelaunch.mockResolvedValue(true);
    mockGetInstallationInfo.mockReturnValue({
      updateCommand: 'npm install -g @qwen-code/qwen-code@latest',
    });
    // Store and clear sandbox-related env variables to ensure a consistent test environment （訳: サンドボックス関連の環境変数を退避してから消し、テスト環境を一定にする）
    originalEnvGeminiSandbox = process.env['QWEN_SANDBOX'];
    originalEnvSandbox = process.env['SANDBOX'];
    // QWEN_SANDBOX_IMAGE selects the custom-image relaunch branch in main(),
    // which skips the host-update capability computation; CI environments that
    // export a resolved sandbox image (e.g. the autofix runner) would otherwise
    // flip these tests' code path.
    // 日本語: QWEN_SANDBOX_IMAGE は main() のカスタムイメージ用 relaunch 分岐を選ばせ、その分岐では
    // ホスト側更新ケーパビリティの計算を飛ばす。解決済みのサンドボックスイメージを export している CI 環境
    // （autofix ランナーなど）では、そのままだとこれらのテストの通る経路が変わってしまう。
    originalEnvQwenSandboxImage = process.env['QWEN_SANDBOX_IMAGE'];
    originalEnvQwenCodeSimple = process.env['QWEN_CODE_SIMPLE'];
    delete process.env['QWEN_SANDBOX'];
    delete process.env['SANDBOX'];
    delete process.env['QWEN_SANDBOX_IMAGE'];
    delete process.env['QWEN_CODE_SIMPLE'];

    initialUnhandledRejectionListeners =
      process.listeners('unhandledRejection');
  });

  afterEach(() => {
    // Restore original env variables （訳: 元の環境変数を復元する）
    if (originalEnvGeminiSandbox !== undefined) {
      process.env['QWEN_SANDBOX'] = originalEnvGeminiSandbox;
    } else {
      delete process.env['QWEN_SANDBOX'];
    }
    if (originalEnvSandbox !== undefined) {
      process.env['SANDBOX'] = originalEnvSandbox;
    } else {
      delete process.env['SANDBOX'];
    }
    if (originalEnvQwenSandboxImage !== undefined) {
      process.env['QWEN_SANDBOX_IMAGE'] = originalEnvQwenSandboxImage;
    } else {
      delete process.env['QWEN_SANDBOX_IMAGE'];
    }
    if (originalEnvQwenCodeSimple !== undefined) {
      process.env['QWEN_CODE_SIMPLE'] = originalEnvQwenCodeSimple;
    } else {
      delete process.env['QWEN_CODE_SIMPLE'];
    }

    // 【補足】main() が登録した unhandledRejection リスナーをテストごとに取り除き、
    // テスト間でリスナーが蓄積・干渉しないようにする。
    const currentListeners = process.listeners('unhandledRejection');
    for (const listener of currentListeners) {
      if (!initialUnhandledRejectionListeners.includes(listener)) {
        process.removeListener('unhandledRejection', listener);
      }
    }
    vi.restoreAllMocks();
  });

  // 【補足】H01: ワークフローの「祖先ディレクトリの信頼（ancestor trust）」判定プロバイダーを
  // loadCliConfig に渡すかどうかの検証。表の各行は [サンドボックスの有無, 親ケーパビリティの値,
  // ワークスペースの folderTrust 上書き]。期待する仕様:
  //   - 親ケーパビリティが無い（daemon 配下でない）ときだけローカルのプロバイダーを渡す
  //   - 設定読み込み中に偽のケーパビリティを環境変数へ注入されても、それに騙されない
  //   - サンドボックスあり時の部分 Config では LSP を必ず無効にする
  // loadCliConfig を reject させて main() をそこで止め、渡された第 10 引数（index 9）だけを調べる。
  it.each([
    [false, undefined, undefined],
    [true, undefined, undefined],
    [false, 'private-parent', undefined],
    [true, 'private-parent', undefined],
    [false, '', undefined],
    [true, '', undefined],
    [false, undefined, false],
    [false, undefined, true],
  ] as const)(
    'H01 opts into ancestor trust at sandbox=%s from provenance=%s with workspace override=%s',
    async (sandbox, capability, workspaceTrustOverride) => {
      const originalArgv = process.argv;
      process.argv = ['node', 'script.js', '--acp'];
      vi.stubEnv('QWEN_CODE_PRIVATE_ACP_CAPABILITY', capability);
      vi.stubEnv('QWEN_CODE_NO_RELAUNCH', '1');
      const { loadCliConfig, parseArguments } = await import(
        './config/config.js'
      );
      const { loadSettings } = await import('./config/settings.js');
      const { loadSandboxConfig } = await import('./config/sandboxConfig.js');
      vi.mocked(parseArguments).mockResolvedValue({
        acp: true,
        extensions: [],
      } as unknown as CliArgs);
      vi.mocked(loadSandboxConfig).mockResolvedValue(
        sandbox ? { command: 'sandbox-exec', image: 'fixture' } : undefined,
      );
      // 【補足】設定読み込みの途中で環境変数を書き換え、「設定や .env から非公開ケーパビリティを
      // 偽装・削除する」攻撃を模擬する。main() は設定読み込み前に値を確保済みなので影響を受けないはず。
      vi.mocked(loadSettings).mockImplementation(() => {
        if (capability === undefined) {
          process.env['QWEN_CODE_PRIVATE_ACP_CAPABILITY'] =
            'forged-by-settings';
        } else {
          delete process.env['QWEN_CODE_PRIVATE_ACP_CAPABILITY'];
        }
        return {
          errors: [],
          merged: {
            advanced: {},
            security: {
              auth: {},
              ...(workspaceTrustOverride !== undefined
                ? { folderTrust: { enabled: workspaceTrustOverride } }
                : {}),
            },
            ui: {},
          },
          setValue: vi.fn(),
          forScope: (scope: string) => ({
            settings:
              workspaceTrustOverride !== undefined && scope === 'User'
                ? {
                    security: {
                      folderTrust: { enabled: !workspaceTrustOverride },
                    },
                  }
                : {},
            originalSettings: {},
            path: '',
          }),
          migrationWarnings: [],
          getSystemHooks: () => undefined,
          getUserHooks: () => undefined,
          getProjectHooks: () => undefined,
        } as never;
      });
      // 【補足】loadCliConfig を 1 回だけこのエラーで reject させ、main() をそこで止めるための目印。
      const reachedConfig = new Error('ancestor-config-construction');
      vi.mocked(loadCliConfig).mockClear();
      vi.mocked(loadCliConfig).mockRejectedValueOnce(reachedConfig);
      try {
        await expect(main()).rejects.toBe(reachedConfig);
        const provider =
          vi.mocked(loadCliConfig).mock.calls[0]?.[9]
            ?.workflowAncestorTrustProvider;
        if (sandbox) {
          // The pre-sandbox partialConfig validates auth for a configuration
          // that never uses LSP, so it must refuse the service outright: the
          // setting alone would otherwise start host-side language servers
          // outside the container.
          // 日本語: サンドボックス前に作る部分 Config（partialConfig）は、LSP を一切使わない構成の認証を
          // 検証するためだけのものなので、LSP サービスをはっきり拒否しなければならない。さもないと設定だけで
          // コンテナの外（ホスト側）で言語サーバーが起動してしまう。
          expect(vi.mocked(loadCliConfig).mock.calls[0]?.[9]?.lspDisabled).toBe(
            true,
          );
        }
        if (capability === undefined) {
          expect(provider).toBeTypeOf('function');
          await expect(
            provider?.([llmTestHome], join(llmTestHome, 'project')),
          ).resolves.toEqual([workspaceTrustOverride !== false]);
        } else {
          expect(provider).toBeUndefined();
        }
      } finally {
        process.argv = originalArgv;
        vi.unstubAllEnvs();
      }
    },
  );

  // 【補足】ACP モードで relaunch（メモリー上限を増やした子プロセスで再起動）が必要な場合に、
  // (1) loadCliConfig より前に relaunch すること、(2) 外部ツールガードのトークンや非公開変数を
  // 親プロセスの process.env から消し、childEnv オプション経由でだけ子へ渡すこと、を検証する。
  it('relaunches before config load and preserves only private managed ACP activation', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });
    const { relaunchAppInChildProcess } = await import('./utils/relaunch.js');
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const { loadSandboxConfig } = await import('./config/sandboxConfig.js');
    vi.mocked(loadSandboxConfig).mockResolvedValue(undefined);
    vi.mocked(parseArguments).mockResolvedValue({ acp: true } as CliArgs);
    vi.stubEnv('QWEN_CODE_PRIVATE_ACP_CAPABILITY', 'private-capability');
    vi.stubEnv(
      'QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD',
      EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
    );
    vi.stubEnv('QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN', 'guard-secret');
    vi.stubEnv('QWEN_CODE_NO_RELAUNCH', '');
    // 【補足】QWEN_CODE_NO_RELAUNCH を空にして relaunch を有効化する。

    // 【補足】callOrder に呼ばれた順序を記録し、最後に ['relaunch', 'loadCliConfig'] であることを確認する。
    const callOrder: string[] = [];
    vi.mocked(relaunchAppInChildProcess).mockImplementation(
      async (_memoryArgs, _extraArgs, options) => {
        callOrder.push('relaunch');
        expect(
          process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'],
        ).toBeUndefined();
        expect(process.env['QWEN_CODE_PRIVATE_ACP_CAPABILITY']).toBeUndefined();
        expect(
          process.env['QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD'],
        ).toBeUndefined();
        expect(options?.childEnv).toEqual({
          QWEN_CODE_PRIVATE_ACP_CAPABILITY: 'private-capability',
          QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD:
            EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
          QWEN_CODE_PRIVATE_RELAUNCH_ENV_PROVENANCE:
            '{"dotEnv":[],"settingsEnv":[]}',
        });
      },
    );
    vi.mocked(loadCliConfig).mockImplementation(async () => {
      callOrder.push('loadCliConfig');
      return {
        isInteractive: () => false,
        isProjectHooksPendingApproval: () => false,
        getQuestion: () => '',
        getSandbox: () => false,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getDebugMode: () => false,
        getListExtensions: () => false,
        getMcpServers: () => ({}),
        getTopTierMcpServers: () => undefined,
        getModelProvidersConfig: () => undefined,
        initialize: vi.fn(),
        waitForMcpReady: vi.fn().mockResolvedValue(undefined),
        getIdeMode: () => false,
        getExperimentalZedIntegration: () => false,
        getScreenReader: () => false,
        getMemoryFileCount: () => 0,
        getProjectRoot: () => '/',
        getOutputFormat: () => OutputFormat.TEXT,
        getWarnings: () => [],
        isSafeMode: () => false,
        getModelsConfig: () => ({ getCurrentAuthType: () => null }),
        getSessionId: () => 'test-session-id',
      } as unknown as Config;
    });
    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: { autoConfigureMemory: true },
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    try {
      try {
        await main();
      } catch (e) {
        // Mocked process exit throws an error. （訳: モックした process.exit は例外を投げる）
        if (!(e instanceof MockProcessExitError)) throw e;
      }
    } finally {
      vi.unstubAllEnvs();
    }

    // It is critical that we call relaunch before loadCliConfig to avoid
    // loading config in the outer process when we are going to relaunch.
    // By ensuring we don't load the config we also ensure we don't trigger any
    // operations that might require loading the config such as such as
    // initializing mcp servers.
    // For the sandbox case we still have to load a partial cli config.
    // we can authorize outside the sandbox.
    //
    // 日本語
    // relaunch するのであれば外側のプロセスで設定を読み込まないよう、loadCliConfig より前に relaunch を
    // 呼ぶことが極めて重要。設定を読み込まないことで、MCP サーバーの初期化など設定読み込みを伴う処理も
    // 外側で起きないことが保証される。サンドボックスの場合は、サンドボックスの外で認証できるよう
    // 部分的な CLI 設定を読み込む必要がある。
    expect(callOrder).toEqual(['relaunch', 'loadCliConfig']);
    expect(relaunchAppInChildProcess).toHaveBeenCalledWith(
      expect.any(Array),
      [],
      expect.objectContaining({
        childEnv: {
          QWEN_CODE_PRIVATE_ACP_CAPABILITY: 'private-capability',
          QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD:
            EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
          QWEN_CODE_PRIVATE_RELAUNCH_ENV_PROVENANCE:
            '{"dotEnv":[],"settingsEnv":[]}',
        },
        onUpdateRelaunch: expect.any(Function),
      }),
    );
    processExitSpy.mockRestore();
  });

  // 【補足】Conversations ランタイムのマーカー（QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME=1）は、
  // 非公開 ACP ケーパビリティが一緒にある場合に限って relaunch 先の子へ引き継がれることを検証する。
  // 親の process.env からは消され、childEnv（子にだけ渡す環境変数）に入っていることを確認する。
  it('carries the Conversations marker through the relaunch only with the private capability', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });
    const { relaunchAppInChildProcess } = await import('./utils/relaunch.js');
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const { loadSandboxConfig } = await import('./config/sandboxConfig.js');
    vi.mocked(loadSandboxConfig).mockResolvedValue(undefined);
    vi.mocked(parseArguments).mockResolvedValue({ acp: true } as CliArgs);
    vi.stubEnv('QWEN_CODE_PRIVATE_ACP_CAPABILITY', 'private-capability');
    vi.stubEnv('QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME', '1');
    vi.stubEnv('QWEN_CODE_NO_RELAUNCH', '');

    vi.mocked(relaunchAppInChildProcess).mockImplementation(
      async (_memoryArgs, _extraArgs, options) => {
        expect(
          process.env['QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME'],
        ).toBeUndefined();
        expect(options?.childEnv).toEqual({
          QWEN_CODE_PRIVATE_ACP_CAPABILITY: 'private-capability',
          QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME: '1',
          QWEN_CODE_PRIVATE_RELAUNCH_ENV_PROVENANCE:
            '{"dotEnv":[],"settingsEnv":[]}',
        });
      },
    );
    vi.mocked(loadCliConfig).mockImplementation(async () => {
      // A user-level .env must not reintroduce the marker after settings and
      // environment loading; the accepted value already lives in the relaunch
      // payload.
      // 日本語: 設定や環境の読み込み後に、ユーザーレベルの .env がマーカーを再導入してはならない。
      // 受け入れ済みの値は、すでに relaunch で渡すペイロード（childEnv）の中にある。
      expect(
        process.env['QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME'],
      ).toBeUndefined();
      return {
        isInteractive: () => false,
        isProjectHooksPendingApproval: () => false,
        getQuestion: () => '',
        getSandbox: () => false,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getDebugMode: () => false,
        getListExtensions: () => false,
        getMcpServers: () => ({}),
        getTopTierMcpServers: () => undefined,
        getModelProvidersConfig: () => undefined,
        initialize: vi.fn(),
        waitForMcpReady: vi.fn().mockResolvedValue(undefined),
        getIdeMode: () => false,
        getExperimentalZedIntegration: () => false,
        getScreenReader: () => false,
        getMemoryFileCount: () => 0,
        getProjectRoot: () => '/',
        getOutputFormat: () => OutputFormat.TEXT,
        getWarnings: () => [],
        isSafeMode: () => false,
        getModelsConfig: () => ({ getCurrentAuthType: () => null }),
        getSessionId: () => 'test-session-id',
      } as unknown as Config;
    });
    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: { autoConfigureMemory: true },
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    try {
      try {
        await main();
      } catch (e) {
        // Mocked process exit throws an error. （訳: モックした process.exit は例外を投げる）
        if (!(e instanceof MockProcessExitError)) throw e;
      }
    } finally {
      vi.unstubAllEnvs();
    }

    expect(relaunchAppInChildProcess).toHaveBeenCalledWith(
      expect.any(Array),
      [],
      expect.objectContaining({
        childEnv: {
          QWEN_CODE_PRIVATE_ACP_CAPABILITY: 'private-capability',
          QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME: '1',
          QWEN_CODE_PRIVATE_RELAUNCH_ENV_PROVENANCE:
            '{"dotEnv":[],"settingsEnv":[]}',
        },
        onUpdateRelaunch: expect.any(Function),
      }),
    );
    processExitSpy.mockRestore();
  });

  // 【補足】ケーパビリティ無しでマーカーだけが環境変数にある場合（偽装の可能性）は、
  // childEnv にマーカーを含めないことを検証する。
  it('does not accept the Conversations marker without the private capability', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });
    const { relaunchAppInChildProcess } = await import('./utils/relaunch.js');
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const { loadSandboxConfig } = await import('./config/sandboxConfig.js');
    vi.mocked(loadSandboxConfig).mockResolvedValue(undefined);
    vi.mocked(parseArguments).mockResolvedValue({ acp: true } as CliArgs);
    vi.stubEnv('QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME', '1');
    vi.stubEnv('QWEN_CODE_NO_RELAUNCH', '');

    vi.mocked(relaunchAppInChildProcess).mockImplementation(
      async (_memoryArgs, _extraArgs, options) => {
        expect(options?.childEnv ?? {}).not.toHaveProperty(
          'QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME',
        );
      },
    );
    vi.mocked(loadCliConfig).mockImplementation(
      async () =>
        ({
          isInteractive: () => false,
          isProjectHooksPendingApproval: () => false,
          getQuestion: () => '',
          getSandbox: () => false,
          getApprovalMode: () => ApprovalMode.DEFAULT,
          getDebugMode: () => false,
          getListExtensions: () => false,
          getMcpServers: () => ({}),
          getTopTierMcpServers: () => undefined,
          getModelProvidersConfig: () => undefined,
          initialize: vi.fn(),
          waitForMcpReady: vi.fn().mockResolvedValue(undefined),
          getIdeMode: () => false,
          getExperimentalZedIntegration: () => false,
          getScreenReader: () => false,
          getMemoryFileCount: () => 0,
          getProjectRoot: () => '/',
          getOutputFormat: () => OutputFormat.TEXT,
          getWarnings: () => [],
          isSafeMode: () => false,
          getModelsConfig: () => ({ getCurrentAuthType: () => null }),
          getSessionId: () => 'test-session-id',
        }) as unknown as Config,
    );
    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: { autoConfigureMemory: true },
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    try {
      try {
        await main();
      } catch (e) {
        if (!(e instanceof MockProcessExitError)) throw e;
      }
    } finally {
      vi.unstubAllEnvs();
    }

    expect(relaunchAppInChildProcess).toHaveBeenCalled();
    processExitSpy.mockRestore();
  });

  // 【補足】`--acp-execution-engine managed` は qwen serve（daemon）が起動したホスト専用のオプション。
  // 以下の表の各条件（ケーパビリティ無し / ACP モード外 / Conversations ランタイム中 / 2 回指定で配列）
  // ではエラーにし、しかも設定読み込み（loadSettings）より前に拒否することを検証する。
  // vi.stubEnv() は環境変数を一時的に設定し、vi.unstubAllEnvs() でまとめて元に戻す。
  const managedHost = { acp: true, acpExecutionEngine: 'managed' };
  const privateParent = {
    QWEN_CODE_PRIVATE_ACP_CAPABILITY: 'private-capability',
  };
  it.each([
    ['without the private capability', managedHost, {}],
    ['outside ACP mode', { acpExecutionEngine: 'managed' }, privateParent],
    [
      'in the Conversations runtime',
      managedHost,
      { ...privateParent, QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME: '1' },
    ],
    [
      'given twice',
      { acp: true, acpExecutionEngine: ['managed', 'managed'] },
      privateParent,
    ],
  ])(
    'refuses a Managed engine host %s',
    async (_label, args, env: Record<string, string>) => {
      const { loadSettings } = await import('./config/settings.js');
      const { parseArguments } = await import('./config/config.js');
      vi.mocked(parseArguments).mockResolvedValue(args as unknown as CliArgs);
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      try {
        await expect(main()).rejects.toThrow(
          '--acp-execution-engine is reserved for hosts spawned by qwen serve.',
        );
        expect(loadSettings).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  // 【補足】マーカーの値は厳密に '1'（有効化の値）でなければ受け入れない。'yes' のような値は
  // 無視され、childEnv にはケーパビリティだけが入ることを検証する。
  it('rejects a Conversations marker whose value is not the exact enable value', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });
    const { relaunchAppInChildProcess } = await import('./utils/relaunch.js');
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const { loadSandboxConfig } = await import('./config/sandboxConfig.js');
    vi.mocked(loadSandboxConfig).mockResolvedValue(undefined);
    vi.mocked(parseArguments).mockResolvedValue({ acp: true } as CliArgs);
    vi.stubEnv('QWEN_CODE_PRIVATE_ACP_CAPABILITY', 'private-capability');
    // A stray marker exported while debugging the daemon must not be accepted. （訳: daemon のデバッグ中にうっかり export されたマーカーを受け入れてはならない）
    vi.stubEnv('QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME', 'yes');
    vi.stubEnv('QWEN_CODE_NO_RELAUNCH', '');

    vi.mocked(relaunchAppInChildProcess).mockImplementation(
      async (_memoryArgs, _extraArgs, options) => {
        expect(options?.childEnv).toEqual({
          QWEN_CODE_PRIVATE_ACP_CAPABILITY: 'private-capability',
          QWEN_CODE_PRIVATE_RELAUNCH_ENV_PROVENANCE:
            '{"dotEnv":[],"settingsEnv":[]}',
        });
      },
    );
    vi.mocked(loadCliConfig).mockImplementation(
      async () =>
        ({
          isInteractive: () => false,
          isProjectHooksPendingApproval: () => false,
          getQuestion: () => '',
          getSandbox: () => false,
          getApprovalMode: () => ApprovalMode.DEFAULT,
          getDebugMode: () => false,
          getListExtensions: () => false,
          getMcpServers: () => ({}),
          getTopTierMcpServers: () => undefined,
          getModelProvidersConfig: () => undefined,
          initialize: vi.fn(),
          waitForMcpReady: vi.fn().mockResolvedValue(undefined),
          getIdeMode: () => false,
          getExperimentalZedIntegration: () => false,
          getScreenReader: () => false,
          getMemoryFileCount: () => 0,
          getProjectRoot: () => '/',
          getOutputFormat: () => OutputFormat.TEXT,
          getWarnings: () => [],
          isSafeMode: () => false,
          getModelsConfig: () => ({ getCurrentAuthType: () => null }),
          getSessionId: () => 'test-session-id',
        }) as unknown as Config,
    );
    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: { autoConfigureMemory: true },
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    try {
      try {
        await main();
      } catch (e) {
        if (!(e instanceof MockProcessExitError)) throw e;
      }
    } finally {
      vi.unstubAllEnvs();
    }

    expect(relaunchAppInChildProcess).toHaveBeenCalled();
    processExitSpy.mockRestore();
  });

  // 【補足】起動時にはマーカーが無い（＝通常の ACP セッション）のに、設定読み込み中に .env が
  // マーカーを再注入した場合でも、relaunch 直前に process.env から消され、childEnv にも入らないことを検証する。
  it('scrubs a marker re-introduced by environment loading before the relaunch', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });
    const { relaunchAppInChildProcess } = await import('./utils/relaunch.js');
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const { loadSandboxConfig } = await import('./config/sandboxConfig.js');
    vi.mocked(loadSandboxConfig).mockResolvedValue(undefined);
    vi.mocked(parseArguments).mockResolvedValue({ acp: true } as CliArgs);
    // No marker at entry: this is an ordinary ACP session, so provenance is
    // denied and `privateAcpChildEnv` carries only the capability.
    // 日本語: 起動時にマーカーが無い: これは通常の ACP セッションなので出自（provenance）は否認され、
    // `privateAcpChildEnv` にはケーパビリティだけが入る。
    delete process.env['QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME'];
    vi.stubEnv('QWEN_CODE_NO_RELAUNCH', '');

    vi.mocked(loadSettings).mockImplementation(() => {
      // A home-scoped `.env` is applied during settings/environment loading,
      // after the entry-point capture. The relaunch env is
      // `{ ...process.env, ...childEnv }`, so scrubbing process.env is the
      // only defense on this branch.
      // 日本語: ホーム配下の `.env` は、エントリーポイントでの値の確保より後、設定/環境の読み込み中に適用される。
      // relaunch 時の環境は `{ ...process.env, ...childEnv }` なので、この分岐では process.env から消すことが
      // 唯一の防御になる。
      process.env['QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME'] = '1';
      return {
        errors: [],
        merged: {
          advanced: { autoConfigureMemory: true },
          security: { auth: {} },
          ui: {},
        },
        setValue: vi.fn(),
        forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
        migrationWarnings: [],
        getSystemHooks: () => undefined,
        getUserHooks: () => undefined,
        getProjectHooks: () => undefined,
      } as never;
    });
    vi.mocked(relaunchAppInChildProcess).mockImplementation(
      async (_memoryArgs, _extraArgs, options) => {
        expect(
          process.env['QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME'],
        ).toBeUndefined();
        expect(options?.childEnv ?? {}).not.toHaveProperty(
          'QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME',
        );
      },
    );
    vi.mocked(loadCliConfig).mockImplementation(
      async () =>
        ({
          isInteractive: () => false,
          isProjectHooksPendingApproval: () => false,
          getQuestion: () => '',
          getSandbox: () => false,
          getApprovalMode: () => ApprovalMode.DEFAULT,
          getDebugMode: () => false,
          getListExtensions: () => false,
          getMcpServers: () => ({}),
          getTopTierMcpServers: () => undefined,
          getModelProvidersConfig: () => undefined,
          initialize: vi.fn(),
          waitForMcpReady: vi.fn().mockResolvedValue(undefined),
          getIdeMode: () => false,
          getExperimentalZedIntegration: () => false,
          getScreenReader: () => false,
          getMemoryFileCount: () => 0,
          getProjectRoot: () => '/',
          getOutputFormat: () => OutputFormat.TEXT,
          getWarnings: () => [],
          isSafeMode: () => false,
          getModelsConfig: () => ({ getCurrentAuthType: () => null }),
          getSessionId: () => 'test-session-id',
        }) as unknown as Config,
    );
    try {
      try {
        await main();
      } catch (e) {
        if (!(e instanceof MockProcessExitError)) throw e;
      }
    } finally {
      delete process.env['QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME'];
      vi.unstubAllEnvs();
    }

    expect(relaunchAppInChildProcess).toHaveBeenCalled();
    processExitSpy.mockRestore();
  });

  // 【補足】サンドボックス（ここでは macOS の seatbelt = sandbox-exec）経由の場合も同様に、子を起動する
  // start_sandbox() 呼び出し時点で process.env にマーカーが残っていないことを検証する。
  // loadCliConfig のモックの中でマーカーを再注入し、認証検証時の環境再読み込みを模擬している。
  it('scrubs a re-injected Conversations marker before the sandbox handoff', async () => {
    const originalArgv = process.argv;
    process.argv = ['node', 'script.js', '--acp', '-p', 'hello'];
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const { loadSandboxConfig } = await import('./config/sandboxConfig.js');
    const { start_sandbox } = await import('./serve/sandbox.js');
    vi.mocked(start_sandbox).mockClear();
    vi.mocked(parseArguments).mockResolvedValue({
      acp: true,
      prompt: 'hello',
    } as unknown as CliArgs);
    vi.stubEnv('QWEN_CODE_PRIVATE_ACP_CAPABILITY', 'private-capability');
    // No marker at entry, so the parent denies Conversations provenance. （訳: 起動時にマーカーが無いので、親は Conversations の出自を否認する）
    delete process.env['QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME'];

    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: { advanced: {}, security: { auth: {} }, ui: {} },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    vi.mocked(loadSandboxConfig).mockResolvedValue({
      command: 'sandbox-exec',
      image: 'ghcr.io/qwenlm/qwen-code:1.0.0',
    });
    vi.mocked(loadCliConfig).mockImplementation(async () => {
      // Auth validation re-runs the environment load after the post-settings
      // scrub; a home-scoped `.env` re-applies the marker here.
      // 日本語: 認証の検証は、設定読み込み後の消去処理の後で環境の読み込みを再実行する。ホーム配下の
      // `.env` がここでマーカーを再適用する。
      process.env['QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME'] = '1';
      return {
        getModelsConfig: () => ({ getCurrentAuthType: () => null }),
        getSessionId: () => '123e4567-e89b-12d3-a456-426614174000',
      } as unknown as Config;
    });

    let markerAtSpawn: string | undefined;
    vi.mocked(start_sandbox).mockImplementation((async () => {
      markerAtSpawn = process.env['QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME'];
      return 0;
    }) as unknown as typeof start_sandbox);

    try {
      try {
        await main();
      } catch (e) {
        if (!(e instanceof MockProcessExitError)) throw e;
      }
    } finally {
      process.argv = originalArgv;
      delete process.env['QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME'];
      vi.unstubAllEnvs();
      processExitSpy.mockRestore();
    }

    // The seatbelt spawn merges `{ ...process.env, ...childEnv }`, so a marker
    // left in process.env would reach a child that also inherits the
    // capability and `--acp` — accepting provenance the parent denied.
    // 日本語: seatbelt での起動は `{ ...process.env, ...childEnv }` をマージするので、process.env に残った
    // マーカーは、ケーパビリティと `--acp` も継承する子に届いてしまい、親が否認した出自を受け入れることになる。
    // 【補足】start_sandbox の第 5 引数（index 4）が childEnv。
    expect(start_sandbox).toHaveBeenCalledOnce();
    expect(markerAtSpawn).toBeUndefined();
    const childEnv = vi.mocked(start_sandbox).mock.calls[0]?.[4];
    expect(childEnv ?? {}).not.toHaveProperty(
      'QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME',
    );
  });

  // The accepted path through the sandbox handoff: `serve/sandbox.ts` merges
  // `{ ...process.env, ...childEnv }` with childEnv last, so an accepted
  // marker must ride in the childEnv argument — the pre-spawn scrub keeps it
  // out of process.env by design.
  //
  // 日本語
  // サンドボックスへの引き渡しで受け入れられる経路: `serve/sandbox.ts` は childEnv を最後にして
  // `{ ...process.env, ...childEnv }` とマージするので、受け入れたマーカーは childEnv 引数に載せて運ぶ
  // 必要がある。起動前の消去処理は、設計上 process.env にはマーカーを残さない。
  it('carries the Conversations marker into the sandbox handoff when provenance is accepted', async () => {
    const originalArgv = process.argv;
    process.argv = ['node', 'script.js', '--acp'];
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const { loadSandboxConfig } = await import('./config/sandboxConfig.js');
    const { start_sandbox } = await import('./serve/sandbox.js');
    vi.mocked(start_sandbox).mockClear();
    vi.mocked(parseArguments).mockResolvedValue({ acp: true } as CliArgs);
    vi.stubEnv('QWEN_CODE_PRIVATE_ACP_CAPABILITY', 'private-capability');
    vi.stubEnv('QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME', '1');

    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: { advanced: {}, security: { auth: {} }, ui: {} },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    vi.mocked(loadSandboxConfig).mockResolvedValue({
      command: 'sandbox-exec',
      image: 'ghcr.io/qwenlm/qwen-code:1.0.0',
    });
    vi.mocked(loadCliConfig).mockImplementation(
      async () =>
        ({
          getModelsConfig: () => ({ getCurrentAuthType: () => null }),
          getSessionId: () => '123e4567-e89b-12d3-a456-426614174000',
        }) as unknown as Config,
    );
    vi.mocked(start_sandbox).mockImplementation(
      (async () => 0) as unknown as typeof start_sandbox,
    );

    try {
      try {
        await main();
      } catch (e) {
        if (!(e instanceof MockProcessExitError)) throw e;
      }
    } finally {
      process.argv = originalArgv;
      delete process.env['QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME'];
      vi.unstubAllEnvs();
      processExitSpy.mockRestore();
    }

    expect(start_sandbox).toHaveBeenCalledOnce();
    expect(vi.mocked(start_sandbox).mock.calls[0]?.[4]).toEqual({
      QWEN_CODE_PRIVATE_ACP_CAPABILITY: 'private-capability',
      QWEN_CODE_PRIVATE_CONVERSATIONS_RUNTIME: '1',
    });
  });

  // The container mounts only the user settings dir and reads passthrough
  // vars from `process.env`, so an operator opt-out that lives in a System
  // settings file never reaches the sandboxed CLI through settings: the
  // handoff itself has to carry it.
  //
  // 日本語
  // コンテナはユーザー設定ディレクトリだけをマウントし、引き継ぐ環境変数は `process.env` から読む。
  // そのため System 設定ファイルにある運用者（operator）のオプトアウトは、設定経由ではサンドボックス内の
  // CLI に届かない。引き渡し処理そのものがそれを運ぶ必要がある。
  // 【補足】モデルカタログの自動更新（catalog refresh）を止める設定、または利用統計の無効化があれば、
  // start_sandbox 呼び出し時点で MODEL_CATALOG_REFRESH_ENV が 'off' になっていることを検証する。
  it.each([
    ['model opt-out', { model: { catalogRefresh: false } }, 'off'],
    [
      'usage-statistics opt-out',
      { privacy: { usageStatisticsEnabled: false } },
      'off',
    ],
    ['no opt-out', {}, undefined],
  ])(
    'carries the operator catalog refresh opt-out into the sandbox handoff (%s)',
    async (_label, extraSettings, expected) => {
      const originalArgv = process.argv;
      process.argv = ['node', 'script.js', '--acp'];
      const processExitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation((code) => {
          throw new MockProcessExitError(code);
        });
      const { loadCliConfig, parseArguments } = await import(
        './config/config.js'
      );
      const { loadSettings } = await import('./config/settings.js');
      const { loadSandboxConfig } = await import('./config/sandboxConfig.js');
      const { start_sandbox } = await import('./serve/sandbox.js');
      vi.mocked(start_sandbox).mockClear();
      vi.mocked(parseArguments).mockResolvedValue({ acp: true } as CliArgs);
      delete process.env[MODEL_CATALOG_REFRESH_ENV];

      vi.mocked(loadSettings).mockReturnValue({
        errors: [],
        merged: {
          advanced: {},
          security: { auth: {} },
          ui: {},
          ...extraSettings,
        },
        setValue: vi.fn(),
        forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
        migrationWarnings: [],
        getSystemHooks: () => undefined,
        getUserHooks: () => undefined,
        getProjectHooks: () => undefined,
      } as never);
      vi.mocked(loadSandboxConfig).mockResolvedValue({
        command: 'docker',
        image: 'ghcr.io/qwenlm/qwen-code:1.0.0',
      });
      vi.mocked(loadCliConfig).mockImplementation(
        async () =>
          ({
            getModelsConfig: () => ({ getCurrentAuthType: () => null }),
            getSessionId: () => '123e4567-e89b-12d3-a456-426614174000',
          }) as unknown as Config,
      );

      let refreshAtSpawn: string | undefined;
      vi.mocked(start_sandbox).mockImplementation((async () => {
        refreshAtSpawn = process.env[MODEL_CATALOG_REFRESH_ENV];
        return 0;
      }) as unknown as typeof start_sandbox);

      try {
        try {
          await main();
        } catch (e) {
          if (!(e instanceof MockProcessExitError)) throw e;
        }
      } finally {
        process.argv = originalArgv;
        delete process.env[MODEL_CATALOG_REFRESH_ENV];
        processExitSpy.mockRestore();
      }

      expect(start_sandbox).toHaveBeenCalledOnce();
      expect(refreshAtSpawn).toBe(expected);
    },
  );

  // 【補足】exitWhenSupervisorExits()（親の監視プロセスが終了したら自分も終了する仕組み）を、
  // 引数パース（parseArguments）より前に登録していることを、モックの呼び出し順序
  // （mock.invocationCallOrder: 全モック共通の通し番号）で検証する。
  it('follows its relaunch supervisor before reading any arguments', async () => {
    vi.clearAllMocks();
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new MockProcessExitError(code);
    });
    const { parseArguments } = await import('./config/config.js');
    const { exitWhenSupervisorExits } = await import('./utils/relaunch.js');
    vi.mocked(parseArguments).mockRejectedValueOnce(
      new MockProcessExitError(1),
    );

    try {
      await main();
    } catch (e) {
      if (!(e instanceof MockProcessExitError)) throw e;
    }

    expect(exitWhenSupervisorExits).toHaveBeenCalledOnce();
    expect(
      vi.mocked(exitWhenSupervisorExits).mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(parseArguments).mock.invocationCallOrder[0]!);
  });

  // 【補足】--list-extensions は拡張機能の一覧を表示して終わるだけなので、サンドボックス起動や
  // 完全な Config 構築より前に処理する（無駄な初期化をしない）ことを検証する。
  it('handles --list-extensions before sandbox and app config startup', async () => {
    vi.clearAllMocks();
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });

    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const { loadSandboxConfig } = await import('./config/sandboxConfig.js');

    vi.mocked(parseArguments).mockResolvedValue({
      listExtensions: true,
    } as unknown as CliArgs);
    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: {},
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    mockHandleListExtensions.mockResolvedValue(undefined);

    try {
      await main();
    } catch (e) {
      if (!(e instanceof MockProcessExitError)) throw e;
    }

    expect(mockHandleListExtensions).toHaveBeenCalledOnce();
    expect(processExitSpy).toHaveBeenCalledWith(0);
    expect(loadSandboxConfig).not.toHaveBeenCalled();
    expect(loadCliConfig).not.toHaveBeenCalled();

    processExitSpy.mockRestore();
  });

  // 【補足】VS Code 拡張などが付ける ELECTRON_RUN_AS_NODE=1 と消去依頼マーカー
  // QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE=1 の扱いを検証する。表の列は
  // [ケース名, argv, 追加の環境変数, 設定読み込み時点の ELECTRON_RUN_AS_NODE の期待値, マーカーの期待値]。
  //   - ACP で relaunch する前: ELECTRON_RUN_AS_NODE は消すが、再起動先のためにマーカーは残す
  //   - relaunch 済み / サンドボックス内の ACP: 両方消す（もう再起動しないため）
  //   - ACP でない、またはマーカー無し: 何も消さない
  // loadSettings のモック内で値を確認し、そこで例外を投げて main() を打ち切る。
  it.each([
    ['before the ACP relaunch', { acp: true }, {}, undefined, '1'],
    [
      'in the relaunched ACP process',
      { acp: true },
      { QWEN_CODE_NO_RELAUNCH: 'true' },
      undefined,
      undefined,
    ],
    [
      'in the sandboxed ACP process',
      { acp: true },
      { SANDBOX: 'sandbox-exec' },
      undefined,
      undefined,
    ],
    [
      'outside managed ACP startup',
      {},
      { QWEN_CODE_NO_RELAUNCH: 'true' },
      '1',
      '1',
    ],
    [
      'ACP without bootstrap marker',
      { acp: true },
      { QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE: undefined },
      '1',
      undefined,
    ],
  ])(
    'manages Electron bootstrap env %s',
    async (_name, argv, extraEnv, expectedElectron, expectedMarker) => {
      vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
      vi.stubEnv('QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE', '1');
      vi.stubEnv('QWEN_CODE_NO_RELAUNCH', '');
      for (const [key, value] of Object.entries(extraEnv)) {
        vi.stubEnv(key, value);
      }

      const { parseArguments } = await import('./config/config.js');
      const { loadSettings } = await import('./config/settings.js');
      vi.mocked(parseArguments).mockResolvedValue(argv as CliArgs);
      vi.mocked(loadSettings).mockImplementation(() => {
        expect(process.env['ELECTRON_RUN_AS_NODE']).toBe(expectedElectron);
        expect(process.env['QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE']).toBe(
          expectedMarker,
        );
        throw new Error('stop after env check');
      });

      try {
        await expect(main()).rejects.toThrow('stop after env check');
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  // Regression for #8653: every daemon-hosted session runs in an ACP child,
  // so the scrub at that boundary must not silently disappear. The positive
  // case fails if the call is deleted; the negative cases pin the gate —
  // only daemon-stamped children (QWEN_CODE_SERVE) scrub, direct editor ACP
  // integrations and non-ACP launches keep their own loader vars.
  //
  // 日本語
  // #8653 の回帰テスト: daemon がホストするセッションはすべて ACP 子プロセスで動くので、その境界での
  // 消去処理が黙って消えてはならない。肯定ケースは呼び出しが削除されると失敗し、否定ケースは判定条件を
  // 固定する — 消去するのは daemon の目印（QWEN_CODE_SERVE）が付いた子だけで、エディターからの直接の
  // ACP 連携や ACP 以外の起動は自分のローダー用変数（NODE_OPTIONS、NODE_PATH）を保持する。
  // 【補足】別チェックアウトの tsx ローダー等が NODE_OPTIONS に残ると、シェルツールや MCP サーバーの
  // 子プロセスのモジュール解決が乗っ取られるため、この消去が必要になる。
  it.each([
    ['scrubs for a daemon-spawned child', { acp: true } as CliArgs, '1', true],
    [
      'keeps for a direct (editor) ACP child',
      { acp: true } as CliArgs,
      '',
      false,
    ],
    [
      'keeps when the daemon marker is zero',
      { acp: true } as CliArgs,
      '0',
      false,
    ],
    [
      'keeps when the daemon marker is false',
      { acp: true } as CliArgs,
      'false',
      false,
    ],
    ['keeps for a non-ACP launch', {} as CliArgs, '', false],
  ])(
    'inherited loader env vars past the ACP handoff (%s)',
    async (_mode, argv, daemonMarker, expectScrubbed) => {
      vi.stubEnv(
        'NODE_OPTIONS',
        '--import file:///other-checkout/register.mjs',
      );
      vi.stubEnv('NODE_PATH', '/other-checkout/node_modules');
      vi.stubEnv('QWEN_CODE_NO_RELAUNCH', 'true');
      if (daemonMarker !== undefined) {
        vi.stubEnv('QWEN_CODE_SERVE', daemonMarker);
      }

      const { parseArguments, loadCliConfig } = await import(
        './config/config.js'
      );
      const { loadSettings } = await import('./config/settings.js');
      vi.mocked(parseArguments).mockResolvedValue(argv);
      vi.mocked(loadSettings).mockReturnValue({
        errors: [],
        merged: {
          advanced: {},
          security: { auth: {} },
          ui: {},
        },
        setValue: vi.fn(),
        forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
        migrationWarnings: [],
        getSystemHooks: () => undefined,
        getUserHooks: () => undefined,
        getProjectHooks: () => undefined,
      } as never);
      // loadCliConfig is the first expensive call past the relaunch/sandbox
      // handoff — the scrub must have run by here.
      // 日本語: loadCliConfig は relaunch/サンドボックスの引き渡しを過ぎた後の最初の重い呼び出しであり、
      // この時点までに消去処理が済んでいなければならない。
      vi.mocked(loadCliConfig).mockImplementation(async () => {
        if (expectScrubbed) {
          expect(process.env['NODE_OPTIONS']).toBeUndefined();
          expect(process.env['NODE_PATH']).toBeUndefined();
        } else {
          expect(process.env['NODE_OPTIONS']).toBe(
            '--import file:///other-checkout/register.mjs',
          );
        }
        throw new Error('stop after loader env scrub check');
      });

      try {
        await expect(main()).rejects.toThrow(
          'stop after loader env scrub check',
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  // 【補足】daemon 配下の ACP 子プロセスでは、プロジェクトメモリーの保存先ベースディレクトリを
  // 「起動時の環境変数」から決めて固定し、Config 生成後に bindProjectMemoryToWorkspace() へ渡すことを検証する。
  // 設定読み込み中に QWEN_CODE_MEMORY_BASE_DIR を別の値（foreign）へ書き換えても、起動時の値
  // （上書き指定があればそれ、無ければ QWEN_RUNTIME_DIR）が使われるべき。
  it.each([undefined, 'memory-override'])(
    'binds the daemon ACP memory base from its launch environment (%s)',
    async (override) => {
      const runtimeBase = join(llmTestHome, 'daemon-runtime');
      const memoryBase = override ? join(llmTestHome, override) : undefined;
      vi.stubEnv('QWEN_CODE_SERVE', '1');
      vi.stubEnv('QWEN_CODE_PRIVATE_ACP_CAPABILITY', 'trusted-test-parent');
      vi.stubEnv('QWEN_CODE_NO_RELAUNCH', 'true');
      vi.stubEnv('QWEN_RUNTIME_DIR', runtimeBase);
      vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', memoryBase);
      const { parseArguments, loadCliConfig } = await import(
        './config/config.js'
      );
      const { loadSettings } = await import('./config/settings.js');
      vi.mocked(parseArguments).mockResolvedValue({ acp: true } as CliArgs);
      vi.mocked(loadSettings).mockImplementation(() => {
        process.env['QWEN_CODE_MEMORY_BASE_DIR'] = join(llmTestHome, 'foreign');
        return {
          errors: [],
          merged: { advanced: {}, security: { auth: {} }, ui: {} },
          setValue: vi.fn(),
          forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
          migrationWarnings: [],
          getSystemHooks: () => undefined,
          getUserHooks: () => undefined,
          getProjectHooks: () => undefined,
        } as never;
      });
      const reachedBinding = new Error('stop after daemon memory binding');
      const bindProjectMemoryToWorkspace = vi.fn(() => {
        throw reachedBinding;
      });
      vi.mocked(loadCliConfig).mockResolvedValue({
        bindProjectMemoryToWorkspace,
      } as unknown as Config);

      try {
        await expect(main()).rejects.toBe(reachedBinding);
        expect(bindProjectMemoryToWorkspace).toHaveBeenCalledWith(
          memoryBase ?? runtimeBase,
        );
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  // Regression for #8653 (placement): relaunchAppInChildProcess spawns with
  // {...process.env} captured at call time, so scrubbing BEFORE the handoff
  // would strip the loader the respawned child still needs to boot. The
  // scrubbed child re-runs the scrub itself after its own handoff.
  //
  // 日本語
  // #8653 の回帰テスト（配置）: relaunchAppInChildProcess は呼び出し時点の {...process.env} で子を起動
  // するので、引き渡しより「前」に消去すると、再起動された子が起動に必要なローダーまで剥がしてしまう。
  // 消去された子は、自分の引き渡しの後で自ら消去処理を再実行する。
  it('keeps inherited loader env vars present at the relaunch handoff', async () => {
    vi.stubEnv('NODE_OPTIONS', '--import file:///other-checkout/register.mjs');
    vi.stubEnv('NODE_PATH', '/other-checkout/node_modules');
    vi.stubEnv('QWEN_CODE_NO_RELAUNCH', '');
    vi.stubEnv('QWEN_CODE_SERVE', '1');

    const { parseArguments } = await import('./config/config.js');
    const { loadSettings } = await import('./config/settings.js');
    const { loadSandboxConfig } = await import('./config/sandboxConfig.js');
    const { relaunchAppInChildProcess } = await import('./utils/relaunch.js');
    vi.mocked(parseArguments).mockResolvedValue({ acp: true } as CliArgs);
    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: {},
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    vi.mocked(loadSandboxConfig).mockResolvedValue(undefined);
    vi.mocked(relaunchAppInChildProcess).mockImplementation(async () => {
      expect(process.env['NODE_OPTIONS']).toBe(
        '--import file:///other-checkout/register.mjs',
      );
      expect(process.env['NODE_PATH']).toBe('/other-checkout/node_modules');
      throw new Error('stop after loader env handoff check');
    });

    try {
      await expect(main()).rejects.toThrow(
        'stop after loader env handoff check',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // Pins the process-replacement predicate in llm.tsx: a one-shot headless
  // prompt replaces the already-loaded process, while supervisor-backed
  // modes (ACP, -i, stream-json / file / json-fd input) keep the parent.
  // The slash-command row pins the contract: a headless `/update` updates
  // standalone installs in-process or prints manual instructions and never
  // emits a relaunch exit code, so it keeps the execve optimization like any
  // other one-shot prompt.
  //
  // 日本語
  // llm.tsx のプロセス置き換え判定を固定する: 単発のヘッドレスプロンプトは読み込み済みのプロセスを
  // 置き換える一方、監督（supervisor）プロセスを伴うモード（ACP、-i、stream-json / ファイル / json-fd 入力）は
  // 親を残す。スラッシュコマンドの行は次の契約を固定する: ヘッドレスの `/update` はスタンドアロン版を
  // その場で更新するか手動手順を表示するだけで、relaunch 用の終了コードを出さないので、ほかの単発
  // プロンプトと同じく execve による最適化を維持する。
  // 【補足】ルーティングの 3 種類:
  //   1. 'in-process': 子プロセスを作らず superviseInProcess() で自身を監督（再起動はその場で execve）
  //   2. true: relaunchAppInChildProcess に replaceProcess=true を渡し、子でこのプロセスを置き換える
  //   3. false: 子を起動して親は監督プロセスとして残る（セッション中の再起動に備える）
  describe('relaunch routing', () => {
    // 'in-process': no relaunch at all; otherwise the replaceProcess flag
    // passed to the supervised relaunch.
    // 日本語: 'in-process' は relaunch を一切しないことを表す。それ以外は監督付き relaunch に渡す
    // replaceProcess フラグの値を表す。
    const rows: Array<{
      label: string;
      argv: Partial<CliArgs>;
      dualOutputInputFile?: string;
      envFileValues?: boolean;
      expected: 'in-process' | boolean;
    }> = [
      {
        label: 'plain one-shot prompt',
        argv: { prompt: 'summarize this repository' },
        expected: 'in-process',
      },
      {
        label: 'headless slash-command prompt',
        argv: { prompt: '/update' },
        expected: 'in-process',
      },
      {
        label: 'acp mode',
        argv: { acp: true, prompt: 'hi' },
        expected: false,
      },
      {
        label: 'interactive prompt (-i)',
        argv: { prompt: 'hi', promptInteractive: 'follow-up' },
        expected: 'in-process',
      },
      {
        label: 'file input',
        argv: { prompt: 'hi', inputFile: 'input.txt' },
        expected: false,
      },
      {
        label: 'json-fd input',
        argv: { prompt: 'hi', jsonFd: 3 },
        expected: false,
      },
      {
        label: 'stream-json input',
        argv: { prompt: 'hi', inputFormat: InputFormat.STREAM_JSON },
        expected: false,
      },
      {
        label: 'dual-output file input',
        argv: { prompt: 'hi' },
        dualOutputInputFile: 'session.jsonl',
        expected: false,
      },
      {
        // In-session restarts re-exec this process in place instead of
        // going through a supervising parent.
        // 日本語: セッション中の再起動は、監督する親を経由せず、このプロセスをその場で再 exec する。
        label: 'plain interactive launch (no prompt)',
        argv: {},
        expected: 'in-process',
      },
      {
        // Modules loaded before .env / settings.env were applied read the old
        // environment; only a fresh image sees those values.
        // 日本語: .env / settings.env の適用前に読み込まれたモジュールは古い環境を読んでいる。それらの値を
        // 反映できるのは新しいプロセスイメージだけ（そのため env ファイルの値があれば relaunch する）。
        label: 'plain one-shot prompt with env-file values',
        argv: { prompt: 'hi' },
        envFileValues: true,
        expected: true,
      },
      {
        label: 'plain interactive launch with env-file values',
        argv: {},
        envFileValues: true,
        expected: false,
      },
    ];

    // 【補足】各行について、stdin を TTY に見せかけ relaunch を有効にした上で main() を動かし、
    // relaunchAppInChildProcess（replaceProcess の値を記録）か superviseInProcess（'in-process' を記録）の
    // どちらが呼ばれたかを捕まえる。どちらもモック内で例外を投げて main() をそこで止める。
    // `$label` / `$expected` はオブジェクト形式の it.each でテスト名に値を埋め込む書き方。
    it.each(rows)(
      'routes $label to $expected',
      async ({ argv, dualOutputInputFile, envFileValues, expected }) => {
        // 【補足】process.stdin.isTTY は読み取り専用プロパティなので、Object.defineProperty で一時的に
        // 上書きし、finally で元のプロパティ記述子（descriptor）を戻す。
        const originalIsTTY = Object.getOwnPropertyDescriptor(
          process.stdin,
          'isTTY',
        );
        Object.defineProperty(process.stdin, 'isTTY', {
          value: true,
          configurable: true,
        });
        vi.stubEnv('QWEN_CODE_NO_RELAUNCH', '');

        const { parseArguments } = await import('./config/config.js');
        const { loadSettings } = await import('./config/settings.js');
        const { loadSandboxConfig } = await import('./config/sandboxConfig.js');
        const { relaunchAppInChildProcess } = await import(
          './utils/relaunch.js'
        );
        const { superviseInProcess } = await import('./utils/processUtils.js');
        const { hasLoadedEnvironmentValues } = await import(
          './config/environment.js'
        );
        vi.mocked(hasLoadedEnvironmentValues).mockReturnValue(
          envFileValues ?? false,
        );
        vi.mocked(parseArguments).mockResolvedValue(argv as CliArgs);
        vi.mocked(loadSandboxConfig).mockResolvedValue(undefined);
        vi.mocked(loadSettings).mockReturnValue({
          errors: [],
          merged: {
            advanced: {},
            security: { auth: {} },
            ui: {},
            dualOutput: dualOutputInputFile
              ? { inputFile: dualOutputInputFile }
              : undefined,
          },
          setValue: vi.fn(),
          forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
          migrationWarnings: [],
          getSystemHooks: () => undefined,
          getUserHooks: () => undefined,
          getProjectHooks: () => undefined,
        } as never);

        let route: 'in-process' | boolean | undefined;
        vi.mocked(relaunchAppInChildProcess).mockImplementation(
          async (_memoryArgs, _extraArgs, options) => {
            route = options?.replaceProcess;
            throw new Error('stop after routing check');
          },
        );
        vi.mocked(superviseInProcess).mockImplementation(() => {
          route = 'in-process';
          throw new Error('stop after routing check');
        });

        try {
          await expect(main()).rejects.toThrow('stop after routing check');
        } finally {
          vi.mocked(hasLoadedEnvironmentValues).mockReturnValue(false);
          vi.unstubAllEnvs();
          if (originalIsTTY) {
            Object.defineProperty(process.stdin, 'isTTY', originalIsTTY);
          } else {
            delete (process.stdin as { isTTY?: unknown }).isTTY;
          }
        }

        expect(route).toBe(expected);
      },
    );
  });

  // The synchronous 'auto' baseline runs `defaults read` on macOS, which
  // blocks the event loop; a run that renders no theme colors must not pay it.
  // 日本語: 同期的な 'auto' テーマの基準判定は macOS で `defaults read` を実行し、イベントループを
  // ブロックする。テーマの色を描画しない実行（出力が TTY でない、非対話の JSON 出力など）でそのコストを
  // 払ってはならない。【補足】auto テーマを設定する（setActiveTheme(AUTO_THEME_NAME)）のは、
  // stdout が TTY で、かつ -i（promptInteractive）で対話 UI に入る場合だけであることを検証する。
  it.each([
    { stdoutIsTTY: false, promptInteractive: undefined, expectAuto: false },
    { stdoutIsTTY: true, promptInteractive: undefined, expectAuto: false },
    { stdoutIsTTY: true, promptInteractive: 'true', expectAuto: true },
  ])(
    'resolves the auto theme baseline only when the run can render it (stdoutIsTTY=$stdoutIsTTY, promptInteractive=$promptInteractive)',
    async ({ stdoutIsTTY, promptInteractive, expectAuto }) => {
      const stubIsTTY = (
        stream: { isTTY?: unknown },
        value: boolean | undefined,
      ): (() => void) => {
        const original = Object.getOwnPropertyDescriptor(stream, 'isTTY');
        Object.defineProperty(stream, 'isTTY', { value, configurable: true });
        return () => {
          if (original) {
            Object.defineProperty(stream, 'isTTY', original);
          } else {
            delete stream.isTTY;
          }
        };
      };
      const restoreStdoutIsTTY = stubIsTTY(process.stdout, stdoutIsTTY);
      // `-i` exits early unless stdin is a terminal. （訳: stdin が端末でないと `-i` は早期終了するため、stdin も TTY にする）
      const restoreStdinIsTTY = stubIsTTY(process.stdin, true);
      vi.stubEnv('QWEN_CODE_NO_RELAUNCH', '');

      const { parseArguments } = await import('./config/config.js');
      const { loadSettings } = await import('./config/settings.js');
      const { loadSandboxConfig } = await import('./config/sandboxConfig.js');
      const { relaunchAppInChildProcess } = await import('./utils/relaunch.js');
      const { themeManager, AUTO_THEME_NAME } = await import(
        './ui/themes/theme-manager.js'
      );
      const setActiveTheme = vi
        .spyOn(themeManager, 'setActiveTheme')
        .mockReturnValue(true);
      vi.mocked(parseArguments).mockResolvedValue({
        prompt: 'hi',
        outputFormat: 'json',
        promptInteractive,
      } as CliArgs);
      vi.mocked(loadSandboxConfig).mockResolvedValue(undefined);
      vi.mocked(loadSettings).mockReturnValue({
        errors: [],
        merged: { advanced: {}, security: { auth: {} }, ui: {} },
        setValue: vi.fn(),
        forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
        migrationWarnings: [],
        getSystemHooks: () => undefined,
        getUserHooks: () => undefined,
        getProjectHooks: () => undefined,
      } as never);
      vi.mocked(relaunchAppInChildProcess).mockImplementation(async () => {
        throw new Error('stop after theme baseline');
      });
      // A plain one-shot run supervises itself in-process instead. （訳: 素の単発実行は relaunch ではなくプロセス内で自身を監督するので、こちらもモックで止める）
      const { superviseInProcess } = await import('./utils/processUtils.js');
      vi.mocked(superviseInProcess).mockImplementation(() => {
        throw new Error('stop after theme baseline');
      });

      try {
        await expect(main()).rejects.toThrow('stop after theme baseline');
        expect(
          setActiveTheme.mock.calls.some(([name]) => name === AUTO_THEME_NAME),
        ).toBe(expectAuto);
      } finally {
        setActiveTheme.mockRestore();
        vi.unstubAllEnvs();
        restoreStdoutIsTTY();
        restoreStdinIsTTY();
      }
    },
  );

  // Regression for #8653 (sandbox hop): getSandboxPassthroughEnvArgs
  // forwards the QWEN_CODE_SERVE stamp into the container, so the sandboxed
  // stage of a daemon-spawned ACP child must still scrub.
  // 日本語: #8653 の回帰テスト（サンドボックス経由）: getSandboxPassthroughEnvArgs は QWEN_CODE_SERVE の
  // 目印をコンテナ内へ転送するので、daemon が起動した ACP 子プロセスのサンドボックス内の段階でも
  // ローダー用変数の消去を行わなければならない。
  it('scrubs inherited loader env vars in the sandboxed ACP stage', async () => {
    vi.stubEnv('NODE_OPTIONS', '--import file:///other-checkout/register.mjs');
    vi.stubEnv('NODE_PATH', '/other-checkout/node_modules');
    vi.stubEnv('SANDBOX', 'sandbox-exec');
    vi.stubEnv('QWEN_CODE_NO_RELAUNCH', '');
    vi.stubEnv('QWEN_CODE_SERVE', '1');

    const { parseArguments, loadCliConfig } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    vi.mocked(parseArguments).mockResolvedValue({ acp: true } as CliArgs);
    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: {},
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    vi.mocked(loadCliConfig).mockImplementation(async () => {
      expect(process.env['NODE_OPTIONS']).toBeUndefined();
      expect(process.env['NODE_PATH']).toBeUndefined();
      throw new Error('stop after sandboxed loader env scrub check');
    });

    try {
      await expect(main()).rejects.toThrow(
        'stop after sandboxed loader env scrub check',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // 【補足】外部ツールガード（External Tool Guard）のトークンは、`serve` サブコマンドの引数パース中には
  // 読めなければならないが、設定読み込み（loadSettings）の時点では process.env から消えていることを検証する。
  // 消し忘れると、後で起動する hook・MCP サーバー・ツールの子プロセスへ秘密情報が漏れてしまう。
  it('keeps the external Guard token available to command parsing and scrubs it before settings load', async () => {
    vi.stubEnv('QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN', 'guard-secret');
    const { parseArguments } = await import('./config/config.js');
    const { loadSettings } = await import('./config/settings.js');
    vi.mocked(parseArguments).mockImplementation(async () => {
      expect(process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN']).toBe(
        'guard-secret',
      );
      return {} as CliArgs;
    });
    vi.mocked(loadSettings).mockImplementation(() => {
      expect(
        process.env['QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN'],
      ).toBeUndefined();
      throw new Error('stop after Guard token env check');
    });

    try {
      await expect(main()).rejects.toThrow('stop after Guard token env check');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // 【補足】--bare（最小構成）モードでは、通常の設定ファイル探索（loadSettings）をせず
  // createMinimalSettings() の空設定を使うこと、そして loadCliConfig に渡す引数
  // （設定ファイル監視なし、hook は空など）を位置引数ごとに検証する。
  it('should skip full settings discovery in bare mode', async () => {
    const originalArgv = process.argv;
    process.argv = ['node', 'script.js', '--bare'];

    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings, createMinimalSettings } = await import(
      './config/settings.js'
    );
    const { loadSandboxConfig } = await import('./config/sandboxConfig.js');
    const { relaunchAppInChildProcess } = await import('./utils/relaunch.js');
    const nonInteractiveModule = await import('./nonInteractiveCli.js');
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });

    const minimalSettings = {
      errors: [],
      merged: {},
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    };
    const configStub = {
      isInteractive: () => false,
      isProjectHooksPendingApproval: () => false,
      getQuestion: () => 'bare prompt',
      getSandbox: () => false,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getDebugMode: () => false,
      getListExtensions: () => false,
      getMcpServers: () => ({}),
      getTopTierMcpServers: () => undefined,
      getModelProvidersConfig: () => undefined,
      initialize: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getIdeMode: () => false,
      getExperimentalZedIntegration: () => false,
      getScreenReader: () => false,
      getMemoryFileCount: () => 0,
      getProjectRoot: () => '/',
      getOutputFormat: () => OutputFormat.TEXT,
      getWarnings: () => [],
      isSafeMode: () => false,
      getModelsConfig: () => ({ getCurrentAuthType: () => null }),
      getSessionId: () => 'test-session-id',
    } as unknown as Config;

    vi.mocked(parseArguments).mockResolvedValue({
      bare: true,
    } as unknown as CliArgs);
    vi.mocked(createMinimalSettings).mockReturnValue(minimalSettings as never);
    vi.mocked(loadSandboxConfig).mockResolvedValue(undefined);
    vi.mocked(relaunchAppInChildProcess).mockResolvedValue(undefined);
    vi.mocked(loadCliConfig).mockResolvedValue(configStub);
    vi.spyOn(nonInteractiveModule, 'runNonInteractive').mockResolvedValue(0);

    try {
      await main();
    } catch (error) {
      if (!(error instanceof MockProcessExitError)) {
        throw error;
      }
    } finally {
      process.argv = originalArgv;
      processExitSpy.mockRestore();
    }

    expect(createMinimalSettings).toHaveBeenCalledOnce();
    expect(loadSettings).not.toHaveBeenCalled();
    expect(loadCliConfig).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ bare: true }),
      process.cwd(),
      undefined,
      {
        userHooks: undefined,
        projectHooks: undefined,
      },
      expect.any(Function),
      undefined,
      // settingsWatcher: not started in bare mode （訳: 設定ファイル監視は bare モードでは開始しない）
      undefined,
      undefined,
      { workflowAncestorTrustProvider: expect.any(Function) },
      expect.any(Function),
      // projectHooksApprovalProvider: live settings for the YOLO-exit re-gate （訳: YOLO モード解除時の再判定に使う、最新の設定を返すプロバイダー）
      expect.any(Function),
    );
  });

  // 【補足】registerLspHotReload(config, registerCleanup) は、LSP（Language Server Protocol）の設定ファイル
  // （例: .lsp.json）を監視し、変更されたら Config.reinitializeLsp() で言語サーバーを再構成する。
  // 結果は appEvents（CLI 内のイベントバス）で UI に通知する:
  //   - 成功/スキップ時: AppEvent.LspStatusChanged（ステータス表示の更新）
  //   - 失敗/一部失敗/設定不正時: AppEvent.LogError（ユーザーに見えるエラー）
  // テストでは LspConfigWatcher のモックに登録された listener を直接呼んで、変更イベントを模擬する。
  describe('registerLspHotReload', () => {
    // 【補足】LSP 無効時は監視を作らず、終了時のクリーンアップ登録もしない（無駄なファイル監視を避ける）。
    it('does not register a watcher when LSP is disabled', () => {
      const registerCleanup = vi.fn();

      registerLspHotReload(
        withLspDisabledConfig({
          getProjectRoot: () => '/workspace',
        }) as unknown as Config,
        registerCleanup,
      );

      expect(lspConfigWatcherMock.instances).toHaveLength(0);
      expect(registerCleanup).not.toHaveBeenCalled();
    });

    // 【補足】LSP クライアントに reinitialize メソッドが無い（再初期化できない）場合も監視しない。
    it('does not register a watcher when the client cannot reinitialize', () => {
      const registerCleanup = vi.fn();

      registerLspHotReload(
        {
          isLspEnabled: () => true,
          getLspClient: () => ({}),
          getProjectRoot: () => '/workspace',
        } as unknown as Config,
        registerCleanup,
      );

      expect(lspConfigWatcherMock.instances).toHaveLength(0);
      expect(registerCleanup).not.toHaveBeenCalled();
    });

    // 【補足】再読み込みが成功（clangd を追加）したら、ステータス更新イベントを発行する。
    it('emits an LSP status update after successful reload', async () => {
      const registerCleanup = vi.fn();
      const reinitializeLsp = vi.fn(async () => ({
        reconcile: {
          added: ['clangd'],
          removed: [],
          restarted: [],
          unchanged: [],
          failed: [],
        },
        skipped: [],
      }));

      registerLspHotReload(
        {
          isLspEnabled: () => true,
          getLspClient: () => ({ reinitialize: vi.fn() }),
          getProjectRoot: () => '/workspace',
          reinitializeLsp,
        } as unknown as Config,
        registerCleanup,
      );

      await lspConfigWatcherMock.instances[0]?.listener?.({
        path: '/workspace/.lsp.json',
        changeType: 'modified',
      });

      expect(reinitializeLsp).toHaveBeenCalledOnce();
      expect(appEvents.emit).toHaveBeenCalledWith(AppEvent.LspStatusChanged);
    });

    // 【補足】reinitializeLsp が undefined を返す（設定により再読み込みを見送った）場合も、エラーは出さず
    // ステータス更新だけ発行する。
    it('emits an LSP status update when reload is skipped by the config', async () => {
      const reinitializeLsp = vi.fn(async () => undefined);

      registerLspHotReload(
        {
          isLspEnabled: () => true,
          getLspClient: () => ({ reinitialize: vi.fn() }),
          getProjectRoot: () => '/workspace',
          reinitializeLsp,
        } as unknown as Config,
        vi.fn(),
      );

      await lspConfigWatcherMock.instances[0]?.listener?.({
        path: '/workspace/.lsp.json',
        changeType: 'modified',
      });

      expect(reinitializeLsp).toHaveBeenCalledOnce();
      expect(appEvents.emit).not.toHaveBeenCalledWith(
        AppEvent.LogError,
        expect.any(String),
      );
      expect(appEvents.emit).toHaveBeenCalledWith(AppEvent.LspStatusChanged);
    });

    // 【補足】再読み込みが例外で失敗した場合、ユーザー向けのエラーメッセージを出し、listener の Promise も
    // reject されること（呼び出し元の監視側で失敗を検知できるように）を検証する。
    it('emits a user-visible error and rejects when reload fails', async () => {
      const reinitializeLsp = vi.fn(async () => {
        throw new Error('invalid lsp json');
      });

      registerLspHotReload(
        {
          isLspEnabled: () => true,
          getLspClient: () => ({ reinitialize: vi.fn() }),
          getProjectRoot: () => '/workspace',
          reinitializeLsp,
        } as unknown as Config,
        vi.fn(),
      );

      await expect(
        lspConfigWatcherMock.instances[0]?.listener?.({
          path: '/workspace/.lsp.json',
          changeType: 'modified',
        }),
      ).rejects.toThrow('invalid lsp json');

      expect(appEvents.emit).toHaveBeenCalledWith(
        AppEvent.LogError,
        'Failed to reload LSP server settings: invalid lsp json. Some LSP servers may have been partially updated. Run with --debug for details.',
      );
    });

    // 【補足】例外は出なくても一部のサーバー（failed 配列）が失敗した場合は「部分的に完了」としてエラー扱いにし、
    // それでも状態は変わったのでステータス更新も発行する。
    it('emits a user-visible error and rejects when reload has failed servers', async () => {
      const reinitializeLsp = vi.fn(async () => ({
        reconcile: {
          added: [],
          removed: [],
          restarted: [],
          unchanged: [],
          failed: ['clangd'],
        },
        skipped: [],
      }));

      registerLspHotReload(
        {
          isLspEnabled: () => true,
          getLspClient: () => ({ reinitialize: vi.fn() }),
          getProjectRoot: () => '/workspace',
          reinitializeLsp,
        } as unknown as Config,
        vi.fn(),
      );

      await expect(
        lspConfigWatcherMock.instances[0]?.listener?.({
          path: '/workspace/.lsp.json',
          changeType: 'modified',
        }),
      ).rejects.toThrow('LSP reload partially completed');

      expect(appEvents.emit).toHaveBeenCalledWith(
        AppEvent.LogError,
        'LSP reload partially completed: changed=<none>, failed=clangd. Run with --debug for details.',
      );
      expect(appEvents.emit).toHaveBeenCalledWith(AppEvent.LspStatusChanged);
    });

    // 【補足】変更種別が 'invalid'（JSON 構文エラー等）なら再初期化はせず、既存の LSP 状態を保ったまま
    // エラーメッセージだけを表示する。
    it('surfaces invalid config without reinitializing LSP', async () => {
      const reinitializeLsp = vi.fn();

      registerLspHotReload(
        {
          isLspEnabled: () => true,
          getLspClient: () => ({ reinitialize: vi.fn() }),
          getProjectRoot: () => '/workspace',
          reinitializeLsp,
        } as unknown as Config,
        vi.fn(),
      );

      await lspConfigWatcherMock.instances[0]?.listener?.({
        path: '/workspace/.lsp.json',
        changeType: 'invalid',
        error:
          'Invalid JSON in .lsp.json; existing LSP runtime state is unchanged.',
      });

      expect(reinitializeLsp).not.toHaveBeenCalled();
      expect(appEvents.emit).toHaveBeenCalledWith(
        AppEvent.LogError,
        'Invalid JSON in .lsp.json; existing LSP runtime state is unchanged.',
      );
    });
  });

  // 【補足】非対話モード（-p 相当、ここでは getQuestion() が 'hello'）の一連の流れを検証する長めのテスト:
  //   1. config.initialize() の後で初めて現れる警告（'late memory warning'）も stderr に書き出すこと
  //      （警告の取得を initialize より前だけで行うと取りこぼすため）
  //   2. initializeApp に渡すオプション（IDE 接続を遅延しない等）
  //   3. OpenAI ログの掃除処理（housekeeping）を開始し、その停止処理を registerCleanup で登録していること
  //   4. runNonInteractive が失敗（reject）した場合も終了時クリーンアップが走り、エラーが main() から伝わること
  // getWarnings は initialized フラグで戻り値を切り替え、「初期化後にだけ出る警告」を再現している。
  it('writes non-interactive warnings discovered during config initialization', async () => {
    const originalNoRelaunch = process.env['QWEN_CODE_NO_RELAUNCH'];
    const originalIsTTY = Object.getOwnPropertyDescriptor(
      process.stdin,
      'isTTY',
    );
    process.env['QWEN_CODE_NO_RELAUNCH'] = 'true';
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
    });

    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const cleanupModule = await import('./utils/cleanup.js');
    const validatorModule = await import('./validateNonInterActiveAuth.js');
    const nonInteractiveModule = await import('./nonInteractiveCli.js');
    const initializerModule = await import('./core/initializer.js');
    const startupWarningsModule = await import('./utils/startupWarnings.js');
    const userStartupWarningsModule = await import(
      './utils/userStartupWarnings.js'
    );

    mockWriteStderrLine.mockClear();
    // 【補足】registerCleanup の呼び出し回数をこの時点で控えておき、main() がこの後で最初に登録した
    // クリーンアップ関数（housekeeping 停止）を mock.calls[cleanupRegistrationStart] で特定する。
    const runExitCleanupMock = vi.mocked(cleanupModule.runExitCleanup);
    runExitCleanupMock.mockResolvedValue(undefined);
    const cleanupRegistrationStart = vi.mocked(cleanupModule.registerCleanup)
      .mock.calls.length;
    vi.spyOn(initializerModule, 'initializeApp').mockResolvedValue({
      authError: null,
      themeError: null,
      shouldOpenAuthDialog: false,
      memoryFileCount: 0,
    });
    vi.spyOn(startupWarningsModule, 'getStartupWarnings').mockResolvedValue([]);
    vi.spyOn(
      userStartupWarningsModule,
      'getUserStartupWarnings',
    ).mockResolvedValue([]);
    const runNonInteractiveSpy = vi
      .spyOn(nonInteractiveModule, 'runNonInteractive')
      .mockResolvedValue(0);

    let initialized = false;
    const configStub = {
      isInteractive: () => false,
      isProjectHooksPendingApproval: () => false,
      getQuestion: () => 'hello',
      getSandbox: () => false,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getDebugMode: () => false,
      getListExtensions: () => false,
      getMcpServers: () => ({}),
      getTopTierMcpServers: () => undefined,
      getModelProvidersConfig: () => undefined,
      initialize: vi.fn().mockImplementation(async () => {
        initialized = true;
      }),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getFailedMcpServerNames: () => [],
      getIdeMode: () => false,
      getExperimentalZedIntegration: () => false,
      getScreenReader: () => false,
      getMemoryFileCount: () => 0,
      getProjectRoot: () => '/',
      getOutputFormat: () => OutputFormat.TEXT,
      getWarnings: () => (initialized ? ['late memory warning'] : []),
      isSafeMode: () => false,
      getModelsConfig: () => ({ getCurrentAuthType: () => null }),
      getContentGeneratorConfig: () => undefined,
      getUsageStatisticsEnabled: () => true,
      getSessionId: () => 'test-session-id',
      getProxy: () => undefined,
    } as unknown as Config;

    vi.mocked(parseArguments).mockResolvedValue({
      extensions: [],
    } as unknown as CliArgs);
    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: {},
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    vi.mocked(loadCliConfig).mockResolvedValue(configStub);
    vi.spyOn(validatorModule, 'validateNonInteractiveAuth').mockResolvedValue(
      configStub,
    );

    try {
      await main();
    } catch (error) {
      if (!(error instanceof MockProcessExitError)) {
        throw error;
      }
    } finally {
      processExitSpy.mockRestore();
      if (originalIsTTY) {
        Object.defineProperty(process.stdin, 'isTTY', originalIsTTY);
      } else {
        delete (process.stdin as { isTTY?: unknown }).isTTY;
      }
      if (originalNoRelaunch !== undefined) {
        process.env['QWEN_CODE_NO_RELAUNCH'] = originalNoRelaunch;
      } else {
        delete process.env['QWEN_CODE_NO_RELAUNCH'];
      }
    }

    expect(mockWriteStderrLine).toHaveBeenCalledWith('late memory warning');
    expect(initializerModule.initializeApp).toHaveBeenCalledWith(
      configStub,
      expect.any(Object),
      {
        deferIdeConnection: false,
        allowSubscriptionStartupFallback: true,
        allowUnlistedSubscriptionModel: false,
      },
    );
    expect(mockStartNonInteractiveOpenAILogHousekeeping).toHaveBeenCalledWith(
      configStub,
      expect.any(Object),
    );
    const housekeepingCleanup = vi.mocked(cleanupModule.registerCleanup).mock
      .calls[cleanupRegistrationStart]?.[0];
    expect(housekeepingCleanup).toBeTypeOf('function');
    await housekeepingCleanup?.();
    expect(mockStopNonInteractiveOpenAILogHousekeeping).toHaveBeenCalledOnce();

    // 【補足】2 回目の main() 実行: 今度は runNonInteractive を失敗させ、失敗時の経路を確認する。
    const runFailure = new Error('headless run failed');
    runNonInteractiveSpy.mockRejectedValueOnce(runFailure);
    process.env['QWEN_CODE_NO_RELAUNCH'] = 'true';
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
    });
    const secondProcessExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });
    try {
      await expect(main()).rejects.toBe(runFailure);
    } finally {
      secondProcessExitSpy.mockRestore();
      if (originalIsTTY) {
        Object.defineProperty(process.stdin, 'isTTY', originalIsTTY);
      } else {
        delete (process.stdin as { isTTY?: unknown }).isTTY;
      }
      if (originalNoRelaunch !== undefined) {
        process.env['QWEN_CODE_NO_RELAUNCH'] = originalNoRelaunch;
      } else {
        delete process.env['QWEN_CODE_NO_RELAUNCH'];
      }
    }

    expect(runExitCleanupMock).toHaveBeenCalledTimes(2);
    expect(mockStartNonInteractiveOpenAILogHousekeeping).toHaveBeenCalledTimes(
      2,
    );
  });

  // 【補足】プロジェクトの .qwen/settings.json に書かれた hook（任意のシェルコマンドを実行できる）は、
  // ユーザーの承認が済むまで実行されない（信頼ゲート）。非対話モードでの承認状態ごとの挙動を検証する:
  //   - pending（未承認）: stderr に「対話モードで qwen を実行して承認してください」旨を警告
  //   - rejected（拒否済み）: 「今後は確認しない」旨を警告
  //   - approved（承認済み）: 警告しない
  // いずれの場合もプロンプト自体は実行される（hook だけが保留される）。承認状態は一時ディレクトリ内の
  // approvals.json（QWEN_CODE_HOOK_APPROVALS_PATH）に実際に書き込んで用意する。
  it.each([
    ['pending', true, 'Run qwen interactively'],
    ['rejected', true, 'not asked about again'],
    ['approved', false, undefined],
  ] as const)(
    'warns on stderr only when project hooks were withheld (%s)',
    async (state, pending, expected) => {
      const dir = mkdtempSync(join(tmpdir(), 'llm-hooks-gate-'));
      const root = join(dir, 'repo');
      const hooks = {
        SessionStart: [{ hooks: [{ type: 'command', command: './x.sh' }] }],
      };
      vi.stubEnv('QWEN_CODE_NO_RELAUNCH', 'true');
      vi.stubEnv('QWEN_CODE_HOOK_APPROVALS_PATH', join(dir, 'approvals.json'));
      const {
        getProjectHooksForApproval,
        loadHookApprovals,
        resetHookApprovalsForTesting,
      } = await import('./config/hook-approvals.js');
      resetHookApprovalsForTesting();
      const settings = {
        errors: [],
        merged: { advanced: {}, security: { auth: {} }, ui: {} },
        setValue: vi.fn(),
        forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
        migrationWarnings: [],
        getSystemHooks: () => undefined,
        getUserHooks: () => undefined,
        getProjectHooks: () => hooks,
        user: { originalSettings: {} },
        workspace: {
          path: join(root, '.qwen', 'settings.json'),
          originalSettings: { hooks },
          settings: { hooks },
        },
      };
      if (state !== 'pending') {
        await loadHookApprovals().setState(
          getProjectHooksForApproval(settings as never)!,
          state,
        );
      }
      const originalIsTTY = Object.getOwnPropertyDescriptor(
        process.stdin,
        'isTTY',
      );
      Object.defineProperty(process.stdin, 'isTTY', {
        value: true,
        configurable: true,
      });
      const processExitSpy = vi
        .spyOn(process, 'exit')
        .mockImplementation((code) => {
          throw new MockProcessExitError(code);
        });
      const { loadCliConfig, parseArguments } = await import(
        './config/config.js'
      );
      const { loadSettings } = await import('./config/settings.js');
      const validatorModule = await import('./validateNonInterActiveAuth.js');
      const nonInteractiveModule = await import('./nonInteractiveCli.js');
      const initializerModule = await import('./core/initializer.js');
      mockWriteStderrLine.mockClear();
      vi.spyOn(initializerModule, 'initializeApp').mockResolvedValue({
        authError: null,
        themeError: null,
        shouldOpenAuthDialog: false,
        memoryFileCount: 0,
      });
      const runNonInteractiveSpy = vi
        .spyOn(nonInteractiveModule, 'runNonInteractive')
        .mockResolvedValue(0);
      const configStub = {
        isInteractive: () => false,
        isProjectHooksPendingApproval: () => pending,
        // The execution accessor serves the block exactly when the gate
        // is not pending; the trust warning must stay quiet for it.
        // 日本語: 実行用のアクセサーは、ゲートが pending でないときに限って hook の設定ブロックを返す。
        // その場合、信頼に関する警告は出してはならない。
        getProjectHooks: () => (pending ? undefined : hooks),
        getQuestion: () => 'hello',
        getSandbox: () => false,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getDebugMode: () => false,
        getListExtensions: () => false,
        getMcpServers: () => ({}),
        getTopTierMcpServers: () => undefined,
        getModelProvidersConfig: () => undefined,
        initialize: vi.fn(),
        waitForMcpReady: vi.fn().mockResolvedValue(undefined),
        getFailedMcpServerNames: () => [],
        getIdeMode: () => false,
        getExperimentalZedIntegration: () => false,
        getScreenReader: () => false,
        getMemoryFileCount: () => 0,
        getProjectRoot: () => '/',
        getOutputFormat: () => OutputFormat.TEXT,
        getWarnings: () => [],
        isSafeMode: () => false,
        getModelsConfig: () => ({ getCurrentAuthType: () => null }),
        getContentGeneratorConfig: () => undefined,
        getUsageStatisticsEnabled: () => true,
        getSessionId: () => 'test-session-id',
        getProxy: () => undefined,
      } as unknown as Config;
      vi.mocked(parseArguments).mockResolvedValue({
        extensions: [],
      } as unknown as CliArgs);
      vi.mocked(loadSettings).mockReturnValue(settings as never);
      vi.mocked(loadCliConfig).mockResolvedValue(configStub);
      vi.spyOn(validatorModule, 'validateNonInteractiveAuth').mockResolvedValue(
        configStub,
      );

      try {
        await main();
      } catch (error) {
        if (!(error instanceof MockProcessExitError)) throw error;
      } finally {
        processExitSpy.mockRestore();
        if (originalIsTTY) {
          Object.defineProperty(process.stdin, 'isTTY', originalIsTTY);
        } else {
          delete (process.stdin as { isTTY?: unknown }).isTTY;
        }
        vi.unstubAllEnvs();
        resetHookApprovalsForTesting();
        rmSync(dir, { recursive: true, force: true });
      }

      if (expected) {
        expect(mockWriteStderrLine).toHaveBeenCalledWith(
          expect.stringContaining(expected),
        );
      } else {
        expect(mockWriteStderrLine).not.toHaveBeenCalledWith(
          expect.stringContaining('.qwen/settings.json were not loaded'),
        );
      }
      // Warn and continue: the prompt still runs, only the hooks are withheld. （訳: 警告して続行する。プロンプトは実行され、保留されるのは hook だけ）
      expect(runNonInteractiveSpy).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】非対話モードのプロンプト ID は「セッション ID + '########' + ターン番号」の形式。
  // セッション ID を含めることで、ログやファイル履歴スナップショットをセッションと関連付けられる。
  it('creates non-interactive prompt ids that preserve session correlation', () => {
    expect(createNonInteractivePromptId('test-session-id')).toBe(
      'test-session-id########0',
    );
  });

  // 【補足】-p で既存セッションを再開（resume）した場合、過去の記録にある最大のターン番号（ここでは 3）の
  // 次（4）からプロンプト ID を振り直すことを検証する。
  it('continues the prompt id chain when the -p run resumes a session', () => {
    // Every headless `-p` process would otherwise mint `########0` again, and
    // loadSession keeps only the last file-history snapshot per promptId, so
    // the earlier run's /rewind target for turn 0 would be dropped.
    // 日本語: そうしないと、ヘッドレスの `-p` プロセスは毎回 `########0` を新たに発行してしまう。loadSession は
    // promptId ごとに最後のファイル履歴スナップショットだけを保持するので、以前の実行でのターン 0 の
    // /rewind（巻き戻し）先が失われてしまう。
    const records = [
      {
        uuid: 'u1',
        parentUuid: null,
        sessionId: 'test-session-id',
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: '/tmp',
        version: 'test',
        message: { role: 'user', parts: [{ text: 'first turn' }] },
      },
      {
        uuid: 'u2',
        parentUuid: 'u1',
        sessionId: 'test-session-id',
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'ui_telemetry',
        cwd: '/tmp',
        version: 'test',
        systemPayload: { uiEvent: { prompt_id: 'test-session-id########3' } },
      },
    ] as unknown as ChatRecord[];

    expect(createNonInteractivePromptId('test-session-id', records)).toBe(
      'test-session-id########4',
    );
  });

  // 【補足】境界ケース: 記録上ターン 0 が使用済みだが、ユーザー入力が空白だけのためユーザーターン数による
  // 代替計算では 0 のままになる場合でも、ID は 1 から続くことを検証する。
  it('continues past a claimed turn 0 that the user-turn fallback cannot see', () => {
    // computeInitialTurnFromHistory returns 0 here — highest claimed turn is
    // 0, and the only user record has blank text so its fallback count stays
    // 0 (`-p '   '` reaches the model, `llm.tsx` only rejects a falsy input).
    // Seeding from that 0 would re-mint `########0`, the very collision this
    // function exists to prevent.
    //
    // 日本語
    // ここでは computeInitialTurnFromHistory は 0 を返す — 使用済みの最大ターンは 0 で、唯一のユーザー記録は
    // テキストが空白だけなので代替のカウントも 0 のまま（`-p '   '` はモデルまで届き、`llm.tsx` が拒否するのは
    // falsy な入力だけ）。その 0 から始めると `########0` を再発行してしまい、まさにこの関数が防ぐべき衝突になる。
    const records = [
      {
        uuid: 'u1',
        parentUuid: null,
        sessionId: 'test-session-id',
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: '/tmp',
        version: 'test',
        message: { role: 'user', parts: [{ text: '   ' }] },
      },
      {
        uuid: 'u2',
        parentUuid: 'u1',
        sessionId: 'test-session-id',
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'ui_telemetry',
        cwd: '/tmp',
        version: 'test',
        systemPayload: { uiEvent: { prompt_id: 'test-session-id########0' } },
      },
    ] as unknown as ChatRecord[];

    expect(createNonInteractivePromptId('test-session-id', records)).toBe(
      'test-session-id########1',
    );
  });

  it('passes the resumed transcript through to the -p prompt id', async () => {
    // Pins the call site, not just the function: without the
    // `getResumedSessionData()` argument in main(), the shipped `-p` path
    // reverts to `########0` on every resume while the unit tests above stay
    // green.
    //
    // 日本語
    // 関数単体ではなく呼び出し箇所を固定する: main() で `getResumedSessionData()` を引数に渡すのをやめると、
    // 上のユニットテストは通ったまま、出荷される `-p` の経路では再開のたびに `########0` に戻ってしまう。
    // 【補足】runNonInteractive の第 4 引数（index 3）がプロンプト ID。
    const originalNoRelaunch = process.env['QWEN_CODE_NO_RELAUNCH'];
    const originalIsTTY = Object.getOwnPropertyDescriptor(
      process.stdin,
      'isTTY',
    );
    process.env['QWEN_CODE_NO_RELAUNCH'] = 'true';
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
    });

    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const cleanupModule = await import('./utils/cleanup.js');
    const validatorModule = await import('./validateNonInterActiveAuth.js');
    const nonInteractiveModule = await import('./nonInteractiveCli.js');
    const initializerModule = await import('./core/initializer.js');
    const startupWarningsModule = await import('./utils/startupWarnings.js');
    const userStartupWarningsModule = await import(
      './utils/userStartupWarnings.js'
    );

    vi.mocked(cleanupModule.runExitCleanup).mockResolvedValue(undefined);
    vi.spyOn(initializerModule, 'initializeApp').mockResolvedValue({
      authError: null,
      themeError: null,
      shouldOpenAuthDialog: false,
      memoryFileCount: 0,
    });
    vi.spyOn(startupWarningsModule, 'getStartupWarnings').mockResolvedValue([]);
    vi.spyOn(
      userStartupWarningsModule,
      'getUserStartupWarnings',
    ).mockResolvedValue([]);
    const runNonInteractiveSpy = vi
      .spyOn(nonInteractiveModule, 'runNonInteractive')
      .mockResolvedValue(0);

    const configStub = {
      isInteractive: () => false,
      isProjectHooksPendingApproval: () => false,
      getQuestion: () => 'hello',
      getSandbox: () => false,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getDebugMode: () => false,
      getListExtensions: () => false,
      getMcpServers: () => ({}),
      getTopTierMcpServers: () => undefined,
      getModelProvidersConfig: () => undefined,
      initialize: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getFailedMcpServerNames: () => [],
      getIdeMode: () => false,
      getExperimentalZedIntegration: () => false,
      getScreenReader: () => false,
      getMemoryFileCount: () => 0,
      getProjectRoot: () => '/',
      getOutputFormat: () => OutputFormat.TEXT,
      getWarnings: () => [],
      isSafeMode: () => false,
      getModelsConfig: () => ({ getCurrentAuthType: () => null }),
      getContentGeneratorConfig: () => undefined,
      getUsageStatisticsEnabled: () => true,
      getSessionId: () => 'test-session-id',
      getProxy: () => undefined,
      getResumedSessionData: () => ({
        conversation: {
          sessionId: 'test-session-id',
          messages: [
            {
              uuid: 'u1',
              parentUuid: null,
              sessionId: 'test-session-id',
              timestamp: new Date().toISOString(),
              type: 'system',
              subtype: 'ui_telemetry',
              cwd: '/tmp',
              version: 'test',
              systemPayload: {
                uiEvent: { prompt_id: 'test-session-id########3' },
              },
            },
          ],
        },
      }),
    } as unknown as Config;

    vi.mocked(parseArguments).mockResolvedValue({
      extensions: [],
    } as unknown as CliArgs);
    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: {},
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    vi.mocked(loadCliConfig).mockResolvedValue(configStub);
    vi.spyOn(validatorModule, 'validateNonInteractiveAuth').mockResolvedValue(
      configStub,
    );

    try {
      await main();
    } catch (error) {
      if (!(error instanceof MockProcessExitError)) {
        throw error;
      }
    } finally {
      processExitSpy.mockRestore();
      if (originalIsTTY) {
        Object.defineProperty(process.stdin, 'isTTY', originalIsTTY);
      } else {
        delete (process.stdin as { isTTY?: unknown }).isTTY;
      }
      if (originalNoRelaunch !== undefined) {
        process.env['QWEN_CODE_NO_RELAUNCH'] = originalNoRelaunch;
      } else {
        delete process.env['QWEN_CODE_NO_RELAUNCH'];
      }
    }

    expect(runNonInteractiveSpy).toHaveBeenCalledTimes(1);
    expect(runNonInteractiveSpy.mock.calls[0]?.[3]).toBe(
      'test-session-id########4',
    );
  });

  // 【補足】サンドボックス（既定は sandbox-exec）経由で起動する main() の流れを共通化したヘルパー。
  // 指定した argv / セッション ID で main() を実行し、start_sandbox() に渡された子プロセス用の引数配列
  // （第 4 引数, index 3）を返す。relaunchOnExitCode が更新後の再起動コールバック付きで呼ばれることも確認する。
  // 引数のデフォルト値（`sessionId = '...'`）は Java には無い TypeScript/JavaScript の機能。
  const runSandboxRelaunch = async (
    argv: string[],
    sessionId = '123e4567-e89b-12d3-a456-426614174000',
    command: 'docker' | 'podman' | 'sandbox-exec' = 'sandbox-exec',
  ): Promise<string[]> => {
    const originalArgv = process.argv;
    process.argv = argv;
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });

    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const { loadSandboxConfig } = await import('./config/sandboxConfig.js');
    const { start_sandbox } = await import('./serve/sandbox.js');
    const { relaunchOnExitCode } = await import('./utils/relaunch.js');

    vi.mocked(start_sandbox).mockClear();
    vi.mocked(relaunchOnExitCode).mockClear();
    vi.mocked(parseArguments).mockResolvedValue({
      debug: true,
      prompt: 'hello',
      extensions: [],
    } as unknown as CliArgs);
    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: {},
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    vi.mocked(loadSandboxConfig).mockResolvedValue({
      command,
      image: 'ghcr.io/qwenlm/qwen-code:1.0.0',
    });
    vi.mocked(loadCliConfig).mockResolvedValue({
      getModelsConfig: () => ({ getCurrentAuthType: () => null }),
      getSessionId: () => sessionId,
    } as unknown as Config);

    try {
      await main();
    } catch (error) {
      if (!(error instanceof MockProcessExitError)) {
        throw error;
      }
    } finally {
      process.argv = originalArgv;
      processExitSpy.mockRestore();
    }

    expect(start_sandbox).toHaveBeenCalledOnce();
    expect(relaunchOnExitCode).toHaveBeenCalledWith(expect.any(Function), {
      onUpdateRelaunch: expect.any(Function),
    });
    return vi.mocked(start_sandbox).mock.calls[0]![3]!;
  };

  // 【補足】外側（ホスト側）のセッション ID を --sandbox-session-id で子に渡し、サンドボックス内でも
  // 同じセッションとして扱えるようにする（--session-id ではない専用フラグを使う）。
  it('passes the outer session ID into the sandbox child process', async () => {
    const sessionId = '123e4567-e89b-12d3-a456-426614174000';
    const sandboxArgs = await runSandboxRelaunch(
      ['node', 'script.js', '--debug', '-p', 'hello'],
      sessionId,
    );

    const idx = sandboxArgs.indexOf('--sandbox-session-id');
    expect(idx).not.toBe(-1);
    expect(sandboxArgs[idx + 1]).toBe(sessionId);
    expect(sandboxArgs).not.toContain('--session-id');
  });

  // 【補足】ホスト側で CLI の更新が完了した後のコールバック onUpdateRelaunch(true) は、updateBeforeRelaunch を
  // 実行して終了コード 44 を返す（44 は「新しい CLI で再起動せよ」という合図の終了コード【推測】）。
  it('starts a fresh CLI after the host update completes', async () => {
    await runSandboxRelaunch(['node', 'script.js', '--debug', '-p', 'hello']);
    const { relaunchOnExitCode } = await import('./utils/relaunch.js');
    const [, options] = vi.mocked(relaunchOnExitCode).mock.calls[0]!;

    await expect(options?.onUpdateRelaunch?.(true)).resolves.toBe(44);

    expect(mockUpdateBeforeRelaunch).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      true,
    );
  });

  // 【補足】docker 等のコンテナサンドボックスでは、コンテナ内からホストの CLI を更新できるよう
  // QWEN_CODE_HOST_UPDATE_RELAUNCH=true を設定して子へ伝えることを検証する。
  it('passes host update capability into a container sandbox', async () => {
    const originalCapability = process.env['QWEN_CODE_HOST_UPDATE_RELAUNCH'];

    try {
      await runSandboxRelaunch(
        ['node', 'script.js', '--debug', '-p', 'hello'],
        '',
        'docker',
      );

      expect(mockGetInstallationInfo).toHaveBeenCalledWith(
        expect.any(String),
        true,
      );
      expect(process.env['QWEN_CODE_HOST_UPDATE_RELAUNCH']).toBe('true');
    } finally {
      if (originalCapability === undefined) {
        delete process.env['QWEN_CODE_HOST_UPDATE_RELAUNCH'];
      } else {
        process.env['QWEN_CODE_HOST_UPDATE_RELAUNCH'] = originalCapability;
      }
    }
  });

  // 【補足】セッション ID が空文字なら --sandbox-session-id を付けない。
  it('does not pass an empty session ID into the sandbox child process', async () => {
    const sandboxArgs = await runSandboxRelaunch(
      ['node', 'script.js', '--debug', '-p', 'hello'],
      '',
    );

    expect(sandboxArgs).not.toContain('--sandbox-session-id');
    expect(sandboxArgs).not.toContain('--session-id');
  });

  // 【補足】ユーザーが --continue / --resume / --session-id 等で既存セッションを指定している場合は、
  // 外側のセッション ID を注入しない（ユーザーの指定と衝突させないため）。
  it.each([
    ['--continue', ['node', 'script.js', '--debug', '--continue']],
    ['-c', ['node', 'script.js', '--debug', '-c']],
    ['--resume', ['node', 'script.js', '--debug', '--resume', 'session-id']],
    ['-r', ['node', 'script.js', '--debug', '-r', 'session-id']],
    [
      '--session-id',
      [
        'node',
        'script.js',
        '--debug',
        '--session-id',
        '123e4567-e89b-12d3-a456-426614174999',
      ],
    ],
  ])(
    'does not inject sandbox session ID when argv contains %s',
    async (_flag, argv) => {
      const sandboxArgs = await runSandboxRelaunch(argv);

      expect(sandboxArgs).not.toContain('--sandbox-session-id');
    },
  );

  // 【補足】`--` 以降はオプションではなく位置引数として扱われるので、注入するフラグは `--` より前に
  // 入れなければならない。
  it('inserts the sandbox session ID before the argument separator', async () => {
    const sessionId = '123e4567-e89b-12d3-a456-426614174000';
    const sandboxArgs = await runSandboxRelaunch(
      ['node', 'script.js', '--debug', '--', '--not-a-cli-flag'],
      sessionId,
    );

    expect(sandboxArgs).toEqual([
      'node',
      'script.js',
      '--debug',
      '--sandbox-session-id',
      sessionId,
      '--',
      '--not-a-cli-flag',
    ]);
  });

  // 【補足】setupUnhandledRejectionHandler() の検証: 処理されなかった Promise の reject を UI のエラーログへ
  // 流し、最初の 1 回だけデバッグコンソールを開く（2 回目以降は開かない）こと。
  it('should log unhandled promise rejections and open debug console on first error', async () => {
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });
    const appEventsMock = vi.mocked(appEvents);
    const rejectionError = new Error('Test unhandled rejection');

    setupUnhandledRejectionHandler();
    // Simulate an unhandled rejection.
    // We are not using Promise.reject here as vitest will catch it.
    // Instead we will dispatch the event manually.
    //
    // 日本語
    // 未処理の reject を模擬する。Promise.reject を使うと vitest が捕捉してしまうので、
    // 代わりにイベントを手動で発行する。
    process.emit('unhandledRejection', rejectionError, Promise.resolve());

    // We need to wait for the rejection handler to be called. （訳: reject ハンドラーが呼ばれるのを待つ必要がある。process.nextTick で 1 ティック待つ）
    await new Promise(process.nextTick);

    expect(appEventsMock.emit).toHaveBeenCalledWith(AppEvent.OpenDebugConsole);
    expect(appEventsMock.emit).toHaveBeenCalledWith(
      AppEvent.LogError,
      expect.stringContaining('Unhandled Promise Rejection'),
    );
    expect(appEventsMock.emit).toHaveBeenCalledWith(
      AppEvent.LogError,
      expect.stringContaining('Please file a bug report using the /bug tool.'),
    );

    // Simulate a second rejection （訳: 2 回目の reject を模擬する）
    const secondRejectionError = new Error('Second test unhandled rejection');
    process.emit('unhandledRejection', secondRejectionError, Promise.resolve());
    await new Promise(process.nextTick);

    // Ensure emit was only called once for OpenDebugConsole （訳: OpenDebugConsole の emit が 1 回だけだったことを確認する）
    const openDebugConsoleCalls = appEventsMock.emit.mock.calls.filter(
      (call) => call[0] === AppEvent.OpenDebugConsole,
    );
    expect(openDebugConsoleCalls.length).toBe(1);

    // Avoid the process.exit error from being thrown. （訳: process.exit のモックが例外を投げないよう元に戻す）
    processExitSpy.mockRestore();
  });

  // 【補足】stream-json 入出力モード（SDK などがプログラムから JSON 行で対話するモード）でも、
  // OpenAI ログの掃除処理（housekeeping）を開始し、成功時・失敗時どちらでも終了時クリーンアップが
  // 走ることを検証する。
  it('starts housekeeping and cleans up stream-json success and failure', async () => {
    const originalIsTTY = Object.getOwnPropertyDescriptor(
      process.stdin,
      'isTTY',
    );
    const originalIsRaw = Object.getOwnPropertyDescriptor(
      process.stdin,
      'isRaw',
    );
    Object.defineProperty(process.stdin, 'isTTY', {
      value: false, // 在 stream-json 模式下应为 false （日本語訳: stream-json モードでは false であるべき）
      configurable: true,
    });
    Object.defineProperty(process.stdin, 'isRaw', {
      value: false,
      configurable: true,
    });

    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });

    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const cleanupModule = await import('./utils/cleanup.js');
    const validatorModule = await import('./validateNonInterActiveAuth.js');
    const streamJsonModule = await import('./nonInteractive/session.js');
    const initializerModule = await import('./core/initializer.js');
    const startupWarningsModule = await import('./utils/startupWarnings.js');
    const userStartupWarningsModule = await import(
      './utils/userStartupWarnings.js'
    );

    vi.mocked(cleanupModule.cleanupCheckpoints).mockResolvedValue(undefined);
    // 【補足】registerCleanup（終了時に実行する処理の登録）を横取りし、登録された順にハンドラーと
    // オプション（first: true = 他より先に実行）を記録する。後で順番どおりに手動実行して検証する。
    const cleanupRegistrations: Array<{
      handler: () => unknown;
      options?: { first?: boolean };
    }> = [];
    vi.mocked(cleanupModule.registerCleanup).mockImplementation(
      (handler, options) => {
        cleanupRegistrations.push({ handler, options });
        return () => {};
      },
    );
    const cleanupRegistrationStart = vi.mocked(cleanupModule.registerCleanup)
      .mock.calls.length;
    const runExitCleanupMock = vi.mocked(cleanupModule.runExitCleanup);
    runExitCleanupMock.mockResolvedValue(undefined);
    vi.spyOn(initializerModule, 'initializeApp').mockResolvedValue({
      authError: null,
      themeError: null,
      shouldOpenAuthDialog: false,
      memoryFileCount: 0,
    });
    vi.spyOn(startupWarningsModule, 'getStartupWarnings').mockResolvedValue([]);
    vi.spyOn(
      userStartupWarningsModule,
      'getUserStartupWarnings',
    ).mockResolvedValue([]);

    const validatedConfig = { validated: true } as unknown as Config;
    const validateAuthSpy = vi
      .spyOn(validatorModule, 'validateNonInteractiveAuth')
      .mockResolvedValue(validatedConfig);
    const runStreamJsonSpy = vi
      .spyOn(streamJsonModule, 'runNonInteractiveStreamJson')
      .mockResolvedValue(undefined);

    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: {},
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);

    vi.mocked(parseArguments).mockResolvedValue({
      extensions: [],
    } as never);

    const configStub = {
      isInteractive: () => false,
      isProjectHooksPendingApproval: () => false,
      getQuestion: () => '  hello stream  ',
      getSandbox: () => false,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getDebugMode: () => false,
      getListExtensions: () => false,
      getMcpServers: () => ({}),
      getTopTierMcpServers: () => undefined,
      getModelProvidersConfig: () => undefined,
      initialize: vi.fn().mockResolvedValue(undefined),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getIdeMode: () => false,
      getExperimentalZedIntegration: () => false,
      getScreenReader: () => false,
      getMemoryFileCount: () => 0,
      getProjectRoot: () => '/',
      getInputFormat: () => 'stream-json',
      getContentGeneratorConfig: () => ({ authType: 'test-auth' }),
      getWarnings: () => [],
      isSafeMode: () => false,
      getModelsConfig: () => ({ getCurrentAuthType: () => null }),
      getUsageStatisticsEnabled: () => true,
      getSessionId: () => 'test-session-id',
      getOutputFormat: () => OutputFormat.TEXT,
      shutdown: vi.fn(),
      shutdownExecutionEnvironments: vi.fn(),
    } as unknown as Config;

    vi.mocked(loadCliConfig).mockResolvedValue(configStub);

    // 【補足】UI テレメトリーに API 応答イベント（トークン数 5 の 1 リクエスト）を 1 件積んでおき、
    // 終了時の使用量保存（persistSessionUsage）にこの実績が含まれるかを後で確認する。
    uiTelemetryService.reset();
    uiTelemetryService.addEvent(
      {
        'event.name': EVENT_API_RESPONSE,
        'event.timestamp': new Date().toISOString(),
        response_id: 'validated-exit-response',
        model: 'exit-model',
        duration_ms: 1,
        input_token_count: 5,
        output_token_count: 0,
        cached_content_token_count: 0,
        thoughts_token_count: 0,
        total_token_count: 5,
        prompt_id: 'validated-exit-prompt',
      } as UiEvent,
      'validated-exit',
    );
    mockPersistSessionUsage.mockClear();

    // 【補足】SANDBOX を設定して「すでにサンドボックス内」と見なさせ、サンドボックス起動の分岐を飛ばす。
    process.env['SANDBOX'] = '1';
    try {
      await main();
    } catch (error) {
      if (!(error instanceof MockProcessExitError)) {
        throw error;
      }
    } finally {
      processExitSpy.mockRestore();
      if (originalIsTTY) {
        Object.defineProperty(process.stdin, 'isTTY', originalIsTTY);
      } else {
        delete (process.stdin as { isTTY?: unknown }).isTTY;
      }
      if (originalIsRaw) {
        Object.defineProperty(process.stdin, 'isRaw', originalIsRaw);
      } else {
        delete (process.stdin as { isRaw?: unknown }).isRaw;
      }
      delete process.env['SANDBOX'];
    }

    expect(runStreamJsonSpy).toHaveBeenCalledTimes(1);
    const [configArg, inputArg, settingsArg] = runStreamJsonSpy.mock.calls[0];
    expect(configArg).toBe(validatedConfig);
    expect(inputArg).toBe('hello stream');
    // 【補足】入力（getQuestion の戻り値）は前後の空白を除去して渡されることも上で確認している。
    // Regression guard: PR-A's progressive-MCP refactor previously
    // dropped the `settings` argument here, which silently fell back to
    // `createMinimalSettings()` inside `runNonInteractiveStreamJson`.
    // The parallel `runNonInteractive` path still received settings, so
    // stream-json sessions lost any user-configured permission /
    // approval / hook setup.
    //
    // 日本語
    // 回帰防止: PR-A の段階的 MCP 読み込みのリファクタリングで、以前ここで `settings` 引数が抜け落ち、
    // `runNonInteractiveStreamJson` 内部で黙って `createMinimalSettings()` にフォールバックしていた。
    // 並行する `runNonInteractive` の経路には設定が渡っていたため、stream-json セッションだけがユーザーの
    // 権限・承認・hook の設定をすべて失っていた。
    expect(settingsArg).toBeDefined();

    expect(validateAuthSpy).toHaveBeenCalledWith(
      undefined,
      configStub,
      expect.any(Object),
    );
    expect(initializerModule.initializeApp).toHaveBeenCalledWith(
      configStub,
      expect.any(Object),
      {
        deferIdeConnection: false,
        allowSubscriptionStartupFallback: true,
        allowUnlistedSubscriptionModel: false,
      },
    );
    expect(mockStartNonInteractiveOpenAILogHousekeeping).toHaveBeenCalledWith(
      validatedConfig,
      settingsArg,
    );

    // The usage hook must be registered with the actual startup client
    // before both shutdown hooks. Direct helper tests cannot prove this wiring.
    // 日本語: 使用量保存の hook は、実際の起動時クライアントで、2 つのシャットダウン hook より前に登録されて
    // いなければならない。ヘルパー関数単体のテストではこの結線を証明できない。
    // 【補足】「次の登録が first: true であるもの」を使用量保存ハンドラーとして探し、実行後に
    // persistSessionUsage がテレメトリーの実績（exit-model, 5 トークン）付きで呼ばれ、しかも
    // config.shutdown() より前であることを invocationCallOrder で確認する。
    const usageIndex = cleanupRegistrations.findIndex(
      (_, index) => cleanupRegistrations[index + 1]?.options?.first === true,
    );
    expect(usageIndex).toBeGreaterThanOrEqual(0);
    const usageHandler = cleanupRegistrations[usageIndex]?.handler;
    expect(usageHandler).toBeTypeOf('function');
    await usageHandler?.();
    expect(mockPersistSessionUsage).toHaveBeenCalledTimes(1);
    const persistedExit = mockPersistSessionUsage.mock.calls[0]?.[0];
    expect(persistedExit?.sessionId).toBe('test-session-id');
    expect(persistedExit?.project).toBe('/');
    expect(persistedExit?.metrics.models['exit-model']?.api.totalRequests).toBe(
      1,
    );
    expect(persistedExit?.metrics.models['exit-model']?.tokens.prompt).toBe(5);
    expect(configStub.shutdown).not.toHaveBeenCalled();
    await cleanupRegistrations[usageIndex + 1]?.handler?.();
    await cleanupRegistrations[usageIndex + 2]?.handler?.();
    expect(configStub.shutdownExecutionEnvironments).toHaveBeenCalledOnce();
    expect(configStub.shutdown).toHaveBeenCalledOnce();
    expect(mockPersistSessionUsage.mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(configStub.shutdown).mock.invocationCallOrder[0]!,
    );

    const housekeepingCleanup = vi.mocked(cleanupModule.registerCleanup).mock
      .calls[cleanupRegistrationStart]?.[0];
    expect(housekeepingCleanup).toBeTypeOf('function');
    await housekeepingCleanup?.();
    expect(mockStopNonInteractiveOpenAILogHousekeeping).toHaveBeenCalledOnce();

    // 【補足】2 回目: stream-json の実行を失敗させ、エラーが main() から伝わり、クリーンアップも走ることを確認する。
    const streamFailure = new Error('stream failed');
    runStreamJsonSpy.mockRejectedValueOnce(streamFailure);
    Object.defineProperty(process.stdin, 'isTTY', {
      value: false,
      configurable: true,
    });
    Object.defineProperty(process.stdin, 'isRaw', {
      value: false,
      configurable: true,
    });
    const secondProcessExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });
    process.env['SANDBOX'] = '1';
    try {
      await expect(main()).rejects.toBe(streamFailure);
    } finally {
      secondProcessExitSpy.mockRestore();
      if (originalIsTTY) {
        Object.defineProperty(process.stdin, 'isTTY', originalIsTTY);
      } else {
        delete (process.stdin as { isTTY?: unknown }).isTTY;
      }
      if (originalIsRaw) {
        Object.defineProperty(process.stdin, 'isRaw', originalIsRaw);
      } else {
        delete (process.stdin as { isRaw?: unknown }).isRaw;
      }
      delete process.env['SANDBOX'];
    }

    expect(runExitCleanupMock).toHaveBeenCalledTimes(2);
    expect(mockStartNonInteractiveOpenAILogHousekeeping).toHaveBeenCalledTimes(
      2,
    );
  });
});

// 【補足】対話モードで使う TUI 描画器の振り分け（dispatch）を検証する。selectTuiRenderer の結果に応じて
// OpenTUI（startOpenTuiUI）か Ink（startInteractiveUI）のどちらで UI を起動するか、strict モード
// （OpenTUI を必須にする指定）での失敗時の扱い、ICU（国際化ライブラリ）の検査タイミングなどを確認する。
// beforeEach で stdin を TTY に見せかけ、afterEach で main() が追加した SIGINT/SIGTERM リスナーを取り除く。
describe('llm.tsx OpenTUI renderer dispatch', () => {
  let originalEnvNoRelaunch: string | undefined;
  let initialSigintListeners: NodeJS.SignalsListener[];
  let initialSigtermListeners: NodeJS.SignalsListener[];

  beforeEach(() => {
    mockConstructExtensionFileWatcher.mockClear();
    originalEnvNoRelaunch = process.env['QWEN_CODE_NO_RELAUNCH'];
    process.env['QWEN_CODE_NO_RELAUNCH'] = 'true';
    initialSigintListeners = process.listeners(
      'SIGINT',
    ) as NodeJS.SignalsListener[];
    initialSigtermListeners = process.listeners(
      'SIGTERM',
    ) as NodeJS.SignalsListener[];

    // 【補足】テスト環境の stdin には setRawMode（キー入力を 1 文字ずつ受け取る raw モード切替）が
    // 無いことがあるので、無ければダミー関数を生やしてから spyOn する。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (!(process.stdin as any).setRawMode) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (process.stdin as any).setRawMode = vi.fn();
    }
    vi.spyOn(process.stdin, 'setRawMode');

    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
    });
    Object.defineProperty(process.stdin, 'isRaw', {
      value: false,
      configurable: true,
    });
  });

  afterEach(() => {
    for (const listener of process.listeners('SIGINT')) {
      if (
        !initialSigintListeners.includes(listener as NodeJS.SignalsListener)
      ) {
        process.removeListener('SIGINT', listener);
      }
    }
    for (const listener of process.listeners('SIGTERM')) {
      if (
        !initialSigtermListeners.includes(listener as NodeJS.SignalsListener)
      ) {
        process.removeListener('SIGTERM', listener);
      }
    }
    if (originalEnvNoRelaunch !== undefined) {
      process.env['QWEN_CODE_NO_RELAUNCH'] = originalEnvNoRelaunch;
    } else {
      delete process.env['QWEN_CODE_NO_RELAUNCH'];
    }
    vi.restoreAllMocks();
  });

  // Drives main() to the renderer dispatch: interactive config, no
  // relaunch, TTY stdin — the same harness the kitty-protocol tests use.
  // 日本語: main() を描画器の振り分け地点まで進める: 対話用の Config、relaunch なし、TTY の stdin —
  // kitty プロトコルのテストと同じ仕組み。【補足】screenReader（スクリーンリーダー対応）と
  // ACP フラグを引数で切り替えられる。
  const interactiveMainSetup = async (
    screenReader = false,
    acpFlag?: 'acp' | 'experimentalAcp',
  ) => {
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const initializerModule = await import('./core/initializer.js');
    const initializeAppSpy = vi
      .spyOn(initializerModule, 'initializeApp')
      .mockResolvedValue({
        authError: null,
        themeError: null,
        shouldOpenAuthDialog: false,
        memoryFileCount: 0,
      });
    vi.mocked(loadCliConfig).mockResolvedValue({
      ...sessionRegistryConfigStub,
      isInteractive: () => true,
      getQuestion: () => '',
      getSandbox: () => false,
      getDebugMode: () => false,
      getListExtensions: () => false,
      getMcpServers: () => ({}),
      getTopTierMcpServers: () => undefined,
      getModelProvidersConfig: () => undefined,
      initialize: vi.fn(),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getIdeMode: () => false,
      getExperimentalZedIntegration: () => acpFlag !== undefined,
      getScreenReader: () => screenReader,
      getMemoryFileCount: () => 0,
      getWarnings: () => [],
      isSafeMode: () => false,
      getModelsConfig: () => ({ getCurrentAuthType: () => null }),
      getUsageStatisticsEnabled: () => true,
      getSessionId: () => 'test-session-id',
      getProjectRoot: () => '/bootstrap/proj',
      shutdownExecutionEnvironments: vi.fn(),
      shutdown: vi.fn(),
      isTelemetryInitializationDeferred: () => true,
    } as unknown as Config);
    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: {},
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    vi.mocked(parseArguments).mockResolvedValue({
      model: undefined,
      sandbox: undefined,
      sandboxImage: undefined,
      debug: undefined,
      prompt: undefined,
      promptInteractive: undefined,
      systemPrompt: undefined,
      appendSystemPrompt: undefined,
      outputStyle: undefined,
      query: undefined,
      yolo: undefined,
      bare: undefined,
      approvalMode: undefined,
      telemetry: undefined,
      telemetryTarget: undefined,
      telemetryOtlpEndpoint: undefined,
      telemetryOtlpProtocol: undefined,
      telemetryLogPrompts: undefined,
      telemetryOutfile: undefined,
      allowedMcpServerNames: undefined,
      disableMcpServer: undefined,
      mcpConfig: undefined,
      allowedTools: undefined,
      acp: acpFlag === 'acp' || undefined,
      experimentalAcp: acpFlag === 'experimentalAcp' || undefined,
      extensions: undefined,
      listExtensions: undefined,
      openaiLogging: undefined,
      openaiApiKey: undefined,
      openaiBaseUrl: undefined,
      openaiLoggingDir: undefined,
      proxy: undefined,
      includeDirectories: undefined,
      screenReader: undefined,
      inputFormat: undefined,
      outputFormat: undefined,
      includePartialMessages: undefined,
      continue: undefined,
      resume: undefined,
      coreTools: undefined,
      excludeTools: undefined,
      disabledSlashCommands: undefined,
      authType: undefined,
      maxSessionTurns: undefined,
      maxWallTime: undefined,
      maxToolCalls: undefined,
      maxSubagentDepth: undefined,
      experimentalLsp: undefined,
      restoreAskUserQuestion: undefined,
      channel: undefined,
      chatRecording: undefined,
      sessionId: undefined,
      fallbackModel: undefined,
    });
    return initializeAppSpy;
  };

  // 【補足】次の 1 回だけ selectTuiRenderer が OpenTUI を選ぶようにするヘルパー。
  // strict=true は「OpenTUI が使えなければ Ink へフォールバックせずエラーにする」指定。
  const selectOpentui = (strict: boolean) => {
    mockSelectTuiRenderer.mockReturnValueOnce({
      renderer: 'opentui',
      reason: 'requested via QWEN_TUI_RENDERER=opentui',
      strict,
    });
  };

  // 【補足】ACP モード（エディター連携）では対話 UI を使わないので、対話 UI 用の拡張機能ファイル監視
  // （ExtensionFileWatcher）を生成しないことを検証する。`as const` は配列要素をリテラル型
  // （'acp' | 'experimentalAcp'）として扱わせる TypeScript の指定。
  it.each(['acp', 'experimentalAcp'] as const)(
    'does not construct the interactive extension watcher in %s mode',
    async (acpFlag) => {
      await interactiveMainSetup(false, acpFlag);
      mockRunAcpAgent.mockClear();
      mockRunAcpAgent.mockResolvedValue(undefined);
      vi.spyOn(process, 'exit').mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });

      await expect(main()).rejects.toBeInstanceOf(MockProcessExitError);

      expect(mockRunAcpAgent).toHaveBeenCalledOnce();
      expect(mockConstructExtensionFileWatcher).not.toHaveBeenCalled();
    },
  );

  // 【補足】ACP モードでは、プロセス全体の終了時に使用量をまとめて保存する hook を登録しないことを検証する。
  // ACP ではセッションごとに閉じるときに保存済みなので、プロセス終了時にも保存すると二重計上になる。
  it.each(['acp', 'experimentalAcp'] as const)(
    'does not register the process-wide exit usage persist hook in %s mode',
    async (acpFlag) => {
      await interactiveMainSetup(false, acpFlag);
      mockRunAcpAgent.mockClear();
      mockRunAcpAgent.mockResolvedValue(undefined);
      mockPersistSessionUsage.mockClear();
      uiTelemetryService.reset();

      const cleanupModule = await import('./utils/cleanup.js');
      const cleanupHandlers: Array<() => void | Promise<void>> = [];
      vi.mocked(cleanupModule.registerCleanup).mockImplementation((fn) => {
        cleanupHandlers.push(fn);
        return () => {};
      });
      vi.spyOn(process, 'exit').mockImplementation((code) => {
        throw new MockProcessExitError(code);
      });

      await expect(main()).rejects.toBeInstanceOf(MockProcessExitError);
      expect(mockRunAcpAgent).toHaveBeenCalledOnce();

      // Simulate a hosted session that recorded live spend and already closed
      // via persistSessionUsageOnClose + removeSession (leaving its live event
      // in process-wide #liveMetrics). Running every exit cleanup handler must
      // not append a duplicate process-wide exit record.
      //
      // 日本語
      // ホストされたセッションが実際の使用量を記録し、persistSessionUsageOnClose + removeSession ですでに
      // 閉じた状況を模擬する（その実績イベントはプロセス全体の #liveMetrics に残る）。終了時のクリーンアップ
      // ハンドラーをすべて実行しても、プロセス全体の終了記録を重複して追記してはならない。
      uiTelemetryService.addEvent(
        {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': new Date().toISOString(),
          model: 'acp-exit-guard-model',
          duration_ms: 15,
          input_token_count: 10,
          output_token_count: 5,
          cached_content_token_count: 0,
          thoughts_token_count: 0,
          tool_token_count: 0,
          total_token_count: 15,
          execution_id: 'acp-live-exec-1',
        } as Parameters<typeof uiTelemetryService.addEvent>[0],
        'hosted-sess-1',
      );
      uiTelemetryService.removeSession('hosted-sess-1');
      for (const handler of cleanupHandlers) {
        await handler();
      }
      expect(mockPersistSessionUsage).not.toHaveBeenCalled();
    },
  );

  // 【補足】strict モードで OpenTUI のエントリーが起動を辞退（false を返す）したら、Ink へ黙って
  // フォールバックせずエラーにすることを検証する。
  it('strict mode fails loudly when the OpenTUI entry declines to start', async () => {
    await interactiveMainSetup();
    selectOpentui(true);
    mockStartOpenTuiUI.mockResolvedValue(false);

    await expect(main()).rejects.toThrow(
      /QWEN_TUI_RENDERER_STRICT forbids the ink fallback/,
    );
    expect(mockConstructExtensionFileWatcher).toHaveBeenCalledOnce();
    // The dispatch rejected before the ink UI could mount. （訳: Ink の UI がマウントされる前に振り分け処理が reject された）
    expect(mockStartPostRenderPrefetches).not.toHaveBeenCalled();
  });

  // 【補足】strict モードで OpenTUI の起動自体が例外を投げた場合は、その例外をそのまま再送出する。
  it('strict mode rethrows OpenTUI boot failures', async () => {
    await interactiveMainSetup();
    selectOpentui(true);
    const bootError = new Error('opentui boot exploded');
    mockStartOpenTuiUI.mockRejectedValue(bootError);

    await expect(main()).rejects.toThrow('opentui boot exploded');
    expect(mockStartPostRenderPrefetches).not.toHaveBeenCalled();
  });

  // 【補足】strict でなければ、OpenTUI が辞退したら Ink（startInteractiveUI）へフォールバックし、
  // 「実際に使った描画器」として ink を記録することを検証する。
  it('falls back to ink without strict mode when the OpenTUI entry declines', async () => {
    await interactiveMainSetup();
    selectOpentui(false);
    // The entry writes its own stderr warning when it declines; llm.tsx
    // only falls through to startInteractiveUI, proven by the post-render
    // prefetch hook inside it running.
    // 日本語: エントリーは辞退するとき自分で stderr に警告を書く。llm.tsx は startInteractiveUI へ
    // 処理を流すだけで、そのことは内部の描画後プリフェッチ hook が実行されたことで証明される。
    mockStartOpenTuiUI.mockResolvedValue(false);
    mockSetTuiRendererOfRecord.mockClear();

    await main();

    expect(mockStartPostRenderPrefetches).toHaveBeenCalled();
    // The fallback must record ink as the renderer of record, not leave the
    // requested opentui on record (which would mislabel /about and /bug).
    // 日本語: フォールバック時は ink を実際の描画器として記録しなければならず、要求された opentui を記録に
    // 残してはならない（残すと /about や /bug の表示が誤ったラベルになる）。
    expect(mockSetTuiRendererOfRecord).toHaveBeenCalledWith('ink');
    expect(mockSetTuiRendererOfRecord).not.toHaveBeenCalledWith('opentui');
  });

  // 【補足】OpenTUI が起動に成功したら opentui を記録し、ink は記録しない。
  it('records opentui as the renderer of record when the entry starts', async () => {
    await interactiveMainSetup();
    selectOpentui(false);
    mockStartOpenTuiUI.mockResolvedValue(true);
    mockSetTuiRendererOfRecord.mockClear();

    await main();

    expect(mockSetTuiRendererOfRecord).toHaveBeenCalledWith('opentui');
    expect(mockSetTuiRendererOfRecord).not.toHaveBeenCalledWith('ink');
  });

  // 【補足】ICU（International Components for Unicode: 多言語の文字処理用ライブラリ）が完全版で
  // 利用可能かの検査を、対話モードでは UI 描画より前に 1 回行うことを検証する。
  it('probes ICU on the interactive path before the UI renders', async () => {
    await interactiveMainSetup();
    mockAssertFullIcuAvailable.mockClear();
    mockStartPostRenderPrefetches.mockClear();

    await main();

    expect(mockAssertFullIcuAvailable).toHaveBeenCalledTimes(1);
    const probeOrder = mockAssertFullIcuAvailable.mock.invocationCallOrder[0]!;
    const renderOrder =
      mockStartPostRenderPrefetches.mock.invocationCallOrder[0]!;
    expect(probeOrder).toBeLessThan(renderOrder);
  });

  // 【補足】非対話（ヘッドレス）モードでは ICU 検査を行わない（起動を遅くしない・不要な失敗を避ける）。
  it('never probes ICU on the headless path', async () => {
    const { loadCliConfig } = await import('./config/config.js');
    await interactiveMainSetup();
    // Same fully-mocked setup as the interactive case, one bit flipped: the
    // non-interactive branch must stay untouched by the ICU gate.
    // 日本語: 対話ケースと同じ完全モックの構成で、1 点だけ（isInteractive）を反転させる: 非対話の分岐は
    // ICU の検査に一切影響されてはならない。
    vi.mocked(loadCliConfig).mockResolvedValue({
      ...sessionRegistryConfigStub,
      isInteractive: () => false,
      getQuestion: () => '',
      getSandbox: () => false,
      getDebugMode: () => false,
      getListExtensions: () => false,
      getMcpServers: () => ({}),
      getTopTierMcpServers: () => undefined,
      getModelProvidersConfig: () => undefined,
      initialize: vi.fn(),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getIdeMode: () => false,
      getExperimentalZedIntegration: () => false,
      getScreenReader: () => false,
      getMemoryFileCount: () => 0,
      getWarnings: () => [],
      isSafeMode: () => false,
      getModelsConfig: () => ({ getCurrentAuthType: () => null }),
      getUsageStatisticsEnabled: () => true,
      getSessionId: () => 'test-session-id',
      isTelemetryInitializationDeferred: () => true,
    } as unknown as Config);
    mockAssertFullIcuAvailable.mockClear();
    try {
      await main();
    } catch {
      // The headless tail (auth validation, session plumbing) is not the
      // subject here; the gate sits at configConstructionEnd, before it.
      // 日本語: ヘッドレス処理の後半（認証の検証、セッションの配線）はここでの検証対象ではない。
      // ICU の検査は configConstructionEnd 地点にあり、それより前なので、後半の失敗は無視してよい。
    }
    expect(mockAssertFullIcuAvailable).not.toHaveBeenCalled();
  });

  // 【補足】スクリーンリーダー設定を反映した Config が、選ばれた OpenTUI のエントリーへそのまま渡されることを検証する。
  // `/* screenReader */ true` は位置引数の意味を示すための説明用インラインコメント。
  it('passes the resolved screen-reader Config to the selected Native entry', async () => {
    await interactiveMainSetup(/* screenReader */ true);
    selectOpentui(false);
    mockStartOpenTuiUI.mockResolvedValue(true);
    await main();
    expect(mockSelectTuiRenderer).toHaveBeenLastCalledWith(
      undefined,
      undefined,
      expect.anything(),
    );
    const config = mockStartOpenTuiUI.mock.calls.at(-1)![0] as Config;
    expect(config.getScreenReader()).toBe(true);
  });
});

// 【補足】対話モード起動時の端末設定を検証する describe。kitty キーボードプロトコル（修飾キー付きの
// キー入力を正確に受け取るための端末拡張）の検出・有効化、stdin の raw モード化、IDE 連携の接続タイミング、
// SIGINT（Ctrl+C）/SIGTERM/SIGHUP の終了処理、対話モードでの --json-schema 拒否などを扱う。
describe('llm.tsx main function kitty protocol', () => {
  let originalEnvNoRelaunch: string | undefined;
  let setRawModeSpy: MockInstance<
    (mode: boolean) => NodeJS.ReadStream & { fd: 0 }
  >;
  let initialSigintListeners: NodeJS.SignalsListener[];
  let initialSigtermListeners: NodeJS.SignalsListener[];

  beforeEach(() => {
    // Set no relaunch in tests since process spawning causing issues in tests （訳: テストでは子プロセスの起動が問題を起こすので relaunch しない設定にする）
    originalEnvNoRelaunch = process.env['QWEN_CODE_NO_RELAUNCH'];
    process.env['QWEN_CODE_NO_RELAUNCH'] = 'true';
    initialSigintListeners = process.listeners(
      'SIGINT',
    ) as NodeJS.SignalsListener[];
    initialSigtermListeners = process.listeners(
      'SIGTERM',
    ) as NodeJS.SignalsListener[];

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (!(process.stdin as any).setRawMode) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (process.stdin as any).setRawMode = vi.fn();
    }
    setRawModeSpy = vi.spyOn(process.stdin, 'setRawMode');

    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
    });
    Object.defineProperty(process.stdin, 'isRaw', {
      value: false,
      configurable: true,
    });
  });

  afterEach(() => {
    for (const listener of process.listeners('SIGINT')) {
      if (!initialSigintListeners.includes(listener)) {
        process.removeListener('SIGINT', listener as NodeJS.SignalsListener);
      }
    }
    for (const listener of process.listeners('SIGTERM')) {
      if (!initialSigtermListeners.includes(listener)) {
        process.removeListener('SIGTERM', listener as NodeJS.SignalsListener);
      }
    }

    // Restore original env variables （訳: 元の環境変数を復元する）
    if (originalEnvNoRelaunch !== undefined) {
      process.env['QWEN_CODE_NO_RELAUNCH'] = originalEnvNoRelaunch;
    } else {
      delete process.env['QWEN_CODE_NO_RELAUNCH'];
    }
    vi.restoreAllMocks();
  });

  // 【補足】通常の対話起動（初期プロンプトなし）では次を確認する:
  //   - stdin を raw モード（Enter を待たずに 1 キーずつ読む）にし、kitty プロトコルを検出・有効化する
  //   - IDE 接続は描画後に回す（deferIdeConnection: true → 描画後プリフェッチで connectIde: true）
  //     ことで、最初の画面表示を速くする
  // detectAndEnableKittyProtocol は下の startInteractiveUI の describe 内にある vi.mock() でモック済み
  // （vi.mock はどこに書いてもファイル先頭へ巻き上げられ、ファイル全体に効く）。
  it('should call setRawMode and detectAndEnableKittyProtocol when isInteractive is true', async () => {
    const { detectAndEnableKittyProtocol } = await import(
      './ui/utils/kittyProtocolDetector.js'
    );
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const initializerModule = await import('./core/initializer.js');
    const initializeAppSpy = vi
      .spyOn(initializerModule, 'initializeApp')
      .mockResolvedValue({
        authError: null,
        themeError: null,
        shouldOpenAuthDialog: false,
        memoryFileCount: 0,
      });
    vi.mocked(loadCliConfig).mockResolvedValue({
      ...sessionRegistryConfigStub,
      isInteractive: () => true,
      getQuestion: () => '',
      getSandbox: () => false,
      getDebugMode: () => false,
      getListExtensions: () => false,
      getMcpServers: () => ({}),
      getTopTierMcpServers: () => undefined,
      getModelProvidersConfig: () => undefined,
      initialize: vi.fn(),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getIdeMode: () => false,
      getExperimentalZedIntegration: () => false,
      getScreenReader: () => false,
      getMemoryFileCount: () => 0,
      getWarnings: () => [],
      isSafeMode: () => false,
      getModelsConfig: () => ({ getCurrentAuthType: () => null }),
      getUsageStatisticsEnabled: () => true,
      getSessionId: () => 'test-session-id',
      isTelemetryInitializationDeferred: () => true,
    } as unknown as Config);
    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: {},
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    vi.mocked(parseArguments).mockResolvedValue({
      model: undefined,
      sandbox: undefined,
      sandboxImage: undefined,
      debug: undefined,
      prompt: undefined,
      promptInteractive: undefined,
      systemPrompt: undefined,
      appendSystemPrompt: undefined,
      outputStyle: undefined,
      query: undefined,
      yolo: undefined,
      bare: undefined,
      approvalMode: undefined,
      telemetry: undefined,
      telemetryTarget: undefined,
      telemetryOtlpEndpoint: undefined,
      telemetryOtlpProtocol: undefined,
      telemetryLogPrompts: undefined,
      telemetryOutfile: undefined,
      allowedMcpServerNames: undefined,
      disableMcpServer: undefined,
      mcpConfig: undefined,
      allowedTools: undefined,
      acp: undefined,
      experimentalAcp: undefined,
      extensions: undefined,
      listExtensions: undefined,
      openaiLogging: undefined,
      openaiApiKey: undefined,
      openaiBaseUrl: undefined,
      openaiLoggingDir: undefined,
      proxy: undefined,
      includeDirectories: undefined,
      screenReader: undefined,
      inputFormat: undefined,
      outputFormat: undefined,
      includePartialMessages: undefined,
      continue: undefined,
      resume: undefined,
      coreTools: undefined,
      excludeTools: undefined,
      disabledSlashCommands: undefined,
      authType: undefined,
      maxSessionTurns: undefined,
      maxWallTime: undefined,
      maxToolCalls: undefined,
      maxSubagentDepth: undefined,
      experimentalLsp: undefined,
      restoreAskUserQuestion: undefined,
      channel: undefined,
      chatRecording: undefined,
      sessionId: undefined,
      fallbackModel: undefined,
    });

    await main();

    expect(setRawModeSpy).toHaveBeenCalledWith(true);
    expect(detectAndEnableKittyProtocol).toHaveBeenCalledTimes(1);
    expect(initializeAppSpy).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      {
        deferIdeConnection: true,
        allowSubscriptionStartupFallback: true,
        allowUnlistedSubscriptionModel: true,
      },
    );
    expect(mockStartPostRenderPrefetches).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      {
        connectIde: true,
        initializeTelemetry: true,
      },
    );
    expect(mockStartEarlyStartupPrefetches).toHaveBeenCalledWith(
      expect.any(Object),
    );
  });

  // 【補足】対話モードでも初期プロンプトがある場合は、そのプロンプトが IDE の文脈（開いているファイル等）を
  // 使えるよう、IDE 接続を描画前に待つ（deferIdeConnection: false、描画後の connectIde: false）ことを検証する。
  it('should await IDE connection when interactive mode has an initial prompt', async () => {
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const initializerModule = await import('./core/initializer.js');
    const initializeAppSpy = vi
      .spyOn(initializerModule, 'initializeApp')
      .mockResolvedValue({
        authError: null,
        themeError: null,
        shouldOpenAuthDialog: false,
        memoryFileCount: 0,
      });
    vi.mocked(loadCliConfig).mockResolvedValue({
      ...sessionRegistryConfigStub,
      isInteractive: () => true,
      getQuestion: () => 'hello from prompt-interactive',
      getSandbox: () => false,
      getDebugMode: () => false,
      getListExtensions: () => false,
      getMcpServers: () => ({}),
      getTopTierMcpServers: () => undefined,
      getModelProvidersConfig: () => undefined,
      initialize: vi.fn(),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getIdeMode: () => false,
      getExperimentalZedIntegration: () => false,
      getScreenReader: () => false,
      getMemoryFileCount: () => 0,
      getWarnings: () => [],
      isSafeMode: () => false,
      getModelsConfig: () => ({ getCurrentAuthType: () => null }),
      getUsageStatisticsEnabled: () => true,
      getSessionId: () => 'test-session-id',
      isTelemetryInitializationDeferred: () => false,
    } as unknown as Config);
    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: {},
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    vi.mocked(parseArguments).mockResolvedValue({
      model: undefined,
      sandbox: undefined,
      sandboxImage: undefined,
      debug: undefined,
      prompt: undefined,
      promptInteractive: undefined,
      systemPrompt: undefined,
      appendSystemPrompt: undefined,
      outputStyle: undefined,
      query: undefined,
      yolo: undefined,
      bare: undefined,
      approvalMode: undefined,
      telemetry: undefined,
      telemetryTarget: undefined,
      telemetryOtlpEndpoint: undefined,
      telemetryOtlpProtocol: undefined,
      telemetryLogPrompts: undefined,
      telemetryOutfile: undefined,
      allowedMcpServerNames: undefined,
      disableMcpServer: undefined,
      mcpConfig: undefined,
      allowedTools: undefined,
      acp: undefined,
      experimentalAcp: undefined,
      extensions: undefined,
      listExtensions: undefined,
      openaiLogging: undefined,
      openaiApiKey: undefined,
      openaiBaseUrl: undefined,
      openaiLoggingDir: undefined,
      proxy: undefined,
      includeDirectories: undefined,
      screenReader: undefined,
      inputFormat: undefined,
      outputFormat: undefined,
      includePartialMessages: undefined,
      continue: undefined,
      resume: undefined,
      coreTools: undefined,
      excludeTools: undefined,
      disabledSlashCommands: undefined,
      authType: undefined,
      maxSessionTurns: undefined,
      maxWallTime: undefined,
      maxToolCalls: undefined,
      maxSubagentDepth: undefined,
      experimentalLsp: undefined,
      restoreAskUserQuestion: undefined,
      channel: undefined,
      chatRecording: undefined,
      sessionId: undefined,
      fallbackModel: undefined,
    });

    await main();

    expect(initializeAppSpy).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      {
        deferIdeConnection: false,
        allowSubscriptionStartupFallback: true,
        allowUnlistedSubscriptionModel: false,
      },
    );
    expect(mockStartPostRenderPrefetches).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      {
        connectIde: false,
        initializeTelemetry: false,
      },
    );
    expect(mockStartEarlyStartupPrefetches).toHaveBeenCalledWith(
      expect.any(Object),
    );
  });

  // 【補足】入力ファイル指定時も同様に IDE 接続を先に待つ（描画後の IDE 接続はしない）。
  it('should await IDE connection when interactive mode has an input file', async () => {
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const initializerModule = await import('./core/initializer.js');
    const initializeAppSpy = vi
      .spyOn(initializerModule, 'initializeApp')
      .mockResolvedValue({
        authError: null,
        themeError: null,
        shouldOpenAuthDialog: false,
        memoryFileCount: 0,
      });
    vi.mocked(loadCliConfig).mockResolvedValue({
      ...sessionRegistryConfigStub,
      isInteractive: () => true,
      getQuestion: () => '',
      getInputFile: () => '/tmp/qwen-input.jsonl',
      getSandbox: () => false,
      getDebugMode: () => false,
      getListExtensions: () => false,
      getMcpServers: () => ({}),
      getTopTierMcpServers: () => undefined,
      getModelProvidersConfig: () => undefined,
      initialize: vi.fn(),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getIdeMode: () => false,
      getExperimentalZedIntegration: () => false,
      getScreenReader: () => false,
      getMemoryFileCount: () => 0,
      getWarnings: () => [],
      isSafeMode: () => false,
      getModelsConfig: () => ({ getCurrentAuthType: () => null }),
      getUsageStatisticsEnabled: () => true,
      getSessionId: () => 'test-session-id',
      isTelemetryInitializationDeferred: () => true,
    } as unknown as Config);
    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: {},
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    vi.mocked(parseArguments).mockResolvedValue({
      model: undefined,
      sandbox: undefined,
      sandboxImage: undefined,
      debug: undefined,
      prompt: undefined,
      promptInteractive: undefined,
      systemPrompt: undefined,
      appendSystemPrompt: undefined,
      outputStyle: undefined,
      query: undefined,
      yolo: undefined,
      bare: undefined,
      approvalMode: undefined,
      telemetry: undefined,
      telemetryTarget: undefined,
      telemetryOtlpEndpoint: undefined,
      telemetryOtlpProtocol: undefined,
      telemetryLogPrompts: undefined,
      telemetryOutfile: undefined,
      allowedMcpServerNames: undefined,
      disableMcpServer: undefined,
      mcpConfig: undefined,
      allowedTools: undefined,
      acp: undefined,
      experimentalAcp: undefined,
      extensions: undefined,
      listExtensions: undefined,
      openaiLogging: undefined,
      openaiApiKey: undefined,
      openaiBaseUrl: undefined,
      openaiLoggingDir: undefined,
      proxy: undefined,
      includeDirectories: undefined,
      screenReader: undefined,
      inputFormat: undefined,
      outputFormat: undefined,
      includePartialMessages: undefined,
      continue: undefined,
      resume: undefined,
      coreTools: undefined,
      excludeTools: undefined,
      disabledSlashCommands: undefined,
      authType: undefined,
      maxSessionTurns: undefined,
      maxWallTime: undefined,
      maxToolCalls: undefined,
      maxSubagentDepth: undefined,
      experimentalLsp: undefined,
      restoreAskUserQuestion: undefined,
      channel: undefined,
      chatRecording: undefined,
      sessionId: undefined,
      fallbackModel: undefined,
    });

    await main();

    expect(initializeAppSpy).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      {
        deferIdeConnection: false,
        allowSubscriptionStartupFallback: true,
        allowUnlistedSubscriptionModel: false,
      },
    );
    expect(mockStartPostRenderPrefetches).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      {
        connectIde: false,
        initializeTelemetry: true,
      },
    );
  });

  // 【補足】Zed エディター連携（ACP 経由）が有効な場合は ACP エージェント（runAcpAgent）を起動し、
  // IDE 接続を遅延しない。さらに、ACP が成功・失敗どちらで終わっても、終了時クリーンアップ
  // （runExitCleanup）の前にファイル監視の後始末（prepareFileWatchersForProcessExit）が走ることを
  // 呼び出し順序で確認する。
  it('should not defer IDE connection when Zed integration is enabled', async () => {
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const cleanupModule = await import('./utils/cleanup.js');
    const initializerModule = await import('./core/initializer.js');
    const initializeAppSpy = vi
      .spyOn(initializerModule, 'initializeApp')
      .mockResolvedValue({
        authError: null,
        themeError: null,
        shouldOpenAuthDialog: false,
        memoryFileCount: 0,
      });
    vi.mocked(loadCliConfig).mockResolvedValue({
      ...sessionRegistryConfigStub,
      isInteractive: () => true,
      getQuestion: () => '',
      getSandbox: () => false,
      getDebugMode: () => false,
      getListExtensions: () => false,
      getMcpServers: () => ({}),
      getTopTierMcpServers: () => undefined,
      getModelProvidersConfig: () => undefined,
      initialize: vi.fn(),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getIdeMode: () => false,
      getExperimentalZedIntegration: () => true,
      getScreenReader: () => false,
      getMemoryFileCount: () => 0,
      getWarnings: () => [],
      isSafeMode: () => false,
      getModelsConfig: () => ({ getCurrentAuthType: () => null }),
      getUsageStatisticsEnabled: () => true,
      getSessionId: () => 'test-session-id',
    } as unknown as Config);
    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: {},
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    vi.mocked(parseArguments).mockResolvedValue({
      model: undefined,
      sandbox: undefined,
      sandboxImage: undefined,
      debug: undefined,
      prompt: undefined,
      promptInteractive: undefined,
      systemPrompt: undefined,
      appendSystemPrompt: undefined,
      outputStyle: undefined,
      query: undefined,
      yolo: undefined,
      bare: undefined,
      approvalMode: undefined,
      telemetry: undefined,
      telemetryTarget: undefined,
      telemetryOtlpEndpoint: undefined,
      telemetryOtlpProtocol: undefined,
      telemetryLogPrompts: undefined,
      telemetryOutfile: undefined,
      allowedMcpServerNames: undefined,
      disableMcpServer: undefined,
      mcpConfig: undefined,
      allowedTools: undefined,
      acp: undefined,
      experimentalAcp: undefined,
      extensions: undefined,
      listExtensions: undefined,
      openaiLogging: undefined,
      openaiApiKey: undefined,
      openaiBaseUrl: undefined,
      openaiLoggingDir: undefined,
      proxy: undefined,
      includeDirectories: undefined,
      screenReader: undefined,
      inputFormat: undefined,
      outputFormat: undefined,
      includePartialMessages: undefined,
      continue: undefined,
      resume: undefined,
      coreTools: undefined,
      excludeTools: undefined,
      disabledSlashCommands: undefined,
      authType: undefined,
      maxSessionTurns: undefined,
      maxWallTime: undefined,
      maxToolCalls: undefined,
      maxSubagentDepth: undefined,
      experimentalLsp: undefined,
      restoreAskUserQuestion: undefined,
      channel: undefined,
      chatRecording: undefined,
      sessionId: undefined,
      fallbackModel: undefined,
    });

    // Mock process.exit to throw instead of terminating the process （訳: process.exit を、プロセスを終了させる代わりに例外を投げるものへ差し替える）
    const originalExit = process.exit;
    process.exit = ((code?: string | number | null | undefined) => {
      throw new MockProcessExitError(code);
    }) as unknown as typeof process.exit;

    try {
      await main();
    } catch (e) {
      if (!(e instanceof MockProcessExitError)) throw e;
    } finally {
      process.exit = originalExit;
    }

    expect(initializeAppSpy).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      {
        deferIdeConnection: false,
        allowSubscriptionStartupFallback: false,
        allowUnlistedSubscriptionModel: false,
      },
    );
    expect(mockRunAcpAgent).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      expect.any(Object),
      {
        privateParentCapability: undefined,
      },
    );
    expect(mockStartEarlyStartupPrefetches).toHaveBeenCalledWith(
      expect.any(Object),
    );

    const acpFailure = new Error('ACP failed');
    mockRunAcpAgent.mockRejectedValueOnce(acpFailure);
    process.exit = ((code?: string | number | null | undefined) => {
      throw new MockProcessExitError(code);
    }) as unknown as typeof process.exit;
    try {
      await expect(main()).rejects.toBe(acpFailure);
    } finally {
      process.exit = originalExit;
    }

    expect(cleanupModule.runExitCleanup).toHaveBeenCalledTimes(2);
    expect(mockPrepareFileWatchersForProcessExit).toHaveBeenCalledTimes(2);
    for (const index of [0, 1]) {
      expect(
        mockPrepareFileWatchersForProcessExit.mock.invocationCallOrder[index],
      ).toBeLessThan(
        vi.mocked(cleanupModule.runExitCleanup).mock.invocationCallOrder[index],
      );
    }
  });

  // Shared config/settings mocks for the interactive signal-handler tests. （訳: 対話モードのシグナルハンドラーのテストで共有する Config/設定のモック）
  function applyInteractiveSigintConfigMocks(
    loadCliConfig: unknown,
    loadSettings: unknown,
  ) {
    vi.mocked(
      loadCliConfig as (typeof import('./config/config.js'))['loadCliConfig'],
    ).mockResolvedValue({
      ...sessionRegistryConfigStub,
      isInteractive: () => true,
      getQuestion: () => '',
      getSandbox: () => false,
      getDebugMode: () => false,
      getListExtensions: () => false,
      getMcpServers: () => ({}),
      getTopTierMcpServers: () => undefined,
      getModelProvidersConfig: () => undefined,
      initialize: vi.fn(),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getIdeMode: () => false,
      getExperimentalZedIntegration: () => false,
      getScreenReader: () => false,
      getMemoryFileCount: () => 0,
      getWarnings: () => [],
      isSafeMode: () => false,
      getModelsConfig: () => ({
        getCurrentAuthType: () => null,
        getGenerationConfig: () => ({}),
      }),
      getProxy: () => undefined,
      getUsageStatisticsEnabled: () => true,
      getSessionId: () => 'test-session-id',
      isTelemetryInitializationDeferred: () => true,
    } as unknown as Config);
    vi.mocked(
      loadSettings as (typeof import('./config/settings.js'))['loadSettings'],
    ).mockReturnValue({
      errors: [],
      merged: {
        advanced: {},
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
  }

  // 【補足】対話モードの Ctrl+C（SIGINT）は、確認用の時間枠内に 2 回押されたときだけ終了する仕様を検証する。
  // process.on を spyOn してシグナルハンドラーを横取りし（本物のシグナルは送らない）、Date.now を
  // モックして「押した時刻」を制御する。終了コード 130 は 128 + SIGINT の番号 2（Unix の慣例）。
  it('exits on interactive SIGINT only after a second press inside the confirm window', async () => {
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const cleanupModule = await import('./utils/cleanup.js');
    const signalHandlers = new Map<string, (...args: unknown[]) => void>();
    const realProcessOn = process.on.bind(process);
    const processOnSpy = vi.spyOn(process, 'on').mockImplementation(((
      eventName: string | symbol,
      listener: (...args: unknown[]) => void,
    ) => {
      if (eventName === 'SIGTERM' || eventName === 'SIGINT') {
        // Keep only the first (named) handler per signal; the swallow
        // listener registered when cleanup begins is tracked separately.
        // 日本語: シグナルごとに最初の（名前付きの）ハンドラーだけを保持する。クリーンアップ開始時に登録される
        // 「握りつぶし用」リスナーは別に追跡する。
        if (!signalHandlers.has(eventName as string)) {
          signalHandlers.set(eventName as string, listener);
        }
        return process;
      }
      return realProcessOn(
        eventName as string,
        listener as (...args: unknown[]) => void,
      );
    }) as typeof process.on);
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);
    const runExitCleanupMock = vi.mocked(cleanupModule.runExitCleanup);
    runExitCleanupMock.mockResolvedValue(undefined);

    applyInteractiveSigintConfigMocks(loadCliConfig, loadSettings);
    vi.mocked(parseArguments).mockResolvedValue({
      extensions: undefined,
    } as never);

    const nowSpy = vi.spyOn(Date, 'now');
    try {
      await main();

      // First SIGINT: no cleanup, no exit — just the press-again hint. （訳: 1 回目の SIGINT: クリーンアップも終了もせず「もう一度押して」の案内だけ）
      mockWriteStderrLine.mockClear();
      nowSpy.mockReturnValue(100_000);
      signalHandlers.get('SIGINT')?.();
      await Promise.resolve();
      expect(runExitCleanupMock).not.toHaveBeenCalled();
      expect(processExitSpy).not.toHaveBeenCalled();
      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        'Press Ctrl+C again to exit.',
      );

      // `when-exit` re-raises the signal microseconds later — the repeat is
      // the same press, not a confirmation.
      // 日本語: `when-exit`（終了検知ライブラリ）はマイクロ秒後にシグナルを再送出する。この繰り返しは同じ押下であり、
      // 確認の 2 回目ではない（2ms 差の呼び出しは無視されるべき）。
      nowSpy.mockReturnValue(100_002);
      signalHandlers.get('SIGINT')?.();
      await Promise.resolve();
      expect(runExitCleanupMock).not.toHaveBeenCalled();
      expect(processExitSpy).not.toHaveBeenCalled();

      // Second real press inside the confirm window: cleanup once, exit 130. （訳: 確認枠内での本当の 2 回目の押下: クリーンアップを 1 回行い、終了コード 130 で終了）
      nowSpy.mockReturnValue(100_400);
      signalHandlers.get('SIGINT')?.();
      await Promise.resolve();
      await Promise.resolve();

      expect(setRawModeSpy).toHaveBeenCalledWith(false);
      expect(runExitCleanupMock).toHaveBeenCalledTimes(1);
      expect(processExitSpy).toHaveBeenCalledWith(130);
      // Cleanup registered a stand-in SIGINT listener so a stray Ctrl+C
      // while cleanup runs cannot fall back to Node's default handler
      // (#6776).
      // 日本語: クリーンアップ中に代わりの SIGINT リスナーを登録しているので、クリーンアップ中に誤って
      // Ctrl+C が押されても Node のデフォルトハンドラー（即時終了）に落ちない（#6776）。
      expect(
        processOnSpy.mock.calls.filter(([event]) => event === 'SIGINT').length,
      ).toBeGreaterThan(1);

      // Further SIGINTs during cleanup are ignored (single cleanup pass). （訳: クリーンアップ中のさらなる SIGINT は無視される（クリーンアップは 1 回だけ））
      nowSpy.mockReturnValue(100_800);
      signalHandlers.get('SIGINT')?.();
      await Promise.resolve();
      expect(runExitCleanupMock).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
      processOnSpy.mockRestore();
      processExitSpy.mockRestore();
    }
  });

  // 【補足】確認枠（1 秒強）を過ぎてからの 2 回目は終了せず、新しい確認枠を開始し直す（re-arm）ことを検証する。
  it('re-arms the SIGINT confirm window after it expires', async () => {
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const cleanupModule = await import('./utils/cleanup.js');
    const signalHandlers = new Map<string, (...args: unknown[]) => void>();
    const realProcessOn = process.on.bind(process);
    const processOnSpy = vi.spyOn(process, 'on').mockImplementation(((
      eventName: string | symbol,
      listener: (...args: unknown[]) => void,
    ) => {
      if (eventName === 'SIGTERM' || eventName === 'SIGINT') {
        if (!signalHandlers.has(eventName as string)) {
          signalHandlers.set(eventName as string, listener);
        }
        return process;
      }
      return realProcessOn(
        eventName as string,
        listener as (...args: unknown[]) => void,
      );
    }) as typeof process.on);
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);
    const runExitCleanupMock = vi.mocked(cleanupModule.runExitCleanup);
    runExitCleanupMock.mockResolvedValue(undefined);
    applyInteractiveSigintConfigMocks(loadCliConfig, loadSettings);
    vi.mocked(parseArguments).mockResolvedValue({
      extensions: undefined,
    } as never);

    const nowSpy = vi.spyOn(Date, 'now');
    try {
      await main();

      nowSpy.mockReturnValue(100_000);
      signalHandlers.get('SIGINT')?.();
      // 1.5s later — outside the window, so this press re-arms instead of
      // exiting…
      // 日本語: 1.5 秒後 — 枠の外なので、この押下は終了ではなく枠の再開始になる…
      nowSpy.mockReturnValue(101_500);
      signalHandlers.get('SIGINT')?.();
      await Promise.resolve();
      expect(runExitCleanupMock).not.toHaveBeenCalled();
      expect(processExitSpy).not.toHaveBeenCalled();

      // …and a press right after it lands inside the fresh window. （訳: …そしてその直後の押下は新しい枠の内側なので終了する）
      nowSpy.mockReturnValue(101_900);
      signalHandlers.get('SIGINT')?.();
      await Promise.resolve();
      await Promise.resolve();
      expect(runExitCleanupMock).toHaveBeenCalledTimes(1);
      expect(processExitSpy).toHaveBeenCalledWith(130);
    } finally {
      nowSpy.mockRestore();
      processOnSpy.mockRestore();
      processExitSpy.mockRestore();
    }
  });

  // 【補足】SIGTERM（外部からの終了要求）は確認なしで 1 回目から終了する。143 = 128 + 15（SIGTERM）。
  it('still exits on the first SIGTERM with code 143', async () => {
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const cleanupModule = await import('./utils/cleanup.js');
    const signalHandlers = new Map<string, (...args: unknown[]) => void>();
    const realProcessOn = process.on.bind(process);
    const processOnSpy = vi.spyOn(process, 'on').mockImplementation(((
      eventName: string | symbol,
      listener: (...args: unknown[]) => void,
    ) => {
      if (eventName === 'SIGTERM' || eventName === 'SIGINT') {
        if (!signalHandlers.has(eventName as string)) {
          signalHandlers.set(eventName as string, listener);
        }
        return process;
      }
      return realProcessOn(
        eventName as string,
        listener as (...args: unknown[]) => void,
      );
    }) as typeof process.on);
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);
    const runExitCleanupMock = vi.mocked(cleanupModule.runExitCleanup);
    runExitCleanupMock.mockResolvedValue(undefined);
    applyInteractiveSigintConfigMocks(loadCliConfig, loadSettings);
    vi.mocked(parseArguments).mockResolvedValue({
      extensions: undefined,
    } as never);

    await main();
    signalHandlers.get('SIGTERM')?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(runExitCleanupMock).toHaveBeenCalledTimes(1);
    expect(processExitSpy).toHaveBeenCalledWith(143);

    processOnSpy.mockRestore();
    processExitSpy.mockRestore();
  });

  // 【補足】SIGHUP（端末が閉じられた等）も 1 回目で終了する。129 = 128 + 1（SIGHUP）。
  it('still exits on SIGHUP with code 129', async () => {
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const cleanupModule = await import('./utils/cleanup.js');
    const signalHandlers = new Map<string, (...args: unknown[]) => void>();
    const realProcessOn = process.on.bind(process);
    const processOnSpy = vi.spyOn(process, 'on').mockImplementation(((
      eventName: string | symbol,
      listener: (...args: unknown[]) => void,
    ) => {
      if (
        eventName === 'SIGTERM' ||
        eventName === 'SIGINT' ||
        eventName === 'SIGHUP'
      ) {
        if (!signalHandlers.has(eventName as string)) {
          signalHandlers.set(eventName as string, listener);
        }
        return process;
      }
      return realProcessOn(
        eventName as string,
        listener as (...args: unknown[]) => void,
      );
    }) as typeof process.on);
    const processExitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as unknown as typeof process.exit);
    const runExitCleanupMock = vi.mocked(cleanupModule.runExitCleanup);
    runExitCleanupMock.mockResolvedValue(undefined);
    applyInteractiveSigintConfigMocks(loadCliConfig, loadSettings);
    vi.mocked(parseArguments).mockResolvedValue({
      extensions: undefined,
    } as never);

    await main();
    signalHandlers.get('SIGHUP')?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(runExitCleanupMock).toHaveBeenCalledTimes(1);
    expect(processExitSpy).toHaveBeenCalledWith(129);

    processOnSpy.mockRestore();
    processExitSpy.mockRestore();
  });

  // 【補足】--json-schema（構造化出力の形式指定）はヘッドレス専用。対話 UI 起動時に指定されていたら、
  // stderr へエラー → 終了時クリーンアップ → 終了コード 1 の順で終了することを検証する。
  it('rejects --json-schema when running in interactive (TUI) mode', async () => {
    // The synthetic structured_output tool only terminates the run inside
    // runNonInteractive. In TUI mode it's an inert tool that prints
    // "accepted" and leaves the chat alive — silently stranding the run.
    // llm.tsx must reject this combination at runtime (parse-time
    // gating can't catch the no-prompt-on-TTY case because stdin
    // availability isn't probed yet at parse time).
    //
    // 日本語
    // 合成の structured_output ツール（--json-schema で指定した形式の構造化出力を返すためのツール）が実行を
    // 終わらせるのは runNonInteractive の中だけである。TUI モードでは何もしないツールになり、"accepted" と
    // 表示してチャットを続けてしまう — つまり実行が黙って宙に浮く。llm.tsx はこの組み合わせを実行時に
    // 拒否しなければならない（stdin の有無は引数パース時点ではまだ調べていないので、「TTY でプロンプト無し」
    // のケースをパース時の判定では捕まえられない）。
    const { loadCliConfig, parseArguments } = await import(
      './config/config.js'
    );
    const { loadSettings } = await import('./config/settings.js');
    const cleanupModule = await import('./utils/cleanup.js');

    const callOrder: string[] = [];
    const exitCodes: Array<string | number | null | undefined> = [];

    mockWriteStderrLine.mockClear();
    mockWriteStderrLine.mockImplementation(() => {
      callOrder.push('writeStderrLine');
    });
    const runExitCleanupMock = vi.mocked(cleanupModule.runExitCleanup);
    runExitCleanupMock.mockReset();
    runExitCleanupMock.mockImplementation(async () => {
      callOrder.push('runExitCleanup');
    });
    const processExitSpy = vi.spyOn(process, 'exit').mockImplementation(((
      code?: string | number | null,
    ) => {
      callOrder.push('processExit');
      exitCodes.push(code);
      throw new MockProcessExitError(code);
    }) as unknown as typeof process.exit);

    vi.mocked(loadCliConfig).mockResolvedValue({
      ...sessionRegistryConfigStub,
      isInteractive: () => true,
      getJsonSchema: () => ({ type: 'object' }),
      getQuestion: () => '',
      getSandbox: () => false,
      getDebugMode: () => false,
      getListExtensions: () => false,
      getMcpServers: () => ({}),
      getTopTierMcpServers: () => undefined,
      getModelProvidersConfig: () => undefined,
      initialize: vi.fn(),
      waitForMcpReady: vi.fn().mockResolvedValue(undefined),
      getIdeMode: () => false,
      getExperimentalZedIntegration: () => false,
      getScreenReader: () => false,
      getMemoryFileCount: () => 0,
      getWarnings: () => [],
      isSafeMode: () => false,
      getModelsConfig: () => ({ getCurrentAuthType: () => null }),
      getUsageStatisticsEnabled: () => true,
      getSessionId: () => 'test-session-id',
      shutdown: vi.fn(),
    } as unknown as Config);
    vi.mocked(loadSettings).mockReturnValue({
      errors: [],
      merged: {
        advanced: {},
        security: { auth: {} },
        ui: {},
      },
      setValue: vi.fn(),
      forScope: () => ({ settings: {}, originalSettings: {}, path: '' }),
      migrationWarnings: [],
      getSystemHooks: () => undefined,
      getUserHooks: () => undefined,
      getProjectHooks: () => undefined,
    } as never);
    vi.mocked(parseArguments).mockResolvedValue({} as never);

    try {
      await main();
    } catch (e) {
      if (!(e instanceof MockProcessExitError)) throw e;
    }

    // The headless-only message must reach stderr… （訳: 「ヘッドレス専用」のメッセージが stderr に出ること…）
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('--json-schema is a headless-only flag'),
    );
    // …runExitCleanup must run before exit so MCP subprocesses /
    // telemetry exporters registered earlier get torn down…
    // 日本語: …先に登録された MCP サブプロセスやテレメトリーのエクスポーターを片付けるため、終了前に
    // runExitCleanup を実行すること…
    expect(runExitCleanupMock).toHaveBeenCalledTimes(1);
    // …and exit must be 1, not 0. （訳: …そして終了コードは 0 ではなく 1 であること）
    expect(processExitSpy).toHaveBeenCalledWith(1);
    // Order: stderr → cleanup → exit. A regression that swapped any of
    // these (cleanup before stderr; exit without cleanup; exit 0
    // instead of 1) would silently strand TUI users.
    // 日本語: 順序は stderr → クリーンアップ → 終了。いずれかが入れ替わる退行（stderr より前にクリーンアップ、
    // クリーンアップなしで終了、1 ではなく 0 で終了）があると、TUI ユーザーを黙って置き去りにしてしまう。
    expect(callOrder).toEqual([
      'writeStderrLine',
      'runExitCleanup',
      'processExit',
    ]);
    expect(exitCodes).toEqual([1]);

    processExitSpy.mockRestore();
  });
});

// 【補足】設定の dnsResolutionOrder（DNS 解決で IPv4 を優先するか、OS の返した順のままにするか）の値検証。
// 'ipv4first' / 'verbatim' はそのまま、未指定は既定の 'ipv4first'、不正値は警告を出して既定値に戻す。
describe('validateDnsResolutionOrder', () => {
  beforeEach(() => {
    mockWriteStderrLine.mockClear();
  });

  it('should return "ipv4first" when the input is "ipv4first"', () => {
    expect(validateDnsResolutionOrder('ipv4first')).toBe('ipv4first');
    expect(mockWriteStderrLine).not.toHaveBeenCalled();
  });

  it('should return "verbatim" when the input is "verbatim"', () => {
    expect(validateDnsResolutionOrder('verbatim')).toBe('verbatim');
    expect(mockWriteStderrLine).not.toHaveBeenCalled();
  });

  it('should return the default "ipv4first" when the input is undefined', () => {
    expect(validateDnsResolutionOrder(undefined)).toBe('ipv4first');
    expect(mockWriteStderrLine).not.toHaveBeenCalled();
  });

  it('should return the default "ipv4first" and log a warning for an invalid string', () => {
    expect(validateDnsResolutionOrder('invalid-value')).toBe('ipv4first');
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      'Invalid value for dnsResolutionOrder in settings: "invalid-value". Using default "ipv4first".',
    );
  });
});

// 【補足】未捕捉例外（uncaughtException）ハンドラーの検証。致命的な例外では、バックグラウンドで動いている
// モニター（監視タスク）を終了（reap）させてから exit(1) し、その経緯をデバッグログに同期的に書き残す。
// 一方、PTY（疑似端末）の後片付け中に起きる想定内のエラー（read EIO）では何もしない。
// Storage.getDebugLogPath を一時ディレクトリ内のファイルへ向けて、書かれたログ内容を読んで確認する。
describe('setupUncaughtExceptionHandler', () => {
  let tmpDir: string;
  let installedHandler: ((error: unknown) => void) | undefined;
  let exitSpy: MockInstance;
  let debugLogPathSpy: MockInstance;

  // 【補足】モニターレジストリー（abortAll と実行中一覧 getRunning）だけを持つ Config を作るヘルパー。
  const makeConfig = (abortAll: () => void, running: unknown[] = []) =>
    ({
      ...sessionRegistryConfigStub,
      getSessionId: () => 'uncaught-test-session',
      getMonitorRegistry: () => ({ abortAll, getRunning: () => running }),
    }) as unknown as Config;

  // 【補足】setupUncaughtExceptionHandler が process に追加したリスナーを、呼び出し前後の差分から
  // 取り出して返す。テストではこれを直接呼んで例外発生を模擬する（本当に例外を投げるとテストが落ちるため）。
  const installHandler = (config: Config): ((error: unknown) => void) => {
    const before = new Set(process.listeners('uncaughtException'));
    setupUncaughtExceptionHandler(config);
    const installed = process
      .listeners('uncaughtException')
      .filter((listener) => !before.has(listener))
      .pop();
    if (!installed) {
      throw new Error('uncaughtException handler was not installed');
    }
    installedHandler = installed as (error: unknown) => void;
    return installedHandler;
  };

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'qwen-uncaught-'));
    debugLogPathSpy = vi
      .spyOn(Storage, 'getDebugLogPath')
      .mockReturnValue(join(tmpDir, 'debug.txt'));
    exitSpy = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as typeof process.exit);
  });

  afterEach(() => {
    if (installedHandler) {
      process.removeListener('uncaughtException', installedHandler);
      installedHandler = undefined;
    }
    exitSpy.mockRestore();
    debugLogPathSpy.mockRestore();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // 【補足】実行中モニター 2 件を、通知なし（notify: false）で中断してから exit(1) することを検証する。
  it('reaps running monitors before exiting on an uncaught exception', () => {
    const abortAll = vi.fn();
    const handler = installHandler(makeConfig(abortAll, [{}, {}]));

    handler(new Error('boom'));

    expect(abortAll).toHaveBeenCalledWith({ notify: false });
    // The reap must land before exit: a reordering that exits first would
    // silently skip it, and a mocked no-op exit cannot catch that by itself.
    // 日本語: 終了より前にモニターの回収（reap）が行われなければならない。先に exit する並び替えがあると
    // 回収が黙って飛ばされるが、何もしないモック exit だけではそれを検出できない（そのため呼び出し順を比べる）。
    expect(abortAll.mock.invocationCallOrder[0]).toBeLessThan(
      (exitSpy.mock.invocationCallOrder[0] as number) ?? 0,
    );
    expect(exitSpy).toHaveBeenCalledWith(1);
    const log = readFileSync(join(tmpDir, 'debug.txt'), 'utf8');
    expect(log).toContain('[UNCAUGHT_EXCEPTION] boom');
    // A successful reap also leaves a synchronous record — without it a crash
    // log cannot tell "reap skipped a monitor" from "signalled but ignored".
    // 日本語: 回収が成功した場合も同期的に記録を残す — それが無いと、クラッシュログから「回収がモニターを
    // 飛ばした」のか「シグナルは送ったが無視された」のかを区別できない。
    expect(log).toContain('[MONITOR_REAP] reaped=2');
  });

  // 【補足】'read EIO' は端末を閉じる際の競合で起こる想定内のエラーなので、モニターを止めず終了もしない。
  it('leaves monitors alone for expected PTY teardown races', () => {
    const abortAll = vi.fn();
    const handler = installHandler(makeConfig(abortAll));

    handler(new Error('read EIO'));

    expect(abortAll).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  // 【補足】回収処理自体が例外を投げても、ハンドラーは例外を外へ漏らさず exit(1) まで到達することを検証する。
  it('still exits when the monitor registry throws during reap', () => {
    const abortAll = vi.fn(() => {
      throw new Error('registry broken');
    });
    const handler = installHandler(makeConfig(abortAll));

    expect(() => handler(new Error('boom'))).not.toThrow();
    expect(exitSpy).toHaveBeenCalledWith(1);
    // A failed reap means monitors still leak; that fact must be recorded,
    // not swallowed (the crash line above cannot contain it).
    // 日本語: 回収の失敗はモニターがまだ漏れていることを意味する。その事実は握りつぶさず記録しなければならない
    // （上のクラッシュ行にはそれを含められない）。
    const log = readFileSync(join(tmpDir, 'debug.txt'), 'utf8');
    expect(log).toContain('[MONITOR_REAP_FAILED]');
    expect(log).toContain('registry broken');
  });
});

// 【補足】./ui/startInteractiveUI.js の startInteractiveUI()（Ink で対話 UI を描画する関数）の検証。
// 代替画面（alternate screen: vim のように全画面を切り替える端末機能）を使うかどうかの条件、
// 起動時処理の順序、Kitty プロトコルの解除タイミング、終了時の描画エラーや resume 案内の表示、
// 定期的なメモリー逼迫チェックなどを扱う。
describe('startInteractiveUI', () => {
  // Mock dependencies （訳: 依存のモック）
  const mockConfig = {
    ...sessionRegistryConfigStub,
    getSessionId: () => 'test-session-id',
    getProjectRoot: () => '/root',
    getScreenReader: () => false,
    isTelemetryInitializationDeferred: () => true,
    getChatRecordingService: () => undefined,
  } as unknown as Config;
  const mockSettings = {
    merged: {
      ui: {
        hideWindowTitle: false,
      },
      // Messaging is on by default, and on it binds an inbox and arms its
      // own exit cleanup. These tests are about startup order and render
      // options; the messaging path is covered in startInteractiveUI.test.
      // 日本語: セッション間メッセージングは既定で有効で、有効だと受信箱をバインドし独自の終了時クリーンアップを
      // 設定する。これらのテストは起動順序と描画オプションが対象で、メッセージングの経路は
      // startInteractiveUI.test でカバーしている（そのためここでは無効にする）。
      agents: { crossSessionMessaging: false },
    },
    getSystemHooks: () => undefined,
    getUserHooks: () => undefined,
    getProjectHooks: () => undefined,
  } as LoadedSettings;
  const mockStartupWarnings = ['warning1'];
  const mockWorkspaceRoot = '/root';

  // 【補足】以下の vi.mock() は describe の中に書かれているが、vitest がファイル先頭へ巻き上げるので
  // ファイル全体に効く。そのため上の main() 系テストでも cleanup.js の registerCleanup/runExitCleanup や
  // kittyProtocolDetector はモック（vi.fn）になっている。ink の render もモックで、実際の描画はしない。
  vi.mock('./utils/version.js', () => ({
    getCliVersion: vi.fn(() => Promise.resolve('1.0.0')),
  }));

  vi.mock('./ui/utils/kittyProtocolDetector.js', () => ({
    detectAndEnableKittyProtocol: vi.fn(() => Promise.resolve(true)),
    disableKittyProtocol: vi.fn(),
    pushKittyProtocolFlags: vi.fn(),
  }));

  vi.mock('./utils/cleanup.js', () => ({
    cleanupCheckpoints: vi.fn(() => Promise.resolve()),
    registerCleanup: vi.fn(),
    runExitCleanup: vi.fn(() => Promise.resolve()),
  }));

  vi.mock('ink', () => ({
    render: vi.fn().mockReturnValue({ unmount: vi.fn() }),
  }));

  vi.mock('./ui/components/shared/ErrorBoundary.js', async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('./ui/components/shared/ErrorBoundary.js')
      >();
    return {
      ...original,
      consumeLastRenderError: mockConsumeLastRenderError,
    };
  });

  // 【補足】各テスト前に CI 用環境変数を消し（clearCiEnv）、TERM と stdout の TTY を「普通の端末」に揃える。
  // CI 環境だと代替画面を使わない分岐に入ってしまうため。テスト後は追加された 'exit' リスナーも取り除く。
  let initialExitListeners: NodeJS.ExitListener[] = [];
  let originalStdoutIsTTY: boolean | undefined;
  let restoreCiEnv = () => {};

  beforeEach(() => {
    vi.clearAllMocks();
    restoreCiEnv = clearCiEnv();
    vi.stubEnv('TERM', 'xterm-256color');
    originalStdoutIsTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, 'isTTY', {
      value: true,
      configurable: true,
    });
    initialExitListeners = process.listeners('exit') as NodeJS.ExitListener[];
  });

  afterEach(() => {
    if (originalStdoutIsTTY === undefined) {
      delete (process.stdout as { isTTY?: unknown }).isTTY;
    } else {
      Object.defineProperty(process.stdout, 'isTTY', {
        value: originalStdoutIsTTY,
        configurable: true,
      });
    }
    vi.unstubAllEnvs();
    restoreCiEnv();
    const currentExitListeners = process.listeners(
      'exit',
    ) as NodeJS.ExitListener[];
    for (const listener of currentExitListeners) {
      if (!initialExitListeners.includes(listener)) {
        process.removeListener('exit', listener);
      }
    }
  });

  // 【補足】Ink の render() に渡すオプションの基本形を検証する。exitOnCtrlC: false は Ctrl+C の処理を
  // Ink に任せず、アプリ側（2 回押しで終了する仕組み）で扱うため。通常の端末では代替画面を使い、
  // 描画は最大 60fps に制限する。
  it('should render the UI with proper React context and exitOnCtrlC disabled', async () => {
    const { render } = await import('ink');
    const renderSpy = vi.mocked(render);

    const mockInitializationResult = {
      authError: null,
      themeError: null,
      shouldOpenAuthDialog: false,
      memoryFileCount: 0,
    };

    await startInteractiveUI(
      mockConfig,
      mockSettings,
      mockStartupWarnings,
      mockWorkspaceRoot,
      mockInitializationResult,
    );

    // Verify render was called with correct options （訳: render が正しいオプションで呼ばれたことを確認する）
    expect(renderSpy).toHaveBeenCalledTimes(1);
    const [reactElement, options] = renderSpy.mock.calls[0];

    // Verify render options （訳: render のオプションを確認する）
    expect(options).toEqual({
      exitOnCtrlC: false,
      isScreenReaderEnabled: false,
      alternateScreen: true,
      maxFps: 60,
    });

    // Verify React element structure is valid (but don't deep dive into JSX internals) （訳: React 要素の構造が有効であることを確認する（JSX の内部までは深追いしない））
    expect(reactElement).toBeDefined();
  });

  // 【補足】ここから数件は「代替画面を使わない」条件の検証。VP モード（ui.useTerminalBuffer 設定）を
  // 明示的に false にした場合は従来の描画方式になり、代替画面も maxFps 指定も使わない。
  it('should not use alternate screen when VP mode is explicitly disabled', async () => {
    const { render } = await import('ink');
    const renderSpy = vi.mocked(render);
    const legacySettings = {
      ...mockSettings,
      merged: {
        ...mockSettings.merged,
        ui: {
          ...mockSettings.merged.ui,
          useTerminalBuffer: false,
        },
      },
    } as LoadedSettings;

    const mockInitializationResult = {
      authError: null,
      themeError: null,
      shouldOpenAuthDialog: false,
      memoryFileCount: 0,
    };

    await startInteractiveUI(
      mockConfig,
      legacySettings,
      mockStartupWarnings,
      mockWorkspaceRoot,
      mockInitializationResult,
    );

    const [, options] = renderSpy.mock.calls[0];
    expect(options).toMatchObject({ alternateScreen: false });
    expect(options).not.toHaveProperty('maxFps');
  });

  // 【補足】stdout が TTY でない（パイプやファイルへリダイレクト）場合は代替画面を使わない。
  it('should not use alternate screen when stdout is not interactive', async () => {
    Object.defineProperty(process.stdout, 'isTTY', {
      value: false,
      configurable: true,
    });
    const { render } = await import('ink');
    const renderSpy = vi.mocked(render);

    const mockInitializationResult = {
      authError: null,
      themeError: null,
      shouldOpenAuthDialog: false,
      memoryFileCount: 0,
    };

    await startInteractiveUI(
      mockConfig,
      mockSettings,
      mockStartupWarnings,
      mockWorkspaceRoot,
      mockInitializationResult,
    );

    const [, options] = renderSpy.mock.calls[0];
    expect(options).toMatchObject({ alternateScreen: false });
  });

  // 【補足】TERM=dumb（エスケープシーケンス非対応の端末）では代替画面を使わない。
  it('should not use alternate screen when TERM is dumb', async () => {
    vi.stubEnv('TERM', 'dumb');
    const { render } = await import('ink');
    const renderSpy = vi.mocked(render);

    const mockInitializationResult = {
      authError: null,
      themeError: null,
      shouldOpenAuthDialog: false,
      memoryFileCount: 0,
    };

    await startInteractiveUI(
      mockConfig,
      mockSettings,
      mockStartupWarnings,
      mockWorkspaceRoot,
      mockInitializationResult,
    );

    const [, options] = renderSpy.mock.calls[0];
    expect(options).toMatchObject({ alternateScreen: false });
  });

  // 【補足】CI 環境（CI=true）では、stdout が TTY でも代替画面を使わない。
  it('should not use alternate screen in CI with a TTY stdout', async () => {
    vi.stubEnv('CI', 'true');
    const { render } = await import('ink');
    const renderSpy = vi.mocked(render);

    const mockInitializationResult = {
      authError: null,
      themeError: null,
      shouldOpenAuthDialog: false,
      memoryFileCount: 0,
    };

    await startInteractiveUI(
      mockConfig,
      mockSettings,
      mockStartupWarnings,
      mockWorkspaceRoot,
      mockInitializationResult,
    );

    const [, options] = renderSpy.mock.calls[0];
    expect(options).toMatchObject({ alternateScreen: false });
  });

  // 【補足】スクリーンリーダー利用時は、画面全体の書き換えが読み上げを妨げるため代替画面を使わない。
  // 次のテストは VP モードを明示的に有効にしても同様であることを確認する。
  it('should not use alternate screen in screen reader mode when VP mode is unset', async () => {
    const { render } = await import('ink');
    const renderSpy = vi.mocked(render);
    const screenReaderConfig = {
      ...mockConfig,
      getScreenReader: () => true,
    } as Config;

    const mockInitializationResult = {
      authError: null,
      themeError: null,
      shouldOpenAuthDialog: false,
      memoryFileCount: 0,
    };

    await startInteractiveUI(
      screenReaderConfig,
      mockSettings,
      mockStartupWarnings,
      mockWorkspaceRoot,
      mockInitializationResult,
    );

    const [, options] = renderSpy.mock.calls[0];
    expect(options).toMatchObject({
      isScreenReaderEnabled: true,
      alternateScreen: false,
    });
  });

  it('should not use alternate screen in screen reader mode even when VP mode is explicitly enabled', async () => {
    const { render } = await import('ink');
    const renderSpy = vi.mocked(render);
    const screenReaderConfig = {
      ...mockConfig,
      getScreenReader: () => true,
    } as Config;
    const vpSettings = {
      ...mockSettings,
      merged: {
        ...mockSettings.merged,
        ui: {
          ...mockSettings.merged.ui,
          useTerminalBuffer: true,
        },
      },
    } as LoadedSettings;

    const mockInitializationResult = {
      authError: null,
      themeError: null,
      shouldOpenAuthDialog: false,
      memoryFileCount: 0,
    };

    await startInteractiveUI(
      screenReaderConfig,
      vpSettings,
      mockStartupWarnings,
      mockWorkspaceRoot,
      mockInitializationResult,
    );

    const [, options] = renderSpy.mock.calls[0];
    expect(options).toMatchObject({
      isScreenReaderEnabled: true,
      alternateScreen: false,
    });
  });

  // 【補足】起動時処理: バージョン取得 1 回、クリーンアップ登録 2 回（1 つ目が UI のアンマウント処理）、
  // 描画後プリフェッチ（IDE 接続はしない、テレメトリー初期化はする）が呼ばれることを検証する。
  it('should perform all startup tasks in correct order', async () => {
    const { getCliVersion } = await import('./utils/version.js');
    const { registerCleanup } = await import('./utils/cleanup.js');

    const mockInitializationResult = {
      authError: null,
      themeError: null,
      shouldOpenAuthDialog: false,
      memoryFileCount: 0,
    };

    await startInteractiveUI(
      mockConfig,
      mockSettings,
      mockStartupWarnings,
      mockWorkspaceRoot,
      mockInitializationResult,
    );

    // Verify all startup tasks were called （訳: すべての起動時処理が呼ばれたことを確認する）
    expect(getCliVersion).toHaveBeenCalledTimes(1);
    expect(registerCleanup).toHaveBeenCalledTimes(2);

    // Verify cleanup handler is registered with unmount function （訳: アンマウント関数を含むクリーンアップハンドラーが登録されていることを確認する）
    const cleanupFn = vi.mocked(registerCleanup).mock.calls[0][0];
    expect(typeof cleanupFn).toBe('function');

    expect(mockStartPostRenderPrefetches).toHaveBeenCalledWith(
      mockConfig,
      mockSettings,
      { connectIde: false, initializeTelemetry: true },
    );
  });

  // 【補足】自動更新を無効にした設定も、そのまま描画後プリフェッチへ渡す（更新確認の可否はそちらで判断する）。
  it('delegates disabled auto-update settings to post-render prefetch', async () => {
    const settingsWithAutoUpdateDisabled = {
      merged: {
        general: {
          enableAutoUpdate: false,
        },
        ui: {
          hideWindowTitle: false,
        },
        // Off for the reason `mockSettings` gives: this is not about messaging. （訳: `mockSettings` と同じ理由で無効化。このテストはメッセージングとは関係ない）
        agents: { crossSessionMessaging: false },
      },
    } as LoadedSettings;

    const mockInitializationResult = {
      authError: null,
      themeError: null,
      shouldOpenAuthDialog: false,
      memoryFileCount: 0,
    };

    await startInteractiveUI(
      mockConfig,
      settingsWithAutoUpdateDisabled,
      mockStartupWarnings,
      mockWorkspaceRoot,
      mockInitializationResult,
    );

    expect(mockStartPostRenderPrefetches).toHaveBeenCalledWith(
      mockConfig,
      settingsWithAutoUpdateDisabled,
      { connectIde: false, initializeTelemetry: true },
    );
  });

  // 【補足】-i（prompt-interactive）で IDE 接続をすでに待った場合は、postRenderConnectIde: false で
  // 描画後の IDE 接続を省略できる。テレメトリーも初期化済み（遅延していない）なら初期化しない。
  it('can skip post-render IDE connection after prompt-interactive awaited it', async () => {
    const promptInteractiveConfig = {
      ...mockConfig,
      isTelemetryInitializationDeferred: () => false,
    } as unknown as Config;
    const mockInitializationResult = {
      authError: null,
      themeError: null,
      shouldOpenAuthDialog: false,
      memoryFileCount: 0,
    };

    await startInteractiveUI(
      promptInteractiveConfig,
      mockSettings,
      mockStartupWarnings,
      mockWorkspaceRoot,
      mockInitializationResult,
      { postRenderConnectIde: false },
    );

    expect(mockStartPostRenderPrefetches).toHaveBeenCalledWith(
      promptInteractiveConfig,
      mockSettings,
      { connectIde: false, initializeTelemetry: false },
    );
  });

  // Regression for #6776: the kitty keyboard flags are tracked per screen
  // (main vs alternate). The protocol is enabled on the main screen before
  // render, so the pop must be written after Ink unmounts — i.e. after the
  // alternate screen (when enabled) has been left — or the main screen's
  // flags survive the exit and the shell receives kitty escape codes.
  //
  // 日本語
  // #6776 の回帰テスト: kitty キーボードのフラグは画面（メイン画面 / 代替画面）ごとに管理される。プロトコルは
  // 描画前にメイン画面で有効化されるので、解除（pop）は Ink のアンマウント後、つまり（有効なら）代替画面を
  // 抜けた後に書き込まなければならない。そうしないとメイン画面のフラグが終了後も残り、シェルが kitty の
  // エスケープコードを受け取ってしまう（キー入力が化ける）。
  it('disables the Kitty keyboard protocol only after Ink has unmounted', async () => {
    const unmount = vi.fn();
    const { render } = await import('ink');
    vi.mocked(render).mockReturnValue({ unmount } as never);
    const { disableKittyProtocol } = await import(
      './ui/utils/kittyProtocolDetector.js'
    );

    await startInteractiveUI(
      mockConfig,
      mockSettings,
      mockStartupWarnings,
      mockWorkspaceRoot,
      {
        authError: null,
        themeError: null,
        shouldOpenAuthDialog: false,
        memoryFileCount: 0,
      },
    );

    const { registerCleanup } = await import('./utils/cleanup.js');
    const cleanupFn = vi.mocked(registerCleanup).mock.calls[0]?.[0] as
      | (() => Promise<void> | void)
      | undefined;
    expect(cleanupFn).toBeTypeOf('function');
    await cleanupFn?.();

    expect(unmount).toHaveBeenCalledTimes(1);
    expect(disableKittyProtocol).toHaveBeenCalledTimes(1);
    expect(
      vi.mocked(disableKittyProtocol).mock.invocationCallOrder[0],
    ).toBeGreaterThan(unmount.mock.invocationCallOrder[0]);
  });

  // 【補足】VP モードでは描画中のエラーが代替画面に表示されて終了時に消えてしまうので、保存しておいた
  // 最後の描画エラー（consumeLastRenderError）をクリーンアップ時に stderr へ再表示することを検証する。
  it('echoes a stored render error to stderr on cleanup (VP exit-time echo)', async () => {
    const unmount = vi.fn();
    const { render } = await import('ink');
    vi.mocked(render).mockReturnValue({ unmount } as never);
    mockConsumeLastRenderError.mockReturnValue(new Error('render boom'));
    mockWriteStderrLine.mockClear();

    await startInteractiveUI(
      mockConfig,
      mockSettings,
      mockStartupWarnings,
      mockWorkspaceRoot,
      {
        authError: null,
        themeError: null,
        shouldOpenAuthDialog: false,
        memoryFileCount: 0,
      },
    );

    const { registerCleanup } = await import('./utils/cleanup.js');
    const cleanupFn = vi.mocked(registerCleanup).mock.calls[0]?.[0] as
      | (() => Promise<void> | void)
      | undefined;
    expect(cleanupFn).toBeTypeOf('function');
    await cleanupFn?.();

    expect(unmount).toHaveBeenCalledTimes(1);
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      '\nRendering error: render boom',
    );
  });

  // 【補足】描画エラーが無ければ何も表示しない。
  it('does not echo when no render error was stored', async () => {
    const unmount = vi.fn();
    const { render } = await import('ink');
    vi.mocked(render).mockReturnValue({ unmount } as never);
    mockConsumeLastRenderError.mockReturnValue(undefined);
    mockWriteStderrLine.mockClear();

    await startInteractiveUI(
      mockConfig,
      mockSettings,
      mockStartupWarnings,
      mockWorkspaceRoot,
      {
        authError: null,
        themeError: null,
        shouldOpenAuthDialog: false,
        memoryFileCount: 0,
      },
    );

    const { registerCleanup } = await import('./utils/cleanup.js');
    const cleanupFn = vi.mocked(registerCleanup).mock.calls[0]?.[0] as
      | (() => Promise<void> | void)
      | undefined;
    await cleanupFn?.();

    expect(mockWriteStderrLine).not.toHaveBeenCalledWith(
      expect.stringContaining('Rendering error'),
    );
  });

  // The quit screen's resume hint is drawn on the alternate screen in VP
  // mode and discarded on teardown, so cleanup echoes the command to the
  // main screen. Pin the echo's gate, message shape, and paste-safe ID gate.
  //
  // 日本語
  // 終了画面の resume 案内は VP モードでは代替画面に描画され、後片付けで破棄されてしまうので、クリーンアップ時に
  // コマンドをメイン画面へ再表示する。その表示条件、メッセージの形、そして貼り付けても安全な ID かどうかの
  // 判定を固定する。
  // 【補足】runCleanup は startInteractiveUI を呼んだ後、1 つ目に登録されたクリーンアップ関数を実行する
  // ヘルパー。makeRecordingConfig はチャット記録が有効で、指定のトランスクリプト（会話記録 .jsonl）を持つ Config を作る。
  describe('exit-time resume echo', () => {
    async function runCleanup(config: Config): Promise<void> {
      const unmount = vi.fn();
      const { render } = await import('ink');
      vi.mocked(render).mockReturnValue({ unmount } as never);
      mockConsumeLastRenderError.mockReturnValue(undefined);

      await startInteractiveUI(
        config,
        mockSettings,
        mockStartupWarnings,
        mockWorkspaceRoot,
        {
          authError: null,
          themeError: null,
          shouldOpenAuthDialog: false,
          memoryFileCount: 0,
        },
      );

      const { registerCleanup } = await import('./utils/cleanup.js');
      const cleanupFn = vi.mocked(registerCleanup).mock.calls[0]?.[0] as
        | (() => Promise<void> | void)
        | undefined;
      expect(cleanupFn).toBeTypeOf('function');
      await cleanupFn?.();
    }

    function makeRecordingConfig(sessionId: string, sessionFile: string) {
      return {
        ...mockConfig,
        getChatRecordingService: () => ({}),
        getSessionId: () => sessionId,
        getTranscriptPath: () => sessionFile,
      } as unknown as Config;
    }

    // 【補足】正しい形式のセッション ID なら `qwen --resume <ID>` を stdout に表示する。
    it.each([
      ['a canonical session ID', 'b2a1c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'],
      // Arena's agent-suffixed IDs are also accepted by --resume. （訳: Arena（複数エージェント比較機能）のエージェント接尾辞付き ID も --resume で受け付けられる）
      [
        'an agent-suffixed session ID',
        'b2a1c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d-agent-qwen',
      ],
    ])('echoes the resume command for %s', async (_, sessionId) => {
      const projectDir = mkdtempSync(join(tmpdir(), 'resume-echo-'));
      mkdirSync(join(projectDir, 'chats'), { recursive: true });
      const sessionFile = join(projectDir, 'chats', `${sessionId}.jsonl`);
      writeFileSync(sessionFile, '{"type":"message"}\n');

      try {
        await runCleanup(makeRecordingConfig(sessionId, sessionFile));

        // Match only the locale-independent command part: earlier main()
        // tests run the real initializeI18n('auto') and leave the machine
        // locale's dictionary in the i18n module state.
        // 日本語: ロケールに依存しないコマンド部分だけを照合する: 先に実行される main() のテストが本物の
        // initializeI18n('auto') を動かし、マシンのロケールの辞書を i18n モジュールの状態に残すため。
        expect(mockWriteStdoutLine).toHaveBeenCalledWith(
          expect.stringContaining(`qwen --resume ${sessionId}`),
        );
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });

    // 【補足】会話記録が空（何も話していない）なら再開する意味がないので表示しない。次はファイルが無い場合。
    it('does not echo when the transcript file is empty', async () => {
      const sessionId = '99999999-8888-4777-a666-555555555555';
      const projectDir = mkdtempSync(join(tmpdir(), 'resume-echo-'));
      mkdirSync(join(projectDir, 'chats'), { recursive: true });
      const sessionFile = join(projectDir, 'chats', `${sessionId}.jsonl`);
      writeFileSync(sessionFile, '');

      try {
        await runCleanup(makeRecordingConfig(sessionId, sessionFile));

        expect(mockWriteStdoutLine).not.toHaveBeenCalledWith(
          expect.stringContaining('qwen --resume'),
        );
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });

    it('does not echo when the session file is missing', async () => {
      const sessionId = '11111111-2222-4333-8444-555555555555';
      const projectDir = mkdtempSync(join(tmpdir(), 'resume-echo-'));
      const sessionFile = join(projectDir, 'chats', `${sessionId}.jsonl`);

      try {
        await runCleanup(makeRecordingConfig(sessionId, sessionFile));

        expect(mockWriteStdoutLine).not.toHaveBeenCalledWith(
          expect.stringContaining('qwen --resume'),
        );
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });

    // The ID is echoed as paste-into-shell text, and resume reads session
    // IDs from transcript contents, so a crafted transcript must not be
    // able to smuggle extra commands or CLI flags past the echo.
    //
    // 日本語
    // ID はシェルに貼り付けるテキストとして表示され、resume はトランスクリプトの内容からセッション ID を読むので、
    // 細工したトランスクリプトによって余分なコマンドや CLI フラグを表示に紛れ込ませられてはならない。
    // 【補足】改行（別コマンドの注入）、エスケープシーケンス（OSC 52 によるクリップボード書き換え等）、
    // 先頭のハイフン（オプションとして解釈される）、UUID でない文字列をそれぞれ拒否することを検証する。
    it.each([
      ['newline', 'evil\nrm -rf ~'],
      ['escape sequence', 'evil\u001B]52;c;pwned\u0007session'],
      ['leading dash', '-cafebabe0123456789abcdef01234567'],
      ['non-UUID token', 'abc123'],
    ])('does not echo a session ID with a %s', async (_, sessionId) => {
      // Pair each hostile ID with a real non-empty transcript under a
      // benign filename so only the ID gate can suppress the echo; a
      // missing file would mask a regression of the gate itself.
      // 日本語: 悪意ある ID それぞれに、無害なファイル名の空でない実在のトランスクリプトを組み合わせ、表示を
      // 抑止できるのが ID の判定だけになるようにする。ファイルが無いと、判定自体の退行が隠れてしまう。
      const projectDir = mkdtempSync(join(tmpdir(), 'resume-echo-'));
      mkdirSync(join(projectDir, 'chats'), { recursive: true });
      const sessionFile = join(projectDir, 'chats', 'benign.jsonl');
      writeFileSync(sessionFile, '{"type":"message"}\n');

      try {
        await runCleanup(makeRecordingConfig(sessionId, sessionFile));

        expect(mockWriteStdoutLine).not.toHaveBeenCalledWith(
          expect.stringContaining('qwen --resume'),
        );
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });

    // 【補足】チャット記録が無効なら再開できないので表示しない。次は stdout が TTY でない場合。
    it('does not echo when chat recording is disabled', async () => {
      const sessionId = 'aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee';
      const projectDir = mkdtempSync(join(tmpdir(), 'resume-echo-'));
      mkdirSync(join(projectDir, 'chats'), { recursive: true });
      const sessionFile = join(projectDir, 'chats', `${sessionId}.jsonl`);
      writeFileSync(sessionFile, '{"type":"message"}\n');

      try {
        await runCleanup({
          ...makeRecordingConfig(sessionId, sessionFile),
          getChatRecordingService: () => undefined,
        } as unknown as Config);

        expect(mockWriteStdoutLine).not.toHaveBeenCalledWith(
          expect.stringContaining('qwen --resume'),
        );
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });

    it('does not echo when stdout is not a TTY', async () => {
      Object.defineProperty(process.stdout, 'isTTY', {
        value: false,
        configurable: true,
      });
      const sessionId = '0f0e0d0c-0b0a-4908-8706-050403020100';
      const projectDir = mkdtempSync(join(tmpdir(), 'resume-echo-'));
      mkdirSync(join(projectDir, 'chats'), { recursive: true });
      const sessionFile = join(projectDir, 'chats', `${sessionId}.jsonl`);
      writeFileSync(sessionFile, '{"type":"message"}\n');

      try {
        await runCleanup(makeRecordingConfig(sessionId, sessionFile));

        expect(mockWriteStdoutLine).not.toHaveBeenCalledWith(
          expect.stringContaining('qwen --resume'),
        );
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });
  });

  // 【補足】メモリー逼迫の定期チェックの検証。vi.useFakeTimers() で setInterval 等の時間を仮想化し、
  // vi.advanceTimersByTimeAsync() で時間を進めて、30 秒ごとに performCheck が呼ばれることを確認する。
  describe('periodic memory-pressure check', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    // Regression: the tool scheduler only checks after a tool call, so a
    // long conversation with no tool calls would never reclaim and could
    // OOM on quit. The interactive UI must run a periodic check itself.
    // 日本語: 回帰テスト: ツールスケジューラーはツール呼び出しの後にしかチェックしないので、ツール呼び出しの無い
    // 長い会話ではメモリーが回収されず、終了時に OOM（メモリー不足）になり得た。対話 UI は自ら定期チェックを
    // 実行しなければならない。
    it('runs performCheck on an interval without any tool calls', async () => {
      const performCheck = vi.fn();
      const config = {
        ...mockConfig,
        getMemoryPressureMonitor: () => ({ performCheck }),
      } as unknown as Config;
      const settings = {
        // Off for the reason `mockSettings` gives: this is not about messaging. （訳: `mockSettings` と同じ理由で無効化。このテストはメッセージングとは関係ない）
        merged: {
          ui: { hideWindowTitle: true },
          agents: { crossSessionMessaging: false },
        },
      } as unknown as LoadedSettings;

      await startInteractiveUI(
        config,
        settings,
        mockStartupWarnings,
        mockWorkspaceRoot,
        {
          authError: null,
          themeError: null,
          shouldOpenAuthDialog: false,
          memoryFileCount: 0,
        },
      );

      expect(performCheck).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(performCheck).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(performCheck).toHaveBeenCalledTimes(2);
    });

    // 【補足】クリーンアップ時に、アンマウント前の最終チェックを 1 回行い、その後タイマーを解除して
    // 以降はチェックが走らないことを検証する。
    it('clears the interval and runs a final check before unmount', async () => {
      const performCheck = vi.fn();
      const unmount = vi.fn();
      const config = {
        ...mockConfig,
        getMemoryPressureMonitor: () => ({ performCheck }),
      } as unknown as Config;
      const settings = {
        // Off for the reason `mockSettings` gives: this is not about messaging. （訳: `mockSettings` と同じ理由で無効化。このテストはメッセージングとは関係ない）
        merged: {
          ui: { hideWindowTitle: true },
          agents: { crossSessionMessaging: false },
        },
      } as unknown as LoadedSettings;
      // An earlier describe's vi.restoreAllMocks() wipes the shared ink
      // render mock's return value in the full run, so re-arm it here.
      // 日本語: ファイル全体を実行すると、先の describe の vi.restoreAllMocks() が共有の ink render モックの
      // 戻り値を消してしまうので、ここで設定し直す。
      const { render } = await import('ink');
      vi.mocked(render).mockReturnValue({ unmount } as never);

      await startInteractiveUI(
        config,
        settings,
        mockStartupWarnings,
        mockWorkspaceRoot,
        {
          authError: null,
          themeError: null,
          shouldOpenAuthDialog: false,
          memoryFileCount: 0,
        },
      );
      await vi.advanceTimersByTimeAsync(30_000);
      const beforeCleanup = performCheck.mock.calls.length;
      expect(beforeCleanup).toBeGreaterThan(0);

      const { registerCleanup } = await import('./utils/cleanup.js');
      const cleanupFn = vi.mocked(registerCleanup).mock.calls[0]?.[0] as
        | (() => Promise<void> | void)
        | undefined;
      expect(cleanupFn).toBeTypeOf('function');
      await cleanupFn?.();

      // Final pre-unmount reclaim ran, then Ink was unmounted, and the
      // interval was cleared (no further checks fire).
      // 日本語: アンマウント前の最終回収が実行され、その後 Ink がアンマウントされ、タイマーも解除された
      // （それ以上チェックは発火しない）。
      expect(performCheck.mock.calls.length).toBeGreaterThan(beforeCleanup);
      expect(unmount).toHaveBeenCalledTimes(1);
      const afterCleanup = performCheck.mock.calls.length;
      await vi.advanceTimersByTimeAsync(90_000);
      expect(performCheck.mock.calls.length).toBe(afterCleanup);
    });
  });
});

// 【補足】persistRunUsageOnExit(config) は終了時に「今回の実行で使った分」のトークン使用量を保存する。
// セッション再開（resume）時に過去の履歴から再生（replay）されたイベントは、すでに過去の実行で保存済み
// なので数えてはならない（数えると二重計上になる）。addReplayedEvent と addEvent で両者を区別して検証する。
describe('persistRunUsageOnExit', () => {
  const config = {
    getSessionId: () => 'exit-session',
    getProjectRoot: () => '/exit/project',
  } as unknown as Config;
  const apiResponseEvent = (tokens: number) =>
    ({
      'event.name': EVENT_API_RESPONSE,
      'event.timestamp': new Date().toISOString(),
      response_id: `r-${tokens}`,
      model: 'm',
      duration_ms: 1,
      input_token_count: tokens,
      output_token_count: 0,
      cached_content_token_count: 0,
      thoughts_token_count: 0,
      total_token_count: tokens,
      prompt_id: 'exit-session',
    }) as UiEvent;

  beforeEach(() => {
    uiTelemetryService.reset();
    vi.mocked(persistSessionUsage).mockClear();
  });

  // 【補足】再生されたイベントしかない（今回は何も API を呼んでいない）なら、何も保存しない。
  it('writes nothing for a run whose only traffic was replayed', () => {
    uiTelemetryService.addReplayedEvent(apiResponseEvent(1000), 'exit-session');

    persistRunUsageOnExit(config);

    expect(persistSessionUsage).not.toHaveBeenCalled();
  });

  // 【補足】再生分 1000 トークン + 今回分 5 トークンのとき、保存されるのは今回分の 1 リクエスト・5 トークンだけ。
  it('persists only this run after a resume replayed history', () => {
    uiTelemetryService.addReplayedEvent(apiResponseEvent(1000), 'exit-session');
    uiTelemetryService.addEvent(apiResponseEvent(5), 'exit-session');

    persistRunUsageOnExit(config);

    expect(persistSessionUsage).toHaveBeenCalledTimes(1);
    const arg = vi.mocked(persistSessionUsage).mock.calls[0]?.[0] as {
      sessionId: string;
      metrics: {
        models: Record<
          string,
          { api: { totalRequests: number }; tokens: { prompt: number } }
        >;
      };
    };
    expect(arg.sessionId).toBe('exit-session');
    expect(arg.metrics.models['m']!.api.totalRequests).toBe(1);
    // The replayed 1000 tokens never reached the persisted counters. （訳: 再生された 1000 トークンは保存されるカウンターに入らない）
    expect(arg.metrics.models['m']!.tokens.prompt).toBe(5);
  });
});
